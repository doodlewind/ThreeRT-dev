//! Per-page GPU objects, addressed from JS by integer ids.
//!
//! Ids are `index | generation << INDEX_BITS`: slots are reused, and a stale id (an object the
//! page dropped whose slot now holds something else) fails the generation check instead of
//! aliasing the new object.
use std::sync::Arc;
use std::ops::Range;

use crate::arguments::Arguments;
use crate::pipelines::Later;

pub const INDEX_BITS: u32 = 22;
const INDEX_MASK: u32 = (1 << INDEX_BITS) - 1;
const GEN_MASK: u32 = (1 << (32 - INDEX_BITS)) - 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MapState {
    Unmapped,
    Pending,
    Mapped,
}

#[derive(Clone)]
pub struct BufferRes {
    pub buf: wgpu::Buffer,
    pub size: u64,
    pub usage: wgpu::BufferUsages,
    pub map: MapState,
    /// mapped range and whether it is writable (MAP_WRITE or mappedAtCreation)
    pub map_range: Range<u64>,
    pub map_write: bool,
    /// token of the pending/current mapAsync (late callbacks of aborted maps are ignored)
    pub map_token: f64,
    pub destroyed: bool,
    /// for a buffer of draw arguments: what the page wrote into it
    pub arguments: Option<Arc<Arguments>>,
}

#[derive(Clone)]
pub struct TextureRes {
    pub tex: wgpu::Texture,
    pub format: wgpu::TextureFormat,
    pub size: wgpu::Extent3d,
    pub mips: u32,
    pub samples: u32,
    pub dimension: wgpu::TextureDimension,
    pub usage: wgpu::TextureUsages,
    /// a canvas texture: cleared lazily on first use in a frame
    pub canvas: bool,
}

#[derive(Clone)]
pub struct ViewRes {
    pub view: wgpu::TextureView,
    /// id of the texture (for canvas lazy clears)
    pub texture: u32,
    pub base_mip: u32,
    pub format: wgpu::TextureFormat,
}

pub struct ShaderRes {
    pub module: wgpu::ShaderModule,
}

#[derive(Clone)]
pub struct RenderRes {
    pub pipeline: Arc<Later<wgpu::RenderPipeline>>,
    /// For a profile: whose material it is.
    pub label: Option<Arc<str>>,
}

#[derive(Clone)]
pub struct ComputeRes {
    pub pipeline: Arc<Later<wgpu::ComputePipeline>>,
    pub label: Option<String>,
}

#[derive(Clone)]
pub struct QuerySetRes {
    pub set: wgpu::QuerySet,
    pub ty: wgpu::QueryType,
    pub count: u32,
}

pub enum Res {
    #[cfg(feature = "ray-query")]
    RayScene(Box<crate::ray::Scene>),
    Buffer(BufferRes),
    Texture(TextureRes),
    View(ViewRes),
    /// Placeholder for a deferred window canvas texture until the first command
    /// buffer or API call actually accesses the swapchain image.
    DeferredCanvas,
    DeferredCanvasView {
        texture: u32,
        desc: Option<crate::desc::ViewSpec>,
    },
    Sampler(wgpu::Sampler),
    BindGroupLayout(wgpu::BindGroupLayout),
    PipelineLayout(wgpu::PipelineLayout),
    BindGroup(wgpu::BindGroup),
    Shader(ShaderRes),
    RenderPipeline(RenderRes),
    // Only the id is shared with the page. The unfinished encoder is thread-local.
    RenderBundleEncoder,
    RenderBundle(crate::cmd::Bundle),
    ComputePipeline(ComputeRes),
    QuerySet(QuerySetRes),
    /// `None` once submitted (a command buffer can be submitted once) or when encoding failed
    /// the recorded command stream, replayed into the frame's encoder at submit (`None`: invalid or submitted)
    CommandBuffer(Option<Vec<u32>>),
}

impl Res {
    fn in_draw(&self) -> bool {
        matches!(self, Self::Buffer(_) | Self::BindGroup(_) | Self::RenderPipeline(_))
    }

    // Only objects read by cmd::encode_into or the staging copies are mirrored.
    // In particular, a ray scene, pipeline descriptor or command stream stays on its owner.
    fn for_replay(&self) -> Option<Self> {
        Some(match self {
            Self::Buffer(v) => Self::Buffer(v.clone()),
            Self::Texture(v) => Self::Texture(v.clone()),
            Self::View(v) => Self::View(v.clone()),
            Self::BindGroup(v) => Self::BindGroup(v.clone()),
            Self::RenderPipeline(v) => Self::RenderPipeline(v.clone()),
            Self::RenderBundle(v) => Self::RenderBundle(v.clone()),
            Self::ComputePipeline(v) => Self::ComputePipeline(v.clone()),
            Self::QuerySet(v) => Self::QuerySet(v.clone()),
            _ => return None,
        })
    }

    pub fn kind(&self) -> &'static str {
        match self {
            #[cfg(feature = "ray-query")]
            Res::RayScene(_) => "GPURayScene",
            Res::Buffer(_) => "GPUBuffer",
            Res::Texture(_) | Res::DeferredCanvas => "GPUTexture",
            Res::View(_) | Res::DeferredCanvasView { .. } => "GPUTextureView",
            Res::Sampler(_) => "GPUSampler",
            Res::BindGroupLayout(_) => "GPUBindGroupLayout",
            Res::PipelineLayout(_) => "GPUPipelineLayout",
            Res::BindGroup(_) => "GPUBindGroup",
            Res::Shader(_) => "GPUShaderModule",
            Res::RenderPipeline(_) => "GPURenderPipeline",
            Res::RenderBundleEncoder => "GPURenderBundleEncoder",
            Res::RenderBundle(_) => "GPURenderBundle",
            Res::ComputePipeline(_) => "GPUComputePipeline",
            Res::QuerySet(_) => "GPUQuerySet",
            Res::CommandBuffer(_) => "GPUCommandBuffer",
        }
    }
}

#[cfg(feature = "native-raster")]
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum RasterAccess {
    Native,
    Shared,
    Destroyed,
}

#[derive(Default)]
struct Slot {
    generation: u32,
    dirty: bool,
    res: Option<Res>,
    #[cfg(feature = "native-raster")]
    raster: Option<RasterAccess>,
}

#[derive(Default)]
pub struct Slab {
    slots: Vec<Slot>,
    free: Vec<u32>,
    pub live: usize,
    changes: Option<Vec<u32>>,
    // The page and the replay mirror have independent resource lifetimes.
    pub(crate) bundles: crate::cmd::cache::Cache,
}

macro_rules! getter {
    ($name:ident, $variant:ident, $ty:ty) => {
        pub fn $name(&self, id: u32) -> Result<&$ty, String> {
            match self.get(id) {
                Some(Res::$variant(x)) => Ok(x),
                Some(other) => Err(format!("object {id} is a {}, expected {}", other.kind(), stringify!($variant))),
                None => Err(format!("invalid or destroyed object id {id} (expected {})", stringify!($variant))),
            }
        }
    };
}

/// The producer stamps the generation. A snapshot taken before a release or slot
/// reuse owns the wgpu handles until the corresponding submit has been encoded.
pub(crate) struct Change {
    index: u32,
    generation: u32,
    res: Option<Res>,
}

fn mark(changes: &mut Option<Vec<u32>>, index: u32, slot: &mut Slot) {
    if let Some(changes) = changes {
        if !slot.dirty && !matches!(slot.res, Some(Res::CommandBuffer(_))) {
            slot.dirty = true;
            changes.push(index);
        }
    }
}

impl Slab {
    pub(crate) fn changes(&mut self) -> Vec<Change> {
        // The first packet seeds the mirror. Further packets visit dirty slots only,
        // once per slot even if a resource has been created and released in between.
        if self.changes.is_none() {
            self.changes = Some(Vec::new());
            return self.slots.iter().enumerate().filter_map(|(index, slot)| {
                let res = slot.res.as_ref()?.for_replay()?;
                Some(Change { index: index as u32, generation: slot.generation, res: Some(res) })
            }).collect();
        }
        let dirty = self.changes.as_mut().unwrap();
        dirty.drain(..).map(|index| {
            let slot = &mut self.slots[index as usize];
            slot.dirty = false;
            Change { index, generation: slot.generation, res: slot.res.as_ref().and_then(Res::for_replay) }
        }).collect()
    }

    /// The worker drops direct targets at every queue boundary. Re-send
    /// their current handles if the page continues in the same frame.
    pub(crate) fn resend(&mut self, id: u32) {
        let index = id & INDEX_MASK;
        if let Some(slot) = self.slots.get_mut(index as usize) {
            if slot.generation == id >> INDEX_BITS {
                mark(&mut self.changes, index, slot);
            }
        }
    }

    /// Replace an existing live slot in-place without changing its id or generation,
    /// marking it dirty for replay mirroring.
    pub(crate) fn replace(&mut self, id: u32, res: Res) -> bool {
        let index = id & INDEX_MASK;
        let generation = id >> INDEX_BITS;
        let Some(slot) = self.slots.get_mut(index as usize) else {
            return false;
        };
        if slot.generation != generation || slot.res.is_none() {
            return false;
        }
        slot.res = Some(res);
        mark(&mut self.changes, index, slot);
        true
    }

    /// The mirror never allocates ids, so it needs no free list.
    pub(crate) fn discard(&mut self, id: u32) {
        if let Some(slot) = self.slots.get_mut((id & INDEX_MASK) as usize) {
            if slot.generation == id >> INDEX_BITS && let Some(res) = slot.res.take() {
                if res.in_draw() {
                    self.bundles.clear();
                }
                self.live -= 1;
            }
        }
    }

    /// True if any change removes or overwrites a currently occupied slot.
    pub(crate) fn changes_modify_live(&self, changes: &[Change]) -> bool {
        changes.iter().any(|c| {
            self.slots
                .get(c.index as usize)
                .is_some_and(|slot| slot.res.is_some())
        })
    }

    pub(crate) fn apply(&mut self, changes: Vec<Change>) {
        for Change { index, generation, res } in changes {
            let index = index as usize;
            if self.slots.len() <= index {
                self.slots.resize_with(index + 1, Slot::default);
            }
            let slot = &mut self.slots[index];
            if slot.res.as_ref().is_some_and(Res::in_draw) && (slot.generation != generation || res.is_none()) {
                self.bundles.clear();
            }
            self.live -= slot.res.is_some() as usize;
            self.live += res.is_some() as usize;
            slot.generation = generation;
            slot.res = res;
        }
    }

    pub fn insert(&mut self, res: Res) -> u32 {
        self.live += 1;
        if let Some(index) = self.free.pop() {
            let slot = &mut self.slots[index as usize];
            slot.res = Some(res);
            mark(&mut self.changes, index, slot);
            return index | (slot.generation << INDEX_BITS);
        }
        // index 0 is never handed out, so 0 can mean "none" in the command stream
        if self.slots.is_empty() {
            self.slots.push(Slot::default());
        }
        let index = self.slots.len() as u32;
        if index > INDEX_MASK {
            // Exhausted live + retired slots. Return the reserved invalid id.
            self.live -= 1;
            return 0;
        }
        let mut slot = Slot { res: Some(res), ..Default::default() };
        mark(&mut self.changes, index, &mut slot);
        self.slots.push(slot);
        index
    }

    fn slot(&self, id: u32) -> Option<&Slot> {
        let slot = self.slots.get((id & INDEX_MASK) as usize)?;
        if slot.generation != id >> INDEX_BITS {
            return None;
        }
        Some(slot)
    }

    #[inline]
    pub fn get(&self, id: u32) -> Option<&Res> {
        self.slot(id)?.res.as_ref()
    }

    pub fn get_mut(&mut self, id: u32) -> Option<&mut Res> {
        let slot = self.slots.get_mut((id & INDEX_MASK) as usize)?;
        if slot.generation != id >> INDEX_BITS {
            return None;
        }
        mark(&mut self.changes, id & INDEX_MASK, slot);
        slot.res.as_mut()
    }

    #[cfg(feature = "native-raster")]
    pub(crate) fn raster_access(&self, id: u32) -> Option<RasterAccess> {
        self.slot(id)?.raster
    }

    #[cfg(feature = "native-raster")]
    pub(crate) fn mark_raster(&mut self, id: u32, access: RasterAccess) {
        if let Some(slot) = self.slots.get_mut((id & INDEX_MASK) as usize) {
            if slot.generation == id >> INDEX_BITS && slot.res.is_some() {
                slot.raster = Some(access);
            }
        }
    }

    pub fn remove(&mut self, id: u32) -> Option<Res> {
        let index = id & INDEX_MASK;
        let slot = self.slots.get_mut(index as usize)?;
        if slot.generation != id >> INDEX_BITS || slot.res.is_none() {
            return None;
        }
        mark(&mut self.changes, index, slot);
        let res = slot.res.take();
        if res.as_ref().is_some_and(Res::in_draw) {
            self.bundles.clear();
        }
        #[cfg(feature = "native-raster")]
        { slot.raster = None; }
        // A retained draw or a delayed JS finalizer for a presented canvas
        // view can outlive all 1,024 generations. Never let the stale handle
        // release a new resource. Reset frees retired slots with the page.
        if slot.generation < GEN_MASK {
            slot.generation += 1;
            self.free.push(index);
        }
        self.live -= 1;
        res
    }

    pub fn clear(&mut self) {
        self.bundles.clear();
        self.changes = None;
        self.slots.clear();
        self.free.clear();
        self.live = 0;
    }

    getter!(buffer, Buffer, BufferRes);
    getter!(texture, Texture, TextureRes);
    getter!(view, View, ViewRes);
    getter!(sampler, Sampler, wgpu::Sampler);
    getter!(bind_group_layout, BindGroupLayout, wgpu::BindGroupLayout);
    getter!(pipeline_layout, PipelineLayout, wgpu::PipelineLayout);
    getter!(bind_group, BindGroup, wgpu::BindGroup);
    getter!(shader, Shader, ShaderRes);
    getter!(render_resource, RenderPipeline, RenderRes);
    getter!(render_bundle, RenderBundle, crate::cmd::Bundle);
    getter!(compute_resource, ComputePipeline, ComputeRes);

    pub fn render_pipeline(&self, id: u32) -> Result<&wgpu::RenderPipeline, String> {
        self.render_resource(id)?.pipeline.get()
    }
    pub fn compute_pipeline(&self, id: u32) -> Result<&wgpu::ComputePipeline, String> {
        self.compute_resource(id)?.pipeline.get()
    }
    getter!(query_set, QuerySet, QuerySetRes);

    pub fn buffer_mut(&mut self, id: u32) -> Result<&mut BufferRes, String> {
        match self.get_mut(id) {
            Some(Res::Buffer(b)) => Ok(b),
            _ => Err(format!("invalid or destroyed buffer id {id}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Slab bookkeeping is tested with command buffers in the "encoding failed" state, which
    // need no device.
    fn cb() -> Res {
        Res::CommandBuffer(None)
    }

    #[test]
    fn delayed_finalizer_cannot_release_a_new_generation() {
        let mut s = Slab::default();
        let expired = s.insert(cb());
        let mut id = expired;
        for _ in 0..=GEN_MASK {
            assert!(s.remove(id).is_some());
            id = s.insert(cb());
        }
        assert_ne!(expired & INDEX_MASK, id & INDEX_MASK);
        assert!(s.remove(expired).is_none());
        assert!(s.get(id).is_some());
        assert_eq!(s.live, 1);
    }

    #[test]
    fn replay_only_transfers_changed_slots_and_keeps_old_generations_alive() {
        let (device, _) = wgpu::Device::noop(&Default::default());
        let make = || {
            let usage = wgpu::BufferUsages::COPY_DST;
            let buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: None, size: 4, usage, mapped_at_creation: false,
            });
            Res::Buffer(BufferRes {
                buf, size: 4, usage, map: MapState::Unmapped, map_range: 0..0,
                map_write: false, map_token: 0., destroyed: false, arguments: None,
            })
        };
        let mut page = Slab::default();
        let mut mirror = Slab::default();
        let a = page.insert(make());
        let cmd = page.insert(cb());
        let queued = page.changes();
        assert_eq!(queued.len(), 1);
        page.remove(cmd);
        page.remove(a);
        let b = page.insert(make());
        assert_eq!(a & INDEX_MASK, b & INDEX_MASK);
        page.buffer_mut(b).unwrap().map = MapState::Pending;
        page.buffer_mut(b).unwrap().map = MapState::Mapped;
        let replacement = page.changes();
        assert_eq!(replacement.len(), 1);
        assert!(page.changes().is_empty());

        mirror.apply(queued);
        assert_eq!(mirror.buffer(a).unwrap().map, MapState::Unmapped);
        assert!(mirror.get(b).is_none());
        mirror.apply(replacement);
        assert!(mirror.get(a).is_none());
        assert_eq!(mirror.buffer(b).unwrap().map, MapState::Mapped);
        mirror.discard(a);
        assert_eq!(mirror.live, 1);
        mirror.discard(b);
        assert_eq!(mirror.live, 0);
        page.resend(b);
        mirror.apply(page.changes());
        assert_eq!(mirror.live, 1);
        page.remove(b);
        page.insert(cb());
        mirror.apply(page.changes());
        assert_eq!(mirror.live, 0);
    }

    #[test]
    fn ids_are_generational() {
        let mut s = Slab::default();
        let a = s.insert(cb());
        assert_ne!(a, 0, "0 is reserved for 'none'");
        let b = s.insert(cb());
        assert!(s.get(a).is_some() && s.get(b).is_some());
        assert_eq!(s.live, 2);
        assert!(s.remove(a).is_some());
        assert!(s.get(a).is_none());
        assert!(s.remove(a).is_none(), "double free is ignored");
        let c = s.insert(cb());
        assert_eq!(c & INDEX_MASK, a & INDEX_MASK, "slot reused");
        assert_ne!(c, a, "with a new generation");
        assert!(s.get(a).is_none(), "the stale id does not alias the new object");
        assert!(s.get(c).is_some());
        assert_eq!(s.live, 2);
        assert!(s.buffer(c).err().unwrap().contains("GPUCommandBuffer"));
        assert!(s.get(0).is_none());
        assert!(s.get(u32::MAX).is_none());
    }
}
