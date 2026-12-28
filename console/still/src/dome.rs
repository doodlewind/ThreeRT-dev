//! The sky around the eye (`sky.bin` of `app/dress.py`). Where one sees the sun and the glare around it, its program works
//! those out for each pixel. Everywhere else a shorter one does (`FAR` in `app/materials.ts`).
use crate::Vec3;
use std::ops::Range;

/// Triangles that go together: they come one after the other in the file, and in the sky.
const PATCH: usize = 12;

pub struct Dome {
    /// In the file.
    pub vertices: Range<usize>,
    pub indices: Range<usize>,
    /// Bytes of a vertex.
    pub stride: u32,
    /// How many indices there are.
    pub count: u32,
    /// The middle of each patch, and the cosine and sine of the angle to its farthest corner.
    patches: Vec<(Vec3, f32, f32)>,
}
impl Dome {
    pub fn read(bytes: &[u8]) -> Result<Self, String> {
        let word = |n: usize| bytes.get(n * 4..n * 4 + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize).ok_or("a sky without a head");
        let (count, stride, corners) = (word(0)?, word(1)?, word(2)?);
        let (vertices, indices) = (12..12 + count * stride, 12 + count * stride..12 + count * stride + corners * 2);
        if bytes.len() < indices.end || stride < 6 {
            return Err("a sky that is too short".into());
        }
        let half = |at: usize| u16::from_le_bytes([bytes[at], bytes[at + 1]]);
        let mut ways = Vec::with_capacity(count);
        for n in 0..count {
            let at: Vec3 = std::array::from_fn(|k| half(12 + n * stride + 2 * k) as i16 as f32);
            let long = dot(at, at).sqrt().max(1.0);
            ways.push(at.map(|v| v / long));
        }
        let mut patches = Vec::new();
        for first in (0..corners).step_by(3 * PATCH) {
            let own = (first..corners.min(first + 3 * PATCH)).map(|n| ways.get(half(indices.start + 2 * n) as usize).copied().ok_or("a corner outside the sky"));
            let own = own.collect::<Result<Vec<Vec3>, _>>()?;
            let sum = own.iter().fold([0.0; 3], |sum: Vec3, way| std::array::from_fn(|k| sum[k] + way[k]));
            let long = dot(sum, sum).sqrt().max(1e-6);
            let middle = sum.map(|v| v / long);
            let least = own.iter().map(|way| dot(*way, middle)).fold(1.0f32, f32::min);
            patches.push((middle, least, (1.0 - least * least).max(0.0).sqrt()));
        }
        Ok(Self { vertices, indices, stride: stride as u32, count: corners as u32, patches })
    }
    /// First indices and how many: those of the sky with something in it that is closer to `towards` than the angle with this
    /// cosine, and all others. A cosine above 1 is that of nothing.
    pub fn split(&self, towards: Vec3, cosine: f32) -> [Vec<(u32, u32)>; 2] {
        let mut out = [Vec::new(), Vec::new()];
        let sine = (1.0 - cosine * cosine).max(0.0).sqrt();
        for (n, &(middle, least, most)) in self.patches.iter().enumerate() {
            // The two angles together, if they are not half a turn or more.
            let near = cosine <= 1.0 && (cosine + least < 0.0 || dot(middle, towards) > cosine * least - sine * most - 1e-4);
            let first = (n * 3 * PATCH) as u32;
            let count = (self.count - first).min(3 * PATCH as u32);
            let list: &mut Vec<(u32, u32)> = &mut out[!near as usize];
            match list.last_mut() {
                Some(last) if last.0 + last.1 == first => last.1 += count,
                _ => list.push((first, count)),
            }
        }
        out
    }
}
fn dot(a: Vec3, b: Vec3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
