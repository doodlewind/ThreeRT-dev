//! A family the system has not got but can download (a page names fonts of every system): the next one is used at once,
//! and the user is not asked. One it has is found by any of its names.
#![cfg(target_vendor = "apple")]
use std::time::Duration;
use threert_canvas2d_core::fonts;

/// The families `text` is drawn with. (On a thread: an answer that waits for the user would not come.)
fn chosen(css: &'static str, text: &'static str) -> Vec<String> {
    let (send, answer) = std::sync::mpsc::channel();
    std::thread::spawn(move || send.send(fonts::chosen(&fonts::parse_shorthand(css).unwrap(), "", &["en-US"], text)));
    let chosen = answer.recv_timeout(Duration::from_secs(20)).unwrap_or_else(|e| panic!("no answer for {css}: {e}"));
    chosen.into_iter().map(|(family, _)| family).collect()
}

#[test]
fn a_family_that_could_be_downloaded_is_not_waited_for() {
    for css in ["20px STKaiti, Courier", "20px 'Kaiti SC', Courier", "20px 'Libian SC', Courier", "20px 'No Such Family', Courier"] {
        let got = chosen(css, "A");
        // (A machine may have been given one.)
        assert!(css.contains(&got[0]), "{css}: {got:?}");
    }
}

#[test]
fn a_family_is_found_by_any_of_its_names() {
    for css in ["20px Helvetica", "20px helvetica", "20px HELVETICA"] {
        assert_eq!(chosen(css, "A"), ["Helvetica"], "{css}");
    }
    // (Its own name, in Chinese.)
    assert_eq!(chosen("20px '\u{5b8b}\u{4f53}-\u{7b80}', Courier", "A"), ["Songti SC"]);
}
