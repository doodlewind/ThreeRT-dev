//! `__native.c2d`: the functions `runtime/canvas2d.ts` calls. Arguments are validated here (bad
//! input becomes a JS exception or a no-op, never a panic); ids refer to the registry.
use std::rc::Rc;

use jsc::{Ctx, NativeResult, Persistent, Value};
use objc2_core_foundation::CGAffineTransform;
use objc2_core_graphics::{CGLineCap, CGLineJoin};

use crate::canvas::{composite_from_name, Gradient, GradientKind, Paint, Path, Pattern, Use2, IDENTITY};
use crate::codec::{self, Format};
use crate::fonts;
use crate::registry::{self, GRADIENTS, PATHS, PATTERNS, SURFACES};
use crate::text;

fn num(c: Ctx, a: &[Value], i: usize) -> f64 {
    a.get(i).map(|v| v.to_num(c)).unwrap_or(f64::NAN)
}
fn uid(c: Ctx, a: &[Value], i: usize) -> u32 {
    let n = num(c, a, i);
    if n.is_finite() && n >= 0.0 { n as u32 } else { 0 }
}
fn flag(c: Ctx, a: &[Value], i: usize) -> bool {
    a.get(i).is_some_and(|v| v.to_bool(c))
}
fn utf16(c: Ctx, a: &[Value], i: usize) -> Vec<u16> {
    a.get(i).map(|v| v.to_js_string(c).utf16().to_vec()).unwrap_or_default()
}
fn string(c: Ctx, a: &[Value], i: usize) -> String {
    a.get(i).map(|v| v.to_string(c)).unwrap_or_default()
}
fn matrix(c: Ctx, a: &[Value], i: usize) -> CGAffineTransform {
    CGAffineTransform { a: num(c, a, i), b: num(c, a, i + 1), c: num(c, a, i + 2), d: num(c, a, i + 3), tx: num(c, a, i + 4), ty: num(c, a, i + 5) }
}
fn rgba(c: Ctx, a: &[Value], i: usize) -> [f64; 4] {
    let cl = |v: f64| if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.0 };
    [cl(num(c, a, i) / 255.0), cl(num(c, a, i + 1) / 255.0), cl(num(c, a, i + 2) / 255.0), cl(num(c, a, i + 3))]
}

/// Run a path op on a canvas's current path (transformed by its CTM) or on a Path2D.
fn path2d_op(target: u32, f: &dyn Fn(&mut Path, &CGAffineTransform)) {
    let is_canvas = registry::with_canvas(target, |cv, _| {
        let m = cv.state.ctm;
        f(&mut cv.path, &m)
    });
    if is_canvas.is_none() {
        PATHS.with(|p| {
            if let Some(path) = p.borrow_mut().get_mut(&target) {
                f(path, &IDENTITY);
            }
        });
    }
}

/// A Path2D's path, cloned out of the registry (so drawing can borrow the canvas).
fn take_path2d(id: u32) -> Option<Path> {
    if id == 0 {
        return None;
    }
    PATHS.with(|p| p.borrow().get(&id).map(|path| Path { cg: objc2_core_graphics::CGMutablePath::new_copy(Some(&path.cg)).unwrap(), has_current: path.has_current }))
}

fn set_paint(c: Ctx, a: &[Value], stroke: bool, kind: u8) {
    let id = uid(c, a, 0);
    let paint = match kind {
        0 => {
            let [r, g, b, al] = rgba(c, a, 1);
            Some(Paint::color(r, g, b, al))
        }
        _ => {
            let obj = uid(c, a, 1);
            GRADIENTS.with(|g| g.borrow().get(&obj).cloned().map(Paint::Gradient)).or_else(|| PATTERNS.with(|p| p.borrow().get(&obj).cloned().map(Paint::Pattern)))
        }
    };
    if let Some(p) = paint {
        registry::with_canvas(id, |cv, _| {
            if stroke { cv.state.stroke = p } else { cv.state.fill = p }
        });
    }
}

fn data_url(format: Format, bytes: &[u8]) -> String {
    let mut s = String::with_capacity(32 + bytes.len() * 4 / 3);
    s.push_str("data:");
    s.push_str(format.mime());
    s.push_str(";base64,");
    codec::base64_encode_into(&mut s, bytes);
    s
}

/// Transparent PNG data URL (blank canvases).
pub(crate) fn blank_data_url(w: u32, h: u32, format: Format) -> String {
    if w == 0 || h == 0 {
        return "data:,".into();
    }
    let px = vec![0u8; w as usize * h as usize * 4];
    match codec::encode(w, h, &px, true, format) {
        Some(b) => data_url(format, &b),
        None => "data:,".into(),
    }
}

fn decode_async(c: Ctx, bytes: Vec<u8>, b64: Option<Vec<u16>>, cb: Value) {
    if !cb.is_function(c) {
        return;
    }
    let cb = Persistent::new(c, cb);
    rt::spawn(
        move || {
            let bytes = match b64 {
                Some(url) => match codec::parse_data_url(&url) {
                    Some((_, b)) => b,
                    None => return Err("malformed data: URL".to_string()),
                },
                None => bytes,
            };
            codec::decode(&bytes)
        },
        move |c, res| {
            let args = match res {
                Ok(d) => {
                    let (w, h) = (d.width, d.height);
                    let id = registry::insert_image(w, h, d.data);
                    [c.num(id as f64), c.num(w as f64), c.num(h as f64), c.undefined()]
                }
                Err(e) => [c.num(0.0), c.num(0.0), c.num(0.0), c.str(&e)],
            };
            if let Err(e) = c.call(cb.get(), None, &args) {
                rt::report("image load callback", &e);
            }
        },
    );
}

pub(crate) fn install(c: Ctx, native: Value) {
    let o = c.object();
    native.set(c, "c2d", o);
    let def = |name: &str, f: Box<dyn Fn(Ctx, &[Value]) -> NativeResult>| {
        o.set(c, name, c.function(move |c, _this, a| f(c, a)));
    };
    macro_rules! f {
        ($body:expr) => {
            Box::new($body)
        };
    }

    // ------------------------------------------------------------------ canvases
    def("create", f!(|c, a| Ok(c.num(registry::create_canvas(uid(c, a, 0), uid(c, a, 1)) as f64))));
    def("resize", f!(|c, a| {
        registry::resize_canvas(uid(c, a, 0), uid(c, a, 1), uid(c, a, 2));
        Ok(c.undefined())
    }));
    def("release", f!(|c, a| {
        registry::release(uid(c, a, 0));
        Ok(c.undefined())
    }));
    def("reset", f!(|c, a| {
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.reset());
        Ok(c.undefined())
    }));
    def("size", f!(|c, a| match registry::surface_size(uid(c, a, 0)) {
        Some((w, h)) => Ok(c.array(&[c.num(w as f64), c.num(h as f64)])),
        None => Ok(c.null()),
    }));
    def("version", f!(|c, a| Ok(c.num(SURFACES.with(|s| s.borrow().get(&uid(c, a, 0)).map(|s| s.version as f64).unwrap_or(0.0))))));

    // ------------------------------------------------------------------ state
    def("save", f!(|c, a| {
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.save());
        Ok(c.undefined())
    }));
    def("restore", f!(|c, a| {
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.restore());
        Ok(c.undefined())
    }));
    def("setTransform", f!(|c, a| {
        let m = matrix(c, a, 1);
        if [m.a, m.b, m.c, m.d, m.tx, m.ty].iter().all(|v| v.is_finite()) {
            registry::with_canvas(uid(c, a, 0), |cv, _| cv.state.ctm = m);
        }
        Ok(c.undefined())
    }));
    def("setFillColor", f!(|c, a| {
        set_paint(c, a, false, 0);
        Ok(c.undefined())
    }));
    def("setStrokeColor", f!(|c, a| {
        set_paint(c, a, true, 0);
        Ok(c.undefined())
    }));
    def("setFillPaint", f!(|c, a| {
        set_paint(c, a, false, 1);
        Ok(c.undefined())
    }));
    def("setStrokePaint", f!(|c, a| {
        set_paint(c, a, true, 1);
        Ok(c.undefined())
    }));
    def("setLine", f!(|c, a| {
        // (id, width, cap 0 butt 1 round 2 square, join 0 miter 1 round 2 bevel, miterLimit)
        let (w, cap, join, miter) = (num(c, a, 1), uid(c, a, 2), uid(c, a, 3), num(c, a, 4));
        registry::with_canvas(uid(c, a, 0), |cv, _| {
            let s = &mut cv.state;
            if w.is_finite() && w > 0.0 {
                s.line_width = w;
            }
            s.cap = match cap {
                1 => CGLineCap::Round,
                2 => CGLineCap::Square,
                _ => CGLineCap::Butt,
            };
            s.join = match join {
                1 => CGLineJoin::Round,
                2 => CGLineJoin::Bevel,
                _ => CGLineJoin::Miter,
            };
            if miter.is_finite() && miter > 0.0 {
                s.miter = miter;
            }
        });
        Ok(c.undefined())
    }));
    def("setLineDash", f!(|c, a| {
        // (id, offset, segments[]) — already validated and doubled to even length by JS
        let offset = num(c, a, 1);
        let mut dash = Vec::new();
        if let Some(arr) = a.get(2).filter(|v| v.is_object(c)) {
            for i in 0..arr.len(c) {
                dash.push(arr.at(c, i).to_num(c));
            }
        }
        if dash.iter().any(|v| !v.is_finite() || *v < 0.0) {
            return Ok(c.undefined());
        }
        if dash.iter().all(|v| *v == 0.0) {
            dash.clear();
        }
        registry::with_canvas(uid(c, a, 0), |cv, _| {
            cv.state.dash = dash;
            if offset.is_finite() {
                cv.state.dash_offset = offset;
            }
        });
        Ok(c.undefined())
    }));
    def("setAlpha", f!(|c, a| {
        let v = num(c, a, 1);
        if v.is_finite() && (0.0..=1.0).contains(&v) {
            registry::with_canvas(uid(c, a, 0), |cv, _| cv.state.alpha = v);
        }
        Ok(c.undefined())
    }));
    def("setComposite", f!(|c, a| {
        let ok = composite_from_name(&string(c, a, 1));
        if let Some(mode) = ok {
            registry::with_canvas(uid(c, a, 0), |cv, _| cv.state.blend = mode);
        }
        Ok(c.bool(ok.is_some()))
    }));
    def("setShadow", f!(|c, a| {
        // (id, offsetX, offsetY, blur, r, g, b, a)
        let (ox, oy, blur) = (num(c, a, 1), num(c, a, 2), num(c, a, 3));
        let [r, g, b, al] = rgba(c, a, 4);
        registry::with_canvas(uid(c, a, 0), |cv, _| {
            let s = &mut cv.state;
            if ox.is_finite() {
                s.shadow_x = ox;
            }
            if oy.is_finite() {
                s.shadow_y = oy;
            }
            if blur.is_finite() && blur >= 0.0 {
                s.shadow_blur = blur;
            }
            s.shadow_color = Some((objc2_core_graphics::CGColor::new_srgb(r, g, b, al), al));
        });
        Ok(c.undefined())
    }));
    def("setSmoothing", f!(|c, a| {
        let (on, q) = (flag(c, a, 1), uid(c, a, 2));
        registry::with_canvas(uid(c, a, 0), |cv, _| {
            cv.state.smoothing = on;
            cv.state.smoothing_quality = q.min(2) as u8;
        });
        Ok(c.undefined())
    }));
    def("setFont", f!(|c, a| {
        // returns the serialized font, or null when the value is invalid (ignored)
        let Some(p) = fonts::parse_shorthand(&string(c, a, 1)) else { return Ok(c.null()) };
        let css = p.to_css();
        registry::with_canvas(uid(c, a, 0), |cv, _| {
            cv.state.font = Rc::new(p);
            cv.state.resolved = None;
        });
        Ok(c.str(&css))
    }));
    def("setText", f!(|c, a| {
        // (id, align, baseline, rtl, letterSpacing, wordSpacing, kerning)
        let (al, bl, rtl, ls, ws, k) = (uid(c, a, 1), uid(c, a, 2), flag(c, a, 3), num(c, a, 4), num(c, a, 5), flag(c, a, 6));
        registry::with_canvas(uid(c, a, 0), |cv, _| {
            let s = &mut cv.state;
            s.align = al.min(4) as u8;
            s.baseline = bl.min(5) as u8;
            s.rtl = rtl;
            s.letter_spacing = if ls.is_finite() { ls } else { 0.0 };
            s.word_spacing = if ws.is_finite() { ws } else { 0.0 };
            s.kerning = k;
        });
        Ok(c.undefined())
    }));

    // ------------------------------------------------------------------ paths
    def("newPath", f!(|c, _a| {
        let id = registry::next_id();
        PATHS.with(|p| p.borrow_mut().insert(id, Path::default()));
        Ok(c.num(id as f64))
    }));
    def("copyPath", f!(|c, a| {
        let src = uid(c, a, 0);
        let id = registry::next_id();
        if let Some(p) = take_path2d(src) {
            PATHS.with(|m| m.borrow_mut().insert(id, p));
        } else {
            PATHS.with(|m| m.borrow_mut().insert(id, Path::default()));
        }
        Ok(c.num(id as f64))
    }));
    def("addPath", f!(|c, a| {
        // (dst Path2D, src Path2D, a, b, c, d, e, f)
        let (dst, src) = (uid(c, a, 0), uid(c, a, 1));
        let mut m = matrix(c, a, 2);
        if ![m.a, m.b, m.c, m.d, m.tx, m.ty].iter().all(|v| v.is_finite()) {
            m = IDENTITY;
        }
        if let Some(sp) = take_path2d(src) {
            PATHS.with(|p| {
                if let Some(d) = p.borrow_mut().get_mut(&dst) {
                    d.add_path(&sp.cg, &m);
                }
            });
        }
        Ok(c.undefined())
    }));
    def("beginPath", f!(|c, a| {
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.path.clear());
        Ok(c.undefined())
    }));
    def("moveTo", f!(|c, a| {
        let (x, y) = (num(c, a, 1), num(c, a, 2));
        path2d_op(uid(c, a, 0), &|p, m| p.move_to(m, x, y));
        Ok(c.undefined())
    }));
    def("lineTo", f!(|c, a| {
        let (x, y) = (num(c, a, 1), num(c, a, 2));
        path2d_op(uid(c, a, 0), &|p, m| p.line_to(m, x, y));
        Ok(c.undefined())
    }));
    def("quadTo", f!(|c, a| {
        let v: Vec<f64> = (1..5).map(|i| num(c, a, i)).collect();
        path2d_op(uid(c, a, 0), &|p, m| p.quad_to(m, v[0], v[1], v[2], v[3]));
        Ok(c.undefined())
    }));
    def("bezierTo", f!(|c, a| {
        let v: Vec<f64> = (1..7).map(|i| num(c, a, i)).collect();
        path2d_op(uid(c, a, 0), &|p, m| p.bezier_to(m, v[0], v[1], v[2], v[3], v[4], v[5]));
        Ok(c.undefined())
    }));
    def("arcTo", f!(|c, a| {
        let v: Vec<f64> = (1..6).map(|i| num(c, a, i)).collect();
        path2d_op(uid(c, a, 0), &|p, m| p.arc_to(m, v[0], v[1], v[2], v[3], v[4]));
        Ok(c.undefined())
    }));
    def("arc", f!(|c, a| {
        let v: Vec<f64> = (1..6).map(|i| num(c, a, i)).collect();
        let ccw = flag(c, a, 6);
        path2d_op(uid(c, a, 0), &|p, m| p.arc(m, v[0], v[1], v[2], v[3], v[4], ccw));
        Ok(c.undefined())
    }));
    def("ellipse", f!(|c, a| {
        let v: Vec<f64> = (1..8).map(|i| num(c, a, i)).collect();
        let ccw = flag(c, a, 8);
        path2d_op(uid(c, a, 0), &|p, m| p.ellipse(m, v[0], v[1], v[2], v[3], v[4], v[5], v[6], ccw));
        Ok(c.undefined())
    }));
    def("rect", f!(|c, a| {
        let v: Vec<f64> = (1..5).map(|i| num(c, a, i)).collect();
        path2d_op(uid(c, a, 0), &|p, m| p.rect(m, v[0], v[1], v[2], v[3]));
        Ok(c.undefined())
    }));
    def("roundRect", f!(|c, a| {
        let v: Vec<f64> = (1..13).map(|i| num(c, a, i)).collect();
        let r = [v[4], v[5], v[6], v[7], v[8], v[9], v[10], v[11]];
        path2d_op(uid(c, a, 0), &|p, m| p.round_rect(m, v[0], v[1], v[2], v[3], r));
        Ok(c.undefined())
    }));
    def("closePath", f!(|c, a| {
        path2d_op(uid(c, a, 0), &|p, _| p.close());
        Ok(c.undefined())
    }));

    // ------------------------------------------------------------------ drawing
    def("fill", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        let eo = flag(c, a, 2);
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.fill(p.as_ref(), eo));
        Ok(c.undefined())
    }));
    def("stroke", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.stroke(p.as_ref()));
        Ok(c.undefined())
    }));
    def("clip", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        let eo = flag(c, a, 2);
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.clip(p.as_ref(), eo));
        Ok(c.undefined())
    }));
    def("isPointInPath", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        let (x, y, eo) = (num(c, a, 2), num(c, a, 3), flag(c, a, 4));
        Ok(c.bool(registry::with_canvas(uid(c, a, 0), |cv, _| cv.is_point_in_path(p.as_ref(), x, y, eo)).unwrap_or(false)))
    }));
    def("isPointInStroke", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        let (x, y) = (num(c, a, 2), num(c, a, 3));
        Ok(c.bool(registry::with_canvas(uid(c, a, 0), |cv, _| cv.is_point_in_stroke(p.as_ref(), x, y)).unwrap_or(false)))
    }));
    def("fillRect", f!(|c, a| {
        let v: Vec<f64> = (1..5).map(|i| num(c, a, i)).collect();
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.fill_rect(v[0], v[1], v[2], v[3]));
        Ok(c.undefined())
    }));
    def("strokeRect", f!(|c, a| {
        let v: Vec<f64> = (1..5).map(|i| num(c, a, i)).collect();
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.stroke_rect(v[0], v[1], v[2], v[3]));
        Ok(c.undefined())
    }));
    def("clearRect", f!(|c, a| {
        let v: Vec<f64> = (1..5).map(|i| num(c, a, i)).collect();
        registry::with_canvas(uid(c, a, 0), |cv, _| cv.clear_rect(v[0], v[1], v[2], v[3]));
        Ok(c.undefined())
    }));
    for (name, use_) in [("fillText", Use2::Fill), ("strokeText", Use2::Stroke)] {
        def(name, Box::new(move |c, a| {
            let t = utf16(c, a, 1);
            let (x, y, mw) = (num(c, a, 2), num(c, a, 3), num(c, a, 4));
            let max_width = if a.get(4).is_some_and(|v| !v.is_undefined(c)) { Some(mw) } else { None };
            registry::with_canvas(uid(c, a, 0), |cv, _| cv.draw_text(&t, x, y, max_width, use_));
            Ok(c.undefined())
        }));
    }
    def("measureText", f!(|c, a| {
        let t = utf16(c, a, 1);
        let r = registry::with_canvas(uid(c, a, 0), |cv, _| {
            let font = cv.state.font();
            text::measure(&font, &cv.state, &t)
        });
        match r {
            Some(v) => Ok(c.array(&v.iter().map(|x| c.num(*x)).collect::<Vec<_>>())),
            None => Ok(c.null()),
        }
    }));
    def("drawImage", f!(|c, a| {
        // (id, srcId, sx, sy, sw, sh, dx, dy, dw, dh) — normalized by JS (positive sizes)
        let (dst, src) = (uid(c, a, 0), uid(c, a, 1));
        let v: Vec<f64> = (2..10).map(|i| num(c, a, i)).collect();
        let Some((img, iw, ih)) = registry::snapshot(src) else { return Ok(c.undefined()) };
        let (iw, ih) = (iw as f64, ih as f64);
        // Clip the source rect to the image, shrinking the destination proportionally (spec).
        let (mut sx, mut sy, mut sw, mut sh) = (v[0], v[1], v[2], v[3]);
        let (mut dx, mut dy, mut dw, mut dh) = (v[4], v[5], v[6], v[7]);
        if sw == 0.0 || sh == 0.0 {
            return Ok(c.undefined());
        }
        let (kx, ky) = (dw / sw, dh / sh);
        if sx < 0.0 {
            dx -= sx * kx;
            dw += sx * kx;
            sw += sx;
            sx = 0.0;
        }
        if sy < 0.0 {
            dy -= sy * ky;
            dh += sy * ky;
            sh += sy;
            sy = 0.0;
        }
        if sx + sw > iw {
            let over = sx + sw - iw;
            dw -= over * kx;
            sw -= over;
        }
        if sy + sh > ih {
            let over = sy + sh - ih;
            dh -= over * ky;
            sh -= over;
        }
        if sw <= 0.0 || sh <= 0.0 {
            return Ok(c.undefined());
        }
        registry::with_canvas(dst, |cv, _| cv.draw_image(&img, iw, ih, sx, sy, sw, sh, dx, dy, dw, dh));
        Ok(c.undefined())
    }));
    def("getImageData", f!(|c, a| {
        // (id, sx, sy, sw, sh, out Uint8ClampedArray) — device pixels
        let (sx, sy) = (num(c, a, 1).floor() as i64, num(c, a, 2).floor() as i64);
        let (sw, sh) = (uid(c, a, 3) as usize, uid(c, a, 4) as usize);
        let id = uid(c, a, 0);
        let Some(out) = a.get(5).and_then(|v| v.bytes(c)) else { return Err("getImageData: no buffer".into()) };
        if out.len() < sw * sh * 4 {
            return Err("getImageData: buffer too small".into());
        }
        SURFACES.with(|s| {
            let s = s.borrow();
            match s.get(&id) {
                Some(surf) if !surf.data.is_empty() => match &surf.canvas {
                    Some(cv) => cv.get_image_data(&surf.data, sx, sy, sw, sh, out),
                    None => out.fill(0),
                },
                _ => out[..sw * sh * 4].fill(0),
            }
        });
        Ok(c.undefined())
    }));
    def("putImageData", f!(|c, a| {
        // (id, data, sw, sh, dx, dy, dirtyX, dirtyY, dirtyW, dirtyH) — dirty rect normalized by JS
        let id = uid(c, a, 0);
        let (sw, sh) = (uid(c, a, 2) as usize, uid(c, a, 3) as usize);
        let (dx, dy) = (num(c, a, 4) as i64, num(c, a, 5) as i64);
        let dirty = (num(c, a, 6) as i64, num(c, a, 7) as i64, (num(c, a, 6) + num(c, a, 8)) as i64, (num(c, a, 7) + num(c, a, 9)) as i64);
        let Some(src) = a.get(1).and_then(|v| v.bytes(c)) else { return Err("putImageData: no data".into()) };
        if src.len() < sw * sh * 4 {
            return Err("putImageData: data too small".into());
        }
        let src = src.to_vec();
        registry::with_canvas(id, |cv, data| {
            if !data.is_empty() {
                cv.put_image_data(data, &src, sw, sh, dx, dy, dirty);
            }
        });
        Ok(c.undefined())
    }));

    // ------------------------------------------------------------------ gradients / patterns
    def("linearGradient", f!(|c, a| {
        let v: Vec<f64> = (0..4).map(|i| num(c, a, i)).collect();
        let id = registry::next_id();
        GRADIENTS.with(|g| g.borrow_mut().insert(id, Rc::new(std::cell::RefCell::new(Gradient::new(GradientKind::Linear(v[0], v[1], v[2], v[3]))))));
        Ok(c.num(id as f64))
    }));
    def("radialGradient", f!(|c, a| {
        let v: Vec<f64> = (0..6).map(|i| num(c, a, i)).collect();
        let id = registry::next_id();
        GRADIENTS.with(|g| g.borrow_mut().insert(id, Rc::new(std::cell::RefCell::new(Gradient::new(GradientKind::Radial(v[0], v[1], v[2], v[3], v[4], v[5]))))));
        Ok(c.num(id as f64))
    }));
    def("conicGradient", f!(|c, a| {
        let v: Vec<f64> = (0..3).map(|i| num(c, a, i)).collect();
        let id = registry::next_id();
        GRADIENTS.with(|g| g.borrow_mut().insert(id, Rc::new(std::cell::RefCell::new(Gradient::new(GradientKind::Conic(v[0], v[1], v[2]))))));
        Ok(c.num(id as f64))
    }));
    def("addColorStop", f!(|c, a| {
        let (id, off) = (uid(c, a, 0), num(c, a, 1));
        let col = rgba(c, a, 2);
        GRADIENTS.with(|g| {
            if let Some(g) = g.borrow().get(&id) {
                g.borrow_mut().add_stop(off, col);
            }
        });
        Ok(c.undefined())
    }));
    def("pattern", f!(|c, a| {
        // (srcId, repetition 0 repeat 1 repeat-x 2 repeat-y 3 no-repeat) → id, 0 if the source is empty
        let (src, rep) = (uid(c, a, 0), uid(c, a, 1));
        let Some((img, w, h)) = registry::snapshot(src) else { return Ok(c.num(0.0)) };
        let id = registry::next_id();
        let p = Pattern { image: img, width: w as f64, height: h as f64, repeat_x: rep == 0 || rep == 1, repeat_y: rep == 0 || rep == 2, transform: IDENTITY };
        PATTERNS.with(|m| m.borrow_mut().insert(id, Rc::new(p)));
        Ok(c.num(id as f64))
    }));
    def("patternTransform", f!(|c, a| {
        let id = uid(c, a, 0);
        let m = matrix(c, a, 1);
        if [m.a, m.b, m.c, m.d, m.tx, m.ty].iter().all(|v| v.is_finite()) {
            PATTERNS.with(|p| {
                let mut p = p.borrow_mut();
                if let Some(old) = p.get(&id).cloned() {
                    let new = Pattern { image: old.image.clone(), width: old.width, height: old.height, repeat_x: old.repeat_x, repeat_y: old.repeat_y, transform: m };
                    p.insert(id, Rc::new(new));
                }
            });
        }
        Ok(c.undefined())
    }));

    // ------------------------------------------------------------------ images
    def("decode", f!(|c, a| {
        // (ArrayBuffer | typed array, callback(id, w, h, error?))
        let bytes = a.first().and_then(|v| v.bytes(c)).map(|b| b.to_vec()).unwrap_or_default();
        decode_async(c, bytes, None, a.get(1).copied().unwrap_or(c.undefined()));
        Ok(c.undefined())
    }));
    def("decodeDataURL", f!(|c, a| {
        let url = utf16(c, a, 0);
        decode_async(c, Vec::new(), Some(url), a.get(1).copied().unwrap_or(c.undefined()));
        Ok(c.undefined())
    }));
    def("imageFromPixels", f!(|c, a| {
        // (w, h, unpremultiplied RGBA) → image id (createImageBitmap(ImageData))
        let (w, h) = (uid(c, a, 0), uid(c, a, 1));
        let Some(src) = a.get(2).and_then(|v| v.bytes(c)) else { return Ok(c.num(0.0)) };
        let n = w as usize * h as usize * 4;
        if n == 0 || src.len() < n {
            return Ok(c.num(0.0));
        }
        let mut data = src[..n].to_vec();
        for p in data.chunks_exact_mut(4) {
            let al = p[3];
            p[0] = codec::premul(p[0], al);
            p[1] = codec::premul(p[1], al);
            p[2] = codec::premul(p[2], al);
        }
        Ok(c.num(registry::insert_image(w, h, data) as f64))
    }));
    def("copySurface", f!(|c, a| {
        // snapshot of any bitmap as a new immutable image (createImageBitmap(canvas | img))
        let src = uid(c, a, 0);
        let copy = SURFACES.with(|s| s.borrow().get(&src).map(|s| (s.width, s.height, s.data.clone())));
        match copy {
            Some((w, h, data)) if !data.is_empty() => Ok(c.num(registry::insert_image(w, h, data) as f64)),
            _ => Ok(c.num(0.0)),
        }
    }));

    // ------------------------------------------------------------------ encoding
    def("toDataURL", f!(|c, a| {
        // (id, type, quality) — 2D canvases and images
        let id = uid(c, a, 0);
        let q = num(c, a, 2);
        let format = Format::from_mime(&string(c, a, 1), q.is_finite().then_some(q));
        let url = SURFACES.with(|s| {
            let s = s.borrow();
            let surf = s.get(&id)?;
            if surf.width == 0 || surf.height == 0 {
                return Some("data:,".to_string());
            }
            if surf.data.is_empty() {
                return Some(blank_data_url(surf.width, surf.height, format));
            }
            codec::encode(surf.width, surf.height, &surf.data, true, format).map(|b| data_url(format, &b))
        });
        Ok(c.str(&url.unwrap_or_else(|| "data:,".into())))
    }));
    def("encodeRGBA", f!(|c, a| {
        // (w, h, unpremultiplied RGBA top-down, type, quality) — WebGL canvas export
        let (w, h) = (uid(c, a, 0), uid(c, a, 1));
        let q = num(c, a, 4);
        let format = Format::from_mime(&string(c, a, 3), q.is_finite().then_some(q));
        if w == 0 || h == 0 {
            return Ok(c.str("data:,"));
        }
        let Some(px) = a.get(2).and_then(|v| v.bytes(c)) else { return Ok(c.str(&blank_data_url(w, h, format))) };
        let px = px.to_vec();
        match codec::encode(w, h, &px, false, format) {
            Some(b) => Ok(c.str(&data_url(format, &b))),
            None => Ok(c.str("data:,")),
        }
    }));
    def("blankDataURL", f!(|c, a| {
        let q = num(c, a, 3);
        let format = Format::from_mime(&string(c, a, 2), q.is_finite().then_some(q));
        Ok(c.str(&blank_data_url(uid(c, a, 0), uid(c, a, 1), format)))
    }));

    // ------------------------------------------------------------------ test hooks
    if std::env::var_os("THREERT_C2D_TEST").is_some() || std::env::var_os("POCKET_C2D_TEST").is_some() {
        def("_writeFile", f!(|c, a| {
            // (path, string | bytes): test pages save PNGs / reports. Only with THREERT_C2D_TEST.
            let path = string(c, a, 0);
            let ok = match a.get(1) {
                Some(v) if v.typed_kind(c) != jsc::TypedArrayType::None => std::fs::write(&path, v.bytes(c).unwrap_or_default()).is_ok(),
                Some(v) => {
                    let s = v.to_string(c);
                    if let Some(b64) = s.strip_prefix("data:image/png;base64,") {
                        let u: Vec<u16> = b64.encode_utf16().collect();
                        std::fs::write(&path, codec::base64_decode(&u).unwrap_or_default()).is_ok()
                    } else {
                        std::fs::write(&path, s).is_ok()
                    }
                }
                None => false,
            };
            Ok(c.bool(ok))
        }));
        def("_fontInfo", f!(|c, a| {
            // (css font, text) → JSON describing the resolved fonts and runs
            let Some(p) = fonts::parse_shorthand(&string(c, a, 0)) else { return Ok(c.null()) };
            let font = fonts::resolve_parsed(&p);
            let t = utf16(c, a, 1);
            let runs: Vec<String> = font
                .runs(&t)
                .iter()
                .map(|r| format!("{{\"start\":{},\"end\":{},\"family\":{:?},\"ps\":{:?},\"bold\":{},\"italic\":{}}}", r.start, r.end, r.font.family, unsafe { r.font.plain.post_script_name() }.to_string(), r.font.synthetic_bold, r.font.synthetic_italic))
                .collect();
            let lm = font.line_metrics();
            let (ea, ed) = font.em_ascent_descent();
            Ok(c.json(&format!(
                "{{\"family\":{:?},\"ps\":{:?},\"syntheticBold\":{},\"ascent\":{},\"descent\":{},\"lineGap\":{},\"blink\":[{},{},{}],\"em\":[{},{}],\"runs\":[{}]}}",
                font.family,
                unsafe { font.plain.post_script_name() }.to_string(),
                font.synthetic_bold,
                font.ascent,
                font.descent,
                font.line_gap,
                lm.ascent,
                lm.descent,
                lm.line_gap,
                ea,
                ed,
                runs.join(",")
            )))
        }));
    }
}
