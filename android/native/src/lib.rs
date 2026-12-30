//! One Android render thread drives the window, JavaScriptCore, WebGPU and UI.
//! NativeHost in Java serializes all JNI calls. A page can outlive its Surface;
//! renderer resources are retired before the corresponding JS context is dropped.
use jsc::{Ctx, Value};
#[cfg(not(feature = "tsn"))]
use pocket_host::HostConfig;
use pocket_host::UiHost;
use std::cell::{Cell, RefCell};
use std::path::Path;

#[cfg(any(target_os = "android", target_os = "ios", target_os = "macos", windows, test))]
mod acquire;
#[cfg(any(target_os = "android", test))]
mod present;
#[cfg(target_os = "android")]
mod android;
// The same page in the iOS shell (ios/README.md) and the desktop clients for macOS and Windows
// (macos/README.md, windows/README.md): one C ABI, named for the first of them.
#[cfg(any(target_os = "ios", target_os = "macos", windows))]
mod ios;
#[cfg(windows)]
mod win;
#[cfg(any(target_os = "android", test))]
mod cache;
#[cfg(any(target_os = "android", test))]
mod boundary;
#[cfg(target_os = "android")]
mod clock;
#[cfg(target_os = "android")]
#[cfg(any(target_os = "android", test))]
mod cores;
mod decode_pool;
mod page_data;
mod stats;
#[cfg(target_os = "android")]
mod jsc_android;
mod mesh;
mod lod;
#[cfg(any(target_os = "android", test))]
mod keeper;
#[cfg(target_os = "android")]
mod memory;
#[cfg(all(target_os = "android", target_arch = "aarch64", feature = "stall-stack"))]
mod stall_stack;
#[cfg(target_os = "android")]
mod streams;
#[cfg(target_os = "android")]
mod surface;
#[cfg(target_os = "android")]
mod trace;
mod worker;

#[derive(Clone, Copy, Debug)]
struct Viewport {
    physical: [u32; 2],
    scale: f32,
}

impl Viewport {
    fn new(w: i32, h: i32, scale: f32) -> Result<Self, String> {
        if !(1..=16384).contains(&w)
            || !(1..=16384).contains(&h)
            || !scale.is_finite()
            || !(0.125..=16.0).contains(&scale)
        {
            return Err(format!("Bad viewport {w}×{h} @ {scale}"));
        }
        Ok(Self {
            physical: [w as u32, h as u32],
            scale,
        })
    }

    fn logical(self) -> [u32; 2] {
        self.physical
            .map(|v| ((v as f32 / self.scale).round() as u32).max(1))
    }

    fn boot(self, mut boot: serde_json::Value) -> Result<serde_json::Value, String> {
        let map = boot.as_object_mut().ok_or("Expected boot object")?;
        let [w, h] = self.logical();
        map.insert("width".into(), w.into());
        map.insert("height".into(), h.into());
        map.insert("dpr".into(), self.scale.into());
        map.entry("url")
            .or_insert_with(|| "https://threert.local/".into());
        map.entry("languages")
            .or_insert_with(|| system::languages().into());
        map.entry("title").or_insert_with(|| "ThreeRT".into());
        if let Some(gpu) = webgpu::gpu()
            && let Some(dev) = map.get_mut("deviceProfile").and_then(|v| v.as_object_mut())
        {
            let info = gpu.adapter.get_info();
            dev.insert("gpuName".into(), info.name.into());
            dev.insert("gpuVendor".into(), info.vendor.into());
            dev.insert("gpuDevice".into(), info.device.into());
        }
        Ok(boot)
    }
}

// The library owns a display. A local scene uses the same PocketJS realm for
// its WebGPU canvas and its retained UI. No PocketJS host, text slots or UI
// pipeline are allocated for catalog games or the scene-only reference trial.
enum Guest {
    #[cfg_attr(feature = "tsn", allow(dead_code))]
    Ui { host: Box<UiHost>, overlay: bool },
    Script(jsc::Context),
}

impl Guest {
    fn new(
        view: Viewport,
        format: wgpu::TextureFormat,
        config: serde_json::Value,
        runtime: String,
        ui: &str,
        pak: &[u8],
    ) -> Result<Self, String> {
        let overlay = ui.is_empty()
            && match config["game"]["slug"].as_str() {
                // A local project or a packaged game (threert build): one realm
                // for its WebGPU canvas and its retained UI.
                Some("open") => true,
                // A ray traced one is a package and plays as in the library. The
                // UI is drawn on the page's thread, which then waits for the
                // render worker in every frame: 6 ms of 33.
                Some("app") => config["game"]["package"].is_null(),
                Some("showcase") => config["benchmark"] != true,
                _ => false,
            };
        if ui.is_empty() && !overlay {
            let cx = jsc::Context::new("ThreeRT");
            if let Err(e) = install(cx.ctx(), &config, &runtime) {
                rt::reset_page();
                return Err(e);
            }
            return Ok(Self::Script(cx));
        }
        // PocketJS brings JavaScriptCore with it.
        #[cfg(feature = "tsn")]
        {
            let _ = (format, pak);
            Err("A page compiled ahead of time has no PocketJS UI: open the package itself".into())
        }
        #[cfg(not(feature = "tsn"))]
        Self::with_ui(view, format, config, runtime, ui, pak, overlay)
    }

    #[cfg(not(feature = "tsn"))]
    fn with_ui(
        view: Viewport,
        format: wgpu::TextureFormat,
        config: serde_json::Value,
        runtime: String,
        ui: &str,
        pak: &[u8],
        overlay: bool,
    ) -> Result<Self, String> {
        let settings = HostConfig {
            host_id: "android".into(),
            logical: view.logical(),
            scale: view.scale,
            format,
            slots: pocket_host::android_launcher_slots(),
        };
        let gpu = webgpu::gpu().ok_or("GPU not initialized")?;
        let mut host = UiHost::new(&gpu.device, &gpu.queue, settings, move |c| {
            let result = install(c, &config, &runtime);
            // JscGuest can discard its context on setup failure. Release
            // protected callbacks and GPU state before then.
            if let Err(ref e) = result {
                log::error!("runtime setup: {e}");
                rt::reset_page();
            }
            result
        })?;
        let bundle = if overlay { include_str!("overlay.js") } else { ui };
        if let Err(e) = host.boot("threert", bundle, pak) {
            rt::reset_page();
            return Err(e);
        }
        Ok(Self::Ui { host: Box::new(host), overlay })
    }

    fn ctx(&self) -> Result<Ctx, String> {
        match self {
            Self::Script(cx) => Ok(cx.ctx()),
            #[cfg(not(feature = "tsn"))]
            Self::Ui { host, .. } => host.realm().ctx().ok_or_else(|| "PocketJS lost context".into()),
            #[cfg(feature = "tsn")]
            Self::Ui { .. } => Err("no PocketJS in this build".into()),
        }
    }

    fn eval(&self, source: &str, url: &str) -> Result<(), String> {
        let c = self.ctx()?;
        if matches!(url, "project.js" | "game.js") && matches!(self, Self::Ui { overlay: true, .. }) {
            // Keep a project's local function frame() separate from the optional
            // globalThis.frame callback that PocketJS calls once per guest turn.
            c.eval(&format!("(function(){{{source}\n}}).call(globalThis)"), url)?;
        } else {
            c.eval(source, url)?;
        }
        Ok(())
    }

    fn advance_ui(&mut self) -> Result<(), String> {
        if let Self::Ui { host, .. } = self {
            #[cfg(target_os = "android")]
            trace::stage("ui");
            host.advance()?;
        }
        Ok(())
    }

    fn presentation(&mut self, drew: bool) -> Option<&mut UiHost> {
        // A fresh swapchain image has undefined contents. Keep the previous
        // scene visible while idle, and repaint the overlay on every 3D draw.
        match self {
            Self::Ui { host, overlay } if drew || (!*overlay && host.changed()) => Some(host),
            _ => None,
        }
    }
}

// The bridge queues messages until JS hands control back. Java may navigate
// from a callback without invalidating a live JS stack.
thread_local! {
    static MESSAGES: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    static QUEUED_BYTES: Cell<usize> = const { Cell::new(0) };
    static PUMP_TIMERS: Cell<bool> = const { Cell::new(false) };
    static WAKE_AT: Cell<f64> = const { Cell::new(f64::INFINITY) };
    static FRAME: Cell<bool> = const { Cell::new(false) };
    /// Nobody can see the page: its timers and sounds go on, its animation frames wait, as in a browser's hidden tab.
    static COVERED: Cell<bool> = const { Cell::new(false) };
}

fn post(message: String) -> Result<(), String> {
    MESSAGES.with(|q| {
        let mut queue = q.borrow_mut();
        let bytes = QUEUED_BYTES.get().saturating_add(message.len());
        if queue.len() >= 2048 || bytes > 16 * 1024 * 1024 {
            return Err("Android bridge message limit reached".into());
        }
        QUEUED_BYTES.set(bytes);
        queue.push(message);
        Ok(())
    })
}

fn take_messages() -> Vec<String> {
    QUEUED_BYTES.set(0);
    MESSAGES.take()
}

fn install(c: Ctx, boot: &serde_json::Value, runtime: &str) -> Result<(), String> {
    rt::begin_page(c);
    WAKE_AT.set(f64::INFINITY);
    FRAME.set(false);
    let global = c.global();
    let native = c.object();
    let sys = c.object();
    global.set(c, "__native", native);
    // Cache, database and save directories belong to the host. Exclude
    // them from the JSON visible to the guest.
    let mut public_boot = boot.clone();
    if let Some(values) = public_boot.as_object_mut() {
        values.remove("cacheDir");
        values.remove("databaseDir");
        values.remove("saves");
    }
    global.set(c, "__boot", c.json(&public_boot.to_string()));
    native.set(c, "sys", sys);
    global.set(
        c,
        "__androidPost",
        c.function(|c, _, a| {
            post(a.first().ok_or("Expected bridge message")?.to_string(c))?;
            Ok(c.undefined())
        }),
    );

    let def = |name, f| sys.set(c, name, f);
    def("now", c.function(|c, _, _| Ok(c.num(rt::page_now()))));
    def(
        "wakeAt",
        c.function(|c, _, a| {
            let deadline = a.first().map(|d| d.to_num(c)).unwrap_or(f64::INFINITY);
            WAKE_AT.set(if deadline.is_nan() {
                f64::INFINITY
            } else {
                deadline
            });
            Ok(c.undefined())
        }),
    );
    def(
        "requestFrame",
        c.function(|c, _, _| {
            FRAME.set(true);
            Ok(c.undefined())
        }),
    );
    def(
        "log",
        c.function(|c, _, a| {
            let level = match a.first().map(|v| v.to_string(c)).as_deref() {
                Some("error") => log::Level::Error,
                Some("warn") => log::Level::Warn,
                Some("debug") => log::Level::Debug,
                _ => log::Level::Info,
            };
            if let Some(v) = a.get(1) {
                log::log!(level, "[js] {}", v.to_string(c));
            }
            Ok(c.undefined())
        }),
    );
    system::install(c, sys);
    // The game's localStorage. The shell says where its saves are and the name it knows this game by; a page never
    // supplies a path or a name. A launch without them (the library, a benchmark) keeps nothing.
    if let (Some(folder), Some(game)) = (boot["saves"]["folder"].as_str(), boot["saves"]["game"].as_str()) {
        saves::install(c, sys, saves::file(Path::new(folder), game));
    }
    def("resource", c.function(|c, _, _| Ok(c.null())));
    #[cfg(target_os = "android")]
    def(
        "collectGarbage",
        c.function(|c, _, _| {
            memory::collect(c);
            Ok(c.undefined())
        }),
    );
    for name in ["shell", "exit", "shot", "closeWindow"] {
        def(name, c.function(|c, _, _| Ok(c.undefined())));
    }
    // The modules of a page compiled ahead of time, by their text (android/runtime/modules.ts).
    #[cfg(feature = "tsn")]
    def(
        "compiled",
        c.function(|c, _, a| match a {
            [body, name, ..] => c.compiled(&body.to_string(c), &name.to_string(c)),
            _ => Err("TypeError: compiled(body, name)".into()),
        }),
    );
    page_data::install(c, sys, boot);
    canvas2d::install(c, native);
    net::install(c, native);
    audio::install(c, native);
    mesh::install(c, native);
    lod::install(c, native, boot);
    stats::begin(boot);
    stats::install(c, native);
    let tuned = boot["tune"] != "stock";
    PUMP_TIMERS.set(tuned);
    if tuned {
        decode_pool::install();
    }
    let fast = webgpu::install_with_tuning(c, native, tuned);
    if tuned {
        let aniso = boot["deviceProfile"]["anisotropyCap"]
            .as_u64()
            .unwrap_or_else(|| {
                match boot["preset"].as_str() {
                    Some("original" | "ultra" | "high") => 8,
                    _ => 2,
                }
            }) as u16;
        webgpu::set_anisotropy_cap(aniso);
    }
    // A frame with thousands of commands overlaps their encoding with its scripts.
    webgpu::set_threaded(boot["renderWorker"].as_bool().unwrap_or(false));
    raster::install(c, native);
    log::info!("WebGPU tuning {tuned}, calibrated JSC numbers {fast}");
    #[cfg(target_os = "android")]
    jsc_android::prepare(c)?;
    c.eval(runtime, "threert-runtime.js")
        .map_err(|e| format!("Runtime: {e}"))?;
    worker::install(c, native)?;
    call(c, "boot", &[])
}

fn call(c: Ctx, name: &str, args: &[Value]) -> Result<(), String> {
    let object = c.global().get(c, "__rt");
    if !object.is_object(c) {
        return Err("No ThreeRT runtime installed".into());
    }
    let function = object.get(c, name);
    if !function.is_function(c) {
        return Err(format!("Missing __rt.{name}"));
    }
    c.call(function, Some(object), args)
        .map(|_| ())
        .map_err(|e| format!("__rt.{name}: {e}"))
}

fn binary(c: Ctx, data: Vec<u8>) -> Value {
    if data.is_empty() {
        c.typed_array(jsc::TypedArrayType::Uint8, 0, &[]).get(c, "buffer")
    } else {
        c.array_buffer(data)
    }
}

fn dispatch(c: Ctx, json: &str, data: Option<Vec<u8>>) -> Result<(), String> {
    let body = match data {
        None => c.null(),
        Some(b) => binary(c, b),
    };
    dispatch_value(c, json, body)
}

fn dispatch_value(c: Ctx, json: &str, body: Value) -> Result<(), String> {
    let f = c.global().get(c, "__androidEvent");
    if !f.is_function(c) {
        return Err("Guest did not install __androidEvent".into());
    }
    let event = c.json(json);
    if event.is_undefined(c) {
        return Err("Malformed JSON in Android input".into());
    }
    c.call(f, None, &[event, body]).map(|_| ())
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn drain_completions(c: Ctx) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    trace::stage("completions");
    let ran = rt::drain();
    if ran > 0 {
        let now = rt::page_now();
        if WAKE_AT.get() <= now + 0.5 {
            #[cfg(target_os = "android")]
            trace::stage("timers");
            let mut turn = now;
            for _ in 0..8 {
                WAKE_AT.set(f64::INFINITY);
                rt::run_timers(c, turn)?;
                if !PUMP_TIMERS.get() || !WAKE_AT.get().is_finite() { break; }
                turn = rt::page_now();
                if turn - now >= 1.5 || WAKE_AT.get() > turn { break; }
            }
        }
    }
    Ok(FRAME.get() || WAKE_AT.get().is_finite())
}

/// How long the page can be left alone, in milliseconds: 0 when it asked for a frame or has something to finish,
/// infinity when nothing is planned and only an event or the waker (`rt::set_waker`) can bring something.
#[cfg_attr(target_os = "android", allow(dead_code))]
fn rest() -> f64 {
    if (FRAME.get() && !COVERED.get()) || rt::queued() || webgpu::pending_window_frame() || webgpu::waiting() {
        return 0.0;
    }
    (WAKE_AT.get() - rt::page_now()).max(0.0)
}

fn advance(c: Ctx, timestamp: f64) -> Result<(), String> {
    #[cfg(target_os = "android")]
    trace::stage("completions");
    rt::drain();
    let now = rt::page_now();
    if WAKE_AT.get() <= now + 0.5 {
        #[cfg(target_os = "android")]
        trace::stage("timers");
        // Loading tasks often yield with setTimeout(0). Wake due tasks in
        // separate JS turns, draining microtasks in between. Limit both work
        // and time so a self-rescheduling timer cannot starve input or paint.
        let mut turn = now;
        for _ in 0..16 {
            WAKE_AT.set(f64::INFINITY);
            rt::run_timers(c, turn)?;
            if !PUMP_TIMERS.get() || !WAKE_AT.get().is_finite() { break; }
            turn = rt::page_now();
            if turn - now >= 2.0 || WAKE_AT.get() > turn { break; }
        }
    }
    if !COVERED.get() && FRAME.replace(false) {
        #[cfg(target_os = "android")]
        trace::stage("requestAnimationFrame");
        call(c, "frame", &[c.num(timestamp)])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) static JS_THREAD: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn gpu_options() -> webgpu::GpuOptions {
        webgpu::GpuOptions {
            extra_features: wgpu::Features::TIMESTAMP_QUERY | wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS,
            ..Default::default()
        }
    }

    #[test]
    fn a_page_says_how_long_it_can_be_left_alone() {
        let _guard = JS_THREAD.lock().unwrap();
        let cx = jsc::Context::new("rest");
        let c = cx.ctx();
        install(c, &serde_json::json!({}), "globalThis.__rt={boot(){},timers(){},frame(){}}").unwrap();
        assert_eq!(rest(), f64::INFINITY);
        c.eval("__native.sys.wakeAt(__native.sys.now()+5000)", "timer.js").unwrap();
        assert!((4000.0..=5000.0).contains(&rest()), "{}", rest());
        c.eval("__native.sys.requestFrame()", "frame.js").unwrap();
        assert_eq!(rest(), 0.0);
        advance(c, 1.0).unwrap();
        assert!(rest() > 4000.0);
        rt::post(|| {});
        assert_eq!(rest(), 0.0);
        advance(c, 2.0).unwrap();
        c.eval("__native.sys.wakeAt(Infinity)", "never.js").unwrap();
        assert_eq!(rest(), f64::INFINITY);
        // Out of sight, a frame waits without anybody being kept awake for it.
        COVERED.set(true);
        c.eval("frames=0; __rt.frame=()=>{frames++}; __native.sys.requestFrame()", "covered.js").unwrap();
        assert_eq!(rest(), f64::INFINITY);
        advance(c, 3.0).unwrap();
        assert_eq!(c.eval("String(frames)", "count.js").unwrap().to_string(c), "0");
        COVERED.set(false);
        assert_eq!(rest(), 0.0);
        advance(c, 4.0).unwrap();
        assert_eq!(c.eval("String(frames)", "count.js").unwrap().to_string(c), "1");
        rt::reset_page();
    }

    #[test]
    fn gpu_profiles_sampled_render_passes_with_their_attachments() {
        let _guard = JS_THREAD.lock().unwrap();
        if webgpu::init(&gpu_options()).is_err() || !webgpu::timing::enable_with_passes(64, true) {
            eprintln!("GPU timestamps unavailable on this adapter");
            return;
        }
        let cx = jsc::Context::new("profile");
        let c = cx.ctx();
        install(
            c,
            &serde_json::json!({}),
            r#"
            globalThis.__rt = {boot() {}};
            const gpu = __native.gpu;
            const tex = gpu.createTexture(JSON.stringify({
                size:[128,64], format:'rgba8unorm', mipLevelCount:2, usage:16
            }));
            const view = gpu.createView(tex, '{"baseMipLevel":1}');
            const pass = [1,1, view,0,1,1, 0,0,0,0, 0,0,0,-1,-1,3];
            function record(n) {
                const words = new Uint32Array(Array(n).fill(pass).flat());
                gpu.submit([gpu.finish(words, words.length)], 1);
            }
        "#,
        )
        .unwrap();
        for n in [1, 48, 2] {
            webgpu::take_stats();
            webgpu::timing::request(n);
            if n == 2 {
                c.eval("record(1); gpu.workDone(); record(1);", "render.js")
                    .unwrap();
            } else {
                c.eval(&format!("record({n})"), "render.js").unwrap();
            }
            webgpu::end_window_frame();
            webgpu::wait_idle();
            assert!(webgpu::gpu::take_uncaptured().is_empty());
            let sample = webgpu::timing::take_with_passes()
                .or_else(|| {
                    webgpu::wait_idle();
                    webgpu::timing::take_with_passes()
                })
                .expect("GPU timing readback");
            if webgpu::adapter().get_info().backend == wgpu::Backend::Metal {
                assert_eq!(sample.ns, None);
            }
            assert!(
                sample
                    .passes
                    .iter()
                    .any(|p| p["ns"].as_u64().is_some_and(|n| n > 0))
            );
            assert_eq!(sample.token, n);
            assert_eq!(sample.batches, if n == 2 { 2 } else { 1 });
            // These fixtures fit the current profiler. Verify all attachments,
            // including passes beyond the old forty-entry limit.
            assert_eq!(sample.passes.len(), n as usize);
            for p in sample.passes {
                assert_eq!(p["draws"], 0);
                let color = &p["colors"][0];
                assert_eq!(color["format"], "rgba8unorm");
                assert_eq!(color["width"], 64);
                assert_eq!(color["height"], 32);
                assert_eq!(color["load"], "clear");
                assert_eq!(color["store"], "discard");
            }
        }
        rt::reset_page();
    }

    #[test]
    fn a_game_reads_what_it_kept_and_no_other_game_does() {
        let _guard = JS_THREAD.lock().unwrap();
        let folder = std::env::temp_dir().join(format!("threert-page-saves-{}", std::process::id()));
        let visit = |saves: serde_json::Value, code: &str| {
            let cx = jsc::Context::new("saves");
            let boot = serde_json::json!({ "saves": saves });
            install(cx.ctx(), &boot, "globalThis.__rt = {boot() {}}; if ('saves' in __boot) throw Error('Path exposed');").unwrap();
            cx.ctx().eval(code, "game.js").unwrap();
            rt::reset_page();
        };
        let of = |game| serde_json::json!({ "folder": folder, "game": game });
        visit(of("one"), "if (__native.sys.storageGet() !== null) throw Error(); __native.sys.storageSet('{\"a\":\"1\"}');");
        visit(of("one"), "if (__native.sys.storageGet() !== '{\"a\":\"1\"}') throw Error();");
        visit(of("two"), "if (__native.sys.storageGet() !== null) throw Error();");
        visit(serde_json::Value::Null, "if (__native.sys.storageSet) throw Error();");
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn viewport_owns_dimensions_while_preserving_boot_data() {
        let v = Viewport::new(1920, 1080, 2.0).unwrap();
        let b = v
            .boot(serde_json::json!({"width":10,"tag":"test","dpr":0}))
            .unwrap();
        assert_eq!(b["width"], 960);
        assert_eq!(b["height"], 540);
        assert_eq!(b["dpr"], 2.0);
        assert_eq!(b["tag"], "test");
        assert!(Viewport::new(1, 1, f32::NAN).is_err());
        assert!(Viewport::new(0, 1080, 2.0).is_err());
        assert!(v.boot(serde_json::json!([])).is_err());
    }

    #[test]
    fn typed_array_callbacks_survive_collection_and_nonzero_offsets() {
        // Exercise the JS -> native -> JS allocation path, including lazy
        // backing stores. The Android JSLock wrappers are specific to this
        // callback boundary. A top-level C API allocation cannot test it.
        let _guard = JS_THREAD.lock().unwrap();
        let cx = jsc::Context::new("array-callback");
        let c = cx.ctx();
        let callback = c.function(|c, _, args| {
            let [view, source] = args else {
                return Err("missing array inputs".into());
            };
            if view.typed_kind(c) != jsc::TypedArrayType::Uint32 {
                return Err("expected Uint32Array".into());
            }
            let data = view.bytes(c).ok_or("missing view")?.to_vec();
            let backing = source.bytes(c).ok_or("missing backing")?;
            if backing.get(4..) != Some(data.as_slice()) {
                return Err("offset mismatch".into());
            }
            let output = c.object();
            output.set(c, "view", c.typed_array(jsc::TypedArrayType::Uint32, data.len() / 4, &data));
            output.set(c, "source", c.array_buffer(data));
            Ok(output)
        });
        c.global().set(c, "copyView", callback);
        for _ in 0..4 {
            c.eval(
                r#"
                for (let i = 0; i < 96; ++i) {
                    const a = new Uint32Array(i % 2 ? 32769 : 4);
                    a[0] = 0xfedcba98;
                    a[1] = i;
                    a[a.length - 1] = ~i;
                    const r = copyView(a.subarray(1), a.buffer);
                    const b = new Uint32Array(r.source);
                    if (r.view.length !== a.length - 1 || b.length !== r.view.length ||
                        r.view[0] !== i || b[0] !== i || r.view[b.length - 1] !== (~i >>> 0) ||
                        b[b.length - 1] !== (~i >>> 0)) throw Error('array copy mismatch');
                }
                "#,
                "array-callback.js",
            )
            .unwrap();
            c.gc();
        }
    }

    #[test]
    fn bridge_delivers_binary_buffers_and_orders_timers_before_animation() {
        let _guard = JS_THREAD.lock().unwrap();
        let cx = jsc::Context::new("bridge");
        let c = cx.ctx();
        let boot = Viewport::new(1280, 720, 1.0)
            .unwrap()
            .boot(serde_json::json!({"cacheDir":"/private/code_cache","databaseDir":"/private/data"}))
            .unwrap();
        install(
            c,
            &boot,
            r#"
          if ('cacheDir' in __boot || 'databaseDir' in __boot) throw Error('Private path exposed');
          if ('readDatabase' in __native.sys) throw Error('Database exposed without a page');
          globalThis.__rt = {
            boot() { __native.sys.wakeAt(0); },
            timers() { __androidPost('timer'); __native.sys.requestFrame(); },
            frame(t) { __androidPost(String(t)); }
          };
          globalThis.__androidEvent = (e,data) => __androidPost(e.name + ':' + new Uint8Array(data)[1]);
        "#,
        )
        .unwrap();
        dispatch(c, r#"{"name":"test"}"#, Some(vec![1, 77, 2])).unwrap();
        assert!(dispatch(c, "[", None).is_err());
        advance(c, 22.0).unwrap();
        advance(c, 33.0).unwrap();
        assert_eq!(take_messages(), ["test:77", "timer", "22"]);
        rt::reset_page();
    }

    #[test]
    fn bridge_limits_a_burst_and_resets_budget_after_draining() {
        for _ in 0..2048 {
            post("x".into()).unwrap();
        }
        assert!(post("over".into()).is_err());
        assert_eq!(take_messages().len(), 2048);
        assert_eq!(QUEUED_BYTES.get(), 0);
        post("next".into()).unwrap();
        assert_eq!(take_messages(), ["next"]);
    }

    #[test]
    fn gpu_attribute_history_survives_interleaved_copies_and_clears() {
        let _guard = JS_THREAD.lock().unwrap();
        if webgpu::init(&gpu_options()).is_err() {
            return;
        }
        for mode in ["stock", "tuned"] {
            let cx = jsc::Context::new("attributes");
            let c = cx.ctx();
            webgpu::take_stats();
            install(
                c,
                &serde_json::json!({"tune":mode}),
                r#"
                globalThis.__rt = {boot() {}};
                const gpu = __native.gpu;
                const v = gpu.createBuffer(512, 44, false, null);
                const src = gpu.createBuffer(512, 12, false, null);
                const out = gpu.createBuffer(512, 9, false, null);
                const tex = gpu.createTexture('{"size":[128,1],"usage":1,"format":"rgba8unorm"}');
                const data = new Uint8Array(512).fill(99);
                function write() { gpu.writeBuffer(v, 0, data, 0, data.length); }
                function submit(words) {
                    const stream = new Uint32Array(words);
                    gpu.submit([gpu.finish(stream, stream.length)], 1);
                }
                write(); submit([]);
                write(); submit([]); // identical, no upload
                data[217] = 1;
                write(); submit([]); // four changed bytes after alignment
                submit([8, v, 0, 512]); // clear
                write();
                submit([4, src, 0, v, 0, 512]); // copyBufferToBuffer
                write();
                submit([6, tex,0,0,0,0,0, v,0,512,1, 128,1,1]); // copyTextureToBuffer
                write();
                submit([4, v,0,out,0,512]);
                const token = gpu.mapAsync(out,1,0,512);
            "#,
            )
            .unwrap();
            webgpu::wait_idle();
            c.eval(
                r#"
                const result = gpu.poll();
                if (!result || result[0] !== token || result[1]) throw Error("map failed");
                const read = gpu.getMappedRange(out,0,512);
                if (read.join() !== data.join()) throw Error("stale attribute");
                gpu.unmap(out, null);
            "#,
                "read-attribute.js",
            )
            .unwrap();
            let stats = webgpu::take_stats();
            assert_eq!(stats.write_bytes, 512 * 6);
            assert_eq!(
                stats.upload_bytes,
                if mode == "stock" { 512 * 6 } else { 512 * 4 + 4 }
            );
            assert_eq!(stats.upload_ops, if mode == "stock" { 6 } else { 5 });
            assert!(webgpu::gpu::take_uncaptured().is_empty());
            rt::reset_page();
        }
    }

    #[test]
    fn gpu_map_observes_standalone_write_immediately() {
        let _guard = JS_THREAD.lock().unwrap();
        if webgpu::init(&gpu_options()).is_err() {
            return;
        }
        for mode in ["stock", "tuned"] {
            let cx = jsc::Context::new("map");
            let c = cx.ctx();
            install(
                c,
                &serde_json::json!({"tune":mode}),
                r#"
                globalThis.__rt = {boot() {}};
                const gpu = __native.gpu;
                const out = gpu.createBuffer(16, 9, false, null);
                const bytes = new Uint8Array([1,2,3,4,5,6,7,8]);
                gpu.writeBuffer(out, 0, bytes, 0, 8);
                gpu.writeBuffer(out, 8, bytes, 0, 8);
                const token = gpu.mapAsync(out, 1, 0, 16);
            "#,
            )
            .unwrap();
            webgpu::wait_idle();
            c.eval(
                r#"
                const result = gpu.poll();
                if (!result || result[0] !== token || result[1]) throw Error("map failed");
                const data = gpu.getMappedRange(out, 0, 16);
                if (data.join() !== "1,2,3,4,5,6,7,8,1,2,3,4,5,6,7,8")
                    throw Error("incorrect standalone upload: " + data.join());
                gpu.unmap(out, null);
            "#,
                "direct.js",
            )
            .unwrap();
            webgpu::take_stats();
            assert!(webgpu::gpu::take_uncaptured().is_empty());
            rt::reset_page();
        }
    }

    #[test]
    fn gpu_uploads_whole_buffers_and_nonzero_offset_views_in_both_modes() {
        let _guard = JS_THREAD.lock().unwrap();
        if let Err(e) = webgpu::init(&gpu_options()) {
            eprintln!("no GPU, skipping upload integration test: {e}");
            return;
        }
        for mode in ["stock", "tuned"] {
            let cx = jsc::Context::new("webgpu");
            let c = cx.ctx();
            install(
                c,
                &serde_json::json!({"tune":mode}),
                r#"
                globalThis.__rt = {boot() {}};
                const gpu = __native.gpu;
                const buffer = gpu.createBuffer(16, 12, false, null);
                const bytes = new Uint8Array([1,2,3,4,5,6,7,8]);
                gpu.writeBuffer(buffer, 0, bytes.buffer, 0, 8);
                gpu.writeBuffer(buffer, 8, bytes.subarray(4), 0, 4);
                gpu.writeBuffer(buffer, 8, bytes, 0, 4);
                gpu.writeBuffer(buffer, 12, bytes, 4, 4);
                const out = gpu.createBuffer(16, 9, false, null);
                const copy = new Uint32Array([4, buffer, 0, out, 0, 16]);
                gpu.submit([gpu.finish(copy, copy.length)], 1);
                const token = gpu.mapAsync(out, 1, 0, 16);
            "#,
            )
            .unwrap();
            webgpu::wait_idle();
            c.eval(
                r#"
                const result = gpu.poll();
                if (!result || result[0] !== token || result[1]) throw Error("map failed");
                const data = gpu.getMappedRange(out, 0, 16);
                if (data.join() !== "1,2,3,4,5,6,7,8,1,2,3,4,5,6,7,8")
                    throw Error("incorrect uploaded bytes: " + data.join());
                gpu.unmap(out, null);
                "#,
                "readback.js",
            )
            .unwrap();
            let stats = webgpu::take_stats();
            assert_eq!(stats.writes, 4);
            assert_eq!(stats.write_bytes, 20);
            webgpu::end_window_frame();
            assert!(webgpu::gpu::take_uncaptured().is_empty());
            rt::reset_page();
        }
    }

    fn wait_for_worker() -> Vec<String> {
        let start = std::time::Instant::now();
        while start.elapsed().as_secs() < 10 {
            rt::drain();
            let messages = take_messages();
            if !messages.is_empty() {
                return messages;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        panic!("worker did not respond");
    }

    #[test]
    fn classic_workers_copy_binary_views_and_isolate_globals() {
        let _guard = JS_THREAD.lock().unwrap();
        let cx = jsc::Context::new("workers");
        let c = cx.ctx();
        install(
            c,
            &serde_json::json!({}),
            r#"
            globalThis.__rt = {boot() {}};
            globalThis.console = {error: () => {}};
            globalThis.Blob = class Blob {
                constructor(parts){this.source = parts.join('');}
                text(){return Promise.resolve(this.source);}
            };
            globalThis.URL = class URL {};
            globalThis.EventTarget = class {
                addEventListener(name, fn){this[name] = fn;}
                _fire(e){this[e.type](e);}
            };
            globalThis.MessageEvent = globalThis.ErrorEvent = class {
                constructor(type, info){this.type=type; Object.assign(this, info);}
            };
        "#,
        )
        .unwrap();
        c.eval(
            r#"
            const url = URL.createObjectURL(new Blob([
              "onmessage = e => {const view = e.data.view; view[1] += 10; " +
              "setTimeout(() => postMessage({view, data: e.data, isolated: typeof __native, " +
              "same: e.data.cycle === e.data}), 2);};"
            ]));
            const w = new Worker(url);
            URL.revokeObjectURL(url);
            const src = new Uint16Array([1,2,3,4]);
            const data = {view: src.subarray(1,3), raw:src.buffer};
            data.cycle = data;
            w.onerror = e => __androidPost(e.message);
            w.onmessage = e => {
                const reply = e.data;
                __androidPost([reply.isolated, reply.same, reply.view[1], reply.view.byteOffset,
                    reply.view.buffer === reply.data.raw, src[2]].join());
                w.terminate();
            };
            w.postMessage(data);
            src[2] = 100;
        "#,
            "worker-test.js",
        )
        .unwrap();
        let messages = wait_for_worker();
        // A worker can finish before the owner handles its messages. Keep
        // those messages in order, then release the callback without waiting
        // for explicit terminate() or the page's next navigation.
        c.eval(
            r#"
              const closeUrl = URL.createObjectURL(new Blob([
                "postMessage('first');postMessage('last');" +
                "setTimeout(()=>{throw Error('timer after close')},0);close();"
              ]));
              const done = new Worker(closeUrl), received = [];
              URL.revokeObjectURL(closeUrl);
              done.onmessage = e => { received.push(e.data); done.postMessage('late'); };
              done.onerror = e => received.push('error');
            "#,
            "worker-close.js",
        )
        .unwrap();
        let start = std::time::Instant::now();
        while worker::port_count() > 0 && start.elapsed().as_secs() < 5 {
            rt::drain();
            std::thread::yield_now();
        }
        let remaining = worker::port_count();
        let delivered = c
            .eval("done.postMessage('ignored'); received.join()", "worker-finished.js")
            .unwrap()
            .to_string(c);
        rt::reset_page();
        assert_eq!(messages, ["undefined,true,13,2,true,100"]);
        assert_eq!(remaining, 0);
        assert_eq!(delivered, "first,last");
    }

    #[test]
    #[ignore = "requires built Android runtime.js and root node_modules/three"]
    fn draco_decoder_boots_in_a_worker_and_blob_textures_stay_local() {
        let _guard = JS_THREAD.lock().unwrap();
        let cx = jsc::Context::new("draco");
        let c = cx.ctx();
        let boot = Viewport::new(1280, 720, 1.0)
            .unwrap()
            .boot(serde_json::json!({}))
            .unwrap();
        let runtime = std::fs::read_to_string("../../out/android/assets/runtime.js").unwrap();
        install(c, &boot, &runtime).unwrap();
        let dir = std::path::Path::new("../../node_modules/three/examples/jsm/libs/draco/gltf");
        let wrapper = std::fs::read_to_string(dir.join("draco_wasm_wrapper.js")).unwrap();
        let wasm = std::fs::read(dir.join("draco_decoder.wasm")).unwrap();
        c.global().set(c, "wrapper", c.str(&wrapper));
        c.global().set(c, "wasm", c.array_buffer(wasm));
        c.eval(
            r#"
            const local = URL.createObjectURL(new Blob([new Uint8Array([1,2,3])]));
            fetch(local).then(r => r.arrayBuffer()).then(buf => {
                URL.revokeObjectURL(local);
                const src = wrapper + '\n' + [
                  'onmessage = e => DracoDecoderModule({',
                  ' wasmBinary:e.data.wasmBinary, onModuleLoaded: function(draco){',
                  ' const d = new draco.Decoder(); draco.destroy(d);',
                  ' postMessage({ready:true, value:e.data.bytes[2]});',
                  ' }});'
                ].join('\n');
                const url = URL.createObjectURL(new Blob([src]));
                const w = new Worker(url);
                URL.revokeObjectURL(url);
                w.onerror = e => __androidPost(e.message);
                w.onmessage = e => { __androidPost(JSON.stringify(e.data)); w.terminate(); };
                w.postMessage({wasmBinary:wasm,bytes:new Uint8Array(buf)});
            }).catch(e => __androidPost(String(e)));
        "#,
            "draco-loader.js",
        )
        .unwrap();
        let messages = wait_for_worker();
        assert_eq!(messages, [r#"{"ready":true,"value":3}"#]);
        // The development JSC build for some Android devices disables Wasm.
        // Exercise the pure JS decoder used by DRACOLoader on those devices.
        let decoder = std::fs::read_to_string(dir.join("draco_decoder.js")).unwrap();
        c.global().set(c, "decoder", c.str(&decoder));
        c.eval(
            r#"
            const source = 'globalThis.WebAssembly = undefined;\n' + decoder + '\n' +
              'onmessage = () => DracoDecoderModule({ onModuleLoaded: function(draco){' +
              ' const d = new draco.Decoder(); draco.destroy(d); postMessage("decoded"); }});';
            const decoderUrl = URL.createObjectURL(new Blob([source]));
            const worker = new Worker(decoderUrl);
            URL.revokeObjectURL(decoderUrl);
            worker.onerror = e => __androidPost(e.message);
            worker.onmessage = e => { __androidPost(e.data); worker.terminate(); };
            worker.postMessage(null);
        "#,
            "draco-fallback.js",
        )
        .unwrap();
        let messages = wait_for_worker();
        rt::reset_page();
        assert_eq!(messages, ["decoded"]);
    }

    #[test]
    #[ignore = "requires workspace node_modules with esbuild and three"]
    fn native_mesh_matches_three() {
        let _guard = JS_THREAD.lock().unwrap();
        let bundle = std::process::Command::new("../../node_modules/.bin/esbuild")
            .args(["tests/raycast.ts", "--bundle", "--format=iife", "--target=es2019"])
            .output()
            .unwrap();
        assert!(
            bundle.status.success(),
            "{}",
            String::from_utf8_lossy(&bundle.stderr)
        );
        let cx = jsc::Context::new("mesh");
        let c = cx.ctx();
        install(c, &serde_json::json!({}), "globalThis.__rt={boot(){}};").unwrap();
        let benchmark = std::env::var_os("THREERT_MEASURE_RAYS").is_some();
        if benchmark {
            c.eval("globalThis.__measureRays=true", "measure.js").unwrap();
        }
        let result = c.eval(&String::from_utf8(bundle.stdout).unwrap(), "raycast.js");
        let messages = take_messages();
        rt::reset_page();
        result.unwrap();
        assert_eq!(messages.len(), 2 + benchmark as usize);
        for message in messages.iter().skip(1) {
            eprintln!("Raycast stats {message}");
        }
    }

    #[test]
    fn surface_is_lazy_and_can_be_replaced_without_restarting_js() {
        use std::rc::Rc;
        let _guard = JS_THREAD.lock().unwrap();
        if let Err(e) = webgpu::init(&gpu_options()) {
            eprintln!("no GPU, skipping surface integration test: {e}");
            return;
        }
        let count = Rc::new(Cell::new(0usize));
        let acquisitions = count.clone();
        let format = wgpu::TextureFormat::Rgba8Unorm;
        let target = webgpu::Offscreen::new(8, 4, format);
        webgpu::set_window_surface((8, 4), (4.0, 2.0), format, move || {
            acquisitions.set(acquisitions.get() + 1);
            Ok(target.texture().clone())
        });
        let cx = jsc::Context::new("swapchain");
        let c = cx.ctx();
        install(
            c,
            &serde_json::json!({}),
            r#"
            globalThis.__rt = {boot() {}};
            const gpu = __native.gpu;
            if (gpu.windowInfo().join() !== "8,4,4,2") throw Error("bad viewport");
            if (gpu.preferredFormat() !== "rgba8unorm") throw Error("bad format");
            const canvas = gpu.windowCanvas();
            gpu.canvasConfigure(canvas, gpu.preferredFormat(), 17, false, "[]");
        "#,
        )
        .unwrap();
        assert_eq!(webgpu::window_canvas_size(), Some((8, 4)));
        assert!(!webgpu::end_window_frame().drew);
        assert_eq!(count.get(), 0);
        c.eval(
            "if (gpu.canvasTexture(canvas) !== gpu.canvasTexture(canvas)) throw Error('unstable image');",
            "frame.js",
        )
        .unwrap();
        let direct = webgpu::end_window_frame();
        assert!(direct.drew && !direct.blitted);
        assert_eq!(count.get(), 1);
        assert!(!webgpu::end_window_frame().drew);
        assert_eq!(count.get(), 1);
        webgpu::clear_window_target();
        c.eval(
            "if (gpu.windowInfo()[0]) throw Error('stale surface');",
            "suspend.js",
        )
        .unwrap();
        let target = webgpu::Offscreen::new(16, 8, format);
        webgpu::set_window_surface((16, 8), (8.0, 4.0), format, move || Ok(target.texture().clone()));
        c.eval("gpu.canvasTexture(canvas)", "resume.js").unwrap();
        let scaled = webgpu::end_window_frame();
        assert!(scaled.drew && scaled.blitted);
        c.eval(
            "gpu.canvasResize(canvas,16,8); gpu.canvasTexture(canvas)",
            "resize.js",
        )
        .unwrap();
        let resized = webgpu::end_window_frame();
        assert!(resized.drew && !resized.blitted);
        webgpu::clear_window_target();
        assert!(webgpu::gpu::take_uncaptured().is_empty());
        rt::reset_page();
    }
}

#[cfg(all(test, target_os = "macos"))]
mod desktop_test;

#[cfg(all(test, target_os = "macos"))]
mod overlay_test;

#[cfg(all(test, target_os = "macos"))]
mod raster_test;
