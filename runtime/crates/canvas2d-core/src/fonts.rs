//! Fonts: the CSS `font` shorthand, and the faces that answer it: a page's own font files first, then the system's,
//! found by a browser's rules (CSS Fonts Level 4, section 5).
use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};
use std::ops::RangeInclusive;
use std::cmp::Ordering;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, Mutex, OnceLock};

use skia_safe::font_arguments::{variation_position::Coordinate, VariationPosition};
use skia_safe::font_style::{Slant, Weight, Width};
use skia_safe::font_parameters::variation::Axis;
pub use skia_safe::Typeface;
use skia_safe::{font::Edging, Data, FontArguments, FontHinting, FontMgr, FontStyle, FourByteTag};
use unicode_properties::{EmojiStatus, UnicodeEmoji};

use crate::css::{is_generic, is_identifier_sequence};
use crate::families::{self, Languages};

/// How often the fonts have changed: what was found for a font holds until then.
pub(crate) fn version() -> usize {
    given().version
}

/// The fonts a page is given beside the system's, in the order they came.
struct Given {
    /// Counts the changes.
    version: usize,
    dirs: Vec<PathBuf>,
    faces: Vec<GivenFace>,
}

struct GivenFace {
    /// The family's names, lower case.
    names: Vec<String>,
    file: File,
    /// What a page said of a font it loaded itself (`add_face`); None for a file of a directory, which says it itself.
    said: Option<(u32, Descriptors)>,
}

/// A page's font is asked for when text needs it, and until it is there the families after it stand in.
enum File {
    Here(Typeface),
    Awaited,
    Failed,
}

/// What a page says of a font it loads: the descriptors of `@font-face`.
#[derive(Clone, Debug, PartialEq)]
pub struct Descriptors {
    pub family: String,
    /// The weights it is for, from the lightest.
    pub weight: (u16, u16),
    /// The widths, percent of the normal one.
    pub width: (f32, f32),
    pub italic: bool,
    /// The characters it is for (`unicode-range`); none given: all.
    pub ranges: Vec<RangeInclusive<u32>>,
}

static GIVEN: Mutex<Given> = Mutex::new(Given { version: 0, dirs: Vec::new(), faces: Vec::new() });

thread_local! {
    static SYSTEM: FontMgr = FontMgr::new();
    static CACHE: RefCell<Cache> = RefCell::default();
    /// The page's fonts that text was set in without having them (`wanted`).
    static WANTED: RefCell<BTreeSet<u32>> = const { RefCell::new(BTreeSet::new()) };
}

/// What was found before, for the fonts given then.
#[derive(Default)]
struct Cache {
    version: usize,
    fonts: HashMap<(String, String), Rc<Font>>,
    /// By what a font asks for but its size.
    others: HashMap<(String, String), Others>,
}

/// The faces for what a font's own families have not got, by cluster.
type Others = Rc<RefCell<HashMap<String, Option<Typeface>>>>;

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
    given.version += 1;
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
                given.faces.push(GivenFace { names, file: File::Here(face), said: None });
            }
        }
    });
}

/// A font of the page's, under the family it names. Its number: for `set_face`, once the file is there, and
/// `remove_face`. The later of two that say the same goes before the other.
pub fn add_face(said: Descriptors) -> u32 {
    let mut given = given();
    given.version += 1;
    let id = given.version as u32;
    given.faces.push(GivenFace { names: vec![said.family.to_lowercase()], file: File::Awaited, said: Some((id, said)) });
    id
}

/// The file of a page's font; None: it cannot be had.
pub fn set_face(id: u32, file: Option<Typeface>) {
    let mut given = given();
    given.version += 1;
    if let Some(f) = given.faces.iter_mut().find(|f| f.is(id)) {
        f.file = file.map_or(File::Failed, File::Here);
    }
}

pub fn remove_face(id: u32) {
    let mut given = given();
    given.version += 1;
    given.faces.retain(|f| !f.is(id));
}

/// Without the page's fonts: the page is gone.
pub fn remove_faces() {
    let mut given = given();
    given.version += 1;
    given.faces.retain(|f| f.said.is_none());
    WANTED.take();
}

/// The page's fonts that text has needed since this was last asked, and that are not there yet.
pub fn wanted() -> Vec<u32> {
    WANTED.take().into_iter().collect()
}

/// The page's fonts that are for `text` in the families of `css`, whether they are there or not.
pub fn faces_for(css: &ParsedFont, text: &str) -> Vec<u32> {
    let given = given();
    let of = |family: &String| nearest(&given.faces, family, css.weight, css.italic);
    let own = css.families.iter().filter(|f| !is_generic(f)).flat_map(of).filter_map(|f| f.said.as_ref());
    own.filter(|(_, d)| text.chars().any(|c| covers(&d.ranges, c))).map(|(id, _)| *id).collect()
}

/// The font of the system's a page asks for by its own name (`local()`), the family's or the face's.
pub fn local(name: &str) -> Option<Typeface> {
    system().then(|| SYSTEM.with(|mgr| system_face(mgr, name, 400, false))).flatten()
}

impl GivenFace {
    fn is(&self, id: u32) -> bool {
        self.said.as_ref().is_some_and(|(of, _)| *of == id)
    }
    fn typeface(&self) -> Option<&Typeface> {
        match &self.file {
            File::Here(t) => Some(t),
            _ => None,
        }
    }
}

fn covers(ranges: &[RangeInclusive<u32>], c: char) -> bool {
    ranges.is_empty() || ranges.iter().any(|r| r.contains(&(c as u32)))
}

/// A font from its file: TrueType, OpenType, WOFF or WOFF2. (On any thread.)
pub fn typeface(data: &[u8]) -> Option<Typeface> {
    let plain = match data.get(..4)? {
        b"wOFF" => Some(wuff::decompress_woff1(data).ok()?),
        b"wOF2" => Some(wuff::decompress_woff2(data).ok()?),
        _ => None,
    };
    SYSTEM.with(|mgr| mgr.new_from_data(Data::new_copy(plain.as_deref().unwrap_or(data)), 0))
}

/// Whether there is any face to draw text with. Without one, text is drawn in the built-in dots (bitfont.rs).
pub fn has_faces() -> bool {
    !given().faces.is_empty() || (system() && SYSTEM.with(|m| m.count_families() > 0))
}

/// The system's languages, in the user's order.
fn system_languages() -> &'static [String] {
    static LANGUAGES: OnceLock<Vec<String>> = OnceLock::new();
    LANGUAGES.get_or_init(|| sys_locale::get_locales().collect())
}

/// The name a family goes by on another system: text asked for in one is answered by the other.
fn other_name(family: &str) -> Option<&'static str> {
    Some(match family.to_ascii_lowercase().as_str() {
        // (Fonts of dots, which are not drawn with.)
        "ms sans serif" if cfg!(windows) => "Microsoft Sans Serif",
        "ms serif" if cfg!(windows) => "Times New Roman",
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
    let asked = style(weight, italic);
    match face_of(mgr, family, asked) {
        None if cfg!(windows) => of_face_name(family, asked).and_then(|(family, style)| face_of(mgr, &family, style)),
        face => face,
    }
}

fn face_of(mgr: &FontMgr, family: &str, style: FontStyle) -> Option<Typeface> {
    if cfg!(target_vendor = "apple") && !family.starts_with('.') {
        // (Asked by name alone, this system answers with another family when it has not got the one.)
        let mut set = is_installed(family).then(|| mgr.match_family(family))?;
        return if set.count() > 0 { set.match_style(style) } else { None };
    }
    let face = mgr.match_family_style(family, style)?;
    Some(unsimulated(mgr, family, &face).unwrap_or(face))
}

/// Whether an Apple system has a family, by any of its names. Asked for the faces of one it can download, it offers that
/// to the user and does not answer until they have said; a collection is only of the fonts that are there.
#[cfg(target_vendor = "apple")]
fn is_installed(family: &str) -> bool {
    use objc2_core_foundation::{CFArray, CFDictionary, CFString};
    use objc2_core_text::{kCTFontFamilyNameAttribute, CTFontCollection, CTFontDescriptor};
    // SAFETY: a constant of the system's.
    let key = unsafe { kCTFontFamilyNameAttribute };
    let named = CFDictionary::from_slices(&[key], &[&*CFString::from_str(family)]);
    // SAFETY: the name is a string, as its key wants it, and the array is of descriptors.
    let found = unsafe {
        let asked = CTFontDescriptor::with_attributes(named.as_opaque());
        CTFontCollection::with_font_descriptors(Some(CFArray::from_retained_objects(&[asked]).as_opaque()), None).matching_font_descriptors()
    };
    found.is_some_and(|f| !f.is_empty())
}
#[cfg(not(target_vendor = "apple"))]
fn is_installed(_: &str) -> bool {
    true
}

/// The family and the style a name stands for that is of one face of a family (`Arial Black`): Windows has it under the
/// family's.
fn of_face_name(name: &str, asked: FontStyle) -> Option<(String, FontStyle)> {
    let (family, last) = name.rsplit_once(' ')?;
    let weight = match last.to_ascii_lowercase().as_str() {
        "thin" => Weight::THIN,
        "extralight" | "ultralight" => Weight::EXTRA_LIGHT,
        "light" => Weight::LIGHT,
        "regular" => Weight::NORMAL,
        "medium" => Weight::MEDIUM,
        "demibold" | "semibold" => Weight::SEMI_BOLD,
        "extrabold" | "ultrabold" => Weight::EXTRA_BOLD,
        "black" | "heavy" => Weight::BLACK,
        width => {
            let width = match width {
                "ultracondensed" => Width::ULTRA_CONDENSED,
                "extracondensed" => Width::EXTRA_CONDENSED,
                "condensed" | "narrow" => Width::CONDENSED,
                "semicondensed" => Width::SEMI_CONDENSED,
                "semiexpanded" => Width::SEMI_EXPANDED,
                "expanded" => Width::EXPANDED,
                "extraexpanded" => Width::EXTRA_EXPANDED,
                "ultraexpanded" => Width::ULTRA_EXPANDED,
                _ => return None,
            };
            return Some((family.to_owned(), FontStyle::new(asked.weight(), width, asked.slant())));
        }
    };
    Some((family.to_owned(), FontStyle::new(weight, asked.width(), asked.slant())))
}

/// The family Windows writes its menus in, which is what `system-ui` is there.
#[cfg(windows)]
fn of_menus() -> Option<String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, NONCLIENTMETRICSW, SPI_GETNONCLIENTMETRICS};
    let size = std::mem::size_of::<NONCLIENTMETRICSW>() as u32;
    // SAFETY: a structure of numbers, whose size the call is told and which outlives it.
    let mut metrics: NONCLIENTMETRICSW = unsafe { std::mem::zeroed() };
    metrics.cbSize = size;
    if unsafe { SystemParametersInfoW(SPI_GETNONCLIENTMETRICS, size, (&raw mut metrics).cast(), 0) } == 0 {
        return None;
    }
    let name = metrics.lfMenuFont.lfFaceName;
    let end = name.iter().position(|c| *c == 0).unwrap_or(name.len());
    Some(String::from_utf16_lossy(&name[..end]))
}
#[cfg(not(windows))]
fn of_menus() -> Option<String> {
    None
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

/// The weight a face draws for one asked, whether it is slanted, and its width.
fn traits(f: &GivenFace, weight: i32) -> (i32, bool, (f32, f32)) {
    if let Some((_, d)) = &f.said {
        return (weight.clamp(d.weight.0 as i32, d.weight.1.max(d.weight.0) as i32), d.italic, d.width);
    }
    let Some(t) = f.typeface() else { return (weight, false, (100.0, 100.0)) };
    let own = axis(t).map_or(*t.font_style().weight(), |a| weight.min(a.max as i32).max(a.min as i32));
    // (Percent of the normal width, by OS/2's classes.)
    let width = [50.0, 62.5, 75.0, 87.5, 100.0, 112.5, 125.0, 150.0, 200.0][(*t.font_style().width() - 1).clamp(0, 8) as usize];
    (own, t.is_italic(), (width, width))
}

fn axis(face: &Typeface) -> Option<Axis> {
    face.variation_design_parameters().into_iter().flatten().find(|a| a.tag == WGHT)
}

/// The given faces of `family` nearest to a weight and a slant, in the specification's order: the normal width's, or
/// the nearest to it; of the slant asked when there are any; and the weights as it tries them. Several only where a
/// page has a family in parts, each for its own characters; the last given first.
fn nearest<'a>(faces: &'a [GivenFace], family: &str, weight: u16, italic: bool) -> Vec<&'a GivenFace> {
    let family = family.to_lowercase();
    let of_family = || faces.iter().filter(|f| f.names.contains(&family));
    // (A page's own hide a directory's of the same name.)
    let own = of_family().any(|f| f.said.is_some());
    let want = weight as i32;
    let far = |f: &GivenFace| {
        let (has, slanted, width) = traits(f, want);
        let wide = if width.0 > 100.0 { (1, width.0) } else { (0, 100.0 - width.1.min(100.0)) };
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
        (wide, slanted != italic, order, (has - want).abs())
    };
    let mut found: Vec<&GivenFace> = Vec::new();
    for f in of_family().filter(|f| f.said.is_some() == own) {
        match found.first().map(|best| far(f).partial_cmp(&far(best)).unwrap_or(Ordering::Equal)) {
            Some(Ordering::Greater) => {}
            // (Parts of one family say the same of themselves.)
            Some(Ordering::Equal) => {
                if own && found[0].said.as_ref().zip(f.said.as_ref()).is_some_and(|((_, a), (_, b))| (a.weight, a.width) == (b.weight, b.width)) {
                    found.push(f);
                }
            }
            _ => found = vec![f],
        }
    }
    found.reverse();
    found
}

/// What the given faces draw of `family`; None when there is none for it, and the system may have it.
fn given_faces(faces: &[GivenFace], family: &str, weight: u16, italic: bool) -> Option<Vec<Listed>> {
    let mut found = nearest(faces, family, weight, italic);
    found.retain(|f| !matches!(f.file, File::Failed));
    if found.is_empty() {
        return None;
    }
    let listed = |f: &GivenFace| {
        let (has, slanted, _) = traits(f, weight as i32);
        let ranges = f.said.as_ref().map(|(_, d)| &d.ranges).filter(|r| !r.is_empty()).map(|r| r.clone().into());
        let Some(face) = f.typeface() else {
            return Listed { file: Err(f.said.as_ref().map_or(0, |(id, _)| *id)), bold: false, slant: false, ranges, generic: false };
        };
        let set = axis(face).and_then(|a| {
            let at = [Coordinate { axis: WGHT, value: (has as f32).min(a.max).max(a.min) }];
            face.clone_with_arguments(&FontArguments::new().set_variation_design_position(VariationPosition { coordinates: &at }))
        });
        let typeface = set.unwrap_or_else(|| face.clone());
        // (Of its own files a page has said how heavy and how slanted they are.)
        let (bold, slant) = match &f.said {
            Some(_) => (weight >= 600 && has < 600, italic && !slanted),
            None => lacks(&typeface, weight, italic),
        };
        Listed { file: Ok(typeface), bold, slant, ranges, generic: false }
    };
    Some(found.into_iter().map(listed).collect())
}

/// Whether a face has to be thickened, and slanted, for a weight and a slant. (Browsers have another rule for a face too
/// light on each system.)
fn lacks(face: &Typeface, weight: u16, italic: bool) -> (bool, bool) {
    let light = if cfg!(windows) {
        weight >= 600 && !face.is_bold()
    } else if cfg!(target_vendor = "apple") {
        weight > 500 && !face.is_bold()
    } else {
        weight as i32 > 200 + *face.font_style().weight()
    };
    (light, italic && !face.is_italic())
}

/// A face that answers one of a font's families, before it has a size.
struct Listed {
    /// Or the number of the page's font that is not there yet.
    file: Result<Typeface, u32>,
    bold: bool,
    slant: bool,
    ranges: Option<Rc<[RangeInclusive<u32>]>>,
    generic: bool,
}

/// One of a font's faces, and what it draws of the text.
pub(crate) struct FontFace {
    /// Or the number of the page's font that is not there yet.
    face: Result<Face, u32>,
    /// The characters it is for; None: all.
    ranges: Option<Rc<[RangeInclusive<u32>]>>,
    /// It stands for a generic family: what characters of private use look like is not its to say.
    generic: bool,
}

impl FontFace {
    fn is_for(&self, c: char) -> bool {
        self.ranges.as_ref().is_none_or(|r| covers(r, c)) && !(self.generic && is_private(c))
    }
}

fn is_private(c: char) -> bool {
    matches!(c, '\u{e000}'..='\u{f8ff}' | '\u{f0000}'..='\u{10ffff}')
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
        let (bold, slant) = lacks(&typeface, weight, italic);
        Face::made(typeface, size, bold, slant)
    }

    fn made(typeface: Typeface, size: f64, bold: bool, slant: bool) -> Option<Face> {
        let shaper = shaper(&typeface)?;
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

/// A CSS font with the faces that answer it: those of its families there are, and the browser's standard font.
pub struct Font {
    pub css: ParsedFont,
    pub(crate) faces: Vec<FontFace>,
    pub line: LineMetrics,
    /// The em square's part above the baseline and below it, px.
    pub em: (f64, f64),
    languages: Languages,
    others: Others,
}

/// The font for a CSS request, for text in `lang` (of the page or the canvas; empty: it says none). (One with no face
/// at all when the machine has none: see `has_faces`.)
pub fn resolve(css: &ParsedFont, lang: &str) -> Rc<Font> {
    let key = (css.to_css(), lang.to_owned());
    let version = given().version;
    let hit = CACHE.with_borrow_mut(|c| {
        if c.version != version || c.fonts.len() > 512 {
            *c = Cache { version, ..Cache::default() };
        }
        c.fonts.get(&key).cloned()
    });
    hit.unwrap_or_else(|| {
        let others = CACHE.with_borrow_mut(|c| c.others.entry((ParsedFont { size: 0.0, ..css.clone() }.to_css(), lang.to_owned())).or_default().clone());
        let font = Rc::new(Font::new(css, Languages::new(lang, system_languages()), others));
        CACHE.with_borrow_mut(|c| c.fonts.insert(key, font.clone()));
        font
    })
}

/// The families `text` is drawn with for a system in `system` languages, a cluster at a time. (To hold them to a
/// browser's.)
#[doc(hidden)]
pub fn chosen(css: &ParsedFont, lang: &str, system: &[&str], text: &str) -> Vec<(String, String)> {
    let font = Font::new(css, Languages::new(lang, system), Others::default());
    let names = |f: Face| (f.font.typeface().family_name(), f.font.typeface().post_script_name().unwrap_or_default());
    unicode_segmentation::UnicodeSegmentation::graphemes(text, true).filter_map(|c| font.face_for(c)).map(names).collect()
}

impl Font {
    fn new(css: &ParsedFont, languages: Languages, others: Others) -> Font {
        let given = given();
        let (weight, italic) = (css.weight, css.italic);
        let mut listed: Vec<Listed> = Vec::new();
        SYSTEM.with(|mgr| {
            let of_system = |typeface: Typeface, generic| {
                let (bold, slant) = lacks(&typeface, weight, italic);
                vec![Listed { file: Ok(typeface), bold, slant, ranges: None, generic }]
            };
            let find = |name: &str, generic| {
                let system = || system().then(|| system_face(mgr, name, weight, italic)).flatten();
                given_faces(&given.faces, name, weight, italic).unwrap_or_else(|| system().map(|t| of_system(t, generic)).unwrap_or_default())
            };
            let named = |name: &str, generic| {
                let faces = find(name, generic);
                if faces.is_empty() { other_name(name).map(|n| find(n, generic)).unwrap_or_default() } else { faces }
            };
            // (One of the system's settings, which no list has.)
            let default = || if system() { mgr.legacy_make_typeface(None, style(weight, italic)) } else { None };
            let any = |family: &str| {
                let lower = family.to_ascii_lowercase();
                if lower == "system-ui" && cfg!(any(windows, target_os = "android")) {
                    let menus = of_menus().filter(|_| system()).and_then(|n| system_face(mgr, &n, weight, italic));
                    return menus.or_else(default).map(|t| of_system(t, true)).unwrap_or_default();
                }
                if let Some(t) = of_language(mgr, &lower, &languages).and_then(|n| system_face(mgr, &n, weight, italic)) {
                    return of_system(t, true);
                }
                match families::generic(&lower, &languages) {
                    [] => named(family, false),
                    names => names.iter().map(|n| named(n, true)).find(|f| !f.is_empty()).unwrap_or_default(),
                }
            };
            for family in css.families.iter().map(String::as_str).chain(["standard"]) {
                listed.extend(any(family));
            }
            let none = |listed: &[Listed]| listed.iter().all(|l| l.file.is_err());
            if none(&listed) {
                listed.extend(any("sans-serif"));
            }
            if none(&listed) {
                let there = || given.faces.iter().find(|f| f.typeface().is_some());
                let first = || given_faces(&given.faces, there()?.names.first()?, weight, italic);
                listed.extend(first().or_else(|| default().map(|t| of_system(t, true))).unwrap_or_default());
            }
        });
        let made = |l: Listed| {
            let face = match l.file {
                Ok(t) => Ok(Face::made(t, css.size, l.bold, l.slant)?),
                Err(id) => Err(id),
            };
            Some(FontFace { face, ranges: l.ranges, generic: l.generic })
        };
        let faces: Vec<FontFace> = listed.into_iter().filter_map(made).collect();
        // (The font's measures are those of the face for a space.)
        let there = || faces.iter().filter(|f| f.face.is_ok());
        let first = there().find(|f| f.is_for(' ')).or(there().next()).and_then(|f| f.face.as_ref().ok());
        let (line, em) = metrics(first, css.size);
        Font { css: css.clone(), faces, line, em, languages, others }
    }

    /// The face for one cluster of text (what is seen as a character): the first of the font's that has it, else the
    /// one the system gives for it, else a given one. None only when there is no face at all.
    pub(crate) fn face_for(&self, cluster: &str) -> Option<Face> {
        let emoji = is_emoji(cluster);
        let first = cluster.chars().next()?;
        for f in self.faces.iter().filter(|f| f.is_for(first)) {
            match &f.face {
                Ok(face) if (!emoji || face.is_emoji()) && face.has(cluster) => return Some(face.clone()),
                Ok(_) => {}
                Err(id) => _ = WANTED.with_borrow_mut(|w| w.insert(*id)),
            }
        }
        let known = self.others.borrow().get(cluster).cloned();
        let face = known.unwrap_or_else(|| {
            let found = if is_private(first) { None } else { self.fallback(cluster, emoji) };
            let mut others = self.others.borrow_mut();
            if others.len() > 8192 {
                others.clear();
            }
            others.insert(cluster.to_owned(), found.clone());
            found
        });
        // (Nothing has it: the box of the first face.)
        face.and_then(|t| Face::new(t, self.css.size, self.css.weight, self.css.italic)).or_else(|| self.first().cloned())
    }

    /// The first of the font's own faces that is there. None: the machine has no font at all.
    pub(crate) fn first(&self) -> Option<&Face> {
        self.faces.iter().find_map(|f| f.face.as_ref().ok())
    }

    fn fallback(&self, cluster: &str, emoji: bool) -> Option<Typeface> {
        let whole = |t: &Typeface| Face::new(t.clone(), self.css.size, 400, false).is_some_and(|f| f.has(cluster));
        // (A mark tells less of the fonts that have it than the letter it is on.)
        let sign = cluster.chars().find(|c| families::has_script(*c)).or(cluster.chars().next())?;
        let last_generic = self.css.families.iter().rev().find(|f| is_generic(f)).map(String::as_str);
        let of_system = |mgr: &FontMgr| {
            if !system() {
                return None;
            }
            let face = |name: &str| system_face(mgr, name, self.css.weight, self.css.italic);
            if emoji {
                let color = ["Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji"].iter().find_map(|n| system_face(mgr, n, 400, false)).filter(&whole);
                if color.is_some() {
                    return color;
                }
            }
            let asked = self.css.families.first().map_or("", String::as_str);
            if cfg!(windows) && !emoji {
                // (The family's upright, regular face can have more characters than its others.)
                let plain = if self.css.italic || self.css.weight >= 600 { system_face(mgr, asked, 400, false).filter(&whole) } else { None };
                let tried = families::tried_on_windows(sign, last_generic == Some("monospace"), &self.languages);
                let known = plain.or_else(|| tried.first.iter().find_map(|n| face(n)).filter(&whole)).or_else(|| tried.wide.iter().filter_map(|n| face(n)).find(&whole));
                if known.is_some() {
                    return known;
                }
            }
            // (What the system's answer is to stand beside: on Apple's the font that is there, on Android serifs or none.)
            let beside = if cfg!(target_vendor = "apple") {
                self.first().map_or(String::new(), |f| f.font.typeface().family_name())
            } else if cfg!(target_os = "android") {
                last_generic.filter(|g| *g == "serif").unwrap_or_default().to_owned()
            } else if cfg!(windows) {
                asked.to_owned()
            } else {
                String::new()
            };
            let ask = |language: &str| mgr.match_family_style_character(&beside, style(self.css.weight, self.css.italic), &[language], sign as i32);
            if emoji {
                return ask("und-Zsye");
            }
            let found = ask(&self.languages.for_system(sign));
            // (The system may answer with its emoji for a sign that is also one, as a heart; it is drawn as a letter.)
            match found.as_ref().is_some_and(|t| t.family_name().contains("Emoji")) {
                true => ["Apple Symbols", "Zapf Dingbats", "Noto Sans Symbols", "Noto Sans Symbols 2"].iter().find_map(|n| face(n).filter(&whole)).or_else(|| ask("und-Zsym")).or(found),
                false => found,
            }
        };
        SYSTEM.with(of_system).or_else(|| given().faces.iter().filter(|f| f.said.is_none()).filter_map(GivenFace::typeface).find(|t| whole(t)).cloned())
    }
}

/// On Android, which has one family for each generic name, a page in Chinese, Japanese or Korean gets its language's
/// font for all of them but `monospace`.
fn of_language(mgr: &FontMgr, generic: &str, languages: &Languages) -> Option<String> {
    use families::Writing::*;
    if !cfg!(target_os = "android") || !system() || !matches!(generic, "standard" | "serif" | "sans-serif" | "cursive" | "fantasy") {
        return None;
    }
    let page = languages.page.as_ref()?;
    let common = match page.writing {
        Hans | Hant | Japanese => '\u{4e00}',
        Korean => '\u{ac00}',
        Nastaliq => '\u{6cc}',
        _ => return None,
    };
    mgr.match_family_style_character("", FontStyle::normal(), &[&page.for_system()], common as i32).map(|t| t.family_name())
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
