//! The words over a picture (`app/words.ts`): the vertices of the program `letters`, for a renderer that has it.
use crate::app::Quad;

/// Bytes of a vertex, and how many quads there are at the most.
pub const LETTER: usize = 16;
pub const WORDS: usize = 512;
/// Steps of a place on the display, and of one in the picture of the letters: `LETTERS` in `app/materials.ts`.
const FINE: f32 = 16.0;
const REPEAT: f32 = 32000.0;

/// From places of `letters` to the picture, by rows, for one whose first row is the top one.
pub const FLAT: [f32; 16] = [2.0 / (1280.0 * FINE), 0.0, 0.0, -1.0, 0.0, -2.0 / (720.0 * FINE), 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0];

/// Four corners of each.
pub fn letters(quads: &[Quad], out: &mut Vec<u8>) {
    out.clear();
    for q in quads.iter().take(WORDS) {
        for (right, low) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            let place = [q[0] + q[2] * right as f32, q[1] + q[3] * low as f32].map(|v| (v * FINE).round() as i16);
            let at = [q[4 + 2 * right], q[5 + 2 * low]].map(|v| (v * REPEAT).round() as i16);
            [place[0], place[1], 0, 0, at[0], at[1]].iter().for_each(|v| out.extend(v.to_le_bytes()));
            out.extend([8, 9, 10, 11].map(|k| (q[k] * 255.0).round() as u8));
        }
    }
}
/// The indices for as many as there can be: they are the same in every picture.
pub fn corners() -> Vec<u16> {
    (0..WORDS as u16).flat_map(|n| [0, 1, 2, 2, 1, 3].map(|k| 4 * n + k)).collect()
}
