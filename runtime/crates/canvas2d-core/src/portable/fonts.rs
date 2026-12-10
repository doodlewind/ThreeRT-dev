//! Pure-Rust font management and CSS `font` shorthand parsing over `cosmic-text` (`fontdb`).
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use cosmic_text::{Family, FontSystem, Style, Weight};

static FONT_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
static FONT_SYSTEM: OnceLock<Mutex<FontSystem>> = OnceLock::new();
static LOADED_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Directory of bundled `.ttf`/`.otf`/`.ttc` faces (`<bundle>/fonts`).
pub fn set_dir(dir: PathBuf) {
    *FONT_DIR.lock().unwrap_or_else(|e| e.into_inner()) = Some(dir);
    register();
}

/// Ensure bundled fonts (if configured) are loaded into the shared `FontSystem`.
pub fn register() {
    let dir = FONT_DIR.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let Some(dir) = dir else { return };
    let mut loaded = LOADED_DIR.lock().unwrap_or_else(|e| e.into_inner());
    if loaded.as_ref() == Some(&dir) {
        return;
    }
    with_font_system(|fs| {
        if dir.is_dir() {
            fs.db_mut().load_fonts_dir(&dir);
        }
    });
    *loaded = Some(dir);
}

/// Whether there is any face to draw text with (the system's, a bundled one, one of a directory given with
/// `add_dir`). Without one, text is drawn in the built-in dots (bitfont.rs).
pub fn has_faces() -> bool {
    with_font_system(|fs| fs.db().faces().next().is_some())
}

/// The fonts of `dir` (`.ttf`, `.otf`, `.ttc`) beside the ones there are: text can then ask for their families by
/// name, and a generic family may be answered by one of them. Once a directory.
pub fn add_dir(dir: &std::path::Path) {
    static ADDED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    let mut added = ADDED.lock().unwrap_or_else(|e| e.into_inner());
    if !added.iter().any(|d| d == dir) {
        added.push(dir.to_path_buf());
        with_font_system(|fs| fs.db_mut().load_fonts_dir(dir));
    }
}

pub fn with_font_system<R>(f: impl FnOnce(&mut FontSystem) -> R) -> R {
    // (THREERT_C2D_NO_SYSTEM_FONTS: the machine's own fonts are not looked for, as on a render node that has none.
    // What `add_dir` and the bundle's directory give is all there is.)
    let lock = FONT_SYSTEM.get_or_init(|| {
        Mutex::new(if std::env::var_os("THREERT_C2D_NO_SYSTEM_FONTS").is_some() {
            FontSystem::new_with_locale_and_db("en-US".into(), cosmic_text::fontdb::Database::new())
        } else {
            FontSystem::new()
        })
    });
    let mut fs = lock.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut fs)
}

#[derive(Clone, Debug)]
pub struct ParsedFont {
    pub families: Vec<String>,
    pub weight: u16,
    pub italic: bool,
    pub size: f64,
    pub line_height: Option<f64>,
    pub small_caps: bool,
    pub stretch: Option<String>,
    pub oblique: bool,
}

impl Default for ParsedFont {
    fn default() -> Self {
        Self {
            families: vec!["sans-serif".into()],
            weight: 400,
            italic: false,
            size: 10.0,
            line_height: None,
            small_caps: false,
            stretch: None,
            oblique: false,
        }
    }
}

impl ParsedFont {
    pub fn to_css(&self) -> String {
        // (The same text as the other backend's: a font set on a canvas reads back alike on every platform. An
        // oblique is kept as such here; there it is `italic` with `oblique` beside it.)
        crate::css::font_shorthand(self.italic || self.oblique, self.oblique, self.weight, self.small_caps, self.size, &self.families)
    }

    pub fn cosmic_weight(&self) -> Weight {
        Weight(self.weight.clamp(100, 900))
    }

    pub fn cosmic_style(&self) -> Style {
        if self.italic {
            Style::Italic
        } else if self.oblique {
            Style::Oblique
        } else {
            Style::Normal
        }
    }
}

/// The face a font request is shaped with: a family that is installed, in a style, a weight and a width it has.
///
/// The shaper takes its first font from the faces whose style and width equal the request's, and of the family
/// asked for only one of the very weight; with none (an italic asked of a machine without italic faces, a generic
/// family whose default is not installed and whose fallbacks are not either) it panics, and a release build's panic
/// ends the process. A request is therefore turned into one it can always answer.
#[derive(Clone, Debug, PartialEq)]
pub struct Face {
    pub family: String,
    pub weight: Weight,
    pub style: Style,
    pub stretch: cosmic_text::Stretch,
}

impl Face {
    pub fn attrs(&self) -> cosmic_text::Attrs<'_> {
        cosmic_text::Attrs::new().family(Family::Name(&self.family)).weight(self.weight).style(self.style).stretch(self.stretch)
    }
}

/// Generic families by the installed families that stand for them, in order: the shaper's own default and
/// fallbacks first (so text looks as it did where it drew at all), then what a desktop commonly has.
const SANS: &[&str] = &["Fira Sans", "Noto Sans", "DejaVu Sans", "FreeSans", "Liberation Sans", "Arial", "Segoe UI", "Helvetica", "Roboto", "Ubuntu", "Cantarell", "Open Sans"];
const SERIF: &[&str] = &["DejaVu Serif", "Noto Serif", "Liberation Serif", "Times New Roman", "FreeSerif", "Georgia"];
const MONO: &[&str] = &["Fira Mono", "Noto Sans Mono", "DejaVu Sans Mono", "FreeMono", "Liberation Mono", "Courier New", "Consolas", "Menlo"];

/// The face for `p`: the first of its families that is installed (a generic one: the first installed family that
/// stands for it), else any installed family; in the style asked when the family has it (italic: an oblique will do),
/// at the weight nearest the one asked. None when no face is installed at all.
pub fn pick_face(fs: &FontSystem, p: &ParsedFont) -> Option<Face> {
    let db = fs.db();
    let installed = |name: &str| db.faces().find_map(|f| f.families.iter().find(|(fam, _)| fam.eq_ignore_ascii_case(name)).map(|(fam, _)| fam.clone()));
    let mut family = None;
    for raw in &p.families {
        let name = raw.trim().trim_matches('"').trim_matches('\'');
        let stand_ins: &[&[&str]] = match name.to_ascii_lowercase().as_str() {
            "" => continue,
            "serif" | "ui-serif" => &[SERIF, SANS],
            "monospace" | "ui-monospace" => &[MONO, SANS],
            "sans-serif" | "system-ui" | "-apple-system" | "blinkmacsystemfont" | "ui-sans-serif" | "cursive" | "fantasy" => &[SANS],
            _ => {
                family = installed(name);
                if family.is_some() {
                    break;
                }
                continue;
            }
        };
        family = stand_ins.iter().flat_map(|l| l.iter()).find_map(|n| installed(n));
        if family.is_some() {
            break;
        }
    }
    // (No family of the list, or none that stands for its generic one: a sans-serif stand-in, then whatever is there.)
    let family = family.or_else(|| SANS.iter().find_map(|n| installed(n))).or_else(|| db.faces().find_map(|f| f.families.first().map(|(fam, _)| fam.clone())))?;
    let want = p.cosmic_style();
    let style_rank = |s: Style| match (want, s) {
        (a, b) if a == b => 0,
        (Style::Italic, Style::Oblique) | (Style::Oblique, Style::Italic) => 1,
        (_, Style::Normal) => 2,
        _ => 3,
    };
    let weight = p.weight.clamp(100, 900);
    db.faces()
        .filter(|f| f.families.iter().any(|(fam, _)| *fam == family))
        .min_by_key(|f| (f.stretch != cosmic_text::Stretch::Normal, style_rank(f.style), f.weight.0.abs_diff(weight)))
        .map(|f| Face { family: family.clone(), weight: f.weight, style: f.style, stretch: f.stretch })
}

fn parse_size(tok: &str) -> Option<(f64, Option<f64>)> {
    let (sz_s, lh_s) = match tok.split_once('/') {
        Some((a, b)) => (a, Some(b)),
        None => (tok, None),
    };
    let lower = sz_s.to_ascii_lowercase();
    let px = if let Some(v) = lower.strip_suffix("px") {
        v.parse::<f64>().ok()?
    } else if let Some(v) = lower.strip_suffix("pt") {
        v.parse::<f64>().ok()? * (4.0 / 3.0)
    } else if let Some(v) = lower.strip_suffix("em").or_else(|| lower.strip_suffix("rem")) {
        v.parse::<f64>().ok()? * 16.0
    } else if let Some(v) = lower.strip_suffix('%') {
        v.parse::<f64>().ok()? * 0.16
    } else {
        return None;
    };
    if !px.is_finite() || px <= 0.0 {
        return None;
    }
    let lh = lh_s.and_then(|s| {
        let l = s.to_ascii_lowercase();
        if let Some(v) = l.strip_suffix("px") {
            v.parse::<f64>().ok()
        } else {
            l.parse::<f64>().ok().map(|m| m * px)
        }
    });
    Some((px, lh))
}

/// Parse a CSS `font` shorthand (`[style] [variant] [weight] <size>[/<line-height>] <family-list>`).
pub fn parse_shorthand(css: &str) -> Option<ParsedFont> {
    let s = css.trim();
    if s.is_empty() {
        return None;
    }
    let mut weight = 400u16;
    let mut italic = false;
    let mut oblique = false;
    let mut small_caps = false;

    let mut rest = s;
    let (size, line_height) = loop {
        let trimmed = rest.trim_start();
        if trimmed.is_empty() {
            return None;
        }
        let end = trimmed.find(|c: char| c.is_ascii_whitespace()).unwrap_or(trimmed.len());
        let tok = &trimmed[..end];
        rest = &trimmed[end..];
        if let Some(sz) = parse_size(tok) {
            break sz;
        }
        match tok.to_ascii_lowercase().as_str() {
            "italic" => italic = true,
            "oblique" => oblique = true,
            "normal" => {}
            "small-caps" => small_caps = true,
            "bold" | "bolder" => weight = 700,
            "lighter" => weight = 300,
            other => {
                if let Ok(w) = other.parse::<u16>() {
                    if (1..=1000).contains(&w) {
                        weight = w;
                        continue;
                    }
                }
                return None;
            }
        }
    };

    let fam_str = rest.trim();
    if fam_str.is_empty() {
        return None;
    }
    let families: Vec<String> = fam_str
        .split(',')
        .map(|f| f.trim().trim_matches('"').trim_matches('\'').to_string())
        .filter(|f| !f.is_empty())
        .collect();
    if families.is_empty() {
        return None;
    }
    Some(ParsedFont { families, weight, italic, size, line_height, small_caps, stretch: None, oblique })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn families() {
        let p = parse_shorthand("700 16px \"Nunito\", sans-serif").unwrap();
        assert_eq!(p.weight, 700);
        assert_eq!(p.size, 16.0);
        assert_eq!(p.families, vec!["Nunito", "sans-serif"]);
        assert!(parse_shorthand("not a font").is_none());
    }
    #[test]
    fn set_dir_does_not_deadlock() {
        set_dir(std::env::temp_dir());
        register();
    }
}
