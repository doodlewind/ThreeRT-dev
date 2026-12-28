//! Measure completed display swaps, independently of simulation dt and USB polling.
pub const WINDOW: usize = 120;

/// sceDisplayGetVcount returns an int, but the panel count on the PCH-2000
/// wraps every 65,536 refreshes. Unwrap it once for both timing and recording.
/// Sample on every flip, independently of resets of the measurement window.
#[derive(Default)]
pub struct RefreshCounter(u32);

impl RefreshCounter {
    pub fn observe(&mut self, raw: u16) -> u32 {
        let elapsed = raw.wrapping_sub(self.0 as u16);
        self.0 = self.0.wrapping_add(u32::from(elapsed));
        self.0
    }
}

#[derive(Default)]
pub struct Report {
    pub flips: u32,
    pub blanks: u32,
    pub over: u32,
    pub early: u32,
    pub stages: [u64; 5],
    pub busiest: u64,
    pub p50: u32,
    pub p95: u32,
    pub max: u32,
    pub us: u64,
    #[cfg(all(target_os = "vita", feature = "usb"))]
    pub intervals: Vec<u32>,
}

impl Report {
    pub fn fps(&self) -> f32 {
        self.flips as f32 * 1e6 / self.us.max(1) as f32
    }
}

pub struct Meter {
    times: [u32; WINDOW],
    n: usize,
    last: Option<(u32, u64)>,
    report: Report,
}

impl Meter {
    pub fn new() -> Self {
        Self {
            times: [0; WINDOW],
            n: 0,
            last: None,
            report: Report::default(),
        }
    }

    pub fn swap(
        &mut self,
        flipped: bool,
        blank: u32,
        end: u64,
        stages: [u64; 5],
    ) -> Option<Report> {
        // The first swap after loading or a staged input is only a time origin.
        let (prev_blank, prev_end) = self.last.replace((blank, end))?;
        let gap = blank.wrapping_sub(prev_blank);
        let elapsed = end - prev_end;
        let r = &mut self.report;
        r.flips += flipped as u32;
        r.blanks += gap;
        r.over += (gap > 2) as u32;
        r.early += (gap == 0) as u32;
        r.us += elapsed;
        r.busiest = r.busiest.max(stages[0] + stages[1] + stages[2] + stages[4]);
        for (sum, t) in r.stages.iter_mut().zip(stages) {
            *sum += t;
        }
        self.times[self.n] = elapsed as u32;
        self.n += 1;
        if self.n != WINDOW {
            return None;
        }
        #[cfg(all(target_os = "vita", feature = "usb"))]
        {
            r.intervals = self.times.to_vec();
        }
        self.times.sort_unstable();
        r.p50 = self.times[WINDOW / 2 - 1];
        r.p95 = self.times[WINDOW * 95 / 100 - 1];
        r.max = self.times[WINDOW - 1];
        self.n = 0;
        Some(std::mem::take(r))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn panel_wrap_preserves_elapsed_refreshes_and_real_stalls() {
        let mut v = RefreshCounter::default();
        let mut meter = Meter::new();
        let mut report = None;
        for i in 0..=WINDOW {
            let count = 65_310 + i as u32 * 2;
            let tick = v.observe(count as u16);
            assert_eq!(tick, count);
            report = meter.swap(true, tick, i as u64 * 33_367, [0; 5]);
        }
        let r = report.unwrap();
        assert_eq!((r.flips, r.blanks, r.early, r.over), (120, 240, 0, 0));
        assert_eq!(v.observe(14), 65_550);
        assert_eq!(v.observe(17), 65_553);
        let mut stalled = RefreshCounter::default();
        assert_eq!(stalled.observe(65_534), 65_534);
        assert_eq!(stalled.observe(1), 65_537);
    }

    #[test]
    fn frames_are_contiguous_and_only_confirmed_flips_count() {
        let mut m = Meter::new();
        let mut tick = u32::MAX - 1;
        let mut time = 90_000_000;
        assert!(m.swap(true, tick, time, [0; 5]).is_none());
        for n in 0..WINDOW * 2 {
            let gap = if n == 1 { 3 } else { 2 };
            tick = tick.wrapping_add(gap);
            time += gap as u64 * 16683;
            let report = m.swap(n != 2, tick, time, [1, 2, 3, 4, 5]);
            if (n + 1) % WINDOW == 0 {
                let r = report.unwrap();
                assert_eq!(r.stages, [120, 240, 360, 480, 600]);
                assert_eq!(r.busiest, 11);
                assert_eq!(r.p95, 33366);
                if n < WINDOW {
                    assert_eq!((r.flips, r.blanks, r.over, r.max), (119, 241, 1, 50049));
                    assert!(r.fps() < 29.7);
                } else {
                    assert_eq!((r.flips, r.blanks, r.over, r.max), (120, 240, 0, 33366));
                    assert!((r.fps() - 29.97).abs() < 0.01);
                }
            } else {
                assert!(report.is_none());
            }
        }
    }
}
