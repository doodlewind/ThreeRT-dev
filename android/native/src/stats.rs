//! The page's statistics on ThreeRT's clients (docs/STATS.md). Each host gives what it measures once a frame; the
//! judgement, the quality controller and the panel are threert-stats', the same as on every other backend.
//!
//! A page reads and declares through `__native.stats` (android/runtime/stats.ts makes `ThreeRT.stats` and
//! `ThreeRT.quality.declare` of it).
use crate::dispatch;
use jsc::{Ctx, Value};
use stats::{Change, Frame, Governor, Identity, Layout, METRICS, Metric, Monitor, Pass};
use std::{
    cell::RefCell,
    time::{Duration, Instant},
};

/// What a host knows about the frame that has just gone to the display.
#[derive(Default, Clone, Copy)]
pub struct Measured {
    pub drew: bool,
    /// The call for the frame, from the first line to the last.
    pub total: Duration,
    /// Of it: scripts, with the calls they make.
    pub scripts: Duration,
    /// Of it: waiting for a picture to draw into.
    pub wait: Duration,
    /// From the last picture to this one, where the host has a better clock than the time of this call.
    pub interval: Option<Duration>,
    pub size: [u32; 2],
    pub format: Option<wgpu::TextureFormat>,
}

/// Pictures of a run for whoever checks a build: only with THREERT_SHOTS=<folder> in the environment.
struct Film {
    name: String,
    every: Duration,
    next: Instant,
    until: Instant,
    count: u32,
    /// Pixels of the display to one of the picture.
    shrink: usize,
}

struct Watch {
    film: Option<Film>,
    monitor: Monitor,
    start: Instant,
    last: Option<Instant>,
    /// What the page's renderer said about this frame.
    said: Frame,
    /// What changes slowly and is read once a second.
    slow: Frame,
    slow_at: Option<Instant>,
    /// The shell's: the thermal state and the display's rate.
    device: Frame,
    /// The GPU's time so far (Metal), or a sample that came back (Vulkan).
    busy: Option<u64>,
    sampled: u64,
    /// What the frame waited for the replay worker, in ns: at its start, then in all.
    waited: u64,
    /// When each pass was last timed, and how often it is, while somebody reads.
    passes_at: Option<Instant>,
    passes_every: Duration,
    collects: bool,
    /// The page builds shaders between its frames. That takes its thread's time and says nothing about the game.
    builds: bool,
    /// Fingers are on the screen, and the panel stays between the controls that packages/three/src/controls.ts and
    /// games lay out for them.
    touch: bool,
}

thread_local! {
    static WATCH: RefCell<Option<Watch>> = const { RefCell::new(None) };
}

fn with<R>(f: impl FnOnce(&mut Watch) -> R) -> Option<R> {
    WATCH.with_borrow_mut(|w| w.as_mut().map(f))
}

/// A page begins. The boot record may name the device (`client.device`, `deviceProfile.soc`) and show the panel.
pub fn begin(boot: &serde_json::Value) {
    webgpu::overlay::hide();
    let info = webgpu::gpu().map(|g| g.adapter.get_info());
    let gpu = info.as_ref().map(|i| i.name.clone()).unwrap_or_default();
    let named = |v: &serde_json::Value| v.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let device = named(&boot["stats"]["device"]).unwrap_or_else(|| gpu.clone());
    let backend = info.map(|i| format!("{:?}", i.backend)).unwrap_or_default();
    let mut monitor = Monitor::new(Identity { device, gpu, backend });
    monitor.shown = boot["stats"]["shown"] == true;
    WATCH.set(Some(Watch {
        film: None,
        monitor,
        start: Instant::now(),
        last: None,
        said: Frame::new(),
        slow: Frame::new(),
        slow_at: None,
        device: Frame::new(),
        busy: None,
        sampled: 0,
        waited: 0,
        passes_at: None,
        passes_every: Duration::from_secs_f64(boot["stats"]["passes"].as_f64().unwrap_or(1.0).clamp(0.1, 1e6)),
        collects: false,
        builds: false,
        touch: boot["stats"]["touch"] == true,
    }));
}

pub fn end() {
    webgpu::overlay::hide();
    WATCH.set(None);
}

/// Somebody looks at the numbers: a person, a page or the controller. Without one nothing is measured that costs time.
fn wanted(w: &Watch) -> bool {
    w.monitor.shown || w.monitor.governor.enabled && !w.monitor.governor.axes.is_empty() || w.collects
}

/// Before the page's frame.
pub fn before() {
    let metal = webgpu::timing::busy_ns().is_some();
    let sample = with(|w| {
        // One frame in eight, and more of them where a second has only a few. Metal says what a frame took without it.
        let slow = w.last.is_some_and(|_| w.monitor.history.since(w.monitor.history.count().saturating_sub(1)).any(|f| f.get(Metric::Interval).is_some_and(|ms| ms > 25.0)));
        w.sampled += 1;
        w.waited = webgpu::waited();
        // Now and then each pass. The controller has no use for it.
        let passes = (w.monitor.shown || w.collects) && w.passes_at.is_none_or(|t| t.elapsed() > w.passes_every);
        let due = wanted(w) && if metal { passes } else { w.sampled % if slow { 3 } else { 8 } == 0 };
        due.then_some(passes)
    });
    if let Some(Some(passes)) = sample {
        if webgpu::timing::frame::begin(0, passes) && passes {
            with(|w| w.passes_at = Some(Instant::now()));
        }
    }
}

/// A pass of the page as people would call it: by the material it draws, or by what it draws into if it is many.
fn pass(p: &serde_json::Value) -> Option<Pass> {
    let target = if p["colors"][0].is_object() { &p["colors"][0] } else { &p["depth"] };
    let size = ["width", "height"].map(|k| target[k].as_u64().unwrap_or(0) as u32);
    // three.js: "renderPipeline_Bloom_highPass_12".
    let plain = |label: &str| {
        let label = label.strip_prefix("renderPipeline_").or(label.strip_prefix("computePipeline_")).unwrap_or(label);
        label.trim_end_matches(|c: char| c.is_ascii_digit()).trim_end_matches('_').to_owned()
    };
    let mut names: Vec<String> = p["labels"].as_array()?.iter().filter_map(|l| Some(plain(l.as_str()?))).collect();
    names.dedup();
    let name = match (p["kind"].as_str()?, names.len(), p["colors"][0].is_object()) {
        ("render", 1, _) if p["draws"].as_u64() == Some(1) => names.remove(0),
        ("render", 0, true) if p["draws"].as_u64() <= Some(1) => format!("{} pass", target["format"].as_str().unwrap_or("full")),
        ("render", _, true) => "scene".to_owned(),
        ("render", ..) => "shadows".to_owned(),
        (kind, 0, _) => kind.to_owned(),
        _ => names.remove(0),
    };
    Some(Pass { name, ms: p["ns"].as_u64()? as f32 / 1e6, draws: p["draws"].as_u64()? as u32, size })
}

/// After the page's frame, before it goes to the display.
pub fn drawn() {
    webgpu::timing::frame::end();
    with(|w| w.waited = webgpu::waited().saturating_sub(w.waited));
}

fn ms(d: Duration) -> f32 {
    d.as_secs_f32() * 1000.0
}

/// After the frame has gone to the display. Tells the page what to change.
pub fn after(c: Ctx, m: Measured, s: &webgpu::Stats) -> Result<(), String> {
    let sample = webgpu::timing::frame::take();
    let gpu = sample.as_ref().and_then(|s| Some(s.ns? as f32 / 1e6));
    if let Some(sample) = sample.filter(|s| !s.passes.is_empty()) {
        with(|w| w.monitor.passes(sample.passes.iter().filter_map(pass)));
    }
    if !m.drew {
        return Ok(());
    }
    if with(|w| wanted(w)) == Some(true) {
        // The page's renderer knows its scene: `ThreeRT.stats.source`.
        let stats = c.global().get(c, "__native").get(c, "stats");
        let collect = stats.get(c, "collect");
        if collect.is_function(c) {
            c.call(collect, None, &[])?;
        }
    }
    let now = Instant::now();
    let Some((changes, target)) = with(|w| {
        let at = now.duration_since(w.start).as_micros() as u64;
        let mut f = std::mem::take(&mut w.said);
        if let Some(last) = w.last.replace(now) {
            let gap = m.interval.unwrap_or(now - last);
            if gap > Duration::from_millis(2500) {
                // Loading, a covered window, a sleeping device.
                w.monitor.pause();
            } else {
                f.set(Metric::Interval, ms(gap));
            }
        }
        // The page waits for a picture to draw into, and for the worker that is still busy with the frame before.
        let join = Duration::from_nanos(w.waited);
        let native = Duration::from_nanos((s.finish_ns + s.submit_ns + s.write_ns).saturating_sub(s.replay_wait_ns));
        let wait = m.wait + join;
        let cpu = m.total.saturating_sub(wait);
        f.set(Metric::Cpu, ms(cpu)).set(Metric::Wait, ms(wait));
        f.set(Metric::Script, ms(m.scripts.saturating_sub(native + wait)));
        f.set(Metric::Encode, ms(native + m.total.saturating_sub(m.scripts.max(wait))).min(ms(cpu)));
        if s.replay_ns > 0 {
            f.set(Metric::Worker, s.replay_ns as f32 / 1e6);
        }
        match webgpu::timing::busy_ns() {
            Some(total) => {
                if let Some(before) = w.busy.replace(total) {
                    f.set(Metric::Gpu, (total - before) as f32 / 1e6);
                }
            }
            None => {
                if let Some(gpu) = gpu {
                    f.set(Metric::Gpu, gpu);
                }
            }
        }
        f.set(Metric::Draws, s.draws as f32).set(Metric::States, s.states as f32);
        f.set(Metric::Passes, s.passes as f32);
        // Only the GPU knows how much an indirect draw draws.
        if s.indirect == 0 {
            f.set(Metric::Vertices, s.vertices as f32);
        }
        f.set(Metric::Uploads, s.writes as f32).set(Metric::UploadBytes, s.write_bytes as f32);
        f.set(Metric::Pipelines, (s.pipelines + s.async_pipelines) as f32).set(Metric::PipelineMs, s.pipeline_ns as f32 / 1e6);
        if w.builds {
            f.set(Metric::PipelineMs, ms(cpu).max(s.pipeline_ns as f32 / 1e6));
        }
        f.set(Metric::Width, m.size[0] as f32).set(Metric::Height, m.size[1] as f32);
        if wanted(w) && w.slow_at.is_none_or(|t| now - t > Duration::from_secs(1)) {
            w.slow_at = Some(now);
            w.slow = Frame::new();
            if let Some(n) = system::memory::footprint() {
                w.slow.set(Metric::Memory, n as f32);
            }
            if let Some(n) = system::memory::available() {
                w.slow.set(Metric::MemoryFree, n as f32);
            }
        }
        f.fill(&w.slow);
        f.fill(&w.device);
        let changes = w.monitor.frame(at, f);
        (changes, w.monitor.governor.target())
    }) else {
        return Ok(());
    };
    for change in changes {
        let axis = if change.axis == Change::RATE { -1 } else { change.axis as i64 };
        dispatch(c, &format!(r#"{{"type":"quality","axis":{axis},"level":{},"target":{target}}}"#, change.level), None)?;
    }
    film(now);
    if let Some(format) = m.format {
        with(|w| match w.monitor.panel(m.size, Layout::of(m.size, w.touch.then_some([10, 57]))) {
            None => webgpu::overlay::hide(),
            Some((image, true)) => {
                webgpu::overlay::show(image.width as u32, image.height as u32, image.at.map(|v| v as u32), format, &image.pixels);
            }
            Some(_) => {}
        });
    }
    Ok(())
}

fn film(now: Instant) {
    let due = with(|w| {
        let f = w.film.as_mut().filter(|f| now >= f.next)?;
        f.next = now.max(f.next + f.every);
        f.count += 1;
        let due = (format!("{}-{:04}.png", f.name, f.count), f.shrink);
        if now + f.every > f.until {
            w.film = None;
        }
        Some(due)
    });
    let (Some(Some((name, shrink))), Some(folder)) = (due, std::env::var_os("THREERT_SHOTS")) else { return };
    // A path without a leading slash is in the home folder, which is an iPhone app's container.
    let path = std::path::Path::new(&std::env::var_os("HOME").unwrap_or_default()).join(folder).join(name);
    webgpu::overlay::shoot(Box::new(move |w, h, rgba| {
        std::thread::spawn(move || {
            if let Err(e) = std::fs::write(&path, png(w as usize, h as usize, shrink, &rgba)) {
                log::warn!("{}: {e}", path.display());
            }
        });
    }));
}

/// An RGB picture, each pixel the mean of `n` by `n`.
fn png(w: usize, h: usize, n: usize, rgba: &[u8]) -> Vec<u8> {
    use std::io::Write;
    let (ow, oh) = (w / n, h / n);
    let mut raw = Vec::with_capacity((3 * ow + 1) * oh);
    for y in 0..oh {
        raw.push(0);
        for x in 0..ow {
            for c in 0..3 {
                let sum: usize = (0..n * n).map(|i| rgba[4 * ((y * n + i / n) * w + x * n + i % n) + c] as usize).sum();
                raw.push((sum / (n * n)) as u8);
            }
        }
    }
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    let _ = z.write_all(&raw);
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    let mut chunk = |kind: &[u8], data: &[u8]| {
        let mut crc = flate2::Crc::new();
        crc.update(kind);
        crc.update(data);
        for part in [&(data.len() as u32).to_be_bytes()[..], kind, data, &crc.sum().to_be_bytes()] {
            out.extend_from_slice(part);
        }
    };
    let mut head = Vec::new();
    head.extend((ow as u32).to_be_bytes());
    head.extend((oh as u32).to_be_bytes());
    head.extend([8, 2, 0, 0, 0]);
    chunk(b"IHDR", &head);
    chunk(b"IDAT", &z.finish().unwrap_or_default());
    chunk(b"IEND", &[]);
    out
}

fn declare(text: &str) -> Result<String, String> {
    let governor = Governor::declare(text)?;
    with(|w| {
        w.monitor.governor = governor;
        w.monitor.pause();
        w.monitor.json()
    })
    .ok_or_else(|| "No page".into())
}

pub fn install(c: Ctx, native: Value) {
    let stats = c.object();
    let def = |name, f| stats.set(c, name, f);
    let keys: Vec<Value> = METRICS.iter().map(|m| c.str(m.key)).collect();
    stats.set(c, "metrics", c.array(&keys));
    def(
        "set",
        c.function(|c, _, a| {
            let (index, value) = (a.first().map_or(f64::NAN, |v| v.to_num(c)), a.get(1).map_or(f64::NAN, |v| v.to_num(c)));
            if let Some(info) = METRICS.get(index as usize).filter(|_| index >= 0.0) {
                with(|w| w.said.set(info.metric, value as f32).get(info.metric));
            }
            Ok(c.undefined())
        }),
    );
    // What the shell knows about the device: metric, value. It holds until the shell says something else.
    def(
        "device",
        c.function(|c, _, a| {
            let key = a.first().map(|v| v.to_string(c)).unwrap_or_default();
            let value = a.get(1).map_or(f64::NAN, |v| v.to_num(c));
            if let Some(m) = Metric::from_key(&key) {
                with(|w| w.device.set(m, value as f32).get(m));
            }
            Ok(c.undefined())
        }),
    );
    def(
        "show",
        c.function(|c, _, a| {
            let on = a.first().filter(|v| !v.is_undefined(c)).map(|v| v.to_bool(c));
            Ok(c.bool(with(|w| {
                w.monitor.shown = on.unwrap_or(w.monitor.shown);
                w.monitor.shown
            }) == Some(true)))
        }),
    );
    // The page reads the numbers itself: measure although nobody watches.
    def(
        "measure",
        c.function(|c, _, a| {
            let on = a.first().is_some_and(|v| v.to_bool(c));
            with(|w| w.collects = on);
            Ok(c.undefined())
        }),
    );
    def(
        "builds",
        c.function(|c, _, a| {
            let on = a.first().is_some_and(|v| v.to_bool(c));
            with(|w| w.builds = on);
            Ok(c.undefined())
        }),
    );
    def(
        "backend",
        c.function(|c, _, a| {
            let mode = a.first().map(|v| v.to_string(c)).unwrap_or_default();
            with(|w| {
                let own = w.monitor.identity.backend.split(" · ").next().unwrap_or_default().to_owned();
                w.monitor.identity.backend = if mode.is_empty() { own } else { format!("{own} · {mode}") };
            });
            Ok(c.undefined())
        }),
    );
    def("json", c.function(|c, _, _| Ok(with(|w| w.monitor.json()).map_or(c.null(), |s| c.str(&s)))));
    def("declare", c.function(|c, _, a| Ok(c.str(&declare(&a.first().ok_or("Expected a declaration")?.to_string(c))?))));
    // (axis, level): somebody chooses. (on): the controller works or rests.
    def(
        "choose",
        c.function(|c, _, a| {
            let n = |i: usize| a.get(i).map_or(-1.0, |v| v.to_num(c));
            let (axis, level) = (n(0), n(1));
            let change = with(|w| {
                let now = w.start.elapsed().as_micros() as u64;
                (axis >= 0.0 && level >= 0.0).then(|| w.monitor.governor.set(axis as usize, level as usize, now)).flatten()
            });
            Ok(change.flatten().map_or(c.null(), |x| c.num(x.level as f64)))
        }),
    );
    def(
        "adapt",
        c.function(|c, _, a| {
            let on = a.first().is_some_and(|v| v.to_bool(c));
            with(|w| {
                w.monitor.governor.enabled = on;
                w.monitor.pause();
            });
            Ok(c.undefined())
        }),
    );
    // (name, pictures a second, seconds, shrink): a check's pictures, see Film.
    def(
        "film",
        c.function(|c, _, a| {
            let n = |i: usize, or: f64| a.get(i).map_or(or, |v| v.to_num(c));
            let name: String = a.first().map(|v| v.to_string(c)).unwrap_or_default();
            let name = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
            let (rate, seconds, shrink) = (n(1, 1.0).clamp(0.01, 120.0), n(2, 0.0).clamp(0.0, 3600.0), n(3, 1.0).clamp(1.0, 16.0));
            let now = Instant::now();
            let film = Film {
                name,
                every: Duration::from_secs_f64(1.0 / rate),
                next: now,
                until: now + Duration::from_secs_f64(seconds),
                count: 0,
                shrink: shrink as usize,
            };
            with(|w| w.film = std::env::var_os("THREERT_SHOTS").map(|_| film));
            Ok(c.undefined())
        }),
    );
    native.set(c, "stats", stats);
}
