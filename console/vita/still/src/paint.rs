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
const MOVING: [&str; 7] = ["unit", "offset", "clip", "node0", "node1", "node2", "node3"];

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
    /// Texture units, each with the bias of its map.
    samplers: Vec<(u32, f32)>,
    /// The fragment stage's numbers in this frame.
    run: Option<*const c_void>,
}

/// Indexed triangles in GPU memory.
pub struct Mesh {
    pub vertices: *const u8,
    pub indices: *const u8,
    pub count: u32,
}

pub struct Paint {
    pub bundle: Bundle,
    pub values: Vec<f32>,
    programs: Vec<Program>,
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
    pub unsafe fn load(patcher: &Patcher, data: &[u8], coverage: Msaa) -> Result<Self, String> {
        let bundle = Bundle::read(data, &MOVING)?;
        let mut registered: Vec<Registered> = Vec::new();
        let mut programs = Vec::new();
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
                samplers.push((unit, s.bias));
            }
            let blend = match m.mix {
                Mix::Opaque => Blend::Opaque,
                Mix::Premultiplied => Blend::Premultiplied,
                Mix::Add => Blend::Additive,
            };
            let text = |e: String| format!("{}: {e}", m.name);
            programs.push(Program {
                vertex: program::vertex_program(patcher.raw, vs, &attributes, &m.strides).map_err(text)?,
                fragment: program::fragment_program(patcher.raw, fs, Output::Uchar4, coverage.gxm(), blend, vs.program()).map_err(text)?,
                uniforms: [vs, fs].map(|s| [s.param("f"), s.param("h")]),
                samplers,
                run: None,
            });
        }
        Ok(Self { values: vec![0.; bundle.names.len()], programs, _registered: registered, ctx: g::vita2d_get_context(), work: [0; 2], bundle })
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
    /// The next draws are in `material`, with `map` for all of its maps. What does not differ between draws has the values
    /// of the first time in this frame.
    pub unsafe fn begin(&mut self, material: usize, map: Option<&g::SceGxmTexture>) -> Result<(), String> {
        let (ctx, m, program) = (self.ctx, &self.bundle.materials[material], &self.programs[material]);
        g::sceGxmSetVertexProgram(ctx, program.vertex);
        g::sceGxmSetFragmentProgram(ctx, program.fragment);
        for &(unit, bias) in &program.samplers {
            let mut texture = *map.ok_or_else(|| format!("{}: no map", m.name))?;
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
        g::sceGxmSetVertexStream(self.ctx, 0, mesh.vertices.cast());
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
