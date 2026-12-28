//! The PlayStation Vita fetches the key poses that count, a single UV stream
//! and weights per draw. All rig evaluation lives in cook/actors.mjs.
use super::*;
use crate::canopy::Canopy;
use crate::{state::facts::STATURES, walk::Walk};

struct Key {
    stream: *const u8,
    hand: Vec3,
    feet: [Vec3; 2],
}
struct Rig {
    buffers: [(*const u8, u32); 5],
    uv: *const u8,
    clips: [Vec<Key>; 3],
    cloth: g::SceGxmTexture,
}

pub(super) struct Body {
    pub pos: Vec3,
    pub feet: [Vec3; 2],
    pub yaw: f32,
    pub canopy: Canopy,
    pub light: Lit,
    hand: Vec3,
    scale: f32,
    /// The colour of the umbrella, for those who have one.
    cloth: Option<Vec3>,
    head: f32,
    /// The keys that count, one after another.
    keys: usize,
    streams: [*const u8; 5],
    weights: [f32; 4],
    model: usize,
}
impl Body {
    // Resolve one detail level for every animation pose, using the
    // projected head diameter. The two closer levels sample intact UV
    // islands. Distant sub-pixel detail uses material colour per vertex.
    fn level(&self, cam: &Camera, mirrored: bool) -> Option<usize> {
        if self.model == 0 {
            return Some(if mirrored { 3 } else { 0 });
        }
        let [x, y, z] = self.pos;
        let d2 = (cam.eye[0] - x).powi(2) + (cam.eye[1] - y).powi(2);
        let cutoff = if mirrored { 152. } else { 1160. };
        if d2 > cutoff || !cam.sees([x, y, z + 1.], 1.31) {
            return None;
        }
        let screen = if mirrored { 92. } else { 272. };
        let width = (screen * 0.204 * self.scale) / cam.tan[1];
        let size = width * width / d2.max(0.01);
        Some(if size > 31. * 31. {
            0
        } else if size > 16. * 16. {
            1
        } else if size > 7. * 7. {
            2
        } else {
            3
        })
    }
}
pub(super) struct People {
    pub bodies: Vec<Body>,
    /// By the number of keys: four, then two.
    hero: usize,
    worn: [usize; 2],
    painted: [usize; 2],
    far: [usize; 2],
    shadow: [usize; 2],
    rigs: Vec<Rig>,
    cast: [(usize, u32); 16],
}
pub(super) unsafe fn upload(arena: &mut Arena, bytes: &[u8]) -> Result<*const u8, String> {
    let dest = arena.alloc(bytes.len().next_multiple_of(16), 16)?;
    ptr::copy_nonoverlapping(bytes.as_ptr(), dest, bytes.len());
    Ok(dest)
}

impl People {
    pub(super) unsafe fn new(paint: &Paint, maps: &Maps, ram: &mut Arena) -> Result<Self, String> {
        let meshes = asset("actors")?;
        let mut a = Reader(&meshes);
        a.version(b"EAC5")?;
        let mut cast = [(0, 0); 16];
        for person in &mut cast {
            *person = (a.word()? as usize, a.word()?);
            if !(1..=4).contains(&person.0) {
                return Err("Invalid crowd model".into());
            }
        }
        let primary = a.0;
        let mut rigs = Vec::new();
        for i in 0..5 {
            // Stream one rig at a time. Each checked file stays below 16 MiB.
            let bytes;
            let mut a = Reader(if i == 0 {
                primary
            } else {
                bytes = asset(&format!("rig{i}"))?;
                &bytes
            });
            let n = a.word()? as usize;
            let count = a.word()?;
            let keys = [a.word()?, a.word()?, a.word()?];
            if !(1..=65535).contains(&n)
                || !(3..=65535).contains(&count)
                || count % 3 != 0
                || keys != if i == 0 { [16, 24, 24] } else { [0, 14, 14] }
            {
                return Err("Invalid actor mesh".into());
            }
            let mut buffers = [(ptr::null(), 0u32); 5];
            let lengths = [count, a.word()?, a.word()?, a.word()?, a.word()?];
            for (out, count) in buffers.iter_mut().zip(lengths) {
                if count < 3 || count > lengths[0] || count % 3 != 0 {
                    return Err("Bad actor LOD".into());
                }
                let raw = a.take(count as usize * 2)?;
                if raw
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .any(|p| u16::from_le_bytes(*p) as usize >= n)
                {
                    return Err("Bad actor index".into());
                }
                *out = (upload(ram, raw)?, count);
            }
            let uv = upload(ram, a.take(n * 8)?)?;
            let mut clips: [Vec<Key>; 3] = Default::default();
            for (clip, len) in clips.iter_mut().zip(keys) {
                let step = (n * 12).next_multiple_of(16);
                if len == 0 {
                    continue;
                }
                let block = ram.alloc(step * len as usize, 16)?;
                for j in 0..len {
                    let stream = block.add(step * j as usize);
                    let raw = a.take(n * 12)?;
                    ptr::copy_nonoverlapping(raw.as_ptr(), stream, raw.len());
                    clip.push(Key {
                        stream,
                        hand: a.vec3()?,
                        feet: [a.vec3()?, a.vec3()?],
                    });
                }
            }
            a.finish()?;
            rigs.push(Rig {
                buffers,
                uv,
                clips,
                cloth: maps
                    .get(&format!("cloth{i}"))
                    .ok_or("a rig without its cloth")?,
            });
        }
        let by = |name: &str| -> Result<[usize; 2], String> {
            let material = |keys| paint.bundle.material(&format!("{name}.{keys}"));
            Ok([material(4)?, material(2)?])
        };
        Ok(Self {
            hero: paint.bundle.material("hero.4")?,
            worn: by("body")?,
            painted: by("body.painted")?,
            far: by("body.far")?,
            shadow: by("cast")?,
            rigs,
            cast,
            bodies: Vec::with_capacity(17),
        })
    }
    pub(super) fn prepare(&mut self, cam: &Camera, w: &Walk, field: &Field, air: &Air) {
        self.bodies.clear();
        if w.classic {
            return;
        }
        let (player, people) = (&w.state.player, &w.state.people);
        for i in 0..=people.len() {
            let hero = i == 0;
            // The player is not one of the people.
            let person = people[i.saturating_sub(1)];
            let (pos, yaw, model, scale) = if hero {
                ([player.x, player.y, player.z], player.yaw, 0, 1.)
            } else {
                let at = [person.x, person.y, person.z];
                (at, person.yaw, self.cast[i - 1].0, STATURES[i - 1])
            };
            let view = sub(cam.eye, pos);
            let dist2 = view[0] * view[0] + view[1] * view[1];
            if !hero && (pos[2] < 70. || dist2 > 1300.) {
                continue;
            }
            let rig = &self.rigs[model];
            let (sin, cos) = yaw.sin_cos();
            // The pace decides between standing, walking and running.
            let (from, blend, phases) = if !hero {
                (1, ramp(person.open, -0.018, 0.532), [person.cycle; 2])
            } else if player.speed < 1.49 {
                let still = player.seconds * 0.371;
                (0, ramp(player.speed, 0., 0.931), [still, player.cycle])
            } else {
                (1, ramp(player.speed, 1.49, 2.51), [player.cycle; 2])
            };
            let mut weights = [0.; 4];
            let mut hand = [0.; 3];
            let mut feet = [[0.; 3]; 2];
            let mut streams = [ptr::null(); 5];
            let mut keys = 0;
            for (id, share, t) in [(from, 1. - blend, phases[0]), (from + 1, blend, phases[1])] {
                if share < 0.004 {
                    continue;
                }
                let clip = &rig.clips[id];
                let q = (t - t.floor()) * clip.len() as f32;
                let mix = q.fract();
                for (v, part) in [1. - mix, mix].into_iter().enumerate() {
                    let key = &clip[(q as usize + v) % clip.len()];
                    let weight = share * part;
                    weights[keys] = weight;
                    streams[keys] = key.stream;
                    keys += 1;
                    for (value, offset) in hand.iter_mut().zip(key.hand) {
                        *value += weight * offset;
                    }
                    for (dest, delta) in feet.iter_mut().zip(key.feet) {
                        for (c, part) in dest.iter_mut().zip(delta) {
                            *c += part * weight;
                        }
                    }
                }
            }
            streams[keys] = rig.uv;
            for foot in &mut feet {
                *foot = [
                    pos[0] + scale * (cos * foot[0] - sin * foot[1]),
                    pos[1] + scale * (sin * foot[0] + cos * foot[1]),
                    foot[2] * scale,
                ];
            }
            let tint = if hero { 0 } else { self.cast[i - 1].1 };
            let linear = |n: i32| ((tint >> n & 255) as f32 / 255.).powi(2);
            self.bodies.push(Body {
                pos,
                model,
                yaw,
                scale,
                keys,
                streams,
                weights,
                hand,
                feet,
                cloth: (tint != 0).then(|| [16, 8, 0].map(linear)),
                canopy: if tint == 0 {
                    Canopy::default()
                } else {
                    Canopy::at(person.open)
                },
                head: if hero {
                    -player.facing * 0.45 - player.turn.clamp(-3., 3.) * 0.06
                } else {
                    0.
                },
                light: field.on(pos, 1.2, air),
            });
        }
    }
    /// Count the actual draws separately from the work a turn or a step
    /// towards the crowd can bring into the next few frames. A guard band
    /// is for scheduling only. Draws still use Body::level's exact tests.
    pub(super) fn crowd(&self, cam: &Camera) -> (u32, u32) {
        let mut current = 0;
        let mut forecast = 0;
        let reach = 272. * 0.204 / (27. * cam.tan[1]);
        for body in self.bodies.iter().filter(|b| b.model != 0) {
            let rig = &self.rigs[body.model];
            let level = body.level(cam, false);
            let count = level.map_or(0, |i| rig.buffers[i].1 / 3);
            current += count;
            let [x, y, z] = body.pos;
            let dx = x - cam.eye[0];
            let dy = y - cam.eye[1];
            let r = reach * body.scale;
            forecast +=
                if level != Some(0) && dx * dx + dy * dy <= r * r && cam.sees([x, y, z + 1.], 2.43)
                {
                    rig.buffers[0].1 / 3
                } else {
                    count
                };
        }
        (current, forecast)
    }
    fn mesh<'a>(&self, body: &'a Body, level: usize) -> Mesh<'a> {
        let (indices, count) = self.rigs[body.model].buffers[level];
        Mesh {
            streams: &body.streams[..=body.keys],
            indices,
            count,
        }
    }
    pub(super) unsafe fn draw(
        &self,
        paint: &mut Paint,
        cam: &Camera,
        air: &Air,
        rigid: &rigid::Rigid,
        mirrored: bool,
    ) -> Result<(), String> {
        for body in &self.bodies {
            let Some(level) = body.level(cam, mirrored) else {
                continue;
            };
            let hero = body.model == 0;
            let two = (body.keys == 2) as usize;
            let material = if mirrored {
                self.far[two]
            } else if hero && two == 0 {
                self.hero
            } else if hero || level < 2 {
                self.worn[two]
            } else {
                self.painted[two]
            };
            let axes = upright(body.yaw);
            paint.lit(&body.light, air, cam, body.pos, axes, body.scale);
            paint.pose(body.weights);
            paint.wear(self.rigs[body.model].cloth);
            let (slots, values) = (&paint.slots, &mut paint.values);
            slots.head.put(values, [body.head]);
            let columns = axes.map(|a| scale(a, body.scale));
            slots
                .clip
                .put(values, cam.place(columns, sub(body.pos, cam.eye)));
            paint.draw(material, &self.mesh(body, level))?;
            if let Some(cloth) = body.cloth {
                let (s, c) = body.yaw.sin_cos();
                let (h, k) = (body.hand, body.scale);
                let at = [
                    body.pos[0] + (h[0] * c - h[1] * s) * k,
                    body.pos[1] + (h[0] * s + h[1] * c) * k,
                    body.pos[2] + (h[2] - 0.055) * k,
                ];
                rigid.canopy(paint, cam, air, at, body, cloth, mirrored)?;
            }
        }
        Ok(())
    }
    /// A silhouette on the light map: `k` is its half size in the map's units
    /// to a metre, `spot` where the feet are.
    pub(super) unsafe fn shade(
        &self,
        paint: &mut Paint,
        body: &Body,
        spot: [f32; 2],
        k: f32,
        dark: f32,
    ) -> Result<(), String> {
        let [x, y, z, local] = body.light.source;
        // The light comes from a lamp's height above the middle of the body.
        let upward = (z - 0.86 * local).max(0.29);
        let reach = (1. / upward).min(2.12 / (x * x + y * y + 0.01).sqrt());
        let (s, c) = body.yaw.sin_cos();
        let k = k * body.scale;
        let (slots, values) = (&paint.slots, &mut paint.values);
        slots.shade.put(values, [dark]);
        slots.turn_x.put(values, [k * c, -k * s]);
        slots.turn_y.put(values, [-k * s, -k * c]);
        slots.lean.put(values, [-x * reach * k, y * reach * k]);
        slots.spot.put(values, spot);
        paint.pose(body.weights);
        paint.draw(self.shadow[(body.keys == 2) as usize], &self.mesh(body, 4))
    }
}
impl Body {
    pub fn size(&self) -> f32 {
        self.scale
    }
}
/// The axes of something that stands and faces `yaw`.
pub(super) fn upright(yaw: f32) -> [Vec3; 3] {
    let (s, c) = yaw.sin_cos();
    [[c, s, 0.], [-s, c, 0.], [0., 0., 1.]]
}
