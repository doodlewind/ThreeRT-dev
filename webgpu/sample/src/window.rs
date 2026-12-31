//! Interactive preview for the hybrid studio. The sample and PNG harness
//! execute the same script. Swapchain images stay on the native WebGPU queue.
use super::{Code, Page, EXIT, Opts, WAKE_AT, WANT_FRAME, call_rt, webgpu};
use jsc::{Ctx, Value};
use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use winit::application::ApplicationHandler;
use winit::dpi::PhysicalSize;
use winit::event::{DeviceEvent, DeviceId, ElementState, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
use winit::keyboard::{Key, KeyCode, NamedKey, PhysicalKey};
use winit::window::{Window, WindowId};

mod frame_clock;
mod fullscreen;
mod gamepads;
#[cfg(any(target_os = "macos", target_os = "windows"))]
mod hud;
mod page;
mod placement;
mod pointer_lock;
#[cfg(windows)]
mod session;

pub use page::Requests;
use frame_clock::FrameClock;
use placement::{Viewport, page_scale};

const SCENES: [&str; 5] = ["circuit", "gallery", "kaleido", "studio", "orrery"];

const RAY_SAMPLING: [&str; 2] = ["sobol", "adaptive"];
const REFLECTION_MODES: [&str; 3] = ["hardware", "screen-first", "hit-reuse"];

// Script-relative, content-addressed assets. JavaScript receives opaque
// 64-hex-digit keys only. A URL never becomes an OS path.
fn asset_path(directory: &std::path::Path, id: &str) -> Result<std::path::PathBuf, String> {
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid asset key".into());
    }
    Ok(directory.join(id))
}

fn read_asset(directory: &std::path::Path, id: &str) -> Result<Vec<u8>, String> {
    std::fs::read(asset_path(directory, id)?).map_err(|e| format!("read bundled asset: {e}"))
}

/// Parts of assets, read by threads of their own: a page can stream a file larger than its memory and never waits for the
/// disk. The page asks with `readAssetRange` and collects with `takeAssetRange`, which has nothing to give until then.
struct RangeReads {
    queue: std::sync::mpsc::Sender<RangeRead>,
    done: Arc<std::sync::Mutex<std::collections::HashMap<u64, Result<Vec<u8>, String>>>>,
    next: Cell<u64>,
}

struct RangeRead {
    ticket: u64,
    id: String,
    offset: u64,
    bytes: usize,
}

impl RangeReads {
    /// A drive answers several requests at once faster than one after the other.
    const THREADS: usize = 4;

    fn new(directory: std::path::PathBuf) -> Self {
        let (queue, requests) = std::sync::mpsc::channel::<RangeRead>();
        let requests = Arc::new(std::sync::Mutex::new(requests));
        let done = Arc::new(std::sync::Mutex::new(std::collections::HashMap::new()));
        for _ in 0..Self::THREADS {
            let (requests, done, directory) = (requests.clone(), done.clone(), directory.clone());
            std::thread::spawn(move || {
                let mut open = std::collections::HashMap::new();
                loop {
                    let Ok(r) = requests.lock().unwrap().recv() else { return };
                    let result = read_range(&directory, &mut open, &r);
                    done.lock().unwrap().insert(r.ticket, result);
                }
            });
        }
        Self { queue, done, next: Cell::new(1) }
    }
}

fn read_range(
    directory: &std::path::Path,
    open: &mut std::collections::HashMap<String, std::fs::File>,
    r: &RangeRead,
) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};
    let error = |e: std::io::Error| format!("read bundled asset: {e}");
    if !open.contains_key(&r.id) {
        open.insert(r.id.clone(), std::fs::File::open(asset_path(directory, &r.id)?).map_err(error)?);
    }
    let file = open.get_mut(&r.id).unwrap();
    let left = file.metadata().map_err(error)?.len().saturating_sub(r.offset);
    let mut bytes = vec![0; (r.bytes as u64).min(left) as usize];
    file.seek(SeekFrom::Start(r.offset)).map_err(error)?;
    file.read_exact(&mut bytes).map_err(error)?;
    Ok(bytes)
}

pub fn asset_dir(script: &str) -> std::path::PathBuf {
    std::path::Path::new(script).with_file_name("_assets")
}

pub fn install_assets(c: Ctx, sys: Value, script: &str) {
    let directory = asset_dir(script);
    sys.set(
        c,
        "readAsset",
        c.function(move |c, _, a| {
            let id = a.first().map(|v| v.to_string(c)).unwrap_or_default();
            let bytes = read_asset(&directory, &id)?;
            Ok(c.typed_array(jsc::TypedArrayType::Uint8, bytes.len(), &bytes))
        }),
    );
    let directory = asset_dir(script);
    let reads: Rc<std::cell::OnceCell<RangeReads>> = Rc::default();
    let collect = reads.clone();
    sys.set(
        c,
        "readAssetRange",
        c.function(move |c, _, a| {
            let [id, offset, bytes] = a else { return Err("Expected an asset, an offset and a length".into()) };
            let (id, offset, bytes) = (id.to_string(c), offset.to_num(c), bytes.to_num(c));
            asset_path(&directory, &id)?;
            // A page's array holds at most 4 GB.
            if !(offset >= 0.0 && offset < 9e15 && bytes >= 0.0 && bytes <= u32::MAX as f64) {
                return Err("invalid asset range".into());
            }
            let reads = reads.get_or_init(|| RangeReads::new(directory.clone()));
            let ticket = reads.next.replace(reads.next.get() + 1);
            reads.queue.send(RangeRead { ticket, id, offset: offset as u64, bytes: bytes as usize }).map_err(|e| e.to_string())?;
            Ok(c.num(ticket as f64))
        }),
    );
    sys.set(
        c,
        "takeAssetRange",
        c.function(move |c, _, a| {
            let ticket = a.first().map(|v| v.to_num(c)).unwrap_or_default() as u64;
            let taken = collect.get().and_then(|reads| reads.done.lock().unwrap().remove(&ticket));
            let Some(bytes) = taken.transpose()? else { return Ok(c.null()) };
            // (As it was read. A copy of some megabytes would take milliseconds of the page's frame.)
            Ok(jsc::array_buffer(c, bytes))
        }),
    );
}

/// Runs a script of the page as a browser does: what it declares is there for the scripts after it.
pub fn install_scripts(c: Ctx, sys: Value) {
    let evaluate = c.function(|c, _, a| {
        // (As with any function of a page's: what is said beyond these is for other hosts.)
        let [source, url, ..] = a else { return Err("Expected a script and its address".into()) };
        c.eval(&source.to_string(c), &url.to_string(c))
    });
    sys.set(c, "evaluate", evaluate);
}

/// What a packaged game's publisher says of it, in the app.json beside its script.
fn packaged(script: &str, field: &str) -> Option<String> {
    let app = std::fs::read(std::path::Path::new(script).with_file_name("app.json")).ok()?;
    let app: serde_json::Value = serde_json::from_slice(&app).ok()?;
    Some(app[field].as_str()?.to_owned())
}

/// A packaged game keeps what it saves where this system has its applications' data, by the `id` its publisher gave it
/// (app.json, from its threert.json): the same through every version. A build without one keeps it in its own folder.
pub fn install_saves(c: Ctx, sys: Value, script: &str) {
    let beside = |name: &str| std::path::Path::new(script).with_file_name(name);
    let id = packaged(script, "id");
    let file = match (&id, application_data()) {
        (Some(id), Some(data)) => data.join(id).join("local-storage.json"),
        (Some(_), None) => return eprintln!("[hybrid] this account has no folder for application data: nothing is saved"),
        (None, _) => beside("_saves").join("local-storage.json"),
    };
    saves::install(c, sys, file);
}

fn application_data() -> Option<std::path::PathBuf> {
    let folder = |name| std::env::var_os(name).filter(|v| !v.is_empty()).map(std::path::PathBuf::from);
    if cfg!(windows) {
        folder("LOCALAPPDATA")
    } else if cfg!(target_os = "macos") {
        Some(folder("HOME")?.join("Library/Application Support"))
    } else {
        folder("XDG_DATA_HOME").or_else(|| Some(folder("HOME")?.join(".local/share")))
    }
}

pub struct Demo {
    pub window: bool,
    pub bench: bool,
    pub offscreen_bench: bool,
    #[cfg(all(windows, feature = "dlss"))]
    pub test_job: bool,
    pub profile: bool,
    pub cpu_profile: bool,
    scene: usize,
    at: Option<f64>,
    duration: Option<f64>,
    bounces: Option<u8>,
    quality: Option<String>,
    denoiser: Option<String>,
    upscaler: Option<String>,
    ray_sampling: Option<String>,
    diffuse_bounces: Option<u8>,
    shadow_lights: Option<u8>,
    reflection_samples: Option<u8>,
    transparent_layers: Option<u8>,
    transmission_crossings: Option<u8>,
    sampling_counters: bool,
    reflection_mode: Option<String>,
    reflection_counters: bool,
    render_scale: Option<f64>,
    target_fps: Option<u32>,
    max_render_pixels: Option<u32>,
    shadow_ray_scale: Option<f64>,
    diffuse_ray_scale: Option<f64>,
    reflection_ray_scale: Option<f64>,
    ray_scale: Option<f64>,
    merged: bool,
    live: bool,
    smoke: bool,
    window_bench: bool,
    /// F6 to F9 change how the application is drawn, and the title says how. Else all keys are the game's.
    shortcuts: bool,
    present_mode: Option<wgpu::PresentMode>,
    polished: bool,
    mode: String,
    frames: u32,
    pub entry_frames: u32,
    pub sequence: Option<String>,
}

impl Demo {
    pub fn parse(args: &[String], get: impl Fn(&str) -> Option<String>) -> Self {
        let smoke = args.iter().any(|s| s == "--window-test");
        let window_bench = args.iter().any(|s| s == "--window-bench");
        let offscreen_bench = args.iter().any(|s| s == "--offscreen-bench");
        if smoke && window_bench {
            eprintln!("Choose either --window-test or --window-bench");
            std::process::exit(1);
        }
        let headless = args.iter().any(|s| {
            matches!(
                s.as_str(),
                "--bench"
                    | "--offscreen-bench"
                    | "--cpu-profile"
                    | "--gpu-profile"
                    | "--frames"
                    | "--script"
                    | "--shot"
                    | "--sequence"
            )
        });
        let window = smoke || window_bench || !headless || args.iter().any(|s| s == "--window");
        if window && (get("--sequence").is_some() || get("--shot").is_some()) {
            eprintln!("Use --shot or --sequence without --window");
            std::process::exit(1);
        }
        let choice = |key: &str, values: &[&str]| {
            let value = get(key);
            if args.iter().any(|s| s == key)
                && !value.as_ref().is_some_and(|v| values.contains(&v.as_str()))
            {
                eprintln!("expected {key} {}", values.join("|"));
                std::process::exit(1);
            }
            value
        };
        let present_mode = choice("--present-mode", &["fifo", "immediate", "mailbox"]).map(|s| {
            match s.as_str() {
                "immediate" => wgpu::PresentMode::Immediate,
                "mailbox" => wgpu::PresentMode::Mailbox,
                _ => wgpu::PresentMode::Fifo,
            }
        });
        let quality = choice("--quality", &["low", "medium", "high", "ultra"]);
        let denoiser = choice(
            "--denoiser",
            &[
                "auto",
                "off",
                "spatial",
                "temporal",
                "dlss-rr",
                "metalfx-denoised",
                "oidn",
            ],
        );
        let upscaler = choice("--upscaler", &["auto", "off", "dlss", "metalfx", "fsr", "temporal"]);
        let reflection_mode = choice("--reflection-mode", &REFLECTION_MODES);
        let ray_sampling = choice("--ray-sampling", &RAY_SAMPLING);
        let budget = |flag: &str, min: u8, max: u8| {
            let parsed = get(flag).and_then(|s| s.parse::<u8>().ok());
            if args.iter().any(|s| s == flag) && !parsed.is_some_and(|n| (min..=max).contains(&n)) {
                eprintln!("expected {flag} {min}..{max}");
                std::process::exit(1);
            }
            parsed
        };
        let shadow_lights = budget("--shadow-lights", 1, 11);
        let diffuse_bounces = budget("--diffuse-bounces", 1, 4);
        let reflection_samples = budget("--reflection-samples", 0, 64);
        let transparent_layers = budget("--transparent-layers", 1, 16);
        let transmission_crossings = budget("--transmission-crossings", 1, 16);
        let ray_scale = |flag: &str| {
            let value = get(flag).and_then(|s| s.parse::<f64>().ok());
            if args.iter().any(|s| s == flag) && !matches!(value, Some(0.5 | 1.0)) {
                eprintln!("expected {flag} 0.5 or 1");
                std::process::exit(1);
            }
            value
        };
        let positive = |flag: &str| {
            let value = get(flag).and_then(|s| s.parse::<u32>().ok()).filter(|&n| n > 0);
            if args.iter().any(|s| s == flag) && value.is_none() {
                eprintln!("expected a positive integer for {flag}");
                std::process::exit(1);
            }
            value
        };
        let render_scale = get("--render-scale").and_then(|s| s.parse::<f64>().ok());
        if args.iter().any(|s| s == "--render-scale")
            && !render_scale.is_some_and(|s| (1. / 3. ..=1.).contains(&s))
        {
            eprintln!("expected --render-scale between 1/3 and 1");
            std::process::exit(1);
        }
        let profile = args.iter().any(|s| s == "--gpu-profile");
        let cpu_profile = args.iter().any(|s| s == "--cpu-profile");
        if cpu_profile && profile {
            eprintln!(
                "Run --cpu-profile separately from --gpu-profile to exclude timestamp readback"
            );
            std::process::exit(1);
        }
        let bench = args.iter().any(|s| s == "--bench") || profile || cpu_profile;
        if offscreen_bench && (window || bench || present_mode.is_some()
            || get("--sequence").is_some() || get("--shot").is_some())
        {
            eprintln!("--offscreen-bench requires a separate run without presentation, profiling or readback");
            std::process::exit(1);
        }
        let bounces = budget("--bounces", 1, 4);
        if bench && (window || get("--sequence").is_some() || get("--shot").is_some()) {
            eprintln!("--bench requires headless playback without PNG readback");
            std::process::exit(1);
        }
        let name =
            get("--scene").unwrap_or_else(|| if window { "circuit" } else { "studio" }.into());
        let Some(scene) = SCENES.iter().position(|&s| s == name) else {
            eprintln!("expected --scene {}", SCENES.join("|"));
            std::process::exit(1);
        };
        let mode = get("--mode").unwrap_or_else(|| "hybrid".into());
        if !matches!(
            mode.as_str(),
            "hybrid"
                | "visibility"
                | "shadows"
                | "ao"
                | "raster"
                | "maps"
                | "reflection"
                | "indirect"
        ) {
            eprintln!(
                "expected --mode hybrid|visibility|shadows|ao|raster|maps|reflection|indirect"
            );
            std::process::exit(1);
        }
        let frames = get("--frames")
            .and_then(|s| s.parse::<u32>().ok())
            .map(|n| n.max(1));
        Self {
            window,
            bench,
            offscreen_bench,
            #[cfg(all(windows, feature = "dlss"))]
            test_job: smoke
                || window_bench
                || bench
                || offscreen_bench
                || (!window && (frames.is_some() || get("--shot").is_some() || get("--sequence").is_some()))
                || args.iter().any(|s| s == "--test-job"),
            profile,
            cpu_profile,
            bounces,
            quality,
            denoiser,
            upscaler,
            ray_sampling,
            diffuse_bounces,
            shadow_lights,
            reflection_samples,
            transparent_layers,
            transmission_crossings,
            sampling_counters: args.iter().any(|s| s == "--sampling-counters"),
            reflection_mode,
            reflection_counters: args.iter().any(|s| s == "--reflection-counters"),
            render_scale,
            target_fps: positive("--target-fps"),
            max_render_pixels: positive("--max-render-pixels"),
            shadow_ray_scale: ray_scale("--shadow-ray-scale"),
            diffuse_ray_scale: ray_scale("--diffuse-ray-scale"),
            reflection_ray_scale: ray_scale("--reflection-ray-scale"),
            ray_scale: ray_scale("--ray-scale"),
            merged: args.iter().any(|s| s == "--merged"),
            live: window || bench || offscreen_bench || args.iter().any(|s| s == "--live"),
            scene,
            at: get("--at").and_then(|s| s.parse().ok()),
            duration: get("--duration").and_then(|s| s.parse().ok()),
            smoke,
            window_bench,
            shortcuts: args.iter().any(|s| s == "--shortcuts"),
            present_mode,
            polished: args.iter().any(|s| s == "--polished"),
            mode,
            frames: frames.unwrap_or(4),
            // A normal application can draw on demand. Do not wait for more
            // images unless the caller requested a sequence or benchmark.
            entry_frames: frames.unwrap_or(if bench || offscreen_bench || get("--sequence").is_some() {
                4
            } else {
                1
            }),
            sequence: get("--sequence"),
        }
    }

    /// Whether a player is at the window, and not a test.
    pub fn attended(&self) -> bool {
        self.window && !self.smoke && !self.window_bench
    }

    #[cfg(any(feature = "dlss", test))]
    pub fn allow_dlss(&self, script: &str) -> bool {
        // Interactive views can switch back to tracing without a new device.
        if (!self.window || self.window_bench) && matches!(self.mode.as_str(), "raster" | "maps") {
            return false;
        }
        let hint = script
            .trim_end()
            .rsplit_once('\n')
            .and_then(|(_, line)| line.strip_prefix("// threert:reconstruction "))
            .and_then(|json| serde_json::from_str::<serde_json::Value>(json).ok());
        let setting = |name: &str| hint.as_ref()?.get(name)?.as_str();
        let reference_still = !self.live
            && self.quality.is_none()
            && self.upscaler.is_none()
            && hint.as_ref().is_some_and(|v| v["referenceStill"] == true);
        // A joint denoiser owns reconstruction even when upscaling is off.
        match self.denoiser.as_deref().or_else(|| setting("denoiser")) {
            Some("dlss-rr") => true,
            Some("metalfx-denoised") => false,
            _ if reference_still => false,
            // Hand-written scripts may choose DLSS at runtime.
            _ => matches!(
                self.upscaler.as_deref().or_else(|| setting("upscaler")),
                None | Some("auto" | "dlss")
            ),
        }
    }

    pub fn install(&self, c: Ctx, sys: Value) {
        #[cfg(target_os = "windows")]
        sys.set(c, "platform", c.str("Win32"));
        #[cfg(target_os = "linux")]
        sys.set(c, "platform", c.str("Linux x86_64"));
        sys.set(c, "scene", c.str(SCENES[self.scene]));
        sys.set(c, "live", c.num(self.live as u8 as f64));
        sys.set(c, "merged", c.num(self.merged as u8 as f64));
        for (name, value) in [
            ("quality", &self.quality),
            ("denoiser", &self.denoiser),
            ("upscaler", &self.upscaler),
            ("raySampling", &self.ray_sampling),
            ("reflectionMode", &self.reflection_mode),
        ] {
            if let Some(value) = value {
                sys.set(c, name, c.str(value));
            }
        }
        if self.sampling_counters {
            sys.set(c, "samplingCounters", c.num(1.));
        }
        for (name, value) in [
            ("reflectionBounces", self.bounces),
            ("diffuseBounces", self.diffuse_bounces),
            ("maxShadowLights", self.shadow_lights),
            ("reflectionSamples", self.reflection_samples),
            ("maxTransparentLayers", self.transparent_layers),
            ("maxTransmissionCrossings", self.transmission_crossings),
        ] {
            if let Some(n) = value {
                sys.set(c, name, c.num(n as f64));
            }
        }
        if self.reflection_counters {
            sys.set(c, "reflectionCounters", c.num(1.));
        }
        for (name, value) in [
            ("renderScale", self.render_scale),
            ("targetFps", self.target_fps.map(f64::from)),
            ("maxRenderPixels", self.max_render_pixels.map(f64::from)),
            ("rayScale", self.ray_scale),
            ("shadowRayScale", self.shadow_ray_scale),
            ("diffuseRayScale", self.diffuse_ray_scale),
            ("reflectionRayScale", self.reflection_ray_scale),
        ] {
            if let Some(scale) = value {
                sys.set(c, name, c.num(scale));
            }
        }
        if let Some(t) = self.at {
            sys.set(c, "at", c.num(t));
        }
        if let Some(t) = self.duration {
            sys.set(c, "duration", c.num(t));
        }
        sys.set(c, "mode", c.str(&self.mode));
        sys.set(c, "polished", c.num(self.polished as u8 as f64));
        sys.set(c, "interactive", c.num(self.window as u8 as f64));
        if self.window && !self.smoke && !self.window_bench && !self.bench {
            sys.set(c, "backgroundCompile", c.num(1.));
        }
        sys.set(c, "frames", c.num(self.frames as f64));
        if let Some(dir) = &self.sequence {
            sys.set(c, "sequence", c.str(dir));
        }
    }
}

// Allow a normal 60 Hz refresh plus scheduling slack before switching to
// the owned canvas and paying for a blit. Longer stalls yield to the event
// loop between attempts without starting a second animation callback.
const WINDOW_WAIT: Duration = Duration::from_millis(24);

fn configure_surface(surface: &wgpu::Surface<'_>, config: &wgpu::SurfaceConfiguration) {
    surface.configure(webgpu::device(), config);
    #[cfg(windows)]
    // SAFETY: the guard is scoped to the configured surface. No raw handles
    // escape and no resources or synchronization objects are manipulated.
    if let Some(raw) = unsafe { surface.as_hal::<wgpu::hal::api::Vulkan>() } {
        raw.set_acquire_budget(WINDOW_WAIT);
    }
}

#[derive(Default)]
struct FrameTiming {
    acquire: u64,
    setup: u64,
    callback: u64,
    attempts: u64,
    longest: u64,
}

impl FrameTiming {
    fn record(&mut self, enter: u64, callback: u64, returned: u64, acquire: u64) {
        self.acquire += acquire;
        self.setup += callback - enter;
        self.callback += returned - callback - acquire;
        self.attempts += 1;
        self.longest = self.longest.max(acquire);
    }

    fn parts(&self, previous: u64, returned: u64, encoded: u64, now: u64) -> [u64; 6] {
        [
            returned - previous - self.acquire - self.setup - self.callback,
            self.acquire,
            self.setup,
            self.callback,
            encoded - returned,
            now - encoded,
        ]
    }
}

struct Preview<'a> {
    opts: &'a Opts,
    code: &'a Code,
    /// The page there is now, which these three are of.
    live: Option<Page>,
    ctx: Ctx,
    sys: Value,
    user_entry: bool,
    page: Requests,
    screen: fullscreen::Screen,
    gamepads: Option<gamepads::Gamepads>,
    /// The window cannot be seen: it is minimised or covered, or the session is locked.
    hidden: bool,
    covered: bool,
    minimized: bool,
    focused: bool,
    /// The page's view of the window, as it was last told.
    viewport: Viewport,
    /// What the window has come to, until the page is told.
    resized: Option<Viewport>,
    // Drop the child view before its parent and the native GPU surface.
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    hud: Rc<hud::Hud>,
    #[cfg(windows)]
    session: Option<session::Session>,
    window: Option<Arc<Window>>,
    surface: Option<Rc<wgpu::Surface<'static>>>,
    config: Option<wgpu::SurfaceConfiguration>,
    paused: bool,
    raster: bool,
    polished: bool,
    scene: usize,
    input: u8,
    pointer_lock: pointer_lock::PointerLock,
    /// In the window's pixels, which stay the same when the page's scale changes.
    cursor: Option<[f64; 2]>,
    buttons: u8,
    modifiers: u8,
    half_rays: bool,
    maps: bool,
    sampling: usize,
    reflection: usize,
    warmup: u8,
    last: Option<(bool, bool, bool, usize, bool, bool)>,
    frames: u32,
    start: Instant,
    previous_present_us: u64,
    present_times: Vec<u64>,
    present_parts: Vec<[u64; 6]>,
    timing: FrameTiming,
    acquire_attempts: Vec<[u64; 2]>,
    bounded_present: bool,
    clock: FrameClock,
    /// The display that the window is on, or its rate, may have changed.
    moved: bool,
}

impl Preview<'_> {
    fn direct_pointer(&self) -> bool {
        #[cfg(target_os = "windows")]
        if self.pointer_lock.active {
            return true;
        }
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if self.hud.active() {
            return false;
        }
        self.user_entry
    }

    /// Whether the host keeps a key of the application's from it.
    fn host_key(&mut self, code: &str, pressed: bool, repeat: bool) -> bool {
        let once = pressed && !repeat;
        match code {
            "Escape" => return self.escape(pressed, repeat),
            _ if !self.opts.demo.shortcuts => return false,
            "F6" if once => self.raster = !self.raster,
            "F7" if once => self.half_rays = !self.half_rays,
            "F8" if once => self.next_reflection(),
            "F9" if once => self.next_sampling(),
            "F6" | "F7" | "F8" | "F9" => {}
            _ => return false,
        }
        true
    }

    /// Another page takes this one's place, in the same window and on the same device. As in browsers it starts without
    /// the full screen, the pointer and the controllers, which are for the player to give again.
    fn next_page(&mut self) -> Result<(), String> {
        self.release_pointer_lock();
        let visit = leave(self.ctx);
        webgpu::wait_present();
        self.live = None;
        let page = Page::open(self.opts, self.viewport.logical(), self.viewport.scale, Some(&visit));
        (self.ctx, self.sys, self.page) = (page.c, page.sys, page.asks.clone());
        self.live = Some(page);
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        self.hud.restart().map_err(|e| e.to_string())?;
        self.run_page()?;
        if let Some(pads) = &mut self.gamepads {
            pads.forget();
        }
        self.cursor = None;
        self.buttons = 0;
        self.last = None;
        // (It hears at once if it cannot be seen, or has not the focus.)
        self.hidden = false;
        self.focused = true;
        Ok(())
    }

    fn run_page(&self) -> Result<(), String> {
        // (A measurement of the window has only its canvas.)
        #[cfg(windows)]
        if !self.opts.demo.window_bench {
            self.hud.install(self.ctx, self.sys);
        }
        let ran = self.live.as_ref().is_some_and(|page| page.run(self.opts, self.code));
        if ran { Ok(()) } else { Err("the page's script failed".into()) }
    }

    /// A window can pass through several sizes at once, as on its way to the full screen. The page hears of the last.
    fn sync_size(&mut self) -> Result<(), String> {
        let Some(viewport) = self.resized.take() else { return Ok(()) };
        let size = viewport.size;
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        self.hud.resize(size).map_err(|e| e.to_string())?;
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        self.hud.scale(viewport.scale).map_err(|e| e.to_string())?;
        self.last = None;
        if let (Some(config), Some(surface)) = (&mut self.config, &self.surface)
            && (size.width, size.height) != (config.width, config.height)
        {
            config.width = size.width;
            config.height = size.height;
            webgpu::wait_present();
            configure_surface(surface, config);
        }
        if viewport != self.viewport {
            self.viewport = viewport;
            let (width, height) = viewport.logical();
            self.window_event_js("resize", &[width, height, viewport.scale]);
        }
        Ok(())
    }

    /// Whether the player's keys go to this window: to itself, or to the system's view that shows the page's controls.
    fn has_focus(&self) -> bool {
        let focused = self.window.as_ref().is_some_and(|w| w.has_focus());
        #[cfg(target_os = "windows")]
        let focused = focused || self.hud.foreground();
        // (Windows takes a moment to put another window in front of one that was minimised.)
        focused && !self.minimized
    }

    /// Tells the page when its window gets the focus, and when it loses it. Between the two parts of the window it moves
    /// without a word.
    fn sync_focus(&mut self) {
        if self.has_focus() == self.focused {
            return;
        }
        self.focused = !self.focused;
        if self.focused {
            self.window_event_js("focus", &[]);
            return;
        }
        self.forget_escape();
        self.input = 0;
        self.modifiers = 0;
        if self.user_entry && self.buttons != 0 {
            self.buttons = 0;
            self.pointer("pointercancel", -1, [0.; 2]);
        }
        self.release_pointer_lock();
        self.cursor = None;
        self.window_event_js("blur", &[]);
    }

    /// The page looks after what it was given: an element it took out holds neither the screen nor the pointer.
    fn check_page(&self) {
        let c = self.ctx;
        let check = self.sys.get(c, "check");
        if check.is_function(c)
            && let Err(e) = c.call(check, Some(self.sys), &[])
        {
            eprintln!("[hybrid] page check: {e}");
        }
    }

    /// Tells the page when its window can no longer be seen, and when it can again.
    fn sync_visibility(&mut self) {
        let mut hidden = self.minimized || self.covered;
        #[cfg(windows)]
        {
            hidden |= self.session.as_ref().is_some_and(session::Session::locked);
        }
        if hidden != self.hidden && self.opts.demo.attended() {
            self.hidden = hidden;
            self.window_event_js("visibility", &[f64::from(!hidden)]);
        }
    }

    fn title(&self) -> String {
        let c = self.ctx;
        std::env::var("THREERT_WINDOW_TITLE")
            .ok()
            .or_else(|| packaged(&self.opts.script, "name"))
            .or_else(|| Some(c.global().get(c, "document").get(c, "title")).filter(|t| !t.is_undefined(c)).map(|t| t.to_string(c)))
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| "ThreeRT".into())
    }

    fn next_sampling(&mut self) {
        self.sampling = (self.sampling + 1) % RAY_SAMPLING.len();
        self.last = None;
    }

    fn next_reflection(&mut self) {
        self.reflection = (self.reflection + 1) % REFLECTION_MODES.len();
        self.last = None;
    }

    /// The window shows, now that its page has run.
    fn show(&mut self, window: Arc<Window>) -> Result<(), String> {
        window.set_title(&if self.user_entry { self.title() } else { "ThreeRT | WebGPU + hardware ray queries".into() });
        #[cfg(windows)]
        if self.opts.demo.window_bench {
            if session::locked_at_start() {
                eprintln!("[window] locked session, presentation timing may be throttled");
            }
        } else if !self.opts.demo.smoke {
            self.session = session::Session::watch(&window);
        }
        let surface = webgpu::instance()
            .create_surface(window.clone())
            .map_err(|e| e.to_string())?;
        let size = window.inner_size();
        let caps = surface.get_capabilities(webgpu::adapter());
        let mut config = surface
            .get_default_config(webgpu::adapter(), size.width, size.height)
            .ok_or("no compatible surface for the WebGPU adapter")?;
        if caps.formats.contains(&self.opts.format) {
            config.format = self.opts.format;
        }
        if let Some(mode) = self.opts.demo.present_mode {
            if !caps.present_modes.contains(&mode) {
                return Err(format!(
                    "unsupported present mode {mode:?}, available {:?}",
                    caps.present_modes
                ));
            }
            config.present_mode = mode;
        }
        config.usage |= caps.usages & wgpu::TextureUsages::COPY_SRC;
        configure_surface(&surface, &config);
        self.config = Some(config);
        self.resized = Some(Viewport { size, scale: self.viewport.scale });
        if !self.opts.demo.smoke && !self.opts.demo.window_bench {
            window.set_visible(true);
        }
        self.window = Some(window);
        self.surface = Some(Rc::new(surface));
        // (After the window: on Windows both use COM, and the window has to be the first.)
        if self.user_entry && self.opts.demo.attended() {
            self.gamepads = gamepads::Gamepads::open();
        }
        Ok(())
    }

    fn frame(&mut self, el: &ActiveEventLoop) -> Result<(), String> {
        let (Some(surface), Some(win), Some(config)) = (&self.surface, &self.window, &self.config)
        else {
            return Ok(());
        };
        // Timestamp a hidden benchmark only. Separate time spent waiting
        // for the next surface image from the event loop and the JS turn.
        let benchmark = self.opts.demo.window_bench;
        let start = self.start;
        let tick = move || {
            if benchmark { start.elapsed().as_micros() as u64 } else { 0 }
        };
        let enter = tick();
        let logical = self.viewport.logical();
        // Three keeps requesting animation frames during compileAsync, even
        // before it has anything to present. Acquiring and discarding a
        // Vulkan image on every empty callback can exhaust the swapchain.
        let bounded = self.bounded_present;
        let acquired = Rc::new(Cell::new(None));
        let acquire = {
            let slot = acquired.clone();
            let surface = surface.clone();
            move || {
                let before = tick();
                let ready = if bounded {
                    webgpu::wait_present_for(WINDOW_WAIT)
                } else {
                    webgpu::wait_present();
                    true
                };
                let result = if ready {
                    surface.get_current_texture()
                } else {
                    wgpu::CurrentSurfaceTexture::Timeout
                };
                let elapsed = tick() - before;
                let texture = match &result {
                    wgpu::CurrentSurfaceTexture::Success(f)
                    | wgpu::CurrentSurfaceTexture::Suboptimal(f) => Some(f.texture.clone()),
                    _ => None,
                };
                slot.set(Some((result, elapsed)));
                texture
            }
        };
        // A timer, a loader or the initial script may already have drawn
        // into the owned canvas. Present it before advancing the JS loop.
        let pending = webgpu::pending_window_frame();
        let callback = tick();
        if pending {
            if let Some(texture) = acquire() {
                webgpu::set_window_target(&texture, logical.0, logical.1);
            }
        } else {
            webgpu::set_optional_window_surface(
                (config.width, config.height), logical, config.format, move || Ok(acquire()),
            );
            WANT_FRAME.with(|w| w.set(false));
            if self.user_entry {
                self.sys.set(self.ctx, "frameIndex", self.ctx.num(self.frames as f64));
            }
            // A page that waits for the display gets the display's steps. (The others run as fast as they can.)
            if std::mem::take(&mut self.moved) {
                let paced = config.present_mode == wgpu::PresentMode::Fifo && !benchmark && !self.opts.demo.smoke;
                let display = win.current_monitor().filter(|_| paced);
                self.clock.set_refresh(display.and_then(|m| m.refresh_rate_millihertz()));
            }
            let time = self.clock.next(rt::page_now());
            call_rt(self.ctx, "frame", time);
        }
        let _ = webgpu::materialize_window_canvas();
        let returned = tick();
        let Some((result, acquire_us)) = acquired.take() else {
            webgpu::end_window_frame();
            webgpu::clear_window_target();
            if self.user_entry {
                // Keep timer and pipeline completions responsive without
                // spinning on animation callbacks that skip rendering.
                el.set_control_flow(ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(2)));
                return Ok(());
            }
            return Err("no window draw".into());
        };
        if benchmark {
            self.timing.record(enter, callback, returned, acquire_us);
        }
        let (frame, suboptimal) = match result {
            wgpu::CurrentSurfaceTexture::Success(frame) => (frame, false),
            wgpu::CurrentSurfaceTexture::Suboptimal(frame) => (frame, true),
            other => {
                // No image was available. The draw is still pending on the
                // owned canvas, so a one-shot application gets another try.
                webgpu::clear_window_target();
                match other {
                    wgpu::CurrentSurfaceTexture::Lost | wgpu::CurrentSurfaceTexture::Outdated => {
                        configure_surface(surface, config);
                    }
                    wgpu::CurrentSurfaceTexture::Validation => return Err("invalid window surface".into()),
                    _ => {}
                }
                return Ok(());
            }
        };
        let encoded = if suboptimal {
            let result = webgpu::end_window_frame();
            webgpu::clear_window_target();
            let encoded = tick();
            if !result.drew {
                return Err("no window draw".into());
            }
            win.pre_present_notify();
            webgpu::queue().present(frame);
            configure_surface(surface, config);
            encoded
        } else {
            if !webgpu::pending_window_frame() {
                webgpu::end_window_frame();
                webgpu::clear_window_target();
                return Err("no window draw".into());
            }
            win.pre_present_notify();
            let result = webgpu::end_window_frame_present(frame);
            webgpu::clear_window_target();
            let encoded = tick();
            if !result.drew {
                return Err("no window draw".into());
            }
            encoded
        };
        if self.paused {
            el.set_control_flow(ControlFlow::Wait);
        }
        self.frames += 1;
        if self.opts.demo.window_bench {
            // Time successive returns from present, including event handling
            // and swapchain back-pressure. Leave the GPU pipelined as in play.
            // The window is hidden, so these are not scan-out timestamps.
            let now = self.start.elapsed().as_micros() as u64;
            self.present_times.push(now - self.previous_present_us);
            // Charge every retry to this frame, including time spent servicing
            // events. Only a completed present advances the frame count.
            let timing = std::mem::take(&mut self.timing);
            self.present_parts.push(timing.parts(self.previous_present_us, returned, encoded, now));
            self.acquire_attempts.push([timing.attempts, timing.longest]);
            self.previous_present_us = now;
            if self.frames == self.opts.demo.frames {
                webgpu::wait_idle();
                let drain = self.start.elapsed().as_micros() as u64 - now;
                eprintln!(
                    "[swapchain] {}x{} {:?} drain_us={drain}",
                    config.width, config.height, config.present_mode
                );
                eprintln!("[present-us] {:?}", self.present_times);
                eprintln!("[present-parts-us] {:?}", self.present_parts);
                eprintln!("[acquire-attempts] {:?}", self.acquire_attempts);
                el.exit();
            }
        }
        if self.opts.demo.smoke {
            if self.frames == 2 || self.frames == 4 {
                self.raster = !self.raster;
            }
            if !self.user_entry && self.frames == 3 {
                self.polished = !self.polished;
                self.maps = true;
            }
            if self.frames == 5 || self.frames == 14 {
                self.half_rays = !self.half_rays;
            }
            if self.user_entry && matches!(self.frames, 7 | 10) {
                self.key("KeyW", "w", self.frames == 7, false);
            }
            if self.user_entry && self.frames == 8 {
                let at = |x: f64, y: f64| Some([x, y].map(|v| v * self.viewport.scale));
                let (from, to) = (at(60., 60.), at(85., 69.));
                self.cursor = from;
                self.buttons = 1;
                self.pointer("pointerdown", 0, [0.; 2]);
                self.cursor = to;
                self.pointer("pointermove", -1, [25., 9.]);
                self.buttons = 0;
                self.pointer("pointerup", 0, [0.; 2]);
                self.pointer("wheel", 0, [0., -100.]);
            }
            if self.frames == 11 {
                let _ = win
                    .request_inner_size(PhysicalSize::new(config.width + 32, config.height + 16));
            }
            if !self.user_entry && [6, 9, 12, 15].contains(&self.frames) {
                self.scene = (self.scene + 1) % SCENES.len();
            }
            if matches!(self.frames, 7 | 12 | 16) {
                self.next_sampling();
            }
            if matches!(self.frames, 6 | 10 | 15) {
                self.next_reflection();
            }
            if self.frames == 18 {
                if self.user_entry {
                    eprintln!("[hybrid] presented 18 application frames");
                } else {
                    eprintln!(
                        "[hybrid] presented 18 frames with two mode changes and all five scenes"
                    );
                }
                el.exit();
            }
        }
        Ok(())
    }

    fn window_event_js(&self, name: &str, data: &[f64]) {
        let c = self.ctx;
        let rt = c.global().get(c, "__rt");
        let args: Vec<_> = std::iter::once(c.str(name)).chain(data.iter().map(|&n| c.num(n))).collect();
        if let Err(e) = c.call(rt.get(c, "windowEvent"), Some(rt), &args) {
            eprintln!("[hybrid] window callback: {e}");
        }
    }

    fn pointer(&self, event: &str, button: i16, delta: [f64; 2]) {
        let c = self.ctx;
        let [x, y] = self.cursor.unwrap_or_default().map(|v| v / self.viewport.scale);
        let args = [
            c.str(event),
            c.num(x),
            c.num(y),
            c.num(button as f64),
            c.num(self.buttons as f64),
            c.num(delta[0]),
            c.num(delta[1]),
            c.num(self.modifiers as f64),
        ];
        if let Err(e) = c.call(self.sys.get(c, "pointer"), Some(self.sys), &args) {
            eprintln!("[hybrid] pointer callback: {e}");
        }
    }

    fn key(&self, code: &str, key: &str, pressed: bool, repeat: bool) {
        let c = self.ctx;
        let f = self.sys.get(c, "key");
        let args = [
            c.str(code),
            c.str(key),
            c.num(pressed as u8 as f64),
            c.num(repeat as u8 as f64),
            c.num(self.modifiers as f64),
        ];
        if let Err(e) = c.call(f, Some(self.sys), &args) {
            eprintln!("[hybrid] keyboard callback: {e}");
        }
    }

    fn fail(&self, el: &ActiveEventLoop, reason: &str) {
        eprintln!("[hybrid] preview: {reason}");
        EXIT.with(|v| v.set(Some(1)));
        el.exit();
    }
}

/// What the event loop brings, once the page and its window are there.
impl Preview<'_> {
    fn device_event(&mut self, event: DeviceEvent) {
        if self.pointer_lock.active
            && let DeviceEvent::MouseMotion { delta } = event
        {
            let c = self.ctx;
            let motion = self.sys.get(c, "pointerMotion");
            // The mouse reports in the screen's pixels, and a page's `movementX` is in its own.
            let [x, y] = [delta.0, delta.1].map(|v| v / self.viewport.scale);
            if let Err(e) = c.call(motion, Some(self.sys), &[c.num(x), c.num(y)]) {
                eprintln!("[hybrid] pointer motion: {e}");
            }
        }
    }

    fn exiting(&mut self) {
        webgpu::wait_present();
        self.release_pointer_lock();
    }

    fn window_event(&mut self, el: &ActiveEventLoop, event: WindowEvent) {
        match event {
            WindowEvent::CloseRequested => el.exit(),
            WindowEvent::Occluded(covered) => self.covered = covered,
            // The keys that were down as the focus came or went. In browsers a page hears of keys as they move.
            WindowEvent::KeyboardInput { is_synthetic: true, .. } => {}
            WindowEvent::ModifiersChanged(mods) if self.user_entry => {
                let m = mods.state();
                self.modifiers = (m.shift_key() as u8)
                    | (m.control_key() as u8) << 1
                    | (m.alt_key() as u8) << 2
                    | (m.super_key() as u8) << 3;
            }
            WindowEvent::CursorMoved { position, .. }
                if self.direct_pointer() && !self.pointer_lock.active =>
            {
                let (x, y) = (position.x, position.y);
                let [px, py] = self.cursor.replace([x, y]).unwrap_or([x, y]);
                self.pointer("pointermove", -1, [x - px, y - py].map(|v| v / self.viewport.scale));
            }
            WindowEvent::MouseInput { state, button, .. } if self.direct_pointer() => {
                let (index, bit) = match button {
                    MouseButton::Left => (0, 1),
                    MouseButton::Middle => (1, 4),
                    MouseButton::Right => (2, 2),
                    MouseButton::Back => (3, 8),
                    MouseButton::Forward => (4, 16),
                    _ => return,
                };
                if state.is_pressed() {
                    self.buttons |= bit;
                    self.pointer("pointerdown", index, [0.; 2]);
                } else if self.buttons & bit != 0 || self.pointer_lock.active {
                    self.buttons &= !bit;
                    self.pointer("pointerup", index, [0.; 2]);
                }
            }
            WindowEvent::MouseWheel { delta, .. } if self.direct_pointer() => {
                let pixels = match delta {
                    MouseScrollDelta::LineDelta(x, y) => [-40. * x as f64, -40. * y as f64],
                    MouseScrollDelta::PixelDelta(p) => [-p.x / self.viewport.scale, -p.y / self.viewport.scale],
                };
                self.pointer("wheel", 0, pixels);
            }
            WindowEvent::KeyboardInput { event, .. } if self.user_entry => {
                let PhysicalKey::Code(code) = event.physical_key else {
                    return;
                };
                let pressed = event.state == ElementState::Pressed;
                // The names are the web's, but for these.
                let code = match code {
                    KeyCode::SuperLeft => "MetaLeft".into(),
                    KeyCode::SuperRight => "MetaRight".into(),
                    code => format!("{code:?}"),
                };
                if self.host_key(&code, pressed, event.repeat) {
                    return;
                }
                let key = match &event.logical_key {
                    Key::Character(s) => s.to_string(),
                    Key::Named(NamedKey::Space) => " ".to_string(),
                    Key::Named(NamedKey::Super) => "Meta".to_string(),
                    Key::Named(k) => format!("{k:?}"),
                    _ => String::new(),
                };
                self.key(&code, &key, pressed, event.repeat);
            }
            WindowEvent::KeyboardInput { event, .. } if !event.repeat => {
                let pressed = event.state == ElementState::Pressed;
                match event.physical_key {
                    PhysicalKey::Code(
                        key @ (KeyCode::ArrowLeft
                        | KeyCode::KeyA
                        | KeyCode::ArrowRight
                        | KeyCode::KeyD
                        | KeyCode::ArrowUp
                        | KeyCode::KeyW),
                    ) => {
                        let bit = match key {
                            KeyCode::KeyA | KeyCode::ArrowLeft => 1,
                            KeyCode::KeyD | KeyCode::ArrowRight => 2,
                            _ => 4,
                        };
                        if pressed {
                            self.input |= bit;
                        } else {
                            self.input &= !bit;
                        }
                    }
                    _ if !pressed => {}
                    PhysicalKey::Code(KeyCode::Digit1) => self.scene = 0,
                    PhysicalKey::Code(KeyCode::Digit2) => self.scene = 1,
                    PhysicalKey::Code(KeyCode::Digit3) => self.scene = 2,
                    PhysicalKey::Code(KeyCode::Digit4) => self.scene = 3,
                    PhysicalKey::Code(KeyCode::Digit5) => self.scene = 4,
                    PhysicalKey::Code(KeyCode::Escape) => el.exit(),
                    PhysicalKey::Code(KeyCode::Space) => self.raster = !self.raster,
                    PhysicalKey::Code(KeyCode::KeyP) => self.paused = !self.paused,
                    PhysicalKey::Code(KeyCode::KeyF) => self.polished = !self.polished,
                    PhysicalKey::Code(KeyCode::F8) => self.next_reflection(),
                    PhysicalKey::Code(KeyCode::F9) => self.next_sampling(),
                    PhysicalKey::Code(KeyCode::KeyQ) => self.half_rays = !self.half_rays,
                    PhysicalKey::Code(KeyCode::KeyM) => {
                        self.maps = !self.maps;
                        self.raster = true;
                    }
                    _ => {}
                }
            }
            // The window moved to another monitor, or the player changed the setting. (The size may stay as it is.)
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                self.moved = true;
                let size = self.resized.unwrap_or(self.viewport).size;
                self.resized = Some(Viewport { size, scale: page_scale(self.opts, scale_factor) });
            }
            // (A minimised window can have no size.)
            WindowEvent::Resized(size) if size.width != 0 && size.height != 0 => {
                let scale = self.resized.unwrap_or(self.viewport).scale;
                self.resized = Some(Viewport { size, scale });
            }
            WindowEvent::Moved(_) => self.moved = true,
            WindowEvent::RedrawRequested if self.paused => self.last = None,
            _ => {}
        }
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        // winit may finish the current event cycle after CloseRequested or exit().
        if el.exiting() {
            return;
        }
        rt::drain();
        jsc::chores(self.ctx);
        webgpu::poll();
        if webgpu::idle_until_callback(Duration::ZERO) {
            call_rt(self.ctx, "gpu", rt::page_now());
        }
        let now = rt::page_now();
        if WAKE_AT.with(|w| w.get()) <= now + 0.5 {
            WAKE_AT.with(|w| w.set(f64::INFINITY));
            rt::run_timers(self.ctx, now).unwrap_or_else(|e| eprintln!("[js] {e}"));
        }
        // DOM work must also run on an idle menu or after a one-shot draw.
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        if self.user_entry && !self.opts.demo.window_bench
            && let Err(error) = self.pump_hud(now)
        {
            self.fail(el, &format!("DOM overlay: {error}"));
            return;
        }
        if el.exiting() || EXIT.with(|e| e.get()).is_some() {
            el.exit();
            return;
        }
        if let Err(e) = self.sync_size() {
            self.fail(el, &e);
            return;
        }
        if self.user_entry {
            self.check_page();
            self.sync_fullscreen();
        }
        // (The next page starts with the size it will have.)
        if self.page.navigate.get() && self.windowed() {
            self.page.navigate.set(false);
            if let Err(e) = self.next_page() {
                self.fail(el, &e);
                return;
            }
        }
        self.sync_pointer_lock();
        self.sync_gamepads();
        // (Asked for, since no event says so on every system.)
        self.minimized = self.window.as_ref().is_some_and(|w| w.is_minimized() == Some(true));
        // As in browsers, a page loses the focus before it is hidden, and has it again after it is seen.
        if self.focused {
            self.sync_focus();
        }
        self.sync_visibility();
        self.sync_focus();
        if (self.opts.demo.smoke || self.opts.demo.window_bench)
            && self.start.elapsed().as_secs_f64() > self.opts.timeout
        {
            self.fail(el, "window test timeout");
            return;
        }
        if self.hidden {
            // Leave both one-shot draws and animation requests pending. Input,
            // timers and completions still run until the window can be seen.
            el.set_control_flow(ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(32)));
            return;
        }
        if !WANT_FRAME.with(|w| w.get()) && !webgpu::pending_window_frame() {
            el.set_control_flow(ControlFlow::WaitUntil(
                Instant::now() + Duration::from_millis(2),
            ));
            return;
        }
        el.set_control_flow(ControlFlow::Poll);
        let state = (
            self.raster,
            self.paused,
            self.polished,
            self.scene,
            self.half_rays,
            self.maps,
        );
        if self.paused && self.last == Some(state) && self.warmup == 0
            && !webgpu::pending_window_frame()
        {
            el.set_control_flow(ControlFlow::Wait);
            return;
        }
        self.sys
            .set(self.ctx, "input", self.ctx.num(self.input as f64));
        // Let a paused sample settle after changing the sampling policy.
        // Paused application entries do not receive synthetic game ticks.
        self.warmup = if self.paused && self.last != Some(state) && !self.user_entry {
            if self.sampling != 0 {
                11
            } else {
                u8::from(self.reflection != 0)
            }
        } else {
            self.warmup.saturating_sub(1)
        };
        if self.last != Some(state) {
            let reflection = REFLECTION_MODES[self.reflection];
            let sampling = RAY_SAMPLING[self.sampling];
            self.sys
                .set(self.ctx, "raySampling", self.ctx.str(sampling));
            self.sys
                .set(self.ctx, "reflectionMode", self.ctx.str(reflection));
            self.last = Some(state);
            let hw = webgpu::device().features().contains(webgpu::ray::FEATURES);
            let mode = if self.raster || !hw {
                if self.maps { "maps" } else { "raster" }
            } else if matches!(self.opts.demo.mode.as_str(), "raster" | "maps") {
                "hybrid"
            } else {
                &self.opts.demo.mode
            };
            self.sys.set(self.ctx, "mode", self.ctx.str(mode));
            self.sys.set(
                self.ctx,
                "rayScale",
                self.ctx.num(if self.half_rays { 0.5 } else { 1.0 }),
            );
            self.sys
                .set(self.ctx, "scene", self.ctx.str(SCENES[self.scene]));
            self.sys
                .set(self.ctx, "paused", self.ctx.num(self.paused as u8 as f64));
            self.sys.set(
                self.ctx,
                "polished",
                self.ctx.num(self.polished as u8 as f64),
            );
            if let Some(window) = &self.window {
                let state = if self.paused { "paused" } else { "playing" };
                let action = [
                    "A/D steer   W boost",
                    "",
                    "",
                    "F floor",
                    "A/D orbit   W zoom",
                ][self.scene];
                let quality = if self.half_rays { "half" } else { "full" };
                if self.user_entry {
                    if self.opts.demo.shortcuts {
                        window.set_title(&format!("{}  |  {mode}      F6 RT   F7 rays ({quality})   F8 {reflection}   F9 {sampling}", self.title()));
                    }
                } else {
                    window.set_title(&format!("ThreeRT  |  {}  |  {mode}  |  {state}      1-5 scenes   Space RT   Q rays ({quality})   F8 {reflection}   F9 {sampling}   M maps   P pause   {action}   Esc exit", SCENES[self.scene]));
                }
            }
        }
        if let Err(e) = self.frame(el) {
            self.fail(el, &e);
        }
    }
}

/// The page hears that it goes. Returns what the next one in its place starts from.
fn leave(c: Ctx) -> String {
    let rt = c.global().get(c, "__rt");
    c.call(rt.get(c, "unload"), Some(rt), &[]).map(|visit| visit.to_string(c)).unwrap_or_else(|e| {
        eprintln!("[js] __rt.unload: {e}");
        String::new()
    })
}

impl Drop for Preview<'_> {
    fn drop(&mut self) {
        webgpu::wait_present();
        // (The page's scripts hold on to it. They still run once, as the page goes.)
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        self.hud.close();
    }
}

impl<'a> Preview<'a> {
    /// The window comes first, so that the page starts with the size and the scale it will be shown at.
    fn open(opts: &'a Opts, code: &'a Code, el: &ActiveEventLoop) -> Result<Self, String> {
        let window = placement::open(opts, el)?;
        let viewport = Viewport { size: window.inner_size(), scale: page_scale(opts, window.scale_factor()) };
        let page = Page::open(opts, viewport.logical(), viewport.scale, None);
        let mut preview = Self::new(opts, code, page, viewport, &window);
        preview.run_page()?;
        preview.heed_entry();
        // (A synchronous first draw stays on the canvas until there is a surface to present it to.)
        preview.show(window)?;
        Ok(preview)
    }

    /// What the script says of itself, once it has run.
    fn heed_entry(&mut self) {
        let (c, sys) = (self.ctx, self.sys);
        let choice = |list: &[&str], name| list.iter().position(|&one| one == sys.get(c, name).to_string(c)).unwrap_or(0);
        self.user_entry = sys.get(c, "userEntry").to_i32(c) == 1;
        self.sampling = choice(&RAY_SAMPLING, "raySampling");
        self.reflection = choice(&REFLECTION_MODES, "reflectionMode");
        self.half_rays = sys.get(c, "rayScale").to_num(c) == 0.5;
    }

    #[cfg_attr(target_os = "linux", allow(unused_variables))]
    fn new(opts: &'a Opts, code: &'a Code, page: Page, viewport: Viewport, window: &Arc<Window>) -> Self {
        let (ctx, sys) = (page.c, page.sys);
        Self {
            opts,
            code,
            ctx,
            sys,
            user_entry: false,
            page: page.asks.clone(),
            live: Some(page),
            screen: fullscreen::Screen::default(),
            gamepads: None,
            hidden: false,
            covered: false,
            minimized: false,
            focused: false,
            viewport,
            resized: None,
            pointer_lock: pointer_lock::PointerLock::default(),
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            hud: hud::Hud::new(opts, window, viewport.scale),
            #[cfg(windows)]
            session: None,
            window: None,
            surface: None,
            config: None,
            paused: false,
            warmup: 0,
            sampling: 0,
            reflection: 0,
            scene: opts.demo.scene,
            input: 0,
            cursor: None,
            buttons: 0,
            modifiers: 0,
            raster: matches!(opts.demo.mode.as_str(), "raster" | "maps"),
            maps: opts.demo.mode == "maps",
            half_rays: false,
            polished: opts.demo.polished,
            last: None,
            frames: 0,
            start: Instant::now(),
            previous_present_us: 0,
            present_times: Vec::new(),
            present_parts: Vec::new(),
            timing: FrameTiming::default(),
            acquire_attempts: Vec::new(),
            clock: FrameClock::new(),
            moved: true,
            bounded_present: cfg!(windows) && webgpu::adapter().get_info().backend == wgpu::Backend::Vulkan,
        }
    }
}

/// The program: the event loop's side of the window, which can only open once the loop runs.
struct Program<'a> {
    opts: &'a Opts,
    code: &'a Code,
    preview: Option<Preview<'a>>,
}

impl ApplicationHandler for Program<'_> {
    fn resumed(&mut self, el: &ActiveEventLoop) {
        if self.preview.is_some() {
            return;
        }
        match Preview::open(self.opts, self.code, el) {
            Ok(preview) => self.preview = Some(preview),
            Err(e) => {
                eprintln!("[hybrid] preview: {e}");
                EXIT.with(|v| v.set(Some(1)));
                el.exit();
            }
        }
    }

    fn device_event(&mut self, _: &ActiveEventLoop, _: DeviceId, event: DeviceEvent) {
        if let Some(preview) = &mut self.preview {
            preview.device_event(event);
        }
    }

    fn window_event(&mut self, el: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        if let Some(preview) = &mut self.preview {
            preview.window_event(el, event);
        }
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        if let Some(preview) = &mut self.preview {
            preview.about_to_wait(el);
        }
    }

    fn exiting(&mut self, _: &ActiveEventLoop) {
        if let Some(preview) = &mut self.preview {
            preview.exiting();
        }
    }
}

pub fn run(opts: &Opts, code: &Code) -> i32 {
    let mut program = Program { opts, code, preview: None };
    if let Err(e) = EventLoop::new().and_then(|el| el.run_app(&mut program)) {
        eprintln!("[hybrid] window: {e}");
        return 1;
    }
    let Some(mut preview) = program.preview else {
        return EXIT.with(|e| e.get()).unwrap_or(1);
    };
    let page = preview.live.take();
    drop(preview);
    // (Many games save their progress when their page is told that it goes.)
    if let Some(page) = &page {
        leave(page.c);
    }
    drop(page);
    EXIT.with(|e| e.get()).unwrap_or(0)
}

#[cfg(test)]
mod device_tests {
    use super::Demo;

    fn launch(args: &[&str]) -> Demo {
        let args: Vec<_> = args.iter().map(|s| s.to_string()).collect();
        Demo::parse(&args, |key| {
            let i = args.iter().position(|s| s == key)?;
            args.get(i + 1).cloned()
        })
    }

    const OFF: &str = "app();\n// threert:reconstruction {\"upscaler\":\"off\"}\n";
    const AUTO: &str = "app();\n// threert:reconstruction {\"upscaler\":\"auto\"}\n";
    const RR: &str = "app();\n// threert:reconstruction {\"upscaler\":\"off\",\"denoiser\":\"dlss-rr\"}\n";

    #[test]
    fn choose_extensions_before_running_the_bundle() {
        let default = launch(&[]);
        assert!(!default.allow_dlss(OFF));
        assert!(default.allow_dlss(AUTO));
        assert!(default.allow_dlss(RR));
        assert!(default.allow_dlss("customApp();"));
        assert!(default.allow_dlss("app();\n// threert:reconstruction bad"));
        assert!(!launch(&["--upscaler", "off"]).allow_dlss(AUTO));
        assert!(!launch(&["--upscaler", "fsr"]).allow_dlss(AUTO));
        assert!(launch(&["--upscaler", "dlss"]).allow_dlss(OFF));
        assert!(launch(&["--denoiser", "dlss-rr"]).allow_dlss(OFF));
        assert!(launch(&["--upscaler", "off"]).allow_dlss(RR));
        assert!(!launch(&["--denoiser", "temporal"]).allow_dlss(RR));
    }

    #[cfg(all(windows, feature = "dlss"))]
    #[test]
    fn isolate_bounded_runs_and_tests_but_leave_regular_sessions_alone() {
        assert!(!launch(&[]).test_job);
        assert!(!launch(&["--script", "game.js"]).test_job);
        assert!(launch(&["--test-job"]).test_job);
        assert!(launch(&["--frames", "2"]).test_job);
        assert!(launch(&["--bench"]).test_job);
        assert!(launch(&["--window-bench"]).test_job);
    }

    #[test]
    fn reference_stills_skip_ngx_but_live_presets_and_overrides_keep_it() {
        let demo = "app();\n// threert:reconstruction {\"upscaler\":\"auto\",\"referenceStill\":true}\n";
        assert!(!launch(&["--frames", "1"]).allow_dlss(demo));
        assert!(launch(&["--frames", "1"]).allow_dlss(AUTO));
        assert!(launch(&["--offscreen-bench"]).allow_dlss(demo));
        assert!(launch(&["--live"]).allow_dlss(demo));
        assert!(launch(&["--frames", "1", "--quality", "high"]).allow_dlss(demo));
        assert!(launch(&["--frames", "1", "--upscaler", "dlss"]).allow_dlss(demo));
        assert!(launch(&["--frames", "1", "--denoiser", "dlss-rr"]).allow_dlss(demo));
    }

    #[test]
    fn only_interactive_raster_can_toggle_back_to_tracing() {
        assert!(launch(&["--mode", "raster"]).allow_dlss(AUTO));
        assert!(!launch(&["--mode", "raster", "--frames", "1"]).allow_dlss(AUTO));
        assert!(!launch(&["--mode", "maps", "--window-bench"]).allow_dlss(AUTO));
    }
}

#[cfg(test)]
mod script_tests {
    #[test]
    fn the_page_s_scripts_run_with_all_that_is_said_of_them() {
        let cx = jsc::Context::new("scripts");
        let c = cx.ctx();
        super::install_scripts(c, c.global());
        // The call of runtime/dom/scripts.ts.
        let sum = c.eval("evaluate('var first = 1', 'http://localhost/', {}); evaluate('var second = first + 1', 'http://localhost/', {}); second", "test");
        assert_eq!(sum.map(|v| v.to_num(c)).ok(), Some(2.0));
    }
}

#[cfg(test)]
mod timing_tests {
    use super::FrameTiming;

    #[test]
    fn a_retry_preserves_the_first_callback_and_all_acquire_waits() {
        let mut timing = FrameTiming::default();
        timing.record(110, 115, 140, 20);
        timing.record(150, 151, 159, 8);
        let parts = timing.parts(100, 159, 162, 165);
        assert_eq!(parts, [20, 28, 6, 5, 3, 3]);
        assert_eq!(parts.iter().sum::<u64>(), 65);
        assert_eq!((timing.attempts, timing.longest), (2, 20));
    }
}
