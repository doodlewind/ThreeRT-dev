use super::{Guest, Viewport, advance, call, dispatch, dispatch_value, drain_completions, take_messages};
use crate::cache::DriverCache;
use crate::surface::VulkanWindow;
use crate::trace;
use jni::{
    Env, EnvUnowned,
    errors::ThrowRuntimeExAndDefault,
    jni_sig, jni_str,
    objects::{IntoAuto, JByteArray, JClass, JLongArray, JObject, JString, JValue, Reference},
};
use ndk::native_window::NativeWindow;
use std::{
    cell::RefCell,
    ffi::{CString, c_char},
    io::{BufRead, BufReader},
    os::fd::AsRawFd,
    sync::{Mutex, Once},
    thread::ThreadId,
    time::Instant,
};

unsafe extern "C" {
    fn __android_log_write(priority: i32, tag: *const c_char, text: *const c_char) -> i32;
}

struct AndroidLog;
impl log::Log for AndroidLog {
    fn enabled(&self, m: &log::Metadata<'_>) -> bool {
        m.level() <= log::Level::Warn || m.target().starts_with("threert_android")
    }
    fn log(&self, record: &log::Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let priority = match record.level() {
            log::Level::Error => 6,
            log::Level::Warn => 5,
            log::Level::Info => 4,
            _ => 3,
        };
        if let Ok(s) = CString::new(record.args().to_string()) {
            unsafe {
                __android_log_write(priority, c"ThreeRT".as_ptr(), s.as_ptr());
            }
        }
    }
    fn flush(&self) {}
}

fn log_to_android() {
    if log::set_logger(&AndroidLog).is_ok() {
        log::set_max_level(log::LevelFilter::Info);
    }
}

/// The runtime's crates write why something failed to the error output, which Android throws away.
fn errors_to_android() {
    let Ok((read, write)) = std::io::pipe() else {
        return;
    };
    let _ = std::thread::Builder::new()
        .name("ThreeRT-errors".into())
        .spawn(move || {
            // SAFETY: both are open, and the error output becomes a second name of the pipe's end.
            if unsafe { libc::dup2(write.as_raw_fd(), libc::STDERR_FILENO) } < 0 {
                return;
            }
            drop(write);
            for line in BufReader::new(read).split(b'\n').map_while(Result::ok) {
                log::warn!("{}", String::from_utf8_lossy(&line));
            }
        });
}

fn init(env: &Env, class: &JClass, app: &JObject) {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        log_to_android();
        errors_to_android();
        log::info!("JSC locked group teardown enabled, worker interrupts enabled");
        std::panic::set_hook(Box::new(|panic| log::error!("native panic: {panic}")));
        webgpu::gpu::set_error_log(|kind, message| log::error!("WebGPU {kind:?}: {message}"));
        // The sound device is opened through cpal, which asks ndk-context for the app and panics if nobody has said.
        // The glue of an app that begins in Rust does that. This one begins in Java.
        if let (Ok(vm), Ok(app)) = (env.get_java_vm(), env.new_global_ref(app)) {
            // SAFETY: the app's object and the reference to it last as long as the process, and this runs once.
            unsafe { ndk_context::initialize_android_context(vm.get_raw().cast(), app.into_raw().cast()) };
        }
        if let (Ok(vm), Ok(host_class)) = (env.get_java_vm(), env.new_global_ref(class)) {
            let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
            if std::thread::Builder::new()
                .name("ThreeRT-waker".into())
                .spawn(move || {
                    let _ = vm.attach_current_thread(|env| -> jni::errors::Result<()> {
                        while rx.recv().is_ok() {
                            let _ = env.call_static_method(
                                &host_class,
                                jni_str!("wake"),
                                jni_sig!("()V"),
                                &[],
                            );
                            if env.exception_check() {
                                env.exception_clear();
                            }
                        }
                        Ok(())
                    });
                })
                .is_ok()
            {
                rt::set_waker(move || {
                    let _ = tx.try_send(());
                });
            }
        }
    });
}

/// Same clock as System.nanoTime() and Choreographer. The JS API uses ms since boot
/// of this page, not elapsed time since boot of the operating system.
fn monotonic_ns() -> i64 {
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
    ts.tv_sec * 1_000_000_000 + ts.tv_nsec
}

fn enable_gpu_timer(profile_passes: bool) -> bool {
    let bits = webgpu::timing::vulkan_timestamp_bits();
    let enabled = webgpu::timing::enable_with_passes(bits, profile_passes);
    log::info!(
        "GPU timestamps {enabled}, {bits} valid bits, {} ns/tick",
        webgpu::queue().get_timestamp_period()
    );
    enabled
}

fn bytes(env: &Env, b: &JByteArray) -> Result<Vec<u8>, String> {
    if b.is_null() {
        return Ok(Vec::new());
    }
    env.convert_byte_array(b).map_err(|e| e.to_string())
}
fn script(env: &Env, b: &JByteArray) -> Result<String, String> {
    String::from_utf8(bytes(env, b)?).map_err(|_| "Script must be UTF-8".to_string())
}
fn window(env: &Env, surface: &JObject) -> Result<NativeWindow, String> {
    if surface.is_null() {
        return Err("Surface missing".into());
    }
    // SAFETY: NativeHost.start/attach/resize declare an android.view.Surface argument.
    // ANativeWindow_fromSurface acquires a reference owned by this NativeWindow.
    unsafe { NativeWindow::from_surface(env.get_raw().cast(), surface.as_raw().cast()) }
        .ok_or_else(|| "Android could not acquire Surface".into())
}

thread_local! {
    static PAGE: RefCell<Option<Page>> = const { RefCell::new(None) };
}

// The runtime's completion queue and GPU are process-wide. Never drain another
// Activity's jobs on the wrong thread during Activity replacement.
static OWNER: Mutex<Option<ThreadId>> = Mutex::new(None);
struct Lease;
impl Lease {
    fn acquire() -> Result<Self, String> {
        let mut owner = OWNER.lock().unwrap_or_else(|e| e.into_inner());
        if owner.is_some() {
            return Err("Another ThreeRT render thread owns the device".into());
        }
        *owner = Some(std::thread::current().id());
        Ok(Self)
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        *OWNER.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

struct Page {
    surface: Option<VulkanWindow>,
    frame_latency: u32,
    display: crate::surface::DisplayMode,
    diagnostic: bool,
    guest: Guest,
    cache: DriverCache,
    timer: bool,
    cores: Option<crate::cores::Cores>,
    began: Option<Instant>,
    frame_number: u64,
    /// The refresh the last picture was made for.
    shown_at: i64,
    zero: i64,
    last: f64,
    paused: Vec<u32>,
    _lease: Lease,
    _observer: Option<trace::Observer>,
}

impl Drop for Page {
    fn drop(&mut self) {
        trace::stage("unload");
        if !webgpu::gpu::is_lost()
            && let Ok(c) = self.guest.ctx()
        {
            let _ = call(c, "unload", &[]);
        }
        trace::stage("reset");
        rt::reset_page();
        let _ = webgpu::take_known_stats();
        crate::stats::end();
        trace::stage("drop");
    }
}

impl Page {
    fn open(
        window: NativeWindow,
        view: Viewport,
        boot: &str,
        runtime: String,
        ui: String,
        pak: Vec<u8>,
        game: String,
    ) -> Result<Self, String> {
        let lease = Lease::acquire()?;
        if webgpu::gpu::is_lost() {
            DriverCache::retire();
            webgpu::gpu::retire_lost_device();
        }
        let config =
            view.boot(serde_json::from_str(boot).map_err(|e| format!("Boot JSON: {e}"))?)?;
        let observer = trace::Observer::start(
            config["traceFrames"]
                .as_bool()
                .unwrap_or_else(|| config["diagnostic"].as_bool().unwrap_or(false)),
        );
        trace::stage("surface");
        let tuned_display = config["tune"] != "stock";
        let frame_latency = match config.get("frameLatency") {
            None => if tuned_display { 3 } else { 2 },
            Some(n) => n
                .as_u64()
                .filter(|v| (1..=4).contains(v))
                .ok_or("frameLatency must be 1, 2, 3 or 4")? as u32,
        };
        let diagnostic = config["diagnostic"].as_bool().unwrap_or(false);
        let start = Instant::now();
        let display = if config["prefetch"].as_bool().unwrap_or(tuned_display && config.get("game").is_some()) {
            crate::surface::DisplayMode::Prefetch
        } else if config["presentWorker"].as_bool().unwrap_or(tuned_display) {
            crate::surface::DisplayMode::Thread
        } else {
            crate::surface::DisplayMode::Direct
        };
        let surface = VulkanWindow::new(window, view, frame_latency, display)?;
        if diagnostic {
            surface.diagnostic("open", start.elapsed());
        }
        crate::boundary::install(&webgpu::adapter());
        if config["visibilityRoom"] == true { crate::streams::reserve(&webgpu::adapter(), &webgpu::device(), &webgpu::queue()); }
        trace::stage("cache");
        // Stock is for comparisons. A hybrid project is always stock, and has hundreds of pipelines.
        let cached = config["tune"] != "stock" || config["renderWorker"] == true;
        let cache = DriverCache::install(cached, config["cacheDir"].as_str());
        let profile_passes = config["gpuPasses"].as_bool().unwrap_or(false);
        let gpu_timing = profile_passes || config["gpuTiming"].as_bool().unwrap_or(false);
        trace::stage("runtime");
        let cores = (config["cores"] != false).then(crate::cores::Cores::new).flatten();
        let guest = Guest::new(view, surface.format(), config, runtime, &ui, &pak)?;
        let timed = crate::surface::display_timing();
        let _ = crate::post(serde_json::json!({"type":"presentation","timed":timed}).to_string());
        let zero = monotonic_ns() - (rt::page_now() * 1e6) as i64;
        let timer = gpu_timing && enable_gpu_timer(profile_passes);
        let page = Page {
            surface: Some(surface),
            frame_latency,
            display,
            diagnostic,
            guest,
            cache,
            timer,
            cores,
            began: None,
            frame_number: 0,
            shown_at: 0,
            zero,
            last: 0.0,
            paused: vec![],
            _lease: lease,
            _observer: observer,
        };
        if !game.is_empty() {
            page.guest.ctx()?.eval(&game, "game.js")?;
        }
        Ok(page)
    }

    fn detach(&mut self) {
        trace::stage("detach");
        if self.surface.is_none() {
            return;
        }
        if let Ok(c) = self.guest.ctx() {
            let _ = call(c, "windowEvent", &[c.str("visibility"), c.num(0.0)]);
        }
        // (The system may end a process in the background without another word.)
        saves::flush();
        self.paused = audio::suspend_for_background();
        self.cache.flush();
        webgpu::end_window_frame();
        self.surface = None;
    }

    fn attach(&mut self, window: NativeWindow, view: Viewport) -> Result<(), String> {
        self.detach();
        let start = Instant::now();
        let surface = VulkanWindow::new(window, view, self.frame_latency, self.display)?;
        if self.diagnostic {
            surface.diagnostic("attach", start.elapsed());
        }
        if let Guest::Ui { host: ui, .. } = &mut self.guest {
            ui.resize_physical(view.physical, view.scale)?;
            ui.invalidate();
        }
        self.surface = Some(surface);
        audio::resume_from_background(&self.paused);
        self.paused.clear();
        let c = self.guest.ctx()?;
        let [w, h] = view.logical();
        call(
            c,
            "windowEvent",
            &[
                c.str("resize"),
                c.num(w as f64),
                c.num(h as f64),
                c.num(view.scale as f64),
            ],
        )?;
        call(c, "windowEvent", &[c.str("visibility"), c.num(1.0)])
    }

    fn resize(&mut self, window: NativeWindow, view: Viewport) -> Result<(), String> {
        trace::stage("surface.resize");
        // A resize is a live swapchain operation. Only attach can restore a
        // detached page, including its visibility and background audio.
        let current = self
            .surface
            .take()
            .ok_or("Cannot resize a detached surface")?;
        let start = Instant::now();
        let surface = current.resize(window, view.physical)?;
        if self.diagnostic {
            surface.diagnostic("resize", start.elapsed());
        }
        self.surface = Some(surface);
        if let Guest::Ui { host: ui, .. } = &mut self.guest {
            ui.resize_physical(view.physical, view.scale)?;
            ui.invalidate();
        }
        Ok(())
    }

    fn frame(&mut self, vsync: i64, desired_ns: i64) -> Result<[i64; 21], String> {
        crate::surface::check_device()?;
        trace::frame(self.frame_number);
        let start = Instant::now();
        let Some(surface) = &mut self.surface else {
            let mut stats = [0; 21];
            stats[11] = -1;
            return Ok(stats);
        };
        // Exclude work from dynamic scripts and input delivered outside the frame.
        surface.take_acquire_time();
        if self.timer && self.frame_number % 8 == 0 && vsync > 0 {
            webgpu::timing::request(vsync);
        }
        self.frame_number += 1;
        let stamp = if vsync <= 0 {
            rt::page_now()
        } else {
            vsync.saturating_sub(self.zero) as f64 / 1e6
        };
        self.last = stamp.min(rt::page_now()).max(self.last);
        crate::stats::before();
        let c = self.guest.ctx()?;
        advance(c, self.last)?;
        self.guest.advance_ui()?;
        let finish = Instant::now();
        let js_acquire = surface.take_acquire_time();
        crate::stats::drawn();
        let deadline = if desired_ns > vsync
            && desired_ns <= vsync.saturating_add(100_000_000)
            && desired_ns > monotonic_ns()
        {
            desired_ns
        } else {
            0
        };
        let (presented, blitted) =
            surface.finish(&mut self.guest, deadline, self.frame_number as u32)?;
        let ui_acquire = surface.take_acquire_time();
        let elapsed = finish.elapsed().saturating_sub(ui_acquire);
        trace::stage("poll");
        webgpu::poll();
        crate::surface::check_device()?;
        let (sample_vsync, gpu_ns) = if self.timer {
            webgpu::timing::take_with_passes()
                .map(|sample| {
                    if !sample.passes.is_empty() {
                        let _ = crate::post(
                            serde_json::json!({
                                "type":"passes", "vsyncNs":sample.token, "gpuNs":sample.ns,
                                "passes":sample.passes, "batches":sample.batches,
                                "writes":sample.stats.writes, "writeBytes":sample.stats.write_bytes,
                                "uploads":sample.stats.upload_ops, "uploadBytes":sample.stats.upload_bytes,
                                "finishNs":sample.stats.finish_ns, "submitNs":sample.stats.submit_ns,
                                "writeNs":sample.stats.write_ns
                            })
                            .to_string(),
                        );
                    }
                    sample.ns.map(|ns| (sample.token, ns as i64)).unwrap_or((0, -1))
                })
                .unwrap_or((0, -1))
        } else {
            (0, -1)
        };
        let stats = webgpu::take_known_stats();
        trace::stage("cache.tick");
        self.cache.tick(stats.pipelines);
        if let (Some(cores), Some(began)) = (&self.cores, self.began) {
            cores.frame(start.elapsed().saturating_sub(js_acquire + ui_acquire), start - began);
        }
        crate::clock::frame();
        self.began = Some(start);
        let interval = (vsync > 0 && self.shown_at > 0 && vsync > self.shown_at)
            .then(|| std::time::Duration::from_nanos((vsync - self.shown_at) as u64));
        if presented { self.shown_at = vsync; }
        let (size, format) = surface.picture();
        crate::stats::after(self.guest.ctx()?, crate::stats::Measured {
            drew: presented, total: start.elapsed(), scripts: finish - start, wait: js_acquire + ui_acquire, interval,
            size, format: Some(format),
        }, &stats)?;
        Ok([
            presented as i64,
            start.elapsed().as_nanos() as i64,
            (js_acquire + ui_acquire).as_nanos() as i64,
            (finish - start).saturating_sub(js_acquire).as_nanos() as i64,
            elapsed.as_nanos() as i64,
            stats.draws as i64,
            stats.writes as i64,
            stats.write_bytes as i64,
            stats.submits as i64,
            (stats.finish_ns + stats.submit_ns + stats.write_ns) as i64,
            stats.passes as i64,
            gpu_ns,
            sample_vsync,
            blitted as i64,
            stats.pipelines as i64,
            stats.pipeline_ns as i64,
            self.cache.initial_bytes(),
            stats.raster.draws as i64,
            stats.raster.batches as i64,
            stats.raster.state_changes as i64,
            stats.raster.state_reused as i64,
        ])
    }
}

fn operate(f: impl FnOnce(&mut Page) -> Result<(), String>) -> Result<(), String> {
    PAGE.with_borrow_mut(|slot| f(slot.as_mut().ok_or("No page on this render thread")?))
}

fn invoke<'j>(
    mut entry: EnvUnowned<'j>,
    class: JClass<'j>,
    f: impl FnOnce(&mut Env<'j>, &JClass<'j>) -> Result<(), String>,
) -> JString<'j> {
    entry
        .with_env(|env| -> jni::errors::Result<_> {
            let result = f(env, &class);
            trace::stage("JNI callbacks");
            let messages = take_messages();
            if let Err(reason) = result {
                trace::stage("");
                log::error!("{reason}");
                return JString::from_str(env, reason);
            }
            for m in messages {
                let msg = JString::from_str(env, m)?.auto();
                env.call_static_method(
                    &class,
                    jni_str!("post"),
                    jni_sig!("(Ljava/lang/String;)V"),
                    &[JValue::Object(msg.as_ref())],
                )?;
            }
            trace::stage("");
            Ok(JString::default())
        })
        .resolve::<ThrowRuntimeExAndDefault>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_start<'j>(
    env: EnvUnowned<'j>,
    class: JClass<'j>,
    app: JObject<'j>,
    surface: JObject<'j>,
    w: i32,
    h: i32,
    scale: f32,
    boot: JString<'j>,
    runtime: JByteArray<'j>,
    ui: JByteArray<'j>,
    pak: JByteArray<'j>,
    game: JByteArray<'j>,
) -> JString<'j> {
    invoke(env, class, |env, class| {
        init(env, class, &app);
        #[cfg(feature = "network")]
        net::init_trust(env, app).map_err(|e| e.to_string())?;
        drop(PAGE.take());
        crate::memory::reset();
        take_messages();
        let page = Page::open(
            window(env, &surface)?,
            Viewport::new(w, h, scale)?,
            &boot.try_to_string(env).map_err(|e| e.to_string())?,
            script(env, &runtime)?,
            script(env, &ui)?,
            bytes(env, &pak)?,
            script(env, &game)?,
        )?;
        PAGE.set(Some(page));
        Ok(())
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_attach<'j>(
    env: EnvUnowned<'j>,
    class: JClass<'j>,
    surface: JObject<'j>,
    w: i32,
    h: i32,
    scale: f32,
) -> JString<'j> {
    invoke(env, class, |env, _| {
        operate(|page| page.attach(window(env, &surface)?, Viewport::new(w, h, scale)?))
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_resize<'j>(
    env: EnvUnowned<'j>,
    class: JClass<'j>,
    surface: JObject<'j>,
    w: i32,
    h: i32,
    scale: f32,
) -> JString<'j> {
    invoke(env, class, |env, _| {
        operate(|page| page.resize(window(env, &surface)?, Viewport::new(w, h, scale)?))
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_event<'j>(
    env: EnvUnowned<'j>,
    class: JClass<'j>,
    json: JString<'j>,
    data: JByteArray<'j>,
) -> JString<'j> {
    invoke(env, class, |env, _| {
        operate(|page| {
            trace::stage("event");
            let payload = if data.is_null() {
                None
            } else {
                Some(bytes(env, &data)?)
            };
            crate::memory::arrived(payload.as_ref().map_or(0, Vec::len));
            dispatch(
                page.guest.ctx()?,
                &json.try_to_string(env).map_err(|e| e.to_string())?,
                payload,
            )?;
            let _ = drain_completions(page.guest.ctx()?)?;
            Ok(())
        })
    })
}

/// A fetch reply whose body is a file on disk (a GitHub project's verified package file, Projects.java) or a part of
/// one (a packaged game's, in its APK; a negative length goes to the end):
/// mapped here, so a 166 MiB scene block never passes through the Java heap (memory.rs).
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_eventFile<'j>(
    env: EnvUnowned<'j>,
    class: JClass<'j>,
    json: JString<'j>,
    path: JString<'j>,
    offset: i64,
    length: i64,
) -> JString<'j> {
    invoke(env, class, |env, _| {
        operate(|page| {
            trace::stage("event");
            let path = path.try_to_string(env).map_err(|e| e.to_string())?;
            let c = page.guest.ctx()?;
            let body = crate::memory::file(c, &path, offset.max(0) as u64, u64::try_from(length).ok()).map_err(|e| format!("Package file unreadable: {e}"))?;
            dispatch_value(c, &json.try_to_string(env).map_err(|e| e.to_string())?, body)?;
            let _ = drain_completions(page.guest.ctx()?)?;
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_eval<'j>(
    env: EnvUnowned<'j>,
    class: JClass<'j>,
    code: JByteArray<'j>,
    url: JString<'j>,
) -> JString<'j> {
    invoke(env, class, |env, _| {
        operate(|page| {
            trace::stage("eval");
            page.guest.eval(
                &script(env, &code)?,
                &url.try_to_string(env).map_err(|e| e.to_string())?,
            )?;
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_frame<'j>(
    env: EnvUnowned<'j>,
    class: JClass<'j>,
    vsync: i64,
    desired_ns: i64,
    stats: JLongArray<'j>,
) -> JString<'j> {
    invoke(env, class, |env, _| {
        operate(|page| {
            let values = page.frame(vsync, desired_ns)?;
            crate::memory::frame(page.guest.ctx()?);
            if !stats.is_null() {
                let len = stats.len(env).map_err(|e| e.to_string())?.min(values.len());
                stats
                    .set_region(env, 0, &values[..len])
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_detach(mut env: EnvUnowned, _: JClass) {
    env.with_env(|_| -> jni::errors::Result<()> {
        PAGE.with_borrow_mut(|slot| {
            if let Some(page) = slot {
                page.detach();
                trace::stage("");
            }
        });
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_drain<'j>(
    env: EnvUnowned<'j>,
    class: JClass<'j>,
) -> JString<'j> {
    invoke(env, class, |_, _| {
        operate(|page| {
            let _ = drain_completions(page.guest.ctx()?)?;
            Ok(())
        })
    })
}

/// The socket that hears of every frame, or a negative number (GpuClock.java). Any thread.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_clock(_: EnvUnowned, _: JClass, socket: i32) {
    crate::clock::tell(socket);
}

/// Runs in the process of GpuClock.java until the page is gone.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_holdClock(_: EnvUnowned, _: JClass, socket: i32) {
    log_to_android();
    crate::clock::hold(socket);
}

/// Android is short of memory. Any thread; the page tidies up after its next frame.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_shortage(_: EnvUnowned, _: JClass) {
    crate::memory::SHORT.store(true, std::sync::atomic::Ordering::Relaxed);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_brotli<'j>(
    mut env: EnvUnowned<'j>,
    _: JClass<'j>,
    input: JByteArray<'j>,
    max_bytes: i32,
) -> JByteArray<'j> {
    env.with_env(|env| -> jni::errors::Result<_> {
        if input.is_null() || max_bytes <= 0 {
            return Ok(JByteArray::default());
        }
        let Ok(compressed) = env.convert_byte_array(&input) else {
            return Ok(JByteArray::default());
        };
        match net::brotli_decompress(&compressed, max_bytes as usize) {
            Ok(decoded) => env.byte_array_from_slice(&decoded),
            Err(_) => Ok(JByteArray::default()),
        }
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// Decodes a Brotli file into another, streaming (Projects.java downloads a package's files compressed). Returns
/// null, or what went wrong. Any thread; it touches no page.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_brotliFile<'j>(
    mut env: EnvUnowned<'j>,
    _: JClass<'j>,
    src: JString<'j>,
    dst: JString<'j>,
    max_bytes: i64,
) -> JString<'j> {
    env.with_env(|env| -> jni::errors::Result<_> {
        let run = || -> Result<(), String> {
            let src = src.try_to_string(env).map_err(|e| e.to_string())?;
            let dst = dst.try_to_string(env).map_err(|e| e.to_string())?;
            let input = std::io::BufReader::with_capacity(1 << 20, std::fs::File::open(&src).map_err(|e| e.to_string())?);
            let output = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&dst).map_err(|e| e.to_string())?);
            net::brotli_decompress_stream(input, output, max_bytes.max(0) as u64).map(|_| ())
        };
        match run() {
            Ok(()) => Ok(JString::default()),
            Err(e) => JString::from_str(env, e),
        }
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_threert_play_NativeHost_stop(mut env: EnvUnowned, _: JClass) {
    env.with_env(|_| -> jni::errors::Result<()> {
        drop(PAGE.take());
        saves::flush();
        crate::memory::reset();
        take_messages();
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
