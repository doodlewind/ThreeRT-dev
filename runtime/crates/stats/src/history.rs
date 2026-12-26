//! The last few hundred frames, and what a stretch of them adds up to.
use crate::metric::{COUNT, METRICS, Metric};
use alloc::vec::Vec;

/// One frame. Starts with nothing known.
#[derive(Clone, Copy, Debug)]
pub struct Frame([f32; COUNT]);

impl Default for Frame {
    fn default() -> Self {
        Self::new()
    }
}

impl Frame {
    pub const fn new() -> Self {
        Self([f32::NAN; COUNT])
    }
    /// Anything that is not a number stays unknown.
    pub fn set(&mut self, m: Metric, v: f32) -> &mut Self {
        if v.is_finite() {
            self.0[m as usize] = v;
        }
        self
    }
    pub fn get(&self, m: Metric) -> Option<f32> {
        let v = self.0[m as usize];
        v.is_finite().then_some(v)
    }
    /// Takes over what only the other one knows.
    pub fn fill(&mut self, other: &Frame) {
        for (mine, theirs) in self.0.iter_mut().zip(other.0) {
            if !mine.is_finite() {
                *mine = theirs;
            }
        }
    }
}

pub const LENGTH: usize = 300;

/// A ring of frames. `count` grows for ever, so a place in it stays meaningful.
#[derive(Default)]
pub struct History {
    frames: Vec<Frame>,
    count: u64,
}

impl History {
    pub fn push(&mut self, f: Frame) {
        let at = (self.count % LENGTH as u64) as usize;
        if at < self.frames.len() {
            self.frames[at] = f;
        } else {
            self.frames.push(f);
        }
        self.count += 1;
    }
    pub fn count(&self) -> u64 {
        self.count
    }
    /// Frames from the one numbered `from` on, oldest first.
    pub fn since(&self, from: u64) -> impl DoubleEndedIterator<Item = &Frame> + Clone {
        let from = from.max(self.count.saturating_sub(self.frames.len() as u64));
        (from..self.count).map(move |i| &self.frames[(i % LENGTH as u64) as usize])
    }
    /// The number of the first frame of the last `ms` milliseconds.
    pub fn within(&self, ms: f32) -> u64 {
        let (mut left, mut at) = (ms, self.count);
        for f in self.since(0).rev() {
            left -= f.get(Metric::Interval).unwrap_or(0.0);
            if left < 0.0 && at < self.count {
                break;
            }
            at -= 1;
        }
        at
    }
    pub fn summary(&self, from: u64) -> Summary {
        Summary::of(self.since(from))
    }
}

/// A stretch of frames, summed up.
#[derive(Clone, Debug)]
pub struct Summary {
    pub frames: u32,
    pub ms: f32,
    pub fps: f32,
    /// Times between pictures: the middle one, and those that 5 % and 1 % of the frames exceed.
    pub p50: f32,
    pub p95: f32,
    pub p99: f32,
    pub worst: f32,
    /// Frame rate of the slowest hundredth, one frame at least.
    pub low: f32,
    intervals: Vec<f32>,
    values: [f32; COUNT],
    /// How many frames knew each value. The GPU's time may come with one frame in eight.
    pub known: [u16; COUNT],
}

impl Summary {
    pub fn of<'a>(frames: impl Iterator<Item = &'a Frame>) -> Self {
        let mut values = [0f32; COUNT];
        let mut known = [0u16; COUNT];
        let mut intervals = Vec::new();
        let mut n = 0;
        for f in frames {
            n += 1;
            if let Some(ms) = f.get(Metric::Interval) {
                intervals.push(ms);
            }
            for (i, info) in METRICS.iter().enumerate() {
                if let Some(v) = f.get(info.metric) {
                    known[i] += 1;
                    values[i] = if info.gauge { v } else { values[i] + v };
                }
            }
        }
        for (i, info) in METRICS.iter().enumerate() {
            if known[i] == 0 {
                values[i] = f32::NAN;
            } else if !info.gauge {
                values[i] /= known[i] as f32;
            }
        }
        intervals.sort_unstable_by(f32::total_cmp);
        let ms: f32 = intervals.iter().sum();
        let rank = |hundredths: usize| {
            let n = intervals.len();
            if n == 0 { f32::NAN } else { intervals[(n * hundredths).div_ceil(100).clamp(1, n) - 1] }
        };
        let slow = intervals.len().div_ceil(100);
        let slowest: f32 = intervals.iter().rev().take(slow).sum();
        Self {
            frames: n,
            ms,
            fps: if ms > 0.0 { 1000.0 * intervals.len() as f32 / ms } else { f32::NAN },
            p50: rank(50),
            p95: rank(95),
            p99: rank(99),
            worst: rank(100),
            low: if slowest > 0.0 { 1000.0 * slow as f32 / slowest } else { f32::NAN },
            intervals,
            values,
            known,
        }
    }
    pub fn get(&self, m: Metric) -> Option<f32> {
        let v = self.values[m as usize];
        v.is_finite().then_some(v)
    }
    /// The share of frames that took longer than `ms`.
    pub fn over(&self, ms: f32) -> f32 {
        let late = self.intervals.len() - self.intervals.partition_point(|&i| i <= ms);
        late as f32 / self.intervals.len().max(1) as f32
    }
}
