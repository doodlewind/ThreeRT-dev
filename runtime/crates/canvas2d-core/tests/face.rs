//! What a binding relies on. Exact where a canvas must be (opaque fills, pixels written and read back), by region
//! elsewhere.
use std::cell::RefCell;
use std::rc::Rc;

use threert_canvas2d_core::canvas::{composite_from_name, image_from_rgba, Canvas, Gradient, GradientKind, LineCap, LineJoin, Mat, Paint, Path, Pattern, Use2, IDENTITY};
use threert_canvas2d_core::registry::Surface;
use threert_canvas2d_core::fonts;

fn at(s: &Surface, x: i64, y: i64) -> [u8; 4] {
    let mut out = [0u8; 4];
    s.image_data(x, y, 1, 1, &mut out);
    out
}

fn near(a: [u8; 4], b: [u8; 4], by: u8) -> bool {
    a.iter().zip(&b).all(|(x, y)| x.abs_diff(*y) <= by)
}

fn utf16(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

#[test]
fn fills_are_exact_and_the_state_applies() {
    let mut s = Surface::canvas(64, 48);
    let d = s.canvas_mut();
    d.state.fill = Paint::color(16.0 / 255.0, 32.0 / 255.0, 64.0 / 255.0, 1.0);
    d.fill_rect(0.0, 0.0, 64.0, 48.0);
    d.state.fill = Paint::color(1.0, 32.0 / 255.0, 96.0 / 255.0, 1.0);
    d.fill_rect(0.0, 0.0, 64.0, 12.0);
    // (Under a transform: twice the size, moved.)
    d.save();
    d.state.ctm = Mat { a: 2.0, b: 0.0, c: 0.0, d: 2.0, tx: 10.0, ty: 20.0 };
    d.state.fill = Paint::color(0.0, 1.0, 0.0, 1.0);
    d.fill_rect(0.0, 0.0, 5.0, 5.0);
    d.restore();
    d.state.alpha = 0.5;
    d.state.fill = Paint::color(1.0, 1.0, 1.0, 1.0);
    d.fill_rect(40.0, 30.0, 10.0, 10.0);
    d.state.alpha = 1.0;
    d.clear_rect(56.0, 40.0, 8.0, 8.0);
    assert_eq!(at(&s, 8, 4), [255, 32, 96, 255], "a second opaque fill covers the first");
    assert_eq!(at(&s, 4, 40), [16, 32, 64, 255]);
    assert_eq!(at(&s, 15, 25), [0, 255, 0, 255], "the transform scales and moves a fill");
    assert_eq!(at(&s, 22, 25), [16, 32, 64, 255]);
    assert!(near(at(&s, 45, 35), [136, 144, 160, 255], 2), "half of white over the fill: {:?}", at(&s, 45, 35));
    assert_eq!(at(&s, 60, 44), [0, 0, 0, 0], "clearRect leaves transparent black");
    assert_eq!(at(&s, -1, 0), [0, 0, 0, 0], "outside the canvas reads transparent black");
}

#[test]
fn paths_fill_stroke_clip_and_hit_test() {
    let mut s = Surface::canvas(80, 60);
    let d = s.canvas_mut();
    let white = Paint::color(1.0, 1.0, 1.0, 1.0);
    d.state.fill = white.clone();
    // A square with a square hole (even-odd).
    let m = d.state.ctm;
    d.path.rect(&m, 5.0, 5.0, 30.0, 30.0);
    d.path.rect(&m, 15.0, 15.0, 10.0, 10.0);
    d.fill(None, true);
    assert!(d.is_point_in_path(None, 8.0, 8.0, true));
    assert!(d.is_point_in_path(None, 20.0, 20.0, false));
    assert!(!d.is_point_in_path(None, 20.0, 20.0, true), "the hole");
    assert!(d.is_point_in_stroke(None, 5.4, 20.0) && !d.is_point_in_stroke(None, 8.0, 20.0));
    // A Path2D triangle, stroked round.
    let mut tri = Path::default();
    tri.move_to(&IDENTITY, 45.0, 10.0);
    tri.line_to(&IDENTITY, 75.0, 10.0);
    tri.line_to(&IDENTITY, 60.0, 30.0);
    tri.close();
    d.state.stroke = Paint::color(1.0, 0.0, 0.0, 1.0);
    d.state.line_width = 4.0;
    d.state.cap = LineCap::Round;
    d.state.join = LineJoin::Round;
    d.stroke(Some(&tri));
    // A clip: only the left half of a fill below.
    d.save();
    d.path.clear();
    d.path.rect(&m, 0.0, 40.0, 40.0, 20.0);
    d.clip(None, false);
    d.state.fill = Paint::color(0.0, 0.0, 1.0, 1.0);
    d.fill_rect(0.0, 40.0, 80.0, 20.0);
    d.restore();
    assert_eq!(at(&s, 8, 8), [255, 255, 255, 255]);
    assert_eq!(at(&s, 20, 20), [0, 0, 0, 0], "the hole of an even-odd fill");
    assert_eq!(at(&s, 60, 10), [255, 0, 0, 255], "on the stroked side");
    assert_eq!(at(&s, 60, 18), [0, 0, 0, 0], "inside the stroked triangle");
    assert_eq!(at(&s, 20, 50), [0, 0, 255, 255]);
    assert_eq!(at(&s, 60, 50), [0, 0, 0, 0], "outside the clip");
}

#[test]
fn gradients_patterns_images_and_pixels() {
    let mut s = Surface::canvas(64, 64);
    let d = s.canvas_mut();
    let mut g = Gradient::new(GradientKind::Linear(0.0, 0.0, 64.0, 0.0));
    g.add_stop(0.0, [1.0, 0.0, 0.0, 1.0]);
    g.add_stop(1.0, [0.0, 0.0, 1.0, 1.0]);
    d.state.fill = Paint::Gradient(Rc::new(RefCell::new(g)));
    d.fill_rect(0.0, 0.0, 64.0, 16.0);
    // A 2 x 2 checker, as an image and as a pattern.
    let checker: Vec<u8> = [[255u8, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 255, 255]].concat();
    let img = image_from_rgba(2, 2, &checker).unwrap();
    d.state.smoothing = false;
    d.draw_image(&img, 0.0, 0.0, 2.0, 2.0, 0.0, 16.0, 16.0, 16.0);
    // (A source rectangle half outside the image: cut to it, the destination with it.)
    d.draw_image(&img, 1.0, 0.0, 2.0, 2.0, 32.0, 16.0, 16.0, 16.0);
    d.state.fill = Paint::Pattern(Rc::new(Pattern::new(image_from_rgba(2, 2, &checker).unwrap(), true, true)));
    d.fill_rect(0.0, 32.0, 8.0, 8.0);
    let data: Vec<u8> = [[10u8, 20, 30, 255], [200, 100, 50, 128]].concat();
    d.put_image_data(&data, 2, 1, 40, 50, (0, 0, 2, 1));
    let (l, r) = (at(&s, 2, 8), at(&s, 61, 8));
    assert!(l[0] > 230 && l[2] < 25 && r[2] > 230 && r[0] < 25, "red to blue: {l:?} .. {r:?}");
    assert_eq!(at(&s, 4, 20), [255, 0, 0, 255], "the image's first texel, magnified unsmoothed");
    assert_eq!(at(&s, 12, 28), [255, 255, 255, 255]);
    assert_eq!(at(&s, 36, 20), [0, 255, 0, 255], "the half of the source inside the image");
    assert_eq!(at(&s, 44, 20), [0, 0, 0, 0], "and nothing where the source was outside");
    assert_eq!(at(&s, 0, 32), [255, 0, 0, 255]);
    assert_eq!(at(&s, 3, 33), [255, 255, 255, 255], "the pattern repeats");
    assert_eq!(at(&s, 40, 50), [10, 20, 30, 255], "opaque pixels are written and read back as they were");
    assert!(near(at(&s, 41, 50), [200, 100, 50, 128], 2), "translucent ones within the rounding of premultiplication");
    assert!(composite_from_name("multiply").is_some() && composite_from_name("no-such-mode").is_none());
}

/// Text is drawn, and nothing panics, whatever is asked: styles and weights the installed fonts may not have, generic
/// families, a family that does not exist, scripts the first font lacks.
#[test]
fn text_is_drawn_for_any_font_request() {
    for (font, text) in [
        ("20px sans-serif", "Hello 123"),
        ("italic bold 20px serif", "Italic bold"),
        ("900 18px monospace", "mono {}[]"),
        ("oblique 300 20px 'No Such Family', fantasy", "fallback"),
        ("20px sans-serif", "\u{6d77}\u{98ce} \u{30cd}\u{30aa}\u{30f3} \u{d55c}\u{ae00}"),
        ("small-caps 16px system-ui", "caps"),
    ] {
        let mut s = Surface::canvas(240, 48);
        let d = s.canvas_mut();
        d.state.set_font(fonts::parse_shorthand(font).unwrap(), "");
        d.state.fill = Paint::color(1.0, 1.0, 1.0, 1.0);
        d.state.baseline = 3;
        let t = utf16(text);
        let m = d.measure_text(&t);
        assert!(m[0] > 20.0 && m[0] < 240.0, "{font}: {text:?} measures {}", m[0]);
        d.draw_text(&t, 4.0, 24.0, None, Use2::Fill);
        d.state.stroke = Paint::color(1.0, 0.0, 0.0, 1.0);
        d.draw_text(&t, 4.0, 24.0, None, Use2::Stroke);
        let mut px = vec![0u8; 240 * 48 * 4];
        s.image_data(0, 0, 240, 48, &mut px);
        let ink = px.chunks_exact(4).filter(|p| p[3] > 96).count();
        assert!(ink > 60, "{font}: {text:?} drew {ink} pixels");
    }
    assert!(fonts::parse_shorthand("not a font").is_none());
}

/// Text is drawn as any path is: stroked (an outline, not a filled glyph), condensed to a
/// `maxWidth`, turned with the transform, and kept inside the clip.
#[test]
fn text_is_stroked_condensed_turned_and_clipped() {
    // The box of the ink (x0, y0, x1, y1) and how many pixels it is.
    fn ink(s: &Surface) -> ((usize, usize, usize, usize), usize) {
        let (w, h) = (s.width as usize, s.height as usize);
        let mut px = vec![0u8; w * h * 4];
        s.image_data(0, 0, w, h, &mut px);
        let (mut b, mut n) = ((w, h, 0, 0), 0);
        for (i, p) in px.chunks_exact(4).enumerate().filter(|(_, p)| p[3] > 128) {
            let _ = p;
            let (x, y) = (i % w, i / w);
            b = (b.0.min(x), b.1.min(y), b.2.max(x + 1), b.3.max(y + 1));
            n += 1;
        }
        (b, n)
    }
    let text = utf16("HHHH");
    let draw = |set: &dyn Fn(&mut Canvas), max_width: Option<f64>, use_: Use2, x: f64, y: f64| {
        let mut s = Surface::canvas(240, 240);
        let d = s.canvas_mut();
        d.state.set_font(fonts::parse_shorthand("bold 40px sans-serif").unwrap(), "");
        d.state.fill = Paint::color(1.0, 1.0, 1.0, 1.0);
        d.state.stroke = Paint::color(1.0, 1.0, 1.0, 1.0);
        d.state.line_width = 1.0;
        set(d);
        d.draw_text(&text, x, y, max_width, use_);
        ink(&s)
    };
    let ((x0, y0, x1, y1), filled) = draw(&|_| {}, None, Use2::Fill, 20.0, 60.0);
    let (width, height) = (x1 - x0, y1 - y0);
    assert!(width > 60 && height > 20 && height < 45 && filled > 800, "the line: {width} x {height}, {filled} pixels");
    // (Large: the inside of a stem is then wider than the pen and its soft edge.)
    let large = |use_| draw(&|d| d.state.ctm = Mat { a: 3.0, d: 3.0, ..IDENTITY }, None, use_, 2.0, 60.0).1;
    let (whole, outline) = (large(Use2::Fill), large(Use2::Stroke));
    assert!(outline > 60 && outline * 3 < whole * 2, "stroked text is its outline: {outline} pixels against {whole} filled");
    let ((cx0, _, cx1, _), _) = draw(&|_| {}, Some(width as f64 / 2.0), Use2::Fill, 20.0, 60.0);
    assert!((cx1 - cx0) * 10 <= width * 6, "condensed to half: {} of {width}", cx1 - cx0);
    // A quarter turn clockwise about (120, 20): the line runs down the canvas.
    let ((tx0, ty0, tx1, ty1), _) = draw(&|d| d.state.ctm = Mat { a: 0.0, b: 1.0, c: -1.0, d: 0.0, tx: 120.0, ty: 20.0 }, None, Use2::Fill, 0.0, 0.0);
    assert!((ty1 - ty0) * 10 >= width * 9 && (tx1 - tx0) * 10 <= height * 12, "turned: {} x {} of {width} x {height}", tx1 - tx0, ty1 - ty0);
    let ((kx0, _, kx1, _), _) = draw(
        &|d| {
            let m = d.state.ctm;
            d.path.rect(&m, 0.0, 0.0, (x0 + width / 2) as f64, 240.0);
            d.clip(None, false);
        },
        None,
        Use2::Fill,
        20.0,
        60.0,
    );
    assert!(kx0 == x0 && kx1 <= x0 + width / 2 + 1, "clipped at half: {kx0}..{kx1} of {x0}..{x1}");
}

/// A font reads back as a browser writes it (`ctx.font` after it was set).
#[test]
fn a_font_is_written_as_a_browser_writes_it() {
    let css = |font: &str| fonts::parse_shorthand(font).unwrap().to_css();
    assert_eq!(css("bold  20px   sans-serif"), "bold 20px sans-serif");
    assert_eq!(css("italic 700 12.5px 'My Font', serif"), "italic bold 12.5px \"My Font\", serif");
    assert_eq!(css("300 16px monospace"), "300 16px monospace");
    assert_eq!(css("10px Arial"), "10px Arial");
}
