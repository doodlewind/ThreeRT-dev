//! Stills and recordings without a window. The host keeps the page's clock: a frame is 1 / fps long however long it
//! took to trace, so every frame is there, and the same options give the same pictures.

use std::io::Write;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use crate::realm::{self, Realm};
use crate::{bridge, open, Opts};

struct Encoder(Child);

impl Encoder {
    fn new(path: &str, (w, h): (u32, u32), fps: f64) -> Result<Self, String> {
        Command::new("ffmpeg")
            .args(["-y", "-loglevel", "error", "-f", "rawvideo", "-pixel_format", "rgba", "-video_size", &format!("{w}x{h}"), "-framerate", &fps.to_string(), "-i", "-"])
            .args(["-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "libx264", "-preset", "medium", "-crf", "12", "-pix_fmt", "yuv420p"])
            .args(["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", path])
            .stdin(Stdio::piped())
            .spawn()
            .map(Encoder)
            .map_err(|e| format!("ffmpeg: {e}"))
    }

    fn frame(&mut self, rgba: &[u8]) -> Result<(), String> {
        self.0.stdin.as_mut().unwrap().write_all(rgba).map_err(|e| format!("ffmpeg: {e}"))
    }

    fn finish(mut self) -> Result<(), String> {
        drop(self.0.stdin.take());
        match self.0.wait() {
            Ok(s) if s.success() => Ok(()),
            Ok(s) => Err(format!("ffmpeg: {s}")),
            Err(e) => Err(format!("ffmpeg: {e}")),
        }
    }
}

pub fn run(o: &Opts) -> i32 {
    match capture(o) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("threert-pixi: {e}");
            1
        }
    }
}

fn capture(o: &Opts) -> Result<i32, String> {
    let dpr = o.dpr.unwrap_or(1.0);
    let size = ((o.width as f64 * dpr).round() as u32, (o.height as f64 * dpr).round() as u32);
    open(o, dpr)?;
    if let Some(dir) = o.shot.iter().chain(&o.record).filter_map(|p| std::path::Path::new(p).parent()).find(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let target = webgpu::Offscreen::new(size.0, size.1, wgpu::TextureFormat::Bgra8Unorm);
    realm::set_clock(0.0);
    webgpu::set_window_target(target.texture(), o.width as f64, o.height as f64);
    let page = Realm::new(o, dpr)?;
    webgpu::end_window_frame();

    let started = Instant::now();
    let mut encoder = o.record.as_ref().map(|p| Encoder::new(p, size, o.fps)).transpose()?;
    let total = if o.record.is_some() { (o.duration * o.fps).round() as u32 } else { o.frames.max(1) };
    let (mut turns, mut done) = (0u64, 0u32);
    let mut first = None;
    while done < total {
        if let Some(code) = realm::exit_code() {
            eprintln!("threert-pixi: the page ended after {done} of {total} frames");
            return Ok(if code == 0 { 1 } else { code });
        }
        let ready = bridge::ready();
        if !ready && started.elapsed().as_secs_f64() > o.timeout {
            return Err(format!("the scene was not ready after {} s", o.timeout));
        }
        webgpu::set_window_target(target.texture(), o.width as f64, o.height as f64);
        page.turn();
        if realm::wants_frame() {
            turns += 1;
            realm::set_clock(turns as f64 * 1000.0 / o.fps);
            page.frame();
        } else {
            // (Nothing to draw: loading. Its timers still come due.)
            std::thread::sleep(Duration::from_millis(1));
            realm::set_clock(realm::now() + 1.0);
            turns = turns.max((realm::now() * o.fps / 1000.0) as u64);
        }
        let drew = webgpu::end_window_frame().drew;
        if !(ready && drew) {
            continue;
        }
        first.get_or_insert_with(Instant::now);
        done += 1;
        if let Some(e) = encoder.as_mut() {
            e.frame(&target.read_rgba(true)?)?;
        }
    }
    if let Some(path) = &o.shot {
        let png = canvas2d::encode_png(size.0, size.1, &target.read_rgba(true)?);
        std::fs::write(path, png).map_err(|e| format!("write {path}: {e}"))?;
        eprintln!("[threert-pixi] wrote {path} ({}x{})", size.0, size.1);
    }
    if let (Some(e), Some(path)) = (encoder, &o.record) {
        e.finish()?;
        eprintln!("[threert-pixi] wrote {path} ({}x{}, {total} frames)", size.0, size.1);
    }
    webgpu::wait_idle();
    let seconds = first.map_or(0.0, |t| t.elapsed().as_secs_f64());
    eprintln!("[threert-pixi] {} frames in {seconds:.2} s ({:.1} ms a frame), {}", done, seconds * 1000.0 / done as f64, threert_path::adapter_summary());
    Ok(0)
}
