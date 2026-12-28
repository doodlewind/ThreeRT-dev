//! GXM street and planar reflection passes at fixed resolution. The shaders are
//! those of the street's materials, which other consoles compile for themselves.
#[path = "actors.rs"]
mod actors;
#[path = "effects.rs"]
mod effects;
#[path = "rigid.rs"]
mod rigid;
use crate::city::{Around, Camera, City, Draws, SLOTS};
use crate::data::{asset, Reader};
use crate::lighting::{add, dot, length, ramp, scale, sub, Air, Field, Lit, Vec3};
use crate::maps::Maps;
use crate::paint::{Mesh, Paint};
use crate::walk::Walk;
use pocket_vita_gxm::{
    mem::{Arena, Kind},
    patcher::Patcher,
    target::{ColorFormat, Depth, Msaa, Target},
};
use std::ptr;
use vita2d_sys as g;

/// Only the main view needs sub-pixel coverage.
pub(crate) const COVERAGE: Msaa = Msaa::X2;
const SCREEN: [f32; 2] = [960., 544.];
const MIRROR: [u32; 2] = [320, 184];
/// Less rain than this leaves no mark.
pub(crate) const DRY: f32 = 0.02;
/// How far the film's slope moves the mirror image.
const RIPPLE: f32 = 0.3;
/// The most sun a corner of the street holds, in full suns (tools/still/street.py).
const SUN: f32 = 4.;
/// The corner of the map of where the paving is low.
const BASIN: [f32; 2] = [-80., 278.];

/// The programs of the street's materials, by their numbers in its file.
type Table = Vec<usize>;

/// Indexed geometry in GPU memory.
struct Piece {
    vertices: *const u8,
    indices: *const u8,
}
impl Piece {
    unsafe fn draw(&self, paint: &mut Paint, material: usize, count: u32) -> Result<(), String> {
        let mesh = Mesh {
            streams: &[self.vertices],
            indices: self.indices,
            count,
        };
        paint.next(material, &mesh)
    }
}
struct Surface {
    piece: Piece,
    count: u32,
}

unsafe fn dome(arena: &mut Arena) -> Result<Surface, String> {
    const NX: u16 = 48;
    const NY: u16 = 24;
    let mut vertices = Vec::new();
    let mut indices = Vec::<u16>::new();
    for j in 0..=NY {
        let v = j as f32 / NY as f32;
        let (h, r) = ((v - 0.5) * std::f32::consts::PI).sin_cos();
        for i in 0..=NX {
            let u = i as f32 / NX as f32;
            let (s, c) = ((u - 0.5) * std::f32::consts::TAU).sin_cos();
            // The map of the clouds is the upper half of the sky.
            vertices.push([c * r, -s * r, h, u, v * 2. - 1.]);
            if j < NY && i < NX {
                let a = j * (NX + 1) + i;
                let b = a + NX + 1;
                indices.extend_from_slice(&[a, b, b + 1, a, b + 1, a + 1]);
            }
        }
    }
    let count = indices.len() as u32;
    let vb = arena.alloc(vertices.len() * 20, 16)?;
    let ib = arena.alloc(indices.len() * 2, 16)?;
    ptr::copy_nonoverlapping(vertices.as_ptr().cast(), vb, vertices.len() * 20);
    ptr::copy_nonoverlapping(indices.as_ptr().cast(), ib, indices.len() * 2);
    Ok(Surface {
        piece: Piece {
            vertices: vb,
            indices: ib,
        },
        count,
    })
}

/// A block of the street: vertices, and the indices of all its levels.
struct Stones {
    vertices: *const u8,
    indices: *const u8,
    /// It carries the light map and the mirror image.
    ground: bool,
}

pub struct Renderer {
    _patcher: Patcher,
    _vram: Arena,
    _main: Arena,
    paint: Paint,
    air: Option<Air>,
    pub exposure: threert_still::Meter,
    people: actors::People,
    rigid: rigid::Rigid,
    field: Field,
    weather: effects::Weather,
    reflection: Target,
    dome: Surface,
    stones: Vec<Stones>,
    /// Indices of what shows from a place.
    lists: Vec<*const u8>,
    /// Materials of the street with lamps or in daylight alone, on wet ground or
    /// on dry, without the light map or with it.
    street: [[[Table; 2]; 2]; 2],
    /// In the mirror.
    far: Table,
    sky: [usize; 2],
}

impl Renderer {
    pub unsafe fn new(
        city: &City,
        mut progress: impl FnMut(&str, f32),
    ) -> Result<(Self, Around), String> {
        progress("textures", 0.17);
        let patcher = Patcher::new(512 * 1024, 256 * 1024, 256 * 1024)?;
        let mut vram = Arena::new(Kind::Cdram, 2 * 1024 * 1024);
        let mut main = Arena::new(Kind::Main, 1024 * 1024);
        // Two of the crowd's clothing maps share system RAM with pose streams.
        let maps = Maps::load(&mut vram, &mut main, &["cloth3", "cloth4"])?;
        progress("shaders", 0.27);
        let single = |name: &str| {
            let end = name.split('.').nth(1);
            end == Some("far") || name.starts_with("cast") || name == "patch"
        };
        let mut paint = Paint::load(&patcher, &maps, &mut main, COVERAGE, single)?;
        let find = |name: String| paint.bundle.find(&name);
        // A material without a program of its own for a case has a more general one.
        let named = |ends: &[&str]| -> Result<Table, String> {
            let names = city.still.materials.iter();
            let one = |n: &String| {
                let special = ends.iter().find_map(|end| find(format!("{n}{end}")));
                special.map_or_else(|| paint.bundle.material(n), Ok)
            };
            names.map(one).collect()
        };
        let street = [
            [
                [named(&[])?, named(&[".near"])?],
                [named(&[".dry"])?, named(&[".dry.near"])?],
            ],
            [
                [named(&[".day"])?, named(&[".near.day", ".near", ".day"])?],
                [
                    named(&[".dry.day", ".dry", ".day"])?,
                    named(&[".dry.near.day", ".dry.near", ".day"])?,
                ],
            ],
        ];
        let far = named(&[".far"])?;
        let tables = street.as_flattened().as_flattened().iter().chain([&far]);
        for &id in tables.flatten() {
            let m = &paint.bundle.materials[id];
            // `scene` writes the pixels' numbers once for all draws of a material.
            if m.fragment.moves() {
                return Err(format!("{}: a pixel depends on its batch", m.name));
            }
        }
        let sky = [paint.bundle.material("sky")?, paint.bundle.material("sky.far")?];
        let dome = dome(&mut vram)?;
        let reflection = Target::new(
            &mut vram,
            &mut main,
            MIRROR[0],
            MIRROR[1],
            ColorFormat::Rgba8,
            Msaa::None,
            Depth::Transient,
        )?;
        paint.map("mirror", reflection.texture);
        progress("travellers", 0.30);
        let people = actors::People::new(&paint, &maps, &mut main)?;
        let field = Field::load()?;
        let rigid = rigid::Rigid::new(&paint, &mut main)?;
        let weather = effects::Weather::new(&mut paint, &mut main, &mut vram)?;
        // What is seen the most benefits most from the scarce fast memory. The
        // rest can use mapped LPDDR.
        let still = &city.still;
        let mut order: Vec<usize> = (0..still.parts.len()).collect();
        let used = still.use_of_parts();
        order.sort_by_key(|&n| std::cmp::Reverse(used[n]));
        let mut bases = vec![ptr::null(); still.parts.len()];
        // The CPU makes lists of the indices, and it reads slowly from what the
        // GPU has.
        let mut corners = still.corners();
        for (k, &n) in order.iter().enumerate() {
            let done = k as f32 / still.parts.len() as f32;
            progress(&format!("street {}/{}", k + 1, still.parts.len()), 0.34 + 0.66 * done);
            let data = asset(&format!("still{n}"))?;
            if !still.verify(n, &data) {
                return Err(format!("still{n}: an index outside its block"));
            }
            still.take_corners(n, &data, &mut corners);
            // Input is cached; write each aligned chunk once, no CPU reads
            // through a GPU mapping, including on the U16 validation path.
            let dest = if k < 2 {
                vram.alloc(data.len(), 16)
                    .or_else(|_| main.alloc(data.len(), 16))?
            } else {
                main.alloc(data.len(), 16)?
            };
            ptr::copy_nonoverlapping(data.as_ptr(), dest, data.len());
            bases[n] = dest as *const u8;
        }
        let stones = still
            .blocks
            .iter()
            .map(|b| Stones {
                vertices: bases[b.part as usize].add(b.vertices as usize),
                indices: bases[b.part as usize].add(b.indices as usize),
                ground: city.ground[b.material as usize],
            })
            .collect();
        let mut lists = Vec::new();
        let mut slots = Vec::new();
        for _ in 0..SLOTS {
            let memory = main.alloc(still.longest() * 2, 16)?;
            lists.push(memory as *const u8);
            slots.push(std::slice::from_raw_parts_mut(memory.cast::<u16>(), still.longest()));
        }
        let around = Around::new(city, corners, slots)?;
        let renderer = Self {
            _patcher: patcher,
            _vram: vram,
            _main: main,
            paint,
            air: None,
            exposure: crate::lighting::meter(),
            people,
            rigid,
            field,
            weather,
            reflection,
            dome,
            stones,
            street,
            far,
            sky,
            lists,
        };
        Ok((renderer, around))
    }

    /// Everybody's place and light in this frame, and the numbers of its air,
    /// ground and mirror.
    pub fn pose(&mut self, cam: &Camera, w: &Walk, plane: Vec3) -> (u32, u32) {
        let air = Air::new(w, crate::lighting::FILM * self.exposure.gain());
        self.people.prepare(cam, w, &self.field, &air);
        self.rigid.prepare(cam, w, &self.field, &air);
        let p = &mut self.paint;
        p.frame();
        let e = air.exposure;
        p.set_all("sky", &air.sky);
        p.set_all("sun", &air.sun);
        p.set_all("sunMix", &air.hours.map(|share| share * SUN));
        p.set_all("lampColour", &air.lamp());
        p.set("lamps", air.lamps[1]);
        p.set("arcade", air.lamps[0]);
        p.set("signs", air.lamps[1] * e);
        p.set_all("haze", &air.haze);
        p.set("fog", air.fog);
        p.set_all("zenith", &air.zenith);
        p.set_all("horizonColour", &air.horizon);
        p.set_all("forward", &air.glare);
        p.set_all("sunDirection", &air.direction);
        p.set("wet", air.wet);
        p.set("flood", (air.wet * 0.79 - 0.185) / 1.045);
        p.set_all("beamLight", &scale([1., 1.04, 1.1], 1.1 * e));
        p.set("screen.invX", 1. / SCREEN[0]);
        p.set("screen.invY", 1. / SCREEN[1]);
        // A film tilted by d turns the reflected ray by 2 d along the view and
        // by its share of the downward look across it.
        let [x, y, f] = cam.axes;
        p.set_all("rippleX", &scale(x, 0.12 * RIPPLE));
        p.set_all("rippleY", &scale([f[0], f[1], 0.], -RIPPLE / cam.tan[1]));
        // How far a metre above the plane moves down in the mirror image, a
        // metre away.
        let normal = [-plane[0], -plane[1], 1.];
        p.set_all("planeNormal", &normal);
        p.set("planeHeight", cam.eye[2] - plane[2]);
        p.set_all("ahead", &f);
        p.set_all("lowered", &[0., dot(y, normal) / dot(normal, normal)]);
        self.weather
            .prepare(p, cam, &self.people, &self.rigid, air.beams);
        self.air = Some(air);
        self.people.crowd(cam)
    }
    /// The light map around the camera. `mirrored` is how much of the mirror
    /// image arrives in the ground.
    pub unsafe fn prepare(&mut self, mirrored: f32) -> Result<(), String> {
        self.paint.set("mirrorGain", mirrored);
        self.weather.ground(&mut self.paint, &self.people)
    }
    pub unsafe fn reflect(
        &mut self,
        cam: &Camera,
        city: &City,
        draws: &Draws,
    ) -> Result<(), String> {
        let ctx = g::vita2d_get_context();
        self.reflection.begin(ctx, 1.)?;
        let result = self.scene(cam, city, draws, None);
        self.reflection.end(ctx, None);
        result
    }

    /// Draw calls and triangles of the frame so far.
    #[cfg(feature = "usb")]
    pub fn work(&self) -> [u32; 2] {
        self.paint.work
    }
    #[cfg(feature = "usb")]
    pub fn programs(&self) -> [u32; 3] {
        let (a, b, c) = self._patcher.usage();
        [a, b, c]
    }
    pub unsafe fn street_view(
        &mut self,
        cam: &Camera,
        city: &City,
        draws: &Draws,
        walk: &Walk,
    ) -> Result<(), String> {
        self.scene(cam, city, draws, Some(walk))
    }

    /// The view of the walk, or without one the mirror image.
    unsafe fn scene(
        &mut self,
        cam: &Camera,
        city: &City,
        draws: &Draws,
        walk: Option<&Walk>,
    ) -> Result<(), String> {
        let ctx = g::vita2d_get_context();
        let mirror = walk.is_none();
        let [w, h] = if mirror {
            MIRROR.map(|n| n as f32 * 0.5)
        } else {
            SCREEN.map(|n| n * 0.5)
        };
        g::sceGxmSetViewport(ctx, w, w, h, -h, 0.5, 0.5);
        g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
        let air = self.air.take().ok_or("a view without its light")?;
        let paint = &mut self.paint;
        self.people.draw(paint, cam, &air, &self.rigid, mirror)?;
        self.rigid.vehicles(paint, cam, &air, mirror, false)?;

        let dry = (air.wet <= DRY) as usize;
        let day = (air.lamps == [0.; 2]) as usize;
        // With nothing of the light map on them, with shade, and with beams.
        let [open, shade] = &self.street[day][dry];
        let tables = if mirror {
            [&self.far; 3]
        } else {
            [open, shade, &self.street[0][dry][1]]
        };
        let mut begun = [(); 3].map(|()| vec![false; self.far.len()]);
        let mut last = None;
        let mut place = |paint: &mut Paint, close: usize, material: usize, origin: Vec3, unit| {
            let id = tables[close][material];
            let (s, v) = (&paint.slots, &mut paint.values);
            s.unit.put(v, [unit]);
            s.offset.put(v, sub(origin, cam.eye));
            s.clip.put(v, cam.matrix(origin, unit));
            s.basin
                .put(v, [origin[0] - BASIN[0], origin[1] - BASIN[1]]);
            if last != Some(id) {
                last = Some(id);
                // One set of the pixels' numbers for each material.
                if std::mem::replace(&mut begun[close][material], true) {
                    paint.resume(id)?;
                } else {
                    paint.begin(id)?;
                }
            }
            Ok::<usize, String>(id)
        };
        // A sheet that is seen from both sides is there twice, and a mirror turns
        // everything around.
        g::sceGxmSetCullMode(
            ctx,
            if mirror {
                g::SceGxmCullMode_SCE_GXM_CULL_CCW
            } else {
                g::SceGxmCullMode_SCE_GXM_CULL_CW
            },
        );
        let mut last_block = None;
        for d in &draws.choice.draws {
            let (b, stones) = (&city.still.blocks[d.block as usize], &self.stones[d.block as usize]);
            let mesh = Mesh {
                streams: &[stones.vertices],
                indices: match draws.slot {
                    Some(slot) => self.lists[slot],
                    None => stones.indices,
                }
                .add(d.first as usize * 2),
                count: d.count,
            };
            // Runs of one block share all but their indices.
            if last_block == Some(d.block) {
                paint.more(&mesh)?;
                continue;
            }
            last_block = Some(d.block);
            let close = if !mirror && stones.ground {
                let (low, high) = city.bounds[d.block as usize];
                let half = |sign: f32| std::array::from_fn(|k| (high[k] + sign * low[k]) * 0.5);
                self.weather.touches(half(1.), half(-1.))
            } else {
                0
            };
            let program = place(paint, close, b.material as usize, b.origin, b.unit)?;
            paint.next(program, &mesh)?;
        }

        g::sceGxmSetCullMode(ctx, g::SceGxmCullMode_SCE_GXM_CULL_NONE);
        // The dome sits before the far plane, by more than rounding.
        let mut clip = cam.matrix(cam.eye, 1.);
        for k in 0..4 {
            clip[8 + k] = clip[12 + k] * 0.999;
        }
        paint.slots.clip.put(&mut paint.values, clip);
        let sky = self.sky[mirror as usize];
        paint.begin(sky)?;
        self.dome.piece.draw(paint, sky, self.dome.count)?;
        if let Some(walk) = walk {
            self.rigid.vehicles(paint, cam, &air, false, true)?;
            self.weather
                .sky(paint, cam, walk, &self.field, &air, &self.rigid)?;
        }
        self.air = Some(air);
        g::sceGxmSetFrontPolygonMode(ctx, g::SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
        g::sceGxmSetFrontDepthFunc(ctx, g::SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS);
        g::sceGxmSetFrontDepthWriteEnable(
            ctx,
            g::SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED,
        );
        Ok(())
    }
}
