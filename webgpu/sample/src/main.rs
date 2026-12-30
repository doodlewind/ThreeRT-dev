//! Minimal native ThreeRT `--renderer webgpu` sample host:
//! JavaScriptCore realm + shared runtime services + Canvas 2D + native WebGPU (`navigator.gpu`),
//! with zero path-tracer crates linked.
//!
//! Usage:
//!   threert-webgpu-sample --runtime <runtime.js> --script <scene.js>
//!                         [--size 800x600@2] [--timeout 30] [--fps 60]
//!                         [--format bgra8unorm|rgba8unorm] [--shot <out.png>]
//!   threert-hybrid --offscreen-bench [--frames 660] [--script <scene.js>] [--size 1280x720]
//!   threert-hybrid [--window | --shot <out.png>] [--scene circuit|gallery|kaleido|studio|orrery]
//!                  [--mode raster|maps|shadows|ao|visibility|reflection|indirect|hybrid]
//!                  [--quality low|medium|high|ultra] [--render-scale <1/3..1>] [--target-fps N] [--max-render-pixels N]
//!                  [--shadow-ray-scale 0.5|1] [--diffuse-ray-scale 0.5|1] [--reflection-ray-scale 0.5|1]
//!                  [--ray-sampling sobol|adaptive] [--reflection-samples 0..64] [--sampling-counters]
//!                  [--reflection-mode hardware|screen-first|hit-reuse] [--reflection-counters]
//!                  [--upscaler auto|off|temporal|fsr|dlss|metalfx] [--denoiser off|spatial|temporal|dlss-rr|metalfx-denoised|oidn]
//!                  [--live] [--ray-scale 0.5|1] [--diffuse-bounces 1..4] [--shadow-lights 1..11] [--bounces 1..4] [--transparent-layers 1..16] [--transmission-crossings 1..16] [--polished] [--bench | --window-bench] [--frames 180] [--gpu-profile | --cpu-profile]
use std::cell::{Cell, RefCell};
use std::sync::Arc;
use std::time::{Duration, Instant};

use jsc::{Ctx, Value};
use threert_webgpu as webgpu;

#[cfg(feature = "hybrid")]
mod window;
#[cfg(feature = "hybrid")]
mod cpu;
#[cfg(feature = "hybrid")]
mod throughput;
#[cfg(all(windows, feature = "dlss"))]
mod test_job;

thread_local! {
    static WAKE_AT: Cell<f64> = const { Cell::new(f64::INFINITY) };
    static WANT_FRAME: Cell<bool> = const { Cell::new(false) };
    static EXIT: Cell<Option<i32>> = const { Cell::new(None) };
    static SHOT: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// The bundles that every page of this window runs. (Its workers run the runtime too.)
struct Code {
    runtime: Arc<str>,
    script: String,
}

/// One page: a script's world, and what the host gives it. A page that navigates is dropped, and another one opened.
struct Page {
    c: Ctx,
    sys: Value,
    #[cfg(feature = "hybrid")]
    asks: window::Requests,
    _cx: jsc::Context,
}

impl Page {
    /// `visit`: what the page before it in this window returned as it went.
    fn open(o: &Opts, code: &Code, size: (f64, f64), dpr: f64, visit: Option<&str>) -> Self {
        WAKE_AT.with(|w| w.set(f64::INFINITY));
        WANT_FRAME.with(|w| w.set(false));
        let cx = jsc::Context::new("threert-webgpu-sample");
        let c = cx.ctx();
        rt::begin_page(c);
        let native = c.object();
        c.global().set(c, "__native", native);
        let sys = c.object();
        native.set(c, "sys", sys);
        install_sys(c, sys);
        system::install(c, sys);
        #[cfg(feature = "hybrid")]
        {
            o.demo.install(c, sys);
            window::install_assets(c, sys, &o.script);
            window::install_scripts(c, sys);
            // A measurement starts the same every time.
            if !(o.demo.bench || o.demo.offscreen_bench) {
                window::install_saves(c, sys, &o.script);
            }
        }
        // (A test has no player to ask for these.)
        #[cfg(feature = "hybrid")]
        let asks = if o.demo.attended() { window::Requests::install(c, sys) } else { window::Requests::default() };
        canvas2d::install(c, native);
        #[cfg(feature = "audio")]
        threert_audio::install(c, native);
        #[cfg(feature = "net")]
        net::install(c, native);
        worker::install(c, native, Arc::new(worker_host(o, code)));
        webgpu::install(c, native);
        #[cfg(feature = "hybrid")]
        webgpu::install_streams(c, native, window::asset_dir(&o.script));
        #[cfg(feature = "hybrid")]
        if o.demo.cpu_profile {
            cpu::install(c);
        }
        let boot = c.json(&format!(
            r#"{{"platform":"{}","arch":"{}","url":"http://localhost/","width":{},"height":{},"dpr":{},"title":"ThreeRT WebGPU Sample"}}"#,
            std::env::consts::OS, std::env::consts::ARCH, size.0, size.1, dpr
        ));
        boot.set(c, "languages", c.array(&system::languages().iter().map(|l| c.str(l)).collect::<Vec<_>>()));
        if let Some(visit) = visit {
            boot.set(c, "visit", c.str(visit));
        }
        c.global().set(c, "__boot", boot);
        Self {
            c,
            sys,
            #[cfg(feature = "hybrid")]
            asks,
            _cx: cx,
        }
    }

    fn run(&self, o: &Opts, code: &Code) -> bool {
        for (name, source, url) in [("runtime", &*code.runtime, &o.runtime), ("script", &*code.script, &o.script)] {
            if let Err(e) = self.c.eval(source, url) {
                eprintln!("[js] {name}: {e}");
                return false;
            }
        }
        true
    }
}

/// What a page's workers have of this host: all but what is drawn, heard or pressed, and what the page alone keeps.
#[cfg_attr(not(feature = "hybrid"), allow(unused_variables))]
fn worker_host(o: &Opts, code: &Code) -> worker::Host {
    #[cfg(feature = "hybrid")]
    let script = o.script.clone();
    worker::Host {
        runtime: code.runtime.clone(),
        install: Box::new(move |c, native, sys| {
            install_log(c, sys);
            system::install(c, sys);
            #[cfg(feature = "hybrid")]
            window::install_assets(c, sys, &script);
            #[cfg(feature = "net")]
            net::install(c, native);
        }),
    }
}

impl Drop for Page {
    /// (What the host holds of the page goes before its world does.)
    fn drop(&mut self) {
        webgpu::clear_window_target();
        rt::reset_page();
    }
}

struct Opts {
    runtime: String,
    script: String,
    width: u32,
    height: u32,
    /// The page's pixel ratio, where the command line fixes it.
    dpr: Option<f64>,
    timeout: f64,
    fps: f64,
    format: wgpu::TextureFormat,
    shot: Option<String>,
    #[cfg(feature = "hybrid")]
    demo: window::Demo,
}

fn opts() -> Opts {
    let args: Vec<String> = std::env::args().collect();
    let get = |k: &str| args.iter().position(|x| x == k).and_then(|i| args.get(i + 1)).cloned();
    let size = get("--size").unwrap_or_else(|| if cfg!(feature = "hybrid") { "1280x800" } else { "800x600@2" }.into());
    #[cfg(feature = "hybrid")]
    let bundle = |name: &str| {
        let adjacent = std::env::current_exe().unwrap().with_file_name(name);
        if adjacent.is_file() { adjacent.to_string_lossy().into_owned() } else { format!("out/hybrid/{name}") }
    };
    #[cfg(not(feature = "hybrid"))]
    let bundle = |name: &str| format!("out/webgpu/{name}");
    let (wh, dpr) = size.split_once('@').map_or((size.as_str(), None), |(wh, dpr)| (wh, Some(dpr)));
    let (w, h) = wh.split_once('x').unwrap_or(("800", "600"));
    let dpr = dpr.map(|dpr| dpr.parse::<f64>().unwrap_or(1.0));
    if dpr.is_some_and(|dpr| !dpr.is_finite() || dpr <= 0.0) {
        eprintln!("--size requires a finite positive pixel ratio");
        std::process::exit(1);
    }
    Opts {
        runtime: get("--runtime").unwrap_or_else(|| bundle("runtime.js")),
        script: get("--script").unwrap_or_else(|| bundle("sample.js")),
        width: w.parse().unwrap_or(800),
        height: h.parse().unwrap_or(600),
        dpr,
        timeout: get("--timeout").and_then(|s| s.parse().ok()).unwrap_or(30.0),
        fps: get("--fps").and_then(|s| s.parse().ok()).unwrap_or(60.0),
        format: match get("--format").as_deref() {
            Some("rgba8unorm") => wgpu::TextureFormat::Rgba8Unorm,
            _ => wgpu::TextureFormat::Bgra8Unorm,
        },
        shot: get("--shot"),
        #[cfg(feature = "hybrid")]
        demo: window::Demo::parse(&args, get),
    }
}

#[cfg(feature = "v8")]
extern "C" fn now_fast(_recv: jsc::v8::Local<jsc::v8::Object>) -> f64 {
    rt::page_now()
}

#[cfg(feature = "v8")]
extern "C" fn request_frame_fast(_recv: jsc::v8::Local<jsc::v8::Object>) {
    WANT_FRAME.with(|w| w.set(true));
}

#[cfg(feature = "v8")]
const FAST_NOW: &[jsc::v8::fast_api::CFunction] = &[jsc::v8::fast_api::CFunction::new(
    now_fast as _,
    &jsc::v8::fast_api::CFunctionInfo::new(
        jsc::v8::fast_api::Type::Float64.as_info(),
        &[jsc::v8::fast_api::Type::V8Value.as_info()],
        jsc::v8::fast_api::Int64Representation::Number,
    ),
)];

#[cfg(feature = "v8")]
const FAST_REQUEST_FRAME: &[jsc::v8::fast_api::CFunction] = &[jsc::v8::fast_api::CFunction::new(
    request_frame_fast as _,
    &jsc::v8::fast_api::CFunctionInfo::new(
        jsc::v8::fast_api::Type::Void.as_info(),
        &[jsc::v8::fast_api::Type::V8Value.as_info()],
        jsc::v8::fast_api::Int64Representation::Number,
    ),
)];

fn install_sys(c: Ctx, sys: Value) {
    let def = |name: &str, f: Value| sys.set(c, name, f);
    #[cfg(feature = "hybrid")]
    if std::env::args().any(|arg| arg == "--analyze-all") {
        def("analyzeAll", c.num(1.0));
    }
    if std::env::args().any(|arg| arg == "--analyze") {
        def("analyze", c.num(1.0));
    }
    #[cfg(feature = "v8")]
    {
        if rt::call_trace().is_none() {
            def("now", c.fast_function(|c, _, _| Ok(c.num(rt::page_now())), FAST_NOW));
            def("requestFrame", c.fast_function(|c, _, _| {
                WANT_FRAME.with(|w| w.set(true));
                Ok(c.undefined())
            }, FAST_REQUEST_FRAME));
        } else {
            def("now", c.function(|c, _, _| Ok(c.num(rt::page_now()))));
            def("requestFrame", c.function(|c, _, _| {
                WANT_FRAME.with(|w| w.set(true));
                Ok(c.undefined())
            }));
        }
    }
    #[cfg(not(feature = "v8"))]
    {
        def("now", c.function(|c, _, _| Ok(c.num(rt::page_now()))));
        def("requestFrame", c.function(|c, _, _| {
            WANT_FRAME.with(|w| w.set(true));
            Ok(c.undefined())
        }));
    }
    def("wakeAt", c.function(|c, _, a| {
        let t = a.first().map(|v| v.to_num(c)).unwrap_or(f64::INFINITY);
        WAKE_AT.with(|w| w.set(if t.is_nan() { f64::INFINITY } else { t }));
        Ok(c.undefined())
    }));
    install_log(c, sys);
    def("exit", c.function(|c, _, a| {
        EXIT.with(|e| e.set(Some(a.first().map(|v| v.to_i32(c)).unwrap_or(0))));
        Ok(c.undefined())
    }));
    def("shot", c.function(|c, _, a| {
        let path = a.first().map(|v| v.to_string(c)).unwrap_or_else(|| "out/webgpu/sample.png".into());
        SHOT.with(|s| *s.borrow_mut() = Some(path));
        Ok(c.undefined())
    }));
    // Do not advertise a placeholder resource API. Applications that detect
    // its absence can load packaged URLs through the standard fetch path.
    def("shell", c.function(|c, _, _| Ok(c.undefined())));
    def("closeWindow", c.function(|c, _, _| {
        EXIT.with(|e| e.set(Some(e.get().unwrap_or(0))));
        Ok(c.undefined())
    }));
}

fn install_log(c: Ctx, sys: Value) {
    sys.set(c, "log", c.function(|c, _, a| {
        let level = a.first().map(|v| v.to_string(c)).unwrap_or_default();
        let msg = a.get(1).map(|v| v.to_string(c)).unwrap_or_default();
        eprintln!("[{level}] {msg}");
        Ok(c.undefined())
    }));
}

fn call_rt(c: Ctx, name: &str, now: f64) {
    let rtv = c.global().get(c, "__rt");
    if !rtv.is_object(c) {
        return;
    }
    let f = rtv.get(c, name);
    if f.is_function(c) {
        if let Err(e) = c.call(f, Some(rtv), &[c.num(now)]) {
            eprintln!("[js] __rt.{name}: {e}");
        }
    }
}

fn write_shot(off: &webgpu::Offscreen, path: &str, opaque: bool, w: u32, h: u32) -> bool {
    match off.read_rgba(opaque) {
        Ok(px) => {
            let png = canvas2d::encode_png(w, h, &px);
            if let Some(dir) = std::path::Path::new(path).parent() {
                if !dir.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(dir);
                }
            }
            match std::fs::write(path, png) {
                Ok(()) => {
                    eprintln!("[threert-webgpu-sample] wrote {path} ({w}x{h})");
                    true
                }
                Err(e) => {
                    eprintln!("[threert-webgpu-sample] write {path}: {e}");
                    false
                }
            }
        }
        Err(e) => {
            eprintln!("[threert-webgpu-sample] readback failed: {e}");
            false
        }
    }
}

/// How much a page may allocate before JavaScriptCore looks for what it dropped. By itself the engine waits for about as
/// much as is alive, and counts the buffers of a streamed world among that: gigabytes. It then collects seldom, and the
/// page stands still for two frames when it does. A sixteenth of the memory that is free, and no more than 384 MiB, is
/// twenty collections in a flight of 100 seconds over a city instead of two, each short enough for the display not to miss
/// a picture. JavaScriptCore reads its options from the environment, before its first context; whoever starts the program
/// can set another value there.
#[cfg(not(target_vendor = "apple"))]
fn collect_in_steps() {
    const NAME: &str = "JSC_gcMaxHeapSize";
    let step = system::memory::available().unwrap_or(0).div_euclid(16).min(384 << 20);
    if std::env::var_os(NAME).is_some() || step < 128 << 20 {
        return;
    }
    // Safety: no other thread runs yet.
    unsafe { std::env::set_var(NAME, step.to_string()) };
    // The C library has a copy of the environment from before.
    #[cfg(windows)]
    {
        unsafe extern "C" {
            fn _putenv_s(name: *const std::ffi::c_char, value: *const std::ffi::c_char) -> i32;
        }
        let text = |s: &str| std::ffi::CString::new(s).unwrap();
        unsafe { _putenv_s(text(NAME).as_ptr(), text(&step.to_string()).as_ptr()) };
    }
}

fn main() {
    #[cfg(not(target_vendor = "apple"))]
    collect_in_steps();
    jsc::limit_heap();
    let o = opts();
    let script = std::fs::read_to_string(&o.script).unwrap_or_else(|e| panic!("read {}: {e}", o.script));
    let gpu_options = webgpu::GpuOptions {
        #[cfg(feature = "dlss")]
        allow_dlss: o.demo.allow_dlss(&script),
        // The hybrid view retains several HDR and temporal images. Prefer
        // smaller allocation blocks for this host, including on resize.
        #[cfg(feature = "hybrid")]
        memory_hints: wgpu::MemoryHints::MemoryUsage,
        #[cfg(feature = "hybrid")]
        extra_features: (match std::env::var("THREERT_HWRT").as_deref() {
            Ok("0") => wgpu::Features::empty(),
            _ => webgpu::ray::FEATURES | wgpu::Features::TIMESTAMP_QUERY | wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS,
        }) | if o.demo.profile {
            wgpu::Features::TIMESTAMP_QUERY | wgpu::Features::TIMESTAMP_QUERY_INSIDE_ENCODERS
        } else { wgpu::Features::empty() },
        ..Default::default()
    };
    #[cfg(all(windows, feature = "dlss"))]
    if gpu_options.allow_dlss && o.demo.test_job {
        if let Err(e) = test_job::isolate() {
            eprintln!("[hybrid] cannot isolate test processes: {e}");
            std::process::exit(2);
        }
    }
    if let Err(e) = webgpu::init(&gpu_options) {
        eprintln!("[threert-webgpu-sample] GPU unavailable: {e}");
        std::process::exit(2);
    }
    #[cfg(feature = "hybrid")]
    {
        let info = webgpu::adapter().get_info();
        let features = webgpu::device().features();
        eprintln!("[hybrid] {} ({:?}), hardware ray queries: {}", info.name, info.backend,
            features.contains(webgpu::ray::FEATURES));
    }
    let runtime = std::fs::read_to_string(&o.runtime).unwrap_or_else(|e| panic!("read {}: {e}", o.runtime));

    let code = Code { runtime: runtime.into(), script };
    #[cfg(feature = "hybrid")]
    if o.demo.window {
        let code = window::run(&o, &code);
        saves::flush();
        #[cfg(feature = "net")]
        net::finish();
        std::process::exit(code);
    }

    let dpr = o.dpr.unwrap_or(1.0);
    let (lw, lh) = (o.width as f64, o.height as f64);
    let (pw, ph) = ((lw * dpr).round() as u32, (lh * dpr).round() as u32);
    let page = Page::open(&o, &code, (lw, lh), dpr, None);
    let (c, sys) = (page.c, page.sys);

    let off = webgpu::Offscreen::new(pw, ph, o.format);
    let mut last_opaque = true;
    // A native frame can contain multiple scene draws, auxiliary targets, or
    // just a post-processing quad. Count acquired canvas images, not calls
    // to a particular three.js method.
    let drawn = Cell::new(0u32);
    let mut shot_written = false;

    #[cfg(feature = "hybrid")]
    let pipelined = o.demo.offscreen_bench;
    #[cfg(not(feature = "hybrid"))]
    let pipelined = false;
    #[cfg(feature = "hybrid")]
    let mut throughput = pipelined.then(throughput::Throughput::default);
    let mut turn = |f: &mut dyn FnMut()| -> webgpu::WindowFrame {
        #[cfg(feature = "hybrid")]
        if let Some(bench) = &mut throughput {
            bench.before_turn();
        }
        webgpu::set_window_target(off.texture(), lw, lh);
        f();
        let fr = webgpu::end_window_frame();
        if fr.drew {
            last_opaque = fr.opaque;
            #[cfg(feature = "hybrid")]
            if let Some(bench) = &mut throughput {
                bench.submitted();
            }
            #[cfg(feature = "hybrid")]
            if let Some(dir) = &o.demo.sequence {
                if sys.get(c, "userEntry").to_i32(c) == 1 {
                    let path = format!("{dir}/{:05}.png", drawn.get());
                    if !write_shot(&off, &path, last_opaque, pw, ph) {
                        EXIT.with(|e| e.set(Some(1)));
                    }
                }
            }
            drawn.set(drawn.get() + 1);
        }
        if let Some(path) = SHOT.with(|s| s.borrow_mut().take()) {
            shot_written = write_shot(&off, &path, last_opaque, pw, ph);
            if !shot_written {
                EXIT.with(|e| e.set(Some(1)));
            }
        }
        fr
    };

    let mut eval_failed = false;
    turn(&mut || eval_failed = !page.run(&o, &code));
    if eval_failed {
        drop(page);
        std::process::exit(1);
    }

    #[cfg(feature = "hybrid")]
    // Raw canvas scripts can run an unbounded animation loop without setting
    // userEntry. Count actual canvas draws for offscreen throughput as well.
    let frame_limit = (pipelined || sys.get(c, "userEntry").to_i32(c) == 1)
        .then_some(o.demo.entry_frames);
    #[cfg(not(feature = "hybrid"))]
    let frame_limit: Option<u32> = None;
    let start = Instant::now();
    let frame_ms = if pipelined { 0.0 } else { 1000.0 / o.fps.max(1.0) };
    let mut next_frame = rt::page_now();
    let mut frames = 0u32;
    #[cfg(feature = "hybrid")]
    let (mut costs, mut gpu_costs, mut gpu_busy) = (Vec::new(), Vec::new(), None);
    #[cfg(feature = "hybrid")]
    if o.demo.profile {
        // Metal timestamps are full 64-bit device ticks; Vulkan reports its queue's valid bits.
        let timestamp_bits = match webgpu::timing::vulkan_timestamp_bits() {
            0 if cfg!(target_vendor = "apple") => 64,
            bits => bits,
        };
        if !webgpu::timing::enable_with_passes(timestamp_bits, true) {
            eprintln!("[hybrid] GPU profiling requires a Vulkan or Metal queue with timestamp support");
            std::process::exit(2);
        }
    }

    let code = loop {
        if let Some(code) = EXIT.with(|e| e.get()) {
            break code;
        }
        if frame_limit.is_some_and(|n| drawn.get() >= n) {
            break 0;
        }
        if start.elapsed().as_secs_f64() > o.timeout {
            eprintln!("[threert-webgpu-sample] timeout after {}s", o.timeout);
            break 3;
        }
        rt::drain();
        jsc::chores(c);
        let now = rt::page_now();
        if WAKE_AT.with(|w| w.get()) <= now + 0.5 {
            WAKE_AT.with(|w| w.set(f64::INFINITY));
            let timed = turn(&mut || rt::run_timers(c, now).unwrap_or_else(|e| eprintln!("[js] {e}")));
            if frame_limit.is_some() && timed.drew { continue; }
        }
        if WANT_FRAME.with(|w| w.get()) && now >= next_frame {
            WANT_FRAME.with(|w| w.set(false));
            next_frame = (next_frame + frame_ms).max(now);
            if frame_limit.is_some() {
                sys.set(c, "frameIndex", c.num(drawn.get() as f64));
            }
            #[cfg(feature = "hybrid")]
            if o.demo.profile {
                // Start a fresh frame before arming the queue timer. Its
                // partial-frame guard rejects a non-zero submission count.
                webgpu::take_stats();
                webgpu::timing::request(i64::from(frames));
            }
            #[cfg(feature = "hybrid")]
            if o.demo.cpu_profile {
                cpu::begin(c, sys);
            }
            #[cfg(feature = "hybrid")]
            let first_pipelines = (o.demo.bench && frames == 0).then(webgpu::stats);
            #[cfg(feature = "hybrid")]
            let frame_start = Instant::now();
            #[cfg(feature = "hybrid")]
            let mut callback = Duration::ZERO;
            let frame = turn(&mut || {
                #[cfg(feature = "hybrid")]
                let started = o.demo.cpu_profile.then(Instant::now);
                call_rt(c, "frame", now);
                #[cfg(feature = "hybrid")]
                if let Some(start) = started { callback = start.elapsed(); }
            });
            #[cfg(feature = "hybrid")]
            let cpu_end = o.demo.cpu_profile.then(|| frame_start.elapsed());
            if frame_limit.is_some() && !frame.drew { webgpu::poll(); continue; }
            frames += 1;
            if !pipelined {
                webgpu::wait_idle();
            }
            #[cfg(feature = "hybrid")]
            if o.demo.bench {
                let elapsed = frame_start.elapsed();
                costs.push(elapsed.as_micros());
                // The GPU is idle here, so what it has counted since the last frame is this one.
                if let Some(total) = webgpu::timing::busy_ns() {
                    if let Some(before) = gpu_busy.replace(total) {
                        gpu_costs.push((total - before) / 1000);
                    }
                }
                if let Some(before) = first_pipelines {
                    // How long the commands waited. Driver work deferred until submission is separate.
                    let after = webgpu::stats();
                    eprintln!(
                        "[first-pipelines] count={} create_us={}",
                        after.pipelines.saturating_sub(before.pipelines),
                        after.pipeline_ns.saturating_sub(before.pipeline_ns) / 1000,
                    );
                }
                if let Some(cpu_end) = cpu_end {
                    cpu::sample(c, sys, frames - 1, callback, cpu_end, elapsed);
                }
                if o.demo.profile {
                    if let Some(sample) = webgpu::timing::take_with_passes() {
                        // Standard error has no buffer: written piece by piece this takes longer than the frame.
                        let line = format!("[gpu-profile] {}\n", sample.as_json());
                        let _ = std::io::Write::write_all(&mut std::io::stderr(), line.as_bytes());
                    }
                }
            }
            continue;
        }
        if frame_limit.is_some() && webgpu::pending_window_frame() && !WANT_FRAME.with(|w| w.get()) {
            turn(&mut || {});
            continue;
        }
        webgpu::poll();
        let wake = WAKE_AT.with(|w| w.get()).min(if WANT_FRAME.with(|w| w.get()) { next_frame } else { f64::INFINITY });
        let sleep = (wake - rt::page_now()).clamp(0.0, 2.0);
        if sleep > 0.05 && webgpu::idle_until_callback(Duration::from_secs_f64(sleep / 1000.0)) {
            turn(&mut || call_rt(c, "gpu", rt::page_now()));
        }
    };

    #[cfg(feature = "hybrid")]
    if let Some(bench) = throughput {
        bench.finish();
    }
    #[cfg(feature = "hybrid")]
    if o.demo.bench {
        eprintln!("[frame-us] {costs:?}");
        if !gpu_costs.is_empty() {
            eprintln!("[gpu-us] {gpu_costs:?}");
        }
    }
    if let Some(out) = &o.shot {
        if !shot_written {
            if !write_shot(&off, out, last_opaque, pw, ph) {
                std::process::exit(1);
            }
        }
    }
    let frames = if frame_limit.is_some() { drawn.get() } else { frames };
    eprintln!(
        "[threert-webgpu-sample] frames={} elapsed={:.1}ms",
        frames,
        start.elapsed().as_secs_f64() * 1000.0
    );
    drop(page);
    #[cfg(feature = "hybrid")]
    saves::flush();
    std::process::exit(code);
}
