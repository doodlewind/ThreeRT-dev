//! The band-limited resampler that brings a decoded file to the contexts' rate.

use std::f64::consts::PI;

/// Zero crossings of the sinc on each side of the kernel (at the lower of the two rates).
const HALF_ZEROS: f64 = 16.0;
/// Passband edge as a fraction of the lower Nyquist frequency.
const CUTOFF: f64 = 0.95;

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// The resampling kernel at `x` input samples from the output instant: a Blackman-windowed sinc
/// low-passed at `fc` (fraction of the input Nyquist), `half` input samples wide on each side.
fn kernel(x: f64, fc: f64, half: f64) -> f64 {
    if x.abs() >= half {
        return 0.0;
    }
    let s = if x == 0.0 { 1.0 } else { (PI * fc * x).sin() / (PI * fc * x) };
    let u = x / half;
    let w = 0.42 + 0.5 * (PI * u).cos() + 0.08 * (2.0 * PI * u).cos();
    fc * s * w
}

/// Resample one channel from `from` Hz to `to` Hz with a windowed-sinc filter (band-limited:
/// no aliasing when going down, no images when going up). Integer rates with a small ratio
/// (44100 ↔ 48000, 22050 → 48000, ...) use precomputed polyphase weights.
pub fn resample(input: &[f32], from: f64, to: f64) -> Vec<f32> {
    if input.is_empty() || from <= 0.0 || to <= 0.0 || (from - to).abs() < 1e-9 {
        return input.to_vec();
    }
    let out_len = ((input.len() as f64) * to / from).round().max(1.0) as usize;
    let fc = (to / from).min(1.0) * CUTOFF;
    let half = HALF_ZEROS / fc;
    let taps = 2 * half.ceil() as usize;
    let lead = half.ceil() as isize - 1; // first tap is `lead` samples before the integer position
    let at = |i: isize| -> f32 { if i >= 0 && (i as usize) < input.len() { input[i as usize] } else { 0.0 } };
    let mut out = Vec::with_capacity(out_len);

    let (fi, ti) = (from.round() as u64, to.round() as u64);
    let integral = (from - fi as f64).abs() < 1e-9 && (to - ti as f64).abs() < 1e-9;
    let g = if integral { gcd(fi, ti) } else { 1 };
    let (l, m) = (ti / g.max(1), fi / g.max(1));
    if integral && l <= 2048 {
        // output n sits at input n·m/l: integer part (n·m) / l, phase (n·m) % l
        let mut table = vec![0f32; l as usize * taps];
        for p in 0..l as usize {
            let frac = p as f64 / l as f64;
            let row = &mut table[p * taps..(p + 1) * taps];
            let mut sum = 0.0;
            for (k, w) in row.iter_mut().enumerate() {
                let x = frac + lead as f64 - k as f64;
                let v = kernel(x, fc, half);
                *w = v as f32;
                sum += v;
            }
            // unity gain at DC for every phase
            if sum.abs() > 1e-12 {
                for w in row.iter_mut() {
                    *w = (*w as f64 / sum) as f32;
                }
            }
        }
        for n in 0..out_len as u64 {
            let pos = n * m;
            let i = (pos / l) as isize;
            let p = (pos % l) as usize;
            let row = &table[p * taps..(p + 1) * taps];
            let first = i - lead;
            let mut acc = 0f32;
            if first >= 0 && (first as usize + taps) <= input.len() {
                let src = &input[first as usize..first as usize + taps];
                for (s, w) in src.iter().zip(row) {
                    acc += s * w;
                }
            } else {
                for (k, w) in row.iter().enumerate() {
                    acc += at(first + k as isize) * w;
                }
            }
            out.push(acc);
        }
    } else {
        let step = from / to;
        for n in 0..out_len {
            let t = n as f64 * step;
            let i = t.floor() as isize;
            let frac = t - i as f64;
            let first = i - lead;
            let (mut acc, mut sum) = (0f64, 0f64);
            for k in 0..taps {
                let w = kernel(frac + lead as f64 - k as f64, fc, half);
                acc += at(first + k as isize) as f64 * w;
                sum += w;
            }
            out.push(if sum.abs() > 1e-12 { (acc / sum) as f32 } else { 0.0 });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(f: f64, rate: f64, n: usize) -> Vec<f32> {
        (0..n).map(|i| (2.0 * PI * f * i as f64 / rate).sin() as f32).collect()
    }

    #[test]
    fn resampler() {
        for (from, to) in [(44100.0, 48000.0), (48000.0, 44100.0), (22050.0, 48000.0), (32000.5, 48000.0)] {
            let x = sine(1000.0, from, from as usize / 2);
            let y = resample(&x, from, to);
            assert_eq!(y.len(), (x.len() as f64 * to / from).round() as usize);
            // the same 1 kHz tone at the new rate, away from the edges
            let want = sine(1000.0, to, y.len());
            let err = y[200..y.len() - 200].iter().zip(&want[200..]).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
            assert!(err < 2e-3, "{from} -> {to}: {err}");
        }
        // a tone above the new Nyquist is filtered out, not folded down
        let x = sine(23000.0, 48000.0, 24000);
        let y = resample(&x, 48000.0, 22050.0);
        let peak = y[200..y.len() - 200].iter().fold(0f32, |a, s| a.max(s.abs()));
        assert!(peak < 0.01, "{peak}");
    }
}
