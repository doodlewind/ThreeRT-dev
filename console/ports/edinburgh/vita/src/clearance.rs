//! Keep the third-person eye out of the passing crowd. The original game
//! already checks the whole camera arm against buildings and vehicles. A
//! pedestrian can walk directly through its endpoint, even behind the player.
//! Keep the tested horizontal position and clear a path above the head.

use super::Pose;
use crate::walk::PACKET;

#[derive(Default)]
pub(crate) struct Clearance {
    previous: Option<[f32; 4]>,
    lift: f32,
}

fn smooth(x: f32) -> f32 {
    let u = x.clamp(0., 1.);
    u * u * (3. - 2. * u)
}

impl Clearance {
    pub fn update(&mut self, pose: &mut Pose, s: &[f32; PACKET], dt: f32, cut: bool) {
        let [x, y, z] = pose.eye;
        let jump = cut
            || dt <= 0.
            || self.previous.is_none_or(|[a, b, t, stop]| {
                (x - a).powi(2) + (y - b).powi(2) > 1.5 * 1.5 || t > s[22] + 0.1 || stop != s[24]
            });
        self.previous = Some([x, y, s[22], s[24]]);

        let mut target = 0.0f32;
        let mut required = 0.0f32;
        for p in s[48..].chunks_exact(6) {
            let d2 = (p[0] - x).powi(2) + (p[1] - y).powi(2);
            if d2 > 25. || p[2] < 70. {
                continue;
            }
            // Relative to each walker's own pavement. All packed head
            // vertices, including the largest actor scale, fit within a
            // 0.315 m radius and 1.855 m height. Allow over 0.20 m for
            // the camera's *whole* near rectangle. Open the extra margin
            // before the canopy finishes unfolding.
            let umbrella = smooth((p[5] - 0.065) / 0.30);
            let lift = p[2] + 2.09 + 0.29 * umbrella - z;
            if lift <= 0. {
                continue;
            }
            let gap = d2.sqrt() - (0.54 + 0.54 * umbrella);
            // Start sooner when looking up from near the ground. Combine
            // adjacent walkers with max, so passing a pair never doubles
            // the height. The inner limit also covers an abrupt reversal.
            let lead = (1.61 + (lift - 0.5).max(0.)).min(3.78);
            target = target.max(lift * (1. - smooth(gap / lead)));
            required = required.max(lift * (1. - smooth(gap / 0.27)));
        }
        if target == 0. && (jump || self.lift == 0.) {
            self.lift = 0.;
            return;
        }

        let (sy, cy) = pose.yaw.sin_cos();
        let depth = ((s[6] - x) * cy + (s[7] - y) * sy).max(0.9);
        self.lift = if jump {
            target
        } else {
            let rate = if target > self.lift { 24. } else { 6. };
            let step = (target - self.lift) * (1. - (-dt * rate).exp());
            let limit = dt * 1.18 * depth.clamp(1., 3.);
            required.max(self.lift + step.clamp(-limit, limit))
        };
        if self.lift < 0.00085 && required == 0. {
            self.lift = 0.;
            return;
        }
        let h = s[8] + 1.5 - z;
        // Difference of the elevation angles to the same point on the
        // traveller. Preserve its screen row through the lift. Floor the
        // depth above for the tight over-the-helmet shot by a wall.
        pose.eye[2] += self.lift;
        pose.pitch -= (depth * self.lift).atan2(depth * depth + h * (h - self.lift));
    }
}

/// USB-only audit. Measure against the actual view after all camera overrides.
/// There is one pending submission as the previous buffer reaches the screen.
#[cfg(any(test, feature = "usb"))]
#[derive(Default, Clone, Copy)]
pub(crate) struct EyeSample {
    fov: f32,
    lift: i32,
    nearby: Option<[i32; 3]>,
}

#[cfg(any(test, feature = "usb"))]
impl EyeSample {
    pub fn from_view(pose: Pose, s: &[f32; PACKET], classic: bool) -> Self {
        if classic {
            return Self::default();
        }
        let [x, y, z] = pose.eye;
        let mut peak = 0.;
        let mut radius = 0.;
        for p in s[48..].chunks_exact(6) {
            let d2 = (p[0] - x) * (p[0] - x) + (p[1] - y) * (p[1] - y);
            if d2 <= 0.53 * 0.53 && p[2] >= 70. && p[2] > peak {
                peak = p[2];
                radius = d2.sqrt();
            }
        }
        let mm = |d: f32| (1000. * d).floor() as i32;
        Self {
            fov: pose.fov,
            lift: mm(z - s[2]),
            nearby: (peak > 0.).then(|| [mm(radius), mm(s[2] - peak), mm(z - peak)]),
        }
    }
}

#[cfg(any(test, feature = "usb"))]
#[derive(Default)]
pub(crate) struct EyeTrace {
    pending: Option<EyeSample>,
    pub count: usize,
    pub lifted: usize,
    pub peak_mm: i32,
    pub max_fov: f32,
    pub near: Vec<[i32; 4]>,
}

#[cfg(any(test, feature = "usb"))]
impl EyeTrace {
    pub fn submit(&mut self, sample: EyeSample) {
        if let Some(displayed) = self.pending.replace(sample) {
            self.lifted += (displayed.lift > 0) as usize;
            self.peak_mm = self.peak_mm.max(displayed.lift);
            self.max_fov = self.max_fov.max(displayed.fov);
            if let Some([r, before, after]) = displayed.nearby {
                self.near.push([self.count as i32, r, before, after]);
            }
            self.count += 1;
        }
    }

    pub fn advance(&mut self) {
        self.count = 0;
        self.lifted = 0;
        self.peak_mm = 0;
        self.max_fov = 0.;
        self.near.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scene() -> (Pose, [f32; PACKET]) {
        let mut state = [0.; PACKET];
        state[0..9].copy_from_slice(&[0., 0., 87.6, 0., -0.1, 49., 3.2, 0.25, 86.]);
        state[50] = 86.;
        (
            Pose {
                eye: [0., 0., 87.6],
                yaw: 0.,
                pitch: -0.1,
                fov: 49.,
            },
            state,
        )
    }

    #[test]
    fn crossing_holds_screen_row_at_multiple_refresh_rates() {
        for fps in [30., 45., 60.] {
            let (camera, mut s) = scene();
            let mut control = Clearance::default();
            let mut old = camera.pitch;
            let mut close = 0;
            for i in 0..(fps * 5.) as usize {
                let t = i as f32 / fps;
                s[22] = t;
                s[48] = 4.8 - 3.2 * t;
                s[49] = 0.14;
                let mut p = camera;
                control.update(&mut p, &s, 1. / fps, false);
                let look = |a: Pose| (s[8] + 1.5 - a.eye[2]).atan2(s[6]) - a.pitch;
                assert!((look(p) - look(camera)).abs() < 0.00001);
                assert_eq!(p.eye[..2], camera.eye[..2]);
                assert_eq!((p.yaw, p.fov), (camera.yaw, camera.fov));
                assert!((p.pitch - old).abs() * fps < 0.8);
                old = p.pitch;
                if s[48].abs() < 0.5 {
                    assert!(p.eye[2] - s[50] >= 2.08);
                    close += 1;
                }
                if i == 0 || t > 4.2 {
                    assert_eq!(p.eye, camera.eye);
                }
            }
            assert!(close > 5);
        }
    }

    #[test]
    fn abrupt_pass_and_rain_use_the_highest_person() {
        let (camera, mut s) = scene();
        let mut control = Clearance::default();
        s[48] = 9.;
        control.update(&mut camera.clone(), &s, 0., true);
        s[48] = 0.52;
        s[50] = 86.23;
        s[54] = 1.02;
        s[56] = 86.16;
        s[59] = 1.;
        let mut p = camera;
        control.update(&mut p, &s, 0.001, false);
        assert!((p.eye[2] - 88.54).abs() < 0.0001);
        s[48] = 10.;
        s[54] = 10.;
        s[24] = 1.;
        p = camera;
        control.update(&mut p, &s, 1. / 60., false);
        assert_eq!(p.eye, camera.eye);
        assert_eq!(p.pitch, camera.pitch);
    }

    #[test]
    fn trace_tracks_the_preceding_submission_and_keeps_the_next_one() {
        let (camera, s) = scene();
        let mut p = camera;
        let mut trace = EyeTrace::default();
        Clearance::default().update(&mut p, &s, 0., true);
        let sample = EyeSample::from_view(p, &s, false);
        trace.submit(sample);
        assert_eq!(trace.count, 0);
        for _ in 0..120 {
            trace.submit(sample);
        }
        assert_eq!(
            (trace.count, trace.lifted, trace.near.len()),
            (120, 120, 120)
        );
        assert_eq!(trace.near[119][0], 119);
        assert!(trace.near.iter().all(|e| e[2] < 2050 && e[3] >= 2089));
        trace.advance();
        trace.submit(EyeSample::default());
        assert_eq!(trace.near.len(), 1);
        assert!(trace.peak_mm >= 489);
        assert_eq!(trace.max_fov, 49.);
        trace.submit(EyeSample::default());
        assert_eq!(trace.count, 2);
        assert_eq!(trace.lifted, 1);
    }
}
