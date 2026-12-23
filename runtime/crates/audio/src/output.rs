//! The sound device and the clock. The audio graphs belong to the mix in this file; a device only pulls frames from
//! it, so one that goes away takes nothing with it.
//!
//! Three phases:
//!
//! - `OFF`: nothing can sound. The device is open but paused, no thread runs, and the contexts' time follows the
//!   monotonic clock (`sync`).
//! - `STARTING`: a sound was started and no frame has been pulled yet. Time stands still, so the sound plays in full.
//! - `ON`: frames are pulled and time is what was rendered: by the device, or in real time by the output thread while
//!   there is none, so sounds still end when they should.
//!
//! The output thread opens, pauses and replaces the device (opening takes up to a second), and sleeps otherwise. The
//! main thread never waits for it, and the device's callback never waits for the main thread.

use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::Thread;
use std::time::{Duration, Instant};

use web_audio_api::context::HostRenderer;

pub const CHANNELS: usize = 2;
/// Frames per render quantum.
const QUANTUM: usize = 128;
/// Silence after the last source before the device pauses: the tail of what is still in the graph.
const QUIET_SECONDS: f64 = 1.0;
/// Below this (-100 dB) a tail is silence.
const SILENCE: f32 = 1e-5;

const OFF: u8 = 0;
const STARTING: u8 = 1;
const ON: u8 = 2;

static PHASE: AtomicU8 = AtomicU8::new(OFF);
/// The callback asks for the output thread: the device went, or a second of silence passed.
static LOST: AtomicBool = AtomicBool::new(false);
static QUIET: AtomicBool = AtomicBool::new(false);
static EVENTS: AtomicBool = AtomicBool::new(false);
static THREAD: OnceLock<Thread> = OnceLock::new();
/// Between a frame's callback and its sound, in nanoseconds.
static LATENCY: AtomicU64 = AtomicU64::new(0);
static MIX: Mutex<Mix> = Mutex::new(Mix { voices: Vec::new(), scratch: Vec::new(), quiet: 0, since: None });

/// How the output side tells a context's thread to call its `handle_events`.
pub type Notify = Box<dyn Fn() + Send + Sync>;

/// What the main thread and the mix share about one context.
pub struct Voice {
    notify: Notify,
    /// there is something to notify of
    events: AtomicBool,
    /// sources started and not ended
    live: AtomicU32,
    paused: AtomicBool,
    closed: AtomicBool,
}

struct Mix {
    voices: Vec<(Arc<Voice>, HostRenderer)>,
    scratch: Vec<f32>,
    /// frames of silence with nothing playing
    quiet: usize,
    /// OFF: the moment the contexts' time stands at
    since: Option<Instant>,
}

/// The rate every context runs at.
pub fn sample_rate() -> u32 {
    static RATE: OnceLock<u32> = OnceLock::new();
    *RATE.get_or_init(device::rate)
}

/// Whether this platform has an output at all.
pub const fn supported() -> bool {
    device::SUPPORTED
}

/// Seconds from rendering a frame to hearing it, as the device last gave it.
pub fn latency() -> f64 {
    LATENCY.load(SeqCst) as f64 / 1e9
}

fn wake() {
    if let Some(t) = THREAD.get() {
        t.unpark();
    }
}

fn mix() -> std::sync::MutexGuard<'static, Mix> {
    MIX.lock().unwrap_or_else(|e| e.into_inner())
}

/// Add a context. The first one opens the device, paused, ahead of its first sound.
pub fn add(renderer: HostRenderer, notify: Notify) -> Arc<Voice> {
    let voice = Arc::new(Voice {
        notify,
        events: AtomicBool::new(false),
        live: AtomicU32::new(0),
        paused: AtomicBool::new(false),
        closed: AtomicBool::new(false),
    });
    let mut m = mix();
    m.advance();
    m.voices.push((voice.clone(), renderer));
    drop(m);
    if THREAD.get().is_none() {
        // (Only the main thread adds contexts.)
        match std::thread::Builder::new().name("threert-audio".into()).spawn(run) {
            Ok(t) => {
                let _ = THREAD.set(t.thread().clone());
            }
            Err(e) => eprintln!("[audio] no output thread: {e}"),
        }
    }
    wake();
    voice
}

/// A source that was started and did not end.
pub struct Playing(Arc<Voice>);

impl Drop for Playing {
    fn drop(&mut self) {
        self.0.live.fetch_sub(1, SeqCst);
    }
}

impl Voice {
    /// A source was started; it counts as playing until the result is dropped.
    pub fn started(self: &Arc<Self>) -> Playing {
        self.live.fetch_add(1, SeqCst);
        play();
        Playing(self.clone())
    }

    pub fn paused(&self) -> bool {
        self.paused.load(SeqCst)
    }

    pub fn set_paused(&self, paused: bool) {
        sync(); // the time so far counts under the old state
        self.paused.store(paused, SeqCst);
        if !paused && self.playing() {
            play();
        }
    }

    pub fn close(&self) {
        self.closed.store(true, SeqCst);
        wake();
    }

    fn running(&self) -> bool {
        !self.paused.load(SeqCst) && !self.closed.load(SeqCst)
    }

    fn playing(&self) -> bool {
        self.running() && self.live.load(SeqCst) > 0
    }
}

/// Something can sound now: leave OFF. (The output thread enters OFF first and then looks at the sources again, so
/// one of the two sees the other.)
fn play() {
    if PHASE.load(SeqCst) != OFF {
        return;
    }
    let mut m = mix();
    if PHASE.load(SeqCst) == OFF {
        m.advance();
        m.since = None;
        m.quiet = 0;
        PHASE.store(STARTING, SeqCst);
    }
    drop(m);
    wake();
}

/// Bring the contexts' time up to date. Free unless the device is off.
pub fn sync() {
    if PHASE.load(SeqCst) == OFF {
        mix().advance();
    }
}

impl Mix {
    /// OFF: move the running contexts to now. The last quantum is rendered, so params have their values and nodes
    /// the page let go of leave the graph.
    fn advance(&mut self) {
        if PHASE.load(SeqCst) != OFF {
            return;
        }
        let now = Instant::now();
        let since = *self.since.get_or_insert(now);
        let rate = sample_rate() as f64;
        let quanta = ((now - since).as_secs_f64() * rate) as u64 / QUANTUM as u64;
        if quanta == 0 {
            return;
        }
        self.since = Some(since + Duration::from_secs_f64((quanta * QUANTUM as u64) as f64 / rate));
        let mut out = [0.0; QUANTUM * CHANNELS];
        for (voice, renderer) in &mut self.voices {
            if voice.running() {
                renderer.skip((quanta - 1) * QUANTUM as u64);
                renderer.render(&mut out);
                if renderer.has_events() {
                    voice.events.store(true, SeqCst);
                    EVENTS.store(true, SeqCst);
                    wake();
                }
            }
        }
    }

    /// Interleaved stereo frames of every running context.
    fn render(&mut self, out: &mut [f32]) {
        out.fill(0.0);
        self.scratch.resize(out.len(), 0.0);
        let (mut playing, mut events) = (false, false);
        for (voice, renderer) in &mut self.voices {
            if voice.running() {
                renderer.render(&mut self.scratch);
                for (o, s) in out.iter_mut().zip(&self.scratch) {
                    *o += s;
                }
                playing |= voice.playing();
                if renderer.has_events() {
                    voice.events.store(true, SeqCst);
                    events = true;
                }
            }
        }
        let peak = out.iter().fold(0f32, |peak, s| peak.max(s.abs()));
        // (A NaN from the page's data stays out of the speakers: clamp keeps it, so test for it.)
        for s in out.iter_mut() {
            *s = if s.is_nan() { 0.0 } else { s.clamp(-1.0, 1.0) };
        }
        let mut call = false;
        if playing || peak > SILENCE {
            self.quiet = 0;
        } else {
            self.quiet += out.len() / CHANNELS;
            call = self.quiet as f64 >= QUIET_SECONDS * sample_rate() as f64 && !QUIET.swap(true, SeqCst);
        }
        call |= events && !EVENTS.swap(true, SeqCst);
        if call {
            wake();
        }
    }
}

/// The body of a device callback.
fn fill(out: &mut [f32]) {
    // Others hold the mix for microseconds, to add or drop a context. One that was preempted meanwhile may cost a
    // buffer, but never holds the device's thread up.
    let started = Instant::now();
    let mut m = loop {
        match MIX.try_lock() {
            Ok(m) => break m,
            Err(_) if started.elapsed() < Duration::from_millis(1) => std::hint::spin_loop(),
            Err(_) => return out.fill(0.0),
        }
    };
    match PHASE.load(SeqCst) {
        OFF => out.fill(0.0), // the last buffers of a device being paused
        phase => {
            if phase == STARTING {
                PHASE.store(ON, SeqCst);
            }
            m.render(out);
        }
    }
}

// ---------------------------------------------------------------- the output thread

fn run() {
    let mut stream: Option<device::Stream> = None;
    let mut playing = false;
    // Without a device, when to look for one again.
    let mut retry = Instant::now();
    loop {
        // Contexts the page closed; freed here, after the lock.
        let (closed, open) = {
            let mut m = mix();
            let closed: Vec<_> = {
                let mut out = Vec::new();
                let mut i = 0;
                while i < m.voices.len() {
                    if m.voices[i].0.closed.load(SeqCst) {
                        out.push(m.voices.swap_remove(i));
                    } else {
                        i += 1;
                    }
                }
                out
            };
            (closed, !m.voices.is_empty())
        };
        drop(closed);

        if EVENTS.swap(false, SeqCst) {
            let told: Vec<_> = mix().voices.iter().filter(|(v, _)| v.events.swap(false, SeqCst)).map(|(v, _)| v.clone()).collect();
            told.iter().for_each(|v| (v.notify)());
        }
        if LOST.swap(false, SeqCst) {
            stream = None;
            playing = false;
            retry = Instant::now();
        }
        if QUIET.swap(false, SeqCst) {
            settle();
        }

        let sounding = PHASE.load(SeqCst) != OFF;
        if !open && !sounding {
            stream = None; // no context: give the device back
        } else if stream.is_none() && Instant::now() >= retry {
            match device::open() {
                Ok(s) => stream = Some(s),
                Err(e) => {
                    static SAID: AtomicBool = AtomicBool::new(false);
                    if !e.is_empty() && !SAID.swap(true, SeqCst) {
                        eprintln!("[audio] no output: {e}");
                    }
                    retry = Instant::now() + Duration::from_secs(1);
                }
            }
        }
        if let Some(s) = &stream {
            let sounding = PHASE.load(SeqCst) != OFF;
            if sounding != playing {
                match if sounding { s.play() } else { s.pause() } {
                    Ok(()) => playing = sounding,
                    Err(e) => {
                        eprintln!("[audio] output: {e}");
                        LOST.store(true, SeqCst);
                        // (A device that opens and will not play is retried at the pace of one that does not open.)
                        std::thread::park_timeout(Duration::from_millis(100));
                        continue;
                    }
                }
            }
            if !sounding || PHASE.load(SeqCst) == ON {
                std::thread::park();
            } else {
                // It has not pulled a frame yet; one that never does is replaced.
                std::thread::park_timeout(Duration::from_secs(3));
                if PHASE.load(SeqCst) == STARTING && playing {
                    LOST.store(true, SeqCst);
                }
            }
        } else {
            playing = false;
            if PHASE.load(SeqCst) == OFF {
                std::thread::park();
            } else {
                pull(retry);
            }
        }
    }
}

/// A second of silence passed: OFF, unless a source started meanwhile.
fn settle() {
    let mut m = mix();
    if m.voices.iter().any(|(v, _)| v.playing()) {
        return;
    }
    m.quiet = 0;
    m.since = Some(Instant::now());
    PHASE.store(OFF, SeqCst);
    let again = m.voices.iter().any(|(v, _)| v.playing());
    if again {
        m.since = None;
        PHASE.store(STARTING, SeqCst);
    }
}

/// No device: render in real time until `until`, or until something else needs the thread.
fn pull(until: Instant) {
    const FRAMES: usize = 4 * QUANTUM;
    let period = Duration::from_secs_f64(FRAMES as f64 / sample_rate() as f64);
    let mut out = [0.0; FRAMES * CHANNELS];
    let mut next = Instant::now();
    loop {
        fill(&mut out);
        keep(&out);
        next += period;
        let now = Instant::now();
        if now >= until || QUIET.load(SeqCst) || EVENTS.load(SeqCst) {
            // Finish this block's time first: the caller comes straight back.
            std::thread::sleep(next.saturating_duration_since(now));
            return;
        }
        std::thread::sleep(next.saturating_duration_since(now));
    }
}

// ---------------------------------------------------------------- test hooks

static CAPTURE: AtomicBool = AtomicBool::new(false);
static CAPTURED: Mutex<Vec<f32>> = Mutex::new(Vec::new());

/// Test hook: play into memory, in real time, instead of a device. Set before the first context.
pub fn capture_output(on: bool) {
    CAPTURE.store(on, SeqCst);
}

fn keep(out: &[f32]) {
    if CAPTURE.load(SeqCst) {
        CAPTURED.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(out);
    }
}

/// Test hook: what the capture played so far (interleaved stereo at `sample_rate()`).
pub fn take_captured() -> Vec<f32> {
    std::mem::take(&mut *CAPTURED.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Test hook: whether frames are being pulled.
pub fn sounding() -> bool {
    PHASE.load(SeqCst) != OFF
}

/// Test hook: the device goes, as when headphones are pulled.
pub fn lose_device() {
    LOST.store(true, SeqCst);
    wake();
}

#[cfg(any(windows, target_os = "macos", target_os = "ios", target_os = "android"))]
mod device {
    use super::*;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

    pub const SUPPORTED: bool = true;

    pub struct Stream(cpal::Stream);

    /// 48 kHz, converted by the system where the device runs at another rate. On a Mac opening a stream sets the
    /// device's own rate, so there it is the rate the device has.
    pub fn rate() -> u32 {
        #[cfg(target_os = "macos")]
        if let Some(rate) = cpal::default_host()
            .default_output_device()
            .and_then(|d| d.default_output_config().ok())
            .map(|c| c.sample_rate())
            .filter(|r| (8_000..=384_000).contains(r))
        {
            return rate;
        }
        48_000
    }

    /// The system's default output, paused.
    pub fn open() -> Result<Stream, String> {
        if CAPTURE.load(SeqCst) {
            return Err(String::new());
        }
        let device = cpal::default_host().default_output_device().ok_or("no output device")?;
        let config = cpal::StreamConfig { channels: CHANNELS as u16, sample_rate: sample_rate(), buffer_size: cpal::BufferSize::Default };
        let stream = device
            .build_output_stream(
                config,
                |out: &mut [f32], info: &cpal::OutputCallbackInfo| {
                    let t = info.timestamp();
                    LATENCY.store(t.playback.saturating_duration_since(t.callback).as_nanos() as u64, SeqCst);
                    fill(out);
                },
                |e| match e.kind() {
                    // The stream plays on.
                    cpal::ErrorKind::Xrun | cpal::ErrorKind::RealtimeDenied | cpal::ErrorKind::DeviceChanged => {}
                    _ => {
                        LOST.store(true, SeqCst);
                        wake();
                    }
                },
                None,
            )
            .map_err(|e| e.to_string())?;
        Ok(Stream(stream))
    }

    impl Stream {
        pub fn play(&self) -> Result<(), String> {
            self.0.play().map_err(|e| e.to_string())
        }
        pub fn pause(&self) -> Result<(), String> {
            self.0.pause().map_err(|e| e.to_string())
        }
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "ios", target_os = "android")))]
mod device {
    pub const SUPPORTED: bool = false;

    pub enum Stream {}

    pub fn rate() -> u32 {
        48_000
    }
    pub fn open() -> Result<Stream, String> {
        Err("this platform has none yet".into())
    }
    impl Stream {
        pub fn play(&self) -> Result<(), String> {
            match *self {}
        }
        pub fn pause(&self) -> Result<(), String> {
            match *self {}
        }
    }
}
