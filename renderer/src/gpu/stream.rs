//! Stream textures written from a texture on the same device: a host whose renderer shares the path tracer's device
//! (Pixi's 2D, a video decoder) shows its picture in the scene without reading it back (docs/RUNTIME.md "Stream
//! textures"). The CPU's way is `Gpu::write_stream`.

use super::Gpu;
use crate::texpack::{Place, GUTTER, MIPS};
use anyhow::{ensure, Result};
use wgpu::util::DeviceExt;

const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

pub(super) struct StreamWriter {
    layout: wgpu::BindGroupLayout,
    picture: wgpu::RenderPipeline,
    halve: wgpu::RenderPipeline,
    linear: wgpu::Sampler,
    /// The levels are drawn here, then copied into the pages (which are not a render target). By padded size.
    scratch: Vec<((u32, u32), wgpu::Texture)>,
}

impl StreamWriter {
    fn new(device: &wgpu::Device) -> Self {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("stream texture"), source: wgpu::ShaderSource::Wgsl(include_str!("../../shaders/stream.wgsl").into()) });
        let entry = |binding, ty| wgpu::BindGroupLayoutEntry { binding, visibility: wgpu::ShaderStages::FRAGMENT, ty, count: None };
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("stream texture"),
            entries: &[
                entry(0, wgpu::BindingType::Texture { sample_type: wgpu::TextureSampleType::Float { filterable: true }, view_dimension: wgpu::TextureViewDimension::D2, multisampled: false }),
                entry(1, wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering)),
                entry(2, wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None }),
            ],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor { label: Some("stream texture"), bind_group_layouts: &[Some(&layout)], immediate_size: 0 });
        let pipeline = |entry: &'static str| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState { module: &module, entry_point: Some("vs"), buffers: &[], compilation_options: Default::default() },
                fragment: Some(wgpu::FragmentState { module: &module, entry_point: Some(entry), targets: &[Some(FORMAT.into())], compilation_options: Default::default() }),
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                multiview_mask: None,
                cache: None,
            })
        };
        let linear = device.create_sampler(&wgpu::SamplerDescriptor { mag_filter: wgpu::FilterMode::Linear, min_filter: wgpu::FilterMode::Linear, ..Default::default() });
        Self { picture: pipeline("picture"), halve: pipeline("halve"), layout, linear, scratch: vec![] }
    }

    fn scratch(&mut self, device: &wgpu::Device, (width, height): (u32, u32)) -> wgpu::Texture {
        if let Some((_, t)) = self.scratch.iter().find(|(size, _)| *size == (width, height)) {
            return t.clone();
        }
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("stream texture"),
            size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
            mip_level_count: MIPS,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: FORMAT,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        self.scratch.push(((width, height), texture.clone()));
        texture
    }

    /// `texpack::patch` of `picture` for `place`, and the copy of its levels into `pages`.
    fn encode(&mut self, device: &wgpu::Device, encoder: &mut wgpu::CommandEncoder, picture: &wgpu::TextureView, pages: &wgpu::Texture, place: &Place) {
        let scratch = self.scratch(device, place.padded);
        let level = |l: u32| scratch.create_view(&wgpu::TextureViewDescriptor { base_mip_level: l, mip_level_count: Some(1), ..Default::default() });
        let params = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("stream texture"),
            contents: bytemuck::cast_slice(&[place.size.0 as f32, place.size.1 as f32, GUTTER as f32, place.wrap as u32 as f32]),
            usage: wgpu::BufferUsages::UNIFORM,
        });
        for l in 0..MIPS {
            let above;
            let (source, pipeline) = if l == 0 {
                (picture, &self.picture)
            } else {
                above = level(l - 1);
                (&above, &self.halve)
            };
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("stream texture"),
                layout: &self.layout,
                entries: &[
                    wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(source) },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.linear) },
                    wgpu::BindGroupEntry { binding: 2, resource: params.as_entire_binding() },
                ],
            });
            let target = level(l);
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("stream texture"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.draw(0..3, 0..1);
        }
        for l in 0..MIPS {
            let at = |texture, x, y, z| wgpu::TexelCopyTextureInfo { texture, mip_level: l, origin: wgpu::Origin3d { x, y, z }, aspect: wgpu::TextureAspect::All };
            encoder.copy_texture_to_texture(
                at(&scratch, 0, 0, 0),
                at(pages, place.x >> l, place.y >> l, place.layer),
                wgpu::Extent3d { width: place.padded.0 >> l, height: place.padded.1 >> l, depth_or_array_layers: 1 },
            );
        }
    }
}

impl Gpu {
    /// `write_stream`, of a picture that is a texture on this device: drawn into the stream's place in the pages,
    /// gutters and every level, in a submission of its own (what drew the picture must have been submitted). Its
    /// colours are taken as stored. Pages packed whole again show the scene's own pixels until the next picture. True
    /// when the uploaded scene has the stream.
    pub fn write_stream_texture(&self, name: &str, picture: &wgpu::Texture) -> Result<bool> {
        ensure!(picture.usage().contains(wgpu::TextureUsages::TEXTURE_BINDING), "stream {name}: the texture is not one a shader can read (TEXTURE_BINDING)");
        ensure!(picture.sample_count() == 1 && picture.dimension() == wgpu::TextureDimension::D2, "stream {name}: the texture is not a plain 2D one");
        let pages = self.pages.lock().unwrap();
        let Some(pages) = pages.as_ref() else { return Ok(false) };
        let places: Vec<Place> = pages.streams.iter().filter(|(n, _)| n == name).map(|(_, p)| *p).collect();
        if places.is_empty() {
            return Ok(false);
        }
        let mut writer = self.stream_writer.lock().unwrap();
        let writer = writer.get_or_insert_with(|| StreamWriter::new(&self.device));
        // (An sRGB texture is read as stored: the pages hold encoded texels.)
        let view = picture.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D2),
            base_mip_level: 0,
            mip_level_count: Some(1),
            array_layer_count: Some(1),
            ..Default::default()
        });
        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("stream texture") });
        for place in &places {
            writer.encode(&self.device, &mut encoder, &view, &pages.texture, place);
        }
        self.queue.submit([encoder.finish()]);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(gpu: &Gpu, texture: &wgpu::Texture, level: u32) -> Vec<u8> {
        let (w, h) = ((texture.width() >> level).max(1), (texture.height() >> level).max(1));
        let row = (w * 4).next_multiple_of(256);
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor { label: None, size: row as u64 * h as u64, usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ, mapped_at_creation: false });
        let mut e = gpu.device.create_command_encoder(&Default::default());
        e.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo { texture, mip_level: level, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            wgpu::TexelCopyBufferInfo { buffer: &buffer, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: Some(h) } },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        );
        gpu.queue.submit([e.finish()]);
        buffer.slice(..).map_async(wgpu::MapMode::Read, |r| r.unwrap());
        gpu.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        let data = buffer.slice(..).get_mapped_range().unwrap();
        data.chunks(row as usize).flat_map(|r| r[..w as usize * 4].to_vec()).collect()
    }

    /// The GPU's patch is the CPU's: the same texels in the content, the gutters and every level, to a rounding step a
    /// level, and nothing written beside the place.
    #[test]
    fn a_picture_written_on_the_gpu_is_the_one_written_from_the_cpu() {
        let Ok(gpu) = Gpu::new() else {
            eprintln!("no GPU: skipped");
            return;
        };
        let (w, h) = (96u32, 72u32);
        let image = image::RgbaImage::from_fn(w, h, |x, y| image::Rgba([(x * 255 / w) as u8, (y * 255 / h) as u8, ((x * 7 + y * 13) % 256) as u8, 255]));
        let picture = gpu.device.create_texture_with_data(
            &gpu.queue,
            &wgpu::TextureDescriptor {
                label: None,
                size: wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: FORMAT,
                usage: wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
                texture_binding_view_dimension: None,
            },
            Default::default(),
            &image,
        );
        for wrap in [false, true] {
            let place = Place { layer: 1, x: 32, y: 64, padded: (128, 112), size: (w, h), wrap };
            let layer = |t: &wgpu::Texture| {
                let one = gpu.device.create_texture(&wgpu::TextureDescriptor { label: None, size: wgpu::Extent3d { width: 256, height: 256, depth_or_array_layers: 1 }, mip_level_count: MIPS, sample_count: 1, dimension: wgpu::TextureDimension::D2, format: FORMAT, usage: wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::COPY_DST, view_formats: &[], texture_binding_view_dimension: None });
                let mut e = gpu.device.create_command_encoder(&Default::default());
                for l in 0..MIPS {
                    let at = |texture, z| wgpu::TexelCopyTextureInfo { texture, mip_level: l, origin: wgpu::Origin3d { x: 0, y: 0, z }, aspect: wgpu::TextureAspect::All };
                    e.copy_texture_to_texture(at(t, 1), at(&one, 0), wgpu::Extent3d { width: 256 >> l, height: 256 >> l, depth_or_array_layers: 1 });
                }
                gpu.queue.submit([e.finish()]);
                one
            };
            let (a, b) = (gpu.pages_texture(256, 2), gpu.pages_texture(256, 2));
            gpu.write_place(&a, &place, &image);
            let mut e = gpu.device.create_command_encoder(&Default::default());
            StreamWriter::new(&gpu.device).encode(&gpu.device, &mut e, &picture.create_view(&Default::default()), &b, &place);
            gpu.queue.submit([e.finish()]);
            let (a, b) = (layer(&a), layer(&b));
            for l in 0..MIPS {
                let (want, got) = (read(&gpu, &a, l), read(&gpu, &b, l));
                let off = want.iter().zip(&got).map(|(x, y)| x.abs_diff(*y)).max().unwrap();
                assert!(off as u32 <= l, "wrap {wrap}, level {l}: off by {off}");
            }
        }
    }
}
