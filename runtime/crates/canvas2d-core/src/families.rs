//! The families a browser draws text with where a page's own have not got it: what `sans-serif` and its like stand for,
//! by language, and on Windows the fonts tried for a script before the system is asked. The lists and their order are
//! Chromium's (159.0.8154: chrome/app/resources/locale_settings_*.grd and platform_locale_settings/, blink's
//! font_fallback_win.cc, layout_locale.cc, locale_to_script_mapping.cc; its licence is in licenses/CHROMIUM.txt).
use unicode_properties::UnicodeEmoji;
use unicode_script::{Script, UnicodeScript};

/// What a language is written in, where that changes the fonts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Writing {
    Other,
    Hans,
    Hant,
    Japanese,
    Korean,
    Arabic,
    Nastaliq,
    Cyrillic,
    Greek,
    Devanagari,
}
use Writing::*;

/// A language: a page's own (its `lang`) or one of the system's.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Locale {
    /// Lower case, with hyphens.
    tag: String,
    pub writing: Writing,
}

impl Locale {
    /// None for no language.
    pub fn new(tag: &str) -> Option<Locale> {
        let tag = tag.trim().replace('_', "-").to_ascii_lowercase();
        (!tag.is_empty()).then(|| Locale { writing: writing(&tag), tag })
    }

    /// Whose shapes a Han character has in it; None when the language does not tell. (`en-JP` does.)
    fn han(&self) -> Option<Writing> {
        let of_subtag = |s: &str| match s {
            "hk" | "mo" | "tw" | "hant" => Some(Hant),
            "hans" => Some(Hans),
            "jp" | "jpan" | "hrkt" | "hira" | "kana" => Some(Japanese),
            "kr" | "kore" | "hang" => Some(Korean),
            _ => None,
        };
        match self.writing {
            w @ (Hans | Hant | Japanese | Korean) => Some(w),
            _ => self.tag.split('-').skip(1).find_map(of_subtag),
        }
    }

    /// As the system's font manager is told it.
    pub fn for_system(&self) -> String {
        match self.writing {
            Hans => "zh-Hans".into(),
            Hant => "zh-Hant".into(),
            Japanese => "ja".into(),
            Korean => "ko".into(),
            Nastaliq => "und-Aran".into(),
            _ => {
                let mut subtags = self.tag.split('-');
                let language = subtags.next().unwrap_or("und");
                subtags.find(|s| s.len() == 4).map_or(language.to_owned(), |script| format!("{language}-{script}"))
            }
        }
    }
}

fn writing(tag: &str) -> Writing {
    let mut tag = tag;
    loop {
        match tag {
            "zh-hk" | "zh-mo" | "zh-tw" | "zh-hak" | "zh-lzh" | "zh-nan" | "zh-yue" | "hak" | "lzh" | "nan" | "yue" => return Hant,
            "zh" | "cdo" | "cjy" | "cmn" | "cpx" | "czh" | "czo" | "gan" | "hsn" | "mnp" | "wuu" => return Hans,
            "ja" => return Japanese,
            "ko" => return Korean,
            "ks" | "ur" => return Nastaliq,
            "el" => return Greek,
            "hi" | "kok" | "mai" | "mr" | "ne" | "sa" => return Devanagari,
            "ab" | "ady" | "av" | "ba" | "be" | "bg" | "ce" | "inh" | "kbd" | "kk" | "krc" | "kum" | "ky" | "lez" | "mdf" | "mk" | "mn" | "myv" | "os" | "ru" | "sah" | "sr" | "tg" | "tt" | "tyv"
            | "udm" | "uk" | "uz" => return Cyrillic,
            "aeb" | "ar" | "arq" | "ary" | "arz" | "azb" | "bal" | "bej" | "bqi" | "brh" | "cja" | "cjm" | "ckb" | "dcc" | "doi" | "dyo" | "fa" | "gba" | "gbz" | "gjk" | "gju" | "glk" | "haz" | "hnd"
            | "hno" | "khw" | "ku" | "kvx" | "kxp" | "lah" | "lki" | "lrc" | "luz" | "mfa" | "mvy" | "mzn" | "prd" | "prs" | "ps" | "rmt" | "sd" | "sdh" | "shi" | "skr" | "sus" | "swb" | "syr" | "ttt"
            | "ug" | "zdj" => return Arabic,
            _ => {}
        }
        let Some((rest, last)) = tag.rsplit_once('-') else { return Other };
        if last.len() == 4 {
            return match last {
                "hans" => Hans,
                "hant" => Hant,
                "jpan" | "hrkt" | "hira" | "kana" => Japanese,
                "kore" | "hang" => Korean,
                "arab" => Arabic,
                "aran" => Nastaliq,
                "cyrl" => Cyrillic,
                "grek" => Greek,
                "deva" => Devanagari,
                _ => Other,
            };
        }
        tag = rest;
    }
}

/// The languages text is drawn by.
#[derive(Clone, Debug)]
pub(crate) struct Languages {
    pub page: Option<Locale>,
    /// The system's, in the user's order.
    pub system: Vec<Locale>,
}

impl Languages {
    pub fn new<S: AsRef<str>>(page: &str, system: impl IntoIterator<Item = S>) -> Languages {
        let mut system: Vec<Locale> = system.into_iter().filter_map(|t| Locale::new(t.as_ref())).collect();
        if system.is_empty() {
            system.extend(Locale::new("en-US"));
        }
        Languages { page: Locale::new(page), system }
    }

    /// The first of them that tells whose shapes a Han character has.
    fn han(&self) -> Option<Writing> {
        self.page.iter().chain(&self.system).find_map(Locale::han)
    }

    /// What to ask the system's font manager for `c` with.
    pub fn for_system(&self, c: char) -> String {
        if c.script() == Script::Han {
            // (Told no language of these, a system's answer can be any of their fonts.)
            let writing = self.han().unwrap_or(Hans);
            return Locale { tag: String::new(), writing }.for_system();
        }
        self.page.as_ref().unwrap_or(&self.system[0]).for_system()
    }
}

type Names = &'static [&'static str];

/// What stands for a generic family, or for `standard` (the font a browser adds to every list), in order.
pub(crate) fn generic(family: &str, languages: &Languages) -> Names {
    let ui = &languages.system[0];
    let writing = languages.page.as_ref().unwrap_or(ui).writing;
    // (In the system's own writing the settings of the whole browser hold, which its language has its own of.)
    let by_writing = if writing == ui.writing { &[][..] } else { of_writing(family, writing) };
    [by_writing, of_system_language(family, ui), of_any(family)].into_iter().find(|n| !n.is_empty()).unwrap_or_default()
}

const WINDOWS: bool = cfg!(windows);
const APPLE: bool = cfg!(target_vendor = "apple");

fn of_writing(family: &str, writing: Writing) -> Names {
    if WINDOWS {
        match (writing, family) {
            (Hans, "standard" | "sans-serif") => &["Noto Sans SC", "Noto Sans CJK SC", "Microsoft YaHei"],
            (Hans, "serif") => &["Noto Serif SC", "Noto Serif CJK SC", "SimSun"],
            (Hans, "monospace") => &["NSimSun"],
            (Hans, "cursive") => &["KaiTi"],
            (Hant, "standard" | "sans-serif") => &["Noto Sans TC", "Noto Sans CJK TC", "Microsoft JhengHei"],
            (Hant, "serif") => &["Noto Serif TC", "Noto Serif CJK TC", "PMingLiU"],
            (Hant, "monospace") => &["MingLiU"],
            (Hant, "cursive") => &["DFKai-SB"],
            (Japanese, "standard" | "sans-serif") => &["Noto Sans JP", "Noto Sans CJK JP", "Meiryo", "Yu Gothic"],
            (Japanese, "serif") => &["Noto Serif JP", "Noto Serif CJK JP", "Yu Mincho", "MS PMincho"],
            (Japanese, "monospace") => &["BIZ UDGothic", "MS Gothic"],
            (Korean, "standard" | "sans-serif") => &["Noto Sans KR", "Noto Sans CJK KR", "Malgun Gothic"],
            (Korean, "serif") => &["Noto Serif KR", "Noto Serif CJK KR", "Batang"],
            (Korean, "monospace") => &["GulimChe"],
            (Korean, "cursive") => &["Gungsuh"],
            (Arabic, "sans-serif") => &["Segoe UI"],
            (Arabic | Nastaliq | Cyrillic | Greek, "monospace") => &["Courier New"],
            (Nastaliq, "standard" | "serif" | "sans-serif") => &["Noto Nastaliq Urdu", "Aldhabi", "Urdu Typesetting", "Segoe UI"],
            (Cyrillic | Greek, "standard" | "serif") => &["Times New Roman"],
            (Cyrillic | Greek, "sans-serif") => &["Arial"],
            (Devanagari, "standard" | "serif" | "sans-serif") => &["Nirmala UI"],
            (Devanagari, "monospace") => &["Consolas"],
            _ => &[],
        }
    } else if APPLE {
        match (writing, family) {
            (Hans, "standard" | "sans-serif") => &["PingFang SC", "STHeiti"],
            (Hans, "serif") => &["Songti SC"],
            (Hans, "cursive") => &["Kaiti SC"],
            (Hant, "standard" | "sans-serif") => &["PingFang TC", "Heiti TC"],
            (Hant, "serif") => &["Songti TC"],
            (Hant, "cursive") => &["Kaiti TC"],
            (Japanese, "standard" | "sans-serif") => &["Hiragino Kaku Gothic ProN"],
            (Japanese, "serif") => &["Hiragino Mincho ProN"],
            (Japanese, "monospace") => &["Osaka-Mono", "BIZ UDGothic", "Menlo"],
            (Korean, "standard" | "sans-serif") => &["Apple SD Gothic Neo"],
            (Korean, "serif") => &["AppleMyungjo"],
            (Devanagari, "standard" | "serif") => &["Devanagari MT"],
            (Devanagari, "sans-serif") => &["Kohinoor Devanagari"],
            (Nastaliq, "standard" | "serif" | "sans-serif") => &["Noto Nastaliq Urdu"],
            _ => &[],
        }
    } else if cfg!(target_os = "linux") {
        match (writing, family) {
            (Hans, "standard") => &["Noto Sans SC", "Noto Sans CJK SC", "Times New Roman"],
            (Hans, "sans-serif") => &["Noto Sans SC", "Noto Sans CJK SC", "Arial"],
            (Hans, "serif") => &["Noto Serif SC", "Noto Serif CJK SC", "Times New Roman"],
            (Hant, "standard") => &["Noto Sans TC", "Noto Sans CJK TC", "Times New Roman"],
            (Hant, "sans-serif") => &["Noto Sans TC", "Noto Sans CJK TC", "Arial"],
            (Hant, "serif") => &["Noto Serif TC", "Noto Serif CJK TC", "Times New Roman"],
            (Japanese, "standard") => &["Noto Sans JP", "Noto Sans CJK JP", "Times New Roman"],
            (Japanese, "sans-serif") => &["Noto Sans JP", "Noto Sans CJK JP", "Arial"],
            (Japanese, "serif") => &["Noto Serif JP", "Noto Serif CJK JP", "Times New Roman"],
            (Japanese, "monospace") => &["Noto Sans Mono CJK JP"],
            (Korean, "standard") => &["Noto Sans KR", "Noto Sans CJK KR", "Times New Roman"],
            (Korean, "sans-serif") => &["Noto Sans KR", "Noto Sans CJK KR", "Arial"],
            (Korean, "serif") => &["Noto Serif KR", "Noto Serif CJK KR", "Times New Roman"],
            (Devanagari, "standard" | "sans-serif") => &["Noto Sans Devanagari"],
            (Devanagari, "serif") => &["Noto Serif Devanagari"],
            (Devanagari, "monospace") => &["Noto Sans Mono"],
            (Nastaliq, "standard" | "serif" | "sans-serif") => &["Noto Nastaliq Urdu"],
            _ => &[],
        }
    } else {
        &[]
    }
}

/// The settings a browser has in another language than English.
fn of_system_language(family: &str, ui: &Locale) -> Names {
    let language = ui.tag.split('-').next().unwrap_or_default();
    match (ui.writing, family) {
        // (These have what a page in their language has in any browser, but for the lists that differ below.)
        (Hant, "cursive") if WINDOWS => of_writing(family, Hant),
        (Hant, _) if WINDOWS => &[],
        (Hans | Japanese | Korean, _) if WINDOWS => of_writing(family, ui.writing),
        (Hans | Hant | Japanese | Korean, _) if APPLE => of_writing(family, ui.writing),
        _ if WINDOWS => match (language, family) {
            ("bn", "sans-serif") => &["Vrinda"],
            ("th", "serif" | "sans-serif" | "monospace") => &["Tahoma"],
            _ => &[],
        },
        _ if APPLE => match (language, family) {
            ("ar" | "fa" | "he", "monospace") => &["Courier New"],
            ("ar" | "fa" | "he", "serif") => &["Times New Roman"],
            ("ar" | "fa" | "he", "sans-serif") => &["Arial"],
            _ => &[],
        },
        _ if cfg!(target_os = "linux") => match (language, family) {
            ("ja", "standard" | "sans-serif") => &["Noto Sans JP", "Noto Sans CJK JP", "VL PGothic"],
            ("ja", "serif") => &["Noto Serif JP", "Noto Serif CJK JP", "Sazanami Mincho"],
            ("ja", "monospace") => &["VL Gothic"],
            ("ja", "cursive" | "fantasy") => &["Sazanami Mincho"],
            ("ko", "standard" | "sans-serif") => &["Noto Sans KR", "Noto Sans CJK KR"],
            ("ko", "serif") => &["Noto Serif KR", "Noto Serif CJK KR", "NanumMyeongjo"],
            ("ko", "monospace") => &["UnDotum"],
            ("ko", "cursive") => &["UnGungsuh"],
            ("ko", "fantasy") => &["UnYetGul"],
            ("bn", "sans-serif") => &["Vrinda"],
            ("th", "serif" | "sans-serif") => &["Norasi"],
            ("th", "monospace") => &["TlwgMono"],
            _ => &[],
        },
        _ => &[],
    }
}

/// (After a browser's own on Linux: what its font settings call them, and what is there without any.)
fn of_any(family: &str) -> Names {
    let linux = cfg!(target_os = "linux");
    match family {
        "standard" | "serif" if APPLE => &["Times", "Times New Roman"],
        "standard" | "serif" if WINDOWS => &["Times New Roman"],
        "standard" | "serif" if linux => &["Times New Roman", "serif", "DejaVu Serif", "Noto Serif", "Liberation Serif", "FreeSerif"],
        "standard" => &["sans-serif"],
        "sans-serif" if APPLE => &["Helvetica", "Arial"],
        "sans-serif" if WINDOWS => &["Arial"],
        "sans-serif" if linux => &["Arial", "sans-serif", "Noto Sans", "DejaVu Sans", "Liberation Sans", "FreeSans"],
        "monospace" if cfg!(target_os = "macos") => &["Menlo"],
        "monospace" if APPLE => &["Courier", "Menlo"],
        "monospace" if WINDOWS => &["Consolas", "Courier New"],
        "monospace" => &["monospace", "Noto Sans Mono", "DejaVu Sans Mono", "Liberation Mono", "FreeMono"],
        "cursive" if APPLE => &["Apple Chancery", "Snell Roundhand"],
        "cursive" if WINDOWS => &["Comic Sans MS"],
        "cursive" if linux => &["Comic Sans MS", "cursive"],
        "fantasy" if APPLE => &["Papyrus"],
        "fantasy" if WINDOWS => &["Impact"],
        "fantasy" if linux => &["Impact", "fantasy"],
        "math" if APPLE => &["STIX Two Math"],
        "math" if WINDOWS => &["Cambria Math"],
        "math" if linux => &["Latin Modern Math", "STIX Two Math", "DejaVu Math TeX Gyre", "DejaVu Serif"],
        "system-ui" | "-apple-system" | "blinkmacsystemfont" if APPLE => &[".AppleSystemUIFont", "Helvetica Neue"],
        "system-ui" if linux => &["system-ui", "sans-serif", "Noto Sans", "DejaVu Sans"],
        // (Only the browser of iOS knows these.)
        "ui-serif" if cfg!(target_os = "ios") => &[".AppleSystemUIFontSerif", "Times"],
        "ui-sans-serif" | "ui-rounded" if cfg!(target_os = "ios") => &[".AppleSystemUIFont", "Helvetica Neue"],
        "ui-monospace" if cfg!(target_os = "ios") => &[".AppleSystemUIFontMonospaced", "Menlo"],
        "sans-serif" => &["sans-serif"],
        "serif" => &["serif"],
        "cursive" => &["cursive"],
        "fantasy" => &["fantasy"],
        _ => &[],
    }
}

/// The families tried on Windows for a character that none of a font's has, before the system is asked.
pub(crate) struct Tried {
    /// The first of these that is installed is the one for the character.
    pub first: Names,
    /// Then these, in order: fonts with a great many characters.
    pub wide: Names,
}

/// What Windows's own rules lack: which of its fonts browsers draw a character with.
pub(crate) fn tried_on_windows(c: char, monospace: bool, languages: &Languages) -> Tried {
    let common: Names = &[
        "Tahoma",
        "Arial Unicode MS",
        "Lucida Sans Unicode",
        "Microsoft Sans Serif",
        "Palatino Linotype",
        "DejaVu Serif",
        "DejaVu Sans",
        "FreeSerif",
        "FreeSans",
        "Gentium",
        "GentiumAlt",
        "MS PGothic",
        "SimSun",
        "Gulim",
        "PMingLiU",
        "Code2000",
    ];
    let symbols = if c.is_emoji_char() { &["Segoe UI Symbol", "Segoe UI Emoji"][..] } else { of_block(c) };
    if !symbols.is_empty() {
        return Tried { first: symbols, wide: common };
    }
    let mut script = c.script();
    if matches!(script, Script::Common | Script::Inherited | Script::Unknown) {
        script = script_of_block(c);
    }
    // (The wide forms of ASCII, which are in every Chinese, Japanese and Korean font.)
    if ('\u{ff01}'..='\u{ff5e}').contains(&c) {
        script = Script::Han;
    }
    let han = languages.han();
    let nastaliq = languages.page.as_ref().is_some_and(|l| l.writing == Nastaliq);
    let wide: Names = if script == Script::Han && han.is_none() {
        &["Arial Unicode MS", "MS PGothic", "SimSun", "Gulim", "PMingLiU", "WenQuanYi Zen Hei", "AR PL ShanHeiSun Uni", "AR PL ZenKai Uni", "HAN NOM A", "Code2000"]
    } else {
        common
    };
    let first: Names = match (c as u32) >> 16 {
        0 if monospace && matches!(script, Script::Arabic | Script::Hebrew) => &["Courier New"],
        0 if nastaliq && script == Script::Arabic => &["Noto Nastaliq Urdu", "Aldhabi", "Urdu Typesetting", "Tahoma", "Segoe UI"],
        0 if script == Script::Han => match han {
            Some(Hant) => of_script(Script::Bopomofo),
            Some(Japanese) => of_script(Script::Katakana),
            Some(Korean) => of_script(Script::Hangul),
            _ => &["Noto Sans SC", "Noto Sans CJK SC", "Microsoft YaHei", "SimSun"],
        },
        0 => of_script(script),
        1 => &["Code2001"],
        2 if !(0x2ebf0..=0x2ee5f).contains(&(c as u32)) => {
            if languages.system[0].writing == Hant {
                &["PMingLiU-ExtB"]
            } else {
                &["SimSun-ExtB"]
            }
        }
        2 | 3 => &["SimSun-ExtG"],
        _ => &[],
    };
    Tried { first: if first.is_empty() { &["Lucida Sans Unicode"] } else { first }, wide }
}

/// Signs, which no script's fonts are chosen for.
fn of_block(c: char) -> Names {
    match c as u32 {
        // Emoticons, enclosed letters.
        0x1f600..=0x1f64f | 0x1f100..=0x1f1ff => &["Segoe UI Symbol", "Segoe UI Emoji"],
        // Miscellaneous symbols, dingbats, more symbols and arrows, Gothic, playing cards, pictographs, transport, alchemy.
        0x2600..=0x27bf | 0x2b00..=0x2bff | 0x10330..=0x1034f | 0x1f0a0..=0x1f0ff | 0x1f300..=0x1f5ff | 0x1f680..=0x1f77f => &["Segoe UI Symbol"],
        // Arrows, operators, technical signs; geometric shapes; mathematical symbols and letters.
        0x2190..=0x23ff | 0x25a0..=0x25ff | 0x27c0..=0x27ff | 0x2900..=0x2aff | 0x1d400..=0x1d7ff | 0x1ee00..=0x1eeff | 0x1f780..=0x1f7ff => &["Cambria Math", "Segoe UI Symbol", "Code2000"],
        _ => &[],
    }
}

/// The script whose fonts have the signs of a block that belong to no script.
fn script_of_block(c: char) -> Script {
    match c as u32 {
        0x3000..=0x303f => Script::Han,
        0x3040..=0x30ff => Script::Katakana,
        0x0600..=0x06ff | 0x0750..=0x077f | 0x0870..=0x08ff | 0xfb50..=0xfdff | 0xfe70..=0xfeff | 0x10ec0..=0x10eff => Script::Arabic,
        0x0e00..=0x0e7f => Script::Thai,
        0x0370..=0x03ff => Script::Greek,
        0x0900..=0x097f => Script::Devanagari,
        0x0530..=0x058f => Script::Armenian,
        0x10a0..=0x10ff => Script::Georgian,
        0x0c80..=0x0cff => Script::Kannada,
        _ => Script::Common,
    }
}

/// Whether a character by itself tells what fonts have it.
pub(crate) fn has_script(c: char) -> bool {
    !matches!(c.script(), Script::Common | Script::Inherited | Script::Unknown) || script_of_block(c) != Script::Common
}

#[rustfmt::skip]
fn of_script(script: Script) -> Names {
    use Script::*;
    match script {
        Arabic => &["Tahoma", "Segoe UI"],
        Armenian => &["Segoe UI", "Sylfaen"],
        Bengali => &["Nirmala UI", "Vrinda"],
        Brahmi | Carian | Cuneiform | Cypriot | Egyptian_Hieroglyphs | Imperial_Aramaic | Inscriptional_Pahlavi | Inscriptional_Parthian | Kharoshthi | Lycian | Lydian | Old_Persian | Old_South_Arabian | Shavian => &["Segoe UI Historic"],
        Braille | Coptic | Deseret => &["Segoe UI Symbol"],
        Buginese => &["Leelawadee UI"],
        Canadian_Aboriginal => &["Gadugi", "Euphemia"],
        Cherokee => &["Gadugi", "Plantagenet"],
        Cyrillic | Greek | Latin => &["Times New Roman"],
        Devanagari => &["Nirmala UI", "Mangal"],
        Ethiopic => &["Nyala", "Abyssinica SIL", "Ethiopia Jiret", "Visual Geez Unicode", "GF Zemen Unicode", "Ebrima"],
        Georgian => &["Sylfaen", "Segoe UI"],
        Glagolitic | Gothic | Meroitic_Cursive | Ogham | Old_Italic | Old_Turkic | Runic => &["Segoe UI Historic", "Segoe UI Symbol"],
        Gujarati => &["Nirmala UI", "Shruti"],
        Gurmukhi => &["Nirmala UI", "Raavi"],
        Hangul => &["Noto Sans KR", "Noto Sans CJK KR", "Malgun Gothic", "Gulim"],
        Hebrew => &["David", "Segoe UI"],
        Hiragana | Katakana => &["Noto Sans JP", "Noto Sans CJK JP", "Meiryo", "Yu Gothic", "MS PGothic", "Microsoft YaHei"],
        Javanese => &["Javanese Text"],
        Kannada => &["Tunga", "Nirmala UI"],
        Khmer => &["Leelawadee UI", "Khmer UI", "Khmer OS", "MoolBoran", "DaunPenh"],
        Lao => &["Leelawadee UI", "Lao UI", "DokChampa", "Saysettha OT", "Phetsarath OT", "Code2000"],
        Lisu => &["Segoe UI"],
        Malayalam => &["Nirmala UI", "Kartika"],
        Meetei_Mayek | Ol_Chiki | Sora_Sompeng => &["Nirmala UI"],
        Mongolian => &["Mongolian Baiti"],
        Myanmar => &["Myanmar Text", "Padauk", "Parabaik", "Myanmar3", "Code2000"],
        New_Tai_Lue => &["Microsoft New Tai Lue"],
        Nko | Osmanya | Tifinagh | Vai => &["Ebrima"],
        Oriya => &["Kalinga", "ori1Uni", "Lohit Oriya", "Nirmala UI"],
        Phags_Pa => &["Microsoft PhagsPa"],
        Sinhala => &["Iskoola Pota", "AksharUnicode", "Nirmala UI"],
        Syriac => &["Estrangelo Edessa", "Estrangelo Nisibin", "Code2000"],
        Tai_Le => &["Microsoft Tai Le"],
        Tamil => &["Nirmala UI", "Latha"],
        Telugu => &["Nirmala UI", "Gautami"],
        Thaana => &["MV Boli"],
        Thai => &["Tahoma", "Leelawadee UI", "Leelawadee"],
        Tibetan => &["Microsoft Himalaya", "Jomolhari", "Tibetan Machine Uni"],
        Bopomofo => &["Noto Sans TC", "Noto Sans CJK TC", "Microsoft JhengHei", "pmingli"],
        Yi => &["Microsoft Yi Baiti", "Nuosu SIL", "Code2000"],
        _ => &[],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(page: &str, system: &str) -> Languages {
        Languages::new(page, system.split(','))
    }

    #[test]
    fn languages_tell_their_writing() {
        for (tag, is) in [
            ("zh-CN", Hans),
            ("zh", Hans),
            ("zh_TW", Hant),
            ("zh-Hant-HK", Hant),
            ("zh-Hans-HK", Hans),
            ("yue", Hant),
            ("ja-JP", Japanese),
            ("ko", Korean),
            ("ru-RU", Cyrillic),
            ("sr-Latn", Other),
            ("fa", Arabic),
            ("ur", Nastaliq),
            ("en-JP", Other),
            ("", Other),
        ] {
            assert_eq!(writing(&tag.replace('_', "-").to_ascii_lowercase()), is, "{tag}");
        }
    }

    #[test]
    fn a_han_character_is_drawn_in_the_shapes_of_the_first_language_that_has_them() {
        let han = |page, system| at(page, system).for_system('\u{76f4}');
        assert_eq!(han("ja", "zh-CN"), "ja");
        assert_eq!(han("en", "en-US,ko-KR"), "ko");
        assert_eq!(han("en-JP", "zh-CN"), "ja");
        assert_eq!(han("", "zh-TW"), "zh-Hant");
        assert_eq!(han("", "en-US"), "zh-Hans", "none has: a browser takes simplified Chinese");
        assert_eq!(at("", "th-TH").for_system('\u{e40}'), "th");
    }

    #[test]
    #[cfg(windows)]
    fn generic_families_follow_the_language_as_in_a_browser() {
        let first = |family, page, system| generic(family, &at(page, system)).last().copied();
        assert_eq!(first("sans-serif", "", "en-US"), Some("Arial"));
        assert_eq!(first("sans-serif", "", "zh-CN"), Some("Microsoft YaHei"));
        assert_eq!(first("serif", "", "zh-CN"), Some("SimSun"));
        assert_eq!(first("standard", "en", "zh-CN"), Some("Microsoft YaHei"), "a page in English in a Chinese browser");
        assert_eq!(first("standard", "zh-CN", "en-US"), Some("Microsoft YaHei"), "and the other way round");
        assert_eq!(first("sans-serif", "", "zh-TW"), Some("Arial"));
        assert_eq!(first("sans-serif", "zh-TW", "en-US"), Some("Microsoft JhengHei"));
        assert_eq!(first("monospace", "ru", "en-US"), Some("Courier New"));
    }

    #[test]
    fn characters_are_tried_by_script() {
        let first = |c, page, system| tried_on_windows(c, false, &at(page, system)).first[0];
        assert_eq!(first('\u{76f4}', "", "en-US"), "Noto Sans SC");
        assert_eq!(first('\u{76f4}', "ja", "en-US"), "Noto Sans JP");
        assert_eq!(first('\u{ff21}', "", "en-US"), "Noto Sans SC", "wide letters are a Han font's");
        assert_eq!(first('\u{e40}', "", "en-US"), "Tahoma");
        assert_eq!(first('\u{2713}', "", "en-US"), "Segoe UI Symbol");
        assert_eq!(first('\u{2211}', "", "en-US"), "Cambria Math");
        assert_eq!(first('\u{20000}', "", "en-US"), "SimSun-ExtB");
        assert_eq!(tried_on_windows('\u{5d0}', true, &at("", "en-US")).first, ["Courier New"]);
    }
}
