//! Blocks of text for a native UI text provider: measure a line, find soft breaks, paint lines. The same faces,
//! fallback and advances as a canvas's `fillText`.
use std::rc::Rc;

use unicode_linebreak::linebreaks;
use unicode_segmentation::UnicodeSegmentation;

use crate::canvas::{Canvas, Mat, Paint, Use2};
use crate::fonts::{self, Font, ParsedFont};
use crate::text::{self, Setting};

/// A face request: CSS families, weight (100–900), italic, size in px.
#[derive(Clone, Debug, PartialEq)]
pub struct TextFont {
    pub families: Vec<String>,
    pub weight: u16,
    pub italic: bool,
    pub size: f64,
}

/// A resolved face for text blocks.
pub struct BlockFont {
    font: Rc<Font>,
}

impl BlockFont {
    pub fn new(spec: &TextFont) -> BlockFont {
        let css = ParsedFont { families: spec.families.clone(), weight: spec.weight, italic: spec.italic, size: spec.size, ..ParsedFont::default() };
        BlockFont { font: fonts::resolve(&css, "") }
    }
    /// CSS `line-height: normal` for this face, in px.
    pub fn normal_line_height(&self) -> f64 {
        self.font.line.ascent + self.font.line.descent + self.font.line.line_gap
    }
    /// The advance width of one line (no `'\n'`), in px.
    pub fn measure(&self, line: &str) -> f64 {
        self.measure_spaced(line, 0.0)
    }
    /// The advance width of one line with `tracking` px after each character (CSS letter-spacing).
    pub fn measure_spaced(&self, line: &str, tracking: f64) -> f64 {
        let utf16: Vec<u16> = line.encode_utf16().collect();
        text::line(&self.font, &utf16, Setting { rtl: false, letter: tracking, word: 0.0, kerning: true }).width
    }
    /// Soft-break positions (UTF-16 offsets, ascending) that keep each row of `line` within `max_width` px: where
    /// Unicode allows a break, the spaces before it hanging; inside a word that is wider than a row. A row too narrow
    /// for one character still takes one.
    pub fn wrap(&self, line: &str, max_width: f64) -> Vec<u32> {
        let mut breaks: Vec<usize> = Vec::new();
        if max_width.is_nan() || max_width <= 0.0 || self.measure(line) <= max_width {
            return Vec::new();
        }
        let fits = |from: usize, to: usize| self.measure(line[from..to].trim_end()) <= max_width;
        let mut start = 0;
        // The furthest break that still fits the row begun at `start`.
        let mut last = 0;
        for (at, _) in linebreaks(line) {
            if fits(start, at) {
                last = at;
                continue;
            }
            if last > start {
                breaks.push(last);
                start = last;
            }
            while !fits(start, at) {
                let ends = || line[start..at].grapheme_indices(true).map(|(i, g)| start + i + g.len());
                let end = ends().take_while(|e| fits(start, *e)).last().or_else(|| ends().next()).unwrap_or(at);
                if end >= at {
                    break;
                }
                breaks.push(end);
                start = end;
            }
            last = at;
        }
        breaks.iter().map(|b| line[..*b].encode_utf16().count() as u32).collect()
    }
}

/// Pixels of a painted block.
pub struct PaintedBlock {
    pub width: u32,
    pub height: u32,
    /// straight-alpha RGBA8, sRGB
    pub rgba: Vec<u8>,
    /// logical offset of pixel (0, 0) from the block's origin
    pub offset: [f32; 2],
}

/// Paint `text` (lines separated by `'\n'`) in `color` (straight RGBA): each line in a row of `line_height` px with
/// CSS half-leading, aligned within `box_width` (0 left, 1 center, 2 right), `tracking` px after each character, at
/// `scale` device px per px.
#[allow(clippy::too_many_arguments)]
pub fn paint(font: &BlockFont, text: &str, color: [u8; 4], align: u8, box_width: f32, line_height: f32, tracking: f32, scale: f32) -> Option<PaintedBlock> {
    let lines: Vec<(&str, f64)> = text.split('\n').map(|line| (line, font.measure_spaced(line, tracking as f64))).collect();
    if lines.iter().all(|(_, w)| *w <= 0.0) {
        return None;
    }
    let (size, metrics) = (font.font.css.size, font.font.line);
    let (line_h, box_width, scale) = (line_height as f64, box_width as f64, scale as f64);
    // ink may leave the line box: emoji and descenders below, accents above, italics sideways
    let pad_x = (size * 0.25).ceil() + 1.0;
    let overflow = ((metrics.ascent + metrics.descent - line_h) / 2.0).max(0.0);
    let pad_y = (overflow + size * 0.15).ceil() + 1.0;
    let content = lines.iter().map(|(_, w)| *w).fold(box_width, f64::max);
    let width = ((content + 2.0 * pad_x) * scale).ceil() as u32;
    let height = ((line_h * lines.len() as f64 + 2.0 * pad_y) * scale).ceil() as u32;
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return None;
    }
    let mut canvas = Canvas::new(width, height);
    canvas.state.ctm = Mat { a: scale, b: 0.0, c: 0.0, d: scale, tx: 0.0, ty: 0.0 };
    canvas.state.set_font(font.font.css.clone(), "");
    canvas.state.fill = Paint::Color(color.map(|c| c as f64 / 255.0));
    canvas.state.align = 2; // left: x is the line's start
    canvas.state.letter_spacing = tracking as f64;
    for (row, (line, line_w)) in lines.iter().enumerate() {
        let dx = match align {
            1 => (box_width - line_w) / 2.0,
            2 => box_width - line_w,
            _ => 0.0,
        };
        // CSS: the glyphs' ascent+descent centred in the line box (half-leading)
        let top = row as f64 * line_h + (line_h - (metrics.ascent + metrics.descent)) / 2.0;
        let utf16: Vec<u16> = line.encode_utf16().collect();
        canvas.draw_text(&utf16, pad_x + dx, pad_y + top + metrics.ascent, None, Use2::Fill);
    }
    let mut rgba = vec![0; width as usize * height as usize * 4];
    canvas.get_image_data(0, 0, width as usize, height as usize, &mut rgba);
    Some(PaintedBlock { width, height, rgba, offset: [-pad_x as f32, -pad_y as f32] })
}
