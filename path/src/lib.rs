//! ThreeRT native path-tracing host binding (`__native.path`) for the JavaScriptCore runtime.
//!
//! Connects the shared web-platform runtime (`threert-jsc`, `threert-rt`, `threert-canvas2d`, `threert-net`)
//! directly to `threert-render`'s `World` and `LiveCore` path tracer so unmodified Three.js scenes
//! rendered through `@threert/three/path` (`PathTracedRenderer`) run natively with hardware ray tracing,
//! MetalFX / DLSS / OIDN reconstruction, and zero browser overhead.

use std::cell::RefCell;
use std::path::{Component, Path, PathBuf};
use std::ptr::null_mut;
use std::sync::Arc;

use jsc::{
    Ctx, JSObjectGetTypedArrayByteLength, JSObjectGetTypedArrayByteOffset,
    JSObjectGetTypedArrayBytesPtr, JSObjectRef, NativeResult, Value,
};
use serde_json::{Value as J, json};
use threert_render::live::{Camera, LiveCore, RenderingControl, RenderingRequest};
use threert_render::world::World;
use threert_render::{api, gpu};

const BLIT_WGSL: &str = r#"
@group(0) @binding(0) var<storage, read> px: array<u32>;
@group(0) @binding(1) var<uniform> dims: vec4<f32>; // (view_w, view_h, surf_w, surf_h)

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
    return vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
}

fn texel(x: i32, y: i32, w: i32, h: i32) -> vec4<f32> {
    let cx = u32(clamp(x, 0, w - 1));
    let cy = u32(clamp(y, 0, h - 1));
    let c = px[cy * u32(w) + cx];
    return vec4<f32>(
        f32((c >> 16u) & 255u),
        f32((c >> 8u) & 255u),
        f32(c & 255u),
        255.0
    ) / 255.0;
}

@fragment fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    let vw = max(dims.x, 1.0);
    let vh = max(dims.y, 1.0);
    let sw = max(dims.z, 1.0);
    let sh = max(dims.w, 1.0);
    let uv = p.xy / vec2<f32>(sw, sh);
    let q = uv * vec2<f32>(vw, vh) - 0.5;
    let f = fract(q);
    let i = vec2<i32>(floor(q));
    let iw = i32(vw);
    let ih = i32(vh);
    let a = mix(texel(i.x, i.y, iw, ih), texel(i.x + 1, i.y, iw, ih), f.x);
    let b = mix(texel(i.x, i.y + 1, iw, ih), texel(i.x + 1, i.y + 1, iw, ih), f.x);
    return mix(a, b, f.y);
}
"#;

/// What dynamic resolution keeps to, frames a second.
const FRAME_RATE: u32 = 60;

#[derive(Clone, Debug)]
pub struct PathConfig {
    pub assets_dir: PathBuf,
    pub presets_dir: PathBuf,
    pub spp: u32,
    pub bounces: u32,
    /// `None`: dynamic resolution; `Some(scale)`: fixed internal render scale (`0.125..=1.0`).
    pub scale: Option<f32>,
    pub display_scale: f32,
    /// `Some(seconds)`: every frame is this long however long it took (a recording), instead of the time since the last.
    pub fixed_dt: Option<f32>,
}

impl Default for PathConfig {
    fn default() -> Self {
        Self {
            assets_dir: PathBuf::from("assets"),
            presets_dir: PathBuf::from("presets"),
            spp: 1,
            bounces: 4,
            scale: Some(1.0),
            display_scale: 1.0,
            fixed_dt: None,
        }
    }
}

/// Draws the frame (`LiveCore::out_buffer`) into a render target of any size and format.
struct Blit {
    format: wgpu::TextureFormat,
    pipeline: wgpu::RenderPipeline,
    layout: wgpu::BindGroupLayout,
    dims_buf: wgpu::Buffer,
    bind_group: Option<wgpu::BindGroup>,
    /// The view's size and the target's that `bind_group` was made for.
    bound: [u32; 4],
}

impl Blit {
    fn new(d: &wgpu::Device, format: wgpu::TextureFormat) -> Self {
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("threert-path-blit"),
            source: wgpu::ShaderSource::Wgsl(BLIT_WGSL.into()),
        });
        let layout = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("threert-path-blit-bgl"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let pl = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("threert-path-blit-pl"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        let pipeline = d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("threert-path-blit-rp"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs"),
                buffers: &[],
                compilation_options: Default::default(),
            },
            fragment: Some(wgpu::FragmentState {
                module: &module,
                entry_point: Some("fs"),
                targets: &[Some(format.into())],
                compilation_options: Default::default(),
            }),
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        });
        let dims_buf = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("threert-path-blit-dims"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Self { format, pipeline, layout, dims_buf, bind_group: None, bound: [0; 4] }
    }

    /// Binds `core`'s frame for a target of `size`.
    fn bind(&mut self, core: &LiveCore, size: (u32, u32)) {
        let dims = [core.w, core.h, size.0, size.1];
        if self.bind_group.is_some() && self.bound == dims {
            return;
        }
        core.g.queue.write_buffer(&self.dims_buf, 0, bytemuck::cast_slice(&dims.map(|v| v as f32)));
        self.bind_group = Some(core.g.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("threert-path-blit-bg"),
            layout: &self.layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: core.out_buffer().as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: self.dims_buf.as_entire_binding() },
            ],
        }));
        self.bound = dims;
    }

    fn draw(&self, enc: &mut wgpu::CommandEncoder, view: &wgpu::TextureView) {
        let mut rp = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("threert-path-present"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::BLACK), store: wgpu::StoreOp::Store },
            })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        rp.set_pipeline(&self.pipeline);
        rp.set_bind_group(0, self.bind_group.as_ref().expect("Blit::bind"), &[]);
        rp.draw(0..3, 0..1);
    }
}

struct SurfaceBlit {
    surface: wgpu::Surface<'static>,
    _window: Arc<winit::window::Window>,
    config: wgpu::SurfaceConfiguration,
    blit: Blit,
}

// Field order matters: `surface_blit` MUST drop BEFORE `core` and `gpu` so the `wgpu::Surface`
// (`CAMetalLayer` swapchain) is released while `wgpu::Device` / `wgpu::Instance` and `Window` are still alive.
struct PathState {
    config: PathConfig,
    world: World,
    rendering: RenderingControl,
    surface_blit: Option<SurfaceBlit>,
    /// What draws the frame into a host's texture (`render_frame_to`).
    texture_blit: Option<Blit>,
    core: Option<LiveCore>,
    gpu: Option<gpu::Gpu>,
    last_scene_cam: Option<Camera>,
    frames_rendered: u32,
}

impl Default for PathState {
    fn default() -> Self {
        Self {
            config: PathConfig::default(),
            world: World::default(),
            rendering: RenderingControl::default(),
            gpu: None,
            core: None,
            surface_blit: None,
            texture_blit: None,
            last_scene_cam: None,
            frames_rendered: 0,
        }
    }
}

thread_local! {
    static STATE: RefCell<PathState> = RefCell::default();
}

/// Initializes the headless GPU device and path-tracing configuration.
pub fn init(config: PathConfig) -> Result<(), String> {
    adopt(config, gpu::Gpu::new().map_err(|e| format!("{e:#}"))?);
    Ok(())
}

/// Initializes the path tracer on a device the host already has: its frames go into textures of that device
/// (`render_frame_to`), and textures of that device into the scene (`write_stream_texture`).
pub fn init_on_device(config: PathConfig, instance: wgpu::Instance, adapter: wgpu::Adapter, device: wgpu::Device, queue: wgpu::Queue) -> Result<(), String> {
    adopt(config, gpu::Gpu::on_device(instance, adapter, device, queue, gpu::GpuOptions::from_env()).map_err(|e| format!("{e:#}"))?);
    Ok(())
}

fn adopt(config: PathConfig, g: gpu::Gpu) {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        st.config = config;
        st.gpu = Some(g);
    });
}

/// Initializes the GPU device with a live `winit` window swapchain surface.
pub fn init_with_window(config: PathConfig, window: Arc<winit::window::Window>) -> Result<(), String> {
    let g = gpu::Gpu::new().map_err(|e| format!("{e:#}"))?;
    let surface = g.instance.create_surface(window.clone()).map_err(|e| format!("create_surface: {e}"))?;
    let caps = surface.get_capabilities(&g.adapter);
    let format = caps.formats.iter().copied().find(|f| !f.has_srgb_suffix()).unwrap_or(caps.formats[0]);
    let size = window.inner_size();
    let surf_cfg = wgpu::SurfaceConfiguration {
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        format,
        width: size.width.max(1),
        height: size.height.max(1),
        present_mode: wgpu::PresentMode::Fifo,
        desired_maximum_frame_latency: 2,
        alpha_mode: caps.alpha_modes[0],
        view_formats: vec![],
        color_space: Default::default(),
    };
    surface.configure(&g.device, &surf_cfg);

    let blit = Blit::new(&g.device, format);
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        st.config = config;
        st.gpu = Some(g);
        st.surface_blit = Some(SurfaceBlit { surface, _window: window, config: surf_cfg, blit });
    });
    Ok(())
}

/// Reconfigures the swapchain surface when the host window resizes in physical pixels.
pub fn resize_surface(phys_w: u32, phys_h: u32) {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let device = st.core.as_ref().map(|c| c.g.device.clone()).or_else(|| st.gpu.as_ref().map(|g| g.device.clone()));
        let (Some(d), Some(sb)) = (device, st.surface_blit.as_mut()) else { return };
        let nw = phys_w.max(1);
        let nh = phys_h.max(1);
        if sb.config.width == nw && sb.config.height == nh {
            return;
        }
        sb.config.width = nw;
        sb.config.height = nh;
        sb.surface.configure(&d, &sb.config);
    });
}

/// Reads back the last rendered frame as top-down sRGB BGRA8 (`width`, `height`, `bgra`).
pub fn read_bgra() -> Result<(u32, u32, Vec<u8>), String> {
    STATE.with(|s| {
        let st = s.borrow();
        let core = st.core.as_ref().ok_or_else(|| "no path-traced frame has been rendered yet".to_string())?;
        let bgra = core.read_bgra().map_err(|e| format!("{e:#}"))?;
        Ok((core.w, core.h, bgra))
    })
}

/// Reads back the last rendered frame as top-down unpremultiplied sRGB RGBA8 (`width`, `height`, `rgba`).
pub fn read_rgba() -> Result<(u32, u32, Vec<u8>), String> {
    let (w, h, bgra) = read_bgra()?;
    let mut rgba = Vec::with_capacity(bgra.len());
    for px in bgra.chunks_exact(4) {
        rgba.extend_from_slice(&[px[2], px[1], px[0], 255]);
    }
    Ok((w, h, rgba))
}

/// Re-trace the last submitted Three.js scene with the offline integrator.
/// This is a still image at output resolution. No live history, dynamic
/// resolution or denoiser contributes to its samples.
pub fn render_reference(spp: u32) -> Result<(u32, u32, Vec<u8>), String> {
    use threert_render::{desc::Exposure, ltree, post, prepare, scene};
    if spp == 0 {
        return Err("a reference image requires at least one sample per pixel".into());
    }
    STATE.with(|s| {
        let st = s.borrow();
        let core = st.core.as_ref().ok_or_else(|| "no path-traced frame has been rendered yet".to_string())?;
        let mut scene = scene::build(&st.world, &st.config.assets_dir, &st.config.presets_dir, None)
            .map_err(|e| format!("reference scene: {e:#}"))?;
        (scene.width, scene.height) = (core.w, core.h);
        let mut timings = Vec::new();
        let mut prep = prepare(&core.g, &mut scene, &mut timings);
        // Apply the same bounce ceiling as LiveCore.
        prep.params.counts[2] = prep.params.counts[2].min(st.config.bounces);
        let frame = core.g.render(
            &scene, bytemuck::cast_slice(&prep.nodes), &prep.emitters, &prep.gpu_emitter_tris,
            &prep.emitter_runs, ltree::nodes_of(prep.light_tree.as_ref()), &prep.env, &prep.env_cdf,
            &prep.energy, prep.params, spp, &mut timings,
        ).map_err(|e| format!("reference render: {e:#}"))?;
        let mut image = post::Image {
            w: frame.width as usize,
            h: frame.height as usize,
            px: frame.color.into_iter().map(Into::into).collect(),
        };
        let post = &scene.preset.post;
        let (exposure, _) = post::exposure_scale(&image, &scene.camera.exposure, post);
        // As in the offline CLI, meter the scene before compositing particles.
        for (pixel, overlay) in image.px.iter_mut().zip(frame.overlay) {
            for c in 0..3 {
                pixel[c] = pixel[c] * overlay[3] + overlay[c];
            }
        }
        let compensation = match scene.camera.exposure {
            Exposure::Auto { compensation, .. } => 2f32.powf(compensation),
            Exposure::Manual { .. } => 1.0,
        };
        Ok((core.w, core.h, post::finish(&image, exposure, compensation, post)))
    })
}

pub fn frames_rendered() -> u32 {
    STATE.with(|s| s.borrow().frames_rendered)
}

pub fn adapter_summary() -> String {
    STATE.with(|s| {
        let st = s.borrow();
        let g = st.core.as_ref().map(|c| &c.g).or(st.gpu.as_ref());
        match g {
            Some(g) => format!("{} ({:?}, hwrt={})", g.adapter_info.name, g.adapter_info.backend, g.hwrt),
            None => "uninitialized".to_string(),
        }
    })
}

pub fn reset() {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if let Some(lc) = st.core.as_ref() {
            let _ = lc.g.device.poll(wgpu::PollType::wait_indefinitely());
        } else if let Some(g) = st.gpu.as_ref() {
            let _ = g.device.poll(wgpu::PollType::wait_indefinitely());
        }
        // Drop swapchain surface first while device & window are alive.
        st.surface_blit = None;
        st.texture_blit = None;
        st.core = None;
        st.gpu = None;
        *st = PathState::default();
    });
}

// --------------------------------------------------------------------------- JSC argument helpers

type F = fn(Ctx, &[Value]) -> NativeResult;

fn is_missing(c: Ctx, a: &[Value], i: usize) -> bool {
    a.get(i).is_none_or(|v| v.is_nullish(c))
}

fn num(c: Ctx, a: &[Value], i: usize) -> f64 {
    a.get(i).map(|v| v.to_num(c)).unwrap_or(0.0)
}

fn u32_arg(c: Ctx, a: &[Value], i: usize) -> u32 {
    let v = num(c, a, i);
    if v.is_finite() && v > 0.0 { v.min(u32::MAX as f64) as u32 } else { 0 }
}

fn str_arg(c: Ctx, a: &[Value], i: usize) -> String {
    a.get(i).map(|v| v.to_string(c)).unwrap_or_default()
}

fn json_arg(c: Ctx, a: &[Value], i: usize, what: &str) -> Result<J, String> {
    if is_missing(c, a, i) {
        return Ok(J::Null);
    }
    serde_json::from_str(&str_arg(c, a, i)).map_err(|e| format!("TypeError: engine.{what}: {e}"))
}

fn typed_bytes<'a>(c: Ctx, a: &[Value], i: usize) -> Option<&'a [u8]> {
    let v = *a.get(i)?;
    if v.is_nullish(c) || !v.is_object(c) {
        return None;
    }
    unsafe {
        let o = v.0 as JSObjectRef;
        let ptr = JSObjectGetTypedArrayBytesPtr(c.0, o, null_mut()) as *const u8;
        let len = JSObjectGetTypedArrayByteLength(c.0, o, null_mut());
        if ptr.is_null() {
            return if len == 0 { Some(&[]) } else { None };
        }
        let off = JSObjectGetTypedArrayByteOffset(c.0, o, null_mut());
        Some(std::slice::from_raw_parts(ptr.add(off), len))
    }
}

fn f32_slice(c: Ctx, a: &[Value], i: usize, what: &str) -> Result<Vec<f32>, String> {
    let bytes = typed_bytes(c, a, i).ok_or_else(|| format!("TypeError: engine.{what}: expected Float32Array"))?;
    if bytes.len() % 4 != 0 {
        return Err(format!("TypeError: engine.{what}: byte length {} is not a multiple of 4", bytes.len()));
    }
    Ok(bytes
        .chunks_exact(4)
        .map(|b| f32::from_ne_bytes([b[0], b[1], b[2], b[3]]))
        .collect())
}

fn opt_f32_slice(c: Ctx, a: &[Value], i: usize, what: &str) -> Result<Option<Vec<f32>>, String> {
    if is_missing(c, a, i) {
        return Ok(None);
    }
    f32_slice(c, a, i, what).map(Some)
}

fn u32_slice(c: Ctx, a: &[Value], i: usize, what: &str) -> Result<Vec<u32>, String> {
    let bytes = typed_bytes(c, a, i).ok_or_else(|| format!("TypeError: engine.{what}: expected Uint32Array"))?;
    if bytes.len() % 4 != 0 {
        return Err(format!("TypeError: engine.{what}: byte length {} is not a multiple of 4", bytes.len()));
    }
    Ok(bytes
        .chunks_exact(4)
        .map(|b| u32::from_ne_bytes([b[0], b[1], b[2], b[3]]))
        .collect())
}

fn opt_u32_slice(c: Ctx, a: &[Value], i: usize, what: &str) -> Result<Option<Vec<u32>>, String> {
    if is_missing(c, a, i) {
        return Ok(None);
    }
    u32_slice(c, a, i, what).map(Some)
}

fn map_api_err(e: api::Error) -> String {
    match e {
        api::Error::Type(m) => format!("TypeError: {m}"),
        api::Error::Other(err) => format!("{err:#}"),
    }
}

fn unpremultiply_bitmap(bmp: &canvas2d::Bitmap) -> Vec<u8> {
    let w = bmp.width as usize;
    let h = bmp.height as usize;
    let mut out = vec![0u8; w * h * 4];
    for y in 0..h {
        let row = &bmp.data[y * bmp.stride..y * bmp.stride + w * 4];
        let dst = &mut out[y * w * 4..(y + 1) * w * 4];
        for x in 0..w {
            let r = row[x * 4];
            let g = row[x * 4 + 1];
            let b = row[x * 4 + 2];
            let a = row[x * 4 + 3];
            if a != 0 && a != 255 {
                let un = |v: u8| ((v as u32 * 255 + a as u32 / 2) / a as u32).min(255) as u8;
                dst[x * 4] = un(r);
                dst[x * 4 + 1] = un(g);
                dst[x * 4 + 2] = un(b);
                dst[x * 4 + 3] = a;
            } else {
                dst[x * 4..x * 4 + 4].copy_from_slice(&[r, g, b, a]);
            }
        }
    }
    out
}

// --------------------------------------------------------------------------- `__native.path` calls

fn js_info(c: Ctx, _: &[Value]) -> NativeResult {
    let j = STATE.with(|s| {
        let st = s.borrow();
        let g = st.core.as_ref().map(|core| &core.g).or(st.gpu.as_ref());
        match g {
            Some(g) => json!({
                "hwrt": g.hwrt,
                "adapter": g.adapter_info.name,
                "backend": format!("{:?}", g.adapter_info.backend),
                "tier": g.tier.name(),
            }),
            None => json!({ "hwrt": false, "adapter": "uninitialized" }),
        }
    });
    Ok(c.json(&j.to_string()))
}

fn js_read_asset(c: Ctx, a: &[Value]) -> NativeResult {
    let rel = str_arg(c, a, 0);
    let clean = rel.trim_start_matches("./").trim_start_matches('/');
    let p = Path::new(clean);
    if clean.is_empty() || p.is_absolute() || p.components().any(|comp| matches!(comp, Component::ParentDir)) {
        return Ok(c.null());
    }
    let root = STATE.with(|s| s.borrow().config.assets_dir.clone());
    match std::fs::read(root.join(p)) {
        Ok(bytes) => Ok(c.array_buffer(bytes)),
        Err(_) => Ok(c.null()),
    }
}

fn js_geometry(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let pos = f32_slice(c, a, 1, "geometry.positions")?;
    let norm = f32_slice(c, a, 2, "geometry.normals")?;
    let uv = f32_slice(c, a, 3, "geometry.uvs")?;
    let idx = u32_slice(c, a, 4, "geometry.indices")?;
    let groups = opt_u32_slice(c, a, 5, "geometry.groups")?;
    let colors = opt_f32_slice(c, a, 6, "geometry.colors")?;
    STATE.with(|s| {
        api::geometry(
            &mut s.borrow_mut().world,
            id,
            &pos,
            &norm,
            &uv,
            &idx,
            groups.as_deref(),
            colors.as_deref(),
        )
        .map_err(map_api_err)
    })?;
    Ok(c.undefined())
}

fn js_texture(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let desc = json_arg(c, a, 1, "texture")?;
    let data = if is_missing(c, a, 2) {
        None
    } else {
        Some(typed_bytes(c, a, 2).ok_or_else(|| "TypeError: engine.texture: expected Uint8Array".to_string())?.to_vec())
    };
    STATE.with(|s| api::texture(&mut s.borrow_mut().world, id, &desc, data.as_deref()).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_bitmap_texture(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let desc = json_arg(c, a, 1, "bitmapTexture")?;
    let bmp_id = u32_arg(c, a, 2);
    let rgba = canvas2d::with_bitmap(bmp_id, unpremultiply_bitmap)
        .ok_or_else(|| format!("TypeError: engine.bitmapTexture: unknown bitmap id {bmp_id}"))?;
    STATE.with(|s| api::texture(&mut s.borrow_mut().world, id, &desc, Some(&rgba)).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_write_stream(c: Ctx, a: &[Value]) -> NativeResult {
    let name = str_arg(c, a, 0);
    let width = u32_arg(c, a, 1);
    let height = u32_arg(c, a, 2);
    let pixels: Vec<u8> = if !is_missing(c, a, 3) {
        typed_bytes(c, a, 3)
            .ok_or_else(|| "TypeError: engine.writeStream: expected Uint8Array".to_string())?
            .to_vec()
    } else if !is_missing(c, a, 4) {
        let bmp_id = u32_arg(c, a, 4);
        match canvas2d::with_bitmap(bmp_id, unpremultiply_bitmap) {
            Some(px) => px,
            None => return Ok(c.bool(false)),
        }
    } else {
        return Ok(c.bool(false));
    };

    let updated = STATE.with(|s| -> Result<bool, String> {
        let mut st = s.borrow_mut();
        if let Some(core) = st.core.as_mut() {
            core.write_stream(&name, width, height, &pixels).map_err(|e| format!("{e:#}"))
        } else {
            Ok(false)
        }
    })?;
    Ok(c.bool(updated))
}

fn js_shader(c: Ctx, a: &[Value]) -> NativeResult {
    let name = str_arg(c, a, 0);
    let code = str_arg(c, a, 1);
    let helpers = str_arg(c, a, 2);
    STATE.with(|s| s.borrow_mut().world.set_shader(&name, code, helpers));
    Ok(c.undefined())
}

fn js_volume_fn(c: Ctx, a: &[Value]) -> NativeResult {
    let name = str_arg(c, a, 0);
    let code = str_arg(c, a, 1);
    let helpers = str_arg(c, a, 2);
    STATE.with(|s| s.borrow_mut().world.set_volume_fn(&name, code, helpers));
    Ok(c.undefined())
}

fn js_particle_fn(c: Ctx, a: &[Value]) -> NativeResult {
    let name = str_arg(c, a, 0);
    let code = str_arg(c, a, 1);
    let helpers = str_arg(c, a, 2);
    STATE.with(|s| s.borrow_mut().world.set_particle_fn(&name, code, helpers));
    Ok(c.undefined())
}

fn js_particle_data(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let rows = u32_arg(c, a, 1);
    let data = f32_slice(c, a, 2, "particleData")?;
    STATE.with(|s| s.borrow_mut().world.set_particle_data(id, rows, &data).map_err(|e| format!("{e:#}")))?;
    Ok(c.undefined())
}

fn js_material(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let desc = json_arg(c, a, 1, "material")?;
    STATE.with(|s| api::material(&mut s.borrow_mut().world, id, &desc).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_object(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let desc = json_arg(c, a, 1, "object")?;
    STATE.with(|s| api::object(&mut s.borrow_mut().world, id, &desc).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_transform(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let trs = f32_slice(c, a, 1, "transform")?;
    STATE.with(|s| api::transform(&mut s.borrow_mut().world, id, &trs).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_matrix(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let m = f32_slice(c, a, 1, "matrix")?;
    STATE.with(|s| api::matrix(&mut s.borrow_mut().world, id, &m).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_instances(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let count = u32_arg(c, a, 1);
    let mats = opt_f32_slice(c, a, 2, "instances.matrices")?;
    let cols = opt_f32_slice(c, a, 3, "instances.colors")?;
    let cust = opt_f32_slice(c, a, 4, "instances.customData")?;
    STATE.with(|s| {
        s.borrow_mut()
            .world
            .set_instances(id, count, mats, cols, cust)
            .map_err(|e| format!("{e:#}"))
    })?;
    Ok(c.undefined())
}

fn js_visible(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let vis = a.get(1).is_none_or(|v| v.to_bool(c));
    STATE.with(|s| s.borrow_mut().world.set_visible(id, vis).map_err(|e| format!("{e:#}")))?;
    Ok(c.undefined())
}

fn js_power(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let p = num(c, a, 1) as f32;
    STATE.with(|s| s.borrow_mut().world.set_power(id, p).map_err(|e| format!("{e:#}")))?;
    Ok(c.undefined())
}

fn js_custom_data(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let v = [num(c, a, 1), num(c, a, 2), num(c, a, 3), num(c, a, 4)];
    STATE.with(|s| api::custom_data(&mut s.borrow_mut().world, id, &v).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_light(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let desc = json_arg(c, a, 1, "light")?;
    STATE.with(|s| api::light(&mut s.borrow_mut().world, id, &desc).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_camera(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    let desc = json_arg(c, a, 1, "camera")?;
    STATE.with(|s| api::camera(&mut s.borrow_mut().world, id, &desc).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_remove(c: Ctx, a: &[Value]) -> NativeResult {
    let id = u32_arg(c, a, 0);
    STATE.with(|s| {
        let mut none_phys = None;
        api::remove(&mut s.borrow_mut().world, &mut none_phys, id);
    });
    Ok(c.undefined())
}

fn js_environment(c: Ctx, a: &[Value]) -> NativeResult {
    let desc = json_arg(c, a, 0, "environment")?;
    STATE.with(|s| api::environment(&mut s.borrow_mut().world, &desc).map_err(map_api_err))?;
    Ok(c.undefined())
}

fn js_settings(c: Ctx, a: &[Value]) -> NativeResult {
    let desc = json_arg(c, a, 0, "settings")?;
    STATE.with(|s| api::settings(&mut s.borrow_mut().world, &desc));
    Ok(c.undefined())
}

fn js_set_rendering(c: Ctx, a: &[Value]) -> NativeResult {
    let j = json_arg(c, a, 0, "setRendering")?;
    let req = RenderingRequest::from_json(&j).map_err(|e| format!("TypeError: {e:#}"))?;
    STATE.with(|s| s.borrow().rendering.request(req));
    Ok(c.undefined())
}

fn js_rendering_status(c: Ctx, _: &[Value]) -> NativeResult {
    let txt = STATE.with(|s| s.borrow().rendering.status().to_string());
    Ok(c.str(&txt))
}

fn js_pick(c: Ctx, a: &[Value]) -> NativeResult {
    let u = num(c, a, 0) as f32;
    let v = num(c, a, 1) as f32;
    let hit = STATE.with(|s| {
        let st = s.borrow();
        let core = st.core.as_ref()?;
        let (target, p, instance_id) = core.pick(u, v)?;
        let (o, d) = core.ray(u, v);
        let mut payload = json!({
            "target": target,
            "point": [p.x, p.y, p.z],
            "ray": { "origin": o.to_array(), "direction": d.to_array() },
        });
        if let Some(i) = instance_id {
            payload["instanceId"] = i.into();
        }
        Some(payload.to_string())
    });
    Ok(match hit {
        Some(txt) => c.str(&txt),
        None => c.null(),
    })
}

/// Where a frame goes besides `LiveCore::out_buffer`.
enum Target<'a> {
    /// The window (nothing, headless).
    Surface,
    Texture(&'a wgpu::Texture),
}

/// Traces the next frame of the scene and draws it into `target`, a colour attachment on the shared device
/// (`init_on_device`). Submitted when this returns: what the host submits after it sees the frame.
pub fn render_frame_to(dt: f32, target: &wgpu::Texture) -> Result<String, String> {
    render_frame(target.width(), target.height(), dt, Target::Texture(target))
}

/// The next picture of the stream texture `name`, from a texture on the shared device (`Gpu::write_stream_texture`).
/// False while the uploaded scene has no such stream.
pub fn write_stream_texture(name: &str, picture: &wgpu::Texture) -> Result<bool, String> {
    STATE.with(|s| match s.borrow_mut().core.as_mut() {
        Some(core) => core.write_stream_texture(name, picture).map_err(|e| format!("{e:#}")),
        None => Ok(false),
    })
}

/// Samples per pixel of the frames from here on.
pub fn set_spp(spp: u32) {
    STATE.with(|s| s.borrow_mut().config.spp = spp.max(1));
}

fn render_frame(w: u32, h: u32, dt: f32, target: Target) -> Result<String, String> {
    STATE.with(|s| -> Result<String, String> {
        let mut st = s.borrow_mut();
        let PathState { config, world, rendering, gpu, core, surface_blit, texture_blit, last_scene_cam, frames_rendered } = &mut *st;

        let mut rebuilt = false;
        if core.is_none() {
            let g = match gpu.take() {
                Some(g) => g,
                None => gpu::Gpu::new().map_err(|e| format!("{e:#}"))?,
            };
            world.take_changes();
            let mut lc = LiveCore::new(g, world, &config.assets_dir, &config.presets_dir, w, h)
                .map_err(|e| format!("LiveCore::new: {e:#}"))?;
            lc.bounces = config.bounces;
            lc.fixed_dt = config.fixed_dt;
            lc.set_display_scale(config.display_scale);
            if let Some(sc) = config.scale {
                lc.set_scale(sc);
            } else {
                lc.set_scale(0.0);
            }
            lc.attach_rendering_control(rendering.clone());
            let cam = lc.scene_camera();
            lc.set_camera(cam);
            *last_scene_cam = Some(cam);
            *core = Some(lc);
            rebuilt = true;
        } else if let Some(lc) = core.as_mut() {
            if lc.w != w || lc.h != h {
                lc.resize(w, h).map_err(|e| format!("LiveCore::resize: {e:#}"))?;
                // (The frame's buffer is another one now.)
                for blit in surface_blit.iter_mut().map(|sb| &mut sb.blit).chain(texture_blit.as_mut()) {
                    blit.bind_group = None;
                }
            }
            lc.advance_time(dt);
            rebuilt = lc.commit(world).map_err(|e| format!("LiveCore::commit: {e:#}"))?;
            let cam = lc.scene_camera();
            if *last_scene_cam != Some(cam) {
                *last_scene_cam = Some(cam);
                lc.set_camera(cam);
            }
        }

        let lc = core.as_mut().unwrap();
        let spp = config.spp.max(1);

        match (target, surface_blit.as_mut()) {
            (Target::Texture(texture), _) => {
                if texture_blit.as_ref().is_none_or(|b| b.format != texture.format()) {
                    *texture_blit = Some(Blit::new(&lc.g.device, texture.format()));
                }
                let blit = texture_blit.as_mut().unwrap();
                blit.bind(lc, (texture.width(), texture.height()));
                let view = texture.create_view(&Default::default());
                lc.render(spp, |enc, _| blit.draw(enc, &view));
            }
            (Target::Surface, Some(sb)) => {
                sb.blit.bind(lc, (sb.config.width, sb.config.height));
                let frame_tex = match sb.surface.get_current_texture() {
                    wgpu::CurrentSurfaceTexture::Success(t) | wgpu::CurrentSurfaceTexture::Suboptimal(t) => Some(t),
                    wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Lost => {
                        sb.surface.configure(&lc.g.device, &sb.config);
                        None
                    }
                    _ => None,
                };
                if let Some(tex) = frame_tex {
                    let view = tex.texture.create_view(&Default::default());
                    lc.render(spp, |enc, _| sb.blit.draw(enc, &view));
                    lc.g.queue.present(tex);
                } else {
                    lc.render(spp, |_, _| {});
                }
            }
            (Target::Surface, None) => {
                lc.render(spp, |_, _| {});
            }
        }

        // (Only where no scale is set: `PathConfig::scale` None.)
        lc.govern_resolution(FRAME_RATE);

        *frames_rendered += 1;
        Ok(json!({
            "frame": *frames_rendered,
            "rebuilt": rebuilt,
            "triangles": lc.triangles,
            "gpuMs": lc.gpu_ms,
            "scale": lc.render_scale,
        })
        .to_string())
    })
}

fn js_render_frame(c: Ctx, a: &[Value]) -> NativeResult {
    let w = u32_arg(c, a, 0).max(1);
    let h = u32_arg(c, a, 1).max(1);
    let dt = (num(c, a, 2) as f32).clamp(0.0, 0.25);
    render_frame(w, h, dt, Target::Surface).map(|summary| c.str(&summary))
}

/// Installs `__native.path` on `__native` inside the JavaScriptCore context.
pub fn install(c: Ctx, native: Value) {
    let o = c.object();
    native.set(c, "path", o);
    let fns: &[(&str, F)] = &[
        ("info", js_info),
        ("readAsset", js_read_asset),
        ("geometry", js_geometry),
        ("texture", js_texture),
        ("bitmapTexture", js_bitmap_texture),
        ("writeStream", js_write_stream),
        ("shader", js_shader),
        ("volumeFunction", js_volume_fn),
        ("particleFunction", js_particle_fn),
        ("particleData", js_particle_data),
        ("material", js_material),
        ("object", js_object),
        ("transform", js_transform),
        ("matrix", js_matrix),
        ("instances", js_instances),
        ("visible", js_visible),
        ("power", js_power),
        ("customData", js_custom_data),
        ("light", js_light),
        ("camera", js_camera),
        ("remove", js_remove),
        ("environment", js_environment),
        ("settings", js_settings),
        ("setRendering", js_set_rendering),
        ("renderingStatus", js_rendering_status),
        ("renderFrame", js_render_frame),
        ("pick", js_pick),
    ];
    for &(name, f) in fns {
        o.set(c, name, c.function(move |c, _, a| f(c, a)));
    }
}
