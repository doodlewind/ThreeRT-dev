//! Run a page's Web Audio through JavaScriptCore and the audio crate, and keep what it played:
//!   cargo run --release -p threert-audio --example webaudio -- page.js [out.wav] [file-to-decode]
//! `page.js` is a bundle of `runtime/js/audio.ts` (call `installAudio()`) and the page's code. Each 120 ms for 2 s the
//! harness calls the page's `__tick(i)` if it has one; with a file, it then calls `__decode(arrayBuffer)` and waits
//! for the page to set `__decoded`. The output goes to a WAV (the capture device) unless PLAY=1, which plays it on the
//! default output device instead. Prints when the device starts and stops, so the idle shutdown shows.
use std::time::{Duration, Instant};

use jsc::Value;

fn main() {
    let mut args = std::env::args().skip(1);
    let Some(page) = args.next() else {
        eprintln!("usage: webaudio page.js [out.wav] [file-to-decode]");
        std::process::exit(2);
    };
    let out = args.next().unwrap_or_else(|| "/tmp/webaudio.wav".into());
    let file = args.next();
    let play = std::env::var("PLAY").is_ok();
    threert_audio::capture_output(!play);

    let cx = jsc::Context::new("webaudio");
    let c = cx.ctx();
    rt::begin_page(c);
    let native = c.object();
    c.global().set(c, "__native", native);
    c.global().set(c, "__boot", c.json(r#"{"width":800,"height":600,"dpr":1,"url":"https://page.example/","title":"","lang":"en-US"}"#));
    let sys = c.object();
    native.set(c, "sys", sys);
    let log = c.function(|c, _, a| {
        let line: Vec<String> = a.iter().map(|v| v.to_string(c)).collect();
        println!("js  {}", line.join(" "));
        Ok(c.undefined())
    });
    sys.set(c, "now", c.function(|c, _, _| Ok(c.num(rt::page_now()))));
    sys.set(c, "log", log);
    sys.set(c, "locale", c.function(|c, _, _| Ok(c.str("en-US"))));
    sys.set(c, "storageGet", c.function(|c, _, _| Ok(c.null())));
    for name in ["wakeAt", "requestFrame", "navigate", "storageSet", "randomBytes"] {
        sys.set(c, name, c.function(|c, _, a| Ok(a.first().copied().unwrap_or_else(|| c.undefined()))));
    }
    let console = c.object();
    console.set(c, "log", log);
    console.set(c, "error", log);
    c.global().set(c, "console", console);
    threert_audio::install(c, native);

    let src = std::fs::read_to_string(&page).expect("read page");
    if let Err(e) = c.eval(&src, &page) {
        eprintln!("page: {e}");
        std::process::exit(1);
    }
    let t0 = Instant::now();
    let running = std::cell::Cell::new(false);
    let pump = || {
        rt::drain();
        if threert_audio::sounding() != running.get() {
            running.set(!running.get());
            println!("{:6.0} ms  device {}", t0.elapsed().as_secs_f64() * 1000.0, if running.get() { "started" } else { "stopped" });
        }
        std::thread::sleep(Duration::from_millis(2));
    };
    let tick = c.global().get(c, "__tick");
    if tick.is_function(c) {
        for i in 0..17 {
            if let Err(e) = c.call(tick, None, &[c.num(i as f64)]) {
                eprintln!("__tick: {e}");
            }
            let until = Instant::now() + Duration::from_millis(120);
            while Instant::now() < until {
                pump();
            }
        }
    }
    if let Some(file) = file {
        let bytes = std::fs::read(&file).expect("read file to decode");
        let ab: Value = c.array_buffer(bytes);
        let t = Instant::now();
        if let Err(e) = c.call(c.global().get(c, "__decode"), None, &[ab]) {
            eprintln!("__decode: {e}");
        }
        while c.global().get(c, "__decoded").is_undefined(c) {
            pump();
            if t.elapsed() > Duration::from_secs(60) {
                eprintln!("decode timed out");
                std::process::exit(1);
            }
        }
        println!("decoded {} ({:.0} ms incl. playback)", c.global().get(c, "__decoded").to_string(c), t.elapsed().as_secs_f64() * 1000.0);
    }
    // the device stops on its own a second after the last sound
    let t = Instant::now();
    while running.get() || t.elapsed() < Duration::from_millis(50) {
        pump();
        if t.elapsed() > Duration::from_secs(10) {
            eprintln!("the device did not stop");
            std::process::exit(1);
        }
    }
    if !play {
        let pcm = threert_audio::take_captured();
        let (l, r): (Vec<f32>, Vec<f32>) = pcm.chunks_exact(2).map(|f| (f[0], f[1])).unzip();
        let peak = pcm.iter().fold(0f32, |a, s| a.max(s.abs()));
        std::fs::write(&out, threert_audio::encode_wav(threert_audio::sample_rate(), &[l, r], false)).expect("write wav");
        println!("wrote {out}: {:.2} s, peak {peak:.3}", pcm.len() as f64 / 2.0 / threert_audio::sample_rate() as f64);
    }
    rt::reset_page();
}
