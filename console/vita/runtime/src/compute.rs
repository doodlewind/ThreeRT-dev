//! Multi-core Cortex-A9 compute engine for PS Vita (persistent 3-core worker pool):
//! - Marching Cubes metaball isosurface (Demo 2: Liquid Metal)
//! - 16,384-star Curl-Noise Orbital Cosmos particle solver (Demo 3: Living Earth)
//!
//! Uses 2 persistent background worker threads + the calling thread (3 Cortex-A9 cores total)
//! with pre-allocated cached RAM buffers and a single bulk `memcpy` into the uncached GPU VBO,
//! eliminating per-frame thread spawn overhead and uncached write stalls.

use core::ptr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

use crate::gxm3d::Gxm3dVertex;
use crate::mc_tables::{MC_EDGE_TABLE, MC_TRI_TABLE};

const WORKER_CORES: usize = 3;
const MAX_GRID: usize = 28; // Smooth metaball surface tuned for 30+ FPS on 3x Cortex-A9 @ 444 MHz

#[derive(Clone, Copy, Default)]
struct GridSample {
    val: f32,
    gx: f32,
    gy: f32,
    gz: f32,
}

#[derive(Clone, Copy, Default)]
struct EdgeVert {
    px: f32,
    py: f32,
    pz: f32,
    nx: f32,
    ny: f32,
    nz: f32,
}

#[derive(Clone, Copy)]
struct ParticleSeed {
    angle: f32,
    radius: f32,
    height: f32,
    speed: f32,
    arm_phase: f32,
    temp: f32,
    seed: f32,
}

#[derive(Clone, Copy, Default)]
pub struct ComputeStats {
    pub active_cores: u32,
    pub last_ms: f32,
    pub last_verts: u32,
    pub total_dispatches: u32,
}

#[derive(Clone, Copy)]
enum Job {
    None,
    Particles {
        seeds_ptr: usize,
        out_ptr: usize,
        total: usize,
        time: f32,
        curl_amp: f32,
        swirl_speed: f32,
    },
    MarchingCubes {
        balls_ptr: usize,
        ball_count: usize,
        n: usize,
        bmin: f32,
        step: f32,
        iso: f32,
        cmode: u32,
        max_per_core: usize,
        out_ptrs: [usize; WORKER_CORES],
    },
}

struct PoolShared {
    epoch: Mutex<(u64, Job)>,
    wake: Condvar,
    done_count: AtomicUsize,
    mc_counts: [AtomicUsize; WORKER_CORES],
}

pub struct ComputeEngine {
    particles: Vec<ParticleSeed>,
    cached_out: Vec<Gxm3dVertex>,
    mc_buckets: [Vec<Gxm3dVertex>; WORKER_CORES],
    main_slab_a: Vec<GridSample>,
    main_slab_b: Vec<GridSample>,
    pool: Arc<PoolShared>,
    epoch: u64,
    pub stats: ComputeStats,
}

impl ComputeEngine {
    pub fn new() -> Self {
        let pool = Arc::new(PoolShared {
            epoch: Mutex::new((0, Job::None)),
            wake: Condvar::new(),
            done_count: AtomicUsize::new(0),
            mc_counts: [AtomicUsize::new(0), AtomicUsize::new(0), AtomicUsize::new(0)],
        });

        // Spawn 2 persistent helper threads (main thread runs core_idx = 0)
        for core_idx in 1..WORKER_CORES {
            let p = pool.clone();
            let _ = std::thread::Builder::new()
                .name(format!("vita-a9-c{core_idx}"))
                .stack_size(256 * 1024)
                .spawn(move || worker_loop(core_idx, p));
        }

        Self {
            particles: Vec::new(),
            cached_out: Vec::new(),
            mc_buckets: [
                Vec::with_capacity(12000),
                Vec::with_capacity(12000),
                Vec::with_capacity(12000),
            ],
            main_slab_a: vec![GridSample::default(); MAX_GRID * MAX_GRID],
            main_slab_b: vec![GridSample::default(); MAX_GRID * MAX_GRID],
            pool,
            epoch: 0,
            stats: ComputeStats {
                active_cores: WORKER_CORES as u32,
                ..Default::default()
            },
        }
    }

    pub fn init_particles(&mut self, count: usize, inner_r: f32, outer_r: f32) -> bool {
        let count = count.min(32768);
        self.particles.clear();
        self.particles.reserve(count);
        let mut rng: u32 = 0x1357_9bdf;
        let mut next_f = || -> f32 {
            rng ^= rng << 13;
            rng ^= rng >> 17;
            rng ^= rng << 5;
            (rng & 0x00ff_ffff) as f32 / 16777216.0
        };
        let span = (outer_r - inner_r).max(0.5);
        for i in 0..count {
            let arm = (i % 3) as f32;
            let u = next_f();
            let radius = inner_r + u * u * span;
            let angle = arm * 2.094_395_2 + radius * 0.38 + (next_f() - 0.5) * 2.1;
            let height = (next_f() - 0.5) * (2.4 + radius * 0.45);
            let speed = 0.28 / (0.65 + radius * 0.14);
            let arm_phase = arm * 2.094_395_2 + next_f() * 1.4;
            let temp = next_f();
            let seed = next_f();
            self.particles.push(ParticleSeed {
                angle,
                radius,
                height,
                speed,
                arm_phase,
                temp,
                seed,
            });
        }
        if self.cached_out.len() < count {
            self.cached_out.resize(count, Gxm3dVertex::default());
        }
        true
    }

    pub fn step_particles(
        &mut self,
        out: &mut [Gxm3dVertex],
        count: usize,
        time: f32,
        curl_amp: f32,
        swirl_speed: f32,
    ) -> usize {
        let t0 = Instant::now();
        let n = count.min(self.particles.len()).min(out.len());
        if n == 0 {
            return 0;
        }
        if self.cached_out.len() < n {
            self.cached_out.resize(n, Gxm3dVertex::default());
        }

        let job = Job::Particles {
            seeds_ptr: self.particles.as_ptr() as usize,
            out_ptr: self.cached_out.as_mut_ptr() as usize,
            total: n,
            time,
            curl_amp,
            swirl_speed,
        };
        self.dispatch(job);
        // Core 0 runs on the calling thread in parallel with cores 1 & 2!
        unsafe { run_particles_slice(0, job) };
        self.wait_workers();

        // Single burst copy from cached RAM -> uncached GPU VBO!
        unsafe {
            ptr::copy_nonoverlapping(self.cached_out.as_ptr(), out.as_mut_ptr(), n);
        }

        self.stats.last_ms = t0.elapsed().as_secs_f32() * 1000.0;
        self.stats.last_verts = n as u32;
        self.stats.total_dispatches = self.stats.total_dispatches.wrapping_add(1);
        n
    }

    pub fn marching_cubes(
        &mut self,
        out: &mut [Gxm3dVertex],
        grid_n: usize,
        bounds_half: f32,
        iso_level: f32,
        color_mode: u32,
        balls: &[[f32; 4]],
    ) -> usize {
        let t0 = Instant::now();
        let n = grid_n.clamp(8, MAX_GRID);
        if out.is_empty() || balls.is_empty() {
            return 0;
        }
        let max_per_core = (out.len() / WORKER_CORES).min(15000);
        for b in &mut self.mc_buckets {
            if b.len() < max_per_core {
                b.resize(max_per_core, Gxm3dVertex::default());
            }
        }
        let out_ptrs = [
            self.mc_buckets[0].as_mut_ptr() as usize,
            self.mc_buckets[1].as_mut_ptr() as usize,
            self.mc_buckets[2].as_mut_ptr() as usize,
        ];
        let bmin = -bounds_half;
        let step = (bounds_half * 2.0) / (n - 1) as f32;
        let job = Job::MarchingCubes {
            balls_ptr: balls.as_ptr() as usize,
            ball_count: balls.len(),
            n,
            bmin,
            step,
            iso: iso_level,
            cmode: color_mode,
            max_per_core,
            out_ptrs,
        };
        self.dispatch(job);
        let c0 = unsafe {
            run_mc_slice(0, job, &mut self.main_slab_a, &mut self.main_slab_b)
        };
        self.pool.mc_counts[0].store(c0, Ordering::Release);
        self.wait_workers();

        // Bulk copy cached buckets -> uncached GPU VBO!
        let mut written = 0usize;
        for ci in 0..WORKER_CORES {
            let cnt = self.pool.mc_counts[ci].load(Ordering::Acquire);
            let take = cnt.min(out.len() - written);
            if take > 0 {
                unsafe {
                    ptr::copy_nonoverlapping(
                        self.mc_buckets[ci].as_ptr(),
                        out.as_mut_ptr().add(written),
                        take,
                    );
                }
                written += take;
            }
        }

        self.stats.last_ms = t0.elapsed().as_secs_f32() * 1000.0;
        self.stats.last_verts = written as u32;
        self.stats.total_dispatches = self.stats.total_dispatches.wrapping_add(1);
        written
    }

    fn dispatch(&mut self, job: Job) {
        self.pool.done_count.store(0, Ordering::Release);
        self.epoch = self.epoch.wrapping_add(1);
        {
            let mut guard = self.pool.epoch.lock().unwrap();
            *guard = (self.epoch, job);
        }
        self.pool.wake.notify_all();
    }

    fn wait_workers(&self) {
        while self.pool.done_count.load(Ordering::Acquire) < WORKER_CORES - 1 {
            core::hint::spin_loop();
        }
    }
}

fn worker_loop(core_idx: usize, pool: Arc<PoolShared>) {
    let mut slab_a = vec![GridSample::default(); MAX_GRID * MAX_GRID];
    let mut slab_b = vec![GridSample::default(); MAX_GRID * MAX_GRID];
    let mut seen_epoch = 0u64;
    loop {
        let job = {
            let mut guard = pool.epoch.lock().unwrap();
            while guard.0 == seen_epoch {
                guard = pool.wake.wait(guard).unwrap();
            }
            seen_epoch = guard.0;
            guard.1
        };
        match job {
            Job::Particles { .. } => unsafe { run_particles_slice(core_idx, job) },
            Job::MarchingCubes { .. } => {
                let cnt = unsafe { run_mc_slice(core_idx, job, &mut slab_a, &mut slab_b) };
                pool.mc_counts[core_idx].store(cnt, Ordering::Release);
            }
            Job::None => {}
        }
        pool.done_count.fetch_add(1, Ordering::Release);
    }
}

unsafe fn run_particles_slice(core_idx: usize, job: Job) {
    let Job::Particles {
        seeds_ptr,
        out_ptr,
        total,
        time,
        curl_amp,
        swirl_speed,
    } = job
    else {
        return;
    };
    let chunk = total.div_ceil(WORKER_CORES);
    let start = core_idx * chunk;
    let end = (start + chunk).min(total);
    if start >= end {
        return;
    }
    let seeds = core::slice::from_raw_parts(seeds_ptr as *const ParticleSeed, total);
    let out = core::slice::from_raw_parts_mut(out_ptr as *mut Gxm3dVertex, total);

    for (seed, v) in seeds[start..end].iter().zip(out[start..end].iter_mut()) {
        let ang = seed.angle + time * seed.speed * swirl_speed;
        let wave = fast_sin(seed.radius * 0.48 - time * 1.35 + seed.arm_phase);
        let curl_r = seed.radius + wave * curl_amp * 0.55;
        let ca = fast_cos(ang);
        let sa = fast_sin(ang);

        let px = ca * curl_r;
        let pz = sa * curl_r;
        let py = seed.height
            + fast_cos(ang * 2.0 + time * 0.9 + seed.seed) * curl_amp * 0.42
            + fast_sin(seed.radius * 0.35 + time * 0.7) * 0.25;

        let pulse = 0.72 + 0.28 * fast_sin(time * 2.4 + seed.seed * 6.283_185);
        let (cr, cg, cb) = if seed.temp < 0.33 {
            (0.65 + 0.35 * pulse, 0.88 + 0.12 * pulse, 1.0)
        } else if seed.temp < 0.66 {
            (0.86 * pulse, 0.42 * pulse, 1.0 * pulse)
        } else {
            (1.0 * pulse, 0.76 * pulse, 0.44 * pulse)
        };

        *v = Gxm3dVertex {
            px,
            py,
            pz,
            nx: 0.0,
            ny: 1.0,
            nz: 0.0,
            u: 0.0,
            v: 0.0,
            r: cr,
            g: cg,
            b: cb,
            a: 0.95,
            tx: 1.0,
            ty: 0.0,
            tz: 0.0,
            tw: 1.0,
        };
    }
}

unsafe fn run_mc_slice(
    core_idx: usize,
    job: Job,
    slab_a: &mut [GridSample],
    slab_b: &mut [GridSample],
) -> usize {
    let Job::MarchingCubes {
        balls_ptr,
        ball_count,
        n,
        bmin,
        step,
        iso,
        cmode,
        max_per_core,
        out_ptrs,
    } = job
    else {
        return 0;
    };
    let total_slices = n - 1;
    let slice_per_core = total_slices.div_ceil(WORKER_CORES);
    let z0 = core_idx * slice_per_core;
    let z1 = ((core_idx + 1) * slice_per_core).min(total_slices);
    if z0 >= z1 {
        return 0;
    }
    let balls = core::slice::from_raw_parts(balls_ptr as *const [f32; 4], ball_count);
    let out = core::slice::from_raw_parts_mut(out_ptrs[core_idx] as *mut Gxm3dVertex, max_per_core);

    let nn = n * n;
    let sa = &mut slab_a[..nn];
    let sb = &mut slab_b[..nn];
    eval_mc_slice(sa, z0, n, bmin, step, balls);
    let mut elist = [EdgeVert::default(); 12];
    let mut written = 0usize;
    let mut flip = false;

    for z in z0..z1 {
        let (cur, nxt): (&mut [GridSample], &mut [GridSample]) = if flip { (sb, sa) } else { (sa, sb) };
        eval_mc_slice(nxt, z + 1, n, bmin, step, balls);
        let fz = bmin + z as f32 * step;
        let fz2 = fz + step;

        for y in 0..(n - 1) {
            let fy = bmin + y as f32 * step;
            let fy2 = fy + step;
            let r0 = y * n;
            let r1 = (y + 1) * n;

            for x in 0..(n - 1) {
                let c0 = &cur[r0 + x];
                let c1 = &cur[r0 + x + 1];
                let c2 = &cur[r1 + x + 1];
                let c3 = &cur[r1 + x];
                let c4 = &nxt[r0 + x];
                let c5 = &nxt[r0 + x + 1];
                let c6 = &nxt[r1 + x + 1];
                let c7 = &nxt[r1 + x];

                let mut ci = 0usize;
                if c0.val < iso { ci |= 1; }
                if c1.val < iso { ci |= 2; }
                if c2.val < iso { ci |= 4; }
                if c3.val < iso { ci |= 8; }
                if c4.val < iso { ci |= 16; }
                if c5.val < iso { ci |= 32; }
                if c6.val < iso { ci |= 64; }
                if c7.val < iso { ci |= 128; }

                let bits = MC_EDGE_TABLE[ci];
                if bits == 0 {
                    continue;
                }

                let fx = bmin + x as f32 * step;
                let fx2 = fx + step;

                if bits & 0x001 != 0 { elist[0]  = interp_edge(iso, fx,  fy,  fz,  c0, fx2, fy,  fz,  c1); }
                if bits & 0x002 != 0 { elist[1]  = interp_edge(iso, fx2, fy,  fz,  c1, fx2, fy2, fz,  c2); }
                if bits & 0x004 != 0 { elist[2]  = interp_edge(iso, fx2, fy2, fz,  c2, fx,  fy2, fz,  c3); }
                if bits & 0x008 != 0 { elist[3]  = interp_edge(iso, fx,  fy2, fz,  c3, fx,  fy,  fz,  c0); }
                if bits & 0x010 != 0 { elist[4]  = interp_edge(iso, fx,  fy,  fz2, c4, fx2, fy,  fz2, c5); }
                if bits & 0x020 != 0 { elist[5]  = interp_edge(iso, fx2, fy,  fz2, c5, fx2, fy2, fz2, c6); }
                if bits & 0x040 != 0 { elist[6]  = interp_edge(iso, fx2, fy2, fz2, c6, fx,  fy2, fz2, c7); }
                if bits & 0x080 != 0 { elist[7]  = interp_edge(iso, fx,  fy2, fz2, c7, fx,  fy,  fz2, c4); }
                if bits & 0x100 != 0 { elist[8]  = interp_edge(iso, fx,  fy,  fz,  c0, fx,  fy,  fz2, c4); }
                if bits & 0x200 != 0 { elist[9]  = interp_edge(iso, fx2, fy,  fz,  c1, fx2, fy,  fz2, c5); }
                if bits & 0x400 != 0 { elist[10] = interp_edge(iso, fx2, fy2, fz,  c2, fx2, fy2, fz2, c6); }
                if bits & 0x800 != 0 { elist[11] = interp_edge(iso, fx,  fy2, fz,  c3, fx,  fy2, fz2, c7); }

                let tri = &MC_TRI_TABLE[ci];
                let mut t = 0usize;
                while t < 15 && tri[t] != -1 {
                    if written + 3 > max_per_core {
                        return written;
                    }
                    out[written] = pack_mc_vertex(&elist[tri[t] as usize], cmode);
                    out[written + 1] = pack_mc_vertex(&elist[tri[t + 1] as usize], cmode);
                    out[written + 2] = pack_mc_vertex(&elist[tri[t + 2] as usize], cmode);
                    written += 3;
                    t += 3;
                }
            }
        }
        flip = !flip;
    }
    written
}

#[inline]
fn fast_sin(mut x: f32) -> f32 {
    const INV_2PI: f32 = 0.159_154_94;
    const TWO_PI: f32 = 6.283_185_5;
    let k = (x * INV_2PI + if x >= 0.0 { 0.5 } else { -0.5 }) as i32;
    x -= k as f32 * TWO_PI;
    let y = 1.273_239_5 * x - 0.405_284_73 * x * x.abs();
    0.225 * (y * y.abs() - y) + y
}

#[inline]
fn fast_cos(x: f32) -> f32 {
    fast_sin(x + 1.570_796_4)
}

fn eval_mc_slice(dst: &mut [GridSample], z: usize, n: usize, bmin: f32, step: f32, balls: &[[f32; 4]]) {
    let pz = bmin + z as f32 * step;
    for y in 0..n {
        let py = bmin + y as f32 * step;
        let row = &mut dst[y * n..(y + 1) * n];
        for (x, cell) in row.iter_mut().enumerate() {
            let px = bmin + x as f32 * step;
            let mut fsum = 0.0f32;
            let mut gx = 0.0f32;
            let mut gy = 0.0f32;
            let mut gz = 0.0f32;
            for b in balls {
                let dx = px - b[0];
                let dy = py - b[1];
                let dz = pz - b[2];
                let d2 = dx * dx + dy * dy + dz * dz + 0.015;
                let inv = 1.0 / d2;
                let contrib = b[3] * inv;
                fsum += contrib;
                let gscale = 2.0 * contrib * inv;
                gx += dx * gscale;
                gy += dy * gscale;
                gz += dz * gscale;
            }
            *cell = GridSample { val: fsum, gx, gy, gz };
        }
    }
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn interp_edge(
    iso: f32,
    x0: f32, y0: f32, z0: f32, s0: &GridSample,
    x1: f32, y1: f32, z1: f32, s1: &GridSample,
) -> EdgeVert {
    let denom = s1.val - s0.val;
    let mu = if denom.abs() > 1e-6 {
        ((iso - s0.val) / denom).clamp(0.0, 1.0)
    } else {
        0.5
    };
    let nx = s0.gx + mu * (s1.gx - s0.gx);
    let ny = s0.gy + mu * (s1.gy - s0.gy);
    let nz = s0.gz + mu * (s1.gz - s0.gz);
    let inv = 1.0 / (nx * nx + ny * ny + nz * nz + 1e-8).sqrt();
    EdgeVert {
        px: x0 + mu * (x1 - x0),
        py: y0 + mu * (y1 - y0),
        pz: z0 + mu * (z1 - z0),
        nx: nx * inv,
        ny: ny * inv,
        nz: nz * inv,
    }
}

#[inline]
fn pack_mc_vertex(e: &EdgeVert, color_mode: u32) -> Gxm3dVertex {
    let (r, g, b) = match color_mode {
        1 => (1.00, 0.84, 0.42),
        2 => (0.72 + 0.26 * e.nx, 0.82 + 0.16 * e.ny, 0.94 + 0.06 * e.nz),
        _ => (0.96, 0.97, 1.00),
    };
    Gxm3dVertex {
        px: e.px,
        py: e.py,
        pz: e.pz,
        nx: e.nx,
        ny: e.ny,
        nz: e.nz,
        u: e.px * 0.25 + 0.5,
        v: e.py * 0.25 + 0.5,
        r,
        g,
        b,
        a: 1.0,
        tx: 1.0,
        ty: 0.0,
        tz: 0.0,
        tw: 1.0,
    }
}
