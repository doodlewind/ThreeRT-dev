//! Umbrella in the walker's local frame. Keep the handle on the animated
//! wrist and use the same pose for the street, the reflection and the shade.
use crate::lighting::ramp;

#[derive(Clone, Copy, Default)]
pub(crate) struct Canopy {
    pub pitch: f32,
    pub roll: f32,
    pub spread: f32,
}

impl Canopy {
    pub fn at(amount: f32) -> Self {
        let t = ramp(amount, 0., 1.);
        // Lifting a furled umbrella straight to its final angle swings the
        // pleats through the face. Open it forward and to the side first.
        // Both halves meet at rest. Reversing the weather retraces the arc.
        let raise = ramp(t, 0., 0.5);
        let settle = ramp(t, 0.5, 1.);
        Self {
            pitch: 2.537 - 2.847 * raise + 0.62 * (raise - settle),
            roll: -0.23 + 0.47 * settle,
            spread: ramp(t, 0.24, 0.75),
        }
    }
}

#[cfg(test)]
#[path = "canopy_test.rs"]
mod bounds;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloth_opens_before_the_handle_tips_inward() {
        let a = Canopy::at(0.);
        let b = Canopy::at(0.5);
        let c = Canopy::at(1.);
        assert_eq!([a.pitch, a.roll, a.spread], [2.537, -0.23, 0.]);
        assert!((b.pitch - 0.31).abs() < 1e-6 && b.roll == a.roll);
        assert!((0.5..0.55).contains(&b.spread));
        assert_eq!(
            [c.pitch, c.roll, c.spread],
            [2.537 - 2.847, -0.23 + 0.47, 1.]
        );
        let mut last = a;
        for step in 1..=2048 {
            let p = Canopy::at(step as f32 / 2048.);
            assert!(p.pitch <= last.pitch && p.roll >= last.roll && p.spread >= last.spread);
            assert!(last.pitch - p.pitch < 0.0051);
            if p.pitch <= 0. {
                assert_eq!(p.spread, 1.);
            }
            last = p;
        }
    }
}
