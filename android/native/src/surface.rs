//! The swapchain is held only while the Java Surface is available. The GPU and
//! JS realm live across resizes. Never allocate a texture or synchronize CPU/GPU
//! merely because Java delivered a Choreographer callback.
use crate::{Guest, Viewport, acquire::Acquisition};
use ndk::native_window::NativeWindow;
use raw_window_handle::{
    DisplayHandle, HandleError, HasDisplayHandle, HasWindowHandle, WindowHandle,
};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::Arc,
    time::{Duration, Instant},
};

struct AndroidWindow(NativeWindow);

pub(crate) fn check_device() -> Result<(), String> {
    if !webgpu::gpu::is_lost() {
        return Ok(());
    }
    let lost = webgpu::gpu::LOST.lock().unwrap_or_else(|e| e.into_inner());
    let reason = lost.as_deref().unwrap_or("GPU stopped responding");
    Err(format!(
        "Vulkan device lost: {reason}. Return to the library and reopen the scene."
    ))
}

impl HasDisplayHandle for AndroidWindow {
    fn display_handle(&self) -> Result<DisplayHandle<'_>, HandleError> {
        Ok(DisplayHandle::android())
    }
}
impl HasWindowHandle for AndroidWindow {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        self.0.window_handle()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DisplayMode {
    Direct,
    Thread,
    Prefetch,
}

type DisplayQueue = crate::present::Presenter<(wgpu::SurfaceTexture, bool), Option<Acquisition>>;

struct Swapchain {
    surface: Arc<wgpu::Surface<'static>>,
    display: DisplayMode,
    worker: Option<DisplayQueue>,
    // The Surface owns the NativeWindow reference for this address's entire
    // lifetime. Compare identity only. Never dereference a saved address.
    window_id: usize,
    logical: [u32; 2],
    config: wgpu::SurfaceConfiguration,
    current: Option<wgpu::SurfaceTexture>,
    reconfigure_next: bool,
    acquire_time: Duration,
    error: Option<String>,
}

/// wgpu 31 enables VK_GOOGLE_display_timing when available. Check the
/// actual Vulkan device before setting an absolute presentation timestamp.
pub(crate) fn display_timing() -> bool {
    // SAFETY: only the extension names are inspected while the guard is alive.
    unsafe { webgpu::device().as_hal::<wgpu::hal::api::Vulkan>() }
        .is_some_and(|dev| dev.enabled_device_extensions().contains(&ash::google::display_timing::NAME))
}

/// Ask for the next image to be shown at this time. Zero leaves it to the queue.
fn show_at(surface: &wgpu::Surface<'_>, presentation_ns: i64, frame_id: u32) {
    if presentation_ns <= 0 {
        return;
    }
    // SAFETY: The surface is live and configured. The owner thread configures and
    // acquires, and nothing else presents at this moment. No borrowed handle
    // leaves this callback.
    if let Some(raw) = unsafe { surface.as_hal::<wgpu::hal::api::Vulkan>() } {
        raw.set_next_present_time(ash::vk::PresentTimeGOOGLE {
            present_id: frame_id,
            desired_present_time: presentation_ns as u64,
        });
    }
}

fn configure(
    surface: &wgpu::Surface<'_>,
    config: &wgpu::SurfaceConfiguration,
) -> Result<(), String> {
    check_device()?;
    let device = webgpu::device();
    let limit = device.limits().max_texture_dimension_2d;
    if config.width == 0 || config.height == 0 || config.width.max(config.height) > limit {
        return Err(format!(
            "Vulkan surface size {}×{} outside 1..={limit}",
            config.width, config.height
        ));
    }
    let (_, error) = webgpu::gpu::capture(|| surface.configure(&device, config));
    check_device()?;
    if let Some(error) = error {
        return Err(format!("Vulkan surface configure: {error}"));
    }
    Ok(())
}

impl Swapchain {
    fn reclaim(&mut self) -> Result<Option<Acquisition>, String> {
        if let Some(worker) = &mut self.worker {
            Ok(worker.drain()?.flatten())
        } else {
            Ok(None)
        }
    }

    fn retire(&mut self) -> Result<(), String> {
        webgpu::wait_present();
        let ahead = self.reclaim()?;
        let frame = self.current.take().or_else(|| ahead?.ok().map(|frame| frame.image));
        if let Some(image) = frame
            && !webgpu::gpu::is_lost()
        {
            webgpu::queue().present(image);
        }
        Ok(())
    }

    fn next(&mut self) -> Result<Option<wgpu::Texture>, String> {
        check_device()?;
        if let Some(error) = &self.error {
            return Err(error.clone());
        }
        if let Some(frame) = &self.current {
            return Ok(Some(frame.texture.clone()));
        }
        let begin = Instant::now();
        // The last image has to be on its way before the next one is taken.
        webgpu::wait_present();
        let mut ahead = self.reclaim()?;
        check_device()?;
        let mut config_error = None;
        let got = crate::acquire::frame(
            &mut self.reconfigure_next,
            |reconfigure| {
                if reconfigure && let Err(error) = configure(&self.surface, &self.config) {
                    // HAL can have retired the old swapchain on failure.
                    // Never try to acquire from an unconfigured surface.
                    config_error = Some(error);
                    return Err(crate::acquire::SurfaceError::Validation);
                }
                ahead
                    .take()
                    .unwrap_or_else(|| crate::acquire::next(&self.surface))
            },
            webgpu::gpu::is_lost,
        );
        self.acquire_time += begin.elapsed();
        check_device()?;
        let frame = got.map_err(|e| {
            let error = config_error.unwrap_or_else(|| format!("Vulkan surface acquire: {e}"));
            self.error = Some(error.clone());
            error
        })?;
        let Some(frame) = frame else { return Ok(None) };
        let texture = frame.texture.clone();
        self.current = Some(frame);
        Ok(Some(texture))
    }
}

pub struct VulkanWindow(Rc<RefCell<Swapchain>>);

impl VulkanWindow {
    pub fn new(
        window: NativeWindow,
        view: Viewport,
        latency: u32,
        display: DisplayMode,
    ) -> Result<Self, String> {
        Self::open(
            window,
            view.physical,
            view.logical(),
            None,
            latency,
            display,
        )
    }

    fn open(
        window: NativeWindow,
        [width, height]: [u32; 2],
        logical: [u32; 2],
        preferred: Option<wgpu::TextureFormat>,
        latency: u32,
        display: DisplayMode,
    ) -> Result<Self, String> {
        // Ray queries for hybrid projects (renderer "hybrid", three-hybrid.ts) where the GPU has them
        // (VK_KHR_ray_query: Adreno 740 and later). The device is created once per process and only what
        // the adapter has is requested; THREERT_HWRT=0 leaves them out.
        let gpu = webgpu::init(&webgpu::GpuOptions {
            extra_features: wgpu::Features::PIPELINE_CACHE
                | wgpu::Features::TIMESTAMP_QUERY
                | wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS
                | wgpu::Features::EXPERIMENTAL_RAY_QUERY,
            // The desktop's blocks of 256 MiB left 600 MiB unused after loading a street, of the memory
            // the processor shares.
            memory_hints: wgpu::MemoryHints::Manual { suballocated_device_memory_block_size: 32 << 20..64 << 20 },
            ..Default::default()
        })?;
        let window_id = window.ptr().as_ptr() as usize;
        let surface = gpu
            .instance
            .create_surface(AndroidWindow(window))
            .map_err(|e| e.to_string())?;
        let caps = surface.get_capabilities(&gpu.adapter);
        let mut config = surface
            .get_default_config(&gpu.adapter, width, height)
            .ok_or("No Vulkan window configuration")?;
        config.format = [
            wgpu::TextureFormat::Rgba8Unorm,
            wgpu::TextureFormat::Bgra8Unorm,
        ]
        .into_iter()
        .find(|f| caps.formats.contains(f) && preferred.is_none_or(|wanted| *f == wanted))
        .ok_or_else(|| format!("No compatible linear RGBA8 surface in {:?}", caps.formats))?;
        // three.js requests COPY_SRC for the canvas. Supplying it here lets matching
        // scenes render directly to the Surface instead of paying a full-screen blit.
        config.usage |= caps.usages & wgpu::TextureUsages::COPY_SRC;
        if caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::Opaque) {
            config.alpha_mode = wgpu::CompositeAlphaMode::Opaque;
        }
        config.present_mode = wgpu::PresentMode::Fifo;
        config.desired_maximum_frame_latency = latency;
        log::info!(
            "{}: {}×{} {:?} {:?}",
            gpu.adapter.get_info().name,
            width,
            height,
            config.format,
            config.usage
        );
        configure(&surface, &config)?;
        let surface = Arc::new(surface);
        let worker = if display != DisplayMode::Direct {
            let producer = surface.clone();
            let present_queue = gpu.queue.clone();
            crate::present::Presenter::new(move |(frame, ahead): (wgpu::SurfaceTexture, bool)| {
                present_queue.present(frame);
                (ahead && !webgpu::gpu::is_lost()).then(|| crate::acquire::next(&producer))
            })
            .map_err(|e| log::warn!("Synchronous display: {e}"))
            .ok()
        } else {
            None
        };
        let inner = Rc::new(RefCell::new(Swapchain {
            surface,
            display,
            worker,
            window_id,
            logical,
            config,
            current: None,
            reconfigure_next: false,
            acquire_time: Duration::ZERO,
            error: None,
        }));
        let window = Self(inner);
        window.bind();
        Ok(window)
    }

    /// The driver can allocate more images than the requested minimum. Report
    /// the policy wgpu passes to Vulkan, never infer actual display latency.
    pub fn diagnostic(&self, action: &str, elapsed: Duration) {
        use wgpu::hal::{Adapter as _, api::Vulkan};
        let s = self.0.borrow();
        let config = &s.config;
        let desired = config.desired_maximum_frame_latency;
        // SAFETY: read-only capability query on the same instance, adapter
        // and surface used by configure. Neither handle escapes its callback.
        let caps = unsafe {
            webgpu::adapter().as_hal::<Vulkan>().and_then(|adapter| {
                let surface = s.surface.as_hal::<Vulkan>()?;
                adapter.surface_capabilities(&surface)
            })
        };
        let range = caps.as_ref().map(|c| &c.maximum_frame_latency);
        let _ = crate::post(serde_json::json!({
            "type":"diagnostic","surface":{
                "action":action,"configureNs":elapsed.as_nanos() as u64,
                "width":config.width,"height":config.height,"format":format!("{:?}",config.format),
                "copySrc":config.usage.contains(wgpu::TextureUsages::COPY_SRC),
                "displayTiming":display_timing(),
                "present":format!("{:?}",config.present_mode),"display":format!("{:?}",s.display),
                "modes":caps.as_ref().map(|c| c.present_modes.iter().map(|m|format!("{m:?}")).collect::<Vec<_>>()),
                "frameLatency":desired,"minLatency":range.map(|r|*r.start()),
                "maxLatency":range.map(|r|*r.end()).filter(|&n| n < u32::MAX-1),
                "clampedLatency":range.filter(|r| !r.is_empty()).map(|r| desired.clamp(*r.start(), *r.end())),
            }
        }).to_string());
    }

    fn bind(&self) {
        let host = self.0.clone();
        let surface = self.0.borrow();
        let [w, h] = surface.logical;
        let config = &surface.config;
        webgpu::set_optional_window_surface(
            (config.width, config.height),
            (w as f64, h as f64),
            config.format,
            move || host.borrow_mut().next(),
        );
    }

    /// Resize only the backing surface. Logical dimensions, JS clocks, audio,
    /// frame counters and device resources stay bound to the live guest.
    pub fn resize(self, window: NativeWindow, [width, height]: [u32; 2]) -> Result<Self, String> {
        check_device()?;
        let (same, logical, mut next, display) = {
            let s = self.0.borrow();
            (
                s.window_id == window.ptr().as_ptr() as usize,
                s.logical,
                s.config.clone(),
                s.display,
            )
        };
        if same && next.width == width && next.height == height {
            return Ok(self);
        }
        // A script or input handler can acquire a texture outside frame().
        // Flush and retire that image before touching its swapchain. This also
        // drops transient texture/view IDs and preserves queued upload order.
        webgpu::end_window_frame();
        check_device()?;
        if let Some(error) = self.0.borrow_mut().error.take() {
            return Err(error);
        }
        self.0.borrow_mut().retire()?;
        check_device()?;
        if !same {
            // A Java Surface can wrap a different producer after a relayout.
            // Drop the old binding before installing the new lazy callback.
            drop(self);
            return Self::open(
                window,
                [width, height],
                logical,
                Some(next.format),
                next.desired_maximum_frame_latency,
                display,
            );
        }
        next.width = width;
        next.height = height;
        // wgpu waits for in-flight work and passes oldSwapchain to Vulkan.
        // Do not wait_idle or create a second VkSurface for this producer.
        {
            let mut s = self.0.borrow_mut();
            configure(&s.surface, &next)?;
            s.config = next;
            s.reconfigure_next = false;
        }
        self.bind();
        Ok(self)
    }

    pub fn picture(&self) -> ([u32; 2], wgpu::TextureFormat) {
        let s = self.0.borrow();
        ([s.config.width, s.config.height], s.config.format)
    }

    pub fn format(&self) -> wgpu::TextureFormat {
        self.0.borrow().config.format
    }

    pub fn take_acquire_time(&mut self) -> Duration {
        std::mem::take(&mut self.0.borrow_mut().acquire_time)
    }

    pub fn finish(
        &mut self,
        guest: &mut Guest,
        presentation_ns: i64,
        frame_id: u32,
    ) -> Result<(bool, bool), String> {
        let mut surface = self.0.borrow_mut();
        crate::trace::submit();
        // A page whose commands are replayed on a thread doesn't wait for it: the thread presents, too.
        if surface.error.is_none() && surface.current.is_some() && matches!(guest, Guest::Script(_)) {
            let handle = surface.surface.clone();
            let timed = surface.config.present_mode == wgpu::PresentMode::Fifo && display_timing();
            let shown = webgpu::present_from_worker(&mut surface.current, || {
                if timed { show_at(&handle, presentation_ns, frame_id) }
            });
            if let Some(out) = shown {
                check_device()?;
                return Ok((out.drew, out.blitted));
            }
        }
        // Finishing a deferred canvas can still invoke next() through the lazy surface binding.
        drop(surface);
        let out = webgpu::end_window_frame();
        check_device()?;
        let surface = &mut *self.0.borrow_mut();
        if let Some(error) = surface.error.take() {
            return Err(error);
        }
        // An occluded canvas drew to its owned texture. Do not acquire again for the overlay.
        if out.drew && surface.current.is_none() {
            return Ok((false, false));
        }
        let ui = guest.presentation(out.drew);
        let has_ui = ui.is_some();
        if let Some(ui) = ui {
            crate::trace::stage("ui.present");
            let Some(texture) = surface.next()? else {
                return Ok((false, false));
            };
            let view = texture.create_view(&Default::default());
            ui.present(
                &view,
                (texture.width(), texture.height()),
                (!out.drew).then_some(wgpu::Color::BLACK),
            )?;
            check_device()?;
        }
        let Some(frame) = surface.current.take() else {
            return Ok((false, false));
        };
        webgpu::overlay::draw(&webgpu::device(), &webgpu::queue(), &frame.texture);
        // Vulkan has no portable way of cancelling an acquired frame on Android.
        // If JS reconfigured or resized just after acquiring, release through present.
        crate::trace::stage("surface.present");
        if surface.config.present_mode == wgpu::PresentMode::Fifo && display_timing() {
            show_at(&surface.surface, presentation_ns, frame_id);
        }
        if let Some(worker) = &mut surface.worker {
            // A prefetched image would still be live when the owner reconfigures.
            let ahead = surface.display == DisplayMode::Prefetch
                && !surface.reconfigure_next
                && out.drew
                && presentation_ns == 0;
            if let Err((image, _)) = worker.handoff((frame, ahead)) {
                webgpu::queue().present(image);
                return Err("Display worker could not accept the image".into());
            }
        } else {
            webgpu::queue().present(frame);
        }
        Ok((out.drew || has_ui, out.blitted))
    }
}

impl Drop for VulkanWindow {
    fn drop(&mut self) {
        webgpu::clear_window_target();
        let _ = self.0.borrow_mut().retire();
    }
}
