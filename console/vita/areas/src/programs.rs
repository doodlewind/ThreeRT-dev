//! Programs by name (tools/still.ts, `programs`), and the numbers they get. A program has its numbers in one block: a copy
//! of it is kept here with those of a frame filled in, and every draw writes it once with its own rows (`o`).
use crate::data::{name, pod, words};
use pocket_vita_gxm::{
    patcher::Patcher,
    program::{self, Attr, Blend, Gxp, Output, Registered},
};
use std::{collections::HashMap, ffi::c_void, ptr};
use vita2d_sys as g;

/// Rows by name: the player's `e_*` and the app's `p_*`.
#[derive(Default)]
pub struct Values {
    names: HashMap<String, usize>,
    rows: Vec<Vec<[f32; 4]>>,
    /// The app's, in the order that it sends them.
    sent: Vec<usize>,
}
impl Values {
    fn id(&mut self, name: &str) -> usize {
        let n = self.rows.len();
        let id = *self.names.entry(name.into()).or_insert(n);
        if id == n {
            self.rows.push(vec![[0.; 4]]);
        }
        id
    }
    pub fn set(&mut self, name: &str, rows: &[[f32; 4]]) {
        let id = self.id(name);
        self.rows[id].clear();
        self.rows[id].extend_from_slice(rows);
    }
    /// "name\0name:rows\0..."
    pub fn expect(&mut self, text: &[u8]) {
        self.sent.clear();
        for part in text.split(|&b| b == 0).take_while(|p| !p.is_empty()) {
            let part = String::from_utf8_lossy(part);
            let (name, rows) = part.split_once(':').unwrap_or((&part, "1"));
            let id = self.id(name);
            self.rows[id] = vec![[0.; 4]; rows.parse().unwrap_or(1)];
            self.sent.push(id);
        }
    }
    pub fn take(&mut self, data: &[u8]) {
        let mut from = words::<[f32; 4]>(data);
        for &id in &self.sent {
            for (row, new) in self.rows[id].iter_mut().zip(&mut from) {
                *row = new;
            }
        }
    }
}

struct Uniform {
    id: usize,
    at: usize,
    rows: usize,
}
struct Stage {
    program: Registered,
    /// Registers of a vertex, and what the program calls them.
    attributes: Vec<(u32, String)>,
    /// Texture units that it reads.
    pub units: u16,
    /// Those of them that are cubes.
    pub cubes: u16,
    uniforms: Vec<Uniform>,
    /// Where `o` is, and how many rows of it are read.
    own: Option<(usize, usize)>,
    block: Vec<f32>,
}
impl Stage {
    unsafe fn new(patcher: &Patcher, gxp: &[u8], attributes: Vec<(u32, String)>, values: &mut Values) -> Result<Self, String> {
        let program = Registered::new(patcher.raw, Gxp::new(gxp)?)?;
        let raw = program.program();
        let mut s = Self { attributes, units: 0, cubes: 0, uniforms: Vec::new(), own: None, block: vec![0.; g::sceGxmProgramGetDefaultUniformBufferSize(raw) as usize / 4], program };
        for n in 0..g::sceGxmProgramGetParameterCount(raw) {
            let p = g::sceGxmProgramGetParameter(raw, n);
            let (category, index) = (g::sceGxmProgramParameterGetCategory(p), g::sceGxmProgramParameterGetResourceIndex(p) as usize);
            if category == g::SceGxmParameterCategory_SCE_GXM_PARAMETER_CATEGORY_SAMPLER {
                s.units |= 1 << index;
                s.cubes |= u16::from(g::sceGxmProgramParameterIsSamplerCube(p) as u32 != 0) << index;
            } else if category == g::SceGxmParameterCategory_SCE_GXM_PARAMETER_CATEGORY_UNIFORM {
                let (name, rows) = (program::param_name(p), g::sceGxmProgramParameterGetArraySize(p).max(1) as usize);
                if name == "o" {
                    s.own = Some((index, rows));
                } else {
                    s.uniforms.push(Uniform { id: values.id(&name), at: index, rows });
                }
            }
        }
        Ok(s)
    }
    fn fill(&mut self, values: &Values) {
        for u in &self.uniforms {
            for (n, row) in values.rows[u.id].iter().take(u.rows).enumerate() {
                let at = u.at + n * 4;
                let end = (at + 4).min(self.block.len());
                if at < end {
                    self.block[at..end].copy_from_slice(&row[..end - at]);
                }
            }
        }
    }
}

/// How the numbers of a vertex lie: register, offset, size, type (console/ps3/native/pack.h).
#[derive(Clone, PartialEq)]
pub struct Shape {
    pub stride: u32,
    pub attributes: Vec<[u8; 4]>,
}
pub struct Pair {
    pub vertex: usize,
    pub fragment: usize,
    /// Texture units, and which are cubes.
    pub units: u16,
    pub cubes: u16,
    raw: (*mut g::SceGxmVertexProgram, *mut g::SceGxmFragmentProgram),
}
pub struct Programs {
    patcher: Patcher,
    stages: Vec<Stage>,
    known: HashMap<(String, bool), usize>,
    pub pairs: Vec<Pair>,
    /// The fragment numbers of this picture, once written.
    written: Vec<Option<*mut c_void>>,
    pub values: Values,
    pub ctx: *mut g::SceGxmContext,
    used: Option<usize>,
}
impl Programs {
    pub unsafe fn load(patcher: Patcher, data: &[u8]) -> Result<Self, String> {
        let mut p = Self { patcher, stages: Vec::new(), known: HashMap::new(), pairs: Vec::new(), written: Vec::new(), values: Values::default(), ctx: g::vita2d_get_context(), used: None };
        let mut at = 4;
        let short = || "programs.bin ends early".to_string();
        for _ in 0..pod::<u32>(data.get(..4).ok_or_else(short)?) {
            let head = data.get(at..at + 24).ok_or_else(short)?;
            let (title, vertex, count) = (name(&head[..16]), pod::<u32>(&head[16..]) == 0, pod::<u32>(&head[20..]) as usize);
            at += 24;
            let list = data.get(at..at + count * 20 + 4).ok_or_else(short)?;
            let attributes = list[..count * 20].chunks_exact(20).map(|a| (pod::<u32>(a), name(&a[4..]))).collect();
            let bytes = pod::<u32>(&list[count * 20..]) as usize;
            at += count * 20 + 4;
            let gxp = data.get(at..at + bytes).ok_or_else(short)?;
            at += bytes.next_multiple_of(4);
            let stage = Stage::new(&p.patcher, gxp, attributes, &mut p.values).map_err(|e| format!("{title}: {e}"))?;
            p.known.insert((title, vertex), p.stages.len());
            p.stages.push(stage);
        }
        Ok(p)
    }
    pub unsafe fn pair(&mut self, vertex: &str, fragment: &str, shape: &Shape, blend: Blend, msaa: u32) -> Result<usize, String> {
        let find = |name: &str, stage| self.known.get(&(name.to_string(), stage)).copied().ok_or_else(|| format!("no program {name}"));
        let (v, f) = (find(vertex, true)?, find(fragment, false)?);
        let (vs, fs) = (&self.stages[v], &self.stages[f]);
        let text = |e: String| format!("{vertex} {fragment}: {e}");
        let mut list = Vec::new();
        for (register, name) in &vs.attributes {
            // The compiler takes out what a program does not use.
            let Some(reg) = vs.program.attribute_index(name) else { continue };
            let a = shape.attributes.iter().find(|a| a[0] as u32 == *register).ok_or_else(|| text(format!("nothing for {name}")))?;
            list.push(Attr {
                reg,
                offset: a[1] as u16,
                format: match a[3] {
                    1 => program::S16N,
                    2 => program::F32,
                    3 => program::F16,
                    4 => program::U8N,
                    5 => program::S16,
                    7 => program::U8,
                    n => return Err(text(format!("attributes of type {n}"))),
                },
                count: a[2],
                stream: 0,
            });
        }
        let raw = (
            program::vertex_program(self.patcher.raw, &vs.program, &list, &[shape.stride as u16]).map_err(text)?,
            program::fragment_program(self.patcher.raw, &fs.program, Output::Uchar4, msaa, blend, vs.program.program()).map_err(text)?,
        );
        self.pairs.push(Pair { vertex: v, fragment: f, units: fs.units, cubes: fs.cubes, raw });
        Ok(self.pairs.len() - 1)
    }
    /// Before the first draw of a frame.
    pub fn frame(&mut self) {
        self.written = vec![None; self.stages.len()];
    }
    /// Before the draws of each picture in it: `values` are as this picture has them.
    pub fn picture(&mut self) {
        self.used = None;
        self.written.fill(None);
        for s in &mut self.stages {
            s.fill(&self.values);
        }
    }
    pub unsafe fn bind(&mut self, pair: usize) -> Result<(), String> {
        if self.used == Some(pair) {
            return Ok(());
        }
        self.used = Some(pair);
        let p = &self.pairs[pair];
        g::sceGxmSetVertexProgram(self.ctx, p.raw.0);
        g::sceGxmSetFragmentProgram(self.ctx, p.raw.1);
        let s = &self.stages[p.fragment];
        if s.block.is_empty() {
            return Ok(());
        }
        if let Some(at) = self.written[p.fragment] {
            g::sceGxmSetFragmentDefaultUniformBuffer(self.ctx, at);
            return Ok(());
        }
        let mut to = ptr::null_mut();
        let rc = g::sceGxmReserveFragmentDefaultUniformBuffer(self.ctx, &mut to);
        if rc < 0 {
            return Err(format!("room for a program's numbers {rc:08x}"));
        }
        ptr::copy_nonoverlapping(s.block.as_ptr(), to.cast(), s.block.len());
        self.written[p.fragment] = Some(to);
        Ok(())
    }
    /// Indexed triangles with the program bound last. `own` begins with `o[0]`.
    pub unsafe fn draw(&mut self, own: &[[f32; 4]], vertices: *const u8, indices: *const u16, count: u32) -> Result<(), String> {
        let Some(pair) = self.used else { return Err("no program".into()) };
        let s = &mut self.stages[self.pairs[pair].vertex];
        if let Some((at, rows)) = s.own {
            let n = (rows.min(own.len()) * 4).min(s.block.len() - at);
            ptr::copy_nonoverlapping(own.as_ptr().cast(), s.block.as_mut_ptr().add(at), n);
        }
        if !s.block.is_empty() {
            let mut to = ptr::null_mut();
            let rc = g::sceGxmReserveVertexDefaultUniformBuffer(self.ctx, &mut to);
            if rc < 0 {
                return Err(format!("room for a draw's numbers {rc:08x}"));
            }
            ptr::copy_nonoverlapping(s.block.as_ptr(), to.cast(), s.block.len());
        }
        g::sceGxmSetVertexStream(self.ctx, 0, vertices.cast());
        let rc = g::sceGxmDraw(self.ctx, g::SceGxmPrimitiveType_SCE_GXM_PRIMITIVE_TRIANGLES, g::SceGxmIndexFormat_SCE_GXM_INDEX_FORMAT_U16, indices.cast(), count);
        if rc < 0 { Err(format!("a draw {rc:08x}")) } else { Ok(()) }
    }
}
