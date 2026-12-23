//! Fonts: the CSS `font` shorthand, and the faces that answer it: a page's own font files first, then the system's,
//! found by a browser's rules (CSS Fonts Level 4, section 5).
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, Mutex, OnceLock};

use skia_safe::font_arguments::{variation_position::Coordinate, VariationPosition};
use skia_safe::font_style::{Slant, Weight, Width};
use skia_safe::{font::Edging, Data, FontArguments, FontHinting, FontMgr, FontStyle, FourByteTag, Typeface};
use unicode_properties::{EmojiStatus, UnicodeEmoji};

use crate::css::{is_generic, is_identifier_sequence};

/// The font files a page is given beside the system's, in the order they came.
struct Given {
    dirs: Vec<PathBuf>,
    faces: Vec<GivenFace>,
}

struct GivenFace {
    /// The family's names, lower case.
    names: Vec<String>,
    face: Typeface,
}

static GIVEN: Mutex<Given> = Mutex::new(Given { dirs: Vec::new(), faces: Vec::new() });

thread_local! {
    static SYSTEM: FontMgr = FontMgr::new();
    static CACHE: RefCell<Cache> = RefCell::default();
}

/// What was found before, for as many directories as there were then.
#[derive(Default)]
struct Cache {
    dirs: usize,
    fonts: HashMap<String, Rc<Font>>,
    fallbacks: HashMap<(String, u16, bool), Option<Typeface>>,
}

fn given() -> std::sync::MutexGuard<'static, Given> {
    GIVEN.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether the machine's own fonts are used. (THREERT_C2D_NO_SYSTEM_FONTS: they are not, as on a render node that has
/// none; the directories given are then all there is.)
fn system() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("THREERT_C2D_NO_SYSTEM_FONTS").is_none())
}

/// The font files of `dir` (`.ttf`, `.otf`, `.ttc`) and of the directories in it, beside the ones there are: text can
/// then ask for their families by name. Once a directory.
pub fn add_dir(dir: &Path) {
    let mut given = given();
    if given.dirs.iter().any(|d| d == dir) {
        return;
    }
    given.dirs.push(dir.to_path_buf());
    let mut found = Vec::new();
    let mut dirs = vec![dir.to_path_buf()];
    while let Some(d) = dirs.pop() {
        for entry in std::fs::read_dir(d).into_iter().flatten().flatten() {
            let path = entry.path();
            // (A link to a directory is not followed: it may lead back here.)
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                dirs.push(path);
            } else if path.extension().is_some_and(|e| ["ttf", "otf", "ttc"].iter().any(|k| e.eq_ignore_ascii_case(k))) {
                found.push(path);
            }
        }
    }
    found.sort();
    SYSTEM.with(|mgr| {
        for file in found {
            let Some(data) = Data::from_filename(&file) else { continue };
            // (A collection has several faces: its header counts them.)
            let head = data.as_bytes();
            let count = if head.starts_with(b"ttcf") { head.get(8..12).map_or(0, |n| u32::from_be_bytes(n.try_into().unwrap())) } else { 1 };
            for face in (0..count.min(256)).filter_map(|i| mgr.new_from_data(data.clone(), i)) {
                let mut names: Vec<String> = face.new_family_name_iterator().map(|n| n.string).chain([face.family_name()]).map(|n| n.to_lowercase()).collect();
                names.sort();
                names.dedup();
                given.faces.push(GivenFace { names, face });
            }
        }
    });
}

/// Whether there is any face to draw text with. Without one, text is drawn in the built-in dots (bitfont.rs).
pub fn has_faces() -> bool {
    !given().faces.is_empty() || (system() && SYSTEM.with(|m| m.count_families() > 0))
}

/// What stands for a generic family, in order. (On Linux and Android the system names them itself.)
fn stand_ins(generic: &str) -> &'static [&'static str] {
    let apple = cfg!(target_vendor = "apple");
    let windows = cfg!(windows);
    match generic {
        "serif" | "ui-serif" if apple => &["Times", "Times New Roman"],
        "serif" | "ui-serif" if windows => &["Times New Roman"],
        "serif" | "ui-serif" => &["serif", "DejaVu Serif", "Noto Serif", "Liberation Serif", "FreeSerif"],
        "sans-serif" | "ui-sans-serif" if apple => &["Helvetica", "Arial"],
        "sans-serif" | "ui-sans-serif" if windows => &["Arial"],
        "sans-serif" | "ui-sans-serif" => &["sans-serif", "Noto Sans", "DejaVu Sans", "Liberation Sans", "FreeSans"],
        "monospace" | "ui-monospace" if apple => &["Courier", "Menlo"],
        "monospace" | "ui-monospace" if windows => &["Consolas", "Courier New"],
        "monospace" | "ui-monospace" => &["monospace", "Noto Sans Mono", "DejaVu Sans Mono", "Liberation Mono", "FreeMono"],
        "cursive" if apple => &["Apple Chancery"],
        "cursive" if windows => &["Comic Sans MS"],
        "cursive" => &["cursive"],
        "fantasy" if apple => &["Papyrus"],
        "fantasy" if windows => &["Impact"],
        "fantasy" => &["fantasy"],
        "math" if apple => &["STIX Two Math"],
        "math" if windows => &["Cambria Math"],
        "system-ui" | "ui-rounded" if apple => &[".AppleSystemUIFont", "Helvetica Neue"],
        "system-ui" | "ui-rounded" if windows => &["Segoe UI"],
        "system-ui" | "ui-rounded" => &["system-ui", "Roboto", "sans-serif", "Noto Sans", "DejaVu Sans"],
        "-apple-system" | "blinkmacsystemfont" if apple => stand_ins("system-ui"),
        _ => &[],
    }
}

/// The name a family goes by on another system: text asked for in one is answered by the other.
fn other_name(family: &str) -> Option<&'static str> {
    Some(match family.to_ascii_lowercase().as_str() {
        "arial" => "Helvetica",
        "helvetica" => "Arial",
        "times" => "Times New Roman",
        "times new roman" => "Times",
        "courier" => "Courier New",
        "courier new" => "Courier",
        _ => return None,
    })
}

fn style(weight: u16, italic: bool) -> FontStyle {
    FontStyle::new(Weight::from(weight as i32), Width::NORMAL, if italic { Slant::Italic } else { Slant::Upright })
}

fn system_face(mgr: &FontMgr, family: &str, weight: u16, italic: bool) -> Option<Typeface> {
    if cfg!(target_vendor = "apple") && !family.starts_with('.') {
        // (Asked by name alone, this system answers with another family when it has not got the one.)
        let mut set = mgr.match_family(family);
        return if set.count() > 0 { set.match_style(style(weight, italic)) } else { None };
    }
    let face = mgr.match_family_style(family, style(weight, italic))?;
    Some(unsimulated(mgr, family, &face).unwrap_or(face))
}

/// The face itself, where the system answered with one it thickens or slants on its own, which also sets its letters
/// further apart. (Thickening and slanting are ours to do: see `Face::new`.)
fn unsimulated(mgr: &FontMgr, family: &str, face: &Typeface) -> Option<Typeface> {
    let table = |f: &Typeface, tag: &[u8; 4]| f.copy_table_data(u32::from_be_bytes(*tag).into());
    if !(face.is_bold() || face.is_italic()) || face.variation_design_position().is_some_and(|p| !p.is_empty()) {
        return None;
    }
    let os2 = table(face, b"OS/2")?;
    let at = |i: usize| Some(u16::from_be_bytes(os2.as_bytes().get(i..i + 2)?.try_into().ok()?));
    // usWeightClass; fsSelection: italic, oblique.
    let (weight, slanted) = (at(4)?, at(62)? & 0x201 != 0);
    if (!face.is_bold() || weight >= 600) && (!face.is_italic() || slanted) {
        return None;
    }
    let own = mgr.match_family_style(family, FontStyle::new(Weight::from(weight as i32), face.font_style().width(), if slanted { Slant::Italic } else { Slant::Upright }))?;
    // (The same file: its header has a checksum of all of it.)
    (own.is_bold() == (weight >= 600) && own.is_italic() == slanted && table(&own, b"head")?.as_bytes() == table(face, b"head")?.as_bytes()).then_some(own)
}

const WGHT: FourByteTag = Coordinate::wght;

/// The given face of `family` nearest to a weight and a slant: of the slant asked when there is one, and the weights
/// tried in the specification's order. A variable face is set to the weight.
fn given_face(faces: &[GivenFace], family: &str, weight: u16, italic: bool) -> Option<Typeface> {
    let family = family.to_lowercase();
    let want = weight as i32;
    let axis = |f: &Typeface| f.variation_design_parameters().into_iter().flatten().find(|a| a.tag == WGHT);
    let far = |f: &Typeface| {
        let has = axis(f).map_or(*f.font_style().weight(), |a| want.min(a.max as i32).max(a.min as i32));
        // Lighter first below 400, heavier first above 500, and between them the ones up to 500 first.
        let order = if want < 400 {
            (has > want) as u8
        } else if want > 500 {
            (has < want) as u8
        } else if (want..=500).contains(&has) {
            0
        } else {
            1 + (has > want) as u8
        };
        (f.is_italic() != italic, f.font_style().width() != Width::NORMAL, order, (has - want).abs())
    };
    let face = faces.iter().filter(|f| f.names.contains(&family)).map(|f| &f.face).min_by_key(|f| far(f))?;
    let Some(a) = axis(face) else { return Some(face.clone()) };
    let at = [Coordinate { axis: WGHT, value: (weight as f32).min(a.max).max(a.min) }];
    face.clone_with_arguments(&FontArguments::new().set_variation_design_position(VariationPosition { coordinates: &at })).or_else(|| Some(face.clone()))
}

/// A face at a size, with what text is shaped by.
#[derive(Clone)]
pub(crate) struct Face {
    pub font: skia_safe::Font,
    pub shaper: Rc<harfrust::Font>,
}

struct Table(Data);
impl AsRef<[u8]> for Table {
    fn as_ref(&self) -> &[u8] {
        self.0.as_bytes()
    }
}

fn shaper(face: &Typeface) -> Option<Rc<harfrust::Font>> {
    type Shapers = HashMap<skia_safe::typeface::TypefaceId, Option<Rc<harfrust::Font>>>;
    thread_local! {
        static SHAPERS: RefCell<Shapers> = RefCell::default();
    }
    let make = || {
        let tables = face.clone();
        let table: Arc<dyn Fn(harfrust::Tag) -> Option<harfrust::font::Blob> + Send + Sync> = Arc::new(move |tag| {
            let data = tables.copy_table_data(u32::from_be_bytes(tag.to_be_bytes()).into())?;
            Some(harfrust::font::Blob::Shared(Arc::new(Table(data))))
        });
        let font = harfrust::Font::new(table, 0)?;
        let at = face.variation_design_position().unwrap_or_default();
        let at = at.iter().map(|c| (harfrust::Tag::from_be_bytes((*c.axis).to_be_bytes()), c.value));
        Some(Rc::new(font.instance_builder().variations(at).build()))
    };
    SHAPERS.with_borrow_mut(|m| m.entry(face.unique_id()).or_insert_with(make).clone())
}

impl Face {
    /// `typeface` for text asked for in a size, a weight and a slant: slanted or thickened when the face itself is
    /// not. None for a file that has no tables to shape by.
    fn new(typeface: Typeface, size: f64, weight: u16, italic: bool) -> Option<Face> {
        let shaper = shaper(&typeface)?;
        let (bold, slant) = (weight >= 600 && !typeface.is_bold(), italic && !typeface.is_italic());
        let mut font = skia_safe::Font::new(typeface, size as f32);
        // (Browsers on these systems ask for the edges of the screen's sub-pixels. A canvas has none, and gets their mean,
        // which is softer than edges by the whole pixel.)
        let edging = if cfg!(any(windows, target_vendor = "apple")) { Edging::SubpixelAntiAlias } else { Edging::AntiAlias };
        font.set_subpixel(true).set_edging(edging).set_hinting(FontHinting::Slight).set_embolden(bold);
        if slant {
            font.set_skew_x(-0.25);
        }
        Some(Face { font, shaper })
    }

    fn is_emoji(&self) -> bool {
        self.font.typeface().family_name().contains("Emoji")
    }

    /// Whether every character of `cluster` has a glyph. (What only selects or joins needs none.)
    fn has(&self, cluster: &str) -> bool {
        let unseen = |c| matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{fe00}'..='\u{fe0f}' | '\u{feff}' | '\u{ad}' | '\u{e0000}'..='\u{e0fff}');
        cluster.chars().all(|c| unseen(c) || self.font.unichar_to_glyph(c as i32) != 0)
    }
}

/// Ascent, descent and line gap in px, whole as a browser rounds them.
#[derive(Clone, Copy, Debug)]
pub struct LineMetrics {
    pub ascent: f64,
    pub descent: f64,
    pub line_gap: f64,
}

/// A CSS font with the faces that answer it: one for each of its families that is installed.
pub struct Font {
    pub css: ParsedFont,
    pub(crate) faces: Vec<Face>,
    pub line: LineMetrics,
    /// The em square's part above the baseline and below it, px.
    pub em: (f64, f64),
}

/// The font for a CSS request. (One with no face at all when the machine has none: see `has_faces`.)
pub fn resolve(css: &ParsedFont) -> Rc<Font> {
    let key = css.to_css();
    let dirs = given().dirs.len();
    let hit = CACHE.with_borrow_mut(|c| {
        if c.dirs != dirs || c.fonts.len() > 512 {
            *c = Cache { dirs, ..Cache::default() };
        }
        c.fonts.get(&key).cloned()
    });
    hit.unwrap_or_else(|| {
        let font = Rc::new(Font::new(css));
        CACHE.with_borrow_mut(|c| c.fonts.insert(key, font.clone()));
        font
    })
}

impl Font {
    fn new(css: &ParsedFont) -> Font {
        let given = given();
        let mut typefaces: Vec<Typeface> = Vec::new();
        SYSTEM.with(|mgr| {
            let of_system = |name: &str| if system() { system_face(mgr, name, css.weight, css.italic) } else { None };
            let find = |name: &str| given_face(&given.faces, name, css.weight, css.italic).or_else(|| of_system(name));
            let any = |family: &str| match stand_ins(&family.to_ascii_lowercase()) {
                [] => find(family).or_else(|| find(other_name(family)?)),
                names => names.iter().find_map(|n| find(n)),
            };
            typefaces.extend(css.families.iter().filter_map(|f| any(f)));
            if typefaces.is_empty() {
                // (A browser's standard font; then whatever there is.)
                let first = || given_face(&given.faces, given.faces.first()?.names.first()?, css.weight, css.italic);
                let default = || if system() { mgr.legacy_make_typeface(None, style(css.weight, css.italic)) } else { None };
                typefaces.extend(any("serif").or_else(|| any("sans-serif")).or_else(first).or_else(default));
            }
        });
        let faces: Vec<Face> = typefaces.into_iter().filter_map(|t| Face::new(t, css.size, css.weight, css.italic)).collect();
        let (line, em) = metrics(faces.first(), css.size);
        Font { css: css.clone(), faces, line, em }
    }

    /// The face for one cluster of text (what is seen as a character): the first of the font's that has it, else the
    /// one the system gives for it, else a given one. None only when there is no face at all.
    pub(crate) fn face_for(&self, cluster: &str) -> Option<Face> {
        let emoji = is_emoji(cluster);
        if let Some(f) = self.faces.iter().find(|f| (!emoji || f.is_emoji()) && f.has(cluster)) {
            return Some(f.clone());
        }
        let key = (cluster.to_owned(), self.css.weight, self.css.italic);
        let known = CACHE.with_borrow(|c| c.fallbacks.get(&key).cloned());
        let face = known.unwrap_or_else(|| {
            let found = self.fallback(cluster, emoji);
            CACHE.with_borrow_mut(|c| {
                if c.fallbacks.len() > 8192 {
                    c.fallbacks.clear();
                }
                c.fallbacks.insert(key, found.clone());
            });
            found
        });
        // (Nothing has it: the box of the first face.)
        face.and_then(|t| Face::new(t, self.css.size, self.css.weight, self.css.italic)).or_else(|| self.faces.first().cloned())
    }

    fn fallback(&self, cluster: &str, emoji: bool) -> Option<Typeface> {
        static LOCALE: OnceLock<String> = OnceLock::new();
        let locale = LOCALE.get_or_init(|| sys_locale::get_locale().unwrap_or_else(|| "en-US".into()));
        let whole = |t: &Typeface| Face::new(t.clone(), self.css.size, 400, false).is_some_and(|f| f.has(cluster));
        let of_system = |mgr: &FontMgr| {
            if !system() {
                return None;
            }
            if emoji {
                let color = ["Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji"].iter().find_map(|n| system_face(mgr, n, 400, false)).filter(&whole);
                if color.is_some() {
                    return color;
                }
            }
            let family = self.css.families.first().map_or("", String::as_str);
            let language = if emoji { "und-Zsye" } else { locale.as_str() };
            let found = mgr.match_family_style_character(family, style(self.css.weight, self.css.italic), &[language], cluster.chars().next()? as i32);
            // (The system may answer with its emoji for a sign that is also one, as a heart; it is drawn as a letter.)
            match found.as_ref().is_some_and(|t| !emoji && t.family_name().contains("Emoji")) {
                true => ["Segoe UI Symbol", "Apple Symbols", "Zapf Dingbats", "Noto Sans Symbols", "Noto Sans Symbols 2"].iter().find_map(|n| system_face(mgr, n, self.css.weight, self.css.italic).filter(&whole)).or(found),
                false => found,
            }
        };
        SYSTEM.with(of_system).or_else(|| given().faces.iter().map(|f| &f.face).find(|t| whole(t)).cloned())
    }
}

fn metrics(face: Option<&Face>, size: f64) -> (LineMetrics, (f64, f64)) {
    let half = (size / 2.0, size / 2.0);
    let Some(face) = face else { return (LineMetrics { ascent: (size * 0.8).round(), descent: (size * 0.2).round(), line_gap: 0.0 }, half) };
    let (_, m) = face.font.metrics();
    let (mut ascent, descent) = ((-m.ascent as f64).round(), (m.descent as f64).round());
    // (Browsers on this system give its old families the line height they had there from the start.)
    if cfg!(target_os = "macos") && matches!(face.font.typeface().family_name().as_str(), "Times" | "Helvetica" | "Courier") {
        ascent += ((ascent + descent) * 0.15 + 0.5).floor();
    }
    let line = LineMetrics { ascent, descent, line_gap: (m.leading as f64).round() };
    // The typographic ascent and descent, together as large as the em.
    let os2 = face.font.typeface().copy_table_data(u32::from_be_bytes(*b"OS/2").into());
    let at = |i: usize| Some(i16::from_be_bytes(os2.as_ref()?.as_bytes().get(i..i + 2)?.try_into().ok()?) as f64);
    let (above, height) = match (at(68), at(70)) {
        (Some(a), Some(d)) => (a, a - d),
        _ => (ascent, ascent + descent),
    };
    if height <= 0.0 || above < 0.0 || above > height {
        return (line, half);
    }
    let above = (above * size / height * 64.0).round() / 64.0;
    (line, (above, size - above))
}

/// Whether a browser shows a cluster as an emoji: one that is by itself, or is made one by what follows it.
fn is_emoji(cluster: &str) -> bool {
    let mut chars = cluster.chars();
    let Some(first) = chars.next() else { return false };
    let rest = chars.as_str();
    if rest.contains('\u{fe0e}') {
        return false;
    }
    if rest.contains(['\u{fe0f}', '\u{200d}', '\u{20e3}']) {
        return first.is_emoji_char_or_emoji_component();
    }
    !first.is_ascii()
        && matches!(
            first.emoji_status(),
            EmojiStatus::EmojiPresentation
                | EmojiStatus::EmojiPresentationAndModifierBase
                | EmojiStatus::EmojiPresentationAndEmojiComponent
                | EmojiStatus::EmojiPresentationAndModifierAndEmojiComponent
        )
}

/// A parsed CSS `font` shorthand.
#[derive(Clone, Debug, PartialEq)]
pub struct ParsedFont {
    pub families: Vec<String>,
    pub weight: u16,
    pub italic: bool,
    /// px
    pub size: f64,
    pub line_height: Option<String>,
    pub small_caps: bool,
    /// font-stretch keyword other than `normal`, as written
    pub stretch: Option<String>,
    /// `oblique` (vs `italic`) — both select slanted faces
    pub oblique: bool,
}

impl Default for ParsedFont {
    /// A new canvas's: `10px sans-serif`.
    fn default() -> Self {
        ParsedFont { families: vec!["sans-serif".into()], weight: 400, italic: false, size: 10.0, line_height: None, small_caps: false, stretch: None, oblique: false }
    }
}

impl ParsedFont {
    /// Chrome's serialization of `ctx.font` (style, weight, variant, size, families).
    pub fn to_css(&self) -> String {
        crate::css::font_shorthand(self.italic, self.oblique, self.weight, self.small_caps, self.size, &self.families)
    }
}

/// Parse a CSS `font` shorthand (as accepted by `ctx.font` and the `font` property). Relative
/// sizes resolve against the canvas default (10px); keywords use Chrome's defaults (medium 16px).
pub fn parse_shorthand(css_font: &str) -> Option<ParsedFont> {
    let s = css_font.trim();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    if matches!(lower.as_str(), "inherit" | "initial" | "unset" | "revert" | "revert-layer") {
        return None;
    }
    // System font keywords (Chrome on macOS: the system font at 13px).
    if matches!(lower.as_str(), "caption" | "icon" | "menu" | "message-box" | "small-caption" | "status-bar") {
        return Some(ParsedFont { families: vec!["system-ui".into()], size: 13.0, ..ParsedFont::default() });
    }
    let mut p = ParsedFont::default();
    let mut rest = s;
    let mut seen_style = false;
    let mut seen_weight = false;
    let mut seen_variant = false;
    let mut seen_stretch = false;
    let mut normals = 0;
    loop {
        rest = rest.trim_start();
        let tok_end = rest.find(|c: char| c.is_whitespace()).unwrap_or(rest.len());
        let tok = &rest[..tok_end];
        if tok.is_empty() {
            return None;
        }
        let t = tok.to_ascii_lowercase();
        // A size token (possibly "12px/1.5") ends the prefix.
        let size_part = t.split('/').next().unwrap_or("");
        if let Some(px) = parse_font_size(size_part) {
            p.size = px;
            let mut after = &rest[tok_end..];
            if let Some(slash) = tok.find('/') {
                let lh = &tok[slash + 1..];
                if lh.is_empty() {
                    after = after.trim_start();
                    let e = after.find(|c: char| c.is_whitespace()).unwrap_or(after.len());
                    p.line_height = Some(after[..e].to_string());
                    after = &after[e..];
                } else {
                    p.line_height = Some(lh.to_string());
                }
            } else {
                let a = after.trim_start();
                if let Some(lh) = a.strip_prefix('/') {
                    let lh = lh.trim_start();
                    let e = lh.find(|c: char| c.is_whitespace()).unwrap_or(lh.len());
                    if e == 0 {
                        return None;
                    }
                    p.line_height = Some(lh[..e].to_string());
                    after = &lh[e..];
                }
            }
            p.families = parse_families(after)?;
            return Some(p);
        }
        match t.as_str() {
            "normal" => normals += 1,
            "italic" if !seen_style => {
                seen_style = true;
                p.italic = true;
            }
            "oblique" if !seen_style => {
                seen_style = true;
                p.italic = true;
                p.oblique = true;
            }
            "small-caps" if !seen_variant => {
                seen_variant = true;
                p.small_caps = true;
            }
            "bold" if !seen_weight => {
                seen_weight = true;
                p.weight = 700;
            }
            "bolder" if !seen_weight => {
                seen_weight = true;
                p.weight = 700;
            }
            "lighter" if !seen_weight => {
                seen_weight = true;
                p.weight = 100;
            }
            "ultra-condensed" | "extra-condensed" | "condensed" | "semi-condensed" | "semi-expanded" | "expanded" | "extra-expanded" | "ultra-expanded" if !seen_stretch => {
                seen_stretch = true;
                p.stretch = Some(t.clone());
            }
            _ => {
                if !seen_weight {
                    if let Ok(w) = t.parse::<f64>() {
                        if (1.0..=1000.0).contains(&w) && !t.starts_with('+') {
                            seen_weight = true;
                            p.weight = w.round() as u16;
                            rest = &rest[tok_end..];
                            continue;
                        }
                    }
                }
                return None;
            }
        }
        if normals > 4 {
            return None;
        }
        rest = &rest[tok_end..];
    }
}

fn parse_font_size(t: &str) -> Option<f64> {
    let kw = match t {
        "xx-small" => Some(9.0),
        "x-small" => Some(10.0),
        "small" => Some(13.0),
        "medium" => Some(16.0),
        "large" => Some(18.0),
        "x-large" => Some(24.0),
        "xx-large" => Some(32.0),
        "xxx-large" => Some(48.0),
        "larger" => Some(12.0),
        "smaller" => Some(8.333333),
        _ => None,
    };
    if kw.is_some() {
        return kw;
    }
    let num_end = t.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == '+' || c == 'e' || c == 'E')).unwrap_or(t.len());
    // "e" may begin a unit ("em", "ex"): back off if what follows is a letter
    let mut num_end = num_end;
    while num_end > 0 && matches!(t.as_bytes()[num_end - 1], b'e' | b'E') {
        num_end -= 1;
    }
    let (n, unit) = t.split_at(num_end);
    let v: f64 = n.parse().ok()?;
    if !v.is_finite() || v < 0.0 {
        return None;
    }
    let px = match unit {
        "px" => v,
        "pt" => v * 4.0 / 3.0,
        "pc" => v * 16.0,
        "in" => v * 96.0,
        "cm" => v * 96.0 / 2.54,
        "mm" => v * 96.0 / 25.4,
        "q" => v * 96.0 / 101.6,
        "em" | "%" if unit == "%" => v * 10.0 / 100.0,
        "em" => v * 10.0,
        "rem" => v * 16.0,
        "ex" => v * 5.0,
        "ch" => v * 5.0,
        "" if v == 0.0 => 0.0,
        _ => return None,
    };
    Some(px)
}

fn parse_families(s: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut chars = s.trim().chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        let Some(&c) = chars.peek() else { break };
        if c == '"' || c == '\'' {
            chars.next();
            let mut name = String::new();
            let mut closed = false;
            while let Some(ch) = chars.next() {
                if ch == '\\' {
                    if let Some(n) = chars.next() {
                        name.push(n);
                    }
                } else if ch == c {
                    closed = true;
                    break;
                } else {
                    name.push(ch);
                }
            }
            if !closed {
                return None;
            }
            out.push(name);
            while chars.peek().is_some_and(|c| c.is_whitespace()) {
                chars.next();
            }
            match chars.next() {
                None => break,
                Some(',') => continue,
                Some(_) => return None,
            }
        } else {
            let mut name = String::new();
            for ch in chars.by_ref() {
                if ch == ',' {
                    break;
                }
                name.push(ch);
            }
            let words: Vec<&str> = name.split_whitespace().collect();
            if words.is_empty() {
                return None;
            }
            let joined = words.join(" ");
            if !is_identifier_sequence(&joined) {
                return None;
            }
            let lower = joined.to_ascii_lowercase();
            if words.len() == 1 && (is_generic(&lower) || lower == "-webkit-body" || lower == "-webkit-standard") {
                out.push(lower);
            } else if words.len() == 1 && matches!(lower.as_str(), "inherit" | "initial" | "unset" | "default" | "revert") {
                return None;
            } else {
                out.push(joined);
            }
        }
    }
    if out.is_empty() { None } else { Some(out) }
}
