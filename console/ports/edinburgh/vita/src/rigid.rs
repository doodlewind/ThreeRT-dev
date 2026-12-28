//! The two Model Y cars, their glazing and drivers, and umbrella morphs.
use super::*;
use crate::walk::{Walk, STEERING};

struct Part {
    vertices: *const u8,
    /// Near, middle and distant lists over one vertex buffer.
    indices: [(*const u8, u32); 3],
}
struct Car {
    at: Vec3,
    axes: [Vec3; 3],
    yaw: f32,
    wheel: f32,
    steer: f32,
    braking: bool,
    light: Lit,
    walls: Vec3,
}
pub(super) struct Rigid {
    parts: Vec<Part>,
    /// Those near the camera, by their number.
    cars: Vec<(usize, Car)>,
    near: usize,
    far: usize,
    glass: usize,
    cloth: [usize; 2],
}
const UMBRELLA: usize = 4;

/// The axes of a model with this yaw, pitch and roll.
fn axes([yaw, pitch, roll]: Vec3) -> [Vec3; 3] {
    let ((s, c), (u, v), (a, b)) = (yaw.sin_cos(), pitch.sin_cos(), roll.sin_cos());
    [
        [c * v, s * v, -u],
        [c * u * a - s * b, s * u * a + c * b, v * a],
        [c * u * b + s * a, s * u * b - c * a, v * b],
    ]
}

impl Rigid {
    pub(super) unsafe fn new(paint: &Paint, ram: &mut Arena) -> Result<Self, String> {
        let raw = asset("cars")?;
        let mut r = Reader(&raw);
        r.version(b"ERG3")?;
        let mut parts = Vec::new();
        for _ in 0..=UMBRELLA {
            let n = r.word()? as usize;
            let sizes = [r.word()?, r.word()?, r.word()?];
            if n == 0
                || n > 65535
                || !sizes.is_sorted_by(|a, b| a >= b)
                || sizes.iter().any(|&m| m == 0 || m % 3 != 0 || m > 65535)
            {
                return Err("Invalid vehicle mesh".into());
            }
            let vertices = actors::upload(ram, r.take(n * 24)?)?;
            let mut indices = [(ptr::null(), 0); 3];
            for (size, index) in sizes.into_iter().zip(&mut indices) {
                let data = r.take(size as usize * 2)?;
                if data
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .any(|p| u16::from_le_bytes(*p) as usize >= n)
                {
                    return Err("Bad rigid index".into());
                }
                *index = (actors::upload(ram, data)?, size);
            }
            parts.push(Part { vertices, indices });
        }
        r.finish()?;
        let by = |name| paint.bundle.material(name);
        Ok(Self {
            parts,
            cars: Vec::new(),
            near: by("car")?,
            far: by("car.far")?,
            glass: by("glass")?,
            cloth: [by("canopy")?, by("canopy.far")?],
        })
    }
    pub(super) fn prepare(&mut self, cam: &Camera, w: &Walk, field: &Field, air: &Air) {
        self.cars.clear();
        if w.classic {
            return;
        }
        for n in 0..2 {
            let s = &w.state[32 + 8 * n..][..8];
            let at = [s[0], s[1], s[2]];
            let d = sub(at, cam.eye);
            if at[2] < 70. || d[0] * d[0] + d[1] * d[1] > 4900. {
                continue;
            }
            let car = Car {
                at,
                axes: axes([s[3], s[4], s[5]]),
                yaw: s[3],
                wheel: s[6],
                steer: w.state[STEERING + n],
                braking: s[7] > 0.,
                light: field.on(at, 1., air),
                walls: field.walls(at, air),
            };
            self.cars.push((n, car));
        }
    }
    unsafe fn part(
        &self,
        paint: &mut Paint,
        material: usize,
        part: usize,
        level: usize,
    ) -> Result<(), String> {
        let part = &self.parts[part];
        let (indices, count) = part.indices[level];
        let mesh = Mesh {
            streams: &[part.vertices],
            indices,
            count,
        };
        paint.draw(material, &mesh)
    }
    /// The cars, or what is glass of them, which blends over all that is behind.
    pub(super) unsafe fn vehicles(
        &self,
        paint: &mut Paint,
        cam: &Camera,
        air: &Air,
        mirror: bool,
        glass: bool,
    ) -> Result<(), String> {
        for (n, car) in &self.cars {
            let d = sub(car.at, cam.eye);
            let distance = length(d);
            if mirror && distance > 22.
                || !cam.sees([car.at[0], car.at[1], car.at[2] + 0.8], 2.95)
            {
                continue;
            }
            // Pixels to a metre.
            let pixels = if mirror { 92. } else { 272. } / (cam.tan[1] * distance.max(0.05));
            let level = [76., 33.].iter().filter(|&&s| pixels < s).count();
            let clear = air.clear(distance);
            paint.lit(&car.light, air, cam, car.at, actors::upright(0.), 1.);
            let (s, v) = (&paint.slots, &mut paint.values);
            s.clip.put(v, cam.place(car.axes, d));
            s.frame
                .put(v, std::array::from_fn(|k| car.axes[k % 3][k / 3]));
            let ((rs, rc), (ts, tc)) = (car.wheel.sin_cos(), car.steer.sin_cos());
            s.roll.put(v, [rc - 1., rs]);
            s.steer.put(v, [tc - 1., ts]);
            s.beams.put(v, [air.beams as u32 as f32]);
            s.brakes.put(
                v,
                [match (car.braking, air.beams) {
                    (true, _) => 1.,
                    (_, true) => 0.4,
                    _ => 0.,
                }],
            );
            s.glowing.put(v, [clear * (0.5 + 0.5 * air.exposure)]);
            s.keep.put(v, [clear]);
            let [x, y, z, local] = car.light.source;
            let from = [x, y, if local > 0. { z - 0.8 } else { z }];
            s.key_from.put(v, scale(from, 1. / length(from)));
            // The dome multiplies its picture of the clouds by four.
            s.horizon.put(v, scale(air.horizon, 4.));
            s.zenith.put(v, scale(air.zenith, 4.));
            s.stone.put(v, car.walls);
            if glass {
                self.part(paint, self.glass, n * 2 + 1, level)?;
            } else if mirror {
                self.part(paint, self.far, n * 2, 2)?;
            } else {
                self.part(paint, self.near, n * 2, level)?;
            }
        }
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    pub(super) unsafe fn canopy(
        &self,
        paint: &mut Paint,
        cam: &Camera,
        air: &Air,
        at: Vec3,
        body: &actors::Body,
        cloth: Vec3,
        mirror: bool,
    ) -> Result<(), String> {
        let fold = body.canopy;
        let own = axes([body.yaw, fold.pitch, fold.roll]).map(|a| scale(a, body.size()));
        paint.lit(&body.light, air, cam, at, actors::upright(0.), 1.);
        let d = sub(at, cam.eye);
        let (s, v) = (&paint.slots, &mut paint.values);
        s.clip.put(v, cam.place(own, d));
        s.frame.put(v, std::array::from_fn(|k| own[k % 3][k / 3]));
        s.spread.put(v, [fold.spread]);
        s.cloth.put(v, cloth);
        let pixels = if mirror { 92. } else { 272. } / (cam.tan[1] * length(d).max(0.05));
        let level = if pixels < 57. { 2 } else { 0 };
        self.part(paint, self.cloth[mirror as usize], UMBRELLA, level)
    }
    /// Where the front lenses are, and the way they shine.
    pub(super) fn lenses(&self) -> impl Iterator<Item = (Vec3, Vec3)> + '_ {
        self.cars.iter().flat_map(|(_, c)| {
            [-0.71, 0.71].map(|side| {
                let [x, y, z] = c.axes;
                let from = add(add(scale(x, 2.17), scale(y, side)), scale(z, 0.64));
                (add(c.at, from), x)
            })
        })
    }
    /// Cars on the ground: place and yaw.
    pub(super) fn places(&self) -> impl Iterator<Item = (Vec3, f32)> + '_ {
        self.cars.iter().map(|(_, c)| (c.at, c.yaw))
    }
}
