//! One picture of the host's over the finished frame, at the moment it is presented, on whichever thread does that
//! (`replay.rs`). It never reaches the page: neither its canvas nor its captures have it.
use std::sync::Mutex;

struct Overlay {
    pipeline: wgpu::RenderPipeline,
    group: wgpu::BindGroup,
    texture: wgpu::Texture,
    format: wgpu::TextureFormat,
    at: [u32; 2],
}

static OVERLAY: Mutex<Option<Overlay>> = Mutex::new(None);

/// Takes width, height and r, g, b, a rows from the top. It runs on whichever thread the GPU's answer arrives.
pub type Shot = Box<dyn FnOnce(u32, u32, Vec<u8>) + Send>;
static SHOT: Mutex<Option<Shot>> = Mutex::new(None);

/// Copies the next picture as the display gets it, with the overlay. For a build's own checks: `poll` brings it.
pub fn shoot(take: Shot) {
    *SHOT.lock().unwrap_or_else(|e| e.into_inner()) = Some(take);
}

const WGSL: &str = r#"
@group(0) @binding(0) var image: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1u) * 2.0 - 1.0, f32(i >> 1u) * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  return textureLoad(image, vec2i(p.xy) - ORIGIN, 0);
}
"#;

/// Shows r, g, b, a bytes with premultiplied colours, one to a pixel, at a place of the picture on the screen.
pub fn show(width: u32, height: u32, at: [u32; 2], format: wgpu::TextureFormat, pixels: &[u8]) {
    let Some(g) = crate::gpu() else { return };
    let mut slot = OVERLAY.lock().unwrap_or_else(|e| e.into_inner());
    let size = wgpu::Extent3d { width, height, depth_or_array_layers: 1 };
    if !slot.as_ref().is_some_and(|o| o.texture.size() == size && o.format == format && o.at == at) {
        *slot = Some(Overlay::new(&g.device, size, at, format));
    }
    let Some(o) = slot.as_ref() else { return };
    g.queue.write_texture(
        o.texture.as_image_copy(),
        pixels,
        wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(4 * width), rows_per_image: None },
        size,
    );
}

pub fn hide() {
    *OVERLAY.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// Draws it, if there is one. Call right before the picture is presented.
pub fn draw(device: &wgpu::Device, queue: &wgpu::Queue, target: &wgpu::Texture) {
    lay(device, queue, target);
    let shot = SHOT.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(take) = shot.filter(|_| target.usage().contains(wgpu::TextureUsages::COPY_SRC)) {
        copy(device, queue, target, take);
    }
}

fn copy(device: &wgpu::Device, queue: &wgpu::Queue, target: &wgpu::Texture, take: Shot) {
    let (w, h) = (target.width(), target.height());
    let row = (4 * w).next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
    let buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("shot"),
        size: row as u64 * h as u64,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("shot") });
    let layout = wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: None };
    encoder.copy_texture_to_buffer(target.as_image_copy(), wgpu::TexelCopyBufferInfo { buffer: &buffer, layout }, target.size());
    queue.submit([encoder.finish()]);
    let swap = matches!(target.format(), wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Bgra8UnormSrgb);
    let read = buffer.clone();
    buffer.slice(..).map_async(wgpu::MapMode::Read, move |ok| {
        if ok.is_err() {
            return;
        }
        let Ok(data) = read.slice(..).get_mapped_range() else { return };
        let mut out = Vec::with_capacity(4 * w as usize * h as usize);
        for line in data.chunks(row as usize) {
            out.extend_from_slice(&line[..4 * w as usize]);
        }
        drop(data);
        read.unmap();
        if swap {
            out.chunks_exact_mut(4).for_each(|p| p.swap(0, 2));
        }
        take(w, h, out);
    });
}

fn lay(device: &wgpu::Device, queue: &wgpu::Queue, target: &wgpu::Texture) {
    let slot = OVERLAY.lock().unwrap_or_else(|e| e.into_inner());
    let Some(o) = slot.as_ref().filter(|o| o.format == target.format()) else { return };
    let (w, h) = (o.texture.width(), o.texture.height());
    if o.at[0] + w > target.width() || o.at[1] + h > target.height() {
        return;
    }
    let view = target.create_view(&Default::default());
    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("overlay") });
    {
        let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("overlay"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: &view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations { load: wgpu::LoadOp::Load, store: wgpu::StoreOp::Store },
            })],
            ..Default::default()
        });
        pass.set_viewport(o.at[0] as f32, o.at[1] as f32, w as f32, h as f32, 0.0, 1.0);
        pass.set_pipeline(&o.pipeline);
        pass.set_bind_group(0, &o.group, &[]);
        pass.draw(0..4, 0..1);
    }
    queue.submit([encoder.finish()]);
}

impl Overlay {
    fn new(device: &wgpu::Device, size: wgpu::Extent3d, at: [u32; 2], format: wgpu::TextureFormat) -> Self {
        let label = Some("overlay");
        let source = WGSL.replace("ORIGIN", &format!("vec2i({}, {})", at[0], at[1]));
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor { label, source: wgpu::ShaderSource::Wgsl(source.into()) });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label,
            layout: None,
            vertex: wgpu::VertexState { module: &module, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
            primitive: wgpu::PrimitiveState { topology: wgpu::PrimitiveTopology::TriangleStrip, ..Default::default() },
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState {
                module: &module,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
        // The swapchain is not an sRGB format and takes the bytes as they are.
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            texture_binding_view_dimension: None,
            label,
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label,
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&texture.create_view(&Default::default())) }],
        });
        Self { pipeline, group, texture, format, at }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// A square of the panel's colours comes out where it was put, and mixes with what is behind it.
    #[test]
    fn lies_over_the_picture_pixel_for_pixel() {
        let Ok(g) = crate::init(&Default::default()) else { return };
        let screen = crate::Offscreen::new(8, 8, wgpu::TextureFormat::Bgra8Unorm);
        show(2, 2, [3, 4], wgpu::TextureFormat::Bgra8Unorm, &[255, 0, 0, 255, 0, 64, 0, 128, 0, 0, 0, 0, 9, 8, 7, 255]);
        draw(&g.device, &g.queue, screen.texture());
        let rgba = screen.read_rgba(true).unwrap();
        let at = |x: usize, y: usize| <[u8; 4]>::try_from(&rgba[4 * (y * 8 + x)..][..4]).unwrap();
        assert_eq!((at(3, 4), at(4, 5)), ([255, 0, 0, 255], [9, 8, 7, 255]));
        assert_eq!(at(4, 4)[..3], [0, 64, 0]);
        assert_eq!((at(3, 5)[..3].to_vec(), at(2, 4)[..3].to_vec()), (vec![0; 3], vec![0; 3]));
        // And a copy of the picture has both.
        let (tell, told) = std::sync::mpsc::channel();
        shoot(Box::new(move |w, h, rgba| tell.send((w, h, rgba)).unwrap()));
        draw(&g.device, &g.queue, screen.texture());
        g.device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
        let (w, h, copy) = told.recv().unwrap();
        assert_eq!((w, h, &copy[4 * (4 * 8 + 3)..][..4]), (8, 8, &[255, 0, 0, 255][..]));
        hide();
    }
}
