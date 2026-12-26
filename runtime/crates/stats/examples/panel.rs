//! Writes the panel over a grey picture as a PPM, to look at: cargo run -p threert-stats --example panel -- out.ppm 1280 720 [touch]
use threert_stats::*;

fn main() {
    let mut args = std::env::args().skip(1);
    let path = args.next().expect("a file to write");
    let mut number = |or: u32| args.next().and_then(|v| v.parse().ok()).unwrap_or(or);
    let (width, height) = (number(1280), number(720));
    let touch = args.next().is_some();
    let mut m = Monitor::new(Identity { device: "Apple M3 Max".into(), gpu: "Apple M3 Max".into(), backend: "Metal · ray traced".into() });
    let steps = |s: &[&str]| s.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    m.governor = Governor::new(vec![60, 30], vec![
        Axis::new("resolution", Relief::GPU, steps(&["100 %", "85 %", "70 %", "60 %", "50 %"]), 0),
        Axis::new("reflections", Relief::GPU, steps(&["4 rays", "1 ray", "off"]), 0),
        Axis::new("street", Relief::GPU, steps(&["every stone", "flat"]), 0),
        Axis::new("textures", Relief::MEMORY, steps(&["full", "half", "a quarter"]), 0),
        Axis::new("detail", Relief::GPU, steps(&["1 px", "2 px", "4 px", "8 px"]), 0),
        Axis::new("lens", Relief::GPU, steps(&["film", "no glow", "smaller", "plain"]), 0),
        Axis::new("sun shadows", Relief::GPU, steps(&["2048", "1024", "512", "none"]), 0),
        Axis::new("crowd", Relief::SCRIPT.with(Relief::ENCODE), steps(&["25 people", "12", "none"]), 0),
    ]);
    m.shown = true;
    let mut now = 0u64;
    for i in 0..700 {
        let l: Vec<_> = m.governor.axes.iter().map(|a| a.level as f32).collect();
        let gpu = 27.0 - 3.2 * l[0] - 3.0 * l[1] + (i % 7) as f32 * 0.2;
        let ms = if gpu > 16.6 { 33.3 } else { 16.7 };
        now += (ms * 1000.0) as u64;
        let mut f = Frame::new();
        f.set(Metric::Interval, ms).set(Metric::Cpu, 8.4).set(Metric::Script, 5.1).set(Metric::Encode, 2.6).set(Metric::Gpu, gpu);
        f.set(Metric::Draws, 1204.0).set(Metric::Passes, 23.0).set(Metric::Triangles, 5.1e6).set(Metric::Width, 1600.0).set(Metric::Height, 900.0);
        f.set(Metric::RenderWidth, 1200.0).set(Metric::RenderHeight, 675.0).set(Metric::Memory, 2.4e9).set(Metric::Thermal, 0.0);
        f.set(Metric::Pipelines, 0.0).set(Metric::UploadBytes, 412e3).set(Metric::Lights, 41.0).set(Metric::RayTriangles, 5.1e6);
        m.frame(now, f);
    }
    println!("{}", m.json());
    let (w, h) = (width as usize, height as usize);
    let (image, _) = m.panel([width, height], Layout::of([width, height], touch.then_some([10, 57]))).unwrap();
    let [left, top] = image.at;
    let mut out = format!("P6 {w} {h} 255\n").into_bytes();
    for y in 0..h {
        for x in 0..w {
            let ground = [118u32, 124, 130].map(|c| c * (400 + (x * 3 + y * 5) as u32 % 200) / 600);
            let p = (x.wrapping_sub(left) < image.width && y.wrapping_sub(top) < image.height)
                .then(|| &image.pixels[4 * ((y - top) * image.width + x - left)..][..4]).unwrap_or(&[0; 4]);
            out.extend((0..3).map(|k| (p[k] as u32 + ground[k] * (255 - p[3] as u32) / 255) as u8));
        }
    }
    std::fs::write(path, out).unwrap();
}
