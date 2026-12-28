//! Rain, the glow of lamps, and the light map: the ground around the camera
//! from above, with the shade of everybody on it and the light of the cars.
use super::*;
use crate::paint::{Corner, End};
use crate::walk::Walk;

const EDGE: u32 = 384;
/// Metres across the light map.
const SIDE: f32 = 21.;
/// Clip units to a metre.
const K: f32 = 2. / SIDE;
const DROPS: usize = 2560;
/// Metres across the box of rain that moves with the camera.
const BOX: f32 = 18.;

pub(super) struct Weather {
    atlas: Target,
    center: [f32; 2],
    /// Circles in which the light map has something, and whether it is light.
    marks: Vec<([f32; 2], f32, bool)>,
    patches: Vec<Corner>,
    drops: Vec<[f32; 4]>,
    ends: Vec<End>,
    patch: usize,
    rain: usize,
    flare: usize,
}
fn byte(v: f32) -> u8 {
    v.clamp(0., 255.) as u8
}

impl Weather {
    pub(super) unsafe fn new(
        paint: &mut Paint,
        ram: &mut Arena,
        vram: &mut Arena,
    ) -> Result<Self, String> {
        let atlas = Target::new(
            vram,
            ram,
            EDGE,
            EDGE,
            ColorFormat::Rgba8,
            Msaa::None,
            Depth::None,
        )?;
        paint.map("moving", atlas.texture);
        let mut seed = 19793u32;
        let mut uniform = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            ((seed >> 8) as f32) * (1. / 16777216.)
        };
        let drops = (0..DROPS)
            .map(|_| [uniform(), uniform(), uniform(), uniform()])
            .collect();
        Ok(Self {
            atlas,
            center: [0.; 2],
            marks: Vec::new(),
            patches: Vec::new(),
            drops,
            ends: Vec::with_capacity(DROPS * 2),
            patch: paint.bundle.material("patch")?,
            rain: paint.bundle.material("rain")?,
            flare: paint.bundle.material("flare")?,
        })
    }
    fn spot(&self, at: Vec3) -> [f32; 2] {
        [(at[0] - self.center[0]) * K, (self.center[1] - at[1]) * K]
    }
    /// Marks weaken towards the edge of the map.
    fn fade(&self, at: Vec3) -> f32 {
        let [x, y] = self.spot(at);
        1. - ramp(x.abs().max(y.abs()), 0.74, 1.06)
    }
    /// An ellipse that is dark (`shade`) or lit (`light`), `cover` strong.
    fn mark(
        &mut self,
        at: Vec3,
        yaw: f32,
        [long, wide]: [f32; 2],
        [shade, light, cover]: [f32; 3],
    ) {
        let (s, c) = yaw.sin_cos();
        let [x, y] = self.spot(at);
        let (k, across) = (K * long, K * wide);
        Corner::quad(
            &mut self.patches,
            [x, y, 0.],
            [k * c, -k * s, 0.],
            [across * s, across * c, 0.],
            [byte(shade), byte(light), 0, byte(cover)],
        );
        self.marks
            .push(([at[0], at[1]], long.max(wide), light > 0.));
    }
    /// Prepares the light map for this camera.
    pub(super) fn prepare(
        &mut self,
        paint: &mut Paint,
        cam: &Camera,
        people: &actors::People,
        cars: &rigid::Rigid,
        beams: bool,
    ) {
        self.marks.clear();
        self.patches.clear();
        // Whole texels: shade that stands still must not crawl under a camera
        // that moves by less.
        let texel = EDGE as f32 / SIDE;
        self.center = [0, 1]
            .map(|k| ((cam.eye[k] + cam.axes[2][k] * 4.95) * texel).round() / texel);
        paint.set("mapScale", 1. / SIDE);
        let centre = [0, 1].map(|k| (cam.eye[k] - self.center[k]) / SIDE + 0.5);
        paint.set_all("mapCentre", &centre);
        for b in &people.bodies {
            let fade = self.fade(b.pos);
            if fade == 0. {
                continue;
            }
            self.mark(b.pos, b.yaw, [0.83, 0.68], [222., 0., 79. * fade]);
            for foot in b.feet {
                let down = 1. - ramp(foot[2], 0.12, 0.48);
                self.mark(foot, b.yaw, [0.31, 0.183], [236., 0., 181. * fade * down]);
            }
            let k = b.canopy.spread;
            if k > 0.05 {
                let size = [0.6 + 0.46 * k, 0.6 + 0.48 * k];
                self.mark(b.pos, b.yaw, size, [185., 0., 46. * fade * k]);
            }
            // The silhouette is longer than the body is wide.
            self.marks.push(([b.pos[0], b.pos[1]], 4., false));
        }
        for (at, yaw) in cars.places() {
            let [x, y] = self.spot(at);
            if x.abs().max(y.abs()) > 2.4 {
                continue;
            }
            let (s, c) = yaw.sin_cos();
            let beside = |ahead: f32, side: f32| {
                [
                    at[0] + c * ahead - s * side,
                    at[1] + s * ahead + c * side,
                    at[2],
                ]
            };
            self.mark(at, yaw, [3.61, 1.68], [245., 0., 196.]);
            for side in [-1., 1.] {
                if beams {
                    let (far, near) = (beside(7.2, side * 0.91), beside(5.45, side * 0.78));
                    self.mark(far, yaw, [5.34, 1.87], [0., 171., 194.]);
                    self.mark(near, yaw, [3.31, 0.65], [0., 206., 85.]);
                }
                for axle in [-1.42, 1.48] {
                    self.mark(beside(axle, side * 0.8), yaw, [0.54, 0.32], [250., 0., 161.]);
                }
            }
        }
        let half = SIDE * 0.5;
        let [cx, cy] = self.center;
        self.marks
            .retain(|([x, y], r, _)| (x - cx).abs() < half + r && (y - cy).abs() < half + r);
    }
    /// What of the light map falls into a box: 0 nothing, 1 shade, 2 beams too.
    pub(super) fn touches(&self, center: Vec3, half: Vec3) -> usize {
        self.marks
            .iter()
            .filter(|([x, y], r, _)| {
                (x - center[0]).abs() < half[0] + r && (y - center[1]).abs() < half[1] + r
            })
            .map(|(_, _, lit)| 1 + *lit as usize)
            .max()
            .unwrap_or(0)
    }
    pub(super) unsafe fn ground(
        &mut self,
        paint: &mut Paint,
        people: &actors::People,
    ) -> Result<(), String> {
        if self.marks.is_empty() {
            return Ok(());
        }
        let ctx = g::vita2d_get_context();
        self.atlas.begin(ctx, 1.)?;
        let half = EDGE as f32 * 0.5;
        g::sceGxmSetViewport(ctx, half, half, half, -half, 0.5, 0.5);
        g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
        let result = self.shades(paint, people);
        self.atlas.end(ctx, None);
        result
    }
    unsafe fn shades(&self, paint: &mut Paint, people: &actors::People) -> Result<(), String> {
        paint.sprites(self.patch, &Corner::fill([0, 0, 0, 255]))?;
        for b in &people.bodies {
            let dark = self.fade(b.pos) * b.light.shade * 0.7;
            if dark > 0.02 {
                people.shade(paint, b, self.spot(b.pos), K, dark)?;
            }
        }
        paint.sprites(self.patch, &self.patches)
    }

    /// Rain and glows, over everything else.
    pub(super) unsafe fn sky(
        &mut self,
        paint: &mut Paint,
        cam: &Camera,
        w: &Walk,
        field: &Field,
        air: &Air,
        cars: &rigid::Rigid,
    ) -> Result<(), String> {
        if w.classic {
            return Ok(());
        }
        let from_eye = cam.place([[1., 0., 0.], [0., 1., 0.], [0., 0., 1.]], [0.; 3]);
        paint.slots.clip.put(&mut paint.values, from_eye);
        if air.rain > 0.002 {
            self.drops(paint, cam, field, air)?;
        }
        let mut glows = Vec::new();
        let [x, y, forward] = cam.axes;
        let (x, y) = (scale(x, cam.tan[0]), scale(y, cam.tan[1]));
        let mut glow = |at: Vec3, radius: f32, power: f32, rings: [(f32, [u8; 3], f32); 3]| {
            let d = sub(at, cam.eye);
            if dot(d, forward) < 0.6 || !cam.sees(at, radius * 2.4) {
                return;
            }
            // In front of the lamp's own glass.
            let d = scale(d, 1. - 0.34 / length(d).max(0.7));
            for (k, [r, g, b], alpha) in rings {
                let (a, b0) = (scale(x, radius * k), scale(y, radius * k));
                Corner::quad(&mut glows, d, a, b0, [r, g, b, byte(alpha * power)]);
            }
        };
        for (n, lamp) in field.lamps.iter().enumerate() {
            let far = length(sub(lamp.at, cam.eye));
            let power = air.lamps[Field::circuit(n)] * (1. - ramp(far, 18., 42.));
            if power > 0.01 {
                glow(
                    lamp.at,
                    0.48 + 0.017 * far,
                    power,
                    [
                        (2.4, [255, 156, 74], 34.),
                        (0.9, [255, 213, 137], 84.),
                        (0.34, [255, 246, 213], 190.),
                    ],
                );
            }
        }
        if air.beams {
            for (at, toward) in cars.lenses() {
                let d = sub(at, cam.eye);
                let far = length(d);
                // Brightest when it points at the eye.
                let power = ramp(-dot(d, toward) / far.max(0.1), 0.12, 0.96)
                    * (1. - ramp(far, 40., 70.));
                if power > 0. {
                    glow(
                        at,
                        0.13 + 0.011 * far,
                        power,
                        [
                            (3.1, [176, 206, 255], 46.),
                            (1.15, [214, 230, 255], 128.),
                            (0.5, [255, 255, 255], 235.),
                        ],
                    );
                }
            }
        }
        paint.sprites(self.flare, &glows)
    }
    unsafe fn drops(
        &mut self,
        paint: &mut Paint,
        cam: &Camera,
        field: &Field,
        air: &Air,
    ) -> Result<(), String> {
        let t = air.seconds;
        let wind = (t * 0.37).sin() * 0.16;
        let tail = [-0.013 + wind * 0.009, 0.004, 0.104];
        let moved = [(t * 0.91 - cam.eye[0]) / BOX, (-t * 0.284 - cam.eye[1]) / BOX];
        let moved = moved.map(|v| v - v.floor());
        let forward = cam.axes[2];
        self.ends.clear();
        let count = (DROPS as f32 * air.rain.min(1.)) as usize;
        for &[x, y, z, r] in &self.drops[..count] {
            let dx = ((x + moved[0]).fract() - 0.5) * BOX;
            let dy = ((y + moved[1]).fract() - 0.5) * BOX;
            let along = dx * forward[0] + dy * forward[1];
            if !(-1.0..=10.0).contains(&along) {
                continue;
            }
            // Rain stays out from under the vaults.
            let (floor, open) = field.ground(cam.eye[0] + dx, cam.eye[1] + dy);
            if open < 0.36 {
                continue;
            }
            let fall = t * (1.13 + 0.22 * r) + 1. - z;
            let at = [
                dx,
                dy,
                floor + (1. - fall.fract()) * 6.7 - cam.eye[2],
            ];
            let far = dot(at, forward);
            if far < 0.45 || !cam.sees(add(cam.eye, at), 0.1) {
                continue;
            }
            let strength = ramp(far, 0.48, 1.46)
                * (1. - ramp(far, 6., 10.))
                * open
                * (0.58 + 0.42 * r);
            let tint = [255, 255, 255, byte(255. * strength)];
            let end = add(at, scale(tail, 0.56 + r * 0.59));
            self.ends.extend([at, end].map(|at| End { at, tint }));
        }
        // On the screen: a share of what the sky and the lamps send.
        let light = add(scale(air.sky, 0.22), scale(air.lamp(), 0.1 * air.lamps[1]));
        paint.set_all("rainColour", &light.map(|v| v.sqrt().min(0.42)));
        paint.lines(self.rain, &self.ends, 1)
    }
}
