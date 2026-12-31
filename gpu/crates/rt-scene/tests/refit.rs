//! Exercise the actual traversal result as well as command validation.
//! The four rays start at x = 0, 1, 2, 3 and return the hit instance ID.
mod common;

use BuildMode::{Build, Update};
use threert_gpu::GpuContext;
use threert_rt_scene::{BuildMode, Faces, InstanceLayout, MeshUsage, RayScene, TriangleBuffers, TriangleMesh};
use wgpu::AccelerationStructureFlags as Flags;

const WORLD: [f32; 12] = [1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0.];

fn mesh(device: &wgpu::Device, usage: MeshUsage) -> TriangleMesh {
    let size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: 3,
        index_format: None,
        index_count: None,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    TriangleMesh::new(device, vec![(0, size)], usage)
}

fn vertices(gpu: &GpuContext, x: f32) -> wgpu::Buffer {
    let buf = gpu.device.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: 64,
        mapped_at_creation: false,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::BLAS_INPUT,
    });
    move_vertices(gpu, &buf, x);
    buf
}

fn move_vertices(gpu: &GpuContext, buf: &wgpu::Buffer, x: f32) {
    let bytes: Vec<_> = [x - 0.4, -0.5, 2., x + 0.4, -0.5, 2., x, 0.5, 2.]
        .into_iter()
        .flat_map(f32::to_le_bytes)
        .collect();
    gpu.queue.write_buffer(buf, 0, &bytes);
}

fn encode(
    gpu: &GpuContext,
    mesh: &TriangleMesh,
    vertices: &wgpu::Buffer,
    stride: u64,
    mode: BuildMode,
    top: Option<(&RayScene, BuildMode)>,
) -> wgpu::CommandBuffer {
    let mut e = gpu.device.create_command_encoder(&Default::default());
    let entry = mesh.entry(TriangleBuffers {
        vertices,
        first_vertex: 0,
        vertex_stride: stride,
        indices: None,
        first_index: 0,
    });
    if let Some((tlas, top_mode)) = top {
        tlas.encode_with_modes(&mut e, [(&entry, mode)], top_mode);
    } else {
        e.build_acceleration_structures_with_modes([(&entry, mode)], []);
    }
    e.finish()
}

fn top_only(gpu: &GpuContext, tlas: &RayScene, mode: BuildMode) -> wgpu::CommandBuffer {
    let mut e = gpu.device.create_command_encoder(&Default::default());
    tlas.encode_with_modes(&mut e, [], mode);
    e.finish()
}

fn hits(gpu: &GpuContext, tlas: &wgpu::Tlas) -> [u32; 4] {
    read(gpu, &trace(gpu, tlas, 1))
}

/// Submit four rays, `rounds` times over. An instance they do not hit in every round counts as none.
fn trace(gpu: &GpuContext, tlas: &wgpu::Tlas, rounds: u32) -> wgpu::Buffer {
    rays(gpu, tlas, rounds, 1., 1)
}

/// What rays that cull triangles facing away hit from the front and from behind, 1000 more where `front_face` is true.
fn sides(gpu: &GpuContext, tlas: &RayScene) -> [[u32; 4]; 2] {
    [-1., 1.].map(|z| read(gpu, &rays(gpu, tlas, 1, z, 0x11)))
}

fn rays(gpu: &GpuContext, tlas: &wgpu::Tlas, rounds: u32, z: f32, flags: u32) -> wgpu::Buffer {
    let d = &gpu.device;
    let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: None,
        source: wgpu::ShaderSource::Wgsl((format!("enable wgpu_ray_query;\nconst ROUNDS = {rounds}u;\nconst Z = {z:?};\nconst FLAGS = {flags}u;\n") + r#"
        @group(0) @binding(0) var scene: acceleration_structure;
        @group(0) @binding(1) var<storage, read_write> hits: array<u32,4>;
        @compute @workgroup_size(4) fn probe(@builtin(local_invocation_index) i:u32) {
            var seen = ~0u;
            for (var n = 0u; n < ROUNDS; n++) {
                var q: ray_query;
                rayQueryInitialize(&q, scene, RayDesc(FLAGS, 1u, 0., 10., vec3f(f32(i) + f32(n) * 1e-9,0.,2. - 2. * Z), vec3f(0.,0.,Z)));
                rayQueryProceed(&q);
                let hit = rayQueryGetCommittedIntersection(&q);
                let front = select(0u, 1000u, FLAGS != 1u && hit.front_face);
                seen &= select(0u, hit.instance_custom_data + front, hit.kind != 0u);
            }
            hits[i] = seen;
        }"#).into()),
    });
    let p = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: None,
        layout: None,
        module: &module,
        entry_point: Some("probe"),
        compilation_options: Default::default(),
        cache: None,
    });
    let buffer = |usage| {
        d.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: 16,
            usage,
            mapped_at_creation: false,
        })
    };
    let out = buffer(wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC);
    let read = buffer(wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST);
    let group = d.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout: &p.get_bind_group_layout(0),
        entries: &[
            wgpu::BindGroupEntry {
                binding: 0,
                resource: tlas.as_binding(),
            },
            wgpu::BindGroupEntry {
                binding: 1,
                resource: out.as_entire_binding(),
            },
        ],
    });
    let mut e = d.create_command_encoder(&Default::default());
    {
        let mut pass = e.begin_compute_pass(&Default::default());
        pass.set_pipeline(&p);
        pass.set_bind_group(0, &group, &[]);
        pass.dispatch_workgroups(1, 1, 1);
    }
    e.copy_buffer_to_buffer(&out, 0, &read, 0, 16);
    gpu.queue.submit([e.finish()]);
    read
}

fn read(gpu: &GpuContext, read: &wgpu::Buffer) -> [u32; 4] {
    let d = &gpu.device;
    let slice = read.slice(..);
    slice.map_async(wgpu::MapMode::Read, |r| r.unwrap());
    d.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    let bytes = slice.get_mapped_range().unwrap();
    std::array::from_fn(|i| u32::from_le_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap()))
}

fn rejected(gpu: &GpuContext, why: &str, submit: impl FnOnce()) {
    let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
    submit();
    let error = pollster::block_on(scope.pop())
        .expect("a validation error")
        .to_string();
    assert!(error.contains(why), "expected {why}, got {error}");
}

#[test]
fn rebuilding_with_one_pose_keeps_the_other_meshes_visible() {
    let Some(g) = common::gpu() else { return };
    let wall = mesh(&g.device, MeshUsage::Static);
    let pose = mesh(&g.device, MeshUsage::Deforming);
    let a = vertices(&g, 0.);
    let b = vertices(&g, 1.);
    let mut scene = RayScene::new(&g.device, 32, Flags::PREFER_FAST_TRACE);
    scene.place(0, wall.handle(), WORLD, 41, 1, Faces::Both);
    scene.place(1, pose.handle(), WORLD, 42, 1, Faces::Both);
    let mut far = WORLD;
    far[3] = 3.;
    scene.place(9, wall.handle(), far, 43, 1, Faces::Both);
    let input = |vertices| TriangleBuffers {
        vertices,
        first_vertex: 0,
        vertex_stride: 12,
        indices: None,
        first_index: 0,
    };
    let mut encoder = g.device.create_command_encoder(&Default::default());
    scene.encode(
        &mut encoder,
        &[wall.entry(input(&a)), pose.entry(input(&b))],
    );
    g.queue.submit([encoder.finish()]);
    assert_eq!(hits(&g, &scene), [41, 42, 0, 43]);

    // No instance edits. The build reads the unchanged wall indirectly.
    // A separate trace submission cannot supply residency for that build.
    move_vertices(&g, &b, 2.);
    g.queue
        .submit([encode(&g, &pose, &b, 12, Update, Some((&scene, Build)))]);
    assert_eq!(hits(&g, &scene), [41, 0, 42, 43]);
    g.queue.submit([top_only(&g, &scene, Build)]);
    assert_eq!(hits(&g, &scene), [41, 0, 42, 43]);
}

#[test]
fn pose_refits_move_real_hits_and_sparse_tlas_edits_recover() {
    let Some(g) = common::gpu() else { return };
    let d = &g.device;
    let m = mesh(d, MeshUsage::Deforming);
    let v = vertices(&g, 0.);
    assert_eq!(m.plan(None, [1, 9]), Some(Build));
    assert_eq!(m.plan(Some([1, 9]), [1, 9]), None);
    assert_eq!(m.plan(Some([1, 9]), [2, 9]), Some(Update));
    assert_eq!(m.plan(Some([1, 9]), [1, 10]), Some(Build));
    assert_eq!(m.plan(Some([1, 9]), [2, 10]), Some(Build));
    let mut t = RayScene::new(d, 32, Flags::ALLOW_UPDATE | Flags::PREFER_FAST_TRACE);
    t.place(0, m.handle(), WORLD, 7, 1, Faces::Both);
    g.queue
        .submit([encode(&g, &m, &v, 12, Build, Some((&t, Build)))]);
    assert_eq!(hits(&g, &t), [7, 0, 0, 0]);
    move_vertices(&g, &v, 1.);
    g.queue
        .submit([encode(&g, &m, &v, 12, Update, Some((&t, Build)))]);
    assert_eq!(hits(&g, &t), [0, 7, 0, 0]);
    let mut x = WORLD;
    x[3] = 1.;
    t.update(0, x, None);
    g.queue.submit([top_only(&g, &t, Update)]);
    assert_eq!(hits(&g, &t), [0, 0, 7, 0]);
    t.update(0, x, Some(0));
    g.queue.submit([top_only(&g, &t, Update)]);
    assert_eq!(hits(&g, &t), [0; 4]);
    t.update(0, x, Some(1));
    let other = vertices(&g, 2.);
    g.queue
        .submit([encode(&g, &m, &other, 12, Update, Some((&t, Update)))]);
    assert_eq!(hits(&g, &t), [0, 0, 0, 7]);
    // Same population, different occupied slots. Rejection consumes both
    // ranges. Retrying a full build must restore them without another edit.
    t.remove(0);
    t.place(31, m.handle(), WORLD, 99, 1, Faces::Both);
    rejected(&g, "last build had different inputs", || {
        g.queue.submit([top_only(&g, &t, Update)]);
    });
    g.queue.submit([top_only(&g, &t, Build)]);
    assert_eq!(hits(&g, &t), [0, 0, 99, 0]);

    // Recording drains the dirty ranges. Dropping a recorded frame must not
    // lose the move, even if no more writes happen before the next frame.
    t.update(31, x, None);
    drop(top_only(&g, &t, Update));
    g.queue.submit([top_only(&g, &t, Update)]);
    assert_eq!(hits(&g, &t), [0, 0, 0, 99]);

    // A sparse command recorded against an earlier table must not run on a
    // newer one. Rebuild can recover the authoritative CPU copy afterwards.
    t.update(31, WORLD, None);
    let stale = top_only(&g, &t, Update);
    t.update(31, x, None);
    g.queue.submit([top_only(&g, &t, Update)]);
    rejected(&g, "last submitted instance table", || {
        g.queue.submit([stale]);
    });
    g.queue.submit([top_only(&g, &t, Build)]);
    assert_eq!(hits(&g, &t), [0, 0, 0, 99]);
}

#[test]
fn build_only_tlas_restores_the_right_table_after_cloning_or_dropping_a_frame() {
    let Some(g) = common::gpu() else { return };
    let m = mesh(&g.device, MeshUsage::Static);
    let v = vertices(&g, 0.);
    let mut scene = RayScene::new(&g.device, 32, Flags::PREFER_FAST_TRACE);
    scene.place(5, m.handle(), WORLD, 41, 1, Faces::Both);
    g.queue
        .submit([encode(&g, &m, &v, 12, Build, Some((&scene, Build)))]);
    assert_eq!(hits(&g, &scene), [41, 0, 0, 0]);
    let first = scene.handle().clone();

    let mut moved = WORLD;
    moved[3] = 2.;
    scene.update(5, moved, None);
    drop(top_only(&g, &scene, Build));
    g.queue.submit([top_only(&g, &scene, Build)]);
    assert_eq!(hits(&g, &scene), [0, 0, 41, 0]);

    // Clones own a CPU table and share a GPU handle. Neither CPU table has
    // dirty ranges here, yet each one must restore its own transform.
    let mut enc = g.device.create_command_encoder(&Default::default());
    enc.build_acceleration_structures([], [&first]);
    g.queue.submit([enc.finish()]);
    assert_eq!(hits(&g, &scene), [41, 0, 0, 0]);
    g.queue.submit([top_only(&g, &scene, Build)]);
    assert_eq!(hits(&g, &scene), [0, 0, 41, 0]);
}

/// A build takes the slots up to the last instance alone.
#[test]
fn instances_leave_the_end_of_the_scene_and_come_back_to_it() {
    let Some(g) = common::gpu() else { return };
    let m = mesh(&g.device, MeshUsage::Static);
    let v = vertices(&g, 0.);
    let at = |x| {
        let mut world = WORLD;
        world[3] = x;
        world
    };
    let mut scene = RayScene::new(&g.device, 32, Flags::PREFER_FAST_TRACE);
    scene.place(3, m.handle(), at(0.), 41, 1, Faces::Both);
    scene.place(20, m.handle(), at(1.), 42, 1, Faces::Both);
    g.queue
        .submit([encode(&g, &m, &v, 12, Build, Some((&scene, Build)))]);
    let mut build = |edit: &dyn Fn(&mut RayScene)| {
        edit(&mut scene);
        g.queue.submit([top_only(&g, &scene, Build)]);
        hits(&g, &scene)
    };
    assert_eq!(build(&|_| ()), [41, 42, 0, 0]);
    assert_eq!(build(&|s| s.remove(20)), [41, 0, 0, 0]);
    // Every slot before it is empty, some of them for the first time in a build.
    assert_eq!(build(&|s| {
        s.remove(3);
        s.place(31, m.handle(), at(2.), 43, 1, Faces::Both);
    }), [0, 0, 43, 0]);
    assert_eq!(build(&|s| s.remove(31)), [0; 4]);
    assert_eq!(build(&|s| {
        s.place(0, m.handle(), at(3.), 44, 1, Faces::Both);
        s.place(12, m.handle(), at(1.), 45, 1, Faces::Both);
    }), [0, 45, 0, 44]);
}

#[test]
fn updates_validate_at_submission_and_failed_writes_are_not_reused() {
    let Some(g) = common::gpu() else { return };
    let d = &g.device;
    let m = mesh(d, MeshUsage::Deforming);
    let mut edited = mesh(d, MeshUsage::Deforming);
    edited.prepare_edit(d);
    assert_eq!(edited.position_mode(), Build);
    let ordinary = mesh(d, MeshUsage::Dynamic);
    assert_eq!(ordinary.plan(Some([0, 1]), [1, 1]), Some(Build));
    let v = vertices(&g, 0.);
    let command = |mode, stride| encode(&g, &m, &v, stride, mode, None);
    let wrong = "last build had different inputs";
    rejected(&g, "ALLOW_UPDATE", || {
        let _ = encode(&g, &ordinary, &v, 12, Update, None);
    });
    let mut fixed = RayScene::new(d, 1, Flags::PREFER_FAST_TRACE);
    fixed.place(0, m.handle(), WORLD, 1, 1, Faces::Both);
    rejected(&g, "ALLOW_UPDATE", || {
        let _ = top_only(&g, &fixed, Update);
    });
    rejected(&g, wrong, || {
        g.queue.submit([command(Update, 12), command(Build, 12)]);
    });
    let update = command(Update, 12);
    g.queue.submit([command(Build, 12), update]);
    let stale = command(Update, 12);
    g.queue.submit([command(Build, 16)]);
    rejected(&g, wrong, || {
        g.queue.submit([stale]);
    });

    let mut t = RayScene::new(d, 2, Flags::ALLOW_UPDATE);
    t.place(1, m.handle(), WORLD, 5, 1, Faces::Both);
    let full = |t: &RayScene| encode(&g, &m, &v, 12, Build, Some((t, Build)));
    g.queue.submit([full(&t)]);
    let mut x = WORLD;
    x[3] = 2.;
    t.update(1, x, None);
    let bad = d.create_buffer(&wgpu::BufferDescriptor {
        label: Some("discarded"),
        size: 4,
        usage: wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut e = d.create_command_encoder(&Default::default());
    e.clear_buffer(&bad, 0, None);
    let invalid = e.finish();
    bad.destroy();
    rejected(&g, "destroyed", || {
        g.queue
            .submit([encode(&g, &m, &v, 12, Update, Some((&t, Update))), invalid]);
    });
    rejected(&g, wrong, || {
        g.queue.submit([command(Update, 12)]);
    });
    rejected(&g, wrong, || {
        g.queue.submit([top_only(&g, &t, Update)]);
    });
    g.queue.submit([full(&t)]);
    assert_eq!(hits(&g, &t), [0, 0, 5, 0]);
}

#[test]
fn rays_still_under_way_keep_a_mesh_that_a_later_build_removed() {
    let Some(g) = common::gpu() else { return };
    let (wall, gone) = (mesh(&g.device, MeshUsage::Static), mesh(&g.device, MeshUsage::Static));
    let (a, b) = (vertices(&g, 0.), vertices(&g, 1.));
    let mut scene = RayScene::new(&g.device, 32, Flags::PREFER_FAST_TRACE);
    scene.place(0, wall.handle(), WORLD, 41, 1, Faces::Both);
    scene.place(1, gone.handle(), WORLD, 42, 1, Faces::Both);
    g.queue.submit([encode(&g, &wall, &a, 12, Build, None)]);
    g.queue
        .submit([encode(&g, &gone, &b, 12, Build, Some((&scene, Build)))]);
    g.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();

    // Only this submission binds the scene when the next one takes the mesh out of it.
    let slow = trace(&g, &scene, 200_000);
    scene.remove(1);
    drop(gone);
    g.queue.submit([top_only(&g, &scene, Build)]);
    // Whatever was freed is soon used for something else.
    let _filler: Vec<_> = (0..64).map(|i| vertices(&g, i as f32)).collect();
    g.queue.submit([]);
    assert_eq!(read(&g, &slow), [41, 42, 0, 0]);
    assert_eq!(hits(&g, &scene), [41, 0, 0, 0]);
}

#[test]
fn what_still_binds_a_scene_that_has_grown_holds_none_of_its_meshes() {
    let Some(g) = common::gpu() else { return };
    let m = mesh(&g.device, MeshUsage::Static);
    let v = vertices(&g, 0.);
    let mut scene = RayScene::new(&g.device, 2, Flags::PREFER_FAST_TRACE);
    scene.place(0, m.handle(), WORLD, 7, 1, Faces::Both);
    g.queue
        .submit([encode(&g, &m, &v, 12, Build, Some((&scene, Build)))]);
    let before = scene.handle().clone();
    assert_eq!(hits(&g, &before), [7, 0, 0, 0]);
    assert!(scene.grow(&g.device, 40));
    let slow = trace(&g, &before, 200_000);
    g.queue.submit([top_only(&g, &scene, Build)]);
    assert_eq!(read(&g, &slow), [7, 0, 0, 0], "rays that were under way");
    // It is a valid scene, with nothing in it.
    assert_eq!(hits(&g, &before), [0; 4]);
    assert_eq!(hits(&g, &scene), [7, 0, 0, 0]);
    g.queue.submit([top_only(&g, &scene, Build)]);
    assert_eq!(hits(&g, &scene), [7, 0, 0, 0]);
}

#[test]
fn culling_rays_meet_the_chosen_side_of_an_instance() {
    let Some(g) = common::gpu() else { return };
    let m = mesh(&g.device, MeshUsage::Static);
    let v = vertices(&g, 0.);
    let mut scene = RayScene::new(&g.device, 32, Flags::PREFER_FAST_TRACE);
    let at = |x: f32, mirror: f32| [mirror, 0., 0., x, 0., 1., 0., 0., 0., 0., 1., 0.];
    scene.place(0, m.handle(), at(0., 1.), 1, 1, Faces::Both);
    scene.place(1, m.handle(), at(1., 1.), 2, 1, Faces::Front);
    scene.place(2, m.handle(), at(2., 1.), 3, 1, Faces::Back);
    // A mirrored one is the other way round in the world and keeps the side it had in its own space.
    scene.place(3, m.handle(), at(3., -1.), 4, 1, Faces::Front);
    g.queue
        .submit([encode(&g, &m, &v, 12, Build, Some((&scene, Build)))]);
    assert_eq!(hits(&g, &scene), [1, 2, 3, 4]);
    assert_eq!(sides(&g, &scene), [[1001, 1002, 0, 1004], [1, 0, 1003, 0]]);

    assert!(!scene.show(0, Faces::Both));
    assert!(!scene.show(9, Faces::Front));
    assert!(scene.show(0, Faces::Back));
    assert!(scene.show(1, Faces::Both));
    // Neither a new mesh nor a larger scene forgets the side.
    scene.rebind(2, m.handle());
    assert!(scene.grow(&g.device, 64));
    g.queue.submit([top_only(&g, &scene, Build)]);
    assert_eq!(sides(&g, &scene), [[0, 1002, 0, 1004], [1001, 2, 1003, 0]]);
}

/// Records a pass that moves the instance in `slot` to `x`.
fn place(gpu: &GpuContext, e: &mut wgpu::CommandEncoder, scene: &RayScene, slot: u32, x: f32) {
    let d = &gpu.device;
    let InstanceLayout { stride, columns } = InstanceLayout::of(d).unwrap();
    let pose: [f32; 12] = if columns { [1., 0., 0., 0., 1., 0., 0., 0., 1., x, 0., 0.] } else { [1., 0., 0., x, 0., 1., 0., 0., 0., 0., 1., 0.] };
    let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: None,
        source: wgpu::ShaderSource::Wgsl(format!(r#"
        @group(0) @binding(0) var<storage, read_write> instances: array<f32>;
        @compute @workgroup_size(1) fn place() {{
            var pose = array<f32, 12>({});
            for (var i = 0u; i < 12u; i++) {{ instances[{slot}u * {stride}u + i] = pose[i]; }}
        }}"#, pose.map(|v| format!("{v:?}")).join(", ")).into()),
    });
    let p = d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: None,
        layout: None,
        module: &module,
        entry_point: Some("place"),
        compilation_options: Default::default(),
        cache: None,
    });
    let group = d.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout: &p.get_bind_group_layout(0),
        entries: &[wgpu::BindGroupEntry { binding: 0, resource: scene.instances(e).unwrap().as_entire_binding() }],
    });
    let mut pass = e.begin_compute_pass(&Default::default());
    pass.set_pipeline(&p);
    pass.set_bind_group(0, &group, &[]);
    pass.dispatch_workgroups(1, 1, 1);
}

#[test]
fn rays_find_an_instance_where_a_shader_has_put_it() {
    let Some(gpu) = common::gpu() else { return };
    if InstanceLayout::of(&gpu.device).is_none() { return }
    let at = |x| {
        let mut pose = WORLD;
        pose[3] = x;
        pose
    };
    let checks = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
    let shape = mesh(&gpu.device, MeshUsage::Static);
    let corners = vertices(&gpu, 0.);
    let mut scene = RayScene::new_placeable(&gpu.device, 4, Flags::PREFER_FAST_TRACE);
    scene.place(0, shape.handle(), at(0.), 10, 1, Faces::Both);
    scene.place(1, shape.handle(), at(1.), 11, 1, Faces::Both);
    gpu.queue.submit([encode(&gpu, &shape, &corners, 12, Build, Some((&scene, Build)))]);
    assert_eq!(hits(&gpu, &scene), [10, 11, 0, 0]);

    // The pass and the build that reads it go out in one command buffer.
    let step = |scene: &RayScene, x: Option<f32>| {
        let mut e = gpu.device.create_command_encoder(&Default::default());
        if let Some(x) = x { place(&gpu, &mut e, scene, 0, x); }
        scene.encode(&mut e, &[]);
        gpu.queue.submit([e.finish()]);
    };
    scene.leave_to_shader(0);
    step(&scene, Some(2.));
    assert_eq!(hits(&gpu, &scene), [0, 11, 10, 0]);
    // The host moves another one in the same build.
    assert!(scene.update(1, at(3.), None));
    step(&scene, Some(0.));
    assert_eq!(hits(&gpu, &scene), [10, 0, 0, 11]);
    // What the host writes of a placed instance leaves its pose alone.
    scene.rebind(0, shape.handle());
    step(&scene, None);
    assert_eq!(hits(&gpu, &scene), [10, 0, 0, 11]);
    // A larger scene has another buffer, and the poses that only the first one had.
    assert!(scene.grow(&gpu.device, 16) && scene.grow(&gpu.device, 64));
    step(&scene, None);
    assert_eq!(hits(&gpu, &scene), [10, 0, 0, 11]);
    step(&scene, Some(1.));
    assert_eq!(hits(&gpu, &scene), [0, 10, 0, 11]);
    // The host takes it back, even to the pose that it knew before.
    assert!(scene.update(0, at(0.), None));
    step(&scene, None);
    assert_eq!(hits(&gpu, &scene), [10, 0, 0, 11]);
    assert!(!scene.update(0, at(0.), None));
    assert!(pollster::block_on(checks.pop()).is_none());
}

#[test]
fn a_mesh_built_again_before_its_size_was_read_is_compacted_from_the_newer_build() {
    let Some(g) = common::gpu() else { return };
    let (mut packed, wall) = (mesh(&g.device, MeshUsage::Compactable), mesh(&g.device, MeshUsage::Static));
    let (a, b) = (vertices(&g, 1.), vertices(&g, 2.));
    let mut scene = RayScene::new(&g.device, 32, Flags::PREFER_FAST_TRACE);
    scene.place(0, wall.handle(), WORLD, 41, 1, Faces::Both);
    g.queue.submit([encode(&g, &wall, &vertices(&g, 0.), 12, Build, Some((&scene, Build)))]);

    // The rays before each build keep the queue busy, so that neither is done when its size is asked for.
    let [older, newer] = [&a, &b].map(|v| encode(&g, &packed, v, 12, Build, None));
    let before = trace(&g, &scene, 400_000);
    let first = g.queue.submit([older]);
    packed.handle().prepare_compaction_async(|_| {});
    let between = trace(&g, &scene, 400_000);
    g.queue.submit([newer]);
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let second = done.clone();
    g.queue.on_submitted_work_done(move || second.store(true, std::sync::atomic::Ordering::Release));
    packed.handle().prepare_compaction_async(|_| {});
    g.device
        .poll(wgpu::PollType::Wait { submission_index: first, timeout: None })
        .unwrap();
    assert!(
        !packed.handle().ready_for_compaction() || done.load(std::sync::atomic::Ordering::Acquire),
        "the size was read before the second build was done"
    );

    // Both requests have come through the queue here.
    g.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    assert!(packed.compact_if_ready(&g.queue));
    scene.place(1, packed.handle(), WORLD, 42, 1, Faces::Both);
    g.queue.submit([top_only(&g, &scene, Build)]);
    assert_eq!(hits(&g, &scene), [41, 0, 42, 0]);
    for rays in [before, between] {
        assert_eq!(read(&g, &rays), [41, 0, 0, 0]);
    }
}
