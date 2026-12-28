//! Spend spare refreshes on distant masonry. Keep screen coverage,
//! shaded characters and the wet-street reflection independent of this.
//! Each observation is one completed display flip. Neither a simulated
//! frame clock nor an average reported by the USB host drives detail.
use crate::city::WALK_BUDGET;
use crate::walk::Pose;

const LOW: u32 = 70_000;
const HIGH: u32 = 121_000;
const INITIAL_PRESSURE: i32 = 448;

pub struct Detail {
    target: u32,
    active: u32,
    pressure: i32,
    last: Option<u32>,
    cooldown: u32,
    last_pose: Option<Pose>,
    moving: bool,
    wet_pan: u8,
    excess: u32,
}

impl Default for Detail {
    fn default() -> Self {
        Self {
            target: WALK_BUDGET,
            active: WALK_BUDGET,
            pressure: INITIAL_PRESSURE,
            last: None,
            cooldown: 0,
            last_pose: None,
            moving: true,
            wet_pan: 0,
            excess: 0,
        }
    }
}

impl Detail {
    // The reflected street and nearby multi-stream skinned vertices occupy
    // the same geometry pipe. Reserve some of the variable work up front,
    // before the previous view's display times have been observed.
    pub fn budget(
        &mut self,
        p: Pose,
        reflection: f32,
        nearby: u32,
        forecast: u32,
        previous_batches: usize,
    ) -> u32 {
        let mut cut = self.last_pose.is_none();
        let mut turning = false;
        self.moving = match self.last_pose.replace(p) {
            None => true,
            Some(old) => {
                let d = (old.eye[0] - p.eye[0]).abs()
                    + (old.eye[1] - p.eye[1]).abs()
                    + (old.eye[2] - p.eye[2]).abs();
                let yaw = p.yaw - old.yaw;
                let a = if yaw.abs() < 3. {
                    yaw.abs()
                } else {
                    yaw.sin().abs() + (1. - yaw.cos())
                };
                let delta = a + (old.pitch - p.pitch).abs() + (p.fov - old.fov).abs() * 0.02;
                cut = d > 1.4 || delta > 0.41;
                turning = a >= 0.008;
                d > 0.002 || delta > 0.0007
            }
        };
        if cut {
            self.target = self.target.min(WALK_BUDGET);
            self.pressure = INITIAL_PRESSURE;
            self.cooldown = 10;
        }
        let wet = reflection.clamp(0., 1.);
        let ceiling = HIGH - (wet * 18_000.) as u32;
        // During a quick orbit two visibility lists can change together.
        // With the full wet reflection, rare three-refresh intervals on
        // hardware clustered above 95k city triangles. Hold a small margin
        // for eight updates to avoid pumping near the stick threshold.
        // The classic viewer supplies no walking batches.
        self.wet_pan = if cut || previous_batches == 0 || wet < 0.6 {
            0
        } else if turning && wet >= 0.68 {
            8
        } else {
            self.wet_pan.saturating_sub(1)
        };
        let pan_limit = if self.wet_pan > 0 { 91_500 } else { HIGH };
        // Long sight lines submit many small batches for the same number
        // of triangles. In addition to the crowd, reserve about 60 triangles
        // per extra candidate after the 3/4 scale below. Ignore the previous
        // frustum on cuts. The measured pressure can still earn detail back.
        let batches = if cut {
            0
        } else {
            previous_batches.saturating_sub(672).min(200) as u32 * 80
        };
        let extra = nearby.saturating_sub(8500).min(24_000) + batches;
        // Reserve earlier on approach. Release the reserve more slowly.
        self.excess = if cut {
            extra
        } else {
            extra.clamp(self.excess.saturating_sub(410), self.excess + 2200)
        };
        // A close passer-by can add 14,300 triangles in a single flip.
        // Each vertex uses four pose streams plus UVs. Leave the first
        // model in the normal budget, then reserve up to four masonry
        // triangles per additional skinned triangle. Anticipate a pair
        // entering view so we rarely need the immediate safety limit.
        let safe = |count: u32| {
            HIGH.saturating_sub(count.saturating_sub(18_500).saturating_mul(4))
                .max(LOW)
        };
        let upcoming = if self.moving && forecast >= 24_000 {
            safe(forecast)
        } else {
            HIGH
        };
        let limit = self
            .target
            .min(ceiling)
            .saturating_sub(self.excess * 3 / 4)
            .min(upcoming)
            .min(pan_limit)
            .max(LOW);
        self.active = if cut {
            // Wet cuts swap the reflected and main visibility sets together.
            limit.min(WALK_BUDGET - (wet * 16_000.) as u32)
        } else {
            let step = if self.active > upcoming.min(pan_limit) {
                3000
            } else {
                1600
            };
            limit.clamp(self.active.saturating_sub(step), self.active + 360)
        }
        .min(safe(nearby));
        self.active
    }
    pub fn present(&mut self, confirmed: bool, blank: u32, drawn: u32) {
        let Some(previous) = self.last.replace(blank) else {
            return;
        };
        let interval = blank.wrapping_sub(previous);
        if !confirmed || interval == 0 || interval > 12 {
            self.pressure = INITIAL_PRESSURE;
            self.cooldown = 20;
            return;
        }
        self.cooldown = self.cooldown.saturating_sub(interval);
        // Fraction of frames that consumed the second refresh, in Q10.
        self.pressure += ((if interval > 1 { 1024 } else { 0 }) - self.pressure) / 12;
        if interval >= 3 {
            self.target = self.active.saturating_sub(8200).max(LOW);
            self.cooldown = 120;
        } else if self.pressure > 636 {
            let loss = if self.pressure > 762 { 1560 } else { 590 };
            self.target = self
                .target
                .min(self.active + self.excess * 3 / 4)
                .saturating_sub(loss)
                .max(LOW);
            self.cooldown = 42;
        } else if self.moving
            && self.cooldown == 0
            && self.pressure < 333
            && drawn >= self.active * 9 / 10
        {
            self.target = (self.target + 270).min(HIGH);
        }
        // An empty alley gives no estimate for the next full street view.
        if drawn < self.active * 4 / 5 && self.target > WALK_BUDGET {
            self.target = self.target.saturating_sub(520).max(WALK_BUDGET);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pose(x: f32) -> Pose {
        Pose {
            eye: [x, 0., 1.6],
            yaw: 0.,
            pitch: 0.,
            fov: 49.,
        }
    }
    #[test]
    fn detail_reacts_to_pressure_and_recovers_after_motion() {
        let mut quality = Detail::default();
        let mut n = u32::MAX - 40;
        for i in 0..96 {
            let budget = quality.budget(pose(i as f32 * 0.03), 0., 0, 0, 0);
            n = n.wrapping_add(1);
            quality.present(true, n, budget);
        }
        assert!(quality.active > WALK_BUDGET);
        let high = quality.active;
        for _ in 0..42 {
            let budget = quality.budget(pose(3.), 1., 11_000, 11_000, 0);
            n = n.wrapping_add(2);
            quality.present(true, n, budget);
        }
        let low = quality.active;
        assert!(low >= LOW && low < high - 16_000);
        for _ in 0..125 {
            let b = quality.budget(pose(3.), 1., 11_000, 11_000, 0);
            n += 1;
            quality.present(true, n, b);
        }
        assert!(quality.active <= low);
        for i in 0..240 {
            let b = quality.budget(pose(3. + i as f32 * 0.024), 0., 0, 0, 0);
            n += 1;
            quality.present(true, n, b);
        }
        assert_eq!(quality.active, HIGH);
    }
    #[test]
    fn dense_streets_reserve_gradually_and_discard_stale_views() {
        let mut q = Detail::default();
        let mut last = q.budget(pose(0.), 0., 0, 0, 900);
        assert_eq!(last, WALK_BUDGET);
        for _ in 0..20 {
            let active = q.budget(pose(0.), 0., 0, 0, 820);
            assert!((last.saturating_sub(1600)..=last).contains(&active));
            last = active;
        }
        assert!(last < WALK_BUDGET - 6000 && last > WALK_BUDGET * 9 / 10);
        assert_eq!(q.budget(pose(0.), 0., 0, 0, 820), last);
        for _ in 0..40 {
            let active = q.budget(pose(0.), 0., 0, 0, 300);
            assert!((last..=last + 360).contains(&active));
            last = active;
        }
        assert_eq!(last, WALK_BUDGET);
        assert_eq!(q.budget(pose(3.), 0., 0, 0, 900), WALK_BUDGET);
    }
    #[test]
    fn reserve_on_initial_and_abrupt_wet_views() {
        let mut q = Detail::default();
        let wet_cut = WALK_BUDGET - 16_000;
        assert_eq!(q.budget(pose(0.), 1., 0, 0, 0), wet_cut);
        assert_eq!(q.budget(pose(0.), 1., 0, 0, 0), wet_cut + 360);
        assert_eq!(q.budget(pose(10.), 0., 0, 0, 0), WALK_BUDGET);
        let near = q.budget(pose(20.), 1., 35000, 35000, 0);
        assert!(near >= LOW && near <= wet_cut);
        assert!(q.budget(pose(20.), 0., 0, 0, 0) <= near + 360);
    }
    #[test]
    fn a_second_face_reserves_geometry_before_crossing_the_frustum() {
        let mut q = Detail::default();
        for i in 1..=120 {
            let b = q.budget(pose(i as f32 * 0.02), 0., 0, 0, 0);
            q.present(true, i, b);
        }
        let previous = q.active;
        assert!(previous > 105_000);
        // The man in a raincoat is visible. The next person is about
        // to enter from the right. The cap should arrive in small steps.
        for i in 1..=17 {
            let old = q.active;
            let b = q.budget(pose(2.4 + i as f32 * 0.02), 0., 17_410, 30_802, 156);
            assert!((old.saturating_sub(3000)..=old).contains(&b));
        }
        let before = q.active;
        assert!((LOW..=76_000).contains(&before));
        let during = q.budget(pose(2.75), 0., 30_802, 30_802, 156);
        assert_eq!(during, before);
        let after = q.budget(pose(2.79), 0., 0, 0, 0);
        assert!(after <= during + 360);
        // A sharp cut cannot rely on the previous frustum's forecast.
        assert_eq!(q.budget(pose(55.), 0., 35_000, 35_000, 0), LOW);
    }

    #[test]
    fn wet_pans_leave_room_for_the_second_view() {
        let mut q = Detail::default();
        let mut p = pose(0.);
        q.budget(p, 0., 0, 0, 350);
        for _ in 0..10 {
            p.yaw += 0.02;
            assert_eq!(q.budget(p, 0., 0, 0, 350), WALK_BUDGET);
        }
        for _ in 0..5 {
            let prev = q.active;
            p.yaw += 0.02;
            let b = q.budget(p, 0.85, 0, 0, 350);
            assert!((prev - 3000..=prev).contains(&b));
        }
        assert_eq!(q.active, 91_500);
        for _ in 0..7 {
            p.yaw += 0.004;
            assert_eq!(q.budget(p, 1., 0, 0, 230), 91_500);
        }
        assert_eq!(q.budget(p, 1., 0, 0, 230), 91_860);
        for _ in 0..26 {
            q.budget(p, 1., 0, 0, 230);
        }
        assert_eq!(q.active, WALK_BUDGET);
        p.yaw += 0.017;
        assert_eq!(q.budget(p, 1., 0, 0, 0), WALK_BUDGET);
        p.yaw += std::f32::consts::TAU;
        assert_eq!(q.budget(p, 1., 0, 0, 290), WALK_BUDGET);
        p.yaw += 0.02;
        assert_eq!(q.budget(p, 1., 0, 0, 290), WALK_BUDGET - 3000);
        assert_eq!(q.budget(pose(7.), 0., 0, 0, 350), WALK_BUDGET);
    }

    #[test]
    fn idle_and_unconfirmed_flips_cannot_inflate_detail() {
        let mut q = Detail::default();
        for i in 0..270 {
            let b = q.budget(pose(0.), 0., 0, 0, 0);
            assert_eq!(b, WALK_BUDGET);
            q.present(i % 19 != 0, i, b);
        }
        assert_eq!(q.target, WALK_BUDGET);
        q.present(true, 272, WALK_BUDGET);
        assert!(q.target < WALK_BUDGET);
    }
}
