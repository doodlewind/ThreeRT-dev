//! WebGPU (`navigator.gpu`) for the JavaScriptCore runtime, over wgpu 31 on Metal and Vulkan.
//!
//! `runtime/webgpu.ts` defines the JS objects (`GPUDevice`, `GPUBuffer`, …); every native-backed
//! object is an integer id into a per-page slab ([`res::Slab`]). The binding is shaped for
//! three.js's `WebGPURenderer` at native speed:
//!
//! * **Command encoders are recorded in JS.** Pass commands (setPipeline / setBindGroup /
//!   setVertexBuffer / draw* / …) and copies append words to a typed-array stream; `finish()`
//!   hands the stream over in one call and [`cmd::encode`] replays it into wgpu. A frame costs
//!   one native call per command encoder plus one per `queue.submit`, not one per command.
//! * **`queue.writeBuffer` is batched.** Data is copied (read in place from the typed array)
//!   into a staging blob; at `submit` the blob goes to the GPU with one `write_buffer` and the
//!   writes become `copy_buffer_to_buffer` commands ahead of the submitted command buffers (wgpu
//!   allocates a staging buffer per `write_buffer`, which dominates with hundreds of uniform
//!   updates per frame).
//! * Creation calls with big dictionaries (pipelines, layouts, bind groups, textures) pass JSON.
//!
//! Errors follow WebGPU: wgpu validation errors land in the page's error scopes or become
//! `uncapturederror` events ([`gpu::report`]); bad input never panics (ranges that wgpu would
//! panic on are validated here first).
//!
//! # Host API
//!
//! ```ignore
//! // once per process, before the first page (Metal, high-performance adapter):
//! let gpu = webgpu::init(&webgpu::GpuOptions::default())?;
//! // the PocketJS UI renderer shares the device:
//! let (device, queue) = (webgpu::device(), webgpu::queue());
//!
//! // per page, next to the other modules:
//! webgpu::install(ctx, native);            // defines __native.gpu; runtime.js mounts navigator.gpu
//!
//! // per frame:
//! let frame = surface.get_current_texture()?;
//! webgpu::set_window_target(&frame.texture, logical_w, logical_h);
//! /* __rt.frame(now): the page renders into __pocketGpuCanvas */
//! let out = webgpu::end_window_frame();     // flushes, blits if needed, releases the texture
//! if out.drew { /* composite the UI over frame.texture (out.opaque: ignore its alpha) */ }
//! frame.present();
//! ```
//!
//! The window canvas (`globalThis.__pocketGpuCanvas`) renders **directly** into the host texture
//! when the page configured the host texture's format (see `getPreferredCanvasFormat()`, which
//! returns it), its size matches `canvas.width/height`, and the host texture's usage covers the
//! configured usage (three.js asks for `RENDER_ATTACHMENT | COPY_SRC`). Otherwise the page renders
//! into an intermediate texture that [`end_window_frame`] scales/converts into the target.
//!
//! Headless: [`Offscreen`] owns a target texture and reads it back as RGBA8.
//!
//! The device's uncaptured-error handler belongs to this crate; host renderers that want their
//! own errors should use wgpu error scopes (they take precedence over the handler).
use std::cell::RefCell;
use std::mem::ManuallyDrop;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use jsc::{Ctx, Value};

mod args;
pub mod arguments;
mod canvas;
mod completions;
pub use completions::idle_until_callback;
pub mod cmd;
pub mod desc;
pub mod fmt;
pub mod gpu;
#[cfg(feature = "ray-query")]
pub mod ray;
#[cfg(feature = "ray-query")]
mod reconstruction;
pub mod image;
mod js;
mod memory;
pub mod overlay;
pub mod pace;
mod pipelines;
#[cfg(feature = "native-raster")]
#[doc(hidden)]
pub mod raster;
mod reclaim;
mod replay;
pub mod res;
mod shader;
pub mod stream;
pub mod timing;
mod uploads;
pub mod world;

pub use gpu::{Gpu, GpuOptions};
/// Other native bindings on this VM can reuse the same calibrated numeric
/// decoder. Falls back to JavaScriptCore on a different value representation.
pub use args::num as js_number;

use canvas::{Blitter, Canvas, Target};
use res::Slab;

/// Create the process-wide instance/adapter/device/queue (idempotent).
pub fn init(opts: &GpuOptions) -> Result<gpu::Handle, String> {
    gpu::init(opts)
}

fn g() -> gpu::Handle {
    gpu::get().expect("webgpu::init() must be called first")
}
pub fn gpu() -> Option<gpu::Handle> {
    gpu::get()
}
#[cfg(not(target_os = "android"))]
pub fn instance() -> &'static wgpu::Instance {
    &g().instance
}
#[cfg(not(target_os = "android"))]
pub fn adapter() -> &'static wgpu::Adapter {
    &g().adapter
}
#[cfg(not(target_os = "android"))]
pub fn device() -> &'static wgpu::Device {
    &g().device
}
#[cfg(not(target_os = "android"))]
pub fn queue() -> &'static wgpu::Queue {
    &g().queue
}

// Android can lose the Vulkan device and start a fresh one on the next page.
// Never hand out permanent references to a replaceable device.
#[cfg(target_os = "android")]
pub fn instance() -> wgpu::Instance { g().instance.clone() }
#[cfg(target_os = "android")]
pub fn adapter() -> wgpu::Adapter { g().adapter.clone() }
#[cfg(target_os = "android")]
pub fn device() -> wgpu::Device { g().device.clone() }
#[cfg(target_os = "android")]
pub fn queue() -> wgpu::Queue { g().queue.clone() }

/// Define `__native.gpu` for a page (call after [`init`]; without a device, pages see
/// `navigator.gpu.requestAdapter()` resolve to null).
pub fn install(c: Ctx, native: Value) {
    install_with_tuning(c, native, false);
}

/// Lets the page have the files of `directory` read and unpacked straight into GPU buffers. Call after `install`.
pub fn install_streams(c: Ctx, native: Value, directory: std::path::PathBuf) {
    js::install_streams(c, native, directory);
}

/// Mobile tuning is per page so the host can benchmark against the same app
/// with the original allocation and marshaling paths. Returns true only if
/// fast number marshaling passed the live JSC representation checks.
pub fn install_with_tuning(c: Ctx, native: Value, tuned: bool) -> bool {
    let fast = args::calibrate(c, tuned || !cfg!(target_os = "android"));
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        st.tuned = tuned;
        st.anisotropy_cap = if tuned { 2 } else { 16 };
    });
    js::install(c, native);
    rt::on_reset(reset);
    fast
}

/// Replay this page's submits on the render worker while its scripts go on, whatever the platform's default.
/// Upload deduplication stays off: only the page's own thread could tell it what the GPU has overwritten.
/// Timestamped frames still replay inline.
pub fn set_threaded(threaded: bool) {
    STATE.with(|s| s.borrow_mut().threaded = threaded);
}

pub fn set_anisotropy_cap(cap: u16) {
    let clamped = cap.clamp(1, 16);
    STATE.with(|s| s.borrow_mut().anisotropy_cap = clamped);
}

// ------------------------------------------------------------------------------------- state

/// (resource id, destination offset or texture region, staging offset, size)
type WriteOp = (u32, u64, u32, u32);

#[derive(Default)]
pub(crate) struct Writes {
    pub staging: Vec<u8>,
    pub ops: Vec<WriteOp>,
    /// mapped staging memory the batches are copied from, reused once the GPU is done with it
    /// (created on first use)
    pub belt: Option<wgpu::util::StagingBelt>,
    // A native encoder may cross to the worker before a queue callback.
    belt_active: bool,
}

impl Writes {
    pub(crate) fn finish_belt(&mut self) {
        if let Some(belt) = self.belt.as_mut() {
            belt.finish();
        }
        self.belt_active = false;
    }

    /// Records a copy of `bytes` into a buffer of the host's own.
    #[cfg(feature = "ray-query")]
    fn copy_into(&mut self, device: &wgpu::Device, encoder: &mut wgpu::CommandEncoder, to: &wgpu::Buffer, bytes: &[u8]) {
        // What is nearly as large in every frame finds the chunk of an earlier one.
        let room = if bytes.len() as u64 > BELT_CHUNK { bytes.len().next_power_of_two() } else { bytes.len() };
        let Some(room) = wgpu::BufferSize::new(room as u64) else { return };
        let belt = self.belt.get_or_insert_with(|| wgpu::util::StagingBelt::new(device.clone(), BELT_CHUNK));
        self.belt_active = true;
        let slice = belt.allocate(room, wgpu::BufferSize::new(TEXEL_ALIGNMENT).unwrap()).slice(..bytes.len() as u64);
        // (a lost device has no memory to give, and draws nothing either)
        if let Ok(mut range) = slice.get_mapped_range_mut() {
            range.copy_from_slice(bytes);
        }
        encoder.copy_buffer_to_buffer(slice.buffer(), slice.offset(), to, 0, bytes.len() as u64);
    }

    /// Keep a small texture write in order with the buffer writes, as rows padded for a copy, instead of flushing
    /// every earlier command to the queue for it. A game with twenty skinned figures writes forty of them a frame.
    fn push_texture(&mut self, id: u32, region: TextureRegion, src: &[u8], pitch: usize, texel: usize) {
        let row = region.width as usize * texel;
        let padded = row.next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT as usize);
        self.staging.resize(self.staging.len().next_multiple_of(TEXEL_ALIGNMENT as usize), 0);
        let start = self.staging.len();
        for y in 0..region.height as usize {
            self.staging.extend_from_slice(&src[y * pitch..y * pitch + row]);
            self.staging.resize(start + (y + 1) * padded, 0);
        }
        self.ops.push((id, region.pack(), start as u32, (self.staging.len() - start) as u32));
    }

    /// Forget the copied writes. A one-off asset upload (hundreds of MB of geometry in a frame)
    /// doesn't keep its batch's capacity for the rest of the page.
    fn clear(&mut self) {
        self.ops.clear();
        if self.staging.capacity() > 16 << 20 {
            self.staging = Vec::new();
        } else {
            self.staging.clear();
        }
    }

    /// No GPU work can observe the intermediate contents of adjacent queue
    /// writes to the same buffer. Preserve the order at every other boundary.
    fn push(&mut self, id: u32, dst: u64, bytes: &[u8], tuned: bool) {
        let start = self.staging.len();
        let size = bytes.len() as u32;
        debug_assert!(size > 0 && size % 4 == 0);
        if tuned {
            if let Some((_, offset, source, len)) = self.ops.last_mut().filter(|op| op.0 == id) {
                if *offset == dst && *len == size {
                    self.staging[*source as usize..].copy_from_slice(bytes);
                    return;
                }
                if *offset + *len as u64 == dst {
                    if let Some(total) = len.checked_add(size) {
                        *len = total;
                        self.staging.extend_from_slice(bytes);
                        return;
                    }
                }
            }
        }
        self.staging.extend_from_slice(bytes);
        self.ops.push((id, dst, start as u32, size));
    }
}

/// The destination of a small texture write, carried in the 64 bits where a buffer write has its offset. No buffer
/// is 2^63 bytes long.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct TextureRegion {
    pub mip: u32,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// The largest texel, whose multiple a copy's offset must be.
const TEXEL_ALIGNMENT: u64 = 16;

impl TextureRegion {
    /// Above this a write gets a staging buffer of its own from the queue.
    pub const LIMIT: usize = 16 * 1024;
    const FLAG: u64 = 1 << 63;

    fn pack(self) -> u64 {
        Self::FLAG | (self.mip as u64) << 56 | (self.x as u64) << 42 | (self.y as u64) << 28
            | (self.width as u64) << 14 | self.height as u64
    }

    fn unpack(v: u64) -> Option<Self> {
        let part = |shift: u32| (v >> shift) as u32 & 0x3fff;
        (v & Self::FLAG != 0).then(|| Self { mip: (v >> 56) as u32 & 0xf, x: part(42), y: part(28), width: part(14), height: part(0) })
    }
}

/// The belt's chunk size. A batch of the page's writes larger than this gets a staging buffer of its own, dropped once
/// used, so the belt never holds more of those than a few frames of small writes need.
const BELT_CHUNK: u64 = 64 * 1024;

/// CPU time spent in the binding (for measurements; see [`stats`]).
#[derive(Default, Clone, Copy, Debug)]
pub struct Stats {
    pub calls: u64,
    pub finish_ns: u64,
    pub submit_ns: u64,
    pub write_ns: u64,
    pub writes: u64,
    pub write_bytes: u64,
    pub upload_ops: u64,
    pub upload_bytes: u64,
    pub passes: u64,
    pub draws: u64,
    /// See [`cmd::Counts`].
    pub vertices: u64,
    pub indirect: u64,
    pub states: u64,
    pub bundle_draws: u64,
    pub cached_draws: u64,
    pub bundle_builds: u64,
    pub submits: u64,
    /// Pipelines that the page had at once, counted when they are made, and how long commands waited for them.
    pub pipelines: u64,
    pub pipeline_ns: u64,
    /// Asked for ahead of time. No picture waited for them.
    pub async_shaders: u64,
    pub async_shader_ns: u64,
    pub async_pipelines: u64,
    pub async_pipeline_ns: u64,
    /// Replay runs concurrently with the page. Only enqueue and join time
    /// are included in submit_ns, never the worker's CPU time.
    pub async_submits: u64,
    /// Ordered map or work-done requests registered without joining replay.
    pub async_callbacks: u64,
    pub replay_ns: u64,
    pub replay_wait_ns: u64,
    /// Of it: for the last picture to be on its way, which a host counts as waiting for the next one.
    pub present_wait_ns: u64,
    /// Worker staging and physical queue submission are subsets of replay_ns.
    pub replay_stage_ns: u64,
    pub replay_queue_ns: u64,
    #[cfg(feature = "ray-query")]
    pub bridge: Option<BridgeStats>,
    #[cfg(feature = "native-raster")]
    pub raster: raster::Counters,
}

/// Optional CPU counters. Reading a JS typed array and performing the work
/// it describes are distinct. In particular, don't charge command replay,
/// acceleration structure encoding or deferred uploads to JS transfer.
#[cfg(feature = "ray-query")]
#[derive(Default, Clone, Copy, Debug)]
pub struct BridgeStats {
    /// Command buffer streams plus newly recorded render bundle streams.
    pub command_bytes: u64,
    /// Subset of command_bytes. Executing a retained bundle sends only its ID.
    pub bundle_bytes: u64,
    pub bundle_work_ns: u64,
    pub write_capture_ns: u64,
    pub submit_bytes: u64,
    pub submit_read_ns: u64,
    pub submit_work_ns: u64,
    pub ray_bytes: u64,
    pub ray_section_bytes: u64,
    pub ray_batch_bytes: u64,
    pub ray_retained_updates: u64,
    pub ray_read_ns: u64,
    pub ray_work_ns: u64,
    pub ray_staging_ns: u64,
}

/// Start a fresh sample. Taking the stats also disables the extra timers.
#[cfg(feature = "ray-query")]
pub fn begin_bridge_profile() {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        replay::snapshot(&mut st);
        st.stats = Stats { bridge: Some(BridgeStats::default()), ..Stats::default() };
    });
}

#[derive(Default)]
pub(crate) struct State {
    pub tuned: bool,
    /// The host asked for the replay worker on this page, see [`set_threaded`].
    pub threaded: bool,
    pub anisotropy_cap: u16,
    pub command_words: Vec<u32>,
    pub slab: Slab,
    // A wgpu encoder cannot leave its creating thread. Only finished bundles
    // are mirrored into the replay worker.
    bundle_encoders: std::collections::HashMap<u32, wgpu::RenderBundleEncoder<'static>>,
    replay: replay::Dispatcher,
    /// canvas contexts by id (index 0 unused)
    pub canvases: Vec<Option<Canvas>>,
    pub window_canvas: u32,
    pub writes: Writes,
    pub history: uploads::History,
    /// wgpu stages Queue writes until the next submit, including writeTexture.
    pub pending_uploads: bool,
    pub stats: Stats,
    pub pipeline_cache: Option<wgpu::PipelineCache>,
    pub compiler: Option<pipelines::Compiler>,
    pub timer: Option<timing::Timer>,
    pub view_scope: Option<timing::ViewScope>,
    /// See [`timing::frame`].
    pub frame_timer: Option<Box<timing::Timer>>,
    pub frame_token: i64,
    pub frame_away: bool,
    pub frame_dead: bool,
    /// Compatibility for unscoped callers. Hybrid scenes own their own transform histories.
    pub world: world::RetainedWorld,
    /// the encoder a submit replays into (writes queued before it, then its command buffers)
    pub frame: Option<wgpu::CommandEncoder>,
    /// command buffers finished since the last flush, each replayed into its own encoder (an
    /// invalid one fails alone, as in WebGPU), submitted together at the flush
    pub finished: Vec<wgpu::CommandBuffer>,
}

impl State {
    pub(crate) fn compiler(&mut self, g: &Gpu) -> &pipelines::Compiler {
        self.compiler.get_or_insert_with(|| pipelines::Compiler::new(g.device.clone()))
    }

    /// See [`pipelines::Compiler::settle`].
    pub(crate) fn settle_pipelines(&mut self) {
        if let Some(compiler) = &self.compiler {
            compiler.settle(&mut self.stats, false);
        }
    }
}

/// Host-side window state (survives page navigations).
pub(crate) struct Window {
    pub target: Option<Target>,
    lazy: Option<LazyWindow>,
    pub drew: bool,
    pub blitter: Option<Blitter>,
}

// `ManuallyDrop`: wgpu-core touches its own thread-locals when objects drop, which fails inside
// thread-local destructors at process exit. Pages drop their objects on reset; at exit the OS
// reclaims the rest.
thread_local! {
    pub(crate) static STATE: ManuallyDrop<RefCell<State>> = ManuallyDrop::new(RefCell::default());
    pub(crate) static WINDOW: ManuallyDrop<RefCell<Window>> = const { ManuallyDrop::new(RefCell::new(Window { target: None, lazy: None, drew: false, blitter: None })) };
}

static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

pub(crate) fn token() -> f64 {
    NEXT_TOKEN.fetch_add(1, Ordering::Relaxed) as f64
}

fn reset_page(reuse_upload_pool: bool) {
    completions::reset();
    // The world's buffer handle belongs to this page's slab. Drop both together:
    // raster::release would try to borrow STATE again during teardown.
    let mut old = STATE.with(|s| s.take());
    drop(std::mem::take(&mut old.replay));
    if reuse_upload_pool {
        old.writes.ops.clear();
        old.writes.staging.clear();
        old.writes.finish_belt();
        if let Some(belt) = old.writes.belt.as_mut() {
            belt.recall();
        }
        STATE.with(|s| s.borrow_mut().writes = old.writes);
    } else {
        WINDOW.with(|w| w.borrow_mut().blitter = None);
    }
}

fn reset() {
    // An Android Activity owns its HandlerThread. It can shut down immediately
    // after reset, so never leave a CPU allocation, mapped staging buffer or
    // device-specific blitter behind in its ManuallyDrop thread-locals.
    reset_page(!cfg!(target_os = "android") && !gpu::is_lost());
    gpu::reset_errors();
    if let Some(g) = gpu::get().filter(|_| !gpu::is_lost()) {
        g.save_pipeline_cache();
        let _ = g.device.poll(wgpu::PollType::Poll);
    }
}

/// Each validated buffer write fits in a device buffer by itself, as does each small texture
/// write. Their concatenation may not. Keep writes in order, with their original copy alignment.
/// Only the operation descriptors are rebased. The payload stays in the caller's allocation.
fn split_writes(bytes: &[u8], mut ops: &[WriteOp], limit: u64, mut encode: impl FnMut(&[u8], &[WriteOp])) {
    let mut part = Vec::new();
    while let Some(&(_, _, first, _)) = ops.first() {
        // Ops append their bytes in order. Keep up to 15 bytes of padding so that a later
        // texture copy still starts at a multiple of its texel size after rebasing.
        let aligned = first - first % TEXEL_ALIGNMENT as u32;
        let n = ops.partition_point(|&(_, _, src, len)| u64::from(src - aligned) + u64::from(len) <= limit);
        // A buffer write can use the entire limit. In that case it travels alone at offset zero.
        let base = if n == 0 { first } else { aligned };
        let (batch, rest) = ops.split_at(n.max(1));
        let (_, _, last, len) = batch[batch.len() - 1];
        part.clear();
        part.extend(batch.iter().map(|&(id, dst, src, size)| (id, dst, src - base, size)));
        encode(&bytes[base as usize..last as usize + len as usize], &part);
        ops = rest;
    }
}

/// Encode explicit `(staging, ops)` writes into `enc` as copies from mapped staging memory
/// without clearing the caller's slices.
pub(crate) fn encode_writes_slice(
    slab: &Slab,
    writes: &mut Writes,
    stats: &mut Stats,
    device: &wgpu::Device,
    enc: &mut wgpu::CommandEncoder,
    staging_bytes: &[u8],
    ops: &[WriteOp],
) {
    if ops.is_empty() {
        return;
    }
    let t0 = std::time::Instant::now();
    let need = staging_bytes.len() as u64; // a multiple of 4, as every write's size and offset
    // Animated geometry can exceed one 64 KiB chunk. Reuse medium-sized
    // allocations too, while keeping one-off asset uploads out of the pool.
    let staging_limit = 4 * BELT_CHUNK;
    if need > staging_limit && ops.len() > 1 {
        let limit = device.limits().max_buffer_size;
        if need > limit {
            split_writes(staging_bytes, ops, limit, |bytes, batch| {
                encode_writes_slice(slab, writes, stats, device, enc, bytes, batch);
            });
            return;
        }
    }
    let mapped = if need <= staging_limit {
        let belt = writes.belt.get_or_insert_with(|| wgpu::util::StagingBelt::new(device.clone(), BELT_CHUNK));
        let size = wgpu::BufferSize::new(need).expect("writes are not empty");
        writes.belt_active = true;
        let slice = belt.allocate(size, wgpu::BufferSize::new(TEXEL_ALIGNMENT).unwrap());
        let ok = slice.get_mapped_range_mut().map(|mut range| range.copy_from_slice(staging_bytes)).is_ok();
        ok.then(|| (slice.buffer().clone(), slice.offset()))
    } else {
        let buf = device.create_buffer(&wgpu::BufferDescriptor { label: Some("writeBuffer staging"), size: need, usage: wgpu::BufferUsages::MAP_WRITE | wgpu::BufferUsages::COPY_SRC, mapped_at_creation: true });
        let ok = buf.slice(..).get_mapped_range_mut().map(|mut range| range.copy_from_slice(staging_bytes)).is_ok();
        if ok {
            buf.unmap();
        }
        ok.then_some((buf, 0))
    };
    // A lost device hands out invalid staging buffers (the Adreno 740 loses it when a pipeline fails to
    // build). The writes go nowhere; the page learns of the loss from the device.
    let Some((staging, base)) = mapped else {
        return;
    };
    for &(id, dst, src, size) in ops {
        if let Some(to) = TextureRegion::unpack(dst) {
            if let Ok(t) = slab.texture(id) {
                enc.copy_buffer_to_texture(
                    wgpu::TexelCopyBufferInfo {
                        buffer: &staging,
                        layout: wgpu::TexelCopyBufferLayout { offset: base + src as u64, bytes_per_row: Some(size / to.height), rows_per_image: None },
                    },
                    wgpu::TexelCopyTextureInfo {
                        texture: &t.tex, mip_level: to.mip, origin: wgpu::Origin3d { x: to.x, y: to.y, z: 0 }, aspect: wgpu::TextureAspect::All,
                    },
                    wgpu::Extent3d { width: to.width, height: to.height, depth_or_array_layers: 1 },
                );
                stats.upload_ops += 1;
                stats.upload_bytes += size as u64;
            }
        } else if let Ok(b) = slab.buffer(id) {
            enc.copy_buffer_to_buffer(&staging, base + src as u64, &b.buf, dst, size as u64);
            if let Some(known) = &b.arguments {
                known.write(dst, &staging_bytes[src as usize..(src + size) as usize]);
            }
            stats.upload_ops += 1;
            stats.upload_bytes += size as u64;
        }
    }
    stats.write_ns += t0.elapsed().as_nanos() as u64;
}

/// Encode the queued `writeBuffer`s into `enc` as copies from mapped staging memory, so they
/// land between the commands submitted before and after them. The staging memory is reused (no
/// buffer is created per frame, and no extra command buffer as `queue.write_buffer` would add).
pub(crate) fn encode_writes_device(st: &mut State, device: &wgpu::Device, enc: &mut wgpu::CommandEncoder) {
    if st.writes.ops.is_empty() {
        return;
    }
    let staging = std::mem::take(&mut st.writes.staging);
    let ops = std::mem::take(&mut st.writes.ops);
    encode_writes_slice(&st.slab, &mut st.writes, &mut st.stats, device, enc, &staging, &ops);
    st.writes.staging = staging;
    st.writes.ops = ops;
    st.writes.clear();
}

pub(crate) fn encode_writes(st: &mut State, g: &Gpu, enc: &mut wgpu::CommandEncoder) {
    encode_writes_device(st, &g.device, enc);
}

/// The frame's encoder, created on first use.
pub(crate) fn frame_encoder<'a>(frame: &'a mut Option<wgpu::CommandEncoder>, g: &Gpu) -> &'a mut wgpu::CommandEncoder {
    frame.get_or_insert_with(|| g.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("frame") }))
}

/// Put everything the page submitted and wrote so far on the queue with one `submit`. Called at
/// the end of a frame and before anything that must observe or follow that work in queue order
/// (destroy, readback, `writeTexture`, image uploads).
pub(crate) fn flush_writes_now(st: &mut State, g: &Gpu) {
    flush(st, g, false);
}

/// Queue texture uploads already preserve their mutual order. Only earlier
/// submitted command streams need to run first. This keeps a burst of mip
/// uploads, plus independent buffer writes, in one GPU submission.
pub(crate) fn before_texture_upload(st: &mut State, g: &Gpu) {
    if st.replay.pending() || st.frame.is_some() || !st.finished.is_empty()
        || st.writes.ops.iter().any(|op| TextureRegion::unpack(op.1).is_some())
    {
        flush_writes_now(st, g);
    }
}

fn flush(st: &mut State, g: &Gpu, end_frame: bool) {
    replay::poll_present(st);
    if st.replay.pending() {
        replay::flush(st);
    } else {
        flush_inline(st, g, end_frame);
    }
}

fn flush_inline(st: &mut State, g: &Gpu, end_frame: bool) -> Option<wgpu::SubmissionIndex> {
    if gpu::is_lost() { return None; }
    if st.frame.is_none() && st.finished.is_empty() && st.writes.ops.len() <= 2
        && st.writes.ops.iter().all(|op| TextureRegion::unpack(op.1).is_none())
    {
        // nothing deferred: a couple of writes go straight to the queue
        for &(id, dst, src, size) in &st.writes.ops {
            if let Ok(b) = st.slab.buffer(id) {
                let bytes = &st.writes.staging[src as usize..(src + size) as usize];
                g.queue.write_buffer(&b.buf, dst, bytes);
                if let Some(known) = &b.arguments {
                    known.write(dst, bytes);
                }
                st.pending_uploads = true;
                st.stats.upload_ops += 1;
                st.stats.upload_bytes += size as u64;
            }
        }
        st.writes.clear();
        if !st.pending_uploads && !(end_frame && st.timer.is_some())
            && !st.view_scope.as_ref().is_some_and(|v| v.ending)
        {
            return None;
        }
    }
    // A frame-end stall can originate in the staging belt, the actual queue
    // submission or the asynchronous readback. Keep the JS binding name
    // intact for non-frame flushes triggered during a guest API call.
    let trace = if end_frame { rt::call_trace() } else { None };
    if let Some(f) = trace { f("finish"); }
    gpu::before_commands();
    if !st.writes.ops.is_empty() {
        let mut enc = st.frame.take().unwrap_or_else(|| g.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("frame") }));
        encode_writes(st, g, &mut enc);
        st.frame = Some(enc);
    }
    if let Some(enc) = st.frame.take() {
        st.finished.push(enc.finish());
    }
    let has_commands = st.pending_uploads || !st.finished.is_empty();
    let read_view = st.view_scope.as_mut().is_some_and(|v| v.timer.mark(g, &mut st.finished, v.ending, &st.stats));
    let read_timer = st.timer.as_mut().is_some_and(|timer| timer.mark(g, &mut st.finished, end_frame, &st.stats));
    let mut submission = None;
    if st.pending_uploads || !st.finished.is_empty() {
        let t0 = std::time::Instant::now();
        // the belt's chunks are unmapped for the GPU, and mapped again once it is done with them
        st.writes.finish_belt();
        if let Some(f) = trace { f("wgpu.submit"); }
        submission = g.queue.submit(st.finished.drain(..));
        st.pending_uploads = false;
        if gpu::is_lost() {
            if let Some(f) = trace { f(""); }
            return None;
        }
        if let Some(b) = st.writes.belt.as_mut() {
            if let Some(f) = trace { f("belt.recall"); }
            b.recall();
        }
        st.stats.submits += has_commands as u64;
        st.stats.submit_ns += t0.elapsed().as_nanos() as u64;
    }
    if read_view {
        st.view_scope.as_mut().unwrap().timer.read_async(g);
    }
    if read_timer {
        if let Some(f) = trace { f("timer.read"); }
        st.timer.as_mut().unwrap().read_async(g);
    }
    if let Some(f) = trace { f(""); }
    submission
}

/// Batched modes preserve queue order and isolate invalid submissions.
/// Threaded overlaps encoding with the page, Each flushes every submit.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SubmitMode {
    Threaded,
    Batch,
    Each,
}

pub(crate) fn submit_mode() -> SubmitMode {
    static MODE: std::sync::OnceLock<SubmitMode> = std::sync::OnceLock::new();
    *MODE.get_or_init(|| {
        match std::env::var("THREERT_WEBGPU_SUBMIT").or_else(|_| std::env::var("POCKET_WEBGPU_SUBMIT")).as_deref() {
            Ok("each") => SubmitMode::Each,
            Ok("threaded") => SubmitMode::Threaded,
            Ok("batch") => SubmitMode::Batch,
            // Keep unmeasured backends opt-in. Tuned and timestamped pages
            // retain their inline paths regardless of the default.
            // On an iPhone 17 Pro it takes a sixth of a page's instructions off its thread.
            // On an M6 a page with 4500 draws gets a sixth more frames from it, and one that waits for the GPU as many as before.
            Err(_) if cfg!(any(target_os = "windows", target_os = "ios", target_os = "macos")) => SubmitMode::Threaded,
            _ => SubmitMode::Batch,
        }
    })
}

// ------------------------------------------------------------------------------------- host API

/// Optional driver cache for page pipelines. Only the host supplies a cache created
/// on the shared device. It is removed automatically on page reset.
pub fn set_pipeline_cache(cache: Option<wgpu::PipelineCache>) {
    STATE.with(|s| s.borrow_mut().pipeline_cache = cache);
}

/// A surface-backed host can defer acquiring the swapchain image until the page actually
/// asks for getCurrentTexture(). WebGPU still exposes the right format and dimensions while
/// scripts are loading and between frames. An idle frame then retains no swapchain image.
struct LazyWindow {
    physical: (u32, u32),
    logical: (f64, f64),
    format: wgpu::TextureFormat,
    attempted: bool,
    acquire: Box<dyn Fn() -> Result<Option<wgpu::Texture>, String>>,
}

impl Window {
    fn dimensions(&self) -> Option<(u32, u32, f64, f64)> {
        self.target.as_ref().map(|t| (t.texture.width(), t.texture.height(), t.logical.0, t.logical.1))
            .or_else(|| self.lazy.as_ref().map(|l| (l.physical.0, l.physical.1, l.logical.0, l.logical.1)))
    }

    fn format(&self) -> Option<wgpu::TextureFormat> {
        self.target.as_ref().map(|t| t.texture.format()).or_else(|| self.lazy.as_ref().map(|l| l.format))
    }

    fn acquire(&mut self) -> Result<(), String> {
        if self.target.is_none() && let Some(l) = &mut self.lazy && !l.attempted {
            let next = (l.acquire)()?;
            l.attempted = true;
            self.target = next.map(|texture| Target { texture, logical: l.logical });
        }
        Ok(())
    }
}

/// Install a surface for many frames. `acquire` runs on the JS thread at most once between
/// `end_window_frame` calls. The host owns presentation. Clear before tearing down the surface.
pub fn set_window_surface(
    physical: (u32, u32),
    logical: (f64, f64),
    format: wgpu::TextureFormat,
    acquire: impl Fn() -> Result<wgpu::Texture, String> + 'static,
) {
    set_optional_window_surface(physical, logical, format, move || acquire().map(Some));
}

/// Defer acquisition until the first real canvas draw. A transiently
/// unavailable surface can return Ok(None) to keep the draw in the owned
/// canvas. Bind the replacement image before ending that window frame.
pub fn set_optional_window_surface(
    physical: (u32, u32),
    logical: (f64, f64),
    format: wgpu::TextureFormat,
    acquire: impl Fn() -> Result<Option<wgpu::Texture>, String> + 'static,
) {
    WINDOW.with(|w| {
        let mut w = w.borrow_mut();
        w.target = None;
        w.lazy = Some(LazyWindow { physical, logical, format, attempted: false, acquire: Box::new(acquire) });
        w.drew = false;
    });
}

/// The texture the window canvas renders into this frame (call before running the page's frame).
/// `logical_*` is the canvas's CSS size (`clientWidth/Height`, `getBoundingClientRect()`).
pub fn set_window_target(texture: &wgpu::Texture, logical_width: f64, logical_height: f64) {
    WINDOW.with(|w| {
        let mut w = w.borrow_mut();
        w.lazy = None;
        w.target = Some(Target { texture: texture.clone(), logical: (logical_width, logical_height) });
        w.drew = false;
    });
}

/// Forget the window target (e.g. the window closed); the window canvas keeps rendering
/// into its own texture.
pub fn clear_window_target() {
    WINDOW.with(|w| {
        let mut w = w.borrow_mut();
        w.target = None;
        w.lazy = None;
    });
}

/// The result of a window frame.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct WindowFrame {
    /// the page acquired the window canvas's texture this frame (`getCurrentTexture()`): the
    /// target holds a new frame; otherwise its contents are whatever the host left there
    pub drew: bool,
    /// the page configured `alphaMode: "opaque"`: composite the target ignoring its alpha
    pub opaque: bool,
    /// the frame went through the intermediate texture (format/size mismatch)
    pub blitted: bool,
}

/// End of the page's frame: flush pending writes, copy the window canvas into the target if it
/// rendered into an intermediate, and release this frame's textures. Then composite and present.
pub fn end_window_frame() -> WindowFrame {
    if let Err(e) = materialize_window_canvas() {
        gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
    }
    let Some(g) = gpu::get() else { return WindowFrame::default() };
    let mut out = WindowFrame::default();
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if replay::frame_submitted(&st) {
            replay::idle(&mut st);
            return;
        }
        let replayed = st.replay.pending();
        flush(&mut st, g.as_ref(), true);
        let wid = st.window_canvas;
        let State { canvases, slab, .. } = &mut *st;
        for (i, c) in canvases.iter_mut().enumerate() {
            let Some(c) = c else { continue };
            if i as u32 == wid {
                out.drew = c.current != 0;
                out.opaque = c.config.as_ref().is_some_and(|c| !c.premultiplied);
                if out.drew && !gpu::is_lost() && c.owned.as_ref().is_some_and(|o| o.0 == c.current) {
                    WINDOW.with(|w| {
                        let mut w = w.borrow_mut();
                        let Window { target, blitter, .. } = &mut *w;
                        if let (Some(t), Some((_, src))) = (target.as_ref(), c.owned.as_ref()) {
                            blitter.get_or_insert_with(|| Blitter::new(&g.device)).blit(&g.device, &g.queue, src, &t.texture, out.opaque);
                            out.blitted = true;
                        }
                    });
                }
            }
            c.release_current(slab);
        }
        if !replayed { replay::idle(&mut st); }
    });
    WINDOW.with(|w| {
        let mut w = w.borrow_mut();
        w.drew = out.drew;
        w.target = None;
        if let Some(l) = &mut w.lazy { l.attempted = false; }
    });
    out
}

/// End of the page's frame with asynchronous presentation on the replay worker,
/// which also copies a canvas of another size into the host surface texture.
/// Falls back to synchronous [`end_window_frame`] + `queue.present` when replay
/// is inactive or the device is lost.
pub fn end_window_frame_present(frame: wgpu::SurfaceTexture) -> WindowFrame {
    let mut frame = Some(frame);
    if let Some(out) = present_from_worker(&mut frame, || {}) {
        return out;
    }
    let out = end_window_frame();
    if let (Some(frame), Some(g)) = (frame, gpu::get()) {
        if out.drew && !gpu::is_lost() {
            g.queue.present(frame);
        }
    }
    out
}

/// Let the replay worker finish and present the frame while the page goes on with the next one. `before` runs once
/// the previous image is on its way to the screen. None leaves the frame and the page's work with the caller.
pub fn present_from_worker(frame: &mut Option<wgpu::SurfaceTexture>, before: impl FnOnce()) -> Option<WindowFrame> {
    if let Err(e) = materialize_window_canvas() {
        gpu::report(gpu::ErrKind::Internal, format!("window surface acquire: {e}"));
    }
    let g = gpu::get()?;
    let out = STATE.with(|s| {
        let mut st = s.borrow_mut();
        replay::poll_present(&mut st);
        let canvas = st.canvases.get(st.window_canvas as usize).and_then(Option::as_ref)?;
        let drew = canvas.current != 0;
        let opaque = canvas.config.as_ref().is_some_and(|cfg| !cfg.premultiplied);
        // A canvas of another size than the window, for one that draws fewer pixels: the worker copies it.
        let scaled = canvas.owned.as_ref().filter(|o| o.0 == canvas.current).map(|o| (o.1.clone(), opaque));
        if !drew || gpu::is_lost() || !st.replay.pending() {
            return None;
        }
        let blitted = scaled.is_some();
        let picture = replay::Picture { frame: frame.take()?, canvas: scaled };
        let mut release = Vec::new();
        for c in st.canvases.iter().flatten() {
            if c.current != 0 && c.owned.as_ref().map(|o| o.0) != Some(c.current) {
                release.push(c.current);
                release.extend_from_slice(&c.direct_views);
            }
        }
        WINDOW.with(|w| replay::present(&mut st, g.as_ref(), release, picture, &mut w.borrow_mut().blitter, before));
        let State { canvases, slab, .. } = &mut *st;
        for c in canvases.iter_mut().flatten() {
            c.release_current(slab);
        }
        Some(WindowFrame { drew: true, opaque, blitted })
    })?;
    WINDOW.with(|w| {
        let mut w = w.borrow_mut();
        w.drew = out.drew;
        w.target = None;
        if let Some(l) = &mut w.lazy {
            l.attempted = false;
        }
    });
    Some(out)
}

/// Wait for any in-flight asynchronous frame presentation on the replay worker.
pub fn wait_present() {
    STATE.with(|s| replay::wait_present(&mut s.borrow_mut()));
}

/// Wait up to the given duration for the last asynchronous present.
/// On timeout, keep the current draw pending and retry before acquiring an image.
pub fn wait_present_for(budget: std::time::Duration) -> bool {
    STATE.with(|s| replay::wait_present_for(&mut s.borrow_mut(), Some(budget)))
}

/// Waiting for a surface image can take most of a frame. The GPU gets what the page has submitted so far first, and
/// works on it meanwhile. Otherwise it idles in every frame that is late, looks less busy than it is, and a phone takes
/// that for a reason to keep its clock low.
pub(crate) fn submit_before_acquire(g: &Gpu) {
    let waits = WINDOW.with(|w| {
        let w = w.borrow();
        w.target.is_none() && w.lazy.as_ref().is_some_and(|l| !l.attempted)
    });
    if !waits {
        return;
    }
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if st.replay.pending() {
            replay::push(&mut st);
        } else if submit_mode() != SubmitMode::Each && !st.finished.is_empty() {
            flush_inline(&mut st, g, false);
        }
    });
}

/// If the window canvas handed out a deferred texture id this frame, acquire the
/// host surface image now (outside any `STATE` borrow) and replace the deferred
/// slab slots in-place with real `wgpu::Texture` and `wgpu::TextureView` handles.
///
/// On acquire failure, the unmaterialized placeholder is released without
/// installing an owned fallback, leaving `LazyWindow::attempted = false` so a
/// subsequent `getCurrentTexture()` call can retry, and the error is returned.
pub fn materialize_window_canvas() -> Result<(), String> {
    let is_deferred = STATE.with(|s| {
        let st = s.borrow();
        st.canvases
            .get(st.window_canvas as usize)
            .and_then(Option::as_ref)
            .is_some_and(|cv| cv.deferred)
    });
    if !is_deferred {
        return Ok(());
    }
    let Some(g) = gpu::get() else { return Ok(()) };
    submit_before_acquire(g.as_ref());
    let reused = WINDOW.with(|w| {
        let mut w = w.borrow_mut();
        if let Err(e) = w.acquire() {
            STATE.with(|s| {
                let mut st = s.borrow_mut();
                let wid = st.window_canvas as usize;
                let State { canvases, slab, .. } = &mut *st;
                if let Some(Some(cv)) = canvases.get_mut(wid) {
                    cv.release_current(slab);
                }
            });
            return Err(e);
        }
        let reused = STATE.with(|s| {
            let mut st = s.borrow_mut();
            let wid = st.window_canvas as usize;
            let State { canvases, slab, .. } = &mut *st;
            canvases
                .get_mut(wid)
                .and_then(Option::as_mut)
                .and_then(|cv| cv.materialize(&g.device, slab, w.target.as_ref()))
        });
        Ok(reused)
    })?;
    // A reused owned fallback retains the previous frame's texels. Flush any earlier batched
    // or replay-queued work first (so prior readers of the owned texture see the previous frame),
    // then submit the transparent clear immediately on the queue before any subsequent render,
    // copy, writeTexture, read_rgba, or end-of-frame blit.
    if let Some(tex) = reused {
        STATE.with(|s| {
            let mut st = s.borrow_mut();
            flush(&mut st, g.as_ref(), false);
            if !gpu::is_lost() {
                let view = tex.create_view(&wgpu::TextureViewDescriptor::default());
                let mut enc = g.device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("canvas clear"),
                });
                {
                    let _ = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                        label: Some("canvas clear"),
                        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                            view: &view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                                store: wgpu::StoreOp::Store,
                            },
                        })],
                        depth_stencil_attachment: None,
                        timestamp_writes: None,
                        occlusion_query_set: None,
                        multiview_mask: None,
                    });
                }
                g.queue.submit(std::iter::once(enc.finish()));
                let wid = st.window_canvas as usize;
                if let Some(Some(cv)) = st.canvases.get_mut(wid) {
                    cv.pending_clear = false;
                }
            }
        });
    }
    Ok(())
}

/// A page can draw once at startup, from an input event, or after a loader
/// completes without scheduling another animation frame. Such draws use an
/// owned canvas until the host binds the next target and ends the frame.
pub fn pending_window_frame() -> bool {
    STATE.with(|s| {
        let st = s.borrow();
        st.canvases.get(st.window_canvas as usize)
            .and_then(Option::as_ref)
            .is_some_and(|canvas| canvas.current != 0)
    })
}

/// The page waits for the GPU (`mapAsync`, `onSubmittedWorkDone`), which only `poll` delivers.
pub fn waiting() -> bool {
    completions::waiting() || STATE.with(|s| s.borrow().replay.unfinished())
}

/// Physical size the page set on the window canvas (`canvas.width/height`), if it has one.
pub fn window_canvas_size() -> Option<(u32, u32)> {
    STATE.with(|s| {
        let st = s.borrow();
        st.canvases.get(st.window_canvas as usize)?.as_ref().map(|c| (c.width, c.height))
    })
}

/// Process completed GPU work (map callbacks, work-done); pages also poll on their own while
/// they wait for something.
pub fn poll() {
    // Every submission polls the device as well. The replay worker's next one is near, and holds the locks meanwhile.
    let busy = STATE.with(|s| {
        let mut st = s.borrow_mut();
        replay::poll_present(&mut st);
        st.replay.pending()
    });
    if let Some(g) = gpu::get().filter(|_| !busy) {
        let _ = g.device.poll(wgpu::PollType::Poll);
    }
    reclaim::poll();
}

/// Register a GPU completion after earlier page submissions, including work
/// still queued for replay. The callback may run on a worker or polling thread.
pub fn on_submitted_work_done(done: impl FnOnce() + Send + 'static) {
    let gpu = g();
    STATE.with(|s| {
        replay::after_submit(&mut s.borrow_mut(), gpu.as_ref(), move |queue, _| {
            queue.on_submitted_work_done(done);
        });
    });
}

/// Block until the GPU finished all submitted work (headless pacing, measurements).
pub fn wait_idle() {
    if let Some(g) = gpu::get() {
        // Register previously queued callbacks before waiting for the GPU.
        // A snapshot preserves batching and first-use clears.
        STATE.with(|s| replay::snapshot(&mut s.borrow_mut()));
        let _ = g.device.poll(wgpu::PollType::wait_indefinitely());
    }
    reclaim::poll();
}

/// Counters since the page started (or since the last [`take_stats`]).
pub fn stats() -> Stats {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        replay::snapshot(&mut st);
        st.settle_pipelines();
        st.stats
    })
}
/// How long the page has waited for the replay worker's commands since the counters were last taken, in nanoseconds.
pub fn waited() -> u64 {
    STATE.with(|s| {
        let stats = &s.borrow().stats;
        stats.replay_wait_ns.saturating_sub(stats.present_wait_ns)
    })
}
pub fn take_stats() -> Stats {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        replay::snapshot(&mut st);
        st.settle_pipelines();
        std::mem::take(&mut st.stats)
    })
}

/// The counters as far as they are known, without waiting: what the replay worker has still to do counts in a later frame.
pub fn known_stats() -> Stats {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        replay::poll_present(&mut st);
        st.settle_pipelines();
        st.stats
    })
}
/// [`known_stats`] since the last time they were taken.
pub fn take_known_stats() -> Stats {
    let stats = known_stats();
    STATE.with(|s| s.borrow_mut().stats = Stats::default());
    stats
}

/// An owned render target for headless runs: pass `texture()` to [`set_window_target`] each
/// frame and read the result back with [`Offscreen::read_rgba`].
pub struct Offscreen {
    texture: wgpu::Texture,
}

impl Offscreen {
    /// `format`: normally `Bgra8Unorm` (what a Metal surface uses).
    pub fn new(width: u32, height: u32, format: wgpu::TextureFormat) -> Self {
        let texture = device().create_texture(&wgpu::TextureDescriptor {
            texture_binding_view_dimension: None,
            label: Some("offscreen window"),
            size: wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC | wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        Offscreen { texture }
    }
    pub fn texture(&self) -> &wgpu::Texture {
        &self.texture
    }
    /// RGBA8, rows top-down; alpha forced to 255 when `opaque`.
    pub fn read_rgba(&self, opaque: bool) -> Result<Vec<u8>, String> {
        let gpu = g();
        STATE.with(|s| flush_writes_now(&mut s.borrow_mut(), gpu.as_ref()));
        image::read_rgba(&gpu.device, &gpu.queue, &self.texture, opaque, !opaque).map(|(_, _, px)| px)
    }
}

/// Sleep-free wait for pending callbacks (tests).
pub fn poll_for(d: Duration) {
    let t0 = std::time::Instant::now();
    while t0.elapsed() < d {
        poll();
        if completions::ready() {
            return;
        }
        std::thread::yield_now();
    }
}

#[cfg(test)]
mod write_tests {
    use super::*;

    #[test]
    fn oversized_staging_preserves_writes_and_texture_alignment() {
        let mut writes = Writes::default();
        let region = TextureRegion { mip: 0, x: 1, y: 0, width: 1, height: 1 };
        writes.push(1, 0, &[1; 4], false);
        writes.push(2, 0, &[2; 512], false); // full buffer, original source offset 4
        writes.push(1, 0, &[3; 4], false);   // later overwrite at the same destination
        writes.push_texture(3, region, &[4; 16], 16, 16);
        writes.push(1, 8, &[5; 252], false);
        let mut original = writes.ops.iter();
        let mut counts = Vec::new();
        split_writes(&writes.staging, &writes.ops, 512, |bytes, ops| {
            assert!(bytes.len() <= 512);
            counts.push(ops.len());
            for &(id, dst, src, size) in ops {
                let &(resource, offset, at, length) = original.next().unwrap();
                assert_eq!((id, dst, size), (resource, offset, length));
                let alignment = if TextureRegion::unpack(dst).is_some() { TEXEL_ALIGNMENT } else { wgpu::COPY_BUFFER_ALIGNMENT };
                assert_eq!(src as u64 % alignment, 0);
                assert_eq!(&bytes[src as usize..(src + size) as usize], &writes.staging[at as usize..(at + size) as usize]);
            }
        });
        assert!(original.next().is_none());
        assert_eq!(counts, [1, 1, 2, 1]);
    }

    #[test]
    fn lazy_surface_defers_empty_frames_and_retries_transient_misses() {
        use std::{cell::Cell, rc::Rc};
        let count = Rc::new(Cell::new(0));
        let calls = count.clone();
        let format = wgpu::TextureFormat::Bgra8Unorm;
        set_optional_window_surface((8, 4), (4., 2.), format, move || {
            calls.set(calls.get() + 1);
            Ok(None)
        });
        WINDOW.with(|window| {
            let mut w = window.borrow_mut();
            assert_eq!(w.dimensions(), Some((8, 4, 4., 2.)));
            assert_eq!(w.format(), Some(format));
            assert_eq!(count.get(), 0);
            w.acquire().unwrap();
            w.acquire().unwrap();
            assert_eq!(count.get(), 1);
            assert!(w.target.is_none());
        });
        clear_window_target();
        let (device, _) = wgpu::Device::noop(&Default::default());
        let image = device.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size: wgpu::Extent3d { width: 8, height: 4, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        set_window_target(&image, 4., 2.);
        WINDOW.with(|window| assert!(window.borrow().target.is_some()));
        clear_window_target();
    }

    #[test]
    fn reload_releases_android_allocations_and_isolates_pending_maps() {
        let (dev, _) = wgpu::Device::noop(&Default::default());
        let stale = completions::completion(11., 1);
        completions::completion(12., 0).finish(0);
        for _ in 0..8 {
            STATE.with(|s| {
                let mut st = s.borrow_mut();
                st.writes.push(1, 0, &[0; 8192], true);
                st.writes.belt = Some(wgpu::util::StagingBelt::new(dev.clone(), BELT_CHUNK));
                st.stats.writes = 1;
                st.canvases.push(None);
                st.command_words.resize(2048, 0);
                st.pending_uploads = true;
                assert_eq!(st.slab.insert(res::Res::CommandBuffer(None)), 1);
            });
            reset_page(false);
            STATE.with(|s| {
                let st = s.borrow();
                assert_eq!(st.writes.staging.capacity(), 0);
                assert_eq!(st.writes.ops.capacity(), 0);
                assert!(st.writes.belt.is_none());
                assert_eq!(st.stats.writes, 0);
                assert_eq!(st.canvases.capacity(), 0);
                assert_eq!(st.command_words.capacity(), 0);
                assert!(!st.pending_uploads);
                assert_eq!(st.slab.live, 0);
            });
        }
        let current = completions::completion(13., 1);
        std::thread::spawn(move || {
            stale.finish(1);
            current.finish(0);
            assert!(completions::take().is_empty());
        }).join().unwrap();
        assert_eq!(completions::take(), [(13., 0, 1)]);
    }

    #[test]
    fn coalesced_writes_preserve_order_and_contents() {
        // Same page inputs applied via each path must produce identical bytes,
        // including partial overlaps, destination gaps and switching buffers.
        let input = [
            (0, 0, 12, 1), (0, 12, 8, 2), (0, 0, 20, 3), (0, 12, 4, 4),
            (0, 16, 4, 5), (1, 0, 4, 6), (1, 8, 4, 7), (1, 8, 4, 8),
            (0, 8, 4, 9), (0, 12, 4, 10),
        ];
        let apply = |tuned| {
            let mut writes = Writes::default();
            let mut out = [[0u8; 32]; 2];
            for &(id, dst, size, byte) in &input {
                writes.push(id, dst, &vec![byte; size], tuned);
            }
            for &(id, dst, src, len) in &writes.ops {
                out[id as usize][dst as usize..dst as usize + len as usize]
                    .copy_from_slice(&writes.staging[src as usize..(src + len) as usize]);
            }
            (out, writes.ops.len(), writes.staging.len())
        };
        let stock = apply(false);
        let tuned = apply(true);
        assert_eq!(stock.0, tuned.0);
        assert_eq!(tuned.1, 5);
        assert!(tuned.2 < stock.2);
    }

    #[test]
    fn deferred_canvas_reuses_owned_fallback_and_cleans_up_views() {
        let (dev, _) = wgpu::Device::noop(&Default::default());
        let format = wgpu::TextureFormat::Bgra8Unorm;
        let mut slab = res::Slab::default();
        let mut cv = canvas::Canvas::new(true, 16, 16);
        cv.config = Some(canvas::Config {
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            premultiplied: true,
            view_formats: Vec::new(),
        });

        // Frame 1: deferred -> non-direct fallback allocates one owned texture + materializes view.
        let t1 = cv.defer_texture(&mut slab);
        let v1 = slab.insert(res::Res::DeferredCanvasView { texture: t1, desc: None });
        cv.direct_views.push(v1);
        assert!(cv.materialize(&dev, &mut slab, None).is_none(), "fresh owned texture needs no explicit clear");
        assert!(!cv.deferred);
        let owned_tex_1 = cv.owned.as_ref().unwrap().1.clone();
        assert_eq!(cv.owned.as_ref().unwrap().0, t1);
        assert!(slab.texture(t1).is_ok());
        assert!(slab.view(v1).is_ok());
        cv.release_current(&mut slab);
        assert!(slab.get(v1).is_none(), "frame view must be removed at end of frame");
        assert!(slab.texture(t1).is_ok(), "owned texture stays live across frames");

        // Frame 2: deferred -> non-direct fallback reuses the exact same owned GPU texture and signals clear.
        let t2 = cv.defer_texture(&mut slab);
        assert_ne!(t2, t1);
        let v2 = slab.insert(res::Res::DeferredCanvasView { texture: t2, desc: None });
        cv.direct_views.push(v2);
        let reused = cv.materialize(&dev, &mut slab, None);
        assert_eq!(reused.as_ref(), Some(&owned_tex_1), "reused owned texture must be returned for clearing");
        assert_eq!(cv.owned.as_ref().unwrap().1, owned_tex_1, "owned texture must be reused");
        assert_eq!(cv.owned.as_ref().unwrap().0, t2);
        assert!(slab.get(t1).is_none(), "old owned slot replaced cleanly");
        assert!(slab.view(v2).is_ok());
        cv.release_current(&mut slab);
        assert!(slab.get(v2).is_none());

        // Frame 2b: non-RENDER_ATTACHMENT owned fallback allocates a fresh zeroed texture instead of reusing.
        cv.config.as_mut().unwrap().usage = wgpu::TextureUsages::COPY_DST;
        let t2b = cv.defer_texture(&mut slab);
        assert!(cv.materialize(&dev, &mut slab, None).is_none(), "non-render-attachment fallback must allocate fresh");
        assert_ne!(cv.owned.as_ref().unwrap().1, owned_tex_1);
        cv.release_current(&mut slab);
        cv.config.as_mut().unwrap().usage = wgpu::TextureUsages::RENDER_ATTACHMENT;

        // Frame 3: deferred -> direct swapchain target drops stale owned texture and releases both on frame end.
        let direct_tex = dev.create_texture(&wgpu::TextureDescriptor {
            label: None,
            size: wgpu::Extent3d { width: 16, height: 16, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let target = canvas::Target { texture: direct_tex, logical: (16., 16.) };
        let t3 = cv.defer_texture(&mut slab);
        let v3 = slab.insert(res::Res::DeferredCanvasView { texture: t3, desc: None });
        cv.direct_views.push(v3);
        assert!(cv.materialize(&dev, &mut slab, Some(&target)).is_none());
        assert!(cv.owned.is_none(), "stale owned texture dropped on direct path");
        assert!(slab.get(t2b).is_none());
        assert!(slab.texture(t3).is_ok());
        assert!(slab.view(v3).is_ok());
        cv.release_current(&mut slab);
        assert!(slab.get(t3).is_none());
        assert!(slab.get(v3).is_none());
        assert_eq!(slab.live, 0);
    }

    #[test]
    fn failed_acquire_releases_deferred_placeholder_and_allows_retry() {
        use std::{cell::Cell, rc::Rc};
        let calls = Rc::new(Cell::new(0));
        let calls_ref = calls.clone();
        let format = wgpu::TextureFormat::Bgra8Unorm;
        set_optional_window_surface((8, 4), (4., 2.), format, move || {
            let n = calls_ref.get() + 1;
            calls_ref.set(n);
            if n == 1 {
                Err("transient surface error".into())
            } else {
                Ok(None)
            }
        });
        WINDOW.with(|w| {
            let mut w = w.borrow_mut();
            let err = w.acquire().unwrap_err();
            assert!(err.contains("transient surface error"));
            assert!(!w.lazy.as_ref().unwrap().attempted, "failed acquire must leave attempted=false");
            assert!(w.target.is_none());
            // Retry succeeds on second call.
            w.acquire().unwrap();
            assert!(w.lazy.as_ref().unwrap().attempted);
            assert_eq!(calls.get(), 2);
        });
        clear_window_target();
    }
}
