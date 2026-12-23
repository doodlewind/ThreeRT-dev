//! Native ThreeRT `--renderer path` Three.js host:
//! Runs unmodified vanilla Three.js scenes (`import * as THREE from "three"`) rendered by
//! `PathTracedRenderer` (`@threert/three/path`) inside a JavaScriptCore realm over `threert-render` (`LiveCore`).
//!
//! Supports both headless screenshot rendering (`--shot <out.png>`) and an interactive native window
//! (`--window`, or default when `--shot` is omitted) with live mouse / wheel / keyboard forwarding for `OrbitControls`.
//!
//! Usage:
//!   threert-path-sample --runtime <out/path/runtime.js> --script <out/path/sample.js>
//!                       [--assets assets] [--presets presets] [--size 960x540@1]
//!                       [--spp 4] [--bounces 4] [--scale 1] [--frames 12] [--reference-spp 256]
//!                       [--shot out/path/sample.png] [--window]

use std::cell::{Cell, RefCell};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use jsc::{Ctx, Value};
use serde_json::json;
use threert_path::{self as path_host, PathConfig};
use winit::application::ApplicationHandler;
use winit::dpi::LogicalSize;
use winit::event::{ElementState, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
use winit::keyboard::{Key, ModifiersState, NamedKey, PhysicalKey};
use winit::window::{Window, WindowId};

thread_local! {
    static WAKE_AT: Cell<f64> = const { Cell::new(f64::INFINITY) };
    static WANT_FRAME: Cell<bool> = const { Cell::new(false) };
    static EXIT: Cell<Option<i32>> = const { Cell::new(None) };
    static SHOT: RefCell<Option<String>> = const { RefCell::new(None) };
    static RNG: Cell<u64> = const { Cell::new(0x9e37_79b9_7f4a_7c15) };
}

#[derive(Clone)]
struct Opts {
    runtime: String,
    script: String,
    assets: PathBuf,
    presets: PathBuf,
    width: u32,
    height: u32,
    dpr: f64,
    explicit_dpr: bool,
    spp: u32,
    reference_spp: Option<u32>,
    bounces: u32,
    scale: Option<f32>,
    timeout: f64,
    fps: f64,
    max_frames: Option<u32>,
    duration: Option<f64>,
    shot: Option<String>,
    record: Option<String>,
    windowed: bool,
}

fn parse_opts() -> Opts {
    let args: Vec<String> = std::env::args().collect();
    let get = |k: &str| args.iter().position(|x| x == k).and_then(|i| args.get(i + 1)).cloned();
    let has = |k: &str| args.iter().any(|x| x == k);
    let size = get("--size").unwrap_or_else(|| "960x540@1".into());
    let explicit_dpr = size.contains('@');
    let (wh, dpr) = size.split_once('@').unwrap_or((&size, "1"));
    let (w, h) = wh.split_once('x').unwrap_or(("960", "540"));
    let shot = get("--shot");
    let record = get("--record");
    let windowed = has("--window") || (shot.is_none() && !has("--headless"));
    let reference_spp = if has("--reference-spp") {
        let n = get("--reference-spp").and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        if n == 0 || shot.is_none() || windowed || record.is_some() {
            eprintln!("--reference-spp requires a positive integer and a headless --shot without --record");
            std::process::exit(2);
        }
        Some(n)
    } else {
        None
    };
    let scale = match get("--scale").as_deref() {
        Some("auto") | Some("0") => None,
        Some(v) => v.parse::<f32>().ok().map(|s| s.clamp(0.125, 1.0)),
        None => Some(1.0),
    };
    Opts {
        runtime: get("--runtime").unwrap_or_else(|| "out/path/runtime.js".into()),
        script: get("--script").unwrap_or_else(|| "out/path/sample.js".into()),
        assets: PathBuf::from(get("--assets").unwrap_or_else(|| "assets".into())),
        presets: PathBuf::from(get("--presets").unwrap_or_else(|| "presets".into())),
        width: w.parse().unwrap_or(960),
        height: h.parse().unwrap_or(540),
        dpr: dpr.parse().unwrap_or(1.0),
        explicit_dpr,
        spp: get("--spp").and_then(|s| s.parse().ok()).unwrap_or(if windowed || record.is_some() { 1 } else { 4 }),
        reference_spp,
        bounces: get("--bounces").and_then(|s| s.parse().ok()).unwrap_or(4),
        scale,
        timeout: get("--timeout").and_then(|s| s.parse().ok()).unwrap_or(60.0),
        fps: get("--fps").and_then(|s| s.parse().ok()).unwrap_or(60.0),
        max_frames: get("--frames").and_then(|s| s.parse().ok()).or(reference_spp.map(|_| 1)),
        duration: get("--duration").and_then(|s| s.parse().ok()),
        shot,
        record,
        windowed,
    }
}

/// Captures live GPU output frames in RAM with true wall-clock timestamps (`Instant`) so zero encoder
/// or disk I/O interferes with the live GPU loop, then encodes a 60 Hz wall-clock VSync MP4 on exit.
struct LiveRecorder {
    out_path: String,
    start: Option<Instant>,
    width: u32,
    height: u32,
    frames: Vec<(f64, Vec<u8>)>,
    last_captured_frame: u32,
}

impl LiveRecorder {
    fn new(out_path: String) -> Self {
        Self {
            out_path,
            start: None,
            width: 0,
            height: 0,
            frames: Vec::with_capacity(360),
            last_captured_frame: 0,
        }
    }

    fn on_after_frame(&mut self) {
        let cur = path_host::frames_rendered();
        if cur == 0 || cur == self.last_captured_frame {
            return;
        }
        self.last_captured_frame = cur;
        let Ok((w, h, bgra)) = path_host::read_bgra() else { return };
        let t = match self.start {
            Some(st) => st.elapsed().as_secs_f64(),
            None => {
                self.start = Some(Instant::now());
                self.width = w;
                self.height = h;
                0.0
            }
        };
        if w == self.width && h == self.height {
            self.frames.push((t, bgra));
        }
    }

    fn elapsed_secs(&self) -> f64 {
        self.start.map(|s| s.elapsed().as_secs_f64()).unwrap_or(0.0)
    }

    fn finish(&mut self) -> bool {
        if self.frames.is_empty() || self.width == 0 || self.height == 0 {
            eprintln!("[record] no frames captured for {}", self.out_path);
            return false;
        }
        let wall_secs = self.start.map(|s| s.elapsed().as_secs_f64()).unwrap_or(0.0).max(1.0 / 60.0);
        let live_count = self.frames.len();
        let real_fps = if live_count > 1 {
            (live_count - 1) as f64 / wall_secs
        } else {
            1.0 / wall_secs
        };
        if let Some(dir) = std::path::Path::new(&self.out_path).parent() {
            if !dir.as_os_str().is_empty() {
                let _ = std::fs::create_dir_all(dir);
            }
        }
        let w_even = self.width & !1;
        let h_even = self.height & !1;
        let vf = format!("crop={w_even}:{h_even}:0:0");
        let mut child = match Command::new("ffmpeg")
            .args([
                "-y",
                "-loglevel",
                "error",
                "-f",
                "rawvideo",
                "-pixel_format",
                "bgra",
                "-video_size",
                &format!("{}x{}", self.width, self.height),
                "-framerate",
                "60",
                "-i",
                "-",
                "-vf",
                &vf,
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "18",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                &self.out_path,
            ])
            .stdin(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                eprintln!("[record] spawn ffmpeg failed: {e}");
                return false;
            }
        };

        // Resample captured frames onto an authentic 60 Hz wall-clock VSync timeline:
        // at each 1/60s tick, output the exact frame buffer that was live on screen at `t`.
        let total_ticks = ((wall_secs * 60.0).round() as usize).max(1);
        let mut idx = 0usize;
        if let Some(mut stdin) = child.stdin.take() {
            for tick in 0..total_ticks {
                let t = tick as f64 / 60.0;
                while idx + 1 < self.frames.len() && self.frames[idx + 1].0 <= t {
                    idx += 1;
                }
                if stdin.write_all(&self.frames[idx].1).is_err() {
                    break;
                }
            }
        }
        let ok = child.wait().map(|s| s.success()).unwrap_or(false);
        eprintln!(
            "[record] {} ({}x{}, adapter=\"{}\", live_frames={}, wall={:.2}s, real_fps={:.1}, vsync_60hz_frames={}, ok={})",
            self.out_path,
            w_even,
            h_even,
            path_host::adapter_summary(),
            live_count,
            wall_secs,
            real_fps,
            total_ticks,
            ok
        );
        self.frames.clear();
        ok
    }
}

fn install_sys(c: Ctx, sys: Value) {
    let def = |name: &str, f: Value| sys.set(c, name, f);
    def("now", c.function(|c, _, _| Ok(c.num(rt::page_now()))));
    def("wakeAt", c.function(|c, _, a| {
        let t = a.first().map(|v| v.to_num(c)).unwrap_or(f64::INFINITY);
        WAKE_AT.with(|w| w.set(if t.is_nan() { f64::INFINITY } else { t }));
        Ok(c.undefined())
    }));
    def("requestFrame", c.function(|c, _, _| {
        WANT_FRAME.with(|w| w.set(true));
        Ok(c.undefined())
    }));
    def("log", c.function(|c, _, a| {
        let level = a.first().map(|v| v.to_string(c)).unwrap_or_default();
        let msg = a.get(1).map(|v| v.to_string(c)).unwrap_or_default();
        eprintln!("[{level}] {msg}");
        Ok(c.undefined())
    }));
    def("exit", c.function(|c, _, a| {
        EXIT.with(|e| e.set(Some(a.first().map(|v| v.to_i32(c)).unwrap_or(0))));
        Ok(c.undefined())
    }));
    def("shot", c.function(|c, _, a| {
        let path = a.first().map(|v| v.to_string(c)).unwrap_or_else(|| "out/path/sample.png".into());
        SHOT.with(|s| *s.borrow_mut() = Some(path));
        Ok(c.undefined())
    }));
    def("randomBytes", c.function(|c, _, a| {
        let v = a.first().copied().unwrap_or(c.undefined());
        if let Some(b) = v.bytes(c) {
            RNG.with(|r| {
                let mut x = r.get();
                for byte in b.iter_mut() {
                    x ^= x << 13;
                    x ^= x >> 7;
                    x ^= x << 17;
                    *byte = x as u8;
                }
                r.set(x);
            });
        }
        Ok(v)
    }));
    def("locale", c.function(|c, _, _| Ok(c.str("en-US"))));
    def("storageGet", c.function(|c, _, _| Ok(c.null())));
    def("storageSet", c.function(|c, _, _| Ok(c.undefined())));
    def("resource", c.function(|c, _, _| Ok(c.null())));
    for name in ["navigate", "shell"] {
        def(name, c.function(|c, _, _| Ok(c.undefined())));
    }
    def("closeWindow", c.function(|c, _, _| {
        EXIT.with(|e| e.set(Some(0)));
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

fn dispatch_input(c: Ctx, kind: &str, payload: &serde_json::Value) {
    let f = c.global().get(c, "__pathInput");
    if f.is_function(c) {
        let p = c.json(&payload.to_string());
        if let Err(e) = c.call(f, None, &[c.str(kind), p]) {
            eprintln!("[js] __pathInput({kind}): {e}");
        }
    }
}

fn write_shot(path: &str) -> bool {
    write_pixels(path, path_host::read_rgba())
}

fn write_pixels(path: &str, pixels: Result<(u32, u32, Vec<u8>), String>) -> bool {
    match pixels {
        Ok((w, h, rgba)) => {
            let png = canvas2d::encode_png(w, h, &rgba);
            if let Some(dir) = std::path::Path::new(path).parent() {
                if !dir.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(dir);
                }
            }
            match std::fs::write(path, png) {
                Ok(()) => {
                    eprintln!("[threert-path-sample] wrote {path} ({w}x{h})");
                    true
                }
                Err(e) => {
                    eprintln!("[threert-path-sample] write {path}: {e}");
                    false
                }
            }
        }
        Err(e) => {
            eprintln!("[threert-path-sample] readback failed: {e}");
            false
        }
    }
}

fn setup_realm(o: &Opts) -> Result<jsc::Context, i32> {
    let runtime_src = std::fs::read_to_string(&o.runtime).unwrap_or_else(|e| panic!("read {}: {e}", o.runtime));
    let script_src = std::fs::read_to_string(&o.script).unwrap_or_else(|e| panic!("read {}: {e}", o.script));

    let cx = jsc::Context::new("threert-path-sample");
    let c = cx.ctx();
    rt::begin_page(c);
    let native = c.object();
    c.global().set(c, "__native", native);
    let sys = c.object();
    native.set(c, "sys", sys);
    install_sys(c, sys);
    canvas2d::install(c, native);
    #[cfg(not(windows))]
    net::install(c, native);
    audio::install(c, native);
    path_host::install(c, native);
    c.global().set(
        c,
        "__boot",
        c.json(&format!(
            r#"{{"platform":"{}","arch":"{}","url":"http://localhost/","width":{},"height":{},"dpr":{},"lang":"en-US","title":"ThreeRT Path Sample"}}"#,
            std::env::consts::OS, std::env::consts::ARCH, o.width, o.height, o.dpr
        )),
    );

    // (A realm that does not come up ends as one that ran does: `end_realm`.)
    if let Err(e) = c.eval(&runtime_src, &o.runtime) {
        eprintln!("[js] runtime: {e}");
        end_realm(Some(cx));
        return Err(1);
    }
    if let Err(e) = c.eval(&script_src, &o.script) {
        eprintln!("[js] script: {e}");
        end_realm(Some(cx));
        return Err(1);
    }
    Ok(cx)
}

/// Ends a realm: what the host holds of the device, then what the page holds of the script's context (its timers'
/// functions, its canvases: `rt::reset_page` releases them, so the context is still there for it), and the context
/// last. In another order the page's values are released into a context that is gone.
fn end_realm(cx: Option<jsc::Context>) {
    path_host::reset();
    rt::reset_page();
    drop(cx);
}

fn run_headless(o: Opts) -> i32 {
    let cfg = PathConfig {
        assets_dir: o.assets.clone(),
        presets_dir: o.presets.clone(),
        spp: o.spp,
        bounces: o.bounces,
        scale: o.scale,
        display_scale: o.dpr as f32,
        fixed_dt: None,
    };
    if let Err(e) = path_host::init(cfg) {
        eprintln!("[threert-path-sample] GPU unavailable: {e}");
        return 2;
    }

    let cx = match setup_realm(&o) {
        Ok(cx) => cx,
        Err(code) => return code,
    };
    let c = cx.ctx();

    let start = Instant::now();
    let frame_ms = 1000.0 / o.fps.max(1.0);
    let mut next_frame = rt::page_now();
    let mut shot_written = false;
    let mut recorder = o.record.clone().map(LiveRecorder::new);

    let code = loop {
        if let Some(path) = SHOT.with(|s| s.borrow_mut().take()) {
            shot_written = write_shot(&path);
        }
        if let Some(max_f) = o.max_frames {
            if path_host::frames_rendered() >= max_f {
                break 0;
            }
        }
        if let (Some(dur), Some(rec)) = (o.duration, recorder.as_ref()) {
            if rec.start.is_some() && rec.elapsed_secs() >= dur {
                break 0;
            }
        }
        if let Some(code) = EXIT.with(|e| e.get()) {
            break code;
        }
        if start.elapsed().as_secs_f64() > o.timeout {
            eprintln!("[threert-path-sample] timeout after {}s", o.timeout);
            break 3;
        }
        rt::drain();
        let now = rt::page_now();
        if WAKE_AT.with(|w| w.get()) <= now + 0.5 {
            WAKE_AT.with(|w| w.set(f64::INFINITY));
            call_rt(c, "timers", now);
        }
        if WANT_FRAME.with(|w| w.get()) && now >= next_frame {
            WANT_FRAME.with(|w| w.set(false));
            next_frame = (next_frame + frame_ms).max(now);
            call_rt(c, "frame", now);
            if let Some(rec) = recorder.as_mut() {
                rec.on_after_frame();
            }
            continue;
        }
        let wake = WAKE_AT
            .with(|w| w.get())
            .min(if WANT_FRAME.with(|w| w.get()) { next_frame } else { f64::INFINITY });
        let sleep = (wake - rt::page_now()).clamp(0.0, 2.0);
        if sleep > 0.05 {
            std::thread::sleep(Duration::from_secs_f64(sleep / 1000.0));
        }
    };

    if let Some(rec) = recorder.as_mut() {
        rec.finish();
    }

    if let Some(out) = &o.shot {
        if let Some(spp) = o.reference_spp {
            if code == 0 {
                if !write_pixels(out, path_host::render_reference(spp)) {
                    end_realm(Some(cx));
                    return 1;
                }
                eprintln!("[threert-path-sample] offline reference spp={spp} denoiser=off");
            }
        } else if !shot_written && path_host::frames_rendered() > 0 {
            if !write_shot(out) {
                end_realm(Some(cx));
                return 1;
            }
        }
    }
    eprintln!(
        "[threert-path-sample] frames={} elapsed={:.1}ms",
        path_host::frames_rendered(),
        start.elapsed().as_secs_f64() * 1000.0
    );
    end_realm(Some(cx));
    code
}

struct WindowApp {
    opts: Opts,
    window: Option<Arc<Window>>,
    cx: Option<jsc::Context>,
    recorder: Option<LiveRecorder>,
    cursor: (f64, f64),
    buttons: u32,
    mods: ModifiersState,
    exit_code: i32,
}

impl ApplicationHandler for WindowApp {
    fn resumed(&mut self, el: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        let attrs = Window::default_attributes()
            .with_title("ThreeRT — Three.js Path Tracer")
            .with_inner_size(LogicalSize::new(self.opts.width, self.opts.height));
        let win = match el.create_window(attrs) {
            Ok(w) => Arc::new(w),
            Err(e) => {
                eprintln!("[threert-path-sample] create_window: {e}");
                self.exit_code = 1;
                el.exit();
                return;
            }
        };
        let win_dpr = win.scale_factor();
        if !self.opts.explicit_dpr {
            self.opts.dpr = win_dpr;
        }
        let cfg = PathConfig {
            assets_dir: self.opts.assets.clone(),
            presets_dir: self.opts.presets.clone(),
            spp: self.opts.spp,
            bounces: self.opts.bounces,
            scale: self.opts.scale,
            display_scale: self.opts.dpr as f32,
            fixed_dt: None,
        };
        if let Err(e) = path_host::init_with_window(cfg, win.clone()) {
            eprintln!("[threert-path-sample] GPU unavailable: {e}");
            self.exit_code = 2;
            el.exit();
            return;
        }
        match setup_realm(&self.opts) {
            Ok(cx) => {
                self.cx = Some(cx);
                self.window = Some(win.clone());
                win.request_redraw();
            }
            Err(code) => {
                self.exit_code = code;
                el.exit();
            }
        }
    }

    fn window_event(&mut self, el: &ActiveEventLoop, _id: WindowId, event: WindowEvent) {
        let (Some(win), Some(cx)) = (&self.window, &self.cx) else { return };
        let c = cx.ctx();
        let dpr = win.scale_factor();

        match event {
            WindowEvent::CloseRequested => {
                el.exit();
            }
            WindowEvent::Resized(phys) => {
                path_host::resize_surface(phys.width, phys.height);
                let lw = (phys.width as f64 / dpr).round().max(1.0);
                let lh = (phys.height as f64 / dpr).round().max(1.0);
                dispatch_input(c, "resize", &json!({ "width": lw, "height": lh, "dpr": self.opts.dpr }));
                win.request_redraw();
            }
            WindowEvent::ModifiersChanged(m) => {
                self.mods = m.state();
            }
            WindowEvent::CursorMoved { position, .. } => {
                let lx = position.x / dpr;
                let ly = position.y / dpr;
                let dx = lx - self.cursor.0;
                let dy = ly - self.cursor.1;
                self.cursor = (lx, ly);
                dispatch_input(
                    c,
                    "pointermove",
                    &json!({
                        "x": lx, "y": ly, "dx": dx, "dy": dy,
                        "button": 0, "buttons": self.buttons,
                        "ctrlKey": self.mods.control_key(),
                        "shiftKey": self.mods.shift_key(),
                        "altKey": self.mods.alt_key(),
                        "metaKey": self.mods.super_key(),
                    }),
                );
            }
            WindowEvent::MouseInput { state, button, .. } => {
                let (btn_num, mask) = match button {
                    MouseButton::Left => (0, 1u32),
                    MouseButton::Middle => (1, 4u32),
                    MouseButton::Right => (2, 2u32),
                    _ => (0, 1u32),
                };
                if state == ElementState::Pressed {
                    self.buttons |= mask;
                } else {
                    self.buttons &= !mask;
                }
                let kind = if state == ElementState::Pressed { "pointerdown" } else { "pointerup" };
                dispatch_input(
                    c,
                    kind,
                    &json!({
                        "x": self.cursor.0, "y": self.cursor.1, "dx": 0, "dy": 0,
                        "button": btn_num, "buttons": self.buttons,
                        "ctrlKey": self.mods.control_key(),
                        "shiftKey": self.mods.shift_key(),
                        "altKey": self.mods.alt_key(),
                        "metaKey": self.mods.super_key(),
                    }),
                );
            }
            WindowEvent::MouseWheel { delta, .. } => {
                let (dx, dy, mode) = match delta {
                    MouseScrollDelta::LineDelta(x, y) => (-x as f64 * 40.0, -y as f64 * 40.0, 0),
                    MouseScrollDelta::PixelDelta(p) => (-p.x / dpr, -p.y / dpr, 0),
                };
                dispatch_input(c, "wheel", &json!({ "x": self.cursor.0, "y": self.cursor.1, "dx": dx, "dy": dy, "mode": mode }));
            }
            WindowEvent::KeyboardInput { event, .. } => {
                if event.state == ElementState::Pressed && matches!(event.logical_key, Key::Named(NamedKey::Escape)) {
                    el.exit();
                    return;
                }
                let kind = if event.state == ElementState::Pressed { "keydown" } else { "keyup" };
                let key_str = match &event.logical_key {
                    Key::Character(s) => s.to_string(),
                    Key::Named(n) => format!("{n:?}"),
                    _ => String::new(),
                };
                let code_str = match event.physical_key {
                    PhysicalKey::Code(kc) => format!("{kc:?}"),
                    _ => String::new(),
                };
                dispatch_input(
                    c,
                    kind,
                    &json!({
                        "key": key_str,
                        "code": code_str,
                        "ctrlKey": self.mods.control_key(),
                        "shiftKey": self.mods.shift_key(),
                        "altKey": self.mods.alt_key(),
                        "metaKey": self.mods.super_key(),
                    }),
                );
            }
            WindowEvent::RedrawRequested => {
                rt::drain();
                let now = rt::page_now();
                if WAKE_AT.with(|w| w.get()) <= now + 0.5 {
                    WAKE_AT.with(|w| w.set(f64::INFINITY));
                    call_rt(c, "timers", now);
                }
                if WANT_FRAME.with(|w| w.get()) {
                    WANT_FRAME.with(|w| w.set(false));
                    call_rt(c, "frame", now);
                    if let Some(rec) = self.recorder.as_mut() {
                        rec.on_after_frame();
                    }
                }
                if let Some(path) = SHOT.with(|s| s.borrow_mut().take()) {
                    write_shot(&path);
                }
                let stop_by_frames = self.opts.max_frames.is_some_and(|max_f| path_host::frames_rendered() >= max_f);
                let stop_by_dur = match (self.opts.duration, self.recorder.as_ref()) {
                    (Some(dur), Some(rec)) => rec.start.is_some() && rec.elapsed_secs() >= dur,
                    _ => false,
                };
                if stop_by_frames || stop_by_dur {
                    if let Some(out) = &self.opts.shot {
                        write_shot(out);
                    }
                    el.exit();
                    return;
                }
                if let Some(code) = EXIT.with(|e| e.get()) {
                    self.exit_code = code;
                    el.exit();
                    return;
                }
                if WANT_FRAME.with(|w| w.get()) {
                    win.request_redraw();
                }
            }
            _ => {}
        }
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        let (Some(win), Some(cx)) = (&self.window, &self.cx) else { return };
        rt::drain();
        let c = cx.ctx();
        let now = rt::page_now();
        if WAKE_AT.with(|w| w.get()) <= now + 0.5 {
            WAKE_AT.with(|w| w.set(f64::INFINITY));
            call_rt(c, "timers", now);
        }
        if WANT_FRAME.with(|w| w.get()) {
            win.request_redraw();
            el.set_control_flow(ControlFlow::Poll);
        } else {
            let wake = WAKE_AT.with(|w| w.get());
            if wake.is_finite() {
                let ms = (wake - now).max(1.0);
                el.set_control_flow(ControlFlow::WaitUntil(Instant::now() + Duration::from_secs_f64(ms / 1000.0)));
            } else {
                el.set_control_flow(ControlFlow::Wait);
            }
        }
    }

    fn exiting(&mut self, _el: &ActiveEventLoop) {
        if let Some(rec) = self.recorder.as_mut() {
            rec.finish();
        }
        end_realm(self.cx.take());
        drop(self.window.take());
    }
}

fn main() {
    let o = parse_opts();
    if !o.windowed {
        std::process::exit(run_headless(o));
    }
    let recorder = o.record.clone().map(LiveRecorder::new);
    let el = EventLoop::new().expect("winit EventLoop");
    let mut app = WindowApp {
        opts: o,
        window: None,
        cx: None,
        recorder,
        cursor: (0.0, 0.0),
        buttons: 0,
        mods: ModifiersState::empty(),
        exit_code: 0,
    };
    let _ = el.run_app(&mut app);
    std::process::exit(app.exit_code);
}
