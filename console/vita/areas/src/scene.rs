//! A picture of what the app said: console/ps3/native/scene.c and areas.c for the GXM. The mirrors' panes first, then the view
//! with several samples a pixel, the glow of what is bright, and on the panel the finished picture with the quads.
//! What of scene.h it leaves out yet: lights, poses, the sun's maps, the mirror of a ground, `glance`.
use crate::{
    data::{asset, name, part, pod, words},
    pace::Pace,
    programs::{Programs, Shape},
    script::{Node, Quad, Said, View, Window},
    store::{Store, Texture, ROOMS},
};
use pocket_vita_gxm::{
    mem::{Arena, Block, Kind, Ring},
    patcher::Patcher,
    program::Blend,
    target::{ColorFormat, Depth, Msaa, Target},
};
use std::collections::HashMap;
use vita2d_sys::*;

const TWO_SIDED: u32 = 1;
const BLEND: u32 = 2;
const ADD: u32 = 4;
const NO_DEPTH_WRITE: u32 = 8;
const ALPHA_TEST: u32 = 16;
const OFFSET: u32 = 64;
const SKY: u32 = 128;
const PREMULTIPLIED: u32 = 512;
const FRINGE: u32 = 1 << 16;

const WIDTH: u32 = 960;
const HEIGHT: u32 = 544;
/// Of the view.
const SAMPLES: Msaa = Msaa::X4;
/// The room of each file's pieces: video memory for what covers much of the picture, three times as much main memory for
/// the many small ones and what has only vertices.
const ROOM_OF: [usize; 8] = [0, 1, 0, 1, 1, 0, 0, 0];
/// Kept free of both kinds.
const SPARE: [usize; 2] = [2 << 20, 16 << 20];

/// A texture of either file. Its texels are in the order of the GPU already.
fn texture(t: &Texture, texels: *mut u8) -> Result<SceGxmTexture, String> {
    let format = match t.format {
        1 => SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_U8_RRRR,
        5 => SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR,
        6 => SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_UBC1_ABGR,
        8 => SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_UBC3_ABGR,
        n => return Err(format!("texture format {n}")),
    };
    unsafe {
        let mut to: SceGxmTexture = std::mem::zeroed();
        let (w, h, mips) = (t.width as u32, t.height as u32, t.mips as u32);
        let rc = if t.dimension == 6 { sceGxmTextureInitCube(&mut to, texels.cast(), format, w, h, mips) } else { sceGxmTextureInitSwizzled(&mut to, texels.cast(), format, w, h, mips) };
        if rc < 0 {
            return Err(format!("texture of {w}x{h}: {rc:08x}"));
        }
        let linear = SceGxmTextureFilter_SCE_GXM_TEXTURE_FILTER_LINEAR;
        sceGxmTextureSetMinFilter(&mut to, linear);
        sceGxmTextureSetMagFilter(&mut to, linear);
        if mips > 1 {
            sceGxmTextureSetMipFilter(&mut to, SceGxmTextureMipFilter_SCE_GXM_TEXTURE_MIP_FILTER_ENABLED);
        }
        if t.dimension != 6 {
            let mode = |again: bool| if again { SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_REPEAT } else { SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_CLAMP };
            sceGxmTextureSetUAddrMode(&mut to, mode(t.wrap & 1 > 0));
            sceGxmTextureSetVAddrMode(&mut to, mode(t.wrap & 2 > 0));
        }
        if t.gamma > 0 {
            sceGxmTextureSetGammaMode(&mut to, SceGxmTextureGammaMode_SCE_GXM_TEXTURE_GAMMA_BGR);
        }
        // Without an anisotropic filter, what runs away from the eye needs a finer level. 31 is no bias, in eighths.
        if t.aniso > 0 && mips > 1 {
            sceGxmTextureSetLodBias(&mut to, 27);
        }
        Ok(to)
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
struct WorldTexture {
    name: [u8; 24],
    format: u8,
    mips: u8,
    wrap: u8,
    aniso: u8,
    gamma: u8,
    dimension: u8,
    depth: u8,
    pad: u8,
    width: u16,
    height: u16,
    offset: u32,
    pitch: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct WorldMaterial {
    name: [u8; 24],
    program: [[[u8; 16]; 2]; 18],
    texture: [i16; 8],
    flags: u32,
    layout: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct Model {
    name: [u8; 24],
    first: u32,
    count: u32,
    radius: f32,
    bones: u32,
    poses: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct WorldPart {
    center: [f32; 3],
    unit: f32,
    half: [f32; 3],
    value: [f32; 4],
    material: u32,
    vertices: u32,
    light: [u8; 4],
    /// First index, count, clusters.
    level: [[u32; 3]; 8],
    origin: [f32; 3],
    pose: [u32; 2],
}

/// A material as it is drawn: a pair of programs for each number of samples.
#[derive(Clone, Copy)]
struct Look {
    pair: [usize; 2],
    flags: u32,
    texture: [i16; 8],
}
fn blend(flags: u32) -> Blend {
    match flags {
        f if f & ADD > 0 => Blend::Additive,
        f if f & BLEND > 0 && f & PREMULTIPLIED > 0 => Blend::Premultiplied,
        f if f & (BLEND | FRINGE) > 0 => Blend::Alpha,
        _ => Blend::Opaque,
    }
}

pub struct Camera {
    row: [[f32; 4]; 4],
    plane: [[f32; 4]; 5],
    eye: [f32; 3],
    /// Metres at which what is one unit away in the levels is.
    scale: f32,
}
fn dot(a: &[f32], b: &[f32]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
impl Camera {
    fn new(right: [f32; 3], up: [f32; 3], forward: [f32; 3], eye: [f32; 3], fov: f32, aspect: f32, [n, f]: [f32; 2]) -> Self {
        let t = 1. / (fov.to_radians() / 2.).tan();
        let mut row = [[0.; 4]; 4];
        for (i, (axis, k)) in [(right, t / aspect), (up, t), (forward, (f + n) / (f - n)), (forward, 1.)].into_iter().enumerate() {
            for j in 0..3 {
                row[i][j] = axis[j] * k;
            }
            row[i][3] = -dot(&axis, &eye) * k;
        }
        row[2][3] -= 2. * f * n / (f - n);
        let plane = [(0, 1.), (0, -1.), (1, 1.), (1, -1.), (2, -1.)].map(|(a, sign): (usize, f32)| {
            let p: [f32; 4] = std::array::from_fn(|i| row[3][i] + sign * row[a][i]);
            let k = 1. / (dot(&p, &p) + 1e-20).sqrt();
            p.map(|v| v * k)
        });
        // The levels were made for a picture of 720 lines.
        Self { row, plane, eye, scale: t / 2.1943 * HEIGHT as f32 / 720. }
    }
    fn sees(&self, center: [f32; 3], half: [f32; 3]) -> bool {
        self.plane.iter().all(|p| dot(p, &center) + p[3] >= -(p[0].abs() * half[0] + p[1].abs() * half[1] + p[2].abs() * half[2]))
    }
}
#[derive(Clone, Copy)]
struct Seen {
    key: u32,
    held: u16,
    part: u16,
    want: u16,
    look: u16,
}

/// Textures by unit: what the GPU has now, so that nothing is set twice.
struct Units {
    ctx: *mut SceGxmContext,
    set: [[u32; 4]; 16],
    /// For what has not come yet, flat and cube: the GPU hangs when it reads where nothing is.
    blank: [SceGxmTexture; 2],
}
impl Units {
    /// What the programs `units` read and nothing stands for.
    unsafe fn fill(&mut self, units: u16, cubes: u16) {
        for unit in 0..16 {
            if units >> unit & 1 > 0 && self.set[unit] == [0; 4] {
                let blank = self.blank[usize::from(cubes >> unit & 1)];
                self.bind(unit, &blank);
            }
        }
    }
    unsafe fn bind(&mut self, unit: usize, t: &SceGxmTexture) {
        let words: [u32; 4] = std::mem::transmute_copy(t);
        if self.set[unit] != words {
            self.set[unit] = words;
            sceGxmSetFragmentTexture(self.ctx, unit as u32, t);
        }
    }
}

pub struct Scene {
    programs: Programs,
    vram: Arena,
    main: Arena,
    ring: Ring,
    pub store: Store<SceGxmTexture>,
    areas: Vec<Vec<Look>>,
    looks: Vec<Look>,
    textures: Vec<SceGxmTexture>,
    parts: Vec<WorldPart>,
    models: Vec<Model>,
    vertices: *const u8,
    indices: *const u8,
    /// Models by the number that the app gave them.
    known: Vec<Option<usize>>,
    /// What stays bound for the frame, by unit.
    fixed: [Option<SceGxmTexture>; 16],
    hud: Option<SceGxmTexture>,
    target: Target,
    bloom: [Target; 3],
    panes: Vec<Option<Target>>,
    filters: [usize; 3],
    present: usize,
    quad: usize,
    corner: *const u8,
    triangle: *const u16,
    squares: *const u16,
    units: Units,
    seen: Vec<Seen>,
    pub drawn: [u32; 2],
    pub by_file: [u32; 8],
    pub panes_drawn: u32,
    pub pace: Pace,
    pub size: [u32; 2],
    /// Not zero: whatever the GPU has time for.
    pub scale: f32,
    /// Of this picture's passes the next one is the last.
    last: bool,
    /// The part of the target that has a picture.
    picture: SceGxmTexture,
    pub without: Vec<String>,
    /// Microseconds of the GPU, when the test asks for them: panes, view, glow.
    pub timed: Option<[u32; 3]>,
}
const MOST_QUADS: usize = 512;

impl Scene {
    pub unsafe fn load(mut told: impl FnMut(&'static str)) -> Result<Self, String> {
        told("programs");
        let mut programs = Programs::load(Patcher::new(512 << 10, 512 << 10, 1 << 20)?, &asset("programs.bin")?)?;
        crate::usb::log("targets");
        let (mut vram, mut main) = (Arena::new(Kind::Cdram, 1 << 20), Arena::new(Kind::Main, 1 << 20));
        let ctx = vita2d_get_context();
        let mut target = |w, h, msaa, depth| Target::new(&mut vram, &mut main, w, h, ColorFormat::Rgba8, msaa, depth);
        let view = target(WIDTH, HEIGHT, SAMPLES, Depth::Transient)?;
        let bloom = [target(240, 136, Msaa::None, Depth::None)?, target(120, 68, Msaa::None, Depth::None)?, target(120, 68, Msaa::None, Depth::None)?];

        told("things");
        let world = asset("world.pak")?;
        let mut sections: HashMap<String, (usize, usize)> = HashMap::new();
        for k in 0..pod::<u32>(&world[4..]) as usize {
            let e = &world[16 + 16 * k..];
            sections.insert(name(&e[..4]), (pod::<u32>(&e[4..]) as usize, pod::<u32>(&e[8..]) as usize));
        }
        let section = |tag: &str| sections.get(tag).and_then(|&(at, n)| world.get(at..at + n)).ok_or_else(|| format!("world.pak has no {tag}"));
        let put = |arena: &mut Arena, tag: &str, align: usize| -> Result<*const u8, String> {
            let from = section(tag)?;
            let to = arena.alloc(from.len().max(16), align)?;
            std::ptr::copy_nonoverlapping(from.as_ptr(), to, from.len());
            Ok(to)
        };
        let nothing = vram.alloc(8 * 8 * 4 * 6, 2048)?;
        std::ptr::write_bytes(nothing, 0, 8 * 8 * 4 * 6);
        let blank = [texture(&Texture::new([5, 1, 3, 0, 0, 2], [8, 8]), nothing)?, texture(&Texture::new([5, 1, 0, 0, 0, 6], [8, 8]), nothing)?];
        let texels = put(&mut vram, "TEXL", 2048)?;
        let (vertices, indices) = (put(&mut main, "VERT", 64)?, put(&mut main, "INDX", 64)?);
        let (mut textures, mut fixed, mut hud) = (Vec::new(), [None; 16], None);
        for t in words::<WorldTexture>(section("TEXS")?) {
            let wrap = if t.wrap > 0 { 3 } else { 0 };
            let plain = Texture::new([t.format, t.mips, wrap, t.aniso, t.gamma, t.dimension], [t.width, t.height]);
            let made = texture(&plain, texels.add(t.offset as usize).cast_mut())?;
            let title = name(&t.name);
            if let Some(unit) = title.strip_prefix('@') {
                fixed[unit.split(' ').next().and_then(|n| n.parse::<usize>().ok()).filter(|n| *n < 16).ok_or("a texture's unit")?] = Some(made);
            }
            if title == "hud" {
                hud = Some(made);
            }
            textures.push(made);
        }
        let shapes: Vec<Shape> = section("LAYO")?.chunks_exact(108).map(|b| Shape {
            stride: pod(&b[4..]),
            attributes: (0..pod::<u32>(b) as usize).map(|k| { let a = &b[12 + 8 * k..]; [a[0], a[2], a[3], a[4]] }).collect(),
        }).collect();
        let samples = [Msaa::None.gxm(), SAMPLES.gxm()];
        let mut looks = Vec::new();
        for m in words::<WorldMaterial>(section("MATS")?) {
            let (v, f) = (name(&m.program[0][0]), name(&m.program[0][1]));
            let mut pair = [0; 2];
            for (to, msaa) in pair.iter_mut().zip(samples) {
                *to = programs.pair(&v, &f, &shapes[m.layout as usize], blend(m.flags), msaa)?;
            }
            looks.push(Look { pair, flags: m.flags, texture: m.texture });
        }
        let (parts, models) = (part(section("PART")?), part(section("MODL")?));
        drop(world);

        told("pieces");
        let flat = Shape { stride: 8, attributes: vec![[0, 0, 2, 2]] };
        let mut filter = |name| programs.pair("post", name, &flat, Blend::Opaque, samples[0]);
        let (filters, present) = ([filter("down")?, filter("average")?, filter("blur")?], filter("present")?);
        let quad = programs.pair("quad", "quad", &Shape { stride: 20, attributes: vec![[0, 0, 4, 2], [3, 16, 4, 4]] }, Blend::Alpha, samples[0])?;
        let corner = main.alloc(24, 16)?;
        std::ptr::copy_nonoverlapping([-1f32, -1., 3., -1., -1., 3.].as_ptr().cast(), corner, 24);
        let squares = main.alloc(MOST_QUADS * 12, 16)?.cast::<u16>();
        for n in 0..MOST_QUADS {
            for (k, i) in [0, 1, 2, 0, 2, 3].into_iter().enumerate() {
                squares.add(n * 6 + k).write((n * 4 + i) as u16);
            }
        }
        let ring = Ring::new(MOST_QUADS * 80 + 4096, 4)?;
        // The panes, before the pieces take what is left.
        let panes = vec![Some(Target::new(&mut vram, &mut main, 512, 140, ColorFormat::Rgba8, Msaa::None, Depth::Transient)?),
                         Some(Target::new(&mut vram, &mut main, 200, 200, ColorFormat::Rgba8, Msaa::None, Depth::Transient)?)];
        told("rooms");
        let rooms = [largest(ROOMS[0], SPARE[0])?, largest(ROOMS[1], SPARE[1])?];
        told("store");
        let store = Store::open(rooms, ROOM_OF, |t, at| texture(t, at))?;
        told("looks");
        let mut areas = Vec::new();
        for file in &store.files {
            let mut list = Vec::new();
            for m in file.iter().flat_map(|f| f.materials.iter().map(move |m| (m, &f.layouts[m.layout as usize]))) {
                let (m, l) = m;
                let shape = Shape { stride: l.stride, attributes: l.attribute[..l.count as usize].to_vec() };
                let mut pair = [0; 2];
                for (to, msaa) in pair.iter_mut().zip(samples) {
                    *to = programs.pair(&name(&m.vertex), &name(&m.fragment), &shape, blend(m.flags), msaa)?;
                }
                list.push(Look { pair, flags: m.flags, texture: [0, 1, 2, 3, -1, -1, -1, -1] });
            }
            areas.push(list);
        }
        Ok(Self {
            programs, vram, main, ring, store, areas, looks, textures, parts, models, vertices, indices, known: Vec::new(), fixed, hud, target: view, bloom, panes, filters, present, quad,
            corner, triangle: squares, squares, units: Units { ctx, set: [[0; 4]; 16], blank }, seen: Vec::new(), drawn: [0; 2], by_file: [0; 8], panes_drawn: 0, pace: Pace::new(5000)?, size: [WIDTH, HEIGHT], scale: 0., last: false, picture: std::mem::zeroed(), without: Vec::new(), timed: None,
        })
    }
    /// What the app said once, and what it says every frame.
    pub fn hear(&mut self, said: &mut Said) {
        if let Some(names) = said.names.take() {
            self.programs.values.expect(&names);
        }
        if let Some(models) = said.models.take() {
            self.known = models.iter().map(|m| self.models.iter().position(|k| name(&k.name) == *m)).collect();
        }
        if let Some(areas) = said.areas.take() {
            let none = self.is_out("areas");
            self.store.want(if none { &[] } else { &areas });
        }
        self.programs.values.take(&said.params);
        self.store.step();
        said.missing = self.store.missing as f32;
        // Pictures that everything shares, such as what is around the car. One that is not there yet leaves the last.
        for i in 0..self.store.wanted.len() {
            let w = self.store.wanted[i];
            if !(1. ..=16.).contains(&w.unit) {
                continue;
            }
            if let Some(slot) = self.store.ready(w.area) {
                if let Some(t) = self.store.held[slot].as_ref().and_then(|h| h.textures.first()) {
                    self.fixed[w.unit as usize - 1] = Some(*t);
                }
            }
        }
    }
    fn gather(&mut self, c: &Camera) -> usize {
        self.seen.clear();
        for (n, w) in self.store.wanted.iter().enumerate() {
            if w.hidden > 0. {
                continue;
            }
            let Some(slot) = [w.area, w.instead, w.last - 1.].into_iter().find_map(|a| self.store.ready(a)) else { continue };
            let h = self.store.held[slot].as_ref().unwrap();
            let Some(e) = self.store.entry(h.area as f32) else { continue };
            let box_of = |low: [f32; 3], high: [f32; 3]| (std::array::from_fn(|k| (low[k] + high[k]) / 2. + w.at[k]), std::array::from_fn(|k| (high[k] - low[k]) / 2.));
            let (middle, half) = box_of(e.low, e.high);
            if !c.sees(middle, half) {
                continue;
            }
            let file = h.area / crate::store::STEP;
            for (i, p) in h.parts.iter().enumerate() {
                let center = std::array::from_fn(|k| p.center[k] + w.at[k]);
                if !c.sees(center, p.half) {
                    continue;
                }
                let look = &self.areas[file][p.material as usize];
                let group = if look.flags & SKY > 0 { 3 } else if look.flags & (BLEND | ADD) > 0 { 4 } else if look.flags & FRINGE > 0 { 2 } else { u32::from(look.flags & ALPHA_TEST > 0) };
                let d: f32 = (0..3).map(|k| ((c.eye[k] - center[k]).abs() - p.half[k]).max(0.).powi(2)).sum();
                let far = (d.sqrt() + 1.).to_bits() >> 22 & 511;
                // The GPU finds what hides what by itself: solid things only by their programs, and what discards near to far.
                let key = match group {
                    0 => (file as u32) << 16 | p.material << 9 | far,
                    3 => n as u32,
                    4 => (511 - far) << 12,
                    _ => far << 12 | p.material,
                };
                self.seen.push(Seen { key: group << 28 | key, held: slot as u16, part: i as u16, want: n as u16, look: p.material as u16 });
                self.by_file[file] += p.count / 3;
            }
        }
        self.seen.sort_unstable_by_key(|s| s.key);
        self.seen.partition_point(|s| s.key >> 28 < 4)
    }
    unsafe fn state(&mut self, look: &Look, msaa: usize) -> Result<(), String> {
        let (ctx, f) = (self.programs.ctx, look.flags);
        self.programs.bind(look.pair[msaa])?;
        sceGxmSetCullMode(ctx, if f & TWO_SIDED > 0 { SceGxmCullMode_SCE_GXM_CULL_NONE } else { SceGxmCullMode_SCE_GXM_CULL_CW });
        sceGxmSetFrontDepthWriteEnable(ctx, if f & NO_DEPTH_WRITE > 0 { SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED } else { SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED });
        let (factor, units) = if f & OFFSET > 0 { (-1, -4) } else { (0, 0) };
        sceGxmSetFrontDepthBias(ctx, factor, units);
        let (units, cubes) = (self.programs.pairs[look.pair[msaa]].units, self.programs.pairs[look.pair[msaa]].cubes);
        for unit in 0..16 {
            if let (true, Some(t)) = (units >> unit & 1 > 0, &self.fixed[unit]) {
                self.units.bind(unit, t);
            }
        }
        self.units.fill(units, cubes);
        Ok(())
    }
    unsafe fn draw_areas(&mut self, from: usize, to: usize, msaa: usize) -> Result<(), String> {
        let mut last = None;
        for n in from..to {
            let s = self.seen[n];
            let h = self.store.held[s.held as usize].as_ref().unwrap();
            let (file, base) = (h.area / crate::store::STEP, h.base);
            let (p, at) = (h.parts[s.part as usize], self.store.wanted[s.want as usize].at);
            let look = self.areas[file][s.look as usize];
            if last != Some((file, s.look)) {
                last = Some((file, s.look));
                self.state(&look, msaa)?;
            }
            let units = self.programs.pairs[look.pair[msaa]].units;
            let h = self.store.held[s.held as usize].as_ref().unwrap();
            for k in 0..4 {
                if p.texture[k] >= 0 && units >> k & 1 > 0 {
                    self.units.bind(k, &h.textures[p.texture[k] as usize]);
                }
            }
            let mut own = [[0.; 4]; 6];
            own[0] = [p.origin[0] + at[0], p.origin[1] + at[1], p.origin[2] + at[2], p.unit];
            own[4] = p.value[0];
            own[5] = p.value[1];
            self.programs.draw(&own, base.add(p.vertices as usize), base.add(p.indices as usize * 2).cast(), p.count)?;
            self.drawn[0] += 1;
            self.drawn[1] += p.count / 3;
        }
        Ok(())
    }
    unsafe fn draw_nodes(&mut self, nodes: &[Node], c: &Camera, blended: bool, msaa: usize) -> Result<(), String> {
        for o in nodes {
            let Some(m) = self.known.get(o.model as usize).copied().flatten().map(|m| self.models[m]).filter(|_| o.flags as u32 & 1 == 0) else { continue };
            let at = o.matrix.map(|r| r[3]);
            let size = (0..3).map(|j| (0..3).map(|i| o.matrix[i][j].powi(2)).sum::<f32>()).fold(0., f32::max).sqrt();
            if !c.sees(at, [m.radius * size; 3]) {
                continue;
            }
            let far = (0..3).map(|k| (at[k] - c.eye[k]).powi(2)).sum::<f32>().sqrt() / (c.scale * size.max(1e-6));
            let level = ((far.max(0.01).to_bits() >> 23) as i32 - 128).clamp(0, 7) as usize;
            for k in m.first..m.first + m.count {
                let p = self.parts[k as usize];
                let look = self.looks[p.material as usize];
                let [first, count, _] = p.level[level];
                if count == 0 || blended != (look.flags & (BLEND | ADD) > 0) {
                    continue;
                }
                self.state(&look, msaa)?;
                let units = self.programs.pairs[look.pair[msaa]].units;
                for k in 0..8 {
                    if look.texture[k] >= 0 && units >> k & 1 > 0 {
                        self.units.bind(k, &self.textures[look.texture[k] as usize]);
                    }
                }
                let mut own = [[0.; 4]; 8];
                own[0] = [p.origin[0], p.origin[1], p.origin[2], p.unit];
                own[1..4].copy_from_slice(&o.matrix);
                own[4..].copy_from_slice(&o.value);
                self.programs.draw(&own, self.vertices.add(p.vertices as usize), self.indices.add(first as usize * 2).cast(), count)?;
                self.drawn[0] += 1;
                self.drawn[1] += count / 3;
            }
        }
        Ok(())
    }
    unsafe fn open(&mut self, [w, h]: [u32; 2], depth: bool) {
        let ctx = self.programs.ctx;
        self.units.set = [[0; 4]; 16];
        self.programs.picture();
        let (w, h) = (w as f32 / 2., h as f32 / 2.);
        sceGxmSetViewportEnable(ctx, SceGxmViewportMode_SCE_GXM_VIEWPORT_ENABLED);
        sceGxmSetViewport(ctx, w, w, h, -h, 0.5, 0.5);
        sceGxmSetRegionClip(ctx, SceGxmRegionClipMode_SCE_GXM_REGION_CLIP_NONE, 0, 0, 0, 0);
        sceGxmSetTwoSidedEnable(ctx, SceGxmTwoSidedMode_SCE_GXM_TWO_SIDED_DISABLED);
        sceGxmSetFrontPolygonMode(ctx, SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL);
        sceGxmSetFrontDepthFunc(ctx, if depth { SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_LESS_EQUAL } else { SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS });
        if !depth {
            sceGxmSetFrontDepthWriteEnable(ctx, SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
            sceGxmSetCullMode(ctx, SceGxmCullMode_SCE_GXM_CULL_NONE);
            sceGxmSetFrontDepthBias(ctx, 0, 0);
        }
    }
    /// The view's pass, over as much of its target as `size` says. Read by other passes, that part is a whole picture.
    unsafe fn begin_view(&mut self) -> Result<(), String> {
        let ([w, h], t) = (self.size, &mut self.target);
        if let Some(depth) = t.depth.as_mut() {
            sceGxmDepthStencilSurfaceSetBackgroundDepth(depth, 1.);
        }
        let format = SceGxmTextureFormat_SCE_GXM_TEXTURE_FORMAT_U8U8U8U8_ABGR;
        let rc = sceGxmTextureInitLinearStrided(&mut self.picture, sceGxmTextureGetData(&t.texture), format, w, h, WIDTH * 4);
        if rc < 0 {
            return Err(format!("a picture of {w}x{h}: {rc:08x}"));
        }
        sceGxmTextureSetMagFilter(&mut self.picture, SceGxmTextureFilter_SCE_GXM_TEXTURE_FILTER_LINEAR);
        sceGxmTextureSetUAddrMode(&mut self.picture, SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_CLAMP);
        sceGxmTextureSetVAddrMode(&mut self.picture, SceGxmTextureAddrMode_SCE_GXM_TEXTURE_ADDR_CLAMP);
        let region = SceGxmValidRegion { xMax: w - 1, yMax: h - 1 };
        let rc = sceGxmBeginScene(self.programs.ctx, 0, t.rt, &region, std::ptr::null_mut(), std::ptr::null_mut(), &t.color, t.depth.as_ref().map_or(std::ptr::null(), |d| d as *const _));
        if rc < 0 { Err(format!("the view's pass {rc:08x}")) } else { Ok(()) }
    }
    fn look(&mut self, c: &Camera) {
        self.programs.values.set("e_view", &c.row);
        self.programs.values.set("e_eye", &[[c.eye[0], c.eye[1], c.eye[2], 1.]]);
    }
    fn is_out(&self, what: &str) -> bool {
        self.without.iter().any(|w| w == what)
    }
    unsafe fn pane(&mut self, i: usize, w: &Window, far: f32) -> Result<(), String> {
        let Some(mut target) = self.panes[i].take() else { return Ok(()) };
        let size = [target.width, target.height];
        let c = Camera::new(w.right, w.up, w.forward, w.eye, w.fov, size[0] as f32 / size[1] as f32, [w.near, far]);
        self.look(&c);
        target.begin(self.programs.ctx, 1.)?;
        self.open(size, true);
        let solid = self.gather(&c);
        let done = self.draw_areas(0, solid, 0).and_then(|()| self.draw_areas(solid, self.seen.len(), 0));
        target.end(self.programs.ctx, None);
        self.panes[i] = Some(target);
        self.panes_drawn = std::mem::take(&mut self.drawn)[1];
        done
    }
    unsafe fn filter(&mut self, to: usize, pair: usize, from: SceGxmTexture, step: [f32; 2]) -> Result<(), String> {
        self.bloom[to].begin(self.programs.ctx, 1.)?;
        self.open([self.bloom[to].width, self.bloom[to].height], false);
        self.programs.bind(pair)?;
        self.units.bind(0, &from);
        let done = self.programs.draw(&[[step[0], step[1], 0., 0.]], self.corner, self.triangle, 3);
        let told = if std::mem::take(&mut self.last) { Some(self.pace.last()) } else { None };
        self.bloom[to].end(self.programs.ctx, told.as_ref());
        done
    }
    /// All but the panel's own pass.
    pub unsafe fn draw(&mut self, said: &Said) -> Result<(), String> {
        let Some(v): Option<View> = said.view else { return Ok(()) };
        let mut clock = pocketjs_vita::frame_timing::now_us();
        let mut spent = |scene: &mut Self, n: usize| {
            if let Some(t) = &mut scene.timed {
                sceGxmFinish(scene.programs.ctx);
                let now = pocketjs_vita::frame_timing::now_us();
                t[n] = (now - std::mem::replace(&mut clock, now)) as u32;
            }
        };
        crate::usb::mark("panes");
        self.pace.step(v.budget);
        if self.scale > 0. {
            self.pace.scale = self.scale.clamp(0.5, 1.);
        }
        self.size = [self.pace.edge(WIDTH), self.pace.edge(HEIGHT)];
        self.pace.begin();
        self.programs.frame();
        self.ring.next_frame();
        self.drawn = [0; 2];
        self.panes_drawn = 0;
        if self.timed.is_some() {
            sceGxmFinish(self.programs.ctx);
        }
        for (i, w) in said.windows.iter().enumerate().take(self.panes.len()) {
            if w.fresh > 0. && !self.is_out("panes") {
                self.pane(i, w, v.far)?;
            }
            if let (1..=15, Some(t)) = (w.unit as usize, &self.panes[i]) {
                self.fixed[w.unit as usize] = Some(t.texture);
            }
        }
        if self.panes_drawn > 0 {
            self.pace.sent();
        }
        spent(self, 0);
        crate::usb::mark("view");
        self.by_file = [0; 8];
        let c = Camera::new(v.right, v.up, v.forward, v.eye, v.fov, WIDTH as f32 / HEIGHT as f32, [v.near, v.far]);
        self.look(&c);
        self.begin_view()?;
        self.open(self.size, true);
        let (areas, nodes) = (!self.is_out("areas"), !self.is_out("nodes"));
        let mut all = || -> Result<(), String> {
            if nodes {
                self.draw_nodes(&said.nodes, &c, false, 1)?;
            }
            if areas {
                let solid = self.gather(&c);
                if !self.without.is_empty() {
                    let names: Vec<_> = self.store.files.iter().map(|f| f.as_ref().map_or(vec![], |f| f.materials.iter().map(|m| name(&m.fragment)).collect())).collect();
                    let (held, out) = (&self.store.held, &self.without);
                    let count = self.seen.len();
                    self.seen.retain(|s| !out.contains(&names[held[s.held as usize].as_ref().unwrap().area / crate::store::STEP][s.look as usize]));
                    if self.seen.len() != count {
                        let solid = self.seen.partition_point(|s| s.key >> 28 < 4);
                        self.draw_areas(0, solid, 1)?;
                        return self.draw_areas(solid, self.seen.len(), 1);
                    }
                }
                self.draw_areas(0, solid, 1)?;
                self.draw_areas(solid, self.seen.len(), 1)?;
            }
            if nodes {
                self.draw_nodes(&said.nodes, &c, true, 1)?;
            }
            Ok(())
        };
        let done = all();
        let glows = v.lens[0] > 0. && !self.is_out("glow");
        self.pace.sent();
        let told = if glows { None } else { Some(self.pace.last()) };
        self.target.end(self.programs.ctx, told.as_ref());
        done?;
        spent(self, 1);
        crate::usb::mark("glow");
        if glows {
            let [w, h] = self.size.map(|n| 1. / n as f32);
            self.filter(0, self.filters[0], self.picture, [w, h])?;
            let [w, h] = [1. / WIDTH as f32, 1. / HEIGHT as f32];
            self.filter(1, self.filters[1], self.bloom[0].texture, [2. * w, 2. * h])?;
            self.filter(2, self.filters[2], self.bloom[1].texture, [1. / 128., 0.])?;
            self.last = true;
            self.filter(1, self.filters[2], self.bloom[2].texture, [0., 1. / 72.])?;
        }
        spent(self, 2);
        Ok(())
    }
    /// Onto the panel, whose pass is open.
    pub unsafe fn show(&mut self, said: &Said) -> Result<(), String> {
        self.open([WIDTH, HEIGHT], false);
        self.programs.bind(self.present)?;
        for unit in 0..16 {
            if let (true, Some(t)) = (self.programs.pairs[self.present].units >> unit & 1 > 0, &self.fixed[unit]) {
                self.units.bind(unit, t);
            }
        }
        self.units.bind(0, &self.picture);
        self.units.bind(1, &self.bloom[1].texture);
        let p = &self.programs.pairs[self.present];
        self.units.fill(p.units, p.cubes);
        self.programs.draw(&[[0.25 / WIDTH as f32, 0., 0., 0.]], self.corner, self.triangle, 3)?;
        let Some(hud) = self.hud.filter(|_| !said.quads.is_empty() && !self.is_out("quads")) else { return Ok(()) };
        let quads: &[Quad] = &said.quads[..said.quads.len().min(MOST_QUADS)];
        let to = self.ring.alloc(quads.len() * 80, 16).ok_or("room for the quads")?;
        for (n, q) in quads.iter().enumerate() {
            let rgba = q.rgba.map(|v| (v.clamp(0., 1.) * 255. + 0.5) as u8);
            for k in 0..4 {
                let (r, b) = (k == 1 || k == 2, k >= 2);
                let (x, y) = (q.at[0] + if r { q.at[2] } else { 0. }, q.at[1] + if b { q.at[3] } else { 0. });
                let corner = [x / 640. - 1., 1. - y / 360., q.uv[if r { 2 } else { 0 }], q.uv[if b { 3 } else { 1 }]];
                let at = to.add((n * 4 + k) * 20);
                at.cast::<[f32; 4]>().write_unaligned(corner);
                at.add(16).cast::<[u8; 4]>().write(rgba);
            }
        }
        self.programs.bind(self.quad)?;
        self.units.bind(0, &hud);
        self.programs.draw(&[], to, self.squares, quads.len() as u32 * 6)
    }
    pub fn memory(&self) -> [usize; 2] {
        [self.vram.reserved() >> 20, self.main.reserved() >> 20]
    }
}
/// The largest block of a kind that there is but for `spare`.
unsafe fn largest(kind: Kind, spare: usize) -> Result<Block, String> {
    let mut size = 256 << 20;
    while size > 8 << 20 {
        if let Ok(b) = Block::new(kind, size) {
            b.free();
            return Block::new(kind, size - spare);
        }
        size -= 1 << 20;
    }
    Err(format!("no room for pieces in {kind:?}"))
}
