//! The command stream: what a `GPUCommandEncoder` recorded in JS, replayed into wgpu at
//! `finish()`.
//!
//! JS appends 32-bit words to a growable `Uint32Array` (floats are written through a
//! `Float32Array` over the same buffer); `finish()` hands the whole stream over in one call, which
//! reads it in place. Objects are slab ids (`0` = none); [`NONE`] marks an omitted optional value.
//! The opcode table is mirrored in `runtime/webgpu.ts` (`OP`).
//!
//! Encoder level:
//! ```text
//! BEGIN_RENDER_PASS nColor { view slice resolve load store r g b a }×nColor hasDS [view dLoad dStore dClear(f32) dRO sLoad sStore sClear sRO]
//!                   occlusionSet tsSet tsBegin tsEnd                    load: 0 load/1 clear, store: 0 store/1 discard
//!                                                                       dLoad/sLoad: 0 none/1 load/2 clear, dStore/sStore: 0 none/1 store/2 discard
//! BEGIN_COMPUTE_PASS tsSet tsBegin tsEnd
//! COPY_B2B src srcOff dst dstOff size
//! COPY_B2T buf off bpr rpi | tex mip x y z aspect | w h d
//! COPY_T2B tex mip x y z aspect | buf off bpr rpi | w h d
//! COPY_T2T tex mip x y z aspect | tex mip x y z aspect | w h d
//! CLEAR_BUFFER buf off size
//! RESOLVE_QUERY_SET set first count buf off
//! ```
//! Pass level (until END_PASS):
//! ```text
//! SET_PIPELINE id · SET_BIND_GROUP index id n off×n · SET_VERTEX_BUFFER slot id off size ·
//! SET_INDEX_BUFFER id fmt(0 u16/1 u32) off size · DRAW vc ic fv fi · DRAW_INDEXED ic inst fi base(i32) finst ·
//! DRAW_INDIRECT id off · DRAW_INDEXED_INDIRECT id off · SET_VIEWPORT x y w h min max (f32) ·
//! SET_SCISSOR x y w h · SET_BLEND_CONSTANT r g b a (f32) · SET_STENCIL_REF ref ·
//! EXECUTE_BUNDLES n id×n · RASTER nWords { nChunkWords packet×N }×M (native-raster feature, see raster.rs)
//! BEGIN_OCCLUSION index · END_OCCLUSION · DISPATCH x y z · DISPATCH_INDIRECT id off · END_PASS
//! ```
pub(crate) mod cache;

use crate::fmt;
use crate::res::{BufferRes, Slab};

pub const NONE: u32 = u32::MAX;
/// The words of one color attachment in `BEGIN_RENDER_PASS`.
const COLOR_WORDS: usize = 9;

pub mod op {
    pub const BEGIN_RENDER_PASS: u32 = 1;
    pub const BEGIN_COMPUTE_PASS: u32 = 2;
    pub const END_PASS: u32 = 3;
    pub const COPY_B2B: u32 = 4;
    pub const COPY_B2T: u32 = 5;
    pub const COPY_T2B: u32 = 6;
    pub const COPY_T2T: u32 = 7;
    pub const CLEAR_BUFFER: u32 = 8;
    pub const RESOLVE_QUERY_SET: u32 = 9;

    pub const SET_PIPELINE: u32 = 16;
    pub const SET_BIND_GROUP: u32 = 17;
    pub const SET_VERTEX_BUFFER: u32 = 18;
    pub const SET_INDEX_BUFFER: u32 = 19;
    pub const DRAW: u32 = 20;
    pub const DRAW_INDEXED: u32 = 21;
    pub const DRAW_INDIRECT: u32 = 22;
    pub const DRAW_INDEXED_INDIRECT: u32 = 23;
    pub const SET_VIEWPORT: u32 = 24;
    pub const SET_SCISSOR: u32 = 25;
    pub const SET_BLEND_CONSTANT: u32 = 26;
    pub const SET_STENCIL_REF: u32 = 27;
    pub const BEGIN_OCCLUSION: u32 = 28;
    pub const END_OCCLUSION: u32 = 29;
    pub const DISPATCH: u32 = 30;
    pub const DISPATCH_INDIRECT: u32 = 31;
    #[cfg(feature = "native-raster")]
    pub const RASTER: u32 = 32;
    pub const EXECUTE_BUNDLES: u32 = 33;
}

/// Bounds-checked reader over the words.
pub struct Reader<'a> {
    w: &'a [u32],
    pos: usize,
}

impl<'a> Reader<'a> {
    pub fn new(w: &'a [u32]) -> Self {
        Reader { w, pos: 0 }
    }
    pub fn done(&self) -> bool {
        self.pos >= self.w.len()
    }
    #[inline]
    pub fn u(&mut self) -> Result<u32, String> {
        let v = *self.w.get(self.pos).ok_or("truncated command stream")?;
        self.pos += 1;
        Ok(v)
    }
    #[inline]
    pub fn f(&mut self) -> Result<f32, String> {
        self.u().map(f32::from_bits)
    }
    #[inline]
    pub fn i(&mut self) -> Result<i32, String> {
        self.u().map(|v| v as i32)
    }
    pub fn opt(&mut self) -> Result<Option<u32>, String> {
        self.u().map(|v| if v == NONE { None } else { Some(v) })
    }
    pub fn take(&mut self, n: usize) -> Result<&'a [u32], String> {
        let end = self.pos.checked_add(n).filter(|e| *e <= self.w.len()).ok_or("truncated command stream")?;
        let s = &self.w[self.pos..end];
        self.pos = end;
        Ok(s)
    }
}

/// Builds streams in Rust (tests and internal passes); mirrors the JS encoder.
#[derive(Default)]
pub struct Writer {
    pub w: Vec<u32>,
}

impl Writer {
    pub fn u(&mut self, v: u32) -> &mut Self {
        self.w.push(v);
        self
    }
    pub fn f(&mut self, v: f32) -> &mut Self {
        self.w.push(v.to_bits());
        self
    }
}

/// Per-replay hooks into the canvas module.
pub trait Hooks {
    /// Invalidate CPU upload history before any GPU operation can replace it.
    fn buffer_written(&mut self, _id: u32) {}
    fn profile(&mut self) -> Option<crate::timing::RenderProfile> { None }
    fn finish_profile(&mut self, _pass: crate::timing::RenderProfile) {}

    /// `texture` is used as a color attachment (`load`: with loadOp "load") or resolve target.
    /// Returns whether the load must become a clear: a canvas texture's first use in a frame
    /// sees transparent black, like a freshly presented canvas.
    fn canvas_use(&mut self, texture: u32, load: bool) -> bool;
}

#[derive(Default, Clone, Copy, Debug)]
pub struct Counts {
    pub passes: u32,
    pub draws: u32,
    /// Vertices the draws ask for, of all instances. Indirect draws keep theirs to the GPU.
    pub vertices: u64,
    pub indirect: u32,
    /// Pipelines set: draws that share one count once.
    pub states: u32,
    pub commands: u32,
    pub bundle_draws: u32,
    pub cached_draws: u32,
    pub bundle_builds: u32,
    #[cfg(feature = "native-raster")]
    pub raster: crate::raster::Counters,
}

fn buffer_slice<'s>(slab: &'s Slab, id: u32, off: u32, size: u32) -> Result<wgpu::BufferSlice<'s>, String> {
    let b = slab.buffer(id)?;
    let off = off as u64;
    let end = if size == NONE { b.size } else { off + size as u64 };
    if off >= b.size || end > b.size || end <= off {
        return Err(format!("buffer range [{off}, {end}) is empty or outside buffer {id} of size {}", b.size));
    }
    Ok(b.buf.slice(off..end))
}

/// A buffer that the GPU writes to with a command of the encoder.
fn overwritten(slab: &Slab, id: u32) -> Result<&BufferRes, String> {
    let b = slab.buffer(id)?;
    b.arguments.iter().for_each(|known| known.forget());
    Ok(b)
}

fn tex_info<'s>(slab: &'s Slab, r: &mut Reader) -> Result<wgpu::TexelCopyTextureInfo<'s>, String> {
    let t = slab.texture(r.u()?)?;
    let mip_level = r.u()?;
    let origin = wgpu::Origin3d { x: r.u()?, y: r.u()?, z: r.u()? };
    let aspect = fmt::aspect_code(r.u()?);
    Ok(wgpu::TexelCopyTextureInfo { texture: &t.tex, mip_level, origin, aspect })
}

fn buf_info<'s>(slab: &'s Slab, id: u32, r: &mut Reader) -> Result<wgpu::TexelCopyBufferInfo<'s>, String> {
    let b = slab.buffer(id)?;
    let offset = r.u()? as u64;
    let bytes_per_row = r.opt()?;
    let rows_per_image = r.opt()?;
    Ok(wgpu::TexelCopyBufferInfo { buffer: &b.buf, layout: wgpu::TexelCopyBufferLayout { offset, bytes_per_row, rows_per_image } })
}

fn extent(r: &mut Reader) -> Result<wgpu::Extent3d, String> {
    Ok(wgpu::Extent3d { width: r.u()?, height: r.u()?, depth_or_array_layers: r.u()? })
}

fn timestamp_set<'s>(slab: &'s Slab, r: &mut Reader) -> Result<Option<(&'s wgpu::QuerySet, Option<u32>, Option<u32>)>, String> {
    let set = r.u()?;
    let begin = r.opt()?;
    let end = r.opt()?;
    if set == 0 {
        return Ok(None);
    }
    Ok(Some((&slab.query_set(set)?.set, begin, end)))
}

/// Replay a recorded command encoder. Errors are encoding errors (bad ids, malformed stream);
/// wgpu's own validation errors go to the error sink as usual.
pub fn encode(dev: &wgpu::Device, slab: &Slab, words: &[u32], hooks: &mut dyn Hooks, counts: &mut Counts) -> Result<wgpu::CommandBuffer, String> {
    let mut enc = dev.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
    encode_stream(&mut enc, slab, words, hooks, counts, Some((dev, &mut cache::Cache::default())))?;
    Ok(enc.finish())
}

/// Replay a recorded stream into `enc`.
pub fn encode_into(enc: &mut wgpu::CommandEncoder, slab: &Slab, words: &[u32], hooks: &mut dyn Hooks, counts: &mut Counts) -> Result<(), String> {
    encode_stream(enc, slab, words, hooks, counts, None)
}

pub(crate) fn encode_stream(
    enc: &mut wgpu::CommandEncoder,
    slab: &Slab,
    words: &[u32],
    hooks: &mut dyn Hooks,
    counts: &mut Counts,
    mut cache: Option<(&wgpu::Device, &mut cache::Cache)>,
) -> Result<(), String> {
    let mut enc = enc;
    let mut r = Reader::new(words);
    while !r.done() {
        counts.commands += 1;
        match r.u()? {
            op::BEGIN_RENDER_PASS => render_pass(&mut enc, slab, &mut r, hooks, counts,
                cache.as_mut().map(|(device, cache)| (*device, &mut **cache)))?,
            op::BEGIN_COMPUTE_PASS => compute_pass(&mut enc, slab, &mut r, counts, hooks)?,
            op::COPY_B2B => {
                let src = slab.buffer(r.u()?)?;
                let so = r.u()? as u64;
                let id = r.u()?;
                hooks.buffer_written(id);
                let dst = overwritten(slab, id)?;
                let d_o = r.u()? as u64;
                let size = r.u()? as u64;
                enc.copy_buffer_to_buffer(&src.buf, so, &dst.buf, d_o, size);
            }
            op::COPY_B2T => {
                let b = buf_info(slab, r.u()?, &mut r)?;
                let t = tex_info(slab, &mut r)?;
                enc.copy_buffer_to_texture(b, t, extent(&mut r)?);
            }
            op::COPY_T2B => {
                let t = tex_info(slab, &mut r)?;
                let id = r.u()?;
                hooks.buffer_written(id);
                let b = { overwritten(slab, id)?; buf_info(slab, id, &mut r)? };
                enc.copy_texture_to_buffer(t, b, extent(&mut r)?);
            }
            op::COPY_T2T => {
                let s = tex_info(slab, &mut r)?;
                let d = tex_info(slab, &mut r)?;
                enc.copy_texture_to_texture(s, d, extent(&mut r)?);
            }
            op::CLEAR_BUFFER => {
                let id = r.u()?;
                hooks.buffer_written(id);
                let b = overwritten(slab, id)?;
                let off = r.u()? as u64;
                let size = r.opt()?.map(|s| s as u64);
                enc.clear_buffer(&b.buf, off, size);
            }
            op::RESOLVE_QUERY_SET => {
                let q = slab.query_set(r.u()?)?;
                let first = r.u()?;
                let count = r.u()?;
                let id = r.u()?;
                hooks.buffer_written(id);
                let b = overwritten(slab, id)?;
                let off = r.u()? as u64;
                let end = first.checked_add(count).ok_or("query range overflows")?;
                enc.resolve_query_set(&q.set, first..end, &b.buf, off);
            }
            o => return Err(format!("unknown encoder command {o}")),
        }
    }
    Ok(())
}

fn depth_ops<V>(load: u32, store: u32, clear: V) -> Option<wgpu::Operations<V>> {
    if load == 0 && store == 0 {
        return None;
    }
    Some(wgpu::Operations {
        load: if load == 2 { wgpu::LoadOp::Clear(clear) } else { wgpu::LoadOp::Load },
        store: if store == 2 { wgpu::StoreOp::Discard } else { wgpu::StoreOp::Store },
    })
}

#[derive(Clone, Copy, Default)]
struct DrawStats {
    draws: u32,
    vertices: u64,
    states: u32,
    indirect: u32,
}

impl DrawStats {
    fn add(&mut self, other: Self) {
        self.draws = self.draws.saturating_add(other.draws);
        self.vertices = self.vertices.saturating_add(other.vertices);
        self.states = self.states.saturating_add(other.states);
        self.indirect = self.indirect.saturating_add(other.indirect);
    }
}

/// WebGPU render bundles are immutable. Their draws contribute to every execution.
#[derive(Clone)]
pub struct Bundle {
    raw: wgpu::RenderBundle,
    stats: DrawStats,
}

pub(crate) fn bundle(
    mut encoder: wgpu::RenderBundleEncoder<'_>,
    slab: &Slab,
    words: &[u32],
    label: Option<&str>,
) -> Result<Bundle, String> {
    let mut r = Reader::new(words);
    let mut stats = DrawStats::default();
    while !r.done() {
        draw_command(r.u()?, &mut encoder, slab, &mut r, &mut stats, None)?;
    }
    let raw = encoder.finish(&wgpu::RenderBundleDescriptor { label });
    Ok(Bundle { raw, stats })
}

// Use one decoder for shared pass and bundle commands, including signed base
// vertices, dynamic offsets and the exact buffer ranges. `indices`: how many the
// index buffer of a pass has. A bundle has none: its indirect draws read their
// arguments each time it is executed.
fn draw_command<'a>(
    op: u32,
    pass: &mut impl wgpu::util::RenderEncoder<'a>,
    slab: &Slab,
    r: &mut Reader,
    stats: &mut DrawStats,
    indices: Option<&mut u64>,
) -> Result<(), String> {
    match op {
        op::SET_PIPELINE => {
            stats.states += 1;
            pass.set_pipeline(slab.render_pipeline(r.u()?)?)
        }
        op::SET_BIND_GROUP => {
            let index = r.u()?;
            let id = r.u()?;
            let n = r.u()? as usize;
            let offsets = r.take(n)?;
            let bg = if id == 0 { None } else { Some(slab.bind_group(id)?) };
            pass.set_bind_group(index, bg, offsets);
        }
        op::SET_VERTEX_BUFFER => {
            let slot = r.u()?;
            let (id, off, size) = (r.u()?, r.u()?, r.u()?);
            if id == 0 {
                pass.set_vertex_buffer(slot, None);
            } else if size != 0 {
                pass.set_vertex_buffer(slot, Some(buffer_slice(slab, id, off, size)?));
            }
        }
        op::SET_INDEX_BUFFER => {
            let id = r.u()?;
            let f = if r.u()? == 1 { wgpu::IndexFormat::Uint32 } else { wgpu::IndexFormat::Uint16 };
            let (off, size) = (r.u()?, r.u()?);
            if size != 0 {
                let slice = buffer_slice(slab, id, off, size)?;
                if let Some(indices) = indices {
                    *indices = slice.size() / f.byte_size() as u64;
                }
                pass.set_index_buffer(slice, f);
            }
        }
        op::DRAW => {
            let (vc, ic, fv, fi) = (r.u()?, r.u()?, r.u()?, r.u()?);
            stats.vertices = stats.vertices.saturating_add(vc as u64 * ic as u64);
            stats.draws += 1;
            pass.draw(fv..fv.saturating_add(vc), fi..fi.saturating_add(ic));
        }
        op::DRAW_INDEXED => {
            let (ic, inst, fi, base, finst) = (r.u()?, r.u()?, r.u()?, r.i()?, r.u()?);
            stats.vertices = stats.vertices.saturating_add(ic as u64 * inst as u64);
            stats.draws += 1;
            pass.draw_indexed(fi..fi.saturating_add(ic), base, finst..finst.saturating_add(inst));
        }
        op::DRAW_INDIRECT => {
            stats.indirect += 1;
            let b = slab.buffer(r.u()?)?;
            stats.draws += 1;
            pass.draw_indirect(&b.buf, r.u()? as u64);
        }
        op::DRAW_INDEXED_INDIRECT => {
            let b = slab.buffer(r.u()?)?;
            let offset = r.u()?;
            stats.draws += 1;
            // Numbers the page wrote itself (arguments.rs). Out of range they would be an error here, and draw nothing
            // there. More instances than one may be out of a range that is not known here.
            let known = indices.zip(b.arguments.as_ref().and_then(|a| a.read::<5>(offset)));
            match known {
                Some((_, [0, ..] | [_, 0, ..])) => {}
                Some((indices, [count, 1, first, base, 0])) if first as u64 + count as u64 <= *indices => {
                    stats.vertices = stats.vertices.saturating_add(count as u64);
                    pass.draw_indexed(first..first + count, base as i32, 0..1);
                }
                _ => {
                    stats.indirect += 1;
                    pass.draw_indexed_indirect(&b.buf, offset as u64);
                }
            }
        }
        o => return Err(format!("command {o} is not a render command")),
    }
    Ok(())
}

fn render_pass(
    enc: &mut wgpu::CommandEncoder,
    slab: &Slab,
    r: &mut Reader,
    hooks: &mut dyn Hooks,
    counts: &mut Counts,
    mut cache: Option<(&wgpu::Device, &mut cache::Cache)>,
) -> Result<(), String> {
    counts.passes += 1;
    let n = r.u()? as usize;
    if n > 8 {
        return Err(format!("{n} color attachments"));
    }
    let mut profile = hooks.profile();
    let mut layout = cache::Layout { len: n, ..Default::default() };
    let mut colors: Vec<Option<wgpu::RenderPassColorAttachment>> = Vec::with_capacity(n);
    for _ in 0..n {
        let view = r.u()?;
        let depth_slice = r.opt()?;
        let resolve = r.u()?;
        let load = r.u()?;
        let store = r.u()?;
        let c = [r.f()?, r.f()?, r.f()?, r.f()?];
        if view == 0 {
            colors.push(None);
            continue;
        }
        let v = slab.view(view)?;
        layout.colors[colors.len()] = Some(v.format);
        layout.samples = v.view.texture().sample_count();
        let resolve_target = if resolve == 0 {
            None
        } else {
            let rv = slab.view(resolve)?;
            hooks.canvas_use(rv.texture, false);
            Some(&rv.view)
        };
        let clear = wgpu::Color { r: c[0] as f64, g: c[1] as f64, b: c[2] as f64, a: c[3] as f64 };
        let mut load = if load == 1 { wgpu::LoadOp::Clear(clear) } else { wgpu::LoadOp::Load };
        if hooks.canvas_use(v.texture, matches!(load, wgpu::LoadOp::Load)) {
            load = wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT);
        }
        let store = if store == 1 { wgpu::StoreOp::Discard } else { wgpu::StoreOp::Store };
        let ops = wgpu::Operations { load, store };
        if let Some(p) = profile.as_mut() {
            p.colors.push(crate::timing::attachment(slab, v, Some(&ops), resolve_target.is_some()));
        }
        colors.push(Some(wgpu::RenderPassColorAttachment { depth_slice, view: &v.view, resolve_target, ops }));
    }
    let depth_stencil_attachment = if r.u()? != 0 {
        let v = slab.view(r.u()?)?;
        let (dl, ds, dc, _dro) = (r.u()?, r.u()?, r.f()?, r.u()?);
        let (sl, ss, sc, _sro) = (r.u()?, r.u()?, r.u()?, r.u()?);
        let ops = depth_ops(dl, ds, dc);
        layout.depth = Some(wgpu::RenderBundleDepthStencil {
            format: v.format,
            depth_read_only: ops.is_none(),
            stencil_read_only: sl == 0 && ss == 0,
        });
        layout.samples = v.view.texture().sample_count();
        if let Some(p) = profile.as_mut() {
            p.depth = crate::timing::attachment(slab, v, ops.as_ref(), false);
        }
        Some(wgpu::RenderPassDepthStencilAttachment { view: &v.view, depth_ops: ops, stencil_ops: depth_ops(sl, ss, sc) })
    } else {
        None
    };
    let occ = r.u()?;
    let occlusion_query_set = if occ == 0 { None } else { Some(&slab.query_set(occ)?.set) };
    let timestamp_writes = timestamp_set(slab, r)?.map(|(query_set, b, e)| wgpu::RenderPassTimestampWrites {
        query_set,
        beginning_of_pass_write_index: b,
        end_of_pass_write_index: e,
    });
    if timestamp_writes.is_some() {
        profile = None; // Never replace timestamps requested by the application.
    }
    let device = cache.as_ref().map(|(device, _)| *device);
    if occ != 0 || timestamp_writes.is_some() || !cache::enabled() {
        cache = None;
    }
    let timestamp_writes = timestamp_writes.or_else(|| profile.as_ref().map(|p| p.timestamps()));
    let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor { label: None, color_attachments: &colors, depth_stencil_attachment, timestamp_writes, occlusion_query_set, multiview_mask: None });
    let initial_draws = counts.draws;
    let mut draws = DrawStats::default();
    let mut start = None;
    let mut indices = 0;
    loop {
        let code = r.u()?;
        if let Some(p) = profile.as_mut().filter(|p| code == op::SET_PIPELINE && p.labels.len() < 8) {
            // A look ahead: a pass drawn from the cache is not read any further.
            let label = r.w.get(r.pos).and_then(|&id| slab.render_resource(id).ok()?.label.clone());
            if let Some(label) = label.filter(|l| p.labels.last().is_none_or(|last| **last != **l)) {
                p.labels.push(label.chars().take(80).collect());
            }
        }
        if let Some((device, cache_ref)) = &mut cache {
            match code {
                op::SET_VIEWPORT | op::SET_SCISSOR if start.is_none() => {}
                op::SET_PIPELINE | op::SET_BIND_GROUP | op::SET_VERTEX_BUFFER | op::SET_INDEX_BUFFER |
                op::DRAW | op::DRAW_INDEXED => {
                    if start.is_none() {
                        let offset = r.pos - 1;
                        if let Some((n, saved)) = cache_ref.execute(device, slab, &layout, &r.w[offset..], &mut pass, counts) {
                            draws = saved;
                            r.pos = offset + n;
                            cache = None;
                            continue;
                        }
                        start = Some((offset, counts.commands));
                    }
                }
                op::END_PASS => {}
                _ => cache = None,
            }
        }
        counts.commands += 1;
        match code {
            op::END_PASS => {
                if let (Some((_, cache)), Some((offset, commands))) = (cache, start) {
                    cache.observe(layout, &r.w[offset..r.pos], draws.draws, counts.commands - commands - 1);
                }
                counts.draws = counts.draws.saturating_add(draws.draws);
                counts.vertices = counts.vertices.saturating_add(draws.vertices);
                counts.indirect = counts.indirect.saturating_add(draws.indirect);
                counts.states = counts.states.saturating_add(draws.states);
                if let Some(mut p) = profile {
                    p.vertices = p.vertices.saturating_add(draws.vertices);
                    p.indirect = p.indirect.saturating_add(draws.indirect);
                    p.draws = counts.draws - initial_draws;
                    hooks.finish_profile(p);
                }
                return Ok(());
            }
            #[cfg(feature = "native-raster")]
            op::RASTER => {
                let n = r.u()? as usize;
                crate::raster::encode(&mut pass, slab, r.take(n)?, counts, profile.as_mut())
                    .map_err(|e| format!("native raster: {e}"))?;
            }
            op::EXECUTE_BUNDLES => {
                let n = r.u()? as usize;
                let ids = r.take(n)?;
                for &id in ids {
                    let bundle = slab.render_bundle(id)?;
                    draws.add(bundle.stats);
                    counts.bundle_draws += bundle.stats.draws;
                    pass.execute_bundles([&bundle.raw]);
                }
                if ids.is_empty() {
                    // WebGPU clears bindings even for an empty sequence. The
                    // native backend resets state only on an actual execution.
                    let device = device.ok_or("empty executeBundles requires a device")?;
                    let empty = layout.encoder(device).finish(&Default::default());
                    pass.execute_bundles([&empty]);
                }
            }
            op::SET_VIEWPORT => {
                let v = [r.f()?, r.f()?, r.f()?, r.f()?, r.f()?, r.f()?];
                pass.set_viewport(v[0], v[1], v[2], v[3], v[4], v[5]);
            }
            op::SET_SCISSOR => {
                let (x, y, w, h) = (r.u()?, r.u()?, r.u()?, r.u()?);
                pass.set_scissor_rect(x, y, w, h);
            }
            op::SET_BLEND_CONSTANT => {
                let c = [r.f()?, r.f()?, r.f()?, r.f()?];
                pass.set_blend_constant(wgpu::Color { r: c[0] as f64, g: c[1] as f64, b: c[2] as f64, a: c[3] as f64 });
            }
            op::SET_STENCIL_REF => pass.set_stencil_reference(r.u()?),
            op::BEGIN_OCCLUSION => pass.begin_occlusion_query(r.u()?),
            op::END_OCCLUSION => pass.end_occlusion_query(),
            o => draw_command(o, &mut pass, slab, r, &mut draws, Some(&mut indices))?,
        }
    }
}

fn compute_pass(enc: &mut wgpu::CommandEncoder, slab: &Slab, r: &mut Reader, counts: &mut Counts, hooks: &mut dyn Hooks) -> Result<(), String> {
    counts.passes += 1;
    let timestamp_writes = timestamp_set(slab, r)?.map(|(query_set, b, e)| wgpu::ComputePassTimestampWrites {
        query_set,
        beginning_of_pass_write_index: b,
        end_of_pass_write_index: e,
    });
    let mut profile = if timestamp_writes.is_none() { hooks.profile() } else { None };
    if let Some(p) = profile.as_mut() { p.kind = "compute"; }
    let timestamp_writes = timestamp_writes.or_else(|| profile.as_ref().map(|p| p.compute_timestamps()));
    let mut pass = enc.begin_compute_pass(&wgpu::ComputePassDescriptor { label: None, timestamp_writes });
    loop {
        counts.commands += 1;
        match r.u()? {
            op::END_PASS => {
                drop(pass);
                if let Some(p) = profile { hooks.finish_profile(p); }
                return Ok(());
            }
            op::SET_PIPELINE => {
                let pipeline = slab.compute_resource(r.u()?)?;
                if let (Some(p), Some(label)) = (&mut profile, &pipeline.label) {
                    if p.labels.len() < 8 { p.labels.push(label.chars().take(80).collect()); }
                }
                pass.set_pipeline(pipeline.pipeline.get()?);
            }
            op::SET_BIND_GROUP => {
                let index = r.u()?;
                let id = r.u()?;
                let n = r.u()? as usize;
                let offsets = r.take(n)?;
                let bg = if id == 0 { None } else { Some(slab.bind_group(id)?) };
                pass.set_bind_group(index, bg, offsets);
            }
            op::DISPATCH => {
                let (x, y, z) = (r.u()?, r.u()?, r.u()?);
                pass.dispatch_workgroups(x, y, z);
            }
            op::DISPATCH_INDIRECT => {
                let b = slab.buffer(r.u()?)?;
                pass.dispatch_workgroups_indirect(&b.buf, r.u()? as u64);
            }
            o => return Err(format!("command {o} is not valid in a compute pass")),
        }
    }
}

/// Walk a stream without executing it: the number of passes and draws, or the first structural
/// error. Used by tests and by debug builds to check the JS encoder.
pub fn validate(words: &[u32]) -> Result<Counts, String> {
    let mut c = Counts::default();
    let mut r = Reader::new(words);
    let mut in_pass: Option<bool> = None; // Some(true) render, Some(false) compute
    while !r.done() {
        let o = r.u()?;
        c.commands += 1;
        let n = match (in_pass, o) {
            (None, op::BEGIN_RENDER_PASS) => {
                let k = r.u()? as usize;
                r.take(k * COLOR_WORDS)?;
                if r.u()? != 0 {
                    r.take(9)?;
                }
                r.take(4)?;
                c.passes += 1;
                in_pass = Some(true);
                0
            }
            (None, op::BEGIN_COMPUTE_PASS) => {
                c.passes += 1;
                in_pass = Some(false);
                3
            }
            (None, op::COPY_B2B) => 5,
            (None, op::COPY_B2T | op::COPY_T2B) => 4 + 6 + 3,
            (None, op::COPY_T2T) => 6 + 6 + 3,
            (None, op::CLEAR_BUFFER) => 3,
            (None, op::RESOLVE_QUERY_SET) => 5,
            (Some(_), op::END_PASS) => {
                in_pass = None;
                0
            }
            (Some(_), op::SET_PIPELINE) => 1,
            (Some(_), op::SET_BIND_GROUP) => {
                r.take(2)?;
                r.u()? as usize
            }
            (Some(true), op::EXECUTE_BUNDLES) => r.u()? as usize,
            (Some(true), op::SET_VERTEX_BUFFER) => 4,
            (Some(true), op::SET_INDEX_BUFFER) => 4,
            #[cfg(feature = "native-raster")]
            (Some(true), op::RASTER) => {
                let n = r.u()? as usize;
                crate::raster::validate(r.take(n)?, &mut c)?;
                0
            }
            (Some(true), op::DRAW) => {
                c.draws += 1;
                4
            }
            (Some(true), op::DRAW_INDEXED) => {
                c.draws += 1;
                5
            }
            (Some(true), op::DRAW_INDIRECT | op::DRAW_INDEXED_INDIRECT) => {
                c.draws += 1;
                2
            }
            (Some(true), op::SET_VIEWPORT) => 6,
            (Some(true), op::SET_SCISSOR | op::SET_BLEND_CONSTANT) => 4,
            (Some(true), op::SET_STENCIL_REF | op::BEGIN_OCCLUSION) => 1,
            (Some(true), op::END_OCCLUSION) => 0,
            (Some(false), op::DISPATCH) => 3,
            (Some(false), op::DISPATCH_INDIRECT) => 2,
            (p, o) => return Err(format!("command {o} is not valid {}", if p.is_some() { "in a pass" } else { "outside a pass" })),
        };
        r.take(n)?;
    }
    if in_pass.is_some() {
        return Err("pass not ended".into());
    }
    Ok(c)
}

/// Fast structural scan checking whether a command buffer stream references a
/// deferred window canvas texture (`tex_id`) or any of its deferred views
/// (`view_ids`). Returns `true` fail-safely on malformed streams so validation
/// still runs normally after materialization.
pub(crate) fn stream_references_canvas(words: &[u32], tex_id: u32, view_ids: &[u32]) -> bool {
    let has_view = |id: u32| id != 0 && view_ids.contains(&id);
    let mut r = Reader::new(words);
    let mut in_pass: Option<bool> = None;
    while !r.done() {
        let Ok(o) = r.u() else { return true };
        let skip = match (in_pass, o) {
            (None, op::BEGIN_RENDER_PASS) => {
                let Ok(k) = r.u() else { return true };
                if k > 8 {
                    return true;
                }
                for _ in 0..k {
                    let Ok(att) = r.take(COLOR_WORDS) else { return true };
                    if has_view(att[0]) || has_view(att[2]) {
                        return true;
                    }
                }
                let Ok(has_ds) = r.u() else { return true };
                if has_ds != 0 {
                    let Ok(ds) = r.take(9) else { return true };
                    if has_view(ds[0]) {
                        return true;
                    }
                }
                if r.take(4).is_err() {
                    return true;
                }
                in_pass = Some(true);
                0
            }
            (None, op::BEGIN_COMPUTE_PASS) => {
                in_pass = Some(false);
                3
            }
            (None, op::COPY_B2B) => 5,
            (None, op::COPY_B2T) => {
                let Ok(s) = r.take(4 + 6 + 3) else { return true };
                if s[4] == tex_id {
                    return true;
                }
                0
            }
            (None, op::COPY_T2B) => {
                let Ok(s) = r.take(6 + 4 + 3) else { return true };
                if s[0] == tex_id {
                    return true;
                }
                0
            }
            (None, op::COPY_T2T) => {
                let Ok(s) = r.take(6 + 6 + 3) else { return true };
                if s[0] == tex_id || s[6] == tex_id {
                    return true;
                }
                0
            }
            (None, op::CLEAR_BUFFER) => 3,
            (None, op::RESOLVE_QUERY_SET) => 5,
            (Some(_), op::END_PASS) => {
                in_pass = None;
                0
            }
            (Some(_), op::SET_PIPELINE) => 1,
            (Some(_), op::SET_BIND_GROUP) => {
                if r.take(2).is_err() {
                    return true;
                }
                let Ok(n) = r.u() else { return true };
                n as usize
            }
            (Some(true), op::EXECUTE_BUNDLES) => {
                let Ok(n) = r.u() else { return true };
                n as usize
            }
            (Some(true), op::SET_VERTEX_BUFFER) => 4,
            (Some(true), op::SET_INDEX_BUFFER) => 4,
            #[cfg(feature = "native-raster")]
            (Some(true), op::RASTER) => {
                let Ok(n) = r.u() else { return true };
                n as usize
            }
            (Some(true), op::DRAW) => 4,
            (Some(true), op::DRAW_INDEXED) => 5,
            (Some(true), op::DRAW_INDIRECT | op::DRAW_INDEXED_INDIRECT) => 2,
            (Some(true), op::SET_VIEWPORT) => 6,
            (Some(true), op::SET_SCISSOR | op::SET_BLEND_CONSTANT) => 4,
            (Some(true), op::SET_STENCIL_REF | op::BEGIN_OCCLUSION) => 1,
            (Some(true), op::END_OCCLUSION) => 0,
            (Some(false), op::DISPATCH) => 3,
            (Some(false), op::DISPATCH_INDIRECT) => 2,
            _ => return true,
        };
        if r.take(skip).is_err() {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A frame the way the JS encoder writes it: a cleared MSAA pass with depth, two draws, a copy.
    fn sample() -> Vec<u32> {
        let mut w = Writer::default();
        w.u(op::BEGIN_RENDER_PASS).u(1);
        w.u(7).u(NONE).u(8).u(1).u(1).f(0.25).f(0.5).f(0.75).f(1.0); // view, no slice, resolve, clear, discard
        w.u(1).u(9).u(2).u(1).f(1.0).u(0).u(0).u(0).u(0).u(0); // depth: clear 1.0 / store, no stencil
        w.u(0).u(0).u(NONE).u(NONE); // no occlusion / timestamps
        w.u(op::SET_VIEWPORT).f(0.0).f(0.0).f(800.0).f(600.0).f(0.0).f(1.0);
        w.u(op::SET_PIPELINE).u(3);
        w.u(op::SET_BIND_GROUP).u(0).u(4).u(2).u(256).u(512);
        w.u(op::SET_VERTEX_BUFFER).u(0).u(5).u(0).u(NONE);
        w.u(op::SET_INDEX_BUFFER).u(6).u(1).u(0).u(NONE);
        w.u(op::DRAW_INDEXED).u(36).u(1).u(0).u((-4i32) as u32).u(0);
        w.u(op::SET_STENCIL_REF).u(1);
        w.u(op::DRAW).u(3).u(1).u(0).u(0);
        w.u(op::END_PASS);
        w.u(op::COPY_B2B).u(5).u(0).u(10).u(0).u(64);
        w.u(op::BEGIN_COMPUTE_PASS).u(0).u(NONE).u(NONE);
        w.u(op::SET_PIPELINE).u(11).u(op::DISPATCH).u(8).u(8).u(1).u(op::END_PASS);
        w.w
    }

    #[test]
    fn stream_structure() {
        let c = validate(&sample()).unwrap();
        assert_eq!((c.passes, c.draws), (2, 2));
    }

    #[test]
    fn reader_decodes_values() {
        let s = sample();
        let mut r = Reader::new(&s);
        assert_eq!(r.u().unwrap(), op::BEGIN_RENDER_PASS);
        assert_eq!(r.u().unwrap(), 1);
        assert_eq!(r.take(5).unwrap(), &[7, NONE, 8, 1, 1]);
        assert_eq!([r.f().unwrap(), r.f().unwrap(), r.f().unwrap(), r.f().unwrap()], [0.25, 0.5, 0.75, 1.0]);
        let mut r = Reader::new(&[5, NONE, (-4i32) as u32]);
        assert_eq!(r.opt().unwrap(), Some(5));
        assert_eq!(r.opt().unwrap(), None);
        assert_eq!(r.i().unwrap(), -4);
        assert!(r.u().is_err(), "reads past the end fail instead of panicking");
        assert!(Reader::new(&[1, 2]).take(3).is_err());
    }

    #[test]
    fn bundles_are_length_delimited_render_pass_commands() {
        let mut pass = vec![op::BEGIN_RENDER_PASS, 0, 0, 0, 0, NONE, NONE];
        pass.extend([op::EXECUTE_BUNDLES, 2, 15, 29, op::EXECUTE_BUNDLES, 0, op::END_PASS]);
        assert_eq!(validate(&pass).unwrap().passes, 1);
        pass[8] = u32::MAX;
        assert!(validate(&pass).is_err());
        assert!(validate(&[op::BEGIN_COMPUTE_PASS, 0, NONE, NONE, op::EXECUTE_BUNDLES, 0, op::END_PASS]).is_err());
    }

    #[test]
    fn malformed_streams_are_rejected() {
        let s = sample();
        for cut in 1..s.len() {
            // every truncation either is a valid prefix (ends between commands) or errors
            let r = validate(&s[..cut]);
            if let Ok(c) = r {
                assert!(c.passes <= 2);
            }
        }
        assert!(validate(&[op::DRAW, 3, 1, 0, 0]).unwrap_err().contains("outside a pass"));
        assert!(validate(&[op::BEGIN_COMPUTE_PASS, 0, NONE, NONE, op::DRAW, 3, 1, 0, 0]).is_err());
        assert!(validate(&[op::BEGIN_COMPUTE_PASS, 0, NONE, NONE]).unwrap_err().contains("not ended"));
        assert!(validate(&[99]).is_err());
        assert!(validate(&[op::BEGIN_RENDER_PASS, u32::MAX]).is_err(), "absurd attachment counts fail cleanly");
    }

    #[test]
    fn deferred_canvas_scan_detects_direct_and_copy_uses() {
        let s = sample();
        // sample() uses color view 7, resolve view 8, depth view 9
        assert!(stream_references_canvas(&s, 99, &[7]));
        assert!(stream_references_canvas(&s, 99, &[8]));
        assert!(stream_references_canvas(&s, 99, &[9]));
        assert!(!stream_references_canvas(&s, 99, &[100, 101]));
        // COPY_B2T targeting tex 55
        let mut copy = vec![op::COPY_B2T, 1, 0, 0, 0, 55, 0, 0, 0, 0, 0, 4, 4, 1];
        assert!(stream_references_canvas(&copy, 55, &[]));
        assert!(!stream_references_canvas(&copy, 56, &[]));
        // COPY_T2T with dst tex 77
        copy = vec![op::COPY_T2T, 10, 0, 0, 0, 0, 0, 77, 0, 0, 0, 0, 0, 4, 4, 1];
        assert!(stream_references_canvas(&copy, 77, &[]));
        assert!(!stream_references_canvas(&copy, 78, &[]));
    }
}
