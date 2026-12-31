//! The band-limited resampler that brings a decoded file to the contexts' rate, whole or as it is read.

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

/// Resample one channel from `from` Hz to `to` Hz.
pub fn resample(input: &[f32], from: f64, to: f64) -> Vec<f32> {
    if input.is_empty() || from <= 0.0 || to <= 0.0 {
        return input.to_vec();
    }
    let mut r = Resampler::new(from, to, 1);
    r.push(&[input]);
    r.finish();
    let mut out = [Vec::new()];
    r.take(r.ready(), &mut out);
    let [out] = out;
    out
}

/// Resamples with a windowed-sinc filter (band-limited: no aliasing when going down, no images when going up), as the
/// input comes. Integer rates with a small ratio (44100 ↔ 48000, 22050 → 48000, ...) use precomputed polyphase weights.
pub struct Resampler {
    from: f64,
    to: f64,
    /// `from` to `to` in lowest terms, for integer rates
    ratio: Option<(u64, u64)>,
    /// a row of `taps` weights for each phase; empty: the weights are worked out for each frame
    table: Vec<f32>,
    fc: f64,
    half: f64,
    taps: usize,
    /// the first tap is this many frames before the output instant
    lead: i64,
    /// by channel, from the input frame `base` on
    input: Vec<Vec<f32>>,
    base: u64,
    /// frames of input so far
    pushed: u64,
    finished: bool,
    /// the output frame that comes next
    next: u64,
}

impl Resampler {
    pub fn new(from: f64, to: f64, channels: usize) -> Self {
        let fc = (to / from).min(1.0) * CUTOFF;
        let half = HALF_ZEROS / fc;
        let taps = 2 * half.ceil() as usize;
        let (fi, ti) = (from.round() as u64, to.round() as u64);
        let integral = (from - fi as f64).abs() < 1e-9 && (to - ti as f64).abs() < 1e-9;
        let ratio = integral.then(|| {
            let g = gcd(fi, ti).max(1);
            (fi / g, ti / g)
        });
        let mut r = Self {
            from,
            to,
            ratio,
            table: Vec::new(),
            fc,
            half,
            taps,
            lead: half.ceil() as i64 - 1,
            input: vec![Vec::new(); channels],
            base: 0,
            pushed: 0,
            finished: false,
            next: 0,
        };
        if let Some((_, l)) = ratio
            && (2..=2048).contains(&l)
        {
            r.table = (0..l).flat_map(|p| r.weights(p as f64 / l as f64)).collect();
        }
        r
    }

    /// The weights for an output instant `frac` of a frame after an input frame, with unity gain at DC.
    fn weights(&self, frac: f64) -> impl Iterator<Item = f32> + use<> {
        let row: Vec<f64> = (0..self.taps).map(|k| kernel(frac + self.lead as f64 - k as f64, self.fc, self.half)).collect();
        let sum: f64 = row.iter().sum();
        let scale = if sum.abs() > 1e-12 { 1.0 / sum } else { 1.0 };
        row.into_iter().map(move |w| (w * scale) as f32)
    }

    /// Whether what goes in comes out.
    fn same(&self) -> bool {
        (self.from - self.to).abs() < 1e-9
    }

    /// The input frame that output frame `n` falls on or after, and how far after it.
    fn place(&self, n: u64) -> (u64, f64) {
        match self.ratio {
            Some((m, l)) => (n * m / l, (n * m % l) as f64 / l as f64),
            None => {
                let at = n as f64 * self.from / self.to;
                (at as u64, at.fract())
            }
        }
    }

    /// Where the next output frame lies, in input frames.
    pub fn position(&self) -> f64 {
        let (frame, frac) = self.place(self.next);
        frame as f64 + frac
    }

    /// Input frames for each output frame.
    pub fn step(&self) -> f64 {
        self.from / self.to
    }

    pub fn push<T: AsRef<[f32]>>(&mut self, planes: &[T]) {
        for (kept, plane) in self.input.iter_mut().zip(planes) {
            kept.extend_from_slice(plane.as_ref());
        }
        self.pushed += planes.first().map_or(0, |p| p.as_ref().len()) as u64;
    }

    /// Frames of input so far.
    pub fn pushed(&self) -> u64 {
        self.pushed
    }

    /// Begin again, with other input.
    pub fn clear(&mut self) {
        self.input.iter_mut().for_each(Vec::clear);
        (self.base, self.pushed, self.finished, self.next) = (0, 0, false, 0);
    }

    /// No more input comes: silence follows.
    pub fn finish(&mut self) {
        self.finished = true;
    }

    /// The output frames that can be taken now.
    pub fn ready(&self) -> usize {
        let end = if self.finished {
            ((self.pushed as f64 * self.to / self.from).round() as u64).max((self.pushed > 0) as u64)
        } else if self.same() {
            self.pushed
        } else {
            // The last frame that all taps of an output frame have input for.
            let whole = self.pushed as i64 - (self.taps as i64 - self.lead);
            if whole < 0 { 0 } else { (whole as f64 * self.to / self.from) as u64 }
        };
        end.saturating_sub(self.next) as usize
    }

    /// Append the next `frames` output frames of each channel; no more than are `ready`.
    pub fn take(&mut self, frames: usize, out: &mut [Vec<f32>]) {
        for (input, out) in self.input.iter().zip(out) {
            out.reserve(frames);
            for n in self.next..self.next + frames as u64 {
                let (frame, frac) = self.place(n);
                if self.same() {
                    out.push(input.get((frame - self.base) as usize).copied().unwrap_or(0.0));
                    continue;
                }
                let computed: Vec<f32>;
                let row = if self.table.is_empty() {
                    computed = self.weights(frac).collect();
                    &computed[..]
                } else {
                    let (m, l) = self.ratio.unwrap();
                    let p = (n * m % l) as usize;
                    &self.table[p * self.taps..(p + 1) * self.taps]
                };
                let first = frame as i64 - self.lead - self.base as i64;
                let mut acc = 0f32;
                if first >= 0 && first as usize + self.taps <= input.len() {
                    for (s, w) in input[first as usize..].iter().zip(row) {
                        acc += s * w;
                    }
                } else {
                    for (k, w) in row.iter().enumerate() {
                        let at = first + k as i64;
                        if at >= 0 {
                            acc += input.get(at as usize).copied().unwrap_or(0.0) * w;
                        }
                    }
                }
                out.push(acc);
            }
        }
        self.next += frames as u64;
        // What no later frame reaches back to, once there is enough of it to be worth moving the rest.
        let done = (self.place(self.next).0 as i64 - self.lead - self.base as i64).max(0) as usize;
        let done = done.min(self.input.first().map_or(0, Vec::len));
        if done >= 16384 {
            self.input.iter_mut().for_each(|input| drop(input.drain(..done)));
            self.base += done as u64;
        }
    }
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
        // in pieces it is the same to the last bit
        for (from, to) in [(44100.0, 48000.0), (48000.0, 48000.0), (96000.0, 44100.0), (32000.5, 48000.0), (44150.0, 48000.0)] {
            let x = sine(700.0, from, 60_000);
            let mut r = Resampler::new(from, to, 2);
            let mut out = [Vec::new(), Vec::new()];
            for piece in x.chunks(1152) {
                r.push(&[piece, piece]);
                while r.ready() >= 256 {
                    let at = r.position();
                    r.take(256, &mut out);
                    assert!((r.position() - at - 256.0 * r.step()).abs() < 1e-3);
                }
                assert!(r.input[0].len() < 20_000);
            }
            r.finish();
            r.take(r.ready(), &mut out);
            assert!(out[0] == resample(&x, from, to) && out[0] == out[1], "{from} -> {to}");
        }
        // a tone above the new Nyquist is filtered out, not folded down
        let x = sine(23000.0, 48000.0, 24000);
        let y = resample(&x, 48000.0, 22050.0);
        let peak = y[200..y.len() - 200].iter().fold(0f32, |a, s| a.max(s.abs()));
        assert!(peak < 0.01, "{peak}");
    }
}
