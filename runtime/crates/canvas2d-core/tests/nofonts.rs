//! A machine with no fonts (a render node in a bare container): text is drawn in the built-in dots and measured by
//! them, and nothing panics; fonts given as a directory are then all the fonts there are. Its own test binary: the
//! switch is read once a process. (macOS always has fonts, and CoreText draws there.)
#![cfg(not(target_os = "macos"))]
use threert_canvas2d_core::canvas::{Mat, Paint, Use2};
use threert_canvas2d_core::fonts;
use threert_canvas2d_core::registry::Surface;

#[test]
fn text_without_any_font_is_drawn_in_dots() {
    // SAFETY: the only test of this binary, before anything reads the environment.
    unsafe { std::env::set_var("THREERT_C2D_NO_SYSTEM_FONTS", "1") };
    assert!(!fonts::has_faces());
    let mut s = Surface::canvas(200, 60);
    let mut d = s.draw().unwrap();
    d.cv.state.set_font(fonts::parse_shorthand("italic bold 20px serif").unwrap());
    d.cv.state.fill = Paint::color(1.0, 1.0, 1.0, 1.0);
    let t: Vec<u16> = "Speed 214 km/h \u{6d77}".encode_utf16().collect();
    let m = d.measure_text(&t);
    assert!((m[0] - 16.0 * 12.0).abs() < 1e-9, "sixteen characters, six tenths of the size each: {}", m[0]);
    d.draw_text(&t, 2.0, 30.0, None, Use2::Fill);
    // (Under a transform, as any fill: the same text at twice the size is twice as wide.)
    d.cv.state.ctm = Mat { a: 2.0, b: 0.0, c: 0.0, d: 2.0, tx: 0.0, ty: 0.0 };
    d.cv.state.fill = Paint::color(1.0, 0.0, 0.0, 1.0);
    d.draw_text(&"A".encode_utf16().collect::<Vec<u16>>(), 2.0, 28.0, None, Use2::Fill);
    let mut px = vec![0u8; 200 * 60 * 4];
    s.image_data(0, 0, 200, 60, &mut px);
    let white = px.chunks_exact(4).filter(|p| p[..] == [255, 255, 255, 255]).count();
    let red = px.chunks_exact(4).filter(|p| p[..] == [255, 0, 0, 255]).count();
    assert!(white > 600, "the line in dots: {white} pixels");
    // ('A' has 18 dots; each is 2 x 2 px at 20 px, 4 x 4 under the transform.)
    assert_eq!(red, 18 * 16, "one glyph's dots, scaled by the transform");

    // Fonts given as a directory (a game's `assets/fonts`): the only ones, so every request is answered by them.
    let Some(dir) = ["/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/TTF", "C:\\Windows\\Fonts"].iter().map(std::path::Path::new).find(|d| d.is_dir()) else {
        return eprintln!("skipped: no font directory to give");
    };
    threert_canvas2d_core::add_font_dir(dir);
    threert_canvas2d_core::add_font_dir(dir);
    assert!(fonts::has_faces());
    let mut s = Surface::canvas(200, 60);
    let mut d = s.draw().unwrap();
    d.cv.state.set_font(fonts::parse_shorthand("italic bold 20px 'No Such Family', serif").unwrap());
    d.cv.state.fill = Paint::color(1.0, 1.0, 1.0, 1.0);
    let m = d.measure_text(&t);
    assert!(m[0] > 40.0 && (m[0] - 16.0 * 12.0).abs() > 1.0, "measured with a font now: {}", m[0]);
    d.draw_text(&t, 2.0, 30.0, None, Use2::Fill);
    let mut px = vec![0u8; 200 * 60 * 4];
    s.image_data(0, 0, 200, 60, &mut px);
    assert!(px.chunks_exact(4).filter(|p| p[3] > 96).count() > 200);
}
