//! Native host for PixiJS 3D scenes path-traced by ThreeRT (`tools/build.ts --renderer pixi`): `threert-webgpu` gives
//! the page `navigator.gpu`, which Pixi's WebGPU renderer runs on, and `threert-path` traces on the same device
//! (`@threert/pixi`). Neither host knows the other; only this crate links both.
//!
//! Usage:
//!   threert-pixi [--script out/pixi/demo.js] [--assets assets] [--size 1280x720] [--spp 1] [--bounces 4]
//!                [--scale auto|0.125..1] [--query "k=v&k=v"]
//!   threert-pixi --shot out.png [--frames 60]                    a still, `frames` frames after the scene is ready
//!   threert-pixi --record out.mp4 --duration 10 [--fps 60]       every frame traced and none dropped, however long
//!                                                                each takes: the page's clock runs at `fps`

mod bridge;
mod capture;
mod realm;
mod window;

use std::path::PathBuf;

pub struct Opts {
    pub runtime: String,
    pub script: String,
    pub query: String,
    pub assets: PathBuf,
    pub presets: PathBuf,
    pub width: u32,
    pub height: u32,
    /// Pixels a point; None: the display's.
    pub dpr: Option<f64>,
    pub spp: u32,
    pub bounces: u32,
    /// The traced resolution's share of the output's; None: dynamic.
    pub scale: Option<f32>,
    pub fps: f64,
    pub frames: u32,
    pub duration: f64,
    pub timeout: f64,
    pub shot: Option<String>,
    pub record: Option<String>,
}

fn parse(args: &[String]) -> Result<Opts, String> {
    const FLAGS: [&str; 16] = [
        "--runtime", "--script", "--query", "--assets", "--presets", "--size", "--spp", "--bounces", "--scale", "--fps", "--frames",
        "--duration", "--timeout", "--shot", "--record", "--window",
    ];
    let get = |k: &str| args.iter().position(|x| x == k).and_then(|i| args.get(i + 1)).cloned();
    if let Some(unknown) = args.iter().find(|a| a.starts_with("--") && !FLAGS.contains(&a.as_str())) {
        return Err(format!("unknown option {unknown}"));
    }
    fn number<T: std::str::FromStr>(flag: &str, text: Option<String>, default: T) -> Result<T, String> {
        text.map_or(Ok(default), |t| t.parse().map_err(|_| format!("{flag}: {t:?} is not a number it takes")))
    }
    let size = get("--size").unwrap_or_else(|| "1280x720".into());
    let (points, dpr) = size.split_once('@').map_or((size.as_str(), None), |(p, d)| (p, Some(d)));
    let (w, h) = points.split_once('x').ok_or_else(|| format!("--size: {size:?} is not <width>x<height>[@<dpr>]"))?;
    let (shot, record) = (get("--shot"), get("--record"));
    let headless = shot.is_some() || record.is_some();
    let scale = match get("--scale").as_deref() {
        Some("auto") => None,
        Some(v) => Some(number::<f32>("--scale", Some(v.into()), 1.0)?.clamp(0.125, 1.0)),
        None if headless => Some(1.0),
        None => None,
    };
    Ok(Opts {
        runtime: get("--runtime").unwrap_or_else(|| "out/pixi/runtime.js".into()),
        script: get("--script").unwrap_or_else(|| "out/pixi/demo.js".into()),
        query: get("--query").unwrap_or_default(),
        assets: get("--assets").unwrap_or_else(|| "assets".into()).into(),
        presets: get("--presets").unwrap_or_else(|| "presets".into()).into(),
        width: number("--size", Some(w.into()), 0)?,
        height: number("--size", Some(h.into()), 0)?,
        dpr: dpr.map(|d| number("--size", Some(d.into()), 1.0)).transpose()?,
        spp: number("--spp", get("--spp"), if headless { 4 } else { 1 })?,
        bounces: number("--bounces", get("--bounces"), 4)?,
        scale,
        fps: number("--fps", get("--fps"), 60.0f64)?.max(1.0),
        frames: number("--frames", get("--frames"), 60)?,
        duration: number("--duration", get("--duration"), 10.0)?,
        timeout: number("--timeout", get("--timeout"), 120.0)?,
        shot,
        record,
    })
}

/// One device for both renderers, with what the path tracer asks of it.
fn open(o: &Opts, dpr: f64) -> Result<(), String> {
    use wgpu::Features as F;
    webgpu::init(&webgpu::GpuOptions {
        extra_features: F::EXPERIMENTAL_RAY_QUERY | F::SUBGROUP | F::FLOAT32_FILTERABLE | F::TIMESTAMP_QUERY,
        allow_dlss: false,
        ..Default::default()
    })?;
    let config = threert_path::PathConfig {
        assets_dir: o.assets.clone(),
        presets_dir: o.presets.clone(),
        spp: o.spp,
        bounces: o.bounces,
        scale: o.scale,
        display_scale: dpr as f32,
        fixed_dt: (o.shot.is_some() || o.record.is_some()).then_some(1.0 / o.fps as f32),
    };
    #[allow(clippy::clone_on_ref_ptr)]
    threert_path::init_on_device(config, webgpu::instance().clone(), webgpu::adapter().clone(), webgpu::device().clone(), webgpu::queue().clone())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match parse(&args) {
        Err(e) => {
            eprintln!("threert-pixi: {e}");
            2
        }
        Ok(o) if o.shot.is_some() || o.record.is_some() => capture::run(&o),
        Ok(o) => window::run(o),
    };
    std::process::exit(code);
}
