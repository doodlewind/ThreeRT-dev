//! A line of text turned into glyphs: its runs of one direction, one script and one face, each shaped whole, in the
//! order they are seen.
use harfrust::{Advances, Buffer, Direction, Feature, FontFuncs, ShapeOptions, ShaperFont, Tag};
use skia_safe::{GlyphId, PathBuilder, Point, Rect};
use unicode_bidi::{BidiInfo, Level};
use unicode_script::{Script, UnicodeScript};
use unicode_segmentation::UnicodeSegmentation;

use crate::bitfont;
use crate::fonts::{Face, Font};

/// What a canvas sets text by beside its font.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Setting {
    pub rtl: bool,
    /// px after every character, and more after every space.
    pub letter: f64,
    pub word: f64,
    pub kerning: bool,
}

pub(crate) struct Run {
    pub font: skia_safe::Font,
    pub glyphs: Vec<GlyphId>,
    /// From the line's left end, on its baseline.
    pub at: Vec<Point>,
}

pub(crate) struct Line {
    pub runs: Vec<Run>,
    /// The line in dots, on a machine without fonts.
    pub dots: Option<skia_safe::Path>,
    pub width: f64,
}

/// The advances the glyphs are drawn with (a thickened face's are wider than its file says).
struct Drawn<'a> {
    font: &'a skia_safe::Font,
    unit: f32,
}

impl FontFuncs for Drawn<'_> {
    fn glyph_h_advance(&self, _: &ShaperFont, glyph: harfrust::GlyphId) -> i32 {
        let mut w = [0.0];
        self.font.get_widths(&[glyph.to_u32() as GlyphId], &mut w);
        (w[0] * self.unit).round() as i32
    }
    fn glyph_h_advances(&self, _: &ShaperFont, advances: Advances<'_>) {
        let (glyphs, out): (Vec<GlyphId>, Vec<&mut i32>) = advances.into_iter().map(|(g, a)| (g.to_u32() as GlyphId, a)).unzip();
        let mut w = vec![0.0; glyphs.len()];
        self.font.get_widths(&glyphs, &mut w);
        for (a, w) in out.into_iter().zip(w) {
            *a = (w * self.unit).round() as i32;
        }
    }
}

/// A stretch of text in one face and one script, `start` bytes into the line.
struct Part {
    face: Face,
    script: Script,
    start: usize,
    end: usize,
}

/// `text` cut where the face or the script changes, and at each space: browsers shape word by word, and what a font
/// says of a letter beside a space (kerning, mostly) does not count. (What belongs to every script, as digits do, goes
/// with what stands before it.)
fn parts(font: &Font, text: &str, start: usize) -> Vec<Part> {
    let mut parts: Vec<Part> = Vec::new();
    let mut after_space = false;
    for (i, cluster) in text.grapheme_indices(true) {
        let Some(face) = font.face_for(cluster) else { continue };
        let script = cluster.chars().map(|c| c.script()).find(|s| !matches!(s, Script::Common | Script::Inherited)).unwrap_or(Script::Common);
        let end = start + i + cluster.len();
        let space = cluster == " ";
        let cut = std::mem::replace(&mut after_space, space) || space;
        match parts.last_mut() {
            Some(p) if !cut && p.face.font == face.font && (script == Script::Common || p.script == Script::Common || p.script == script) => {
                if p.script == Script::Common {
                    p.script = script;
                }
                p.end = end;
            }
            _ => parts.push(Part { face, script, start: start + i, end }),
        }
    }
    parts
}

pub(crate) fn line(font: &Font, text: &[u16], set: Setting) -> Line {
    // (A canvas's text is one line: what would break it is a space.)
    let text: String = String::from_utf16_lossy(text).chars().map(|c| if matches!(c, '\t' | '\n' | '\x0c' | '\r') { ' ' } else { c }).collect();
    let mut line = Line { runs: Vec::new(), dots: None, width: 0.0 };
    if font.first().is_none() {
        return dots(&text, font.css.size, set);
    }
    let mut features = Vec::new();
    if !set.kerning {
        features.push(Feature::new(Tag::new(b"kern"), 0, ..));
    }
    if set.letter != 0.0 {
        // (Letters set apart are not joined into one glyph.)
        features.extend([b"liga", b"clig", b"calt"].map(|t| Feature::new(Tag::new(t), 0, ..)));
    }
    let options = || ShapeOptions::new().features(&features);
    let size = font.css.size as f32;
    // (Fixed point of 16 bits, of 8 for letters thousands of pixels large.)
    let unit = if size < 4096.0 { 65536.0 } else { 256.0 };
    let mut buffer = Buffer::new();
    let bidi = BidiInfo::new(&text, Some(if set.rtl { Level::rtl() } else { Level::ltr() }));
    for paragraph in &bidi.paragraphs {
        let (levels, runs) = bidi.visual_runs(paragraph, paragraph.range.clone());
        for run in runs {
            let rtl = levels[run.start].is_rtl();
            let mut parts = parts(font, &text[run.clone()], run.start);
            if rtl {
                parts.reverse();
            }
            for part in parts {
                let drawn = Drawn { font: &part.face.font, unit };
                let shaper = ShaperFont::new(&part.face.shaper).with_scale((size * unit) as i32).with_font_funcs(Some(&drawn));
                buffer.reset();
                buffer.push_str(&text[part.start..part.end]);
                buffer.guess_segment_properties();
                buffer.set_direction(if rtl { Direction::RightToLeft } else { Direction::LeftToRight });
                if harfrust::shape(&shaper, &mut buffer, options()).is_err() {
                    continue;
                }
                let infos = buffer.glyph_infos();
                let mut out = Run { font: part.face.font.clone(), glyphs: Vec::with_capacity(infos.len()), at: Vec::with_capacity(infos.len()) };
                for (i, (g, p)) in infos.iter().zip(buffer.glyph_positions()).enumerate() {
                    let px = |v: i32| v as f64 / unit as f64;
                    out.glyphs.push(g.glyph_id as GlyphId);
                    out.at.push(Point::new((line.width + px(p.x_offset)) as f32, -px(p.y_offset) as f32));
                    line.width += px(p.x_advance);
                    if infos.get(i + 1).is_none_or(|n| n.cluster != g.cluster) {
                        line.width += set.letter;
                        if text[part.start + g.cluster as usize..].starts_with([' ', '\u{a0}']) {
                            line.width += set.word;
                        }
                    }
                }
                line.runs.push(out);
            }
        }
    }
    line
}

fn dots(text: &str, size: f64, set: Setting) -> Line {
    let mut path = PathBuilder::new();
    let (dot, mut x) = (bitfont::DOT * size, 0.0);
    for c in text.chars() {
        for (row, bits) in bitfont::glyph(c).into_iter().enumerate() {
            for col in (0..5).filter(|col| bits >> (4 - col) & 1 == 1) {
                path.add_rect(crate::path::rect(x + col as f64 * dot, (row as f64 - 7.0) * dot, dot, dot), None, None);
            }
        }
        x += bitfont::ADVANCE * size + set.letter + if c == ' ' { set.word } else { 0.0 };
    }
    Line { runs: Vec::new(), dots: Some(path.detach()), width: x }
}

impl Line {
    /// The box of what is drawn, from the line's left end on its baseline; None when that is nothing.
    pub fn ink(&self) -> Option<Rect> {
        let mut ink = self.dots.as_ref().map(|d| *d.bounds()).filter(|b| !b.is_empty());
        for run in &self.runs {
            let mut boxes = vec![Rect::default(); run.glyphs.len()];
            run.font.get_bounds(&run.glyphs, &mut boxes, None);
            for (b, at) in boxes.iter().zip(&run.at).filter(|(b, _)| !b.is_empty()) {
                let b = b.with_offset(*at);
                ink = Some(ink.map_or(b, |i| Rect::new(i.left.min(b.left), i.top.min(b.top), i.right.max(b.right), i.bottom.max(b.bottom))));
            }
        }
        ink
    }
}
