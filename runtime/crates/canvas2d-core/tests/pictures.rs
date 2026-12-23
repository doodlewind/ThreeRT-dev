//! The same drawings as a browser's, pixel by pixel: `pictures/drawings.json` is a list of canvas calls for each
//! picture, `pictures/reference.png` what a browser made of them (`pictures/draw.html`, which says how), and this
//! draws them here. Text is not compared: its fonts are the machine's.
//!
//! `THREERT_C2D_PICTURES=<directory>`: the sheet drawn here is written there, text and all.
use std::cell::RefCell;
use std::rc::Rc;

use serde_json::Value;
use threert_canvas2d_core::canvas::{composite_from_name, image_from_rgba, Canvas, Gradient, GradientKind, Image, LineCap, LineJoin, Mat, Paint, Pattern, Use2};
use threert_canvas2d_core::{codec, css, filter, fonts};

const SIDE: usize = 100;

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or_default()
}

fn nums(v: &Value) -> Vec<f64> {
    v.as_array().into_iter().flatten().map(num).collect()
}

fn color(v: &Value) -> [f64; 4] {
    css::parse_color(v.as_str().unwrap()).unwrap_or_else(|| panic!("{v} is not read as a colour"))
}

fn paint(small: &Image, v: &Value) -> Paint {
    if v.is_string() {
        return Paint::Color(color(v));
    }
    if let Some(repeat) = v["pattern"].as_str() {
        let mut p = Pattern::new(small.clone(), matches!(repeat, "repeat" | "repeat-x"), matches!(repeat, "repeat" | "repeat-y"));
        if let [a, b, c, d, tx, ty] = nums(&v["transform"])[..] {
            p = p.with_transform(Mat { a, b, c, d, tx, ty });
        }
        return Paint::Pattern(Rc::new(p));
    }
    let mut g = Gradient::new(match (&nums(&v["linear"])[..], &nums(&v["radial"])[..], &nums(&v["conic"])[..]) {
        (&[x0, y0, x1, y1], _, _) => GradientKind::Linear(x0, y0, x1, y1),
        (_, &[x0, y0, r0, x1, y1, r1], _) => GradientKind::Radial(x0, y0, r0, x1, y1, r1),
        (_, _, &[angle, x, y]) => GradientKind::Conic(angle, x, y),
        _ => panic!("no style: {v}"),
    });
    for stop in v["stops"].as_array().unwrap() {
        g.add_stop(num(&stop[0]), color(&stop[1]));
    }
    Paint::Gradient(Rc::new(RefCell::new(g)))
}

fn index(names: &[&str], v: &Value) -> u8 {
    names.iter().position(|n| Some(*n) == v.as_str()).unwrap_or_else(|| panic!("{v}")) as u8
}

fn concat(m: Mat, a: f64, b: f64, c: f64, d: f64, tx: f64, ty: f64) -> Mat {
    let (x, y) = m.apply(tx, ty);
    Mat { a: m.a * a + m.c * b, b: m.b * a + m.d * b, c: m.a * c + m.c * d, d: m.b * c + m.d * d, tx: x, ty: y }
}

fn draw(c: &mut Canvas, small: &Image, big: &Image, calls: &Value) {
    for call in calls.as_array().unwrap() {
        let a = &call.as_array().unwrap()[1..];
        let n = |i: usize| a.get(i).map_or(0.0, num);
        let text = |i: usize| a.get(i).and_then(Value::as_str).unwrap_or_default();
        let px = |i: usize| text(i).trim_end_matches("px").parse::<f64>().unwrap();
        let on = |i: usize| a.get(i).and_then(Value::as_bool).unwrap_or(false);
        let evenodd = text(0) == "evenodd";
        let (m, s) = (c.state.ctm, &mut c.state);
        match call[0].as_str().unwrap() {
            "save" => c.save(),
            "restore" => c.restore(),
            "reset" => c.reset(),
            "translate" => s.ctm = concat(m, 1.0, 0.0, 0.0, 1.0, n(0), n(1)),
            "scale" => s.ctm = concat(m, n(0), 0.0, 0.0, n(1), 0.0, 0.0),
            "rotate" => s.ctm = concat(m, n(0).cos(), n(0).sin(), -n(0).sin(), n(0).cos(), 0.0, 0.0),
            "setTransform" => s.ctm = Mat { a: n(0), b: n(1), c: n(2), d: n(3), tx: n(4), ty: n(5) },
            "fillStyle" => s.fill = paint(small, &a[0]),
            "strokeStyle" => s.stroke = paint(small, &a[0]),
            "globalAlpha" => s.alpha = n(0),
            "globalCompositeOperation" => s.blend = composite_from_name(text(0)).unwrap(),
            "lineWidth" => s.line_width = n(0),
            "lineCap" => s.cap = [LineCap::Butt, LineCap::Round, LineCap::Square][index(&["butt", "round", "square"], &a[0]) as usize],
            "lineJoin" => s.join = [LineJoin::Miter, LineJoin::Round, LineJoin::Bevel][index(&["miter", "round", "bevel"], &a[0]) as usize],
            "miterLimit" => s.miter = n(0),
            "setLineDash" => {
                s.dash = nums(&a[0]);
                if s.dash.len() % 2 == 1 {
                    s.dash.extend_from_within(..);
                }
            }
            "lineDashOffset" => s.dash_offset = n(0),
            "shadowColor" => s.shadow_color = color(&a[0]),
            "shadowBlur" => s.shadow_blur = n(0),
            "shadowOffsetX" => s.shadow_x = n(0),
            "shadowOffsetY" => s.shadow_y = n(0),
            "filter" => {
                if let Some(f) = filter::parse(text(0), s.font().size) {
                    s.filter = f;
                }
            }
            "imageSmoothingEnabled" => s.smoothing = on(0),
            "imageSmoothingQuality" => s.smoothing_quality = index(&["low", "medium", "high"], &a[0]),
            "font" => s.set_font(fonts::parse_shorthand(text(0)).unwrap(), ""),
            "textAlign" => s.align = index(&["start", "end", "left", "right", "center"], &a[0]),
            "textBaseline" => s.baseline = index(&["alphabetic", "top", "hanging", "middle", "ideographic", "bottom"], &a[0]),
            "direction" => s.rtl = text(0) == "rtl",
            "letterSpacing" => s.letter_spacing = px(0),
            "wordSpacing" => s.word_spacing = px(0),
            "fontKerning" => s.kerning = text(0) != "none",
            "beginPath" => c.path.clear(),
            "closePath" => c.path.close(),
            "moveTo" => c.path.move_to(&m, n(0), n(1)),
            "lineTo" => c.path.line_to(&m, n(0), n(1)),
            "quadraticCurveTo" => c.path.quad_to(&m, n(0), n(1), n(2), n(3)),
            "bezierCurveTo" => c.path.bezier_to(&m, n(0), n(1), n(2), n(3), n(4), n(5)),
            "arcTo" => c.path.arc_to(&m, n(0), n(1), n(2), n(3), n(4)),
            "arc" => c.path.arc(&m, n(0), n(1), n(2), n(3), n(4), on(5)),
            "ellipse" => c.path.ellipse(&m, n(0), n(1), n(2), n(3), n(4), n(5), n(6), on(7)),
            "rect" => c.path.rect(&m, n(0), n(1), n(2), n(3)),
            "roundRect" => {
                let r = if a[4].is_array() { nums(&a[4]) } else { vec![n(4)] };
                let r = [0, 1, 2, 3].map(|i| r[[[0, 0, 0, 0], [0, 1, 0, 1], [0, 1, 2, 1], [0, 1, 2, 3]][r.len() - 1][i]]);
                c.path.round_rect(&m, n(0), n(1), n(2), n(3), [r[0], r[0], r[1], r[1], r[2], r[2], r[3], r[3]]);
            }
            "fill" => c.fill(None, evenodd),
            "stroke" => c.stroke(None),
            "clip" => c.clip(None, evenodd),
            "fillRect" => c.fill_rect(n(0), n(1), n(2), n(3)),
            "strokeRect" => c.stroke_rect(n(0), n(1), n(2), n(3)),
            "clearRect" => c.clear_rect(n(0), n(1), n(2), n(3)),
            name @ ("fillText" | "strokeText") => {
                let t: Vec<u16> = text(0).encode_utf16().collect();
                c.draw_text(&t, n(1), n(2), a.get(3).map(num), if name == "fillText" { Use2::Fill } else { Use2::Stroke });
            }
            "drawImage" => {
                let (image, i) = if text(0) == "big" { (big, 1) } else { (small, 0) };
                c.draw_image(image, n(i), n(i + 1), n(i + 2), n(i + 3), n(i + 4), n(i + 5), n(i + 6), n(i + 7));
            }
            other => panic!("no such call here: {other}"),
        }
    }
}

/// The two images the drawings use, as the page makes them.
fn images() -> (Image, Image) {
    let make = |side: usize, at: &dyn Fn(usize, usize) -> [u8; 4]| {
        let px: Vec<u8> = (0..side * side).flat_map(|i| at(i % side, i / side)).collect();
        image_from_rgba(side as u32, side as u32, &px).unwrap()
    };
    let small = make(12, &|x, y| match (x, y) {
        (0..2, 0..2) => [255, 0, 0, 255],
        (2..4, 2..4) => [0, 255, 0, 255],
        (6.., 6..) => [0, 0, 255, 255],
        _ => [0; 4],
    });
    let big = make(200, &|x, y| [(x & !3) as u8, (y & !3) as u8, (((x ^ y) & 4) * 60) as u8, 255]);
    (small, big)
}

#[test]
fn drawings_match_a_browsers() {
    let drawings: Value = serde_json::from_str(include_str!("pictures/drawings.json")).unwrap();
    let drawings = drawings.as_object().unwrap();
    let (small, big) = images();
    let mut sheet = Canvas::new(1000, (drawings.len().div_ceil(10) * SIDE) as u32);
    let reference = codec::decode(include_bytes!("pictures/reference.png")).unwrap();
    assert_eq!((reference.width, reference.height as usize), (1000, drawings.len().div_ceil(10) * SIDE));
    let mut wrong = Vec::new();
    for (i, (name, calls)) in drawings.iter().enumerate() {
        let mut c = Canvas::new(SIDE as u32, SIDE as u32);
        draw(&mut c, &small, &big, calls);
        let (x0, y0) = (i % 10 * SIDE, i / 10 * SIDE);
        sheet.draw_image(&c.image().unwrap(), 0.0, 0.0, 100.0, 100.0, x0 as f64, y0 as f64, 100.0, 100.0);
        if name.starts_with("text") || ["damage number", "name plate"].contains(&name.as_str()) {
            continue;
        }
        let far = c.pixels().iter().enumerate().map(|(k, v)| v.abs_diff(reference.data[((y0 + k / 4 / SIDE) * 1000 + x0 + k / 4 % SIDE) * 4 + k % 4]));
        let far: Vec<u8> = far.collect();
        // Rounding, and the last bits of an edge's or a blur's coverage. (Magnified images: the browser that made the
        // reference reads between two pixels in steps of a sixteenth; here it is as fine as the image is drawn.)
        let allowed = if ["image smooth", "image source-in", "shadow image"].contains(&name.as_str()) { 32 } else { 16 };
        let (most, over) = (far.iter().max().unwrap(), far.chunks(4).filter(|p| p.iter().any(|v| *v > allowed)).count());
        if over > 0 {
            wrong.push(format!("{name}: {over} pixels are far off, the furthest by {most}"));
        }
    }
    if let Some(dir) = std::env::var_os("THREERT_C2D_PICTURES") {
        let mut px = vec![0; sheet.pixels().len()];
        sheet.get_image_data(0, 0, 1000, px.len() / 4000, &mut px);
        std::fs::write(std::path::Path::new(&dir).join("sheet.png"), codec::encode(1000, (px.len() / 4000) as u32, &px, false, codec::Format::Png).unwrap()).unwrap();
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
