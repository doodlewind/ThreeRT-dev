//! Which places a renderer has ready for a camera that moves.
use crate::{Still, Vec3};

/// Seconds ahead of a camera that moves.
const AHEAD: [f32; 3] = [0.35, 0.8, 1.4];

impl Still {
    /// The number of the square under the eye, or of the nearest one, then those
    /// of the squares it gets to at its `speed`, then those beside it: each with
    /// where the eye would be there.
    pub fn around(&self, eye: Vec3, speed: Vec3) -> Vec<(usize, Vec3)> {
        let mut out = vec![(self.row(eye).unwrap_or_else(|| self.nearest(eye)), eye)];
        let mut add = |at: Vec3| {
            if let Some(n) = self.row(at).filter(|n| out.iter().all(|(have, _)| have != n)) {
                out.push((n, at));
            }
        };
        for t in AHEAD {
            add(std::array::from_fn(|k| eye[k] + speed[k] * t));
        }
        // The ground's own axes, along which the squares lie.
        for axis in self.ground {
            for step in [self.square, -self.square] {
                add(std::array::from_fn(|k| eye[k] + axis[k] * step));
            }
        }
        out
    }
}
