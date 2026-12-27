//! Light from tracing has the range of the world, so a picture has to adapt to
//! its own: as three's `autoExposure` in packages/three does. A renderer that
//! has no light left to look at, but the bytes on the display, reads a few of
//! those.

/// Places that are measured: so many across and down.
pub const GLANCE: [usize; 2] = [32, 18];

/// What the app asks of every renderer.
#[derive(Clone, Copy, Debug)]
pub struct Metering {
    /// The mean of a picture, before the display's curve.
    pub grey: f32,
    /// The least and the most it may be multiplied by.
    pub least: f32,
    pub most: f32,
    /// Seconds for half of the way to a brighter picture, and to a darker one.
    pub brighten: f32,
    pub dim: f32,
}
pub struct Meter {
    like: Metering,
    stops: f32,
    /// What the pictures were exposed with that are still on their way, the next
    /// one to be measured first.
    shown: Vec<f32>,
    settling: usize,
    /// The logarithm of the light behind each grey of the display.
    behind: Vec<f32>,
    weights: Vec<f32>,
}
impl Meter {
    /// `light`: what is behind a grey of the display, 0 to 1. `late`: after so many
    /// calls of `meter` its picture is the one with today's `gain`, 1 at least.
    pub fn new(like: Metering, late: usize, light: impl Fn(f32) -> f32) -> Self {
        let behind = (0..256).map(|n| light((n as f32 / 255.0).min(0.999)).max(1e-6).log2()).collect();
        let weights = (0..GLANCE[0] * GLANCE[1]).map(|n| {
            let at = |n: usize, of: usize| (n as f32 + 0.5) / of as f32 - 0.5;
            let (x, y) = (at(n % GLANCE[0], GLANCE[0]), at(n / GLANCE[0], GLANCE[1]));
            // The middle counts most.
            (-9.0 * (x * x + y * y)).exp() + 0.17
        });
        Self { stops: 0.6, shown: vec![0.6; late.max(1)], settling: 3 * late.max(1), behind, weights: weights.collect(), like }
    }
    /// Multiply the light by this.
    pub fn gain(&self) -> f32 {
        self.stops.exp2()
    }
    pub fn stops(&self) -> f32 {
        self.stops
    }
    /// Another place, or another hour: the next pictures find their light at once.
    pub fn cut(&mut self) {
        self.settling = 3 * self.shown.len();
    }
    /// Which pixels to look at: others in each frame, so that nothing small goes
    /// unseen for long.
    pub fn places([wide, high]: [usize; 2], frame: usize) -> impl Iterator<Item = [usize; 2]> {
        let cell = [wide / GLANCE[0], high / GLANCE[1]];
        (0..GLANCE[0] * GLANCE[1]).map(move |n| {
            let turn = n.wrapping_mul(7).wrapping_add(frame.wrapping_mul(11));
            [n % GLANCE[0] * cell[0] + turn % cell[0], n / GLANCE[0] * cell[1] + turn / cell[0] % cell[1]]
        })
    }
    pub fn grey([r, g, b]: [u8; 3]) -> u8 {
        ((r as u32 * 54 + g as u32 * 183 + b as u32 * 19) >> 8) as u8
    }
    /// Once a frame, with the greys of the picture on the display, `dt` seconds
    /// after the last one.
    pub fn meter(&mut self, dt: f32, greys: impl Iterator<Item = u8>) {
        let with = self.shown[0];
        let (mut sum, mut all) = (0.0, 0.0);
        for (grey, w) in greys.zip(&self.weights) {
            // A lamp is far brighter than what it lights, and the sky than a street: neither decides alone.
            sum += w * (self.behind[grey as usize] - with).clamp(-10.0, 3.0);
            all += w;
        }
        if all > 0.0 {
            let goal = (self.like.grey.log2() - sum / all).clamp(self.like.least.log2(), self.like.most.log2());
            if self.settling > 0 {
                self.settling -= 1;
                // The first ones still show what was there before.
                if self.settling <= self.shown.len() {
                    self.stops = goal;
                }
            } else {
                let half = if goal > self.stops { self.like.brighten } else { self.like.dim };
                self.stops += (goal - self.stops) * (1.0 - (-dt / half).exp2());
            }
        }
        self.shown.remove(0);
        self.shown.push(self.stops);
    }
}
