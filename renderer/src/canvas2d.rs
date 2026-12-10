//! The script host's 2D canvas (`OffscreenCanvas` / `document.createElement("canvas")`: procedural `CanvasTexture`s)
//! and the play window's `hud.set(...)` overlay.
//!
//! A canvas in a script is a list of commands (script.rs, the prelude's `Canvas2DContext`): each call is recorded, and
//! the list is run here when its pixels are wanted. What draws is threert-canvas2d-core, the rasterizer the runtime's
//! pages have too (CoreGraphics / CoreText on macOS; tiny-skia + cosmic-text elsewhere, with dots for text on a machine
//! that has no font): this file turns the commands into its calls, and CSS colours into numbers.
//!
//! A script's canvas lives here between its lists (`Canvases`): its pixels, its state (styles, transform, clip, the
//! saved states), its path and the gradients and patterns it was given, so what is drawn after a read-back goes on
//! from what was set before it, as on a canvas in a browser.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use anyhow::{anyhow, Result};
use base64::Engine;
use canvas2d_core::canvas::{composite_from_name, Gradient, GradientKind, LineCap, LineJoin, Mat, Paint, Pattern, Use2};
use canvas2d_core::registry::Surface;
use canvas2d_core::{fonts, image_from_rgba, Draw};
use serde_json::{json, Value};

pub fn parse_css_color(raw: &str) -> [f64; 4] {
    let s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return [0.0, 0.0, 0.0, 1.0];
    }
    if let Some(hex) = s.strip_prefix('#') {
        let h = hex.as_bytes();
        let nib = |b: u8| -> Option<u8> {
            match b {
                b'0'..=b'9' => Some(b - b'0'),
                b'a'..=b'f' => Some(b - b'a' + 10),
                _ => None,
            }
        };
        match h.len() {
            3 | 4 => {
                if let (Some(r), Some(g), Some(b)) = (nib(h[0]), nib(h[1]), nib(h[2])) {
                    let a = if h.len() == 4 { nib(h[3]).unwrap_or(15) } else { 15 };
                    return [
                        (r * 17) as f64 / 255.0,
                        (g * 17) as f64 / 255.0,
                        (b * 17) as f64 / 255.0,
                        (a * 17) as f64 / 255.0,
                    ];
                }
            }
            6 | 8 => {
                let byte = |i: usize| Some((nib(h[i])? << 4) | nib(h[i + 1])?);
                if let (Some(r), Some(g), Some(b)) = (byte(0), byte(2), byte(4)) {
                    let a = if h.len() == 8 { byte(6).unwrap_or(255) } else { 255 };
                    return [r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0, a as f64 / 255.0];
                }
            }
            _ => {}
        }
    }
    if let Some(inner) = s
        .strip_prefix("rgba(")
        .or_else(|| s.strip_prefix("rgb("))
        .and_then(|x| x.strip_suffix(')'))
    {
        let cleaned = inner.replace('/', " ").replace(',', " ");
        let parts: Vec<&str> = cleaned.split_whitespace().collect();
        if parts.len() >= 3 {
            let chan = |p: &str| -> f64 {
                if let Some(pct) = p.strip_suffix('%') {
                    pct.parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0) / 100.0
                } else {
                    p.parse::<f64>().unwrap_or(0.0).clamp(0.0, 255.0) / 255.0
                }
            };
            let a = parts.get(3).map_or(1.0, |p| {
                if let Some(pct) = p.strip_suffix('%') {
                    pct.parse::<f64>().unwrap_or(100.0).clamp(0.0, 100.0) / 100.0
                } else {
                    p.parse::<f64>().unwrap_or(1.0).clamp(0.0, 1.0)
                }
            });
            return [chan(parts[0]), chan(parts[1]), chan(parts[2]), a];
        }
    }
    if let Some(inner) = s
        .strip_prefix("hsla(")
        .or_else(|| s.strip_prefix("hsl("))
        .and_then(|x| x.strip_suffix(')'))
    {
        let cleaned = inner.replace('/', " ").replace(',', " ");
        let parts: Vec<&str> = cleaned.split_whitespace().collect();
        if parts.len() >= 3 {
            let h = parts[0].trim_end_matches("deg").parse::<f64>().unwrap_or(0.0).rem_euclid(360.0) / 360.0;
            let sat = parts[1].trim_end_matches('%').parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0) / 100.0;
            let l = parts[2].trim_end_matches('%').parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0) / 100.0;
            let a = parts.get(3).map_or(1.0, |p| {
                if let Some(pct) = p.strip_suffix('%') {
                    pct.parse::<f64>().unwrap_or(100.0).clamp(0.0, 100.0) / 100.0
                } else {
                    p.parse::<f64>().unwrap_or(1.0).clamp(0.0, 1.0)
                }
            });
            let (r, g, b) = hsl_to_rgb(h, sat, l);
            return [r, g, b, a];
        }
    }
    match s.as_str() {
        "transparent" => [0.0, 0.0, 0.0, 0.0],
        "black" => [0.0, 0.0, 0.0, 1.0],
        "white" => [1.0, 1.0, 1.0, 1.0],
        "red" => [1.0, 0.0, 0.0, 1.0],
        "green" => [0.0, 128.0 / 255.0, 0.0, 1.0],
        "lime" => [0.0, 1.0, 0.0, 1.0],
        "blue" => [0.0, 0.0, 1.0, 1.0],
        "yellow" => [1.0, 1.0, 0.0, 1.0],
        "cyan" | "aqua" => [0.0, 1.0, 1.0, 1.0],
        "magenta" | "fuchsia" => [1.0, 0.0, 1.0, 1.0],
        "orange" => [1.0, 165.0 / 255.0, 0.0, 1.0],
        "gold" => [1.0, 215.0 / 255.0, 0.0, 1.0],
        "gray" | "grey" => [128.0 / 255.0, 128.0 / 255.0, 128.0 / 255.0, 1.0],
        "silver" => [192.0 / 255.0, 192.0 / 255.0, 192.0 / 255.0, 1.0],
        "pink" => [1.0, 192.0 / 255.0, 203.0 / 255.0, 1.0],
        "purple" => [128.0 / 255.0, 0.0, 128.0 / 255.0, 1.0],
        "navy" => [0.0, 0.0, 128.0 / 255.0, 1.0],
        "teal" => [0.0, 128.0 / 255.0, 128.0 / 255.0, 1.0],
        "coral" => [1.0, 127.0 / 255.0, 80.0 / 255.0, 1.0],
        "crimson" => [220.0 / 255.0, 20.0 / 255.0, 60.0 / 255.0, 1.0],
        "skyblue" => [135.0 / 255.0, 206.0 / 255.0, 235.0 / 255.0, 1.0],
        _ => [0.0, 0.0, 0.0, 1.0],
    }
}

fn hsl_to_rgb(h: f64, s: f64, l: f64) -> (f64, f64, f64) {
    if s == 0.0 {
        return (l, l, l);
    }
    let q = if l < 0.5 { l * (1.0 + s) } else { l + s - l * s };
    let p = 2.0 * l - q;
    let hue = |mut t: f64| {
        if t < 0.0 {
            t += 1.0;
        }
        if t > 1.0 {
            t -= 1.0;
        }
        if t < 1.0 / 6.0 {
            p + (q - p) * 6.0 * t
        } else if t < 0.5 {
            q
        } else if t < 2.0 / 3.0 {
            p + (q - p) * (2.0 / 3.0 - t) * 6.0
        } else {
            p
        }
    };
    (hue(h + 1.0 / 3.0), hue(h), hue(h - 1.0 / 3.0))
}

/// The font of a canvas that was never given one, and of a `font` value that is not a CSS font (which is ignored).
const DEFAULT_FONT: &str = "10px sans-serif";

/// `textAlign` and `textBaseline` as the rasterizer numbers them.
fn align_of(name: &str) -> Option<u8> {
    ["start", "end", "left", "right", "center"].iter().position(|a| *a == name).map(|k| k as u8)
}
fn baseline_of(name: &str) -> Option<u8> {
    ["alphabetic", "top", "hanging", "middle", "ideographic", "bottom"].iter().position(|b| *b == name).map(|k| k as u8)
}

/// `TextMetrics` of `text` under a CSS font and a `textAlign`, as the twelve numbers of runtime/js/canvas2d.ts: width,
/// actual left and right, font ascent and descent, actual ascent and descent, em ascent and descent, then the
/// hanging, alphabetic and ideographic baselines.
pub fn text_metrics(font: &str, text: &str, align: &str) -> [f64; 12] {
    thread_local! {
        // (A canvas to measure with: a state is what a font is resolved in.)
        static MEASURE: RefCell<Surface> = RefCell::new(Surface::canvas(1, 1));
    }
    MEASURE.with(|s| {
        let mut s = s.borrow_mut();
        let Some(mut d) = s.draw() else { return [0.0; 12] };
        if let Some(f) = fonts::parse_shorthand(font).or_else(|| fonts::parse_shorthand(DEFAULT_FONT)) {
            d.cv.state.set_font(f);
        }
        d.cv.state.align = align_of(align).unwrap_or(0);
        d.measure_text(&text.encode_utf16().collect::<Vec<u16>>())
    })
}

/// The font files of `dir` beside the system's: a canvas's text can ask for their families by name (`add_font_dir`).
pub fn add_fonts(dir: &std::path::Path) {
    canvas2d_core::add_font_dir(dir);
}

/// A CSS font as a canvas keeps it (`ctx.font` reads back the serialized value), or None for a value that is not a
/// CSS font, which a canvas ignores.
pub fn font_css(font: &str) -> Option<String> {
    fonts::parse_shorthand(font).map(|f| f.to_css())
}

/// Width of a line of text in CSS pixels under a CSS font.
pub fn measure_text(font: &str, text: &str) -> f64 {
    text_metrics(font, text, "start")[0]
}

/// Execute a batch of Canvas 2D JSON commands onto a `width x height` unpremultiplied RGBA8 buffer.
/// `base` (when given and matching `width * height * 4`) seeds the canvas before running `cmds_json`.
pub fn rasterize(width: u32, height: u32, base: Option<&[u8]>, cmds_json: &str) -> Result<Vec<u8>> {
    let cmds: Vec<Value> = if cmds_json.trim().is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(cmds_json).map_err(|e| anyhow!("canvas2d commands: {e}"))?
    };
    Ok(rasterize_cmds(width, height, base, &cmds))
}

/// Execute pre-parsed Canvas 2D commands without a JSON serialize/parse roundtrip.
pub fn rasterize_cmds(width: u32, height: u32, base: Option<&[u8]>, cmds: &[Value]) -> Vec<u8> {
    let (mut surface, mut objects) = (Surface::canvas(width.clamp(1, MAX_SIDE), height.clamp(1, MAX_SIDE)), Objects::default());
    draw_on(&mut surface, &mut objects, base, cmds)
}

/// The longest side of a script's canvas, in pixels.
const MAX_SIDE: u32 = 8192;

/// `cmds` run on `surface`, over `base` when it is the surface's size in unpremultiplied RGBA8 (pixels the script wrote
/// itself); the surface's pixels after them, unpremultiplied.
fn draw_on(surface: &mut Surface, objects: &mut Objects, base: Option<&[u8]>, cmds: &[Value]) -> Vec<u8> {
    let (w, h) = (surface.width as usize, surface.height as usize);
    let mut out = vec![0u8; w * h * 4];
    if let Some(mut d) = surface.draw() {
        if let Some(px) = base.filter(|b| b.len() == w * h * 4) {
            d.put_image_data(px, w, h, 0, 0, (0, 0, w as i64, h as i64));
        }
        for cmd in cmds {
            objects.run(&mut d, cmd);
        }
    }
    surface.image_data(0, 0, w, h, &mut out);
    out
}

/// A script host's canvases, by the numbers its `OffscreenCanvas` objects have: each with its pixels, state and path
/// (the rasterizer's canvas) and its gradients and patterns, from one command list to the next.
///
/// The script says when a canvas is gone (`release`: its object was collected). Short of that, no more than
/// `MAX_CANVASES`, nor more than `MAX_BYTES` of pixels, are kept: the one drawn on longest ago is let go, and a list
/// for a canvas not kept is not run (`run` answers None) until the script sends it as a new canvas, with the pixels
/// it holds. Such a canvas has its pixels and a new canvas's state, which is what every canvas had before this.
#[derive(Default)]
pub struct Canvases {
    live: HashMap<u32, Live>,
    /// Counts the lists run: a canvas's `used` is the count at its last.
    clock: u64,
}

struct Live {
    surface: Surface,
    objects: Objects,
    used: u64,
}

const MAX_CANVASES: usize = 256;
const MAX_BYTES: usize = 512 << 20;

impl Canvases {
    /// Runs `cmds_json` on canvas `id`, `width x height`. `fresh`: the canvas is new, or was resized (which clears it
    /// and resets its state). `base`: its pixels as the script has them, when the script changed them itself or the
    /// canvas is sent anew. The pixels after the list (unpremultiplied RGBA8), or None for a canvas that is not kept
    /// here and was not sent as new.
    pub fn run(&mut self, id: u32, width: u32, height: u32, fresh: bool, base: Option<&[u8]>, cmds_json: &str) -> Result<Option<Vec<u8>>> {
        let cmds: Vec<Value> = if cmds_json.trim().is_empty() { Vec::new() } else { serde_json::from_str(cmds_json).map_err(|e| anyhow!("canvas2d commands: {e}"))? };
        let (w, h) = (width.clamp(1, MAX_SIDE), height.clamp(1, MAX_SIDE));
        if fresh || self.live.get(&id).is_some_and(|c| (c.surface.width, c.surface.height) != (w, h)) {
            self.live.insert(id, Live { surface: Surface::canvas(w, h), objects: Objects::default(), used: 0 });
        }
        self.clock += 1;
        let clock = self.clock;
        let Some(c) = self.live.get_mut(&id) else { return Ok(None) };
        c.used = clock;
        let out = draw_on(&mut c.surface, &mut c.objects, base, &cmds);
        // (The canvas just drawn on is the last to go.)
        let bytes = |c: &Live| c.surface.width as usize * c.surface.height as usize * 4;
        while self.live.len() > MAX_CANVASES || (self.live.len() > 1 && self.live.values().map(bytes).sum::<usize>() > MAX_BYTES) {
            let oldest = self.live.iter().min_by_key(|(_, c)| c.used).map(|(id, _)| *id).expect("a canvas");
            self.live.remove(&oldest);
        }
        Ok(Some(out))
    }

    /// Canvas `id` is gone from the script.
    pub fn release(&mut self, id: u32) {
        self.live.remove(&id);
    }

    pub fn len(&self) -> usize {
        self.live.len()
    }

    pub fn is_empty(&self) -> bool {
        self.live.is_empty()
    }
}

/// What a command list's styles refer to by number: its gradients and patterns.
#[derive(Default)]
struct Objects {
    gradients: HashMap<u64, Rc<RefCell<Gradient>>>,
    patterns: HashMap<u64, Rc<Pattern>>,
}

/// The canvas's transform followed by `m` (`ctx.transform`): `m` applies to a point first.
fn concat(ctm: Mat, m: Mat) -> Mat {
    Mat {
        a: ctm.a * m.a + ctm.c * m.b,
        b: ctm.b * m.a + ctm.d * m.b,
        c: ctm.a * m.c + ctm.c * m.d,
        d: ctm.b * m.c + ctm.d * m.d,
        tx: ctm.a * m.tx + ctm.c * m.ty + ctm.tx,
        ty: ctm.b * m.tx + ctm.d * m.ty + ctm.ty,
    }
}

impl Objects {
    /// `fillStyle` / `strokeStyle`: a CSS colour, `{ grad: id }` or `{ pattern: id }`.
    fn paint(&self, v: Option<&Value>) -> Option<Paint> {
        let v = v?;
        if let Some(css) = v.as_str() {
            let [r, g, b, a] = parse_css_color(css);
            return Some(Paint::color(r, g, b, a));
        }
        if let Some(g) = v.get("grad").and_then(Value::as_u64) {
            return self.gradients.get(&g).cloned().map(Paint::Gradient);
        }
        self.patterns.get(&v.get("pattern")?.as_u64()?).cloned().map(Paint::Pattern)
    }

    /// A gradient of `kind` with the stops of `[[offset, css colour], ...]`.
    fn gradient(&mut self, id: u64, kind: GradientKind, stops: Option<&Value>) {
        let mut g = Gradient::new(kind);
        for stop in stops.and_then(Value::as_array).into_iter().flatten() {
            if let (Some(offset), Some(css)) = (stop.get(0).and_then(Value::as_f64), stop.get(1).and_then(Value::as_str)) {
                g.add_stop(offset.clamp(0.0, 1.0), parse_css_color(css));
            }
        }
        self.gradients.insert(id, Rc::new(RefCell::new(g)));
    }

    fn run(&mut self, d: &mut Draw, cmd: &Value) {
        let Some(arr) = cmd.as_array() else { return };
        let Some(op) = arr.first().and_then(Value::as_str) else { return };
        let f = |i: usize| arr.get(i).and_then(Value::as_f64).unwrap_or(0.0);
        let text = |i: usize| arr.get(i).and_then(Value::as_str);
        let id = |i: usize| arr.get(i).and_then(Value::as_u64).unwrap_or(0);
        let finite = |from: usize, to: usize| (from..=to).all(|i| f(i).is_finite());
        // (A path's points are placed by the transform of the moment they are added.)
        let ctm = d.cv.state.ctm;
        match op {
            // ---- state
            "save" => d.cv.save(),
            "restore" => d.cv.restore(),
            "translate" if finite(1, 2) => d.cv.state.ctm = concat(ctm, Mat { a: 1.0, b: 0.0, c: 0.0, d: 1.0, tx: f(1), ty: f(2) }),
            "scale" if finite(1, 2) => d.cv.state.ctm = concat(ctm, Mat { a: f(1), b: 0.0, c: 0.0, d: f(2), tx: 0.0, ty: 0.0 }),
            "rotate" if finite(1, 1) => {
                let (s, c) = f(1).sin_cos();
                d.cv.state.ctm = concat(ctm, Mat { a: c, b: s, c: -s, d: c, tx: 0.0, ty: 0.0 });
            }
            "transform" if finite(1, 6) => d.cv.state.ctm = concat(ctm, Mat { a: f(1), b: f(2), c: f(3), d: f(4), tx: f(5), ty: f(6) }),
            "setTransform" if finite(1, 6) => d.cv.state.ctm = Mat { a: f(1), b: f(2), c: f(3), d: f(4), tx: f(5), ty: f(6) },
            "fillStyle" => {
                if let Some(p) = self.paint(arr.get(1)) {
                    d.cv.state.fill = p;
                }
            }
            "strokeStyle" => {
                if let Some(p) = self.paint(arr.get(1)) {
                    d.cv.state.stroke = p;
                }
            }
            "linearGrad" => self.gradient(id(1), GradientKind::Linear(f(2), f(3), f(4), f(5)), arr.get(6)),
            "radialGrad" => self.gradient(id(1), GradientKind::Radial(f(2), f(3), f(4), f(5), f(6), f(7)), arr.get(8)),
            "conicGrad" => self.gradient(id(1), GradientKind::conic(f(2), f(3), f(4)), arr.get(5)),
            // ["pattern", id, width, height, base64 RGBA, repetition, [a, b, c, d, e, f] | null]
            "pattern" => {
                let (w, h, rep) = (id(2) as u32, id(3) as u32, text(5).unwrap_or("repeat"));
                let px = text(4).and_then(|b64| base64::engine::general_purpose::STANDARD.decode(b64).ok());
                if let Some(image) = px.and_then(|px| image_from_rgba(w, h, &px)) {
                    let mut pattern = Pattern::new(image, w, h, matches!(rep, "repeat" | "repeat-x"), matches!(rep, "repeat" | "repeat-y"));
                    let m: Vec<f64> = arr.get(6).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_f64).collect();
                    if let [a, b, c, d, tx, ty] = m[..] {
                        pattern = pattern.with_transform(Mat { a, b, c, d, tx, ty });
                    }
                    self.patterns.insert(id(1), Rc::new(pattern));
                }
            }
            "globalAlpha" if (0.0..=1.0).contains(&f(1)) => d.cv.state.alpha = f(1),
            "globalCompositeOperation" => {
                if let Some(mode) = text(1).and_then(composite_from_name) {
                    d.cv.state.blend = mode;
                }
            }
            "lineWidth" if f(1).is_finite() && f(1) > 0.0 => d.cv.state.line_width = f(1),
            "lineCap" => {
                d.cv.state.cap = match text(1) {
                    Some("round") => LineCap::Round,
                    Some("square") => LineCap::Square,
                    _ => LineCap::Butt,
                }
            }
            "lineJoin" => {
                d.cv.state.join = match text(1) {
                    Some("round") => LineJoin::Round,
                    Some("bevel") => LineJoin::Bevel,
                    _ => LineJoin::Miter,
                }
            }
            "miterLimit" if f(1).is_finite() && f(1) > 0.0 => d.cv.state.miter = f(1),
            "setLineDash" => {
                let mut dash: Vec<f64> = arr.get(1).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_f64).collect();
                // (A list with a negative or non-finite number is ignored; an odd one counts twice over.)
                if dash.iter().all(|v| v.is_finite() && *v >= 0.0) {
                    if dash.len() % 2 == 1 {
                        dash.extend_from_within(..);
                    }
                    if dash.iter().all(|v| *v == 0.0) {
                        dash.clear();
                    }
                    d.cv.state.dash = dash;
                }
            }
            "lineDashOffset" if finite(1, 1) => d.cv.state.dash_offset = f(1),
            "shadowColor" => {
                if let Some(css) = text(1) {
                    d.cv.state.set_shadow_color(parse_css_color(css));
                }
            }
            "shadowBlur" if f(1).is_finite() && f(1) >= 0.0 => d.cv.state.shadow_blur = f(1),
            "shadowOffsetX" if finite(1, 1) => d.cv.state.shadow_x = f(1),
            "shadowOffsetY" if finite(1, 1) => d.cv.state.shadow_y = f(1),
            "imageSmoothingEnabled" => d.cv.state.smoothing = arr.get(1).and_then(Value::as_bool).unwrap_or(true),
            "font" => {
                if let Some(font) = text(1).and_then(fonts::parse_shorthand) {
                    d.cv.state.set_font(font);
                }
            }
            "textAlign" => {
                if let Some(a) = text(1).and_then(align_of) {
                    d.cv.state.align = a;
                }
            }
            "textBaseline" => {
                if let Some(b) = text(1).and_then(baseline_of) {
                    d.cv.state.baseline = b;
                }
            }
            // ---- paths
            "beginPath" => d.cv.path.clear(),
            "closePath" => d.cv.path.close(),
            "moveTo" => d.cv.path.move_to(&ctm, f(1), f(2)),
            "lineTo" => d.cv.path.line_to(&ctm, f(1), f(2)),
            "quadraticCurveTo" => d.cv.path.quad_to(&ctm, f(1), f(2), f(3), f(4)),
            "bezierCurveTo" => d.cv.path.bezier_to(&ctm, f(1), f(2), f(3), f(4), f(5), f(6)),
            "arcTo" => d.cv.path.arc_to(&ctm, f(1), f(2), f(3), f(4), f(5)),
            "arc" => d.cv.path.arc(&ctm, f(1), f(2), f(3), f(4), f(5), arr.get(6).and_then(Value::as_bool).unwrap_or(false)),
            "ellipse" => d.cv.path.ellipse(&ctm, f(1), f(2), f(3), f(4), f(5), f(6), f(7), arr.get(8).and_then(Value::as_bool).unwrap_or(false)),
            "rect" => d.cv.path.rect(&ctm, f(1), f(2), f(3), f(4)),
            // (The eight radii, x then y, of the corners from the top left clockwise.)
            "roundRect" => {
                let r: Vec<f64> = arr.get(5).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_f64).collect();
                if let Ok(r) = <[f64; 8]>::try_from(r) {
                    d.cv.path.round_rect(&ctm, f(1), f(2), f(3), f(4), r);
                }
            }
            // ---- drawing
            "clearRect" => d.clear_rect(f(1), f(2), f(3), f(4)),
            "fillRect" => d.fill_rect(f(1), f(2), f(3), f(4)),
            "strokeRect" => d.stroke_rect(f(1), f(2), f(3), f(4)),
            "fill" => d.fill(None, text(1) == Some("evenodd")),
            "stroke" => d.stroke(None),
            "clip" => d.cv.clip(None, text(1) == Some("evenodd")),
            "fillText" | "strokeText" => {
                if let Some(t) = text(1).filter(|t| !t.is_empty()) {
                    let max_width = arr.get(4).and_then(Value::as_f64);
                    d.draw_text(&t.encode_utf16().collect::<Vec<u16>>(), f(2), f(3), max_width, if op == "fillText" { Use2::Fill } else { Use2::Stroke });
                }
            }
            // ["drawImage", width, height, base64 RGBA, sx, sy, sw, sh, dx, dy, dw, dh]
            "drawImage" if finite(4, 11) => {
                let (w, h) = (id(1) as u32, id(2) as u32);
                let px = text(3).and_then(|b64| base64::engine::general_purpose::STANDARD.decode(b64).ok());
                if let Some(image) = px.and_then(|px| image_from_rgba(w, h, &px)) {
                    // (Sizes positive, as the rasterizer takes them: a negative one mirrors about its origin.)
                    let (mut sx, mut sy, mut sw, mut sh, mut dx, mut dy, mut dw, mut dh) = (f(4), f(5), f(6), f(7), f(8), f(9), f(10), f(11));
                    for (at, size) in [(&mut sx, &mut sw), (&mut sy, &mut sh), (&mut dx, &mut dw), (&mut dy, &mut dh)] {
                        if *size < 0.0 {
                            *at += *size;
                            *size = -*size;
                        }
                    }
                    if sw > 0.0 && sh > 0.0 && dw > 0.0 && dh > 0.0 {
                        d.draw_image(&image, w, h, sx, sy, sw, sh, dx, dy, dw, dh);
                    }
                }
            }
            _ => {}
        }
    }
}

/// Rasterize a gameplay `Hud` JSON description (`packages/gameplay/src/hud.ts`) onto a transparent
/// unpremultiplied RGBA8 overlay of `width x height` physical pixels at UI scale `scale`.
pub fn render_hud(width: u32, height: u32, scale: f32, hud: &Value) -> Vec<u8> {
    let w = width.max(1) as f64;
    let h = height.max(1) as f64;
    let s = (scale as f64).clamp(1.0, 4.0);
    let mut cmds: Vec<Value> = Vec::new();
    if !hud.is_object() {
        return vec![0u8; (width.max(1) * height.max(1) * 4) as usize];
    }

    let tone_rgba = |tone: Option<&str>, alpha: f64| -> String {
        let (r, g, b) = match tone.unwrap_or("default") {
            "good" => (72, 236, 156),
            "warn" => (255, 200, 68),
            "bad" => (255, 86, 102),
            "accent" => (56, 232, 255),
            "dim" => (176, 190, 210),
            _ => (244, 248, 255),
        };
        let a = if tone == Some("dim") { alpha * 0.82 } else { alpha };
        format!("rgba({r},{g},{b},{a:.3})")
    };

    // Crosshair at screen center.
    if let Some(ch) = hud.get("crosshair").filter(|v| v.is_object()) {
        let cx = w * 0.5;
        let cy = h * 0.5;
        let gap = ch["gap"].as_f64().unwrap_or(0.15).clamp(0.0, 1.0);
        let col = tone_rgba(ch["tone"].as_str(), 0.92);
        cmds.push(json!(["save"]));
        cmds.push(json!(["strokeStyle", col]));
        cmds.push(json!(["fillStyle", col]));
        cmds.push(json!(["lineWidth", 1.75 * s]));
        cmds.push(json!(["shadowColor", "rgba(0,0,0,0.65)"]));
        cmds.push(json!(["shadowBlur", 3.0 * s]));
        match ch["style"].as_str().unwrap_or("cross") {
            "dot" => {
                cmds.push(json!(["beginPath"]));
                cmds.push(json!(["arc", cx, cy, 2.4 * s, 0.0, std::f64::consts::TAU, false]));
                cmds.push(json!(["fill"]));
            }
            "circle" => {
                cmds.push(json!(["beginPath"]));
                cmds.push(json!(["arc", cx, cy, (6.0 + gap * 14.0) * s, 0.0, std::f64::consts::TAU, false]));
                cmds.push(json!(["stroke"]));
            }
            _ => {
                let inner = (4.0 + gap * 14.0) * s;
                let len = 7.0 * s;
                cmds.push(json!(["beginPath"]));
                cmds.push(json!(["moveTo", cx - inner - len, cy]));
                cmds.push(json!(["lineTo", cx - inner, cy]));
                cmds.push(json!(["moveTo", cx + inner, cy]));
                cmds.push(json!(["lineTo", cx + inner + len, cy]));
                cmds.push(json!(["moveTo", cx, cy - inner - len]));
                cmds.push(json!(["lineTo", cx, cy - inner]));
                cmds.push(json!(["moveTo", cx, cy + inner]));
                cmds.push(json!(["lineTo", cx, cy + inner + len]));
                cmds.push(json!(["stroke"]));
            }
        }
        cmds.push(json!(["restore"]));
    }

    // Group items by anchor in their declared order.
    let anchors = ["top-left", "top", "top-right", "left", "center", "right", "bottom-left", "bottom", "bottom-right"];
    let items = hud["items"].as_array().map(Vec::as_slice).unwrap_or_default();
    let pad_x = 20.0 * s;
    let pad_y = 18.0 * s;
    let gap_y = 8.0 * s;

    for anchor in anchors {
        let group: Vec<&Value> = items.iter().filter(|it| it["anchor"].as_str() == Some(anchor)).collect();
        if group.is_empty() {
            continue;
        }
        // Measure each card's (width, height).
        let mut cards: Vec<(&Value, f64, f64)> = Vec::with_capacity(group.len());
        for &it in &group {
            let (cw, ch_box) = match it["type"].as_str().unwrap_or("") {
                "text" => {
                    let sz = match it["size"].as_str().unwrap_or("normal") {
                        "small" => 13.0 * s,
                        "large" => 22.0 * s,
                        _ => 15.5 * s,
                    };
                    let font = format!("600 {sz:.1}px sans-serif");
                    let txt = it["text"].as_str().unwrap_or("");
                    let tw = measure_text(&font, txt);
                    let lw = it["label"].as_str().map_or(0.0, |l| measure_text(&format!("600 {:.1}px sans-serif", 10.5 * s), l));
                    let card_w = tw.max(lw) + 22.0 * s;
                    let card_h = if it["label"].as_str().is_some() { sz + 24.0 * s } else { sz + 13.0 * s };
                    (card_w.max(54.0 * s), card_h)
                }
                "bar" => {
                    let lw = it["label"].as_str().map_or(0.0, |l| measure_text(&format!("700 {:.1}px sans-serif", 11.0 * s), l));
                    let vw = it["text"].as_str().map_or(0.0, |t| measure_text(&format!("600 {:.1}px sans-serif", 11.5 * s), t));
                    let bar_w = (168.0 * s).max(lw + vw + 34.0 * s);
                    let bar_h = if it["label"].is_string() || it["text"].is_string() { 36.0 * s } else { 20.0 * s };
                    (bar_w, bar_h)
                }
                "list" => {
                    let lines = it["lines"].as_array().map(Vec::as_slice).unwrap_or_default();
                    if lines.is_empty() {
                        continue;
                    }
                    let font = format!("500 {:.1}px sans-serif", 13.0 * s);
                    let max_w = lines
                        .iter()
                        .map(|l| l.as_str().or_else(|| l["text"].as_str()).unwrap_or(""))
                        .map(|t| measure_text(&font, t))
                        .fold(80.0 * s, f64::max);
                    (max_w + 22.0 * s, lines.len() as f64 * 19.0 * s + 12.0 * s)
                }
                "table" => {
                    let cols = it["columns"].as_array().map(Vec::as_slice).unwrap_or_default();
                    let rows = it["rows"].as_array().map(Vec::as_slice).unwrap_or_default();
                    let col_n = cols.len().max(1);
                    let cw = (col_n as f64 * 96.0 * s + 28.0 * s).min(w - 2.0 * pad_x);
                    let title_h = if it["title"].is_string() { 24.0 * s } else { 0.0 };
                    let ch_h = title_h + (rows.len() as f64 + 1.0) * 22.0 * s + 16.0 * s;
                    (cw, ch_h)
                }
                _ => continue,
            };
            cards.push((it, cw, ch_box));
        }
        if cards.is_empty() {
            continue;
        }
        let total_h: f64 = cards.iter().map(|c| c.2).sum::<f64>() + gap_y * (cards.len().saturating_sub(1) as f64);
        let mut y = if anchor.starts_with("top") {
            pad_y
        } else if anchor.starts_with("bottom") {
            (h - pad_y - total_h).max(pad_y)
        } else {
            ((h - total_h) * 0.5).max(pad_y)
        };

        for (it, cw, ch_box) in cards {
            let x = if anchor.ends_with("left") {
                pad_x
            } else if anchor.ends_with("right") {
                (w - pad_x - cw).max(pad_x)
            } else {
                (w - cw) * 0.5
            };

            // Frosted dark HUD pill backdrop + hairline border.
            let radius = 8.0 * s;
            cmds.push(json!(["save"]));
            cmds.push(json!(["fillStyle", "rgba(10, 14, 24, 0.66)"]));
            cmds.push(json!(["strokeStyle", "rgba(255, 255, 255, 0.14)"]));
            cmds.push(json!(["lineWidth", 1.0 * s]));
            cmds.push(json!(["beginPath"]));
            cmds.push(json!(["roundRect", x, y, cw, ch_box, [radius, radius, radius, radius, radius, radius, radius, radius]]));
            cmds.push(json!(["fill"]));
            cmds.push(json!(["stroke"]));

            match it["type"].as_str().unwrap_or("") {
                "text" => {
                    let sz = match it["size"].as_str().unwrap_or("normal") {
                        "small" => 13.0 * s,
                        "large" => 22.0 * s,
                        _ => 15.5 * s,
                    };
                    let mut ty = y + 7.0 * s;
                    if let Some(lbl) = it["label"].as_str() {
                        cmds.push(json!(["font", format!("700 {:.1}px sans-serif", 10.5 * s)]));
                        cmds.push(json!(["fillStyle", "rgba(170, 186, 210, 0.82)"]));
                        cmds.push(json!(["textBaseline", "top"]));
                        cmds.push(json!(["textAlign", "left"]));
                        cmds.push(json!(["fillText", lbl, x + 11.0 * s, ty]));
                        ty += 13.5 * s;
                    }
                    cmds.push(json!(["font", format!("600 {sz:.1}px sans-serif")]));
                    cmds.push(json!(["fillStyle", tone_rgba(it["tone"].as_str(), 0.96)]));
                    cmds.push(json!(["textBaseline", "top"]));
                    if anchor == "top" || anchor == "bottom" || anchor == "center" {
                        cmds.push(json!(["textAlign", "center"]));
                        cmds.push(json!(["fillText", it["text"].as_str().unwrap_or(""), x + cw * 0.5, ty]));
                    } else {
                        cmds.push(json!(["textAlign", "left"]));
                        cmds.push(json!(["fillText", it["text"].as_str().unwrap_or(""), x + 11.0 * s, ty]));
                    }
                }
                "bar" => {
                    let val = it["value"].as_f64().unwrap_or(0.0).clamp(0.0, 1.0);
                    let mut by = y + 6.0 * s;
                    if it["label"].is_string() || it["text"].is_string() {
                        if let Some(lbl) = it["label"].as_str() {
                            cmds.push(json!(["font", format!("700 {:.1}px sans-serif", 11.0 * s)]));
                            cmds.push(json!(["fillStyle", "rgba(195, 210, 232, 0.90)"]));
                            cmds.push(json!(["textBaseline", "top"]));
                            cmds.push(json!(["textAlign", "left"]));
                            cmds.push(json!(["fillText", lbl, x + 11.0 * s, by]));
                        }
                        if let Some(txt) = it["text"].as_str() {
                            cmds.push(json!(["font", format!("600 {:.1}px sans-serif", 11.0 * s)]));
                            cmds.push(json!(["fillStyle", tone_rgba(it["tone"].as_str(), 0.95)]));
                            cmds.push(json!(["textBaseline", "top"]));
                            cmds.push(json!(["textAlign", "right"]));
                            cmds.push(json!(["fillText", txt, x + cw - 11.0 * s, by]));
                        }
                        by += 16.0 * s;
                    } else {
                        by = y + (ch_box - 7.0 * s) * 0.5;
                    }
                    let track_x = x + 11.0 * s;
                    let track_w = (cw - 22.0 * s).max(10.0);
                    let track_h = 7.0 * s;
                    let tr = 3.5 * s;
                    cmds.push(json!(["fillStyle", "rgba(255, 255, 255, 0.14)"]));
                    cmds.push(json!(["beginPath"]));
                    cmds.push(json!(["roundRect", track_x, by, track_w, track_h, [tr, tr, tr, tr, tr, tr, tr, tr]]));
                    cmds.push(json!(["fill"]));
                    if val > 0.005 {
                        let fill_w = (track_w * val).max(track_h);
                        cmds.push(json!(["fillStyle", tone_rgba(it["tone"].as_str().or(Some("accent")), 0.95)]));
                        cmds.push(json!(["beginPath"]));
                        cmds.push(json!(["roundRect", track_x, by, fill_w.min(track_w), track_h, [tr, tr, tr, tr, tr, tr, tr, tr]]));
                        cmds.push(json!(["fill"]));
                    }
                }
                "list" => {
                    let lines = it["lines"].as_array().map(Vec::as_slice).unwrap_or_default();
                    cmds.push(json!(["font", format!("500 {:.1}px sans-serif", 13.0 * s)]));
                    cmds.push(json!(["textBaseline", "top"]));
                    cmds.push(json!(["textAlign", "left"]));
                    for (idx, line) in lines.iter().enumerate() {
                        let (txt, tone) = match line.as_str() {
                            Some(t) => (t, None),
                            None => (line["text"].as_str().unwrap_or(""), line["tone"].as_str()),
                        };
                        cmds.push(json!(["fillStyle", tone_rgba(tone, 0.94)]));
                        cmds.push(json!(["fillText", txt, x + 11.0 * s, y + 7.0 * s + idx as f64 * 19.0 * s]));
                    }
                }
                "table" => {
                    let cols = it["columns"].as_array().map(Vec::as_slice).unwrap_or_default();
                    let rows = it["rows"].as_array().map(Vec::as_slice).unwrap_or_default();
                    let highlight = it["highlight"].as_i64();
                    let col_n = cols.len().max(1);
                    let col_w = (cw - 24.0 * s) / col_n as f64;
                    let mut ry = y + 8.0 * s;
                    cmds.push(json!(["textBaseline", "top"]));
                    cmds.push(json!(["textAlign", "left"]));
                    if let Some(title) = it["title"].as_str() {
                        cmds.push(json!(["font", format!("700 {:.1}px sans-serif", 14.0 * s)]));
                        cmds.push(json!(["fillStyle", "rgba(244, 248, 255, 0.96)"]));
                        cmds.push(json!(["fillText", title, x + 12.0 * s, ry]));
                        ry += 24.0 * s;
                    }
                    cmds.push(json!(["font", format!("700 {:.1}px sans-serif", 11.5 * s)]));
                    cmds.push(json!(["fillStyle", "rgba(165, 182, 208, 0.85)"]));
                    for (ci, col) in cols.iter().enumerate() {
                        cmds.push(json!(["fillText", col.as_str().unwrap_or(""), x + 12.0 * s + ci as f64 * col_w, ry]));
                    }
                    ry += 22.0 * s;
                    cmds.push(json!(["font", format!("500 {:.1}px sans-serif", 13.0 * s)]));
                    for (ri, row) in rows.iter().enumerate() {
                        let hi = highlight == Some(ri as i64);
                        if hi {
                            cmds.push(json!(["fillStyle", "rgba(56, 232, 255, 0.18)"]));
                            cmds.push(json!(["fillRect", x + 6.0 * s, ry - 3.0 * s, cw - 12.0 * s, 20.0 * s]));
                        }
                        cmds.push(json!(["fillStyle", if hi { tone_rgba(Some("accent"), 0.98) } else { tone_rgba(None, 0.92) }]));
                        if let Some(cells) = row.as_array() {
                            for (ci, cell) in cells.iter().take(col_n).enumerate() {
                                let text = match cell {
                                    Value::String(st) => st.clone(),
                                    Value::Number(n) => n.to_string(),
                                    _ => String::new(),
                                };
                                cmds.push(json!(["fillText", text, x + 12.0 * s + ci as f64 * col_w, ry]));
                            }
                        }
                        ry += 22.0 * s;
                    }
                }
                _ => {}
            }
            cmds.push(json!(["restore"]));
            y += ch_box + gap_y;
        }
    }

    // Center banner message ("Round 2", etc.).
    if let Some(msg) = hud.get("message").filter(|v| v.is_object()) {
        let title = msg["title"].as_str().unwrap_or("");
        if !title.is_empty() {
            let sub = msg["subtitle"].as_str().unwrap_or("");
            let tf = format!("700 {:.1}px sans-serif", 28.0 * s);
            let sf = format!("500 {:.1}px sans-serif", 15.0 * s);
            let mw = measure_text(&tf, title).max(if sub.is_empty() { 0.0 } else { measure_text(&sf, sub) }) + 36.0 * s;
            let mh = if sub.is_empty() { 52.0 * s } else { 76.0 * s };
            let mx = (w - mw) * 0.5;
            let my = h * 0.24;
            let r = 10.0 * s;
            cmds.push(json!(["save"]));
            cmds.push(json!(["fillStyle", "rgba(10, 14, 24, 0.76)"]));
            cmds.push(json!(["strokeStyle", "rgba(255, 255, 255, 0.18)"]));
            cmds.push(json!(["lineWidth", 1.2 * s]));
            cmds.push(json!(["beginPath"]));
            cmds.push(json!(["roundRect", mx, my, mw, mh, [r, r, r, r, r, r, r, r]]));
            cmds.push(json!(["fill"]));
            cmds.push(json!(["stroke"]));
            cmds.push(json!(["textAlign", "center"]));
            cmds.push(json!(["textBaseline", "top"]));
            cmds.push(json!(["font", tf]));
            cmds.push(json!(["fillStyle", tone_rgba(msg["tone"].as_str(), 0.98)]));
            cmds.push(json!(["fillText", title, w * 0.5, my + 11.0 * s]));
            if !sub.is_empty() {
                cmds.push(json!(["font", sf]));
                cmds.push(json!(["fillStyle", "rgba(195, 210, 232, 0.90)"]));
                cmds.push(json!(["fillText", sub, w * 0.5, my + 46.0 * s]));
            }
            cmds.push(json!(["restore"]));
        }
    }

    rasterize_cmds(width.max(1), height.max(1), None, &cmds)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(px: &[u8], w: usize, x: usize, y: usize) -> [u8; 4] {
        px[(y * w + x) * 4..(y * w + x) * 4 + 4].try_into().unwrap()
    }

    #[test]
    fn css_colors_parse_and_fonts_measure() {
        assert_eq!(parse_css_color("#ff8000"), [1.0, 128.0 / 255.0, 0.0, 1.0]);
        assert_eq!(parse_css_color("rgba(0, 255, 128, 0.5)"), [0.0, 1.0, 128.0 / 255.0, 0.5]);
        let small = measure_text("12px sans-serif", "海风A1");
        let large = measure_text("italic bold 36px 'PingFang SC', sans-serif", "海风A1");
        assert!(small > 12.0 && large > 2.0 * small, "{small} {large}");
        // (A value that is not a CSS font measures as the default font does.)
        assert_eq!(measure_text("no such thing", "abc"), measure_text(DEFAULT_FONT, "abc"));
        let m = text_metrics("20px sans-serif", "Mg", "center");
        // (The actual box is the ink's: within the advance, about its middle.)
        assert!((m[1] - m[0] / 2.0).abs() < 0.15 * m[0] && (m[2] - m[0] / 2.0).abs() < 0.15 * m[0], "centred text extends about half its width each way: {m:?}");
        assert!(m[3] > 0.0 && m[4] > 0.0, "the font's ascent and descent: {m:?}");
    }

    #[test]
    fn canvas2d_rasterizes_shapes_gradients_and_unicode_text_top_down() {
        let cmds = json!([
            ["fillStyle", "#102040"],
            ["fillRect", 0, 0, 128, 64],
            ["fillStyle", "#ff2060"],
            ["fillRect", 0, 0, 128, 16],
            ["font", "bold 24px sans-serif"],
            ["fillStyle", "#ffffff"],
            ["textAlign", "center"],
            ["textBaseline", "middle"],
            ["fillText", "海风A1", 64, 40],
        ])
        .to_string();
        let px = rasterize(128, 64, None, &cmds).unwrap();
        assert_eq!(px.len(), 128 * 64 * 4);
        // Top row (y = 4) is solid #ff2060 (top-down coordinate system verified).
        assert_eq!(at(&px, 128, 8, 4), [255, 32, 96, 255]);
        // Bottom corner (y = 60, x = 4) is background #102040.
        assert_eq!(at(&px, 128, 4, 60), [16, 32, 64, 255]);
        // Text band around y = 26..54 has bright glyph ink pixels over #102040.
        let ink = (26..54).flat_map(|y| (16..112).map(move |x| (x, y))).filter(|&(x, y)| at(&px, 128, x, y)[0] > 160).count();
        assert!(ink > 30, "expected visible glyph ink, got {ink} bright pixels");
    }

    /// What the script's canvas can ask for and the rasterizers before this one did not all draw: dashes and caps, a
    /// translucent stroke whose joints are drawn once, shadows, blend modes, a clip, gradients of each kind,
    /// patterns, images cut to their source, a canvas seeded with pixels.
    #[test]
    fn the_command_list_reaches_the_whole_rasterizer() {
        let red: Vec<u8> = [255u8, 0, 0, 255].repeat(4);
        let tile = base64::engine::general_purpose::STANDARD.encode([[0u8, 0, 255, 255], [255, 255, 0, 255], [255, 255, 0, 255], [0, 0, 255, 255]].concat());
        let cmds = json!([
            // A translucent stroke is as opaque at a corner as along a side.
            ["strokeStyle", "rgba(255,255,255,0.5)"], ["lineWidth", 6], ["strokeRect", 16, 16, 32, 24],
            // A dashed line: on for 4, off for 4.
            ["strokeStyle", "#00ff00"], ["lineWidth", 2], ["setLineDash", [4]], ["beginPath"], ["moveTo", 0, 50], ["lineTo", 64, 50], ["stroke"], ["setLineDash", []],
            // A clip, then a fill wider than it.
            ["save"], ["beginPath"], ["rect", 70, 0, 10, 10], ["clip"], ["fillStyle", "#ff00ff"], ["fillRect", 60, 0, 40, 40], ["restore"],
            // A pattern of a 2 x 2 checker.
            ["pattern", 7, 2, 2, tile, "repeat"], ["fillStyle", { "pattern": 7 }], ["fillRect", 100, 0, 8, 8],
            // An image, the right half of its source outside it.
            ["imageSmoothingEnabled", false], ["drawImage", 2, 2, base64::engine::general_purpose::STANDARD.encode(&red), 1, 0, 2, 2, 100, 20, 16, 16],
            // Multiply over the seeded pixels: white times a colour is the colour.
            ["globalCompositeOperation", "multiply"], ["fillStyle", "#204060"], ["fillRect", 0, 56, 8, 8],
            ["globalCompositeOperation", "source-over"],
            // A conic gradient about (112, 48): red to the right of the centre, the half turn below it.
            ["conicGrad", 3, 0, 112, 48, [[0, "#ff0000"], [0.5, "#0000ff"], [1, "#ff0000"]]], ["fillStyle", { "grad": 3 }], ["fillRect", 96, 40, 32, 16],
        ]);
        let mut base = vec![0u8; 128 * 64 * 4];
        for y in 56..64 {
            for x in 0..8 {
                base[(y * 128 + x) * 4..(y * 128 + x) * 4 + 4].copy_from_slice(&[255, 255, 255, 255]);
            }
        }
        let px = rasterize_cmds(128, 64, Some(&base), cmds.as_array().unwrap());
        let (side, corner) = (at(&px, 128, 32, 16), at(&px, 128, 16, 16));
        assert_eq!(side, [255, 255, 255, 128]);
        assert_eq!(corner, side, "a joint is drawn once");
        assert_eq!(at(&px, 128, 32, 28)[3], 0, "the rectangle's inside is not stroked");
        assert_eq!((at(&px, 128, 1, 50), at(&px, 128, 6, 50)[3]), ([0, 255, 0, 255], 0), "dashes");
        assert_eq!((at(&px, 128, 75, 5), at(&px, 128, 65, 5)[3], at(&px, 128, 75, 20)[3]), ([255, 0, 255, 255], 0, 0), "the clip");
        assert_eq!((at(&px, 128, 100, 0), at(&px, 128, 101, 0), at(&px, 128, 102, 1)), ([0, 0, 255, 255], [255, 255, 0, 255], [255, 255, 0, 255]), "the pattern");
        assert_eq!((at(&px, 128, 104, 28), at(&px, 128, 112, 28)[3]), ([255, 0, 0, 255], 0), "the image, cut to its source");
        assert_eq!(at(&px, 128, 4, 60), [0x20, 0x40, 0x60, 255], "multiply over the pixels the canvas began with");
        // (Only CoreGraphics paints a conic gradient; the other rasterizer leaves it out, and the fill with it.)
        if cfg!(target_os = "macos") {
            let (right, left) = (at(&px, 128, 126, 49), at(&px, 128, 98, 49));
            assert!(right[0] > 200 && right[2] < 60 && left[2] > 200 && left[0] < 60, "the conic gradient: {right:?} {left:?}");
        }
    }

    /// A script's canvas goes on from one command list to the next: its pixels, its state (here a style, a transform
    /// and a clip) and what it was given (a gradient). A resize, or being sent as new, starts it over; pixels the
    /// script wrote itself are taken first; a canvas not kept is not drawn on until it is sent anew.
    #[test]
    fn a_scripts_canvas_keeps_its_state_between_lists() {
        let mut canvases = Canvases::default();
        let list = |cmds: Value| cmds.to_string();
        let first = list(json!([
            ["linearGrad", 4, 0, 0, 8, 0, [[0, "#ff0000"], [1, "#ff0000"]]],
            ["fillStyle", "#00ff00"], ["translate", 4, 0], ["beginPath"], ["rect", 0, 0, 2, 8], ["clip"],
            ["fillRect", -4, 0, 8, 4],
        ]));
        let px = canvases.run(1, 8, 8, true, None, &first).unwrap().unwrap();
        assert_eq!((at(&px, 8, 4, 1), at(&px, 8, 1, 1)[3], at(&px, 8, 6, 1)[3]), ([0, 255, 0, 255], 0, 0), "the clip, under the transform");
        // The next list says nothing of style, transform or clip, and uses the gradient defined before.
        let px = canvases.run(1, 8, 8, false, None, &list(json!([["fillRect", -4, 4, 8, 2], ["fillStyle", { "grad": 4 }], ["fillRect", -4, 6, 8, 2]]))).unwrap().unwrap();
        assert_eq!((at(&px, 8, 5, 5), at(&px, 8, 5, 7), at(&px, 8, 1, 5)[3]), ([0, 255, 0, 255], [255, 0, 0, 255], 0), "state and gradient kept");
        assert_eq!(at(&px, 8, 4, 1), [0, 255, 0, 255], "and the pixels");
        // Pixels the script wrote: over the canvas, whatever its clip.
        let mut wrote = px.clone();
        wrote[0..4].copy_from_slice(&[9, 8, 7, 255]);
        let px = canvases.run(1, 8, 8, false, Some(&wrote), "").unwrap().unwrap();
        assert_eq!(at(&px, 8, 0, 0), [9, 8, 7, 255]);
        // Another size is another canvas: cleared, a new state (no clip, no transform, black).
        let px = canvases.run(1, 4, 4, false, None, &list(json!([["fillRect", 0, 0, 1, 1]]))).unwrap().unwrap();
        assert_eq!((px.len(), at(&px, 4, 0, 0), at(&px, 4, 2, 2)[3]), (64, [0, 0, 0, 255], 0));
        // A canvas that is not kept: not drawn on, until sent as new with the pixels the script holds.
        canvases.release(1);
        assert!(canvases.run(1, 4, 4, false, None, "").unwrap().is_none());
        let px = canvases.run(1, 4, 4, true, Some(&px), &list(json!([["fillRect", 3, 3, 1, 1]]))).unwrap().unwrap();
        assert_eq!((at(&px, 4, 0, 0), at(&px, 4, 3, 3)), ([0, 0, 0, 255], [0, 0, 0, 255]));
        // No more are kept than the bound: the ones drawn on longest ago go first.
        for id in 10..10 + MAX_CANVASES as u32 + 5 {
            canvases.run(id, 1, 1, true, None, "").unwrap();
        }
        assert_eq!(canvases.len(), MAX_CANVASES);
        assert!(canvases.run(1, 4, 4, false, None, "").unwrap().is_none() && canvases.run(12, 1, 1, false, None, "").unwrap().is_none());
        assert!(canvases.run(10 + MAX_CANVASES as u32 + 4, 1, 1, false, None, "").unwrap().is_some());
        assert!(canvases.run(2, 1, 1, false, None, "not json").is_err());
    }

    #[test]
    fn hud_renderer_produces_non_empty_overlay_for_items_and_crosshair() {
        let hud = json!({
            "crosshair": { "style": "cross", "gap": 0.2, "tone": "accent" },
            "items": [
                { "type": "text", "anchor": "top-left", "label": "SPEED", "text": "214 km/h", "size": "large" },
                { "type": "bar", "anchor": "bottom-right", "label": "NITRO", "value": 0.75, "text": "75%", "tone": "accent" }
            ]
        });
        let px = render_hud(320, 180, 1.0, &hud);
        assert_eq!(px.len(), 320 * 180 * 4);
        let non_zero_alpha = px.chunks_exact(4).filter(|p| p[3] > 0).count();
        assert!(non_zero_alpha > 400, "HUD overlay should paint panels and crosshair ({non_zero_alpha} pixels)");
    }
}
