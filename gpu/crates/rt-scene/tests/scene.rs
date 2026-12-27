//! Native smoke test. CI machines with no ray-query adapter still run the
//! protocol and capability tests in the bridge and GPU crates.
mod common;
use threert_rt_scene::{Faces, MeshUsage, RayScene, TriangleBuffers, TriangleMesh};
use wgpu::util::DeviceExt;

#[test]
fn sparse_scene_survives_a_real_build_growth_move_and_removal() {
    let Some(gpu) = common::gpu() else { return };
    let device = &gpu.device;
    let data: Vec<u8> = [
        0_f32, 0., 0., // prefix in a pooled buffer
        0., 0., 0., 1., 0., 0., 0., 1., 0.,
    ]
    .into_iter()
    .flat_map(f32::to_ne_bytes)
    .collect();
    let vertices = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: None,
        contents: &data,
        usage: wgpu::BufferUsages::BLAS_INPUT,
    });
    let size = wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: 3,
        index_format: None,
        index_count: None,
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    };
    let mesh = TriangleMesh::new(device, vec![(0, size)], MeshUsage::Dynamic);
    assert_eq!(mesh.triangles(), 1);
    let build = mesh.entry(TriangleBuffers {
        vertices: &vertices,
        first_vertex: 1,
        vertex_stride: 12,
        indices: None,
        first_index: 0,
    });
    let mut scene = RayScene::new(
        device,
        0,
        wgpu::AccelerationStructureFlags::PREFER_FAST_BUILD,
    );
    assert_eq!(scene.capacity(), 1);
    let mut world = [1., 0., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0.];
    assert!(!scene.update(0, world, None));
    scene.place(0, mesh.handle(), world, 0x00ff_1234, 7, Faces::Both);
    let submit = |scene: &RayScene, builds: &[wgpu::BlasBuildEntry<'_>]| {
        let mut encoder = device.create_command_encoder(&Default::default());
        scene.encode(&mut encoder, builds);
        gpu.queue.submit([encoder.finish()]);
    };
    submit(&scene, &[build]);
    assert!(!scene.grow(device, 1));
    assert!(scene.grow(device, 64));
    assert!(!scene.grow(device, 2));
    assert_eq!(scene.capacity(), 64);
    let first = scene.get()[0].as_ref().unwrap();
    assert_eq!(first.custom_data, 0x00ff_1234);
    assert_eq!(first.mask, 7);
    assert!(!scene.update(0, world, None));
    scene.place(63, mesh.handle(), world, 2, 4, Faces::Both);
    world[3] = 1.25;
    assert!(scene.update(63, world, None));
    assert_eq!(scene.get()[63].as_ref().unwrap().mask, 4);
    assert!(!scene.update(63, world, Some(4)));
    assert!(scene.update(63, world, Some(1)));
    submit(&scene, &[]);
    scene.remove(0);
    scene.remove(0);
    assert!(scene.get()[..63].iter().all(Option::is_none));
    let tail = scene.get()[63].as_ref().unwrap();
    assert_eq!(tail.transform, world);
    assert_eq!(tail.mask, 1);
    assert_eq!(tail.custom_data, 2);
    submit(&scene, &[]);
    device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
}
