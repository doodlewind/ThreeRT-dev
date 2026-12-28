//! The hybrid's per-triangle hit records (packages/three: hybrid-normals.ts,
//! hybrid-surface.ts), packed in native code. The JavaScript encoders call
//! Three's attribute accessors per corner; without a JIT (JavaScriptCore in an
//! iPhone app) that costs seconds per million triangles on the first frame.
//! These functions repeat the encoders' double-precision arithmetic step for
//! step, so a table holds the same words either way. They decline (false) for
//! any input the JavaScript would read differently: an index or attribute
//! outside its array, a write past the table, a half float Three would warn
//! about. The page then runs its own encoder.

use std::f64::consts::{FRAC_1_SQRT_2, SQRT_2};

/// Three's BufferAttribute and InterleavedBufferAttribute read component `k` of
/// vertex `i` at `array[i * stride + offset + k]`.
#[derive(Clone, Copy)]
pub struct Floats<'a> {
    pub data: &'a [f32],
    pub stride: usize,
    pub offset: usize,
}

impl Floats<'_> {
    #[inline]
    fn at(&self, i: usize, k: usize) -> Option<f64> {
        self.data.get(i.checked_mul(self.stride)?.checked_add(self.offset + k)?).map(|&v| v as f64)
    }
    #[inline]
    fn xyz(&self, i: usize) -> Option<[f64; 3]> {
        Some([self.at(i, 0)?, self.at(i, 1)?, self.at(i, 2)?])
    }
}

/// `geometry.index.array` (Uint16Array or Uint32Array), or none: corner `i` is vertex `i`.
#[derive(Clone, Copy)]
pub enum Index<'a> {
    None,
    U16(&'a [u16]),
    U32(&'a [u32]),
}

impl Index<'_> {
    #[inline]
    fn corner(&self, i: usize) -> Option<usize> {
        match self {
            Index::None => Some(i),
            Index::U16(a) => a.get(i).map(|&v| v as usize),
            Index::U32(a) => a.get(i).map(|&v| v as usize),
        }
    }
    #[inline]
    fn triangle(&self, i: usize) -> Option<[usize; 3]> {
        Some([self.corner(i)?, self.corner(i + 1)?, self.corner(i + 2)?])
    }
}

/// Math.round: the nearest integer, halves towards +∞.
#[inline]
fn round(x: f64) -> f64 {
    // `floor` is a library call without SSE4.1, a cast is one instruction. There are nine of these for a triangle.
    let r = if x.abs() < 4503599627370496. {
        let t = x as i64 as f64;
        if t > x { t - 1. } else { t }
    } else if x.is_finite() {
        x.floor()
    } else {
        return x;
    };
    if x - r >= 0.5 { r + 1. } else { r }
}

/// ToInt32, as `|` and `<<` apply it.
#[inline]
fn int(x: f64) -> i32 {
    if x.abs() < 2147483648. {
        return x as i32;
    }
    if !x.is_finite() {
        return 0;
    }
    x.trunc().rem_euclid(4294967296.) as u64 as u32 as i32
}

/// Math.max of two numbers (NaN wins).
#[inline]
fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else if b > a { b } else { a }
}

/// Math.min of two numbers (NaN wins).
#[inline]
fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else if b < a { b } else { a }
}

/// A Float32Array store, as the bits a Uint32Array view of it reads.
#[inline]
fn f32_bits(x: f64) -> u32 {
    if x.is_nan() { 0x7fc0_0000 } else { (x as f32).to_bits() }
}

/// Vector3.normalize(): divideScalar(length() || 1), which multiplies by the inverse.
#[inline]
fn normalize([x, y, z]: [f64; 3]) -> [f64; 3] {
    let length = (x * x + y * y + z * z).sqrt();
    let s = 1. / if length == 0. || length.is_nan() { 1. } else { length };
    [x * s, y * s, z * s]
}

#[inline]
fn sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

/// Three's 10:10:10 unit vector, without normalizing.
#[inline]
fn octet([x, y, z]: [f64; 3]) -> i32 {
    int(round(511. * (x + 1.))) | int(round(511. * (y + 1.))) << 10 | int(round(511. * (z + 1.))) << 20
}

/// hybrid-normals.ts `pack`.
#[inline]
fn pack(v: [f64; 3]) -> u32 {
    octet(normalize(v)) as u32
}

#[inline]
fn put(out: &mut [u32], at: usize, word: u32) -> Option<()> {
    *out.get_mut(at)? = word;
    Some(())
}

/// hybrid-normals.ts `write`: three corner normals (or the face normal) and the
/// face normal for each triangle, 4 words from `at`.
pub fn normals(p: Floats, n: Option<Floats>, index: Index, count: usize, out: &mut [u32], mut at: usize) -> Option<()> {
    for i in (0..count).step_by(3) {
        let [x, y, z] = index.triangle(i)?;
        let a = p.xyz(x)?;
        let b = sub(p.xyz(y)?, a);
        let c = sub(p.xyz(z)?, a);
        // Vector3.cross
        let face = pack([b[1] * c[2] - b[2] * c[1], b[2] * c[0] - b[0] * c[2], b[0] * c[1] - b[1] * c[0]]);
        for v in [x, y, z] {
            put(out, at, match n { Some(n) => pack(n.xyz(v)?), None => face })?;
            at += 1;
        }
        put(out, at, face)?;
        at += 1;
    }
    Some(())
}

/// hybrid-surface.ts `encodeColors`: per corner 8-bit RGB scaled by the
/// triangle's largest channel (at least 1), with 1 - alpha in the top byte for
/// RGBA, and the scale as a float in the fourth word. A record every `step` words.
pub fn colors(color: Floats, item_size: usize, index: Index, count: usize, out: &mut [u32], mut at: usize, step: usize) -> Option<()> {
    let mut values = [0f64; 9];
    for i in (0..count).step_by(3) {
        let corners = index.triangle(i)?;
        let mut scale = 1f64;
        for (j, &v) in corners.iter().enumerate() {
            let [r, g, b] = color.xyz(v)?;
            scale = max(max(max(scale, r), g), b);
            // A Float32Array of 9: the attribute's floats are stored as they are.
            values[j * 3] = r;
            values[j * 3 + 1] = g;
            values[j * 3 + 2] = b;
        }
        let factor = 255. / scale;
        for (j, &v) in corners.iter().enumerate() {
            let k = 3 * j;
            let alpha = if item_size == 4 { int(round(255. * (1. - max(0., min(1., color.at(v, 3)?))))) } else { 0 };
            let word = int(round(max(0., values[k]) * factor))
                | int(round(max(0., values[k + 1]) * factor)) << 8
                | int(round(max(0., values[k + 2]) * factor)) << 16
                | alpha << 24;
            put(out, at + j, word as u32)?;
        }
        put(out, at + 3, f32_bits(scale))?;
        at += step;
    }
    Some(())
}

/// Three's DataUtils.toHalfFloat, declining where it would warn (|v| > 65504).
struct Half {
    base: [u32; 512],
    shift: [u32; 512],
}

impl Half {
    fn new() -> Self {
        // DataUtils `_generateTables`.
        let (mut base, mut shift) = ([0u32; 512], [0u32; 512]);
        for i in 0..256usize {
            let e = i as i32 - 127;
            let (b, s) = if e < -27 {
                (0, 24)
            } else if e < -14 {
                (0x0400 >> (-e - 14), (-e - 1) as u32)
            } else if e <= 15 {
                (((e + 15) << 10) as u32, 13)
            } else if e < 128 {
                (0x7c00, 24)
            } else {
                (0x7c00, 13)
            };
            base[i] = b;
            base[i | 0x100] = b | 0x8000;
            shift[i] = s;
            shift[i | 0x100] = s;
        }
        Half { base, shift }
    }

    #[inline]
    fn half(&self, v: f64) -> Option<u32> {
        if v.abs() > 65504. {
            return None;
        }
        let f = f32_bits(max(-65504., min(65504., v)));
        let e = (f >> 23 & 0x1ff) as usize;
        Some(self.base[e] + ((f & 0x007f_ffff) >> self.shift[e]))
    }

    /// `halfPair`: u and v of a vertex in one word.
    #[inline]
    fn pair(&self, uv: Floats, i: usize) -> Option<u32> {
        Some(self.half(uv.at(i, 0)?)? | self.half(uv.at(i, 1)?)? << 16)
    }
}

#[inline]
fn octaves(q: f64) -> i32 {
    (f32_bits(q * SQRT_2) >> 23) as i32 - 63
}

/// surface.ts `densityCode`: the root of the larger one in quarters of an octave from 2^-16 on (1..127), or zero for none,
/// and above it the root of `v / u` in twelfths of an octave, 64 for one.
#[inline]
fn density(u: f64, v: f64) -> i32 {
    // (Math.max keeps a NaN, which has no code.)
    let peak = if u.is_nan() || v.is_nan() { f64::NAN } else { u.max(v) };
    if !(peak > 0. && peak < f64::INFINITY) {
        return 0;
    }
    let k = octaves(peak * peak).clamp(1, 127);
    let ratio = (v / u).clamp(FRAC_1_SQRT_2 / 1024., SQRT_2 * 1024.);
    let cube = ratio * ratio * ratio;
    k | octaves(cube * cube) << 7
}

/// surface.ts `encodeUV`: the three corners' UV0 as half floats (or 0 without a
/// base), then in one word the object-space tangent from `uv` (octahedral), the
/// density of UV0, and bit 30 for a mirrored island. A record
/// every `step` words.
#[allow(clippy::too_many_arguments)]
pub fn uv(p: Floats, uv: Floats, base: Option<Floats>, index: Index, count: usize, out: &mut [u32], mut at: usize, step: usize) -> Option<()> {
    let half = base.map(|_| Half::new());
    for i in (0..count).step_by(3) {
        let [x, y, z] = index.triangle(i)?;
        let (u, v) = (uv.at(x, 0)?, uv.at(x, 1)?);
        let dy = uv.at(y, 1)? - v;
        let dz = uv.at(z, 1)? - v;
        let det = (uv.at(y, 0)? - u) * dz - (uv.at(z, 0)? - u) * dy;
        let a = p.xyz(x)?;
        let b = sub(p.xyz(y)?, a);
        let c = sub(p.xyz(z)?, a);
        let mut word = 0;
        if let Some(base) = base {
            let dot = |a: [f64; 3], b: [f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
            let (e, f, g) = (dot(b, b), dot(b, c), dot(c, c));
            let n = [b[1] * c[2] - b[2] * c[1], b[2] * c[0] - b[0] * c[2], b[0] * c[1] - b[1] * c[0]];
            let area = dot(n, n);
            let square = |k: usize| {
                let s = base.at(x, k)?;
                let (s1, s2) = (base.at(y, k)? - s, base.at(z, k)? - s);
                Some((g * s1 * s1 - 2. * f * s1 * s2 + e * s2 * s2) / area)
            };
            word = density(square(0)?, square(1)?) << 16;
        }
        // b.multiplyScalar(dz).addScaledVector(c, -dy).multiplyScalar(Math.sign(det))
        let sign = if det.is_nan() || det == 0. { det } else { det.signum() };
        let t = [(b[0] * dz + c[0] * -dy) * sign, (b[1] * dz + c[1] * -dy) * sign, (b[2] * dz + c[2] * -dy) * sign];
        let length = t[0].abs() + t[1].abs() + t[2].abs();
        let length = if length == 0. || length.is_nan() { 1. } else { length };
        let (mut ox, mut oy) = (t[0] / length, t[1] / length);
        if t[2] < 0. {
            let fold = 1. - oy.abs();
            oy = (1. - ox.abs()) * if oy < 0. { -1. } else { 1. };
            ox = fold * if ox < 0. { -1. } else { 1. };
        }
        word |= int(round(127. * (ox + 1.))) | int(round(127. * (oy + 1.))) << 8 | if det < 0. { 1 << 30 } else { 0 };
        for (j, &w) in [x, y, z].iter().enumerate() {
            let corner = match (base, &half) {
                (Some(base), Some(half)) => half.pair(base, w)?,
                _ => 0,
            };
            put(out, at + j, corner)?;
        }
        put(out, at + 3, word as u32)?;
        at += step;
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn math_round_matches_javascript() {
        for (x, r) in [(0.5, 1.), (1.5, 2.), (-0.5, 0.), (-1.5, -1.), (2.4999999999999996, 2.), (0.49999999999999994, 0.), (1022.00001, 1022.)] {
            assert_eq!(round(x), r, "{x}");
        }
        assert!(round(f64::NAN).is_nan());
        assert_eq!(int(f64::NAN), 0);
        assert_eq!(int(4294967295.), -1);
        assert_eq!(int(255.) << 24, -16777216);
        assert_eq!(int(2147483648.), i32::MIN);
        assert_eq!(int(-2147483649.), i32::MAX);
        assert_eq!(int(-1.9), -1);
    }

    #[test]
    fn casts_agree_with_the_library() {
        let slow = |x: f64| { let r = x.floor(); if x - r >= 0.5 { r + 1. } else { r } };
        let mut x = 1e-9f64;
        while x < 1e18 {
            for v in [x, -x, x.floor(), -x.floor(), x.floor() + 0.5, 0.5 - x.floor()] {
                assert_eq!(round(v), slow(v), "{v}");
                assert_eq!(int(v), v.trunc().rem_euclid(4294967296.) as u64 as u32 as i32, "{v}");
            }
            x *= 1.0137;
        }
    }

    #[test]
    fn half_tables_match_three() {
        // Values from three r187 DataUtils.toHalfFloat.
        let h = Half::new();
        for (v, bits) in [(0., 0), (-0., 0x8000), (1., 0x3c00), (-2., 0xc000), (0.5, 0x3800), (65504., 0x7bff), (-65504., 0xfbff),
            (1e-5, 0x00a7), (-1e-7, 0x8001), (1e-9, 0), (0.333333, 0x3555), (f64::NAN, 0x7e00), (0.000061, 0x03ff), (5.96e-8, 0),
            (-3.14159, 0xc248), (1234.5678, 0x64d2), (0.0001, 0x068d)] {
            assert_eq!(h.half(v), Some(bits), "{v}");
        }
        assert_eq!(h.half(65505.), None);
    }

    #[test]
    fn uv_records_match_javascript() {
        // The triangles and words of packages/three/test/hybrid.test.ts.
        let p = [
            0., 0., 0., 1., 0., 0., 0., 1., 0., 0., 0., 0., 0., 2., 0., 0., 0., 4., 1., 1., 1., 0.25, 1., 0.5, 1., 3., -2.,
            0., 0., 0., 1., 0., 0., 0., 1., 0., 0., 0., 0., 1., 0., 0., 2., 0., 0.,
        ];
        let st = [
            0., 0., 1., 0., 0., 1., 0., 0., 0.5, 0., 0., -8., 0.25, 0.5, 2., 0.125, 0.75, 0.875,
            0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0., 0., 1., 0., 0., 1.,
        ];
        let p = Floats { data: &p, stride: 3, offset: 0 };
        let st = Floats { data: &st, stride: 2, offset: 0 };
        let mut out = [0u32; 20];
        assert!(uv(p, st, Some(st), Index::None, 15, &mut out, 0, 4).is_some());
        assert_eq!(out, [
            0x00000000, 0x00003c00, 0x3c000000, 0x20407ffe, 0x00000000, 0x00003800, 0xc8000000, 0x7244fe7f,
            0x38003400, 0x30004000, 0x3b003a00, 0x1444ef29, 0x38003800, 0x38003800, 0x38003800, 0x00007f7f,
            0x00000000, 0x00003c00, 0x3c000000, 0x00007ffe,
        ]);
        // The largest and the smallest density stand for those beyond them.
        for (scale, code) in [(1e-9, 127), (1e-5, 127), (1., 64), (1e5, 1), (1e9, 1)] {
            let p = [0., 0., 0., scale, 0., 0., 0., scale, 0.];
            assert!(uv(Floats { data: &p, stride: 3, offset: 0 }, st, Some(st), Index::None, 3, &mut out, 0, 4).is_some());
            assert_eq!(out[3], 0x20007ffe | code << 16, "{scale}");
        }
        // Without uv0 there is only the tangent.
        assert!(uv(p, st, None, Index::None, 15, &mut out, 0, 4).is_some());
        assert_eq!(out[..8], [0, 0, 0, 0x00007ffe, 0, 0, 0, 0x4000fe7f]);
    }

    #[test]
    fn declines_out_of_range() {
        let p = Floats { data: &[0.; 9], stride: 3, offset: 0 };
        let mut out = [0u32; 4];
        assert!(normals(p, None, Index::None, 3, &mut out, 0).is_some());
        assert!(normals(p, None, Index::None, 6, &mut out, 0).is_none());
        assert!(normals(p, None, Index::U16(&[0, 1, 3]), 3, &mut out, 0).is_none());
        assert!(normals(p, None, Index::None, 3, &mut out, 1).is_none());
    }
}
