//! Native renderer interop. All IDs belong to the current page's render
//! thread and must remain live through queue.submit. The guest retains its
//! objects. The native renderer owns only IDs returned by insert_*.
//!
//! RASTER batches contain length-prefixed chunks. Each chunk is an array of
//! complete draws, in pass order, with no padding or implicit state:
//!
//! pipeline, count, instance_count, first_vertex_or_index, first_instance,
//! index_buffer_or_0, index32, group_count, vertex_count, groups..., vertices...
//!
//! The two lists start at slot zero and specify full bindings. Draws using
//! offsets, base vertices, indirect commands or stencil changes stay on the
//! usual WebGPU path, in the same pass. A chunk boundary has no state effect.
//! Any intervening ordinary command ends this batch.

use crate::{
    STATE,
    cmd::{Counts, Reader},
    res::{BufferRes, MapState, RasterAccess, Res, Slab},
    timing::RenderProfile,
};

/// Match the JS stream bound and the HAL's descriptor slot capacities.
/// Lower device-specific limits are still validated by wgpu.
const BATCH_LIMIT: usize = 1 << 20;
const GROUP_LIMIT: usize = 8;
const VERTEX_LIMIT: usize = 16;

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct Counters {
    pub batches: u64,
    pub draws: u64,
    pub state_changes: u64,
    pub state_reused: u64,
}

impl Counters {
    pub(crate) fn add(&mut self, other: Self) {
        self.batches += other.batches;
        self.draws += other.draws;
        self.state_changes += other.state_changes;
        self.state_reused += other.state_reused;
    }
}

/// Native writes to this handle bypass queue.writeBuffer's upload history.
/// Exclude it from deduplication for the remainder of this generation.
pub fn buffer(id: u32) -> Option<wgpu::Buffer> {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let b = st.slab.buffer(id).ok()?;
        if b.destroyed || b.map != MapState::Unmapped {
            return None;
        }
        let buf = b.buf.clone();
        if let Some(known) = &b.arguments {
            known.bound();
        }
        if st.slab.raster_access(id).is_none() {
            st.history.forget(id);
            st.slab.mark_raster(id, RasterAccess::Shared);
        }
        Some(buf)
    })
}

pub fn texture(id: u32) -> Option<wgpu::Texture> {
    STATE.with(|s| {
        let st = s.borrow();
        if st.slab.raster_access(id) == Some(RasterAccess::Destroyed) {
            return None;
        }
        Some(st.slab.texture(id).ok()?.tex.clone())
    })
}

pub fn view(id: u32) -> Option<wgpu::TextureView> {
    STATE.with(|s| {
        let st = s.borrow();
        let view = st.slab.view(id).ok()?;
        if st.slab.raster_access(view.texture) == Some(RasterAccess::Destroyed) {
            return None;
        }
        Some(view.view.clone())
    })
}

pub fn sampler(id: u32) -> Option<wgpu::Sampler> {
    STATE.with(|s| s.borrow().slab.sampler(id).ok().cloned())
}

pub fn pipeline_cache() -> Option<wgpu::PipelineCache> {
    STATE.with(|s| s.borrow().pipeline_cache.clone())
}

fn insert(resource: Res) -> u32 {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let id = st.slab.insert(resource);
        if id != 0 {
            st.slab.mark_raster(id, RasterAccess::Native);
        }
        id
    })
}

/// Insert an unmapped buffer from the shared device. A zero return from
/// insert_* means the page exhausted its resource IDs.
pub fn insert_buffer(buf: wgpu::Buffer) -> u32 {
    let size = buf.size();
    insert(Res::Buffer(BufferRes {
        size,
        usage: buf.usage(),
        buf,
        map: MapState::Unmapped,
        map_range: 0..size,
        map_write: false,
        map_token: 0.,
        destroyed: false,
        arguments: None,
    }))
}

/// Add `BLAS_INPUT` when ray queries are compiled in and enabled on `device`
/// so native-owned geometry buffers can be shared directly with hardware
/// acceleration structures without failing on non-RT adapters.
#[inline]
pub fn geometry_usage(device: &wgpu::Device, base: wgpu::BufferUsages) -> wgpu::BufferUsages {
    #[cfg(feature = "ray-query")]
    if base.intersects(wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::INDEX)
        && device.features().contains(crate::ray::FEATURES)
    {
        return base | wgpu::BufferUsages::BLAS_INPUT;
    }
    let _ = device;
    base
}

/// Queue a write to a native vertex, index, uniform, or storage buffer. The caller
/// retains the ID through queue.submit, just as for a draw. Copy now into the same
/// staging stream used by JS so the order of writes and submits is preserved.
/// A valid empty write succeeds without adding an upload or advancing stats.
pub fn upload(id: u32, offset: u64, bytes: &[u8]) -> bool {
    use wgpu::BufferUsages as Usage;
    let start = std::time::Instant::now();
    let size = bytes.len() as u64;
    if (offset | size) % wgpu::COPY_BUFFER_ALIGNMENT != 0 || crate::gpu::is_lost() {
        return false;
    }
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if st.slab.raster_access(id) != Some(RasterAccess::Native) {
            return false;
        }
        let Some(Res::Buffer(b)) = st.slab.get(id) else {
            return false;
        };
        if b.destroyed
            || b.map != MapState::Unmapped
            || !b.usage.contains(Usage::COPY_DST)
            || !b.usage.intersects(Usage::VERTEX | Usage::UNIFORM | Usage::STORAGE | Usage::INDEX)
            || offset.checked_add(size).is_none_or(|end| end > b.size)
            || st.writes.staging.len().saturating_add(bytes.len()) > u32::MAX as usize
        {
            return false;
        }
        if !bytes.is_empty() {
            // Native code may also write through a clone. Do not deduplicate
            // against JS upload history or collapse adjacent native writes.
            st.writes.push(id, offset, bytes, false);
            st.stats.writes += 1;
            st.stats.write_bytes += size;
            st.stats.write_ns += start.elapsed().as_nanos() as u64;
        }
        true
    })
}

pub fn insert_pipeline(pipeline: wgpu::RenderPipeline) -> u32 {
    insert(Res::RenderPipeline(crate::res::RenderRes { pipeline: crate::pipelines::Later::ready(pipeline), label: None }))
}

pub fn insert_bind_group(group: wgpu::BindGroup) -> u32 {
    insert(Res::BindGroup(group))
}

/// Drop one native registration. Never destroy a guest's resource, including
/// when an old ID points to a slot that has since been recycled.
pub fn release(id: u32) -> bool {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        if st.slab.raster_access(id) != Some(RasterAccess::Native) {
            return false;
        }
        st.history.forget(id);
        st.slab.remove(id).is_some()
    })
}

struct Draw<'a> {
    pipeline: u32,
    vertices: std::ops::Range<u32>,
    instances: std::ops::Range<u32>,
    index: u32,
    index32: bool,
    groups: &'a [u32],
    buffers: &'a [u32],
}

// Keep this next to the draw so ARM64 does not materialize the entire
// Result<Draw, String> and both slices on the stack for every command.
#[inline(always)]
fn packet<'a>(r: &mut Reader<'a>) -> Result<Draw<'a>, String> {
    let [pipeline, count, instances, first, start, index, flag, ng, nv] =
        *r.take(9)?.first_chunk::<9>().ok_or("incomplete draw header")?;
    if pipeline == 0 || flag > 1 || (index == 0 && flag != 0) {
        return Err("invalid pipeline or index format in draw header".into());
    }
    if ng > GROUP_LIMIT as u32 || nv > VERTEX_LIMIT as u32 {
        return Err(format!(
            "excessive slot counts, {ng} groups and {nv} vertex buffers"
        ));
    }
    let vertices = first..first.checked_add(count).ok_or("vertex/index range overflow")?;
    let instances = start..start.checked_add(instances).ok_or("instance range overflow")?;
    let groups = r.take(ng as usize)?;
    let buffers = r.take(nv as usize)?;
    if groups.contains(&0) || buffers.contains(&0) {
        return Err("binding and vertex slots require nonzero resource IDs".into());
    }
    Ok(Draw {
        pipeline,
        vertices,
        instances,
        index,
        index32: flag == 1,
        groups,
        buffers,
    })
}

fn input(slab: &Slab, id: u32, usage: wgpu::BufferUsages) -> Result<&wgpu::Buffer, String> {
    let b = slab.buffer(id)?;
    if b.destroyed || b.map != MapState::Unmapped || b.size == 0 || !b.usage.contains(usage) {
        return Err(format!("buffer {id} is not a live unmapped {usage:?} input"));
    }
    Ok(&b.buf)
}

fn each_draw(words: &[u32], mut emit: impl FnMut(Draw<'_>) -> Result<(), String>) -> Result<(), String> {
    if words.is_empty() || words.len() > BATCH_LIMIT {
        return Err("invalid raster batch word count".into());
    }
    let mut batches = Reader::new(words);
    while !batches.done() {
        let len = batches.u()? as usize;
        if len == 0 {
            return Err("empty raster chunk".into());
        }
        let mut chunk = Reader::new(batches.take(len)?);
        while !chunk.done() {
            emit(packet(&mut chunk)?)?;
        }
    }
    Ok(())
}

pub(crate) fn validate(words: &[u32], counts: &mut Counts) -> Result<(), String> {
    each_draw(words, |_| {
        counts.draws += 1;
        counts.raster.draws += 1;
        Ok(())
    })?;
    counts.raster.batches += 1;
    Ok(())
}

/// All cached IDs and offsets are batch-local. The first draw always emits
/// every required setter regardless of the previous WebGPU pass state.
pub(crate) fn encode(
    pass: &mut wgpu::RenderPass<'_>,
    slab: &Slab,
    words: &[u32],
    counts: &mut Counts,
    mut profile: Option<&mut RenderProfile>,
) -> Result<(), String> {
    let mut pipeline = 0;
    let mut groups = [0; GROUP_LIMIT];
    let mut buffers = [0; VERTEX_LIMIT];
    let mut index = (0, false);
    let mut index_count = 0;
    let mut stats = Counters {
        batches: 1,
        ..Default::default()
    };
    each_draw(words, |d| {
        let before = stats.state_changes;
        if pipeline != d.pipeline {
            pass.set_pipeline(slab.render_pipeline(d.pipeline)?);
            pipeline = d.pipeline;
            counts.states += 1;
            groups.fill(0);
            stats.state_changes += 1;
        }
        for (slot, &id) in d.groups.iter().enumerate() {
            if groups[slot] != id {
                pass.set_bind_group(slot as u32, slab.bind_group(id)?, &[]);
                groups[slot] = id;
                stats.state_changes += 1;
            }
        }
        for (slot, &id) in d.buffers.iter().enumerate() {
            if buffers[slot] != id {
                let buf = input(slab, id, wgpu::BufferUsages::VERTEX)?;
                pass.set_vertex_buffer(slot as u32, buf.slice(..));
                buffers[slot] = id;
                stats.state_changes += 1;
            }
        }
        let vertices = d.vertices.len() as u64 * d.instances.len() as u64;
        counts.vertices = counts.vertices.saturating_add(vertices);
        if let Some(p) = profile.as_mut() {
            p.vertices = p.vertices.saturating_add(vertices);
        }
        if d.index != 0 {
            if index != (d.index, d.index32) {
                let buf = input(slab, d.index, wgpu::BufferUsages::INDEX)?;
                let format = if d.index32 {
                    wgpu::IndexFormat::Uint32
                } else {
                    wgpu::IndexFormat::Uint16
                };
                pass.set_index_buffer(buf.slice(..), format);
                index = (d.index, d.index32);
                index_count = buf.size() / if d.index32 { 4 } else { 2 };
                stats.state_changes += 1;
            }
            if u64::from(d.vertices.end) > index_count {
                return Err(format!("index range exceeds buffer {}", d.index));
            }
            pass.draw_indexed(d.vertices, 0, d.instances);
        } else {
            pass.draw(d.vertices, d.instances);
        }
        stats.draws += 1;
        let setters = 1 + d.groups.len() + d.buffers.len() + usize::from(d.index != 0);
        stats.state_reused += setters as u64 - (stats.state_changes - before);
        Ok(())
    })?;
    counts.draws += stats.draws as u32;
    counts.raster.add(stats);
    Ok(())
}

#[cfg(test)]
#[path = "raster_test.rs"]
mod tests;
