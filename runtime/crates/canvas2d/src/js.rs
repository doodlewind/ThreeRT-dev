//! `__native.c2d`: the functions `runtime/js/canvas2d.ts` calls. Arguments are validated here (bad
//! input becomes a JS exception or a no-op, never a panic); ids refer to the registry.
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};

use canvas2d_core::canvas::{composite_from_name, image_from_rgba, Gradient, GradientKind, LineCap, LineJoin, Mat, Paint, Path, Pattern, Use2, IDENTITY};
use canvas2d_core::codec::{self, Format};
use canvas2d_core::registry::{self, FONTS, GRADIENTS, PATHS, PATTERNS, SURFACES};
use canvas2d_core::{filter, fonts};
use jsc::{Ctx, NativeResult, Persistent, Value};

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
fn matrix(c: Ctx, a: &[Value], i: usize) -> Mat {
    Mat { a: num(c, a, i), b: num(c, a, i + 1), c: num(c, a, i + 2), d: num(c, a, i + 3), tx: num(c, a, i + 4), ty: num(c, a, i + 5) }
}
fn rgba(c: Ctx, a: &[Value], i: usize) -> [f64; 4] {
    let cl = |v: f64| if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.0 };
    [cl(num(c, a, i) / 255.0), cl(num(c, a, i + 1) / 255.0), cl(num(c, a, i + 2) / 255.0), cl(num(c, a, i + 3))]
}

/// Run a path op on a canvas's current path (transformed by its CTM) or on a Path2D.
fn path2d_op(target: u32, f: &dyn Fn(&mut Path, &Mat)) {
    let is_canvas = registry::with_canvas(target, |cv| {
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
    PATHS.with(|p| p.borrow().get(&id).cloned())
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
        registry::with_canvas(id, |cv| {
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
fn blank_data_url(w: u32, h: u32, format: Format) -> String {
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
    // Older JSC versions give native callbacks a transient JSContextRef.
    // Asynchronous work must unprotect the callback with the global context.
    let cb = Persistent::new(rt::ctx().unwrap_or(c), cb);
    rt::spawn(
        move || {
            let bytes = match b64 {
                Some(url) => match codec::parse_data_url(&url) {
                    Some((_, b)) => b,
                    None => return Err("malformed data: URL".to_string()),
                },
                None => bytes,
            };
            codec::decode(&bytes).map(|image| (image, bytes))
        },
        move |c, res| {
            let args = match res {
                Ok((d, bytes)) => {
                    let (w, h) = (d.width, d.height);
                    let id = canvas2d_core::insert_decoded(d, bytes);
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

fn hold_font(face: Option<fonts::Typeface>) -> f64 {
    let Some(face) = face else { return 0.0 };
    let id = registry::next_id();
    FONTS.with_borrow_mut(|f| f.insert(id, face));
    id as f64
}

/// A font file read off the JS thread: callback(font id, 0 when it is none).
fn decode_font_async(c: Ctx, bytes: Vec<u8>, cb: Value) {
    let cb = Persistent::new(rt::ctx().unwrap_or(c), cb);
    rt::spawn(
        move || fonts::typeface(&bytes),
        move |c, face| {
            if let Err(e) = c.call(cb.get(), None, &[c.num(hold_font(face))]) {
                rt::report("font load callback", &e);
            }
        },
    );
}

fn ids(c: Ctx, ids: &[u32]) -> Value {
    c.array(&ids.iter().map(|id| c.num(*id as f64)).collect::<Vec<_>>())
}

// A Blob must reflect the pixels at the time of the call. Snapshot here,
// then encode off the JS thread. Bound both worker count and snapshot size
// even when a page exports every frame. A busy encoder uses the existing
// synchronous serialization path, which still delivers the callback later.
struct BlobSlot;
static BLOB_BUSY: AtomicBool = AtomicBool::new(false);

impl Drop for BlobSlot {
    fn drop(&mut self) {
        BLOB_BUSY.store(false, Ordering::Release);
    }
}

fn encode_blob(c: Ctx, a: &[Value]) -> NativeResult {
    let Some(&callback) = a.get(3).filter(|v| v.is_function(c)) else { return Ok(c.bool(false)) };
    let Some(owner) = rt::ctx() else { return Ok(c.bool(false)) };
    let id = uid(c, a, 0);
    let q = num(c, a, 2);
    let format = Format::from_mime(&string(c, a, 1), q.is_finite().then_some(q));
    if BLOB_BUSY.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed).is_err() {
        return Ok(c.bool(false));
    }
    let slot = BlobSlot;
    let snapshot = SURFACES.with(|s| {
        let surfaces = s.borrow();
        let surface = surfaces.get(&id)?;
        // A single snapshot of at most 16 MiB, never a deferred image decode.
        if surface.canvas.is_none() || u64::from(surface.width) * u64::from(surface.height) > 4 * 1024 * 1024 {
            return None;
        }
        let pixels = surface.pixels();
        if pixels.is_empty() {
            return None;
        }
        let mut copy = Vec::new();
        copy.try_reserve_exact(pixels.len()).ok()?;
        copy.extend_from_slice(pixels);
        Some((surface.width, surface.height, copy))
    });
    let Some((w, h, pixels)) = snapshot else { return Ok(c.bool(false)) };
    let cb = Persistent::new(owner, callback);
    // The slot follows the expensive data even if navigation drops the JS
    // continuation before the encoder starts. Only bytes cross the threads.
    rt::spawn(
        move || (slot, codec::encode(w, h, &pixels, true, format)),
        move |c, (slot, bytes)| {
            drop(slot);
            let payload = match bytes {
                Some(data) => c.typed_array(jsc::TypedArrayType::Uint8, data.len(), &data),
                None => c.undefined(),
            };
            if let Err(e) = c.call(cb.get(), None, &[payload, c.str(format.mime())]) {
                rt::report("canvas blob callback", &e);
            }
        },
    );
    Ok(c.bool(true))
}

pub(crate) fn install(c: Ctx, native: Value) {
    let o = c.object();
    native.set(c, "c2d", o);
    let def = |name: &'static str, f: Box<dyn Fn(Ctx, &[Value]) -> NativeResult>| {
        let value = if let Some(trace) = rt::call_trace() {
            c.function(move |c, _this, a| {
                trace(name);
                let result = f(c, a);
                trace("");
                result
            })
        } else {
            c.function(move |c, _this, a| f(c, a))
        };
        o.set(c, name, value);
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
        registry::with_canvas(uid(c, a, 0), |d| d.reset());
        Ok(c.undefined())
    }));
    def("size", f!(|c, a| match registry::surface_size(uid(c, a, 0)) {
        Some((w, h)) => Ok(c.array(&[c.num(w as f64), c.num(h as f64)])),
        None => Ok(c.null()),
    }));
    def("version", f!(|c, a| Ok(c.num(SURFACES.with(|s| s.borrow().get(&uid(c, a, 0)).map(|s| s.version as f64).unwrap_or(0.0))))));

    // ------------------------------------------------------------------ state
    def("save", f!(|c, a| {
        registry::with_canvas(uid(c, a, 0), |cv| cv.save());
        Ok(c.undefined())
    }));
    def("restore", f!(|c, a| {
        registry::with_canvas(uid(c, a, 0), |cv| cv.restore());
        Ok(c.undefined())
    }));
    def("setTransform", f!(|c, a| {
        let m = matrix(c, a, 1);
        if [m.a, m.b, m.c, m.d, m.tx, m.ty].iter().all(|v| v.is_finite()) {
            registry::with_canvas(uid(c, a, 0), |cv| cv.state.ctm = m);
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
        registry::with_canvas(uid(c, a, 0), |cv| {
            let s = &mut cv.state;
            if w.is_finite() && w > 0.0 {
                s.line_width = w;
            }
            s.cap = match cap {
                1 => LineCap::Round,
                2 => LineCap::Square,
                _ => LineCap::Butt,
            };
            s.join = match join {
                1 => LineJoin::Round,
                2 => LineJoin::Bevel,
                _ => LineJoin::Miter,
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
        registry::with_canvas(uid(c, a, 0), |cv| {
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
            registry::with_canvas(uid(c, a, 0), |cv| cv.state.alpha = v);
        }
        Ok(c.undefined())
    }));
    def("setComposite", f!(|c, a| {
        let ok = composite_from_name(&string(c, a, 1));
        if let Some(mode) = ok {
            registry::with_canvas(uid(c, a, 0), |cv| cv.state.blend = mode);
        }
        Ok(c.bool(ok.is_some()))
    }));
    def("setShadow", f!(|c, a| {
        // (id, offsetX, offsetY, blur, r, g, b, a)
        let (ox, oy, blur) = (num(c, a, 1), num(c, a, 2), num(c, a, 3));
        let color = rgba(c, a, 4);
        registry::with_canvas(uid(c, a, 0), |cv| {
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
            s.shadow_color = color;
        });
        Ok(c.undefined())
    }));
    def("setFilter", f!(|c, a| {
        // whether the value is a filter (one that is not is ignored)
        let value = string(c, a, 1);
        let set = registry::with_canvas(uid(c, a, 0), |cv| filter::parse(&value, cv.state.font().size).map(|f| cv.state.filter = f));
        Ok(c.bool(set.flatten().is_some()))
    }));
    def("setSmoothing", f!(|c, a| {
        let (on, q) = (flag(c, a, 1), uid(c, a, 2));
        registry::with_canvas(uid(c, a, 0), |cv| {
            cv.state.smoothing = on;
            cv.state.smoothing_quality = q.min(2) as u8;
        });
        Ok(c.undefined())
    }));
    def("setFont", f!(|c, a| {
        // (id, font, language of the text) → the serialized font, or null when the value is invalid (ignored)
        let Some(p) = fonts::parse_shorthand(&string(c, a, 1)) else { return Ok(c.null()) };
        let (css, lang) = (p.to_css(), string(c, a, 2));
        registry::with_canvas(uid(c, a, 0), |cv| cv.state.set_font(p, &lang));
        Ok(c.str(&css))
    }));
    def("setText", f!(|c, a| {
        // (id, align, baseline, rtl, letterSpacing, wordSpacing, kerning)
        let (al, bl, rtl, ls, ws, k) = (uid(c, a, 1), uid(c, a, 2), flag(c, a, 3), num(c, a, 4), num(c, a, 5), flag(c, a, 6));
        registry::with_canvas(uid(c, a, 0), |cv| {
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

    // ------------------------------------------------------------------ the page's fonts
    def("decodeFont", f!(|c, a| {
        // (ArrayBuffer | typed array, callback(id)?) → without a callback, the id (0: no font)
        let bytes = a.first().and_then(|v| v.bytes(c)).map(|b| b.to_vec()).unwrap_or_default();
        match a.get(1).copied().filter(|v| v.is_function(c)) {
            Some(cb) => {
                decode_font_async(c, bytes, cb);
                Ok(c.undefined())
            }
            None => Ok(c.num(hold_font(fonts::typeface(&bytes)))),
        }
    }));
    def("localFont", f!(|c, a| Ok(c.num(hold_font(fonts::local(&string(c, a, 0)))))));
    def("addFont", f!(|c, a| {
        // (family, weight from, to, width from, to in percent, italic, [first, last, ..] code points) → the number of
        // the face, which has no file yet
        let weight = |i| num(c, a, i).clamp(1.0, 1000.0) as u16;
        let width = |i| num(c, a, i).clamp(1.0, 1000.0) as f32;
        let list = a.get(6).filter(|v| v.is_object(c));
        let codes: Vec<u32> = list.map_or(Vec::new(), |v| (0..v.len(c)).map(|i| v.at(c, i).to_num(c) as u32).collect());
        let ranges = codes.chunks_exact(2).map(|r| r[0]..=r[1]).collect();
        let said = fonts::Descriptors { family: string(c, a, 0), weight: (weight(1), weight(2)), width: (width(3), width(4)), italic: flag(c, a, 5), ranges };
        Ok(c.num(fonts::add_face(said) as f64))
    }));
    def("setFontFile", f!(|c, a| {
        // (face, font id; 0: it cannot be had)
        fonts::set_face(uid(c, a, 0), FONTS.with_borrow(|f| f.get(&uid(c, a, 1)).cloned()));
        Ok(c.undefined())
    }));
    def("removeFont", f!(|c, a| {
        fonts::remove_face(uid(c, a, 0));
        Ok(c.undefined())
    }));
    def("wantedFonts", f!(|c, _a| {
        // the faces text has needed since the last call, and that have no file yet
        Ok(ids(c, &fonts::wanted()))
    }));
    def("fontsFor", f!(|c, a| {
        // (font, text) → the faces for the text in the font's families; null: not a font
        Ok(fonts::parse_shorthand(&string(c, a, 0)).map_or(c.null(), |p| ids(c, &fonts::faces_for(&p, &string(c, a, 1)))))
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
        let p = take_path2d(src).unwrap_or_default();
        PATHS.with(|m| m.borrow_mut().insert(id, p));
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
                    d.add_path(&sp, &m);
                }
            });
        }
        Ok(c.undefined())
    }));
    def("beginPath", f!(|c, a| {
        registry::with_canvas(uid(c, a, 0), |cv| cv.path.clear());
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
        registry::with_canvas(uid(c, a, 0), |d| d.fill(p.as_ref(), eo));
        Ok(c.undefined())
    }));
    def("stroke", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        registry::with_canvas(uid(c, a, 0), |d| d.stroke(p.as_ref()));
        Ok(c.undefined())
    }));
    def("clip", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        let eo = flag(c, a, 2);
        registry::with_canvas(uid(c, a, 0), |cv| cv.clip(p.as_ref(), eo));
        Ok(c.undefined())
    }));
    def("isPointInPath", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        let (x, y, eo) = (num(c, a, 2), num(c, a, 3), flag(c, a, 4));
        Ok(c.bool(registry::with_canvas(uid(c, a, 0), |cv| cv.is_point_in_path(p.as_ref(), x, y, eo)).unwrap_or(false)))
    }));
    def("isPointInStroke", f!(|c, a| {
        let p = take_path2d(uid(c, a, 1));
        let (x, y) = (num(c, a, 2), num(c, a, 3));
        Ok(c.bool(registry::with_canvas(uid(c, a, 0), |cv| cv.is_point_in_stroke(p.as_ref(), x, y)).unwrap_or(false)))
    }));
    def("fillRect", f!(|c, a| {
        let v: Vec<f64> = (1..5).map(|i| num(c, a, i)).collect();
        registry::with_canvas(uid(c, a, 0), |d| d.fill_rect(v[0], v[1], v[2], v[3]));
        Ok(c.undefined())
    }));
    def("strokeRect", f!(|c, a| {
        let v: Vec<f64> = (1..5).map(|i| num(c, a, i)).collect();
        registry::with_canvas(uid(c, a, 0), |d| d.stroke_rect(v[0], v[1], v[2], v[3]));
        Ok(c.undefined())
    }));
    def("clearRect", f!(|c, a| {
        let v: Vec<f64> = (1..5).map(|i| num(c, a, i)).collect();
        registry::with_canvas(uid(c, a, 0), |d| d.clear_rect(v[0], v[1], v[2], v[3]));
        Ok(c.undefined())
    }));
    for (name, use_) in [("fillText", Use2::Fill), ("strokeText", Use2::Stroke)] {
        def(name, Box::new(move |c, a| {
            let t = utf16(c, a, 1);
            let (x, y, mw) = (num(c, a, 2), num(c, a, 3), num(c, a, 4));
            let max_width = if a.get(4).is_some_and(|v| !v.is_undefined(c)) { Some(mw) } else { None };
            registry::with_canvas(uid(c, a, 0), |d| d.draw_text(&t, x, y, max_width, use_));
            Ok(c.undefined())
        }));
    }
    def("measureText", f!(|c, a| {
        let t = utf16(c, a, 1);
        let r = registry::with_canvas(uid(c, a, 0), |d| d.measure_text(&t));
        match r {
            Some(v) => Ok(c.array(&v.iter().map(|x| c.num(*x)).collect::<Vec<_>>())),
            None => Ok(c.null()),
        }
    }));
    def("drawImage", f!(|c, a| {
        // (id, srcId, sx, sy, sw, sh, dx, dy, dw, dh) — normalized by JS (positive sizes)
        let (dst, src) = (uid(c, a, 0), uid(c, a, 1));
        let v: Vec<f64> = (2..10).map(|i| num(c, a, i)).collect();
        let Some(img) = registry::snapshot(src) else { return Ok(c.undefined()) };
        registry::with_canvas(dst, |d| d.draw_image(&img, v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7]));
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
        SURFACES.with(|s| match s.borrow().get(&id) {
            Some(surface) => surface.image_data(sx, sy, sw, sh, out),
            None => out[..sw * sh * 4].fill(0),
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
        registry::with_canvas(id, |d| d.put_image_data(src, sw, sh, dx, dy, dirty));
        Ok(c.undefined())
    }));

    // ------------------------------------------------------------------ gradients / patterns
    def("linearGradient", f!(|c, a| {
        let v: Vec<f64> = (0..4).map(|i| num(c, a, i)).collect();
        let id = registry::next_id();
        GRADIENTS.with(|g| g.borrow_mut().insert(id, Rc::new(RefCell::new(Gradient::new(GradientKind::Linear(v[0], v[1], v[2], v[3]))))));
        Ok(c.num(id as f64))
    }));
    def("radialGradient", f!(|c, a| {
        let v: Vec<f64> = (0..6).map(|i| num(c, a, i)).collect();
        let id = registry::next_id();
        GRADIENTS.with(|g| g.borrow_mut().insert(id, Rc::new(RefCell::new(Gradient::new(GradientKind::Radial(v[0], v[1], v[2], v[3], v[4], v[5]))))));
        Ok(c.num(id as f64))
    }));
    def("conicGradient", f!(|c, a| {
        let v: Vec<f64> = (0..3).map(|i| num(c, a, i)).collect();
        let id = registry::next_id();
        GRADIENTS.with(|g| g.borrow_mut().insert(id, Rc::new(RefCell::new(Gradient::new(GradientKind::Conic(v[0], v[1], v[2]))))));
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
        let Some(img) = registry::snapshot(src) else { return Ok(c.num(0.0)) };
        let id = registry::next_id();
        let p = Pattern::new(img, rep == 0 || rep == 1, rep == 0 || rep == 2);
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
                    p.insert(id, Rc::new(old.with_transform(m)));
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
        Ok(c.num(image_from_rgba(w, h, src).map_or(0, |i| registry::insert(w, h, i)) as f64))
    }));
    def("copySurface", f!(|c, a| {
        // snapshot of any bitmap as a new immutable image (createImageBitmap(canvas | img))
        let src = uid(c, a, 0);
        Ok(c.num(registry::snapshot(src).map_or(0, |i| registry::insert(i.width() as u32, i.height() as u32, i)) as f64))
    }));
    def("version", f!(|c, a| {
        // another number after every change of what the canvas shows
        Ok(c.num(canvas2d_core::bitmap_version(uid(c, a, 0)).unwrap_or(0) as f64))
    }));

    // ------------------------------------------------------------------ encoding
    def("encodeBlob", Box::new(encode_blob));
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
            let pixels = surf.pixels();
            if pixels.is_empty() {
                return Some(blank_data_url(surf.width, surf.height, format));
            }
            codec::encode(surf.width, surf.height, pixels, true, format).map(|b| data_url(format, &b))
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
    }
}
