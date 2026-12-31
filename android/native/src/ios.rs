//! iOS: the UIKit shell in ios/Shell drives one page through this C ABI, all on
//! one thread: the shell's main thread, or the Mac and iPhone clients' dedicated
//! page thread. The page's state is
//! thread-local, so every call must come from that thread. It is the Android host's page
//! (android.rs) without JNI and Vulkan: the same JavaScriptCore realm, WebGPU,
//! raster renderer and PocketJS overlay, presenting into a CAMetalLayer.
//! The macOS client uses it as is; the Windows client presents into a XAML
//! SwapChainPanel on DirectX 12 instead (win.rs).
//!
//! Every call returns NULL or an error message to free with threert_free. The
//! messages a call's JS posted (fetch, status…) reach the sink, as
//! JSON strings, before the call returns.
use super::{Guest, Viewport, advance, call, dispatch, take_messages};
use std::{
    cell::RefCell,
    ffi::{CStr, CString, c_char, c_void},
    rc::Rc,
    sync::Once,
};

pub type Sink = extern "C" fn(message: *const c_char, context: *mut c_void);

#[cfg(not(windows))]
const SURFACE: &str = "Metal surface";
#[cfg(windows)]
const SURFACE: &str = "DirectX 12 surface";

struct StderrLog;
impl log::Log for StderrLog {
    fn enabled(&self, m: &log::Metadata<'_>) -> bool {
        m.level() <= log::Level::Warn || m.target().starts_with("threert_android")
    }
    fn log(&self, record: &log::Record<'_>) {
        if self.enabled(record.metadata()) {
            #[cfg(windows)]
            crate::win::log_line(&format!("ThreeRT {}: {}", record.level(), record.args()));
            #[cfg(not(windows))]
            eprintln!("ThreeRT {}: {}", record.level(), record.args());
        }
    }
    fn flush(&self) {}
}

fn init() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        if log::set_logger(&StderrLog).is_ok() {
            log::set_max_level(log::LevelFilter::Info);
        }
        std::panic::set_hook(Box::new(|panic| log::error!("native panic: {panic}")));
        webgpu::gpu::set_error_log(|kind, message| log::error!("WebGPU {kind:?}: {message}"));
        #[cfg(windows)]
        crate::win::init();
    });
}

struct Swapchain {
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    logical: [u32; 2],
    current: Option<wgpu::SurfaceTexture>,
    reconfigure_next: bool,
    /// Time spent waiting for a picture since it was last asked for.
    waited: std::time::Duration,
}

impl Swapchain {
    fn next(&mut self) -> Result<Option<wgpu::Texture>, String> {
        if let Some(frame) = &self.current {
            return Ok(Some(frame.texture.clone()));
        }
        let asked = std::time::Instant::now();
        // The last picture has to be on its way before the next one is taken.
        webgpu::wait_present();
        let got = crate::acquire::frame(
            &mut self.reconfigure_next,
            |reconfigure| {
                if reconfigure {
                    self.surface.configure(webgpu::device(), &self.config);
                }
                crate::acquire::next(&self.surface)
            },
            webgpu::gpu::is_lost,
        ).map_err(|e| format!("{SURFACE} acquire: {e}"));
        self.waited += asked.elapsed();
        let got = got?;
        let Some(frame) = got else { return Ok(None) };
        let texture = frame.texture.clone();
        self.current = Some(frame);
        Ok(Some(texture))
    }
}

/// The CAMetalLayer's swapchain (Windows: the SwapChainPanel's). The layer belongs
/// to the shell's view, which keeps it alive until threert_stop.
struct MetalWindow(Rc<RefCell<Swapchain>>);

impl MetalWindow {
    /// `clear`: where the page's canvas is clear, what lies behind the layer shows.
    fn new(layer: *mut c_void, view: Viewport, clear: bool) -> Result<Self, String> {
        if layer.is_null() {
            return Err(format!("{SURFACE} missing"));
        }
        // The Mac, Windows and iPhone clients also open hybrid projects: ask for ray
        // queries where the GPU has them (Apple M3 and A17 Pro or later, DirectX 12
        // ray queries; the device is created once per process, and only what the
        // adapter has is requested).
        // The statistics' time of each pass (docs/STATS.md). Not on Windows yet: with a clock on its queue the traced
        // view would also start to time itself there, which nobody has tried.
        let clock = if cfg!(windows) { wgpu::Features::empty() } else { wgpu::Features::TIMESTAMP_QUERY };
        let options = webgpu::GpuOptions { extra_features: wgpu::Features::EXPERIMENTAL_RAY_QUERY | clock, ..Default::default() };
        let gpu = webgpu::init(&options)?;
        // SAFETY: the shell passes a CAMetalLayer (Windows: an ISwapChainPanelNative)
        // it owns for the surface's lifetime.
        #[cfg(not(windows))]
        let target = wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(layer);
        #[cfg(windows)]
        let target = wgpu::SurfaceTargetUnsafe::SwapChainPanel(layer);
        let surface = unsafe { gpu.instance.create_surface_unsafe(target) }
            .map_err(|e| format!("{SURFACE}: {e}"))?;
        let [width, height] = view.physical;
        let caps = surface.get_capabilities(&gpu.adapter);
        let mut config = surface
            .get_default_config(&gpu.adapter, width, height)
            .ok_or_else(|| format!("No {SURFACE} configuration"))?;
        config.format = [wgpu::TextureFormat::Bgra8Unorm, wgpu::TextureFormat::Rgba8Unorm]
            .into_iter()
            .find(|f| caps.formats.contains(f))
            .ok_or_else(|| format!("No linear RGBA8 surface in {:?}", caps.formats))?;
        // three.js asks the canvas for COPY_SRC; matching it skips a full-screen blit.
        config.usage |= caps.usages & wgpu::TextureUsages::COPY_SRC;
        // A page's colours are premultiplied, and so are a layer's.
        let alpha = if clear { wgpu::CompositeAlphaMode::PreMultiplied } else { wgpu::CompositeAlphaMode::Opaque };
        if caps.alpha_modes.contains(&alpha) {
            config.alpha_mode = alpha;
        } else if clear {
            return Err(format!("{SURFACE} cannot be clear: it has {:?}", caps.alpha_modes));
        }
        config.present_mode = wgpu::PresentMode::Fifo;
        config.desired_maximum_frame_latency = 2;
        surface.configure(&gpu.device, &config);
        log::info!("{}: {width}×{height} {:?}", gpu.adapter.get_info().name, config.format);
        let window = Self(Rc::new(RefCell::new(Swapchain {
            surface, config, logical: view.logical(), current: None, reconfigure_next: false, waited: Default::default(),
        })));
        window.bind();
        Ok(window)
    }

    fn bind(&self) {
        let host = self.0.clone();
        let s = self.0.borrow();
        let [w, h] = s.logical;
        webgpu::set_optional_window_surface(
            (s.config.width, s.config.height),
            (w as f64, h as f64),
            s.config.format,
            move || host.borrow_mut().next(),
        );
    }

    fn format(&self) -> wgpu::TextureFormat {
        self.0.borrow().config.format
    }

    fn resize(&self, view: Viewport) {
        let [width, height] = view.physical;
        {
            let s = self.0.borrow();
            if s.config.width == width && s.config.height == height {
                return;
            }
        }
        // A script can acquire outside the frame. Flush and present that image first.
        webgpu::end_window_frame();
        webgpu::wait_present();
        let mut s = self.0.borrow_mut();
        if let Some(frame) = s.current.take() {
            webgpu::queue().present(frame);
        }
        s.config.width = width;
        s.config.height = height;
        s.logical = view.logical();
        s.surface.configure(webgpu::device(), &s.config);
        s.reconfigure_next = false;
        drop(s);
        self.bind();
    }

    /// Ends the page's frame, draws the overlay and presents. True when an image went to the screen.
    fn finish(&self, guest: &mut Guest) -> Result<bool, String> {
        // A page whose commands go through the worker doesn't wait for it: the worker presents, too.
        // Until a texture is acquired, ending a deferred canvas may call bind's next() callback.
        // Leave the swapchain free for it, including when a script failed before its first submit.
        if cfg!(not(windows)) && matches!(guest, Guest::Script(_)) && self.0.borrow().current.is_some() {
            let shown = webgpu::present_from_worker(&mut self.0.borrow_mut().current, || {});
            if let Some(out) = shown { return Ok(out.drew); }
        }
        let out = webgpu::end_window_frame();
        let mut s = self.0.borrow_mut();
        if out.drew && s.current.is_none() {
            return Ok(false);
        }
        let ui = guest.presentation(out.drew);
        let has_ui = ui.is_some();
        if let Some(ui) = ui {
            let Some(texture) = s.next()? else { return Ok(false) };
            let view = texture.create_view(&Default::default());
            ui.present(&view, (texture.width(), texture.height()), (!out.drew).then_some(wgpu::Color::BLACK))?;
        }
        let Some(frame) = s.current.take() else { return Ok(false) };
        webgpu::overlay::draw(webgpu::device(), webgpu::queue(), &frame.texture);
        webgpu::queue().present(frame);
        Ok(out.drew || has_ui)
    }
}

impl Drop for MetalWindow {
    fn drop(&mut self) {
        webgpu::clear_window_target();
        webgpu::wait_present();
        if let Some(frame) = self.0.borrow_mut().current.take() {
            webgpu::queue().present(frame);
        }
    }
}

struct Page {
    window: Option<MetalWindow>,
    guest: Guest,
    last: f64,
    /// How long a frame may take, where the host has said that the page need not be done sooner.
    pace: Option<std::time::Duration>,
    /// The GPU's out-of-memory count after the last frame, and how many frames in a row ran out.
    oom: (u64, u32),
}

/// Frames in a row that may run out of GPU memory before the page stops with that reason: the picture has stopped
/// changing, and the shell's card says why instead of leaving it on the screen (a grey one on Windows' WARP).
const OOM_FRAMES: u32 = 90;

impl Drop for Page {
    fn drop(&mut self) {
        if !webgpu::gpu::is_lost()
            && let Ok(c) = self.guest.ctx()
        {
            let _ = call(c, "unload", &[]);
        }
        rt::reset_page();
        let _ = webgpu::take_stats();
        crate::stats::end();
    }
}

thread_local! {
    static PAGE: RefCell<Option<Page>> = const { RefCell::new(None) };
    /// audio contexts paused while the app is in the background
    static PAUSED: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
    static SINK: RefCell<Option<(Sink, usize)>> = const { RefCell::new(None) };
}

unsafe fn text<'a>(p: *const c_char) -> Result<&'a str, String> {
    if p.is_null() {
        return Ok("");
    }
    // SAFETY: the shell passes NUL-terminated UTF-8 that outlives the call.
    unsafe { CStr::from_ptr(p) }.to_str().map_err(|_| "Expected UTF-8".to_string())
}

fn invoke(f: impl FnOnce() -> Result<(), String>) -> *mut c_char {
    let result = f();
    let messages = take_messages();
    if let Err(reason) = result {
        log::error!("{reason}");
        return CString::new(reason.replace('\0', " ")).map(CString::into_raw).unwrap_or(std::ptr::null_mut());
    }
    SINK.with_borrow(|sink| {
        if let Some((f, context)) = sink {
            for m in messages {
                if let Ok(m) = CString::new(m) {
                    f(m.as_ptr(), *context as *mut c_void);
                }
            }
        }
    });
    std::ptr::null_mut()
}

fn operate(f: impl FnOnce(&mut Page) -> Result<(), String>) -> Result<(), String> {
    PAGE.with_borrow_mut(|slot| f(slot.as_mut().ok_or("No page")?))
}

/// Where the page's messages go. Call once before threert_start.
#[unsafe(no_mangle)]
pub extern "C" fn threert_set_sink(sink: Sink, context: *mut c_void) {
    SINK.set(Some((sink, context as usize)));
}

/// Opens a page on the layer: `width`×`height` drawable pixels, `scale` pixels
/// per logical pixel. `boot` is the page's JSON (game, url, input, saves…),
/// `runtime` the runtime bundle (runtime.js).
#[unsafe(no_mangle)]
pub extern "C" fn threert_start(
    layer: *mut c_void,
    width: i32,
    height: i32,
    scale: f32,
    boot: *const c_char,
    runtime: *const c_char,
) -> *mut c_char {
    invoke(|| {
        init();
        drop(PAGE.take());
        take_messages();
        super::COVERED.set(false);
        let view = Viewport::new(width, height, scale)?;
        let config = view.boot(serde_json::from_str(unsafe { text(boot)? }).map_err(|e| format!("Boot JSON: {e}"))?)?;
        let window = MetalWindow::new(layer, view, config["clear"] == true)?;
        let guest = Guest::new(view, window.format(), config, unsafe { text(runtime)? }.to_owned(), "", &[])?;
        PAGE.set(Some(Page { window: Some(window), guest, last: 0.0, pace: None, oom: (webgpu::gpu::out_of_memory().0, 0) }));
        Ok(())
    })
}

/// Evaluates a script in the page's realm (three.js, then the game).
#[unsafe(no_mangle)]
pub extern "C" fn threert_eval(code: *const c_char, url: *const c_char) -> *mut c_char {
    invoke(|| operate(|page| page.guest.eval(unsafe { text(code)? }, unsafe { text(url)? })))
}

/// Delivers an event: input, a fetch response (with its body) or a shell event.
#[unsafe(no_mangle)]
pub extern "C" fn threert_event(json: *const c_char, data: *const u8, length: usize) -> *mut c_char {
    invoke(|| {
        operate(|page| {
            let body = if data.is_null() {
                None
            } else {
                // SAFETY: the shell passes `length` readable bytes for the call's duration.
                Some(unsafe { std::slice::from_raw_parts(data, length) }.to_vec())
            };
            dispatch(page.guest.ctx()?, unsafe { text(json)? }, body)
        })
    })
}

/// Runs timers and requestAnimationFrame, then presents. `presented` is set
/// when an image reached the screen (the first one ends the loading card).
#[unsafe(no_mangle)]
pub extern "C" fn threert_frame(presented: *mut bool) -> *mut c_char {
    invoke(|| {
        operate(|page| {
            if webgpu::gpu::is_lost() {
                return Err("The GPU stopped responding. Reopen the game.".into());
            }
            let Some(window) = &page.window else { return Ok(()) };
            page.last = rt::page_now().max(page.last);
            let start = std::time::Instant::now();
            if let Some(time) = page.pace { webgpu::pace::begin(time); }
            window.0.borrow_mut().waited = Default::default();
            crate::stats::before();
            advance(page.guest.ctx()?, page.last)?;
            page.guest.advance_ui()?;
            let scripts = start.elapsed();
            crate::stats::drawn();
            let drew = window.finish(&mut page.guest)?;
            webgpu::poll();
            if page.pace.is_some() { webgpu::pace::end(window.0.borrow().waited); }
            let measured = {
                let s = window.0.borrow();
                crate::stats::Measured {
                    drew, scripts, total: start.elapsed(), wait: s.waited, interval: None,
                    size: [s.config.width, s.config.height], format: Some(s.config.format),
                }
            };
            crate::stats::after(page.guest.ctx()?, measured, &webgpu::take_stats())?;
            let (count, last) = webgpu::gpu::out_of_memory();
            page.oom = (count, if count > page.oom.0 { page.oom.1 + 1 } else { 0 });
            if page.oom.1 >= OOM_FRAMES {
                return Err(format!(
                    "The GPU ran out of memory on every frame ({last}). Turn ray tracing off or lower the resolution in Settings, then try again."
                ));
            }
            if !presented.is_null() {
                // SAFETY: the shell passes a writable bool.
                unsafe { *presented = drew };
            }
            Ok(())
        })
    })
}

/// How long the page has for a frame from here on, in seconds: it is made on the small cores as far as it can be done there
/// in time. 0: as fast as it can.
#[unsafe(no_mangle)]
pub extern "C" fn threert_pace(seconds: f64) {
    PAGE.with_borrow_mut(|page| {
        if let Some(page) = page { page.pace = (seconds > 0.0).then(|| std::time::Duration::from_secs_f64(seconds.min(1.0))); }
    });
}

/// How long the page can be left alone, in milliseconds: 0 when it wants to run now, a timer's time, or infinity when
/// only an event or the waker can bring something. A host that asks after every call and then waits that long does
/// nothing between a still page's frames.
#[unsafe(no_mangle)]
pub extern "C" fn threert_rest() -> f64 {
    if PAGE.with_borrow(|page| page.is_none()) { f64::INFINITY } else { super::rest() }
}

/// `waker` is called, from any thread, when work done elsewhere (a decoded image, a worker's message) is ready for the
/// page. Once per process, before the first page.
#[unsafe(no_mangle)]
pub extern "C" fn threert_set_waker(waker: extern "C" fn(*mut c_void), context: *mut c_void) {
    let context = context as usize;
    rt::set_waker(move || waker(context as *mut c_void));
}

/// The view changed size: a new drawable size and scale.
#[unsafe(no_mangle)]
pub extern "C" fn threert_resize(width: i32, height: i32, scale: f32) -> *mut c_char {
    invoke(|| {
        operate(|page| {
            let view = Viewport::new(width, height, scale)?;
            if let Some(window) = &page.window {
                window.resize(view);
            }
            if let Guest::Ui { host: ui, .. } = &mut page.guest {
                ui.resize_physical(view.physical, view.scale)?;
                ui.invalidate();
            }
            let c = page.guest.ctx()?;
            let [w, h] = view.logical();
            call(c, "windowEvent", &[c.str("resize"), c.num(w as f64), c.num(h as f64), c.num(view.scale as f64)])
        })
    })
}

/// The app went to the background (true) or came back (false).
#[unsafe(no_mangle)]
pub extern "C" fn threert_visible(visible: bool) -> *mut c_char {
    // Sounds the game was playing stand still with it.
    if visible {
        audio::resume_from_background(&PAUSED.take());
    } else {
        PAUSED.with_borrow_mut(|p| p.extend(audio::suspend_for_background()));
    }
    invoke(|| {
        operate(|page| {
            let c = page.guest.ctx()?;
            let told = call(c, "windowEvent", &[c.str("visibility"), c.num(if visible { 1.0 } else { 0.0 })]);
            if !visible {
                // (The system may end a process in the background without another word.)
                saves::flush();
            }
            told
        })
    })
}

/// Whether nobody can see the page although its host runs on (a window behind others). Its timers and its sound go on;
/// its animation frames wait, and `document.hidden` is true. A host whose whole app is put away says threert_visible.
#[unsafe(no_mangle)]
pub extern "C" fn threert_covered(covered: bool) -> *mut c_char {
    invoke(|| {
        operate(|page| {
            if super::COVERED.replace(covered) == covered { return Ok(()) }
            let c = page.guest.ctx()?;
            call(c, "windowEvent", &[c.str("visibility"), c.num(if covered { 0.0 } else { 1.0 })])
        })
    })
}

/// Closes the page and releases the layer.
#[unsafe(no_mangle)]
pub extern "C" fn threert_stop() {
    drop(PAGE.take());
    saves::flush();
    take_messages();
}

#[unsafe(no_mangle)]
pub extern "C" fn threert_free(message: *mut c_char) {
    if !message.is_null() {
        // SAFETY: only strings this library returned reach here, once.
        drop(unsafe { CString::from_raw(message) });
    }
}
