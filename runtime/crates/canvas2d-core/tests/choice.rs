//! Which of the system's fonts text gets where its own families do not say or have not got it, as a browser chooses:
//! by the language of the page, then the system's.
#![cfg(windows)]
use threert_canvas2d_core::fonts;

fn chosen(css: &str, lang: &str, system: &[&str], text: &str) -> Vec<String> {
    fonts::chosen(&fonts::parse_shorthand(css).unwrap(), lang, system, text).into_iter().map(|(family, _)| family).collect()
}

#[test]
fn a_language_has_its_own_fonts() {
    let one_of = |css: &str, lang: &str, system: &[&str], text: &str, names: &[&str]| {
        let got = chosen(css, lang, system, text);
        assert!(!got.is_empty() && got.iter().all(|f| names.contains(&f.as_str())), "{css}, {lang:?} on {system:?}: {got:?}");
    };
    // Some machines have the second of a list, not the first.
    let (hans, japanese) = (["Noto Sans SC", "Microsoft YaHei"], ["Noto Sans JP", "Meiryo", "Yu Gothic", "MS PGothic"]);
    one_of("20px sans-serif", "zh-CN", &["zh-CN"], "\u{6e38}\u{620f}\u{5f00}\u{59cb}", &hans);
    one_of("20px sans-serif", "", &["zh-CN"], "\u{76f4}\u{9aa8}", &hans);
    one_of("20px sans-serif", "ja", &["en-US"], "\u{76f4}\u{9aa8}", &japanese);
    one_of("20px sans-serif", "en", &["en-US"], "Score 12", &["Arial"]);
    // No Japanese shapes for Chinese on an English system.
    let got = chosen("20px Arial", "", &["en-US"], "\u{6e38}\u{620f}");
    assert!(got.iter().all(|f| !japanese.contains(&f.as_str())), "{got:?}");
}

#[test]
fn a_name_may_be_a_face_s() {
    let faces = |css: &str| fonts::chosen(&fonts::parse_shorthand(css).unwrap(), "", &["en-US"], "A").into_iter().map(|(_, name)| name).collect::<Vec<_>>();
    assert_eq!(faces("20px 'Arial Black'"), ["Arial-Black"]);
    assert_eq!(faces("bold 20px Arial"), ["Arial-BoldMT"]);
}
