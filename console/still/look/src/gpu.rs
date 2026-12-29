//! Item buffers: which triangle each pixel around an eye shows.
use crate::{add, cast::Rays, cross, dot, scale, sub, Vec3};
use std::ops::Range;
use wgpu::*;

const FACES: usize = 6;
/// Bytes from one eye's numbers to the next.
const STEP: usize = 256;
/// Forward and up on the faces of the cube around an eye.
pub const AXES: [(Vec3, Vec3); FACES] =
    [([1., 0., 0.], [0., 0., 1.]), ([0., 1., 0.], [0., 0., 1.]), ([-1., 0., 0.], [0., 0., 1.]), ([0., -1., 0.], [0., 0., 1.]), ([0., 0., 1.], [1., 0., 0.]), ([0., 0., -1.], [1., 0., 0.])];

/// Items next to each other, and the box around them.
pub struct Part {
    pub low: Vec3,
    pub high: Vec3,
    pub items: Range<u32>,
    /// One sees through it: what is behind counts as well.
    pub thin: bool,
}
/// Where to look from, and the plane under which nothing shows: its normal and how far the eye is above it.
#[derive(Clone, Copy)]
pub struct Eye {
    pub at: Vec3,
    pub above: Option<[f32; 4]>,
}

/// Pixels along a side of a picture whose rays go through everything, and what one may find.
const SQUARE: u32 = 512;
const MOST: u32 = 24 << 20;
/// What finds everything on the way of a ray.
pub struct Layers {
    draw: RenderPipeline,
    rays: (Buffer, BindGroup),
    found: (Buffer, BindGroup),
    staging: Buffer,
    picture: TextureView,
}

pub struct Gpu {
    device: Device,
    queue: Queue,
    side: u32,
    /// [everything, what is above the mirror] of [solid, thin] parts.
    draw: [[RenderPipeline; 2]; 2],
    count: ComputePipeline,
    holes: ComputePipeline,
    mesh: BindGroup,
    mesh_layout: BindGroupLayout,
    eyes: (Buffer, BindGroup),
    /// What is counted: all items, and those that something else has a hole for.
    counters: [BindGroup; 2],
    /// Pictures of all items, and of those that are kept.
    pictures: [TextureView; 2],
    depth: TextureView,
    /// A bit for each item: whether the second picture has it.
    kept: Buffer,
    counts: Buffer,
    staging: Buffer,
}

impl Gpu {
    /// `side`: pixels along a face of the cube. Triangles are seen from their front alone.
    pub fn new(positions: &[f32], corners: &[u32], side: u32, most_eyes: usize) -> Self {
        let instance = Instance::default();
        let adapter = pollster::block_on(instance.request_adapter(&RequestAdapterOptions { power_preference: PowerPreference::HighPerformance, ..Default::default() })).expect("a GPU");
        let (device, queue) = pollster::block_on(adapter.request_device(&DeviceDescriptor { required_limits: adapter.limits(), ..Default::default() })).expect("a device");
        let storage = |data: &[u8]| {
            let buffer = device.create_buffer(&BufferDescriptor { label: None, size: data.len() as u64, usage: BufferUsages::STORAGE | BufferUsages::COPY_DST, mapped_at_creation: false });
            for (n, piece) in data.chunks(64 << 20).enumerate() {
                queue.write_buffer(&buffer, (n as u64) * (64 << 20), piece);
                queue.submit([]);
            }
            buffer
        };
        let (positions, corner_buffer) = (storage(bytemuck::cast_slice(positions)), storage(bytemuck::cast_slice(corners)));
        let size = corners.len() as u64 / 3 * 4;
        let buffer = |size, usage| device.create_buffer(&BufferDescriptor { label: None, size, usage, mapped_at_creation: false });
        let counts = buffer(size, BufferUsages::STORAGE | BufferUsages::COPY_SRC | BufferUsages::COPY_DST);
        let staging = buffer(size, BufferUsages::MAP_READ | BufferUsages::COPY_DST);
        let target = |format, usage| {
            let size = Extent3d { width: side, height: side, depth_or_array_layers: 1 };
            let texture = TextureDescriptor { label: None, size, mip_level_count: 1, sample_count: 1, dimension: TextureDimension::D2, format, usage: usage | TextureUsages::RENDER_ATTACHMENT, view_formats: &[] };
            device.create_texture(&texture).create_view(&Default::default())
        };
        let pictures = [0, 1].map(|_| target(TextureFormat::R32Uint, TextureUsages::TEXTURE_BINDING));
        let kept = buffer((corners.len() as u64 / 3).div_ceil(32) * 4, BufferUsages::STORAGE | BufferUsages::COPY_DST);
        let depth = target(TextureFormat::Depth32Float, TextureUsages::empty());
        let entry = |binding, visibility, ty| BindGroupLayoutEntry { binding, visibility, ty, count: None };
        let read = |binding| entry(binding, ShaderStages::VERTEX, BindingType::Buffer { ty: BufferBindingType::Storage { read_only: true }, has_dynamic_offset: false, min_binding_size: None });
        let group = |entries: &[BindGroupLayoutEntry]| device.create_bind_group_layout(&BindGroupLayoutDescriptor { label: None, entries });
        let mesh_layout = group(&[read(0), read(1), read(2)]);
        let eye_layout = group(&[entry(0, ShaderStages::VERTEX, BindingType::Buffer { ty: BufferBindingType::Uniform, has_dynamic_offset: true, min_binding_size: BufferSize::new(80) })]);
        let seen = |binding| entry(binding, ShaderStages::COMPUTE, BindingType::Texture { sample_type: TextureSampleType::Uint, view_dimension: TextureViewDimension::D2, multisampled: false });
        let count_layout = group(&[
            seen(0),
            entry(1, ShaderStages::COMPUTE, BindingType::Buffer { ty: BufferBindingType::Storage { read_only: false }, has_dynamic_offset: false, min_binding_size: None }),
            seen(2),
        ]);
        let bind = |layout: &BindGroupLayout, resources: Vec<BindingResource>| {
            let entries: Vec<BindGroupEntry> = resources.into_iter().enumerate().map(|(n, resource)| BindGroupEntry { binding: n as u32, resource }).collect();
            device.create_bind_group(&BindGroupDescriptor { label: None, layout, entries: &entries })
        };
        let eye_buffer = buffer((most_eyes * FACES * STEP) as u64, BufferUsages::UNIFORM | BufferUsages::COPY_DST);
        let mesh = bind(&mesh_layout, vec![positions.as_entire_binding(), corner_buffer.as_entire_binding(), kept.as_entire_binding()]);
        let eyes = bind(&eye_layout, vec![BindingResource::Buffer(BufferBinding { buffer: &eye_buffer, offset: 0, size: BufferSize::new(80) })]);
        let counters = [0, 1].map(|other| bind(&count_layout, vec![BindingResource::TextureView(&pictures[0]), counts.as_entire_binding(), BindingResource::TextureView(&pictures[other])]));
        let pipeline_layout = |layouts: &[&BindGroupLayout]| device.create_pipeline_layout(&PipelineLayoutDescriptor { label: None, bind_group_layouts: layouts, push_constant_ranges: &[] });
        let (shader, layout) = (device.create_shader_module(include_wgsl!("item.wgsl")), pipeline_layout(&[&mesh_layout, &eye_layout]));
        let draw = ["all", "above"].map(|entry| {
            [true, false].map(|solid| {
                device.create_render_pipeline(&RenderPipelineDescriptor {
                    label: None,
                    layout: Some(&layout),
                    vertex: VertexState { module: &shader, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                    primitive: PrimitiveState { cull_mode: Some(Face::Back), ..Default::default() },
                    depth_stencil: Some(DepthStencilState { format: TextureFormat::Depth32Float, depth_write_enabled: solid, depth_compare: CompareFunction::Greater, stencil: Default::default(), bias: Default::default() }),
                    multisample: Default::default(),
                    fragment: Some(FragmentState { module: &shader, entry_point: Some(entry), compilation_options: Default::default(), targets: &[Some(TextureFormat::R32Uint.into())] }),
                    multiview: None,
                    cache: None,
                })
            })
        });
        let shader = device.create_shader_module(include_wgsl!("count.wgsl"));
        let layout = pipeline_layout(&[&count_layout]);
        let [count, holes] = ["count", "holes"].map(|entry| device.create_compute_pipeline(&ComputePipelineDescriptor { label: None, layout: Some(&layout), module: &shader, entry_point: Some(entry), compilation_options: Default::default(), cache: None }));
        Self { device, queue, side, draw, count, holes, mesh, mesh_layout, eyes: (eye_buffer, eyes), counters, pictures, depth, kept, counts, staging }
    }

    /// Pixels of every item, summed over all directions from `eyes`.
    pub fn look(&self, eyes: &[Eye], parts: &[Part]) -> Vec<u32> {
        self.pictures(eyes, parts, false)
    }
    /// Pixels of every item in which nothing at all shows if only those are drawn that `kept` has a bit for.
    pub fn holes(&self, eyes: &[Eye], parts: &[Part], kept: &[u32]) -> Vec<u32> {
        self.queue.write_buffer(&self.kept, 0, bytemuck::cast_slice(kept));
        self.pictures(eyes, parts, true)
    }
    fn pictures(&self, eyes: &[Eye], parts: &[Part], holes: bool) -> Vec<u32> {
        let mut rows = vec![0f32; eyes.len() * FACES * STEP / 4];
        for (e, eye) in eyes.iter().enumerate() {
            for (f, &(forward, up)) in AXES.iter().enumerate() {
                let row = &mut rows[(e * FACES + f) * STEP / 4..];
                for (n, v) in [eye.at, cross(forward, up), up, forward].iter().enumerate() {
                    row[n * 4..n * 4 + 3].copy_from_slice(v);
                }
                row[16..20].copy_from_slice(&eye.above.unwrap_or([0., 0., 0., 1.]));
            }
        }
        self.queue.write_buffer(&self.eyes.0, 0, bytemuck::cast_slice(&rows));
        let mut encoder = self.device.create_command_encoder(&Default::default());
        encoder.clear_buffer(&self.counts, 0, None);
        for (e, eye) in eyes.iter().enumerate() {
            for (f, &(forward, up)) in AXES.iter().enumerate() {
                let right = cross(forward, up);
                let sides = [forward, sub(forward, right), add(forward, right), sub(forward, up), add(forward, up)].map(|n| (n, n.map(f32::abs)));
                let inside = |p: &&Part| {
                    let (d, half): (Vec3, Vec3) = (std::array::from_fn(|k| (p.low[k] + p.high[k]) * 0.5 - eye.at[k]), std::array::from_fn(|k| (p.high[k] - p.low[k]) * 0.5));
                    sides.iter().all(|(n, wide)| dot(*n, d) >= -dot(*wide, half))
                };
                let list: Vec<&Part> = parts.iter().filter(inside).collect();
                // What is thin comes over the depth of what is solid.
                let picture = |encoder: &mut CommandEncoder, into: usize, thin: bool, some: bool| {
                    let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                        color_attachments: &[Some(RenderPassColorAttachment { view: &self.pictures[into], resolve_target: None, ops: Operations { load: LoadOp::Clear(Color::TRANSPARENT), store: StoreOp::Store } })],
                        depth_stencil_attachment: Some(RenderPassDepthStencilAttachment {
                            view: &self.depth,
                            depth_ops: Some(Operations { load: if thin { LoadOp::Load } else { LoadOp::Clear(0.0) }, store: StoreOp::Store }),
                            stencil_ops: None,
                        }),
                        ..Default::default()
                    });
                    pass.set_pipeline(&self.draw[eye.above.is_some() as usize][thin as usize]);
                    pass.set_bind_group(0, &self.mesh, &[]);
                    pass.set_bind_group(1, &self.eyes.1, &[((e * FACES + f) * STEP) as u32]);
                    // The second instance has only what is kept.
                    let which = if some { 1..2 } else { 0..1 };
                    let mut some = list.iter().filter(|p| p.thin == thin).map(|p| p.items.clone()).peekable();
                    while let Some(mut items) = some.next() {
                        while let Some(next) = some.next_if(|next| next.start == items.end) {
                            items.end = next.end;
                        }
                        pass.draw(items.start * 3..items.end * 3, which.clone());
                    }
                };
                let count = |encoder: &mut CommandEncoder, pipeline: &ComputePipeline, counter: &BindGroup| {
                    let mut pass = encoder.begin_compute_pass(&Default::default());
                    pass.set_pipeline(pipeline);
                    pass.set_bind_group(0, counter, &[]);
                    pass.dispatch_workgroups(self.side.div_ceil(16), self.side.div_ceil(16), 1);
                };
                if holes {
                    picture(&mut encoder, 0, false, false);
                    picture(&mut encoder, 1, false, true);
                    count(&mut encoder, &self.holes, &self.counters[1]);
                    continue;
                }
                for thin in [false, true] {
                    if !thin || list.iter().any(|p| p.thin) {
                        picture(&mut encoder, 0, thin, false);
                        count(&mut encoder, &self.count, &self.counters[0]);
                    }
                }
            }
            let full = std::mem::replace(&mut encoder, self.device.create_command_encoder(&Default::default()));
            self.queue.submit([full.finish()]);
        }
        encoder.copy_buffer_to_buffer(&self.counts, 0, &self.staging, 0, self.counts.size());
        self.queue.submit([encoder.finish()]);
        let slice = self.staging.slice(..);
        slice.map_async(MapMode::Read, |r| r.expect("the counts"));
        self.device.poll(PollType::Wait).expect("the GPU");
        let counts = bytemuck::cast_slice(&slice.get_mapped_range()).to_vec();
        self.staging.unmap();
        counts
    }

    pub fn layers(&self) -> Layers {
        let device = &self.device;
        let buffer = |size, usage| device.create_buffer(&BufferDescriptor { label: None, size, usage, mapped_at_creation: false });
        let group = |visibility, ty, size| {
            let entry = BindGroupLayoutEntry { binding: 0, visibility, ty: BindingType::Buffer { ty, has_dynamic_offset: false, min_binding_size: BufferSize::new(size) }, count: None };
            device.create_bind_group_layout(&BindGroupLayoutDescriptor { label: None, entries: &[entry] })
        };
        let bind = |layout: &BindGroupLayout, of: &Buffer| device.create_bind_group(&BindGroupDescriptor { label: None, layout, entries: &[BindGroupEntry { binding: 0, resource: of.as_entire_binding() }] });
        let (rays_layout, found_layout) = (group(ShaderStages::VERTEX_FRAGMENT, BufferBindingType::Uniform, 80), group(ShaderStages::FRAGMENT, BufferBindingType::Storage { read_only: false }, 8));
        let (rays, found) = (buffer(80, BufferUsages::UNIFORM | BufferUsages::COPY_DST), buffer(4 + MOST as u64 * 12, BufferUsages::STORAGE | BufferUsages::COPY_SRC | BufferUsages::COPY_DST));
        let layout = device.create_pipeline_layout(&PipelineLayoutDescriptor { label: None, bind_group_layouts: &[&self.mesh_layout, &rays_layout, &found_layout], push_constant_ranges: &[] });
        let shader = device.create_shader_module(include_wgsl!("through.wgsl"));
        // Nothing is written into it. It says how many rays there are.
        let format = TextureFormat::R8Unorm;
        let draw = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: None,
            layout: Some(&layout),
            vertex: VertexState { module: &shader, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(FragmentState { module: &shader, entry_point: Some("fs"), compilation_options: Default::default(), targets: &[Some(ColorTargetState { format, blend: None, write_mask: ColorWrites::empty() })] }),
            multiview: None,
            cache: None,
        });
        let size = Extent3d { width: SQUARE, height: SQUARE, depth_or_array_layers: 1 };
        let texture = TextureDescriptor { label: None, size, mip_level_count: 1, sample_count: 1, dimension: TextureDimension::D2, format, usage: TextureUsages::RENDER_ATTACHMENT, view_formats: &[] };
        Layers {
            draw,
            picture: device.create_texture(&texture).create_view(&Default::default()),
            staging: buffer(found.size(), BufferUsages::MAP_READ | BufferUsages::COPY_DST),
            rays: (rays.clone(), bind(&rays_layout, &rays)),
            found: (found.clone(), bind(&found_layout, &found)),
        }
    }
    /// All that the rays go through: which of them, how far along it, and what.
    pub fn through(&self, l: &Layers, rays: &Rays, parts: &[Part]) -> Vec<(u32, f32, u32)> {
        let mut all = Vec::new();
        let half = SQUARE as f32 * rays.grid / 2.0;
        for y in (0..rays.size[1]).step_by(SQUARE as usize) {
            for x in (0..rays.size[0]).step_by(SQUARE as usize) {
                // A ray goes through the middle of a pixel.
                let middle = [[x, 0], [y, 1]].map(|[n, k]| rays.from[k as usize] + (n as f32 - 0.5) * rays.grid + half);
                let inside = |p: &&Part| [rays.right, rays.up].iter().zip(middle).all(|(&way, middle)| {
                    let (at, reach) = (dot(scale(add(p.low, p.high), 0.5), way), (0..3).map(|k| (p.high[k] - p.low[k]) * 0.5 * way[k].abs()).sum::<f32>());
                    (at - middle).abs() <= reach + half
                });
                let mut row = [0u8; 80];
                for (n, v) in [[middle[0] / half, middle[1] / half, 0.0], scale(rays.right, 1.0 / half), scale(rays.up, 1.0 / half), rays.forward].iter().enumerate() {
                    row[n * 16..n * 16 + 12].copy_from_slice(bytemuck::cast_slice(v));
                }
                // Rays past the end of a row would be the first of the next: a picture is cut off there.
                row[64..].copy_from_slice(bytemuck::cast_slice(&[y * rays.size[0] + x, SQUARE, rays.size[0], MOST]));
                self.queue.write_buffer(&l.rays.0, 0, &row);
                let mut encoder = self.device.create_command_encoder(&Default::default());
                encoder.clear_buffer(&l.found.0, 0, Some(4));
                let mut pass = encoder.begin_render_pass(&RenderPassDescriptor {
                    color_attachments: &[Some(RenderPassColorAttachment { view: &l.picture, resolve_target: None, ops: Operations { load: LoadOp::Clear(Color::BLACK), store: StoreOp::Discard } })],
                    ..Default::default()
                });
                pass.set_scissor_rect(0, SQUARE - (rays.size[1] - y).min(SQUARE), (rays.size[0] - x).min(SQUARE), (rays.size[1] - y).min(SQUARE));
                pass.set_pipeline(&l.draw);
                pass.set_bind_group(0, &self.mesh, &[]);
                pass.set_bind_group(1, &l.rays.1, &[]);
                pass.set_bind_group(2, &l.found.1, &[]);
                parts.iter().filter(inside).for_each(|p| pass.draw(p.items.start * 3..p.items.end * 3, 0..1));
                drop(pass);
                encoder.copy_buffer_to_buffer(&l.found.0, 0, &l.staging, 0, 4);
                self.queue.submit([encoder.finish()]);
                let count = self.read(&l.staging, 4, |bytes| u32::from_le_bytes(bytes.try_into().expect("a number")));
                assert!(count <= MOST, "{count} things in one picture of rays: more than there is room for, so take a wider grid");
                if count == 0 {
                    continue;
                }
                let size = 4 + count as u64 * 12;
                let mut encoder = self.device.create_command_encoder(&Default::default());
                encoder.copy_buffer_to_buffer(&l.found.0, 0, &l.staging, 0, size);
                self.queue.submit([encoder.finish()]);
                self.read(&l.staging, size, |bytes| all.extend(bytemuck::cast_slice::<u8, u32>(&bytes[4..]).chunks_exact(3).map(|f| (f[0], f32::from_bits(f[1]), f[2]))));
            }
        }
        all
    }
    fn read<T>(&self, staging: &Buffer, size: u64, by: impl FnOnce(&[u8]) -> T) -> T {
        let slice = staging.slice(..size);
        slice.map_async(MapMode::Read, |r| r.expect("what was found"));
        self.device.poll(PollType::Wait).expect("the GPU");
        let out = by(&slice.get_mapped_range());
        staging.unmap();
        out
    }
}
