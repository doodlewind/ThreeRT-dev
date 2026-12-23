//! Run a TypeScript simulation on the host thread and draw its state offscreen.
use std::cell::Cell;
use std::error::Error;
use std::ffi::{CStr, c_char, c_int, c_void};
use std::io::Write;
use threert_gpu::GpuContext;

const WIDTH: u32 = 256;
const HEIGHT: u32 = 128;
type Cars = [f32; 16];
type Batch = Cell<Option<Cars>>;

// Mirrors the host table and signatures in OUT_DIR/librace.h.
#[repr(C)]
struct Host {
    userdata: *mut c_void,
    upload: unsafe extern "C" fn(*mut c_void, *const f32, usize) -> c_int,
}

unsafe extern "C" {
    fn tsn_embed_init(host: *const Host) -> c_int;
    fn tsn_export_advance() -> c_int;
    fn tsn_embed_step(pending: *mut c_int) -> c_int;
    fn tsn_embed_close() -> c_int;
    fn tsn_embed_last_error() -> *const c_char;
}

unsafe extern "C" fn upload(ctx: *mut c_void, data: *const f32, len: usize) -> c_int {
    if data.is_null() || len != 16 {
        return 1;
    }
    // The host keeps the cell alive until close. The typed array is borrowed
    // only during this callback, so copy the four lanes before returning.
    let batch = unsafe { &*ctx.cast::<Batch>() };
    let cars = unsafe { data.cast::<Cars>().read_unaligned() };
    if batch.replace(Some(cars)).is_some() {
        return 1;
    }
    0
}

fn check(status: c_int) -> Result<(), String> {
    if status == 0 {
        return Ok(());
    }
    // The runtime owns the diagnostic until the next call on this thread.
    let error = unsafe { CStr::from_ptr(tsn_embed_last_error()) };
    Err(format!("tsn status {status}: {}", error.to_string_lossy()))
}

fn simulate(mut draw: impl FnMut(&Cars)) -> Result<(), String> {
    let batch = Batch::new(None);
    let host = Host {
        userdata: std::ptr::from_ref(&batch).cast_mut().cast(),
        upload,
    };
    // This thread owns the one runtime for the lifetime of the host table.
    check(unsafe { tsn_embed_init(&host) })?;
    let result = (0..8).try_for_each(|_| {
        let mut pending = 0;
        check(unsafe { tsn_export_advance() })?;
        check(unsafe { tsn_embed_step(&mut pending) })?;
        if pending != 0 {
            return Err("unexpected queued work in synchronous simulation".to_owned());
        }
        draw(&batch.take().ok_or("missing frame data")?);
        Ok(())
    });
    let closed = check(unsafe { tsn_embed_close() });
    result.and(closed)
}

async fn run() -> Result<(), Box<dyn Error>> {
    let (instance, adapter) = threert_gpu::select_adapter(
        threert_gpu::instance_descriptor(),
        wgpu::PowerPreference::default(),
        false,
    )
    .await?;
    let gpu = GpuContext::request(
        instance,
        adapter,
        Default::default(),
        wgpu::Features::empty(),
        None,
    )
    .await?;
    let (device, queue) = (&gpu.device, &gpu.queue);

    let size = wgpu::Extent3d {
        width: WIDTH,
        height: HEIGHT,
        depth_or_array_layers: 1,
    };
    let format = wgpu::TextureFormat::Rgba8Unorm;
    let target = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("track"),
        size,
        format,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
        texture_binding_view_dimension: None,
    });
    let view = target.create_view(&Default::default());
    let shader = device.create_shader_module(wgpu::include_wgsl!("track.wgsl"));
    let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("race"),
        layout: None,
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: Some("vs"),
            buffers: &[],
            compilation_options: Default::default(),
        },
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: Some("fs"),
            targets: &[Some(format.into())],
            compilation_options: Default::default(),
        }),
        primitive: Default::default(),
        multisample: Default::default(),
        depth_stencil: None,
        multiview_mask: None,
        cache: gpu.cache(),
    });
    let uniform = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("cars"),
        size: size_of::<Cars>() as u64,
        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("cars"),
        layout: &pipeline.get_bind_group_layout(0),
        entries: &[wgpu::BindGroupEntry {
            binding: 0,
            resource: uniform.as_entire_binding(),
        }],
    });

    simulate(|cars| {
        // Upload all four objects together. Submit before reusing the buffer.
        queue.write_buffer(&uniform, 0, bytemuck::cast_slice(cars));
        let mut encoder = device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("race"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    resolve_target: None,
                    depth_slice: None,
                    ops: Default::default(),
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.draw(0..3, 0..1);
        }
        queue.submit([encoder.finish()]);
    })?;
    save_finish(&gpu, &target)
}

fn save_finish(gpu: &GpuContext, target: &wgpu::Texture) -> Result<(), Box<dyn Error>> {
    // At 256 pixels, RGBA rows already satisfy WebGPU copy alignment.
    let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("finish"),
        size: u64::from(WIDTH * HEIGHT * 4),
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let mut encoder = gpu.device.create_command_encoder(&Default::default());
    encoder.copy_texture_to_buffer(
        target.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: wgpu::TexelCopyBufferLayout {
                bytes_per_row: Some(WIDTH * 4),
                ..Default::default()
            },
        },
        target.size(),
    );
    gpu.queue.submit([encoder.finish()]);

    let slice = buffer.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |status| {
        let _ = tx.send(status);
    });
    gpu.device.poll(wgpu::PollType::wait_indefinitely())?;
    rx.try_recv()??;
    let pixels = slice.get_mapped_range()?;
    // Each car has a white stripe at its center. Losing state between host
    // calls would leave every car near the start line.
    for (lane, x) in [72, 120, 168, 216].into_iter().enumerate() {
        let row = (32 * lane + 16) * WIDTH as usize * 4;
        for col in 0..WIDTH as usize {
            let offset = row + col * 4;
            let white = pixels[offset..offset + 3] == [255; 3];
            if white != (x - 11..x + 11).contains(&col) {
                return Err(format!("unexpected stripe in lane {lane} at x={col}").into());
            }
        }
    }
    let mut file = std::io::BufWriter::new(std::fs::File::create("frame.ppm")?);
    write!(file, "P6\n{WIDTH} {HEIGHT}\n255\n")?;
    for rgba in pixels.chunks_exact(4) {
        file.write_all(&rgba[..3])?;
    }
    file.flush()?;
    println!("frame.ppm: {WIDTH}x{HEIGHT}, 8 frames, 4 cars");
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    pollster::block_on(run())
}
