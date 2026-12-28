use crate::res::Res;
use crate::{STATE, State};

fn with<R>(f: impl FnOnce(&mut State) -> R) -> R {
    STATE.with(|s| f(&mut s.borrow_mut()))
}

/// Static structures are copied into smaller ones while the scene goes on: the rays must not notice.
#[test]
#[ignore = "needs a GPU with ray queries, JavaScriptCore and the repository esbuild installation"]
fn rays_meet_a_mesh_while_its_structure_is_packed() {
    let esbuild = if cfg!(windows) { "node" } else { "../node_modules/.bin/esbuild" };
    let mut esbuild = std::process::Command::new(esbuild);
    if cfg!(windows) {
        esbuild.arg("../node_modules/esbuild/bin/esbuild");
    }
    let bundle = esbuild.args(["js/webgpu.ts", "--bundle", "--format=iife", "--target=es2019", "--global-name=web"]).output().unwrap();
    assert!(bundle.status.success(), "{}", String::from_utf8_lossy(&bundle.stderr));
    let gpu = crate::init(&Default::default()).unwrap();
    if !gpu.device.features().contains(crate::ray::FEATURES) {
        return;
    }
    crate::gpu::reset_errors();
    let cx = jsc::Context::new("ray-test");
    let c = cx.ctx();
    rt::begin_page(c);
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            rt::reset_page();
        }
    }
    let _reset = Reset;
    let native = c.object();
    c.global().set(c, "__native", native);
    crate::install(c, native);
    c.eval(&String::from_utf8(bundle.stdout).unwrap(), "webgpu.js").unwrap();
    let js = |source: &str| c.eval(source, "ray-test.js").unwrap();
    js(r#"
        __native.sys = {now: () => 0};
        web.installWebGPU();
        const device = new GPUDevice(), errors = [], N = 64, RAYS = 256;
        device.onuncapturederror = e => errors.push(e.error.message);
        const make = (array, usage) => { const b = device.createBuffer({size: array.byteLength, usage: usage | 8}); device.queue.writeBuffer(b, 0, array); return b; };
        // Slabs of N x N squares at different heights: 8192 triangles each.
        const slab = height => {
            const p = new Float32Array((N + 1) ** 2 * 3), idx = new Uint16Array(N * N * 6);
            for (let y = 0, i = 0; y <= N; y++) for (let x = 0; x <= N; x++) { p[i++] = x; p[i++] = height + (x * 7 + y * 3) % 5 * 0.01; p[i++] = y; }
            for (let y = 0, i = 0; y < N; y++) for (let x = 0; x < N; x++) { const a = y * (N + 1) + x; for (const v of [a, a + 1, a + N + 1, a + 1, a + N + 2, a + N + 1]) idx[i++] = v; }
            return {p: make(p, 32), idx: make(idx, 16), n: p.length / 3, count: idx.length};
        };
        const small = {p: make(new Float32Array([0, 9, 0, 1, 9, 0, 0, 9, 1]), 32), n: 3}, meshes = [];
        const scene = device.createRayScene();
        const out = device.createBuffer({size: RAYS * 8, usage: 128 | 4});
        const module = device.createShaderModule({code: `enable wgpu_ray_query;
            @group(0) @binding(0) var scene: acceleration_structure; @group(0) @binding(1) var<storage, read_write> out: array<vec2f>;
            @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
                let at = vec3f(0.31 + 3.97 * f32(id.x % 16u), 20.0, 0.27 + 3.97 * f32(id.x / 16u));
                var q: ray_query; rayQueryInitialize(&q, scene, RayDesc(0u, 255u, 0.0, 100.0, at, vec3f(0.0, -1.0, 0.0))); rayQueryProceed(&q);
                let hit = rayQueryGetCommittedIntersection(&q); out[id.x] = vec2f(hit.t, f32(hit.primitive_index));
            }`});
        const pipe = device.createComputePipeline({layout: 'auto', compute: {module, entryPoint: 'main'}});
        const at = (x, y) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1];
        let frames = 0;
        // Something moves in every frame. A new slab comes in some, over the last one.
        const frame = () => {
            if (frames % 4 === 0 && meshes.length < 6) meshes.push(slab(meshes.length));
            scene.begin();
            meshes.forEach((m, i) => scene.add(i + 1, m.p, m.n, 1, m.idx, m.count, 2, 1, 255, at(0, 0)));
            scene.add(100, small.p, 3, 1, null, 0, 0, 0, 255, at(1000 + frames, 0));
            scene.build();
            const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
            pass.setPipeline(pipe);
            pass.setBindGroup(0, device.createBindGroup({layout: pipe.getBindGroupLayout(0), entries: [{binding: 0, resource: scene}, {binding: 1, resource: {buffer: out}}]}));
            pass.dispatchWorkgroups(RAYS); pass.end();
            device.queue.submit([enc.finish()]);
            frames++;
        };
    "#);
    let out = js("out._id").to_u32(c);
    let id = js("scene._id").to_u32(c);
    let packed = || {
        with(|st| {
            let Some(Res::RayScene(scene)) = st.slab.get(id) else { unreachable!() };
            scene.packed()
        })
    };
    let read = || {
        let source = with(|st| st.slab.buffer(out).unwrap().buf.clone());
        let copy = gpu.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: 256 * 8, usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST, mapped_at_creation: false });
        let mut enc = gpu.device.create_command_encoder(&Default::default());
        enc.copy_buffer_to_buffer(&source, 0, &copy, 0, 256 * 8);
        gpu.queue.submit([enc.finish()]);
        copy.slice(..).map_async(wgpu::MapMode::Read, |r| r.unwrap());
        gpu.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        let bytes = copy.slice(..).get_mapped_range().unwrap().to_vec();
        bytes.as_chunks::<8>().0.iter().map(|b| [f32::from_le_bytes(b[..4].try_into().unwrap()), f32::from_le_bytes(b[4..].try_into().unwrap())]).collect::<Vec<_>>()
    };
    let mut most = 0;
    for frame in 0..40 {
        js("frame()");
        crate::end_window_frame();
        crate::wait_idle();
        assert_eq!(js("errors.join()").to_string(c), "", "frame {frame}");
        let top = (frame / 4).min(5) as f32;
        for (i, [t, primitive]) in read().into_iter().enumerate() {
            assert!((t - (20. - top)).abs() < 0.05, "frame {frame}, ray {i}: {t} instead of {}", 20. - top);
            let (x, y) = (0.31 + 3.97 * (i % 16) as f32, 0.27 + 3.97 * (i / 16) as f32);
            assert_eq!(primitive as usize / 2, y as usize * 64 + x as usize, "frame {frame}, ray {i}");
        }
        most = most.max(packed().0);
    }
    assert_eq!(packed(), (6, 7), "all slabs are packed, and the single triangle is not");
    assert_eq!(most, 6);
}
