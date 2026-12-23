//! A page's own fonts: how a family of several files is chosen from, and what text does while a file is not there. Its
//! own test binary, for the fonts are the process's. (`fonts/ab.*` are the letters A and B of Geist Mono.)
use std::ops::RangeInclusive;

use threert_canvas2d_core::fonts::{self, Descriptors, Typeface};

const FONTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../macos/ThreeRT/Resources/fonts/");

fn file(name: &str) -> Typeface {
    fonts::typeface(&std::fs::read(format!("{FONTS}{name}")).unwrap()).unwrap()
}

fn said(family: &str, weight: (u16, u16), italic: bool, ranges: &[RangeInclusive<u32>]) -> Descriptors {
    Descriptors { family: family.into(), weight, width: (100.0, 100.0), italic, ranges: ranges.to_vec() }
}

fn drawn(css: &str, text: &str) -> Vec<String> {
    fonts::chosen(&fonts::parse_shorthand(css).unwrap(), "", &["en-US"], text).into_iter().map(|(_, name)| name).collect()
}

fn wanted_by(css: &str, text: &str) -> Vec<u32> {
    fonts::wanted();
    drawn(css, text);
    fonts::wanted()
}

/// One test: what is given to text is shared by all of a process.
#[test]
fn a_page_s_fonts_answer_for_their_families() {
    // Every kind of file a page can have.
    for packed in ["ab.woff", "ab.woff2"] {
        let data = std::fs::read(format!("{}/tests/fonts/{packed}", env!("CARGO_MANIFEST_DIR"))).unwrap();
        let face = fonts::typeface(&data).unwrap_or_else(|| panic!("{packed} is not read"));
        assert!(face.unichar_to_glyph('A' as i32) != 0 && face.unichar_to_glyph('C' as i32) == 0, "{packed}");
        assert!(fonts::typeface(&data[..data.len() / 2]).is_none(), "half of {packed}");
    }
    assert!(fonts::typeface(b"<!doctype html>").is_none() && fonts::typeface(b"").is_none());
    let (regular, semi, mono) = (file("Geist-Regular.ttf"), file("Geist-SemiBold.ttf"), file("GeistMono-Regular.ttf"));

    // Not there yet: text is drawn with what follows, and says which file it needs; only text of the page's font does.
    let light = fonts::add_face(said("Title", (400, 400), false, &[]));
    let heavy = fonts::add_face(said("Title", (700, 700), false, &[]));
    let before = drawn("20px title, 'No Such Family'", "Go");
    assert!(before.iter().all(|n| !n.starts_with("Geist")));
    assert_eq!(wanted_by("20px Title", "Go"), [light]);
    assert_eq!(wanted_by("bold 20px Title", "Go"), [heavy]);
    assert_eq!(wanted_by("20px sans-serif", "Go"), []);
    assert_eq!(fonts::faces_for(&fonts::parse_shorthand("600 20px serif, TITLE").unwrap(), "x"), [heavy]);

    // There: used from then on. One that cannot be had is passed over.
    fonts::set_face(light, Some(regular.clone()));
    assert_eq!(drawn("20px Title", "Go"), ["Geist-Regular", "Geist-Regular"]);
    assert_eq!(wanted_by("20px Title", "Go"), []);
    fonts::set_face(heavy, None);
    assert_eq!(wanted_by("bold 20px Title", "Go"), []);
    fonts::set_face(heavy, Some(semi.clone()));
    assert_eq!(drawn("bold 20px Title", "G"), ["Geist-SemiBold"]);

    // A family in parts: each file for its own characters, the later before the earlier.
    let whole = fonts::add_face(said("Parts", (400, 400), false, &[]));
    let digits = fonts::add_face(said("Parts", (400, 400), false, &[0x30..=0x39, 0x2b..=0x2b]));
    assert_eq!(wanted_by("20px Parts", "7"), [whole, digits], "until the later is there the earlier may do");
    assert_eq!(wanted_by("20px Parts", "a"), [whole]);
    assert_eq!(fonts::faces_for(&fonts::parse_shorthand("20px Parts").unwrap(), "a"), [whole]);
    fonts::set_face(whole, Some(regular.clone()));
    fonts::set_face(digits, Some(mono.clone()));
    assert_eq!(drawn("20px Parts", "a7+"), ["Geist-Regular", "GeistMono-Regular", "GeistMono-Regular"]);

    // A range of weights is the nearest for all of them, and a width near the normal goes before a weight.
    let narrow = fonts::add_face(Descriptors { width: (75.0, 75.0), ..said("Wide", (700, 700), false, &[]) });
    let range = fonts::add_face(said("Wide", (100, 900), false, &[]));
    assert_eq!(wanted_by("bold 20px Wide", "x"), [range]);
    fonts::remove_face(range);
    assert_eq!(wanted_by("20px Wide", "x"), [narrow]);

    // With the page its fonts go.
    fonts::remove_faces();
    assert!(drawn("20px Title", "Go").iter().all(|n| !n.starts_with("Geist")));
    assert_eq!(wanted_by("20px Wide", "x"), []);
}
