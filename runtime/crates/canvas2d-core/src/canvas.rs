//! A 2D canvas: `CanvasRenderingContext2D`'s state and drawing, by Skia into pixels in memory.
use std::cell::RefCell;
use std::rc::Rc;

use skia_safe::{
    canvas::{SaveLayerRec, SrcRectConstraint},
    gradient::{shaders, Colors, Interpolation},
    image_filters, images, path_utils, surfaces, AlphaType, Color4f, ColorType, CubicResampler, Data, FilterMode, ImageInfo, MipmapMode, PathBuilder, PathEffect, PixelGeometry, Point, Rect,
    SamplingOptions, Shader, SurfaceProps, SurfacePropsFlags, TileMode, M44,
};
pub use skia_safe::{BlendMode, PaintCap as LineCap, PaintJoin as LineJoin};

use crate::filter::{self, color4f, Filter};
use crate::fonts::{self, Font, ParsedFont};
use crate::path::{finite, rect};
pub use crate::path::{Mat, Path, IDENTITY};
use crate::text::{self, Line, Setting};

/// Pixels that do not change: a decoded picture, or a canvas's as they were when it was taken. (A canvas's are only
/// copied when it is drawn on again.)
pub type Image = skia_safe::Image;

fn premultiplied(w: u32, h: u32) -> ImageInfo {
    ImageInfo::new((w as i32, h as i32), ColorType::RGBA8888, AlphaType::Premul, None)
}

/// `ImageData`'s pixels.
fn unpremultiplied(w: usize, h: usize) -> ImageInfo {
    ImageInfo::new((w as i32, h as i32), ColorType::RGBA8888, AlphaType::Unpremul, None)
}

/// An image that owns `data`: premultiplied RGBA8, w x h, rows from the top.
pub fn image_from_premul(w: u32, h: u32, data: Vec<u8>) -> Option<Image> {
    images::raster_from_data(&premultiplied(w, h), Data::new_with_owner(data), w as usize * 4)
}

/// An image of `ImageData` pixels (unpremultiplied RGBA8, w x h). None when the size is empty or the data short.
pub fn image_from_rgba(w: u32, h: u32, rgba: &[u8]) -> Option<Image> {
    let mut data = rgba.get(..w as usize * h as usize * 4).filter(|d| !d.is_empty())?.to_vec();
    for p in data.chunks_exact_mut(4) {
        for i in 0..3 {
            p[i] = crate::codec::premul(p[i], p[3]);
        }
    }
    image_from_premul(w, h, data)
}

/// An image's pixels: premultiplied RGBA8, rows from the top.
pub(crate) fn image_pixels(image: &Image) -> &[u8] {
    image.peek_pixels().and_then(|p| p.bytes()).unwrap_or_default()
}

#[derive(Clone, Copy)]
pub enum Use2 {
    Fill,
    Stroke,
}

#[derive(Clone, Copy, Debug)]
pub enum GradientKind {
    /// From (x, y) to (x, y).
    Linear(f64, f64, f64, f64),
    /// From the circle (x, y, r) to the circle (x, y, r).
    Radial(f64, f64, f64, f64, f64, f64),
    /// From an angle about (x, y).
    Conic(f64, f64, f64),
}

#[derive(Clone, Debug)]
pub struct Gradient {
    pub kind: GradientKind,
    /// Offset and colour, as they were added.
    pub stops: Vec<(f64, [f64; 4])>,
}

impl Gradient {
    pub fn new(kind: GradientKind) -> Self {
        Self { kind, stops: Vec::new() }
    }
    pub fn add_stop(&mut self, offset: f64, rgba: [f64; 4]) {
        if (0.0..=1.0).contains(&offset) {
            self.stops.push((offset, rgba));
        }
    }
    /// None when it paints nothing: no stops, or no way from its start to its end.
    fn shader(&self) -> Option<Shader> {
        let mut stops = self.stops.clone();
        stops.sort_by(|a, b| a.0.total_cmp(&b.0));
        if stops.len() == 1 {
            stops.push(stops[0]);
        }
        if stops.is_empty() {
            return None;
        }
        let (at, colors): (Vec<f32>, Vec<Color4f>) = stops.iter().map(|(o, c)| (*o as f32, color4f(*c))).unzip();
        // (Colours blend as they are written, not premultiplied.)
        let g = skia_safe::gradient::Gradient::new(Colors::new(&colors, Some(&at), TileMode::Clamp, None), Interpolation::from_flags(0));
        let p = |x: f64, y: f64| Point::new(x as f32, y as f32);
        match self.kind {
            GradientKind::Linear(x0, y0, x1, y1) if (x0, y0) != (x1, y1) => shaders::linear_gradient((p(x0, y0), p(x1, y1)), &g, None),
            GradientKind::Radial(x0, y0, r0, x1, y1, r1) if (x0, y0, r0) != (x1, y1, r1) => shaders::two_point_conical_gradient((p(x0, y0), r0 as f32), (p(x1, y1), r1 as f32), &g, None),
            GradientKind::Conic(angle, x, y) => {
                let turn = skia_safe::Matrix::rotate_deg_pivot(angle.to_degrees() as f32, p(x, y));
                shaders::sweep_gradient(p(x, y), (0.0, 360.0), &g, Some(&turn))
            }
            _ => None,
        }
    }
}

/// An image tiled along the axes it repeats on.
#[derive(Clone)]
pub struct Pattern {
    image: Image,
    repeat_x: bool,
    repeat_y: bool,
    transform: Mat,
}

impl Pattern {
    pub fn new(image: Image, repeat_x: bool, repeat_y: bool) -> Self {
        Pattern { image, repeat_x, repeat_y, transform: IDENTITY }
    }
    /// The same pattern under another transform (`CanvasPattern.setTransform`).
    pub fn with_transform(&self, transform: Mat) -> Self {
        Pattern { transform, ..self.clone() }
    }
}

#[derive(Clone)]
pub enum Paint {
    /// Red, green, blue and alpha from 0 to 1, not premultiplied.
    Color([f64; 4]),
    Gradient(Rc<RefCell<Gradient>>),
    Pattern(Rc<Pattern>),
}

impl Paint {
    pub fn color(r: f64, g: f64, b: f64, a: f64) -> Self {
        Paint::Color([r, g, b, a])
    }
}

pub fn composite_from_name(name: &str) -> Option<BlendMode> {
    use BlendMode::*;
    Some(match name {
        "source-over" => SrcOver,
        "source-in" => SrcIn,
        "source-out" => SrcOut,
        "source-atop" => SrcATop,
        "destination-over" => DstOver,
        "destination-in" => DstIn,
        "destination-out" => DstOut,
        "destination-atop" => DstATop,
        "lighter" => Plus,
        "copy" => Src,
        "xor" => Xor,
        "multiply" => Multiply,
        "screen" => Screen,
        "overlay" => Overlay,
        "darken" => Darken,
        "lighten" => Lighten,
        "color-dodge" => ColorDodge,
        "color-burn" => ColorBurn,
        "hard-light" => HardLight,
        "soft-light" => SoftLight,
        "difference" => Difference,
        "exclusion" => Exclusion,
        "hue" => Hue,
        "saturation" => Saturation,
        "color" => Color,
        "luminosity" => Luminosity,
        _ => return None,
    })
}

#[derive(Clone)]
pub struct State {
    pub ctm: Mat,
    pub fill: Paint,
    pub stroke: Paint,
    pub line_width: f64,
    pub cap: LineCap,
    pub join: LineJoin,
    pub miter: f64,
    pub dash: Vec<f64>,
    pub dash_offset: f64,
    pub alpha: f64,
    pub blend: BlendMode,
    pub shadow_x: f64,
    pub shadow_y: f64,
    pub shadow_blur: f64,
    pub shadow_color: [f64; 4],
    pub filter: Vec<Filter>,
    pub smoothing: bool,
    /// 0 low, 1 medium, 2 high.
    pub smoothing_quality: u8,
    font: ParsedFont,
    /// The language the font was chosen for.
    lang: Rc<str>,
    /// What answered it, and at which `fonts::version`.
    resolved: RefCell<Option<(usize, Rc<Font>)>>,
    /// 0 start, 1 end, 2 left, 3 right, 4 center.
    pub align: u8,
    /// 0 alphabetic, 1 top, 2 hanging, 3 middle, 4 ideographic, 5 bottom.
    pub baseline: u8,
    pub rtl: bool,
    pub letter_spacing: f64,
    pub word_spacing: f64,
    pub kerning: bool,
}

impl State {
    /// `lang`: the language of the text, empty for none.
    pub fn set_font(&mut self, font: ParsedFont, lang: &str) {
        self.font = font;
        self.lang = lang.into();
        self.resolved = RefCell::default();
    }
    pub fn font(&self) -> &ParsedFont {
        &self.font
    }
    fn faces(&self) -> Rc<Font> {
        let version = fonts::version();
        let mut resolved = self.resolved.borrow_mut();
        match &*resolved {
            Some((of, font)) if *of == version => font.clone(),
            _ => resolved.insert((version, fonts::resolve(&self.font, &self.lang))).1.clone(),
        }
    }
    fn setting(&self) -> Setting {
        Setting { rtl: self.rtl, letter: self.letter_spacing, word: self.word_spacing, kerning: self.kerning }
    }
    /// How far left of its x a line `width` px wide begins.
    fn before(&self, width: f64) -> f64 {
        match (self.align, self.rtl) {
            (4, _) => width / 2.0,
            (3, _) | (1, false) | (0, true) => width,
            _ => 0.0,
        }
    }
    /// How far below its y a line's alphabetic baseline lies.
    fn below(&self, font: &Font) -> f64 {
        match self.baseline {
            1 => font.em.0,
            2 => font.line.ascent * 0.8,
            3 => (font.em.0 - font.em.1) / 2.0,
            4 => -font.line.descent,
            5 => -font.em.1,
            _ => 0.0,
        }
    }
}

impl Default for State {
    fn default() -> Self {
        Self {
            ctm: IDENTITY,
            fill: Paint::color(0.0, 0.0, 0.0, 1.0),
            stroke: Paint::color(0.0, 0.0, 0.0, 1.0),
            line_width: 1.0,
            cap: LineCap::Butt,
            join: LineJoin::Miter,
            miter: 10.0,
            dash: Vec::new(),
            dash_offset: 0.0,
            alpha: 1.0,
            blend: BlendMode::SrcOver,
            shadow_x: 0.0,
            shadow_y: 0.0,
            shadow_blur: 0.0,
            shadow_color: [0.0; 4],
            filter: Vec::new(),
            smoothing: true,
            smoothing_quality: 0,
            font: ParsedFont::default(),
            lang: "".into(),
            resolved: RefCell::default(),
            align: 0,
            baseline: 0,
            rtl: false,
            letter_spacing: 0.0,
            word_spacing: 0.0,
            kerning: true,
        }
    }
}

/// The clip, and what `save` keeps of it, are the Skia canvas's; the rest of the state is here.
pub struct Canvas {
    pub state: State,
    stack: Vec<State>,
    pub path: Path,
    /// Its pixels may have changed since this was last cleared.
    pub dirty: bool,
    /// None: no pixels (an empty size, or one that cannot be allocated), and nothing is drawn.
    surface: Option<skia_safe::Surface>,
}

/// The largest canvas a browser allows, by side and by area.
const MAX_SIDE: u32 = 32767;
const MAX_AREA: u64 = 268_435_456;

/// The blend modes that change the canvas where nothing is drawn too.
fn reaches_everywhere(mode: BlendMode) -> bool {
    matches!(mode, BlendMode::SrcIn | BlendMode::SrcOut | BlendMode::DstIn | BlendMode::DstATop | BlendMode::Src)
}

impl Canvas {
    /// Transparent, in the default state.
    pub fn new(width: u32, height: u32) -> Self {
        let fits = width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE && width as u64 * height as u64 <= MAX_AREA;
        // (How strongly text is drawn: a browser's contrast and gamma.)
        let props = SurfaceProps::new_with_text_properties(SurfacePropsFlags::empty(), PixelGeometry::Unknown, 1.0, 2.2);
        let mut surface = fits.then(|| surfaces::raster(&premultiplied(width, height), width as usize * 4, Some(&props))).flatten();
        if let Some(s) = &mut surface {
            // (Kept below everything the page saves: `reset` goes back to it.)
            s.canvas().save();
        }
        Canvas { state: State::default(), stack: Vec::new(), path: Path::default(), dirty: false, surface }
    }

    /// Premultiplied RGBA8, rows from the top, without gaps; empty when the canvas has no pixels.
    pub fn pixels(&self) -> &[u8] {
        let Some(mut surface) = self.surface.clone() else { return &[] };
        let Some(bytes) = surface.peek_pixels().and_then(|p| p.bytes()) else { return &[] };
        // SAFETY: the pixels are the surface's, which `self` holds as well as this second reference to it. They are
        // written or moved only by drawing, which takes `self` mutably.
        unsafe { std::slice::from_raw_parts(bytes.as_ptr(), bytes.len()) }
    }

    /// The canvas as it is now.
    pub fn image(&self) -> Option<Image> {
        Some(self.surface.clone()?.image_snapshot())
    }

    /// Back to a new canvas's state, cleared.
    pub fn reset(&mut self) {
        self.state = State::default();
        self.stack.clear();
        self.path.clear();
        self.dirty = true;
        if let Some(s) = &mut self.surface {
            let c = s.canvas();
            c.restore_to_count(1);
            c.save();
            c.clear(Color4f::new(0.0, 0.0, 0.0, 0.0));
        }
    }

    pub fn save(&mut self) {
        self.stack.push(self.state.clone());
        if let Some(s) = &mut self.surface {
            s.canvas().save();
        }
    }

    pub fn restore(&mut self) {
        if let Some(state) = self.stack.pop() {
            self.state = state;
            if let Some(s) = &mut self.surface {
                s.canvas().restore();
            }
        }
    }

    /// How an image drawn at `scale` times its size (before the transform) is read.
    fn sampling(&self, scale: (f64, f64)) -> SamplingOptions {
        let m = &self.state.ctm;
        let smaller = m.a.hypot(m.b) * scale.0.abs() < 1.0 || m.c.hypot(m.d) * scale.1.abs() < 1.0;
        match (self.state.smoothing, self.state.smoothing_quality) {
            (false, _) => SamplingOptions::default(),
            (_, 0) => SamplingOptions::new(FilterMode::Linear, MipmapMode::None),
            (_, 2) if !smaller => SamplingOptions::from(CubicResampler::mitchell()),
            _ => SamplingOptions::new(FilterMode::Linear, MipmapMode::Linear),
        }
    }

    fn paint(&self, use_: Use2) -> skia_safe::Paint {
        let s = &self.state;
        let mut p = skia_safe::Paint::default();
        p.set_anti_alias(true);
        let shader = match if let Use2::Stroke = use_ { &s.stroke } else { &s.fill } {
            Paint::Color(c) => {
                p.set_color4f(color4f([c[0], c[1], c[2], c[3] * s.alpha]), None);
                None
            }
            Paint::Gradient(g) => Some(g.borrow().shader()),
            Paint::Pattern(t) => {
                let tile = |repeat| if repeat { TileMode::Repeat } else { TileMode::Decal };
                Some(t.image.to_shader((tile(t.repeat_x), tile(t.repeat_y)), self.sampling((t.transform.a.hypot(t.transform.b), t.transform.c.hypot(t.transform.d))), &t.transform.skia()))
            }
        };
        match shader {
            None => {}
            Some(None) => {
                p.set_color4f(Color4f::new(0.0, 0.0, 0.0, 0.0), None);
            }
            Some(shader) => {
                p.set_shader(shader).set_alpha_f(s.alpha as f32);
            }
        }
        if let Use2::Stroke = use_ {
            p.set_stroke(true).set_stroke_width(s.line_width as f32).set_stroke_cap(s.cap).set_stroke_join(s.join).set_stroke_miter(s.miter as f32);
            if !s.dash.is_empty() {
                let dash: Vec<f32> = s.dash.iter().map(|v| *v as f32).collect();
                p.set_path_effect(PathEffect::dash(&dash, s.dash_offset as f32));
            }
        }
        p
    }

    /// The one way everything is drawn: its shadow, then `shape` itself, each put on the canvas by the blend mode.
    /// Straight on it, or, where a filter, the shadow or the blend mode reaches past the shape, by way of a layer.
    /// `bounds`: the shape's box, in the units it is drawn in, without what a stroke adds.
    fn draw(&mut self, mut paint: skia_safe::Paint, bounds: impl FnOnce() -> Rect, shape: impl Fn(&skia_safe::Canvas, &skia_safe::Paint)) {
        let s = &self.state;
        let Some(surface) = &mut self.surface else { return };
        if s.ctm.invert().is_none() {
            return;
        }
        self.dirty = true;
        let ctm = s.ctm.skia();
        let canvas = surface.canvas();
        let shadow = s.blend != BlendMode::Src && s.shadow_color[3] > 0.0 && (s.shadow_blur > 0.0 || s.shadow_x != 0.0 || s.shadow_y != 0.0);
        let everywhere = reaches_everywhere(s.blend);
        let straight = !everywhere && s.filter.is_empty();
        if straight && !shadow {
            paint.set_blend_mode(s.blend);
            canvas.set_matrix(&M44::from(&ctm));
            shape(canvas, &paint);
            return;
        }
        let mut around = bounds();
        if paint.style() != skia_safe::PaintStyle::Fill {
            let out = (s.line_width * s.miter.max(1.5)) as f32;
            around.outset((out, out));
        }
        let mut around = ctm.map_rect(around).0;
        around.outset((1.0, 1.0));
        let through = |paint: &skia_safe::Paint, effect| {
            let mut layer = skia_safe::Paint::default();
            layer.set_blend_mode(s.blend).set_image_filter(effect);
            // (Opened in canvas pixels: neither a shadow's offset and blur nor a filter's turn with the transform.)
            canvas.save();
            canvas.reset_matrix();
            let rec = SaveLayerRec::default().paint(&layer);
            canvas.save_layer(&if everywhere { rec } else { rec.bounds(&around) });
            canvas.set_matrix(&M44::from(&ctm));
            shape(canvas, paint);
            canvas.restore();
            canvas.restore();
        };
        if shadow {
            let blur = (s.shadow_blur / 2.0) as f32;
            // (In the shadow's colour from the start: how strongly text is drawn depends on it.)
            let mut shade = paint.clone();
            if shade.shader().is_none() && s.filter.is_empty() {
                let [r, g, b, _] = s.shadow_color;
                shade.set_color4f(color4f([r, g, b, paint.color4f().a as f64]), None);
            }
            through(&shade, image_filters::drop_shadow_only((s.shadow_x as f32, s.shadow_y as f32), (blur, blur), color4f(s.shadow_color), None, filter::chain(&s.filter), None));
        }
        if straight {
            paint.set_blend_mode(s.blend);
            canvas.set_matrix(&M44::from(&ctm));
            shape(canvas, &paint);
        } else {
            through(&paint, filter::chain(&s.filter));
        }
    }

    /// A `Path2D`, or the current path (which is in canvas pixels), in the units of the transform.
    fn in_user_space(&self, path2d: Option<&Path>, evenodd: bool) -> Option<skia_safe::Path> {
        match path2d {
            Some(p) => Some(p.skia(evenodd)),
            None if self.state.ctm == IDENTITY => Some(self.path.skia(evenodd)),
            None => Some(self.path.skia(evenodd).make_transform(&self.state.ctm.invert()?.skia())),
        }
    }

    fn draw_path(&mut self, path: Option<skia_safe::Path>, use_: Use2) {
        if let Some(path) = path {
            self.draw(self.paint(use_), || *path.bounds(), |c, p| {
                c.draw_path(&path, p);
            });
        }
    }

    pub fn fill(&mut self, path2d: Option<&Path>, evenodd: bool) {
        self.draw_path(self.in_user_space(path2d, evenodd), Use2::Fill);
    }

    pub fn stroke(&mut self, path2d: Option<&Path>) {
        self.draw_path(self.in_user_space(path2d, false), Use2::Stroke);
    }

    pub fn clip(&mut self, path2d: Option<&Path>, evenodd: bool) {
        let path = match path2d {
            Some(p) => p.skia(evenodd).make_transform(&self.state.ctm.skia()),
            None => self.path.skia(evenodd),
        };
        if let Some(s) = &mut self.surface {
            let c = s.canvas();
            c.reset_matrix();
            c.clip_path(&path, None, true);
        }
    }

    /// (x, y) in canvas pixels, whatever the transform.
    pub fn is_point_in_path(&self, path2d: Option<&Path>, x: f64, y: f64, evenodd: bool) -> bool {
        let Some((path, at)) = self.in_user_space(path2d, evenodd).zip(self.state.ctm.invert().map(|m| m.apply(x, y))) else { return false };
        finite(&[x, y]) && path.contains((at.0 as f32, at.1 as f32))
    }

    pub fn is_point_in_stroke(&self, path2d: Option<&Path>, x: f64, y: f64) -> bool {
        let Some((path, at)) = self.in_user_space(path2d, false).zip(self.state.ctm.invert().map(|m| m.apply(x, y))) else { return false };
        let mut outline = PathBuilder::new();
        path_utils::fill_path_with_paint(&path, &self.paint(Use2::Stroke), &mut outline, None, self.state.ctm.skia());
        finite(&[x, y]) && outline.contains((at.0 as f32, at.1 as f32))
    }

    pub fn fill_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        if finite(&[x, y, w, h]) && w != 0.0 && h != 0.0 {
            let r = rect(x, y, w, h);
            self.draw(self.paint(Use2::Fill), || r, |c, p| {
                c.draw_rect(r, p);
            });
        }
    }

    pub fn stroke_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        if finite(&[x, y, w, h]) && (w != 0.0 || h != 0.0) {
            let mut path = Path::default();
            // (Flat: a line, there and not back.)
            if w == 0.0 || h == 0.0 {
                path.move_to(&IDENTITY, x, y);
                path.line_to(&IDENTITY, x + w, y + h);
            } else {
                path.rect(&IDENTITY, x, y, w, h);
            }
            self.draw_path(Some(path.skia(false)), Use2::Stroke);
        }
    }

    /// Transparent black inside the clip, whatever else the state says.
    pub fn clear_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        if !finite(&[x, y, w, h]) || self.state.ctm.invert().is_none() {
            return;
        }
        if let Some(s) = &mut self.surface {
            let mut p = skia_safe::Paint::default();
            // (To whole pixels: the default paint does not smooth edges, and browsers do not here.)
            p.set_blend_mode(BlendMode::Clear);
            let c = s.canvas();
            c.set_matrix(&M44::from(&self.state.ctm.skia()));
            c.draw_rect(rect(x, y, w, h), &p);
            self.dirty = true;
        }
    }

    /// `text` (UTF-16) at (x, y), filled or stroked, under the state's font, alignment and baseline; pressed together
    /// where it is wider than `max_width`.
    pub fn draw_text(&mut self, text: &[u16], x: f64, y: f64, max_width: Option<f64>, use_: Use2) {
        if !finite(&[x, y]) || text.is_empty() || max_width.is_some_and(|m| !(m > 0.0 && m.is_finite())) || self.surface.is_none() {
            return;
        }
        let s = &self.state;
        let font = s.faces();
        let line = text::line(&font, text, s.setting());
        let k = max_width.filter(|m| line.width > *m).map_or(1.0, |m| m / line.width);
        let (x, y) = (x - s.before(line.width * k), y + s.below(&font));
        // (Pressed by the transform, as browsers do: the outline and the gradient or pattern are pressed with it.)
        let (saved, at) = (s.ctm, ((x / k) as f32, y as f32));
        if k < 1.0 {
            self.state.ctm = saved.times(&Mat { a: k, ..IDENTITY });
        }
        self.draw(self.paint(use_), || line.ink().unwrap_or_default().with_offset(at), |c, p| {
            for run in &line.runs {
                c.draw_glyphs_at(&run.glyphs, &run.at[..], at, &run.font, p);
            }
            if let Some(dots) = &line.dots {
                c.draw_path(&dots.with_offset(at), p);
            }
        });
        self.state.ctm = saved;
    }

    /// `TextMetrics` of `text`: width; actual bounding box left and right; font bounding box ascent and descent;
    /// actual bounding box ascent and descent; em height ascent and descent; hanging, alphabetic and ideographic
    /// baseline.
    pub fn measure_text(&self, text: &[u16]) -> [f64; 12] {
        let s = &self.state;
        let font = s.faces();
        let line: Line = text::line(&font, text, s.setting());
        let (before, below) = (s.before(line.width), s.below(&font));
        let ink = line.ink().unwrap_or_default();
        let (up, down) = (font.line.ascent, font.line.descent);
        [
            line.width,
            before - ink.left as f64,
            ink.right as f64 - before,
            up - below,
            down + below,
            -ink.top as f64 - below,
            ink.bottom as f64 + below,
            font.em.0 - below,
            font.em.1 + below,
            up * 0.8 - below,
            -below,
            -down - below,
        ]
    }

    /// The rectangle (sx, sy, sw, sh) of `image` into (dx, dy, dw, dh), sizes positive. A source rectangle that
    /// reaches outside the image is cut to it, and the destination shrinks with it (the specification's rule); nothing
    /// is drawn of one that lies outside.
    #[allow(clippy::too_many_arguments)]
    pub fn draw_image(&mut self, image: &Image, sx: f64, sy: f64, sw: f64, sh: f64, dx: f64, dy: f64, dw: f64, dh: f64) {
        if !finite(&[sx, sy, sw, sh, dx, dy, dw, dh]) || !(sw > 0.0 && sh > 0.0) {
            return;
        }
        let cut = |at: f64, size: f64, whole: i32| (at.max(0.0), (at + size).min(whole as f64));
        let ((x0, x1), (y0, y1)) = (cut(sx, sw, image.width()), cut(sy, sh, image.height()));
        if x0 >= x1 || y0 >= y1 {
            return;
        }
        let (kx, ky) = (dw / sw, dh / sh);
        let from = Rect::new(x0 as f32, y0 as f32, x1 as f32, y1 as f32);
        let to = rect(dx + (x0 - sx) * kx, dy + (y0 - sy) * ky, (x1 - x0) * kx, (y1 - y0) * ky);
        let mut p = skia_safe::Paint::default();
        p.set_anti_alias(true).set_alpha_f(self.state.alpha as f32);
        let sampling = self.sampling((kx, ky));
        self.draw(p, || to, |c, p| {
            c.draw_image_rect_with_sampling_options(image, Some((&from, SrcRectConstraint::Fast)), to, sampling, p);
        });
    }

    /// The pixels of a rectangle as `ImageData` has them (unpremultiplied RGBA8), written to `out`; what lies outside
    /// the canvas is transparent black.
    pub fn get_image_data(&self, sx: i64, sy: i64, sw: usize, sh: usize, out: &mut [u8]) {
        let out = &mut out[..sw * sh * 4];
        out.fill(0);
        let far = |v: i64| v.clamp(-(1 << 30), 1 << 30) as i32;
        if let Some(mut s) = self.surface.clone().filter(|_| !out.is_empty()) {
            s.read_pixels(&unpremultiplied(sw, sh), out, sw * 4, (far(sx), far(sy)));
        }
    }

    /// `ImageData` pixels (unpremultiplied RGBA8, sw x sh) written at (dx, dy), those inside `dirty` (x0, y0, x1, y1);
    /// no state applies.
    pub fn put_image_data(&mut self, src: &[u8], sw: usize, sh: usize, dx: i64, dy: i64, dirty: (i64, i64, i64, i64)) {
        let (x0, y0) = (dirty.0.clamp(0, sw as i64), dirty.1.clamp(0, sh as i64));
        let (x1, y1) = (dirty.2.clamp(x0, sw as i64), dirty.3.clamp(y0, sh as i64));
        let (w, h) = ((x1 - x0) as usize, (y1 - y0) as usize);
        let Some(s) = self.surface.as_mut().filter(|_| w > 0 && h > 0 && src.len() >= sw * sh * 4) else { return };
        let far = |v: i64| v.clamp(-(1 << 30), 1 << 30) as i32;
        self.dirty |= s.canvas().write_pixels(&unpremultiplied(w, h), &src[(y0 as usize * sw + x0 as usize) * 4..], sw * 4, (far(dx + x0), far(dy + y0)));
    }
}
