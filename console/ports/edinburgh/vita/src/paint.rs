//! The compiled materials on GXM: their programs and maps, and the values the
//! CPU writes for a pass, a model or a draw. Which material is which, and what
//! light does to it, is the materials' own business.
use crate::bundle::{Bundle, Mix, Number, Write};
use crate::city::{Camera, Vec3};
use crate::data::asset;
use crate::lighting::{dot, length, scale, sub, Air, Lit};
use crate::maps::Maps;
use pocket_vita_gxm::{
    mem::Arena,
    patcher::Patcher,
    program::{self, Attr, Blend, Gxp, Output, Registered},
    target::Msaa,
};
use std::collections::HashMap;
use std::ffi::c_void;
use std::ptr;
use vita2d_sys as g;

/// Values that every draw of the street changes.
const MOVING: [&str; 4] = ["unit", "offset", "clip", "basinOrigin"];

/// Where the components of a named value are.
pub struct Slot<const N: usize>([Option<usize>; N]);
impl<const N: usize> Slot<N> {
    fn new(bundle: &Bundle, name: &str) -> Self {
        Self(std::array::from_fn(|n| {
            bundle.name(&match N {
                1 => name.to_string(),
                9 => format!("{name}.{}{}", n / 3, n % 3),
                16 => format!("{name}.{}{}", n / 4, n % 4),
                _ => format!("{name}.{}", ["x", "y", "z", "w"][n]),
            })
        }))
    }
    #[inline]
    pub fn put(&self, values: &mut [f32], value: [f32; N]) {
        for (slot, v) in self.0.iter().zip(value) {
            if let Some(n) = slot {
                values[*n] = v;
            }
        }
    }
}
macro_rules! slots {
    ($($field:ident: $name:literal * $n:literal),* $(,)?) => {
        /// The values written for single draws, found once.
        pub struct Slots { $(pub $field: Slot<$n>),* }
        impl Slots {
            fn new(bundle: &Bundle) -> Self {
                Self { $($field: Slot::new(bundle, $name)),* }
            }
        }
    };
}
slots! {
    unit: "unit" * 1, offset: "offset" * 3, clip: "clip" * 16, basin: "basinOrigin" * 2,
    key_at: "keyAt" * 4, key: "keyLight" * 3, sky: "skyLight" * 3, ground: "groundLight" * 3, eye: "eyeAt" * 3, air: "air" * 3,
    head: "headTurn" * 1, frame: "frame" * 9, roll: "roll" * 2, steer: "steer" * 2,
    beams: "beams" * 1, brakes: "brakes" * 1, glowing: "glowing" * 1, keep: "keep" * 1, key_from: "keyFrom" * 3,
    horizon: "horizonGlow" * 3, zenith: "zenithGlow" * 3, stone: "stoneGlow" * 3, spread: "spread" * 1, cloth: "clothColour" * 3,
    shade: "shade" * 1, turn_x: "turnX" * 2, turn_y: "turnY" * 2, lean: "lean" * 2, spot: "spot" * 2,
}

struct Program {
    vertex: *mut g::SceGxmVertexProgram,
    fragment: *mut g::SceGxmFragmentProgram,
    /// Of the vertex stage and the fragment stage: floats, then halves.
    uniforms: [[*const g::SceGxmProgramParameter; 2]; 2],
    /// Texture unit, the map's name and its bias.
    samplers: Vec<(u32, usize, f32)>,
    /// The fragment stage's numbers in this run.
    run: *const c_void,
}

pub struct Mesh<'a> {
    pub streams: &'a [*const u8],
    pub indices: *const u8,
    pub count: u32,
}

pub struct Paint {
    pub bundle: Bundle,
    pub slots: Slots,
    pub values: Vec<f32>,
    maps: Vec<Option<g::SceGxmTexture>>,
    programs: Vec<Option<Program>>,
    /// Programs stay registered as long as the renderer lives.
    _registered: Vec<Registered>,
    weights: [Option<usize>; 4],
    cloth: Option<usize>,
    ctx: *mut g::SceGxmContext,
    scratch: Scratch,
    /// Draw calls and triangles since `frame`.
    pub work: [u32; 2],
}

/// Vertices the CPU writes each frame, in two halves: the GPU may still read
/// the one of the frame before.
struct Scratch {
    base: *mut u8,
    half: bool,
    used: usize,
    /// 0 1 2, 2 1 3 and so on, and then 0 1 2 3...
    quads: *const u8,
    points: *const u8,
}
const SCRATCH: usize = 192 * 1024;
/// Quads, or half as many lines, that one draw can have.
const QUADS: usize = 1024;

fn code(what: &str, rc: i32) -> Result<(), String> {
    if rc < 0 {
        Err(format!("{what} {rc:08x}"))
    } else {
        Ok(())
    }
}

impl Paint {
    /// `single` says which materials are for targets with one sample a pixel.
    pub unsafe fn load(
        patcher: &Patcher,
        maps: &Maps,
        ram: &mut Arena,
        coverage: Msaa,
        single: impl Fn(&str) -> bool,
    ) -> Result<Self, String> {
        let bundle = Bundle::read(&asset("materials")?, &MOVING)?;
        let mut registered: Vec<Registered> = Vec::new();
        let mut known: HashMap<Vec<u8>, usize> = HashMap::new();
        let mut programs = Vec::new();
        for m in &bundle.materials {
            // The console has a HUD of its own.
            if m.name == "hud" {
                programs.push(None);
                continue;
            }
            let [vs, fs] = {
                let mut register = |gxp: &Vec<u8>| -> Result<usize, String> {
                    if let Some(&n) = known.get(gxp) {
                        return Ok(n);
                    }
                    registered.push(Registered::new(patcher.raw, Gxp::new(gxp)?)?);
                    known.insert(gxp.clone(), registered.len() - 1);
                    Ok(registered.len() - 1)
                };
                [register(&m.vertex.gxp)?, register(&m.fragment.gxp)?]
            };
            let (vs, fs) = (&registered[vs], &registered[fs]);
            let mut attributes = Vec::new();
            for a in &m.attributes {
                attributes.push(Attr {
                    reg: vs
                        .attribute_index(&a.name)
                        .ok_or_else(|| format!("{}: no {}", m.name, a.name))?,
                    offset: a.offset,
                    format: match a.format {
                        Number::F32 => program::F32,
                        Number::F16 => program::F16,
                        Number::I16 => program::S16,
                        Number::I16N => program::S16N,
                        Number::U8 => program::U8,
                        Number::U8N => program::U8N,
                    },
                    count: a.size,
                    stream: a.stream,
                });
            }
            let mut samplers = Vec::new();
            for s in &m.samplers {
                let unit = fs
                    .sampler_index(&s.parameter)
                    .ok_or_else(|| format!("{}: no {}", m.name, s.parameter))?;
                samplers.push((unit, s.map, s.bias));
            }
            let blend = match m.mix {
                Mix::Opaque => Blend::Opaque,
                Mix::Premultiplied => Blend::Premultiplied,
                Mix::Add => Blend::Additive,
            };
            let samples = if single(&m.name) { Msaa::None } else { coverage };
            programs.push(Some(Program {
                vertex: program::vertex_program(patcher.raw, vs, &attributes, &m.strides)
                    .map_err(|e| format!("{}: {e}", m.name))?,
                fragment: program::fragment_program(
                    patcher.raw,
                    fs,
                    Output::Uchar4,
                    samples.gxm(),
                    blend,
                    vs.program(),
                )
                .map_err(|e| format!("{}: {e}", m.name))?,
                uniforms: [vs, fs].map(|s| [s.param("f"), s.param("h")]),
                samplers,
                run: ptr::null(),
            }));
        }
        Ok(Self {
            slots: Slots::new(&bundle),
            values: vec![0.; bundle.names.len()],
            maps: bundle.names.iter().map(|n| maps.get(n)).collect(),
            weights: std::array::from_fn(|n| bundle.name(&format!("weight.{n}"))),
            cloth: bundle.name("cloth"),
            programs,
            _registered: registered,
            ctx: g::vita2d_get_context(),
            scratch: Scratch::new(ram)?,
            work: [0; 2],
            bundle,
        })
    }
    pub fn frame(&mut self) {
        self.scratch.half = !self.scratch.half;
        self.scratch.used = 0;
        self.work = [0; 2];
    }

    pub fn set(&mut self, name: &str, value: f32) {
        if let Some(n) = self.bundle.name(name) {
            self.values[n] = value;
        }
    }
    pub fn set_all(&mut self, name: &str, value: &[f32]) {
        for (c, v) in ["x", "y", "z", "w"].iter().zip(value) {
            self.set(&format!("{name}.{c}"), *v);
        }
    }
    /// A map made on the console itself.
    pub fn map(&mut self, name: &str, texture: g::SceGxmTexture) {
        if let Some(n) = self.bundle.name(name) {
            self.maps[n] = Some(texture);
        }
    }
    pub fn wear(&mut self, cloth: g::SceGxmTexture) {
        if let Some(n) = self.cloth {
            self.maps[n] = Some(cloth);
        }
    }
    /// The weights of a pose's keys, which are in steps of 1/8192 m.
    pub fn pose(&mut self, weights: [f32; 4]) {
        for (slot, w) in self.weights.iter().zip(weights) {
            if let Some(n) = slot {
                self.values[*n] = w / 8192.;
            }
        }
    }
    /// The light on a model whose own axes are `axes`, `size` large, at `at`.
    /// Its programs work in that frame, with the haze up to it already in.
    pub fn lit(&mut self, lit: &Lit, air: &Air, cam: &Camera, at: Vec3, axes: [Vec3; 3], size: f32) {
        let own = |v: Vec3| axes.map(|a| dot(a, v));
        let eye = sub(cam.eye, at);
        let clear = air.clear(length(eye));
        let (s, v) = (&self.slots, &mut self.values);
        let [x, y, z, local] = lit.source;
        let per = if local > 0. { 1. / size } else { 1. };
        let [x, y, z] = scale(own([x, y, z]), per);
        s.key_at.put(v, [x, y, z, local]);
        s.key.put(v, scale(lit.key, clear));
        s.sky.put(v, scale(lit.sky, clear));
        s.ground.put(v, scale(lit.ground, clear));
        s.eye.put(v, scale(own(eye), 1. / size));
        s.air.put(v, scale(air.haze, 1. - clear));
    }

    unsafe fn send(&mut self, material: usize, stage: usize) -> Result<*const c_void, String> {
        let m = &self.bundle.materials[material];
        let numbers = if stage == 0 { &m.vertex.numbers } else { &m.fragment.numbers };
        if numbers.iter().all(|n| n.is_empty()) {
            return Ok(ptr::null());
        }
        let mut data = ptr::null_mut();
        let rc = if stage == 0 {
            g::sceGxmReserveVertexDefaultUniformBuffer(self.ctx, &mut data)
        } else {
            g::sceGxmReserveFragmentDefaultUniformBuffer(self.ctx, &mut data)
        };
        code("GXM uniforms", rc)?;
        let program = self.programs[material].as_ref().unwrap();
        for (parameter, values) in program.uniforms[stage].iter().zip(numbers) {
            if !values.is_empty() {
                program::set_uniform(data, *parameter, values);
            }
        }
        Ok(data)
    }
    /// Makes `material` the one that the next draws are in, with the values as
    /// they are now.
    pub unsafe fn begin(&mut self, material: usize) -> Result<(), String> {
        let m = &mut self.bundle.materials[material];
        m.vertex.compute(&self.values, Write::All);
        m.fragment.compute(&self.values, Write::All);
        self.bind(material)?;
        let run = self.send(material, 1)?;
        self.programs[material].as_mut().unwrap().run = run;
        Ok(())
    }
    /// Returns to a material that `begin` had in this pass.
    pub unsafe fn resume(&mut self, material: usize) -> Result<(), String> {
        self.bind(material)?;
        let run = self.programs[material].as_ref().unwrap().run;
        if !run.is_null() {
            code("GXM uniforms", g::sceGxmSetFragmentDefaultUniformBuffer(self.ctx, run))?;
        }
        Ok(())
    }
    unsafe fn bind(&mut self, material: usize) -> Result<(), String> {
        let (ctx, m) = (self.ctx, &self.bundle.materials[material]);
        let program = self.programs[material]
            .as_ref()
            .ok_or_else(|| format!("{} is not for this console", m.name))?;
        g::sceGxmSetVertexProgram(ctx, program.vertex);
        g::sceGxmSetFragmentProgram(ctx, program.fragment);
        for &(unit, map, bias) in &program.samplers {
            let mut texture = self.maps[map]
                .ok_or_else(|| format!("{}: no map {}", m.name, self.bundle.names[map]))?;
            if bias != 0. {
                let from = g::sceGxmTextureGetLodBias(&texture) as f32;
                let to = (from + bias * 8.).round().clamp(0., 63.);
                g::sceGxmTextureSetLodBias(&mut texture, to as u32);
            }
            code("GXM texture", g::sceGxmSetFragmentTexture(ctx, unit, &texture))?;
        }
        use g::*;
        let write = m.depth && m.mix == Mix::Opaque;
        sceGxmSetFrontDepthFunc(
            ctx,
            if m.depth {
                SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_LESS_EQUAL
            } else {
                SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS
            },
        );
        sceGxmSetFrontDepthWriteEnable(
            ctx,
            if write {
                SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED
            } else {
                SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED
            },
        );
        sceGxmSetFrontPolygonMode(
            ctx,
            if m.lines {
                SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_LINE
            } else {
                SceGxmPolygonMode_SCE_GXM_POLYGON_MODE_TRIANGLE_FILL
            },
        );
        Ok(())
    }
    /// Draws in the material that `begin` or `resume` left, with those values
    /// that differ between draws of the street as they are now.
    pub unsafe fn next(&mut self, material: usize, mesh: &Mesh) -> Result<(), String> {
        let stage = &mut self.bundle.materials[material].vertex;
        stage.compute(&self.values, Write::Moving);
        self.submit(material, mesh)
    }
    /// Draws more of what `next` drew last: the same vertices and values.
    pub unsafe fn more(&mut self, mesh: &Mesh) -> Result<(), String> {
        self.triangles(false, mesh)
    }
    /// One mesh in a material of its own.
    pub unsafe fn draw(&mut self, material: usize, mesh: &Mesh) -> Result<(), String> {
        self.begin(material)?;
        self.submit(material, mesh)
    }
    unsafe fn submit(&mut self, material: usize, mesh: &Mesh) -> Result<(), String> {
        self.send(material, 0)?;
        for (n, &stream) in mesh.streams.iter().enumerate() {
            g::sceGxmSetVertexStream(self.ctx, n as u32, stream.cast());
        }
        self.triangles(self.bundle.materials[material].lines, mesh)
    }
    unsafe fn triangles(&mut self, lines: bool, mesh: &Mesh) -> Result<(), String> {
        self.work[0] += 1;
        self.work[1] += mesh.count / 3;
        code(
            "GXM draw",
            g::sceGxmDraw(
                self.ctx,
                if lines {
                    g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_LINES
                } else {
                    g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES
                },
                g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16,
                mesh.indices.cast(),
                mesh.count,
            ),
        )
    }
    /// Sprites, four corners each.
    pub unsafe fn sprites(&mut self, material: usize, corners: &[Corner]) -> Result<(), String> {
        for part in corners.chunks(QUADS * 4) {
            let at = self.scratch.write(part)?;
            let mesh = Mesh {
                streams: &[at],
                indices: self.scratch.quads,
                count: (part.len() / 4 * 6) as u32,
            };
            self.draw(material, &mesh)?;
        }
        Ok(())
    }
    /// Lines, two ends each.
    pub unsafe fn lines(&mut self, material: usize, ends: &[End], width: u32) -> Result<(), String> {
        g::sceGxmSetFrontPointLineWidth(self.ctx, width);
        for part in ends.chunks(QUADS * 4) {
            let at = self.scratch.write(part)?;
            let mesh = Mesh {
                streams: &[at],
                indices: self.scratch.points,
                count: part.len() as u32,
            };
            self.draw(material, &mesh)?;
        }
        Ok(())
    }
}

impl Scratch {
    unsafe fn new(ram: &mut Arena) -> Result<Self, String> {
        let list = |ram: &mut Arena, list: Vec<u16>| -> Result<*const u8, String> {
            let at = ram.alloc(list.len() * 2, 16)?;
            ptr::copy_nonoverlapping(list.as_ptr().cast(), at, list.len() * 2);
            Ok(at)
        };
        let quads = (0..QUADS as u16).flat_map(|n| [0, 1, 2, 2, 1, 3].map(|k| n * 4 + k));
        Ok(Self {
            base: ram.alloc(2 * SCRATCH, 16)?,
            half: false,
            used: 0,
            quads: list(ram, quads.collect())?,
            points: list(ram, (0..QUADS as u16 * 4).collect())?,
        })
    }
    unsafe fn write<T: Copy>(&mut self, items: &[T]) -> Result<*const u8, String> {
        let bytes = std::mem::size_of_val(items);
        if self.used + bytes > SCRATCH {
            return Err("too many sprites".into());
        }
        let at = self.base.add(self.half as usize * SCRATCH + self.used);
        ptr::copy_nonoverlapping(items.as_ptr().cast::<u8>(), at, bytes);
        self.used += bytes.next_multiple_of(16);
        Ok(at)
    }
}

/// A corner of a sprite: the materials' `sprites` layout.
#[derive(Clone, Copy)]
#[repr(C)]
pub struct Corner {
    at: Vec3,
    corner: [i16; 2],
    tint: [u8; 4],
}
impl Corner {
    /// A quad around `at` with these half sides.
    pub fn quad(out: &mut Vec<Corner>, at: Vec3, a: Vec3, b: Vec3, tint: [u8; 4]) {
        for [u, v] in [[-1i16, -1], [1, -1], [-1, 1], [1, 1]] {
            out.push(Corner {
                at: std::array::from_fn(|k| at[k] + a[k] * u as f32 + b[k] * v as f32),
                corner: [u * 32767, v * 32767],
                tint,
            });
        }
    }
    /// All of a target in one colour.
    pub fn fill(tint: [u8; 4]) -> [Corner; 4] {
        [[-1., -1.], [1., -1.], [-1., 1.], [1., 1.]].map(|[x, y]| Corner {
            at: [x, y, 0.],
            corner: [0; 2],
            tint,
        })
    }
}
/// The end of a line: the materials' `streaks` layout.
#[derive(Clone, Copy)]
#[repr(C)]
pub struct End {
    pub at: Vec3,
    pub tint: [u8; 4],
}
