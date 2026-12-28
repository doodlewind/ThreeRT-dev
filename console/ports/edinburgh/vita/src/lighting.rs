//! Light in the walk: what the sky, the sun and the lamps send, scaled for the
//! picture, and how much of each arrives where a model stands. The numbers of
//! the sky are the walk's own (walk/sky.ts); the materials turn them into colour.
pub use threert_still::{Meter, Metering};
pub use crate::city::{dot, sub, Vec3};
use crate::data::{asset, Reader};
use crate::state::{facts::BAKED, Sky, Weather};
use crate::walk::Walk;
use std::f32::consts::PI;

/// 0 up to `a`, 1 from `b` on, and smooth between them.
#[inline]
pub fn ramp(x: f32, a: f32, b: f32) -> f32 {
    let t = ((x - a) / (b - a)).clamp(0., 1.);
    t * t * (3. - 2. * t)
}
pub fn scale(a: Vec3, t: f32) -> Vec3 {
    a.map(|v| v * t)
}
pub fn add(a: Vec3, b: Vec3) -> Vec3 {
    std::array::from_fn(|k| a[k] + b[k])
}
pub fn length(a: Vec3) -> f32 {
    dot(a, a).sqrt()
}

/// A lamp's light on a white wall, for an irradiance of one: the scale of the
/// light that the street's vertices carry.
const LAMP: Vec3 = [1. / PI, 0.691 / PI, 0.417 / PI];

/// The light of one moment. Colours are radiance times the exposure.
pub struct Air {
    pub exposure: f32,
    /// A white floor under the whole sky, and one that faces the sun.
    pub sky: Vec3,
    pub sun: Vec3,
    pub haze: Vec3,
    /// Of `exp2(-fog d^2)`.
    pub fog: f32,
    pub zenith: Vec3,
    pub horizon: Vec3,
    pub glare: Vec3,
    pub direction: Vec3,
    /// Shares of the two hours the sun's light is baked for.
    pub hours: [f32; 2],
    /// Power of the arcade's lamps and of the street's.
    pub lamps: [f32; 2],
    pub wet: f32,
    pub rain: f32,
    pub seconds: f32,
    /// The cars' headlights.
    pub beams: bool,
}
/// The city viewer has no hour of its own: 16.44 h under a few clouds, and only the clock runs.
const VIEWED: Weather = Weather {
    hour: 16.44,
    wet: 1.,
    ..NOTHING
};
const NOTHING: Weather = Weather {
    hour: 0.,
    porch: 0.,
    lamp: false,
    street: 0.,
    rain: 0.,
    cover: 0.,
    wet: 0.,
    seconds: 0.,
    traffic: 0.,
    headlights: false,
    gi: false,
    reflections: false,
};
pub(crate) const VIEWED_SKY: Sky = Sky {
    sun: [0.964, 0.26, -0.061],
    sunlight: [11.0825, 6.14563, 4.09733],
    power: 1.,
    disc: 0.,
    zenith: [0.289048, 0.448611, 0.769267],
    horizon: [1.35844, 1.26536, 1.24582],
    glare: [7.30446, 4.05056, 2.70053],
    brightness: 1.,
    ground: [0.526307, 0.863044, 1.69573],
    haze: [0.365274, 0.432094, 0.593166],
    density: 0.00240509,
};

/// The walk's picture adapts to its own light, as walk/picture.ts asks of every
/// renderer.
const LIKE: Metering = Metering { grey: 0.103, least: 0.75, most: 3.16, brighten: 0.42, dim: 0.16 };
/// Fits the materials' display curve to the desktop's filmic one at its 1.065.
pub const FILM: f32 = 0.959;
/// The picture on the panel has the exposure of two pictures ago. The light behind
/// a grey is what materials.ts shows as that.
pub fn meter() -> Meter {
    Meter::new(LIKE, 2, |grey| {
        let v = grey * grey;
        let b = 0.3178 * v;
        (b + (b * b + 4. * (1. - v) * 0.0217 * v).sqrt()) / (2. * (1. - v)) / FILM
    })
}

impl Air {
    /// `e` is what Exposure says of the picture.
    pub fn new(w: &Walk, e: f32) -> Self {
        let viewed = Weather {
            seconds: w.state.weather.seconds,
            ..VIEWED
        };
        let (now, sky) = if w.classic {
            (&viewed, &VIEWED_SKY)
        } else {
            (&w.state.weather, &w.state.sky)
        };
        let [early, after] = BAKED;
        let late = ((now.hour - early) / (after - early)).clamp(0., 1.);
        let lit = |colour: Vec3, by: f32| scale(colour, by * e);
        Self {
            exposure: e,
            sky: lit(sky.ground, 1.),
            sun: lit(sky.sunlight, sky.power / PI),
            haze: lit(sky.haze, 1.),
            fog: sky.density * sky.density * std::f32::consts::LOG2_E,
            zenith: lit(sky.zenith, sky.brightness),
            horizon: lit(sky.horizon, sky.brightness),
            glare: lit(sky.glare, sky.brightness),
            // The scene's y is up, and its z points south.
            direction: [sky.sun[0], -sky.sun[2], sky.sun[1]],
            hours: [1. - late, late],
            lamps: [now.lamp as u8 as f32, now.street],
            wet: now.wet,
            rain: now.rain,
            seconds: now.seconds,
            beams: now.headlights,
        }
    }
    pub fn lamp(&self) -> Vec3 {
        scale(LAMP, self.exposure)
    }
    /// What is left of light after `distance` metres.
    pub fn clear(&self, distance: f32) -> f32 {
        (-self.fog * distance * distance).exp2()
    }
}

pub struct Lamp {
    pub at: Vec3,
    range: f32,
    candela: f32,
}
/// How much light arrives a little above the ground, on a grid.
pub struct Field {
    size: [usize; 2],
    origin: [f32; 2],
    scale: f32,
    /// Open sky, the sun at two hours, the street's lamps and the arcade's,
    /// shelter; then what the ground and the walls give back of the four.
    samples: Vec<[u8; 10]>,
    heights: Vec<u16>,
    pub lamps: Vec<Lamp>,
    /// Irradiance behind a lamp's byte.
    curve: [f32; 256],
}
/// Light on one model.
#[derive(Clone, Copy, Default, Debug, PartialEq)]
pub struct Lit {
    pub sky: Vec3,
    pub ground: Vec3,
    pub key: Vec3,
    /// A direction, or with a 1 a place from the model's own.
    pub source: [f32; 4],
    /// How dark the shade is that the key casts, 0 to 1.
    pub shade: f32,
}

impl Field {
    pub fn load() -> Result<Self, String> {
        let bytes = asset("light")?;
        let mut r = Reader(&bytes);
        r.version(b"ELT2")?;
        let size = [r.word()? as usize, r.word()? as usize];
        let origin = [r.scalar()?, r.scalar()?];
        let step = r.scalar()?;
        let count = r.word()?;
        if size != [544, 272] || !(0.1..=0.75).contains(&step) || count != 16 {
            return Err("Invalid probe field".into());
        }
        let mut lamps = Vec::new();
        for _ in 0..count {
            let at = r.vec3()?;
            let range = r.scalar()?;
            let candela = r.scalar()?;
            if !(1.0..=24.0).contains(&range) || !(1.0..=220.0).contains(&candela) {
                return Err("Invalid lamp".into());
            }
            lamps.push(Lamp { at, range, candela });
        }
        let n = size[0] * size[1];
        let direct = r.take(n * 6)?.as_chunks::<6>().0;
        let heights = r
            .take(n * 2)?
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&v| u16::from_le_bytes(v))
            .collect();
        let indirect = r.take(n * 4)?.as_chunks::<4>().0;
        let samples = direct
            .iter()
            .zip(indirect)
            .map(|(d, b)| {
                let mut s = [0u8; 10];
                s[..6].copy_from_slice(d);
                s[6..].copy_from_slice(b);
                s
            })
            .collect();
        r.finish()?;
        Ok(Self {
            size,
            origin,
            scale: 1. / step,
            samples,
            heights,
            lamps,
            // cook/radiance.py: (1 - exp(-0.144 e))^0.76.
            curve: std::array::from_fn(|v| {
                -(1. - (v as f32 / 255.).min(0.99).powf(1. / 0.76)).ln() / 0.144
            }),
        })
    }
    /// Shares of the sky and the sun, and irradiance from the lamps.
    pub fn at(&self, p: Vec3) -> [f32; 10] {
        let [x, y] = [0, 1].map(|k| {
            ((p[k] - self.origin[k]) * self.scale).clamp(0., self.size[k] as f32 - 1.001)
        });
        let (u, v) = (x.fract(), y.fract());
        let k = y as usize * self.size[0] + x as usize;
        let near = [k, k + 1, k + self.size[0], k + self.size[0] + 1].map(|k| &self.samples[k]);
        let share = [(1. - u) * (1. - v), u * (1. - v), (1. - u) * v, u * v];
        std::array::from_fn(|c| {
            let value = |s: &[u8; 10]| match c {
                3 | 4 => self.curve[s[c] as usize],
                _ => s[c] as f32 / 255.,
            };
            near.iter().zip(share).map(|(s, w)| value(s) * w).sum()
        })
    }
    /// Height of the ground, and how open the sky above it is to rain.
    pub fn ground(&self, x: f32, y: f32) -> (f32, f32) {
        let j = (((x - self.origin[0]) * self.scale + 0.5) as usize).min(self.size[0] - 1);
        let k = (((y - self.origin[1]) * self.scale + 0.5) as usize).min(self.size[1] - 1)
            * self.size[0]
            + j;
        let open = self.samples[k][5] as f32 / 255.;
        (70. + self.heights[k] as f32 * 0.001, open)
    }
    /// The first lamp hangs in the arcade and has its own switch.
    pub fn circuit(lamp: usize) -> usize {
        (lamp != 0) as usize
    }
    /// `at` is on the ground; `tall` is the middle of the model above it.
    pub fn on(&self, at: Vec3, tall: f32, air: &Air) -> Lit {
        let p = self.at(at);
        let solar = (p[1] * air.hours[0] + p[2] * air.hours[1]).clamp(0., 1.);
        let lamp = p[3] * air.lamps[1] + p[4] * air.lamps[0];
        // Light that bounced once, out of all around: 0 to a half in a byte.
        let back = add(
            scale(air.sun, 0.5 * (p[6] * air.hours[0] + p[7] * air.hours[1])),
            scale(air.lamp(), 3. * (p[8] * air.lamps[1] + p[9] * air.lamps[0])),
        );
        let sky = add(scale(air.sky, 0.08 + 0.92 * p[0]), back);
        // Paving gives back a fifth, more of it warm where the sun is on it.
        let ground = add(
            add(
                scale(sky, 0.2),
                scale(air.sun, 0.13 * solar * air.direction[2].max(0.)),
            ),
            scale(back, 0.5),
        );
        let sunlight = scale(air.sun, solar);
        let warm = scale(air.lamp(), lamp);
        let [x, y, z] = air.direction;
        let mut lit = Lit {
            sky,
            ground,
            key: sunlight,
            source: [x, y, z, 0.],
            shade: 0.,
        };
        let bright = |c: Vec3| dot(c, [0.21, 0.72, 0.07]);
        let (mut best, mut from) = (0., [0.; 4]);
        if lamp > 0.01 {
            for (n, bulb) in self.lamps.iter().enumerate() {
                let d = sub(bulb.at, at);
                let d2 = d[0] * d[0] + d[1] * d[1] + (d[2] - tall).powi(2);
                let energy = air.lamps[Self::circuit(n)] * bulb.candela / (d2 + 1.3);
                if d2 < bulb.range * bulb.range + 2. && energy > best {
                    best = energy;
                    from = [d[0], d[1], d[2], 1.];
                }
            }
        }
        if best > 0. && bright(warm) > bright(sunlight) {
            // The nearest lamp is the key; the others and the sun fill in.
            lit.sky = add(lit.sky, add(scale(sunlight, 0.3), scale(warm, 0.3)));
            lit.key = warm;
            lit.source = from;
        } else {
            lit.sky = add(lit.sky, scale(warm, 0.35));
        }
        lit.ground = add(lit.ground, scale(warm, 0.12));
        let (key, sky) = (bright(lit.key), bright(lit.sky));
        lit.shade = (key / (key + sky).max(1e-4)).clamp(0., 1.);
        lit
    }
    /// The walls of the street, in a car's coat.
    pub fn walls(&self, at: Vec3, air: &Air) -> Vec3 {
        let p = self.at(at);
        let solar = p[1] * air.hours[0] + p[2] * air.hours[1];
        let lamp = p[3] * air.lamps[1] + p[4] * air.lamps[0];
        add(
            add(scale(air.sky, 0.14), scale(air.sun, 0.05 + 0.05 * solar)),
            scale(air.lamp(), (lamp * 0.12).min(0.8)),
        )
    }
}
