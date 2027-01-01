//! Meshes of clusters against ordinary ones: the same rays have to meet the same triangles. With `THREERT_BENCH=<k clusters>`
//! it also says what each kind costs (`--nocapture`, a release build, nothing else on the GPU).
#![cfg(any(windows, target_os = "linux"))]
mod common;

use std::time::Instant;
use threert_gpu::GpuContext;
use threert_rt_scene::clusters::{CLUSTER_STORAGE, ClusterApi, ClusterMesh, ClusterPool, Instance, OPAQUE, Part, Shape, To, TriangleCluster, View, room, storage};
use threert_rt_scene::{Faces, MeshUsage, RayScene, TriangleBuffers, TriangleMesh};
use wgpu::BufferUsages as U;
use wgpu::util::DeviceExt;

const WIDE: u32 = 8;
const DEEP: u32 = 4;
const TRIANGLES: u32 = WIDE * DEEP * 2;
const VERTICES: u32 = (WIDE + 1) * (DEEP + 1);
const WORLD: [f32; 12] = [1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0.];

fn bytes<T: Copy>(data: &[T]) -> &[u8] {
    // SAFETY: plain numbers without gaps.
    unsafe { std::slice::from_raw_parts(data.as_ptr().cast(), size_of_val(data)) }
}
fn height(x: f32, z: f32) -> f32 {
    0.4 * (x * 1.7).sin() * (z * 1.3).cos() + 0.05 * (x * 19.).sin() * (z * 23.).sin() + 0.004 * (x * 211. + z * 97.).sin()
}

struct Sheet {
    clusters: u32,
    side: f32,
    positions: Vec<f32>,
    /// Of every cluster the same.
    corners: Vec<u8>,
    /// Of all triangles together.
    index: Vec<u32>,
}
fn sheet(across: u32) -> Sheet {
    let (columns, rows, side) = (across, across * 2, 10.);
    let step = [side / (columns * WIDE) as f32, side / (rows * DEEP) as f32];
    let mut positions = Vec::new();
    for r in 0..rows {
        for c in 0..columns {
            for j in 0..=DEEP {
                for i in 0..=WIDE {
                    let (x, z) = ((c * WIDE + i) as f32 * step[0], (r * DEEP + j) as f32 * step[1]);
                    positions.extend([x, height(x, z), z]);
                }
            }
        }
    }
    let mut corners = Vec::new();
    for j in 0..DEEP as u8 {
        for i in 0..WIDE as u8 {
            let (a, w) = (j * (WIDE as u8 + 1) + i, WIDE as u8 + 1);
            corners.extend([a, a + w, a + 1, a + 1, a + w, a + w + 1]);
        }
    }
    let clusters = columns * rows;
    let index = (0..clusters).flat_map(|c| corners.iter().map(move |&k| c * VERTICES + u32::from(k))).collect();
    Sheet { clusters, side, positions, corners, index }
}

fn read<T: Copy + Default>(gpu: &GpuContext, from: &wgpu::Buffer, count: usize) -> Vec<T> {
    let size = (count * size_of::<T>()) as u64;
    let to = gpu.device.create_buffer(&wgpu::BufferDescriptor { label: None, size, usage: U::MAP_READ | U::COPY_DST, mapped_at_creation: false });
    let mut e = gpu.device.create_command_encoder(&Default::default());
    e.copy_buffer_to_buffer(from, 0, &to, 0, size);
    gpu.queue.submit([e.finish()]);
    to.slice(..).map_async(wgpu::MapMode::Read, |r| r.unwrap());
    gpu.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    let data = to.slice(..).get_mapped_range().unwrap();
    let mut out = vec![T::default(); count];
    // SAFETY: plain numbers of the right length.
    unsafe { std::ptr::copy_nonoverlapping(data.as_ptr(), out.as_mut_ptr().cast(), size as usize) };
    out
}

/// Milliseconds that the GPU takes for what `record` writes into an encoder of its own, the median of some runs.
fn timed(gpu: &GpuContext, runs: usize, mut record: impl FnMut(&mut wgpu::CommandEncoder)) -> f64 {
    let mut all: Vec<f64> = (0..runs)
        .map(|_| {
            let mut e = gpu.device.create_command_encoder(&Default::default());
            record(&mut e);
            let e = e.finish();
            gpu.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
            let start = Instant::now();
            gpu.queue.submit([e]);
            gpu.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
            start.elapsed().as_secs_f64() * 1e3
        })
        .collect();
    all.sort_by(f64::total_cmp);
    all[runs / 2]
}

const RAYS: u32 = 512;
/// Which triangle each ray meets, and how far away.
fn trace(gpu: &GpuContext, scene: &RayScene, side: f32, clustered: bool) -> (Vec<[u32; 2]>, f64) {
    let d = &gpu.device;
    let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: None,
        source: wgpu::ShaderSource::Wgsl(format!("enable wgpu_ray_query;
@group(0) @binding(0) var scene: acceleration_structure;
@group(0) @binding(1) var<storage, read_write> out: array<vec2u>;
@compute @workgroup_size(8,8) fn probe(@builtin(global_invocation_id) id: vec3u) {{
    let at = (vec2f(id.xy) + 0.37) / {RAYS}.0 * {side:?};
    let d = normalize(vec3f(0.31, -1.0, 0.17));
    var q: ray_query;
    rayQueryInitialize(&q, scene, RayDesc(1u, 255u, 0.0, 100.0, vec3f(at.x, 3.0, at.y) - d, d));
    rayQueryProceed(&q);
    let h = rayQueryGetCommittedIntersection(&q);
    let tri = select(h.primitive_index, h.geometry_index * {TRIANGLES}u + h.primitive_index, {clustered});
    out[id.y * {RAYS}u + id.x] = select(vec2u(~0u), vec2u(tri, bitcast<u32>(h.t)), h.kind != 0u);
}}").into()),
    });
    let pipeline = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: None, layout: None, module: &module, entry_point: None, compilation_options: Default::default(), cache: None,
    });
    let out = d.create_buffer(&wgpu::BufferDescriptor { label: None, size: u64::from(RAYS * RAYS) * 8, usage: U::STORAGE | U::COPY_SRC, mapped_at_creation: false });
    let bind = d.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout: &pipeline.get_bind_group_layout(0),
        entries: &[
            wgpu::BindGroupEntry { binding: 0, resource: scene.handle().as_binding() },
            wgpu::BindGroupEntry { binding: 1, resource: out.as_entire_binding() },
        ],
    });
    let ms = timed(gpu, 9, |e| {
        let mut p = e.begin_compute_pass(&Default::default());
        p.set_pipeline(&pipeline);
        p.set_bind_group(0, &bind, &[]);
        for _ in 0..8 {
            p.dispatch_workgroups(RAYS / 8, RAYS / 8, 1);
        }
    });
    (read(gpu, &out, (RAYS * RAYS) as usize), ms / 8.)
}

fn top(gpu: &GpuContext, blas: &wgpu::Blas) -> RayScene {
    let mut scene = RayScene::new(&gpu.device, 1, wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE);
    scene.place(0, blas, WORLD, 0, 255, Faces::Both);
    let mut e = gpu.device.create_command_encoder(&Default::default());
    scene.encode(&mut e, &[]);
    gpu.queue.submit([e.finish()]);
    scene
}

#[test]
fn rays_meet_the_triangles_of_clusters() {
    let Some(gpu) = common::gpu() else { return };
    let Some(api) = ClusterApi::of(&gpu.device) else {
        eprintln!("No clusters on this device");
        return;
    };
    eprintln!("{:?}", api.limits);
    let bench = std::env::var("THREERT_BENCH").ok().and_then(|v| v.parse::<f32>().ok());
    let across = bench.map_or(16, |k| (k * 512.).sqrt() as u32);
    let sheet = sheet(across);
    let (n, d) = (sheet.clusters, &gpu.device);
    let init = |data: &[u8], usage| d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: data, usage });
    let empty = |size: u64, usage| storage(d, &gpu.queue, "test", size, usage);
    let positions = init(bytes(&sheet.positions), U::BLAS_INPUT);
    let corners = init(&sheet.corners, U::BLAS_INPUT);
    let index = init(bytes(&sheet.index), U::BLAS_INPUT);

    // The clusters.
    let shape = Shape { triangles: TRIANGLES, vertices: VERTICES, geometry_index: n - 1, truncated: 0 };
    let (at, of) = (api.address(Part::of(&positions)), api.address(Part::of(&corners)));
    let infos: Vec<_> = (0..n)
        .map(|i| TriangleCluster {
            cluster_id: i,
            counts: TRIANGLES | VERTICES << 9 | 1 << 24,
            geometry: i | OPAQUE,
            vertex_stride: 12,
            index_stride: 1,
            indices: of,
            vertices: at + u64::from(i) * u64::from(VERTICES) * 12,
            ..Default::default()
        })
        .collect();
    let infos = init(bytes(&infos), U::BLAS_INPUT);
    let batch = n.min(8192);
    let need = api.cluster_sizes(batch, shape);
    let batches = n.div_ceil(batch);
    let result = need.result.next_multiple_of(api.limits.cluster_alignment);
    let data = empty(result * u64::from(batches), CLUSTER_STORAGE);
    let scratch = empty(need.scratch + api.limits.scratch_alignment, CLUSTER_STORAGE | U::STORAGE);
    let places = empty(u64::from(n) * 8, CLUSTER_STORAGE | U::STORAGE | U::COPY_SRC);
    let sizes = empty(u64::from(n) * 4, CLUSTER_STORAGE | U::STORAGE | U::COPY_SRC);
    let ms = timed(&gpu, if bench.is_some() { 5 } else { 1 }, |e| {
        for b in 0..batches {
            let (first, count) = (b * batch, batch.min(n - b * batch));
            api.wait(e);
            let to = To::Packed(Part::at(&data, result * u64::from(b)), Part::at(&places, u64::from(first) * 8), Some(Part::at(&sizes, u64::from(first) * 4)));
            api.build_clusters(e, count, shape, Part::at(&infos, u64::from(first) * 64), None, Part::of(&scratch), to);
        }
        api.wait(e);
    });
    let each: Vec<u32> = read(&gpu, &sizes, n as usize);
    let total: u64 = each.iter().map(|&s| u64::from(s)).sum();
    assert!(each.iter().all(|&s| s > 0));
    let tris = f64::from(n * TRIANGLES);
    let at: Vec<u64> = read(&gpu, &places, n as usize);
    let gaps = at.windows(2).zip(&each).filter(|(a, size)| a[1] != a[0] + u64::from(**size)).count();
    println!("clusters: {gaps} gaps, the first at {:x?} of {:x}, sizes {:?}", &at[..6], api.address(Part::of(&data)), &each[..6]);
    println!("{n} clusters, {:.2} M triangles", tris / 1e6);
    println!("clusters: {ms:.2} ms, {:.1} bytes a triangle on average (most {}, room asked for {} a cluster)",
        total as f64 / tris, each.iter().max().unwrap(), need.result / u64::from(batch));

    // All of them as one mesh.
    let list = ClusterMesh { count: n, stride: 8, references: api.address(Part::of(&places)) };
    let list = init(bytes(&[list]), U::BLAS_INPUT);
    let need = api.mesh_sizes(1, n, n);
    let mesh = room(d, need.result);
    let to = init(bytes(&[mesh.handle().unwrap()]), U::BLAS_INPUT);
    let scratch = empty(need.scratch + api.limits.scratch_alignment, CLUSTER_STORAGE | U::STORAGE);
    let ms = timed(&gpu, 9, |e| {
        api.wait(e);
        api.build_meshes(e, 1, n, n, Part::of(&list), Part::of(&scratch), To::Places(Part::of(&to)));
        api.wait(e);
        // SAFETY: that has just been recorded.
        unsafe { e.mark_acceleration_structures_built([&mesh], []) };
    });
    println!("mesh of clusters: {ms:.3} ms, {:.1} MB, scratch {:.1} MB", need.result as f64 / 1e6, need.scratch as f64 / 1e6);
    let (ours, ours_ms) = trace(&gpu, &top(&gpu, &mesh), sheet.side, true);

    // The same as an ordinary one.
    let size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: n * VERTICES,
        index_format: Some(wgpu::IndexFormat::Uint32),
        index_count: Some(n * TRIANGLES * 3),
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    for usage in [MeshUsage::Static, MeshUsage::Dynamic] {
        let plain = TriangleMesh::new(d, vec![(0, size.clone())], usage);
        let sizes = plain.handle().build_sizes().unwrap();
        let ms = timed(&gpu, if bench.is_some() { 5 } else { 1 }, |e| {
            let entry = plain.entry(TriangleBuffers { vertices: &positions, first_vertex: 0, vertex_stride: 12, indices: Some(&index), first_index: 0 });
            e.build_acceleration_structures([&entry], []);
        });
        let (theirs, theirs_ms) = trace(&gpu, &top(&gpu, plain.handle()), sheet.side, false);
        println!("ordinary, {usage:?}: {ms:.2} ms, {:.1} MB ({:.1} bytes a triangle), scratch {:.1} MB", sizes.acceleration_structure_size as f64 / 1e6,
            sizes.acceleration_structure_size as f64 / tris, sizes.build_scratch_size as f64 / 1e6);
        println!("{} rays: {ours_ms:.3} ms through clusters, {theirs_ms:.3} ms", RAYS * RAYS);
        let hit = theirs.iter().filter(|h| h[0] != u32::MAX).count();
        assert!(hit > ours.len() / 2);
        // A ray through an edge may go to either side.
        let same = ours.iter().zip(&theirs).filter(|(a, b)| a[0] == b[0]).count();
        let far = ours.iter().zip(&theirs).filter(|(a, b)| (a[0] == u32::MAX) != (b[0] == u32::MAX) || (a[0] != u32::MAX && (f32::from_bits(a[1]) - f32::from_bits(b[1])).abs() > 1e-4)).count();
        println!("{hit} hits, {same} of {} the same, {far} elsewhere", ours.len());
        assert!(same * 1000 >= ours.len() * 999 && far * 10000 <= ours.len());
    }
}

/// The sheets one after the other in a pool as a page has it, each a level of detail of the next.
fn pool(gpu: &GpuContext, sheets: &[&Sheet]) -> (wgpu::Buffer, wgpu::Buffer, u32) {
    let (mut vertices, mut triangles, mut before) = (Vec::new(), Vec::new(), 0u32);
    for sheet in sheets {
        vertices.extend(sheet.positions.chunks_exact(3).flat_map(|p| [p[0], p[1], p[2], 0., 0., 0., 0., 0.]));
        triangles.extend(sheet.index.iter().map(|i| i + before));
        before += sheet.positions.len() as u32 / 3;
    }
    let init = |data: &[u8]| gpu.device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: data, usage: U::STORAGE });
    (init(bytes(&vertices)), init(bytes(&triangles)), triangles.len() as u32 / 192)
}
fn details(sheet: &Sheet, error: f32, parent: f32) -> Vec<f32> {
    let sphere = [5., 0., 5., 1.];
    (0..sheet.clusters).flat_map(|_| [sphere, sphere, [error, parent, 0., 0.]].concat()).collect()
}
/// An ordinary scene with a small mesh in every slot.
fn stand_in(gpu: &GpuContext, slots: &[[f32; 12]]) -> RayScene {
    let (scene, e) = stand_in_soon(gpu, slots);
    gpu.queue.submit([e.finish()]);
    scene
}
/// The same with its first build still to be submitted.
fn stand_in_soon(gpu: &GpuContext, slots: &[[f32; 12]]) -> (RayScene, wgpu::CommandEncoder) {
    let d = &gpu.device;
    let positions = d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: bytes(&[0f32, 0., 0., 1., 0., 0., 0., 0., 1.]), usage: U::BLAS_INPUT });
    let size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3, vertex_count: 3, index_format: None, index_count: None, flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let mesh = TriangleMesh::new(d, vec![(0, size)], MeshUsage::Static);
    let mut scene = RayScene::new_placeable(d, slots.len() as u32, wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE);
    for (i, world) in slots.iter().enumerate() {
        scene.place(i, mesh.handle(), *world, i as u32, 255, Faces::Both);
    }
    let mut e = d.create_command_encoder(&Default::default());
    let entry = mesh.entry(TriangleBuffers { vertices: &positions, first_vertex: 0, vertex_stride: 12, indices: None, first_index: 0 });
    scene.encode(&mut e, &[entry]);
    (scene, e)
}
fn frame(gpu: &GpuContext, pool: &mut ClusterPool, scene: &mut RayScene, view: &View, list: &[Instance]) -> f64 {
    let first = gpu.device.create_command_encoder(&Default::default());
    let (mut done, last) = pool.build(&gpu.device, first, scene, view, list);
    done.push(last.finish());
    gpu.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    let start = Instant::now();
    gpu.queue.submit(done);
    gpu.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    start.elapsed().as_secs_f64() * 1e3
}

#[test]
fn a_pool_gives_rays_the_detail_that_is_asked_for() {
    let Some(gpu) = common::gpu() else { return };
    let bench = std::env::var("THREERT_BENCH").ok().and_then(|v| v.parse::<f32>().ok());
    let across = bench.map_or(64, |k| (k * 512.).sqrt() as u32);
    let (coarse, fine) = (sheet(8), sheet(across));
    let (vertices, triangles, n) = pool(&gpu, &[&coarse, &fine]);
    let Some(mut pool) = ClusterPool::new(&gpu.device, &gpu.queue, &vertices, &triangles, n, 4 << 30) else {
        eprintln!("No clusters on this device");
        return;
    };
    for count in [1, 64, 4096] {
        eprintln!("{count} meshes of {} clusters: {:?}", 1 << 20, pool.mesh_sizes(count, 1 << 20));
    }
    let scene = |blas: &Sheet| {
        let d = &gpu.device;
        let init = |data: &[u8]| d.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: None, contents: data, usage: U::BLAS_INPUT });
        let (positions, index) = (init(bytes(&blas.positions)), init(bytes(&blas.index)));
        let size = wgpu::BlasTriangleGeometrySizeDescriptor {
            vertex_format: wgpu::VertexFormat::Float32x3, vertex_count: blas.clusters * VERTICES, index_format: Some(wgpu::IndexFormat::Uint32),
            index_count: Some(blas.clusters * TRIANGLES * 3), flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
        };
        let plain = TriangleMesh::new(d, vec![(0, size)], MeshUsage::Static);
        let mut e = d.create_command_encoder(&Default::default());
        let entry = plain.entry(TriangleBuffers { vertices: &positions, first_vertex: 0, vertex_stride: 12, indices: Some(&index), first_index: 0 });
        e.build_acceleration_structures([&entry], []);
        gpu.queue.submit([e.finish()]);
        trace(&gpu, &top(&gpu, plain.handle()), blas.side, false).0
    };
    let (far, near) = (scene(&coarse), scene(&fine));
    assert!(pool.write(&gpu.device, 0, &details(&coarse, 0.1, 3e38)));
    assert!(pool.write(&gpu.device, coarse.clusters, &details(&fine, 0.01, 0.1)));
    // The other slots are copies that stand elsewhere.
    let copies = if bench.is_some() { 256 } else { 3 };
    let mut slots = vec![WORLD; copies];
    for (i, w) in slots.iter_mut().enumerate() { w[3] = 20. * i as f32; }
    let mut scene = stand_in(&gpu, &slots);
    let at = |height: f32| View { eye: [5., height, 5.], lod_scale: 1000., threshold: 1., orthographic: false };
    let list: Vec<_> = (0..copies as u32).map(|slot| Instance { slot, base: 0, count: n, finest: 0.01, cutout: false }).collect();
    let same = |scene: &RayScene, known: &[[u32; 2]], skip: u32, what: &str| {
        let ours = trace(&gpu, scene, 10., true).0;
        let same = ours.iter().zip(known).filter(|(a, b)| a[0].wrapping_sub(if a[0] == u32::MAX { 0 } else { skip }) == b[0]).count();
        println!("{what}: {same} of {} rays the same", ours.len());
        assert!(same * 1000 >= ours.len() * 999);
    };
    let ms = frame(&gpu, &mut pool, &mut scene, &at(20.), &list[..1]);
    println!("{n} clusters arrive: {ms:.2} ms");
    same(&scene, &near, coarse.clusters * TRIANGLES, "near");
    frame(&gpu, &mut pool, &mut scene, &at(2000.), &list);
    println!("{:?}", pool.stats());
    same(&scene, &far, 0, "far");
    let mut all: Vec<_> = (0..9).map(|i| frame(&gpu, &mut pool, &mut scene, &at(20. + i as f32), &list)).collect();
    all.sort_by(f64::total_cmp);
    frame(&gpu, &mut pool, &mut scene, &at(20.), &list);
    println!("{copies} instances, {} clusters to look at: {:.2} ms a frame, {:?}", u64::from(n) * copies as u64, all[4], pool.stats());
    same(&scene, &near, coarse.clusters * TRIANGLES, "near, all");
    // Nothing of it has an error that small.
    pool.write(&gpu.device, 0, &details(&coarse, 0.1, 0.1));
    frame(&gpu, &mut pool, &mut scene, &at(2000.), &list);
    println!("same: the frame of nothing is done");
    assert!(trace(&gpu, &scene, 10., true).0.iter().all(|h| h[0] == u32::MAX));
    println!("same: nothing is met");
    // What is discarded and written again is where it was.
    pool.discard(0, n);
    assert!(pool.write(&gpu.device, 0, &details(&coarse, 0.1, 3e38)));
    assert!(pool.write(&gpu.device, coarse.clusters, &details(&fine, 0.01, 0.1)));
    frame(&gpu, &mut pool, &mut scene, &at(20.), &list);
    same(&scene, &near, coarse.clusters * TRIANGLES, "again");
    // A scene gets them in the submission that builds it, and when it is built again.
    let (mut soon, first) = stand_in_soon(&gpu, &slots[..1]);
    let (mut done, last) = pool.build(&gpu.device, first, &mut soon, &at(20.), &list[..1]);
    done.push(last.finish());
    gpu.queue.submit(done);
    same(&soon, &near, coarse.clusters * TRIANGLES, "with its first build");
    let mut first = gpu.device.create_command_encoder(&Default::default());
    soon.update(0, slots[0], Some(1));
    soon.encode(&mut first, &[]);
    let (mut done, last) = pool.build(&gpu.device, first, &mut soon, &at(20.), &list[..1]);
    done.push(last.finish());
    gpu.queue.submit(done);
    same(&soon, &near, coarse.clusters * TRIANGLES, "built again");
    frame(&gpu, &mut pool, &mut scene, &at(20.), &list);
    println!("{:?}", pool.stats());
}
