//! Geist Mono (OFL 1.1, macos/ThreeRT/Resources/fonts) as coverage maps of four bits a pixel, so that a device
//! without a font system writes the same letters. Made by tools/font.swift.

pub struct Face {
    pub width: usize,
    pub height: usize,
    pub ascent: usize,
    offset: usize,
    set: &'static str,
}

const TEXT: &str = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~·×→—°";
const FIGURES: &str = "0123456789.—";
static MAPS: &[u8] = include_bytes!("font.bin");

/// For a panel at one, one and a half and two times its size.
pub static SMALL: [Face; 3] = [
    Face { width: 7, height: 13, ascent: 10, offset: 0, set: TEXT },
    Face { width: 11, height: 20, ascent: 15, offset: 4600, set: TEXT },
    Face { width: 14, height: 25, ascent: 19, offset: 15600, set: TEXT },
];
pub static LARGE: [Face; 3] = [
    Face { width: 16, height: 29, ascent: 22, offset: 33100, set: FIGURES },
    Face { width: 24, height: 42, ascent: 32, offset: 35884, set: FIGURES },
    Face { width: 32, height: 56, ascent: 43, offset: 41932, set: FIGURES },
];

impl Face {
    /// Coverage 0..=15 of each pixel of a letter, row by row. What the face does not have is a dot.
    pub fn glyph(&self, c: char) -> impl Fn(usize, usize) -> u8 + use<> {
        let at = self.set.chars().position(|x| x == c).or_else(|| self.set.chars().position(|x| x == '.')).unwrap_or(0);
        let size = (self.width * self.height).div_ceil(2);
        let map = &MAPS[self.offset + at * size..][..size];
        let width = self.width;
        move |x, y| {
            let i = y * width + x;
            if i % 2 == 0 { map[i / 2] >> 4 } else { map[i / 2] & 15 }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn the_maps_are_all_there() {
        let mut end = 0;
        for f in SMALL.iter().chain(&LARGE) {
            assert_eq!(f.offset, end);
            end += f.set.chars().count() * (f.width * f.height).div_ceil(2);
            let ink = |c| (0..f.width * f.height).map(|i| f.glyph(c)(i % f.width, i / f.width) as u32).sum::<u32>();
            assert!(ink('8') > ink('1') && ink('1') > ink('.'));
        }
        assert_eq!(end, MAPS.len());
    }
}
