//! The compiled materials on GXM: their programs, and the values the CPU writes for a frame or a draw. What a material
//! does with them is its own business.
use crate::bundle::{Bundle, Mix, Number, Write};
use pocket_vita_gxm::{
    patcher::Patcher,
    program::{self, Attr, Blend, Gxp, Output, Registered},
    target::Msaa,
};
use std::ffi::c_void;
use std::ptr;
use vita2d_sys as g;

/// Values that every draw changes.
const MOVING: [&str; 8] = ["unit", "offset", "clip", "node0", "node1", "node2", "node3", "poses"];

/// Where the components of a named value are.
pub struct Slot<const N: usize>([Option<usize>; N]);
impl<const N: usize> Slot<N> {
    pub fn new(bundle: &Bundle, name: &str) -> Self {
        Self(std::array::from_fn(|n| {
            bundle.name(&match N {
                1 => name.to_string(),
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

struct Program {
    vertex: *mut g::SceGxmVertexProgram,
    fragment: *mut g::SceGxmFragmentProgram,
    /// Of the vertex stage and the fragment stage: floats, then halves.
    uniforms: [[*const g::SceGxmProgramParameter; 2]; 2],
    /// Texture units, each with the bias of its map, and where it is in `shared`: none for the map of what is drawn.
    samplers: Vec<(u32, f32, Option<usize>)>,
    /// The fragment stage's numbers in this frame.
    run: Option<*const c_void>,
}

/// Indexed triangles in GPU memory.
pub struct Mesh {
    pub vertices: *const u8,
    /// Four poses of something that bends: buffers before the vertices.
    pub rows: Option<[*const u8; 4]>,
    pub indices: *const u8,
    pub count: u32,
}

pub struct Paint {
    pub bundle: Bundle,
    pub values: Vec<f32>,
    programs: Vec<Program>,
    /// By name, what does not differ between surfaces.
    shared: Vec<(String, Option<g::SceGxmTexture>)>,
    /// Programs stay registered as long as the renderer lives.
    _registered: Vec<Registered>,
    ctx: *mut g::SceGxmContext,
    /// Draw calls and triangles since `frame`.
    pub work: [u32; 2],
}

fn code(what: &str, rc: i32) -> Result<(), String> {
    if rc < 0 {
        Err(format!("{what} {rc:08x}"))
    } else {
        Ok(())
    }
}

impl Paint {
    /// `coverage` of the target that a material is for, by its name.
    pub unsafe fn load(patcher: &Patcher, data: &[u8], coverage: impl Fn(&str) -> Msaa) -> Result<Self, String> {
        let bundle = Bundle::read(data, &MOVING)?;
        let mut registered: Vec<Registered> = Vec::new();
        let mut programs = Vec::new();
        let mut shared: Vec<(String, Option<g::SceGxmTexture>)> = Vec::new();
        for m in &bundle.materials {
            // `begin` writes the pixels' numbers once for all draws of a frame.
            if m.fragment.moves() {
                return Err(format!("{}: a pixel depends on its block", m.name));
            }
            let first = registered.len();
            for gxp in [&m.vertex.gxp, &m.fragment.gxp] {
                registered.push(Registered::new(patcher.raw, Gxp::new(gxp)?)?);
            }
            let (vs, fs) = (&registered[first], &registered[first + 1]);
            let mut attributes = Vec::new();
            for a in &m.attributes {
                attributes.push(Attr {
                    reg: vs.attribute_index(&a.name).ok_or_else(|| format!("{}: no {}", m.name, a.name))?,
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
                let unit = fs.sampler_index(&s.parameter).ok_or_else(|| format!("{}: no {}", m.name, s.parameter))?;
                let name = &bundle.names[s.map];
                let known = shared.iter().position(|(n, _)| n == name);
                let place = (name != "map").then(|| {
                    known.unwrap_or_else(|| {
                        shared.push((name.clone(), None));
                        shared.len() - 1
                    })
                });
                samplers.push((unit, s.bias, place));
            }
            let blend = match m.mix {
                Mix::Opaque => Blend::Opaque,
                Mix::Premultiplied => Blend::Premultiplied,
                Mix::Add => Blend::Additive,
            };
            let text = |e: String| format!("{}: {e}", m.name);
            programs.push(Program {
                vertex: program::vertex_program(patcher.raw, vs, &attributes, &m.strides).map_err(text)?,
                fragment: program::fragment_program(patcher.raw, fs, Output::Uchar4, coverage(&m.name).gxm(), blend, vs.program()).map_err(text)?,
                uniforms: [vs, fs].map(|s| [s.param("f"), s.param("h")]),
                samplers,
                run: None,
            });
        }
        Ok(Self { values: vec![0.; bundle.names.len()], programs, shared, _registered: registered, ctx: g::vita2d_get_context(), work: [0; 2], bundle })
    }
    /// Whether a program samples a picture of this name, that all surfaces share.
    pub fn samples(&self, name: &str) -> bool {
        self.shared.iter().any(|(n, _)| n == name)
    }
    pub fn share(&mut self, name: &str, texture: g::SceGxmTexture) {
        self.shared.iter_mut().filter(|(n, _)| n == name).for_each(|(_, t)| *t = Some(texture));
    }
    pub fn frame(&mut self) {
        self.programs.iter_mut().for_each(|p| p.run = None);
        self.work = [0; 2];
    }
    /// A value by the name it has in the materials.
    pub fn set(&mut self, name: &str, value: [f32; 4]) {
        for (c, v) in ["x", "y", "z", "w"].iter().zip(value) {
            if let Some(n) = self.bundle.name(&format!("{name}.{c}")) {
                self.values[n] = v;
            }
        }
        if let Some(n) = self.bundle.name(name) {
            self.values[n] = value[0];
        }
    }
    /// How large a pixel is of what is drawn next.
    pub fn pixels(&mut self, size: [f32; 2]) {
        self.set("screen.invX", [1. / size[0]; 4]);
        self.set("screen.invY", [1. / size[1]; 4]);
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
        for (parameter, values) in self.programs[material].uniforms[stage].iter().zip(numbers) {
            if !values.is_empty() {
                program::set_uniform(data, *parameter, values);
            }
        }
        Ok(data)
    }
    /// The next draws are in `material`, with `map` for the surface's own. What does not differ between draws has the values
    /// of the first time in this frame.
    pub unsafe fn begin(&mut self, material: usize, map: Option<&g::SceGxmTexture>) -> Result<(), String> {
        let (ctx, m, program) = (self.ctx, &self.bundle.materials[material], &self.programs[material]);
        g::sceGxmSetVertexProgram(ctx, program.vertex);
        g::sceGxmSetFragmentProgram(ctx, program.fragment);
        for &(unit, bias, place) in &program.samplers {
            let mut texture = *place.map_or(map, |n| self.shared[n].1.as_ref()).ok_or_else(|| format!("{}: no map", m.name))?;
            if bias != 0. {
                let from = g::sceGxmTextureGetLodBias(&texture) as f32;
                g::sceGxmTextureSetLodBias(&mut texture, (from + bias * 8.).round().clamp(0., 63.) as u32);
            }
            code("GXM texture", g::sceGxmSetFragmentTexture(ctx, unit, &texture))?;
        }
        use g::*;
        let (always, less) = (SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_ALWAYS, SceGxmDepthFunc_SCE_GXM_DEPTH_FUNC_LESS_EQUAL);
        let (on, off) = (SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_ENABLED, SceGxmDepthWriteMode_SCE_GXM_DEPTH_WRITE_DISABLED);
        sceGxmSetFrontDepthFunc(ctx, if m.depth { less } else { always });
        sceGxmSetFrontDepthWriteEnable(ctx, if m.depth && m.mix == Mix::Opaque { on } else { off });
        if let Some(run) = program.run {
            if !run.is_null() {
                code("GXM uniforms", sceGxmSetFragmentDefaultUniformBuffer(ctx, run))?;
            }
            return Ok(());
        }
        let m = &mut self.bundle.materials[material];
        m.vertex.compute(&self.values, Write::All);
        m.fragment.compute(&self.values, Write::All);
        let run = self.send(material, 1)?;
        self.programs[material].run = Some(run);
        Ok(())
    }
    /// Draws in the material that `begin` has set, with `MOVING` as they are now.
    pub unsafe fn draw(&mut self, material: usize, mesh: &Mesh) -> Result<(), String> {
        self.bundle.materials[material].vertex.compute(&self.values, Write::Moving);
        self.send(material, 0)?;
        for (n, stream) in mesh.rows.iter().flatten().chain([&mesh.vertices]).enumerate() {
            g::sceGxmSetVertexStream(self.ctx, n as u32, stream.cast());
        }
        self.more(mesh)
    }
    /// Draws more of what `draw` drew last: the same vertices and values.
    pub unsafe fn more(&mut self, mesh: &Mesh) -> Result<(), String> {
        self.work[0] += 1;
        self.work[1] += mesh.count / 3;
        let (triangles, short) = (g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES, g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16);
        code("GXM draw", g::sceGxmDraw(self.ctx, triangles, short, mesh.indices.cast(), mesh.count))
    }
}
