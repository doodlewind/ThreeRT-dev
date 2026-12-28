//! The time that an animation frame is for.
//!
//! A frame starts when the one before it is out of the way, so the moment it starts at wanders by what each frame costs.
//! What is seen does not wander: the display takes one picture each refresh, from a queue. A page that moves things by
//! the moments its frames started at shows uneven steps at even intervals, which looks like stutter though no picture is
//! late. So a frame is told a time that goes on by whole refreshes, as browsers do it.

/// Frames in a row that have to be behind before a refresh counts as missed. (The queue makes up for less.)
const PATIENCE: usize = 3;

pub struct FrameClock {
    /// Milliseconds from one refresh to the next. 0: not known, and frames get the moment they start at.
    period: f64,
    at: f64,
    /// How far behind the last frames started, in milliseconds.
    behind: [f64; PATIENCE],
}

impl FrameClock {
    pub fn new() -> Self {
        FrameClock { period: 0., at: f64::NAN, behind: [0.; PATIENCE] }
    }

    /// For a display that shows so many pictures in a thousand seconds.
    pub fn set_refresh(&mut self, millihertz: Option<u32>) {
        let period = millihertz.filter(|&r| r >= 20_000).map_or(0., |r| 1e6 / f64::from(r));
        if period != self.period {
            *self = FrameClock { period, ..Self::new() };
        }
    }

    /// The time for a frame that starts at `now`, in milliseconds.
    pub fn next(&mut self, now: f64) -> f64 {
        let period = self.period;
        let behind = now - (self.at + period);
        // The first frame, one after a pause, or no display to go by.
        if period == 0. || !(behind.abs() < 250.) {
            self.at = now;
            self.behind = [0.; PATIENCE];
            return now;
        }
        self.behind.rotate_left(1);
        self.behind[PATIENCE - 1] = behind;
        // More than the queue holds is missed for certain. Less is, once the frames stay behind.
        let least = self.behind.iter().copied().fold(f64::INFINITY, f64::min);
        let missed = if behind > 2.5 * period { behind } else { least };
        let missed = (missed / period).round().max(0.) * period;
        for b in &mut self.behind {
            *b -= missed;
        }
        // The display's own clock is a little off its nominal rate, and frames start some time after a refresh.
        let drift = (behind - missed).clamp(-period, period);
        self.at += period + missed + drift * 0.02;
        self.at
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REFRESH: f64 = 1000. / 60.;

    fn clock() -> FrameClock {
        let mut clock = FrameClock::new();
        clock.set_refresh(Some(60_000));
        clock
    }

    /// The steps between the times of frames that start at these moments.
    fn steps(clock: &mut FrameClock, starts: impl IntoIterator<Item = f64>) -> Vec<f64> {
        let times: Vec<f64> = starts.into_iter().map(|now| clock.next(now)).collect();
        times.windows(2).map(|t| t[1] - t[0]).collect()
    }

    #[test]
    fn steps_are_even_while_starts_wander() {
        let wander = [0., 4., -3., 6., 1., -4., 7., 0., 3., -2.];
        let starts = (0..600).map(|k| 100. + k as f64 * REFRESH + wander[k % wander.len()]);
        for step in steps(&mut clock(), starts) {
            assert!((step - REFRESH).abs() < 0.3, "{step}");
        }
    }

    #[test]
    fn one_slow_frame_that_the_queue_makes_up_for_leaves_no_trace() {
        let starts = (0..200).map(|k| k as f64 * REFRESH + match k { 100 => 14., 101 => 9., 102 => 3., _ => 0. });
        for step in steps(&mut clock(), starts) {
            assert!((step - REFRESH).abs() < 0.4, "{step}");
        }
    }

    #[test]
    fn a_missed_refresh_is_made_good_once() {
        let starts = (0..200).map(|k| k as f64 * REFRESH + if k >= 100 { REFRESH } else { 0. });
        let steps = steps(&mut clock(), starts);
        assert_eq!(steps.iter().filter(|&&s| s > 1.5 * REFRESH).count(), 1);
        assert!((steps.iter().sum::<f64>() - 200. * REFRESH).abs() < 1.);
    }

    #[test]
    fn a_long_stall_is_made_good_at_once() {
        let starts = (0..20).map(|k| k as f64 * REFRESH + if k >= 10 { 5. * REFRESH } else { 0. });
        let steps = steps(&mut clock(), starts);
        assert!((steps[9] - 6. * REFRESH).abs() < 2., "{}", steps[9]);
        assert!(steps[10..].iter().all(|s| (s - REFRESH).abs() < 2.));
    }

    #[test]
    fn keeps_time_with_frames_slower_than_the_display() {
        let steps = steps(&mut clock(), (0..400).map(|k| k as f64 * 25.));
        assert!((steps.iter().sum::<f64>() - 399. * 25.).abs() < 2. * REFRESH);
        assert!(steps.iter().all(|&s| s > 0.9 * REFRESH && s < 2.2 * REFRESH));
    }

    #[test]
    fn follows_a_display_that_is_a_little_slower_than_it_says() {
        let real = 1000. / 59.94;
        let mut clock = clock();
        let mut last = 0.;
        for k in 0..6000 {
            last = clock.next(k as f64 * real) - k as f64 * real;
        }
        assert!(last.abs() < 2., "{last}");
    }

    #[test]
    fn without_a_known_display_frames_get_the_moment_they_start_at() {
        let mut clock = FrameClock::new();
        assert_eq!([3., 17., 18.].map(|now| clock.next(now)), [3., 17., 18.]);
    }

    #[test]
    fn starts_again_after_a_pause() {
        let mut clock = clock();
        clock.next(0.);
        clock.next(16.);
        assert_eq!(clock.next(5000.), 5000.);
    }
}
