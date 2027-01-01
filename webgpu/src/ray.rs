//! Opt-in Vulkan ray queries for a WebGPU page. A scene owns the BLASes of its
//! current geometries and one TLAS. Both are built on the same queue, from the
//! same buffers, as the page's draws.
use std::collections::{BTreeMap, HashMap, HashSet};
use threert_rt_scene::{BuildMode, Faces, InstanceLayout, MeshUsage, RayScene, TriangleBuffers, TriangleMesh, UpdatePolicy};

use crate::res::{MapState, Res, Slab};
use crate::{Gpu, State, encode_writes, frame_encoder};

pub use threert_gpu::RAY_QUERY as FEATURES;

/// What it takes to read the textures at ray hits by number, from one table.
pub(crate) const TEXTURE_TABLES: wgpu::Features = wgpu::Features::TEXTURE_BINDING_ARRAY
    .union(wgpu::Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING)
    .union(wgpu::Features::PARTIALLY_BOUND_BINDING_ARRAY);

/// The hybrid's tables have 1024 textures and 128 samplers (packages/three/src/hybrid/tables/textures/surface.ts).
pub(crate) fn texture_tables(have: wgpu::Features, limits: &wgpu::Limits) -> bool {
    have.contains(TEXTURE_TABLES)
        && limits.max_binding_array_elements_per_shader_stage >= 1024 + 128
        && limits.max_binding_array_sampler_elements_per_shader_stage >= 128
}

pub(crate) mod chunks;
pub(crate) mod clusters;
pub(crate) mod crowds;
pub(crate) mod pack;
pub(crate) mod placing;
mod refresh;

// This text is linked only by the native ray-query feature. Its source is
// also included directly by the path tracer's WESL compiler.
pub(crate) const SHADER_LIBRARY: &str = concat!(
    include_str!("../../gpu/shaders/material.wgsl"),
    include_str!("../../gpu/shaders/brdf.wgsl"),
    include_str!("../../gpu/shaders/sampling.wgsl"),
    include_str!("../../gpu/shaders/sequence.wgsl"),
    include_str!("../../gpu/shaders/reflection.wgsl"),
);

// The optional module doubles as a capability for JS bundles running on older hosts.
pub(crate) const RADIANCE_LIBRARY: &str = include_str!("../../gpu/shaders/radiance.wgsl");

// RayUpdates in webgpu/js/ray-updates.ts. The two attribute versions invalidate a BLAS
// even when the application writes new geometry into an existing allocation.
const STRIDE: usize = 21;
pub(crate) const MAX_INSTANCES: usize = 1 << 20;
type Buffers = [u32; 7];
type Section = [u32; 3]; // first element, count, non-opaque flag
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct Geometry {
    buffers: Buffers,
    deforming: bool,
    // A skin: it bends, but its triangles stay beside each other.
    posed: bool,
    // None keeps a full opaque triangle list free of layout allocations.
    sections: Option<std::sync::Arc<[Section]>>,
}

impl Geometry {
    // The revision describes the contents, not the allocation. Reuse a
    // BLAS while its buffer handles, counts and section layout stay fixed.
    // Rebuilding in place still schedules an actual build before the TLAS.
    fn take_revisions(&mut self) -> [u32; 2] {
        let revisions = [self.buffers[2], self.buffers[6]];
        self.buffers[2] = 0;
        self.buffers[6] = 0;
        revisions
    }
}

struct GeometryEntry {
    blas: TriangleMesh,
    revisions: Option<[u32; 2]>,
    references: usize,
    /// In place, since its last build.
    updates: u32,
}

/// A build reserves about twice what its structure turns out to need. Structures that are not edited are copied into
/// smaller ones in the frames after it: a streamed city's took 1.7 GB of an 8 GB card, a quarter of all it held.
#[derive(Default)]
struct Packing {
    /// Built by the last transaction.
    built: Vec<Geometry>,
    /// The size each needs has been asked for. The GPU tells it once it has built them.
    asked: Vec<Geometry>,
}

/// Structures of fewer triangles stay as they are: the allocator's blocks are not much smaller.
const PACKED_TRIANGLES: u64 = 1024;
/// So many are copied in one frame. Each takes an allocation.
const PACKED_A_FRAME: usize = 8;
/// On Android only large transactions are packed, at once (`prebuild`).
const PACKS: bool = cfg!(not(target_os = "android"));

#[derive(Default)]
pub struct Scene {
    policy: UpdatePolicy,
    split_timings: bool,
    reported_sizes: bool,
    // The scene handle is the ownership boundary for both transforms and TLAS slots.
    pub(crate) world: crate::world::RetainedWorld,
    slots: Vec<Option<Geometry>>,
    geometries: HashMap<Geometry, GeometryEntry>,
    packing: Packing,
    placing: Option<placing::Placing>,
    tlas: Option<RayScene>,
    #[cfg(any(windows, target_os = "linux"))]
    clusters: Option<clusters::Clusters>,
    /// Since rays were last given clusters.
    rebuilt: bool,
    pub(crate) view: Option<threert_reconstruction::hybrid::View>,
    /// The one before it, at another size. A quality controller often goes back to that, and a scaler is slow to make.
    pub(crate) parked: Option<threert_reconstruction::hybrid::View>,
    pub(crate) view_timer: Option<Box<crate::timing::Timer>>,
    /// The replay worker has the timer.
    pub(crate) view_away: bool,
}

impl Scene {
    pub(crate) fn new(device: &wgpu::Device) -> Self {
        let policy = UpdatePolicy::from_env();
        Self {
            policy,
            split_timings: std::env::var("THREERT_RT_PROFILE_SPLIT").as_deref() == Ok("1")
                && device.adapter_info().backend == wgpu::Backend::Vulkan,
            ..Self::default()
        }
    }

    /// How many structures were copied into smaller ones, and how many there are.
    #[cfg(test)]
    pub(crate) fn packed(&self) -> (usize, usize) {
        (self.geometries.values().filter(|e| e.blas.compacted()).count(), self.geometries.len())
    }

    /// Copies some of the structures whose size is known by now, and says which. The copy goes out before the build that
    /// refers to it, and the old structure is let go of once the GPU is done with it.
    fn pack(&mut self, queue: &wgpu::Queue) -> HashSet<Geometry> {
        let mut packed = HashSet::new();
        let geometries = &mut self.geometries;
        self.packing.asked.retain(|key| {
            let Some(entry) = geometries.get_mut(key).filter(|e| e.blas.compactable()) else { return false };
            if packed.len() == PACKED_A_FRAME || !entry.blas.compact_if_ready(queue) {
                return true;
            }
            packed.insert(key.clone());
            false
        });
        packed
    }

    pub(crate) fn bind_world_slots(
        &mut self,
        id: crate::world::PrimitiveId,
        slots: Vec<u32>,
    ) -> bool {
        if slots.iter().any(|&slot| {
            slot != u32::MAX && !matches!(self.slots.get(slot as usize), Some(Some(_)))
        }) {
            return false;
        }
        // Their poses have gone out with the build. From here on the GPU has them, and moves them.
        if let Some(top) = self.tlas.as_mut().filter(|top| top.placeable()) {
            for &slot in slots.iter().filter(|&&slot| slot != u32::MAX) {
                top.leave_to_shader(slot as usize);
            }
        }
        self.world.bind_ray_slots(id, slots)
    }

    /// The same for copies alone that have come to a batch or left it.
    pub(crate) fn rebind_world_slots(&mut self, id: crate::world::PrimitiveId, changed: &[(u32, u32)]) -> bool {
        let came = || changed.iter().map(|&(_, slot)| slot as usize).filter(|&slot| slot != u32::MAX as usize);
        if came().any(|slot| !matches!(self.slots.get(slot), Some(Some(_)))) {
            return false;
        }
        if let Some(top) = self.tlas.as_mut().filter(|top| top.placeable()) {
            came().for_each(|slot| top.leave_to_shader(slot));
        }
        self.world.rebind_ray_slots(id, changed)
    }

    pub(crate) fn binding(&self) -> Result<wgpu::BindingResource<'_>, String> {
        let tlas = self
            .tlas
            .as_ref()
            .ok_or("build the ray scene before binding it")?;
        Ok(tlas.as_binding())
    }
}

pub(crate) fn validate_len(words: usize) -> Result<(), String> {
    if words == 0 || words > STRIDE * MAX_INSTANCES || !words.is_multiple_of(STRIDE) {
        return Err("buildRayScene: invalid instance count or stride".into());
    }
    Ok(())
}

struct Mesh {
    parts: Vec<(u32, wgpu::BlasTriangleGeometrySizeDescriptor)>,
    positions: wgpu::Buffer,
    indices: Option<wgpu::Buffer>,
}

impl Mesh {
    fn triangles(&self) -> u64 {
        self.parts.iter().map(|(_, s)| u64::from(s.index_count.unwrap_or(s.vertex_count) / 3)).sum()
    }
}

fn buffer(
    slab: &Slab,
    id: u32,
    usage: wgpu::BufferUsages,
    bytes: u64,
) -> Result<&wgpu::Buffer, String> {
    let b = slab.buffer(id)?;
    if b.destroyed
        || b.map != MapState::Unmapped
        || b.size < bytes
        || !b.usage.contains(usage | wgpu::BufferUsages::BLAS_INPUT)
    {
        return Err(format!("buildRayScene: invalid {usage:?} buffer {id}"));
    }
    Ok(&b.buf)
}

fn geometry_size(
    [_, vertices, _, idx, count, width, _]: Buffers,
) -> Result<wgpu::BlasTriangleGeometrySizeDescriptor, String> {
    let format = match (idx, count, width) {
        (0, 0, 0) if vertices.is_multiple_of(3) => None,
        (1.., 3.., 2) if count.is_multiple_of(3) => Some(wgpu::IndexFormat::Uint16),
        (1.., 3.., 4) if count.is_multiple_of(3) => Some(wgpu::IndexFormat::Uint32),
        _ => {
            return Err(
                "buildRayScene: expected a triangle list with optional u16/u32 indices".into(),
            );
        }
    };
    if vertices < 3 {
        return Err("buildRayScene: missing vertices".into());
    }
    Ok(wgpu::BlasTriangleGeometrySizeDescriptor {
        vertex_format: wgpu::VertexFormat::Float32x3,
        vertex_count: vertices,
        index_format: format,
        index_count: format.map(|_| count),
        flags: wgpu::AccelerationStructureGeometryFlags::OPAQUE,
    })
}

fn part_sizes(
    key: &Geometry,
    max_parts: u32,
    max_triangles: u32,
) -> Result<Vec<(u32, wgpu::BlasTriangleGeometrySizeDescriptor)>, String> {
    let full = geometry_size(key.buffers)?;
    let total = full.index_count.unwrap_or(full.vertex_count);
    let default = [[0, total, 0]];
    let sections = key.sections.as_deref().unwrap_or(&default);
    if sections.is_empty() || sections.len() > max_parts as usize {
        return Err("buildRayScene: invalid BLAS section count".into());
    }
    let mut triangles = 0u64;
    let mut parts = Vec::with_capacity(sections.len());
    for &[start, count, candidate] in sections {
        if count == 0
            || !count.is_multiple_of(3)
            || start > total
            || count > total - start
            || candidate > 1
        {
            return Err("buildRayScene: invalid BLAS section".into());
        }
        triangles += u64::from(count / 3);
        if triangles > u64::from(max_triangles) {
            return Err("buildRayScene: mesh exceeds BLAS primitive limit".into());
        }
        let mut size = full.clone();
        if size.index_format.is_some() {
            size.index_count = Some(count);
        } else {
            size.vertex_count = count;
        }
        if candidate != 0 {
            size.flags = wgpu::AccelerationStructureGeometryFlags::empty();
        }
        parts.push((start, size));
    }
    Ok(parts)
}

fn validate_mesh_buffers(slab: &Slab, key: &Geometry) -> Result<(), String> {
    let [pos, vertices, _, idx, count, width, _] = key.buffers;
    buffer(
        slab,
        pos,
        wgpu::BufferUsages::VERTEX,
        u64::from(vertices) * 12,
    )?;
    if idx != 0 {
        buffer(
            slab,
            idx,
            wgpu::BufferUsages::INDEX,
            u64::from(count) * u64::from(width),
        )?;
    }
    Ok(())
}

fn mesh(slab: &Slab, key: &Geometry, max_parts: u32, max_triangles: u32) -> Result<Mesh, String> {
    let [pos, vertices, _, idx, count, width, _] = key.buffers;
    let parts = part_sizes(key, max_parts, max_triangles)?;
    Ok(Mesh {
        positions: buffer(
            slab,
            pos,
            wgpu::BufferUsages::VERTEX,
            u64::from(vertices) * 12,
        )?
        .clone(),
        indices: parts[0]
            .1
            .index_format
            .map(|_| {
                buffer(
                    slab,
                    idx,
                    wgpu::BufferUsages::INDEX,
                    u64::from(count) * u64::from(width),
                )
            })
            .transpose()?
            .cloned(),
        parts,
    })
}

const REMOVE: u32 = 1 << 31;
const REBOUND: u32 = 1 << 30;
// Flag on the sparse slot word. The 8-bit visibility mask stays independent.
const DEFORMING: u32 = 1 << 29;
const POSED: u32 = 1 << 28; // of a deforming mesh

struct Update {
    slot: usize,
    geometry: Option<Geometry>,
    mask: u8,
    faces: Faces,
    transform: [f32; 12],
}

/// The low byte says which rays see an instance. Above it: rays that cull meet one side of its
/// triangles only, and that side is their back.
fn visibility(mask: u32) -> Option<(u8, Faces)> {
    let faces = match mask >> 8 {
        0 => Faces::Both,
        1 => Faces::Front,
        3 => Faces::Back,
        _ => return None,
    };
    Some((mask as u8, faces))
}

fn decode_rows(
    words: &[u32],
    mut detail: &[u32],
    limit: usize,
    seen: &mut HashSet<usize>,
) -> Result<Vec<Update>, String> {
    validate_len(words.len())?;
    // The optional side table describes this transaction only. Resetting a
    // mesh to one full opaque section therefore needs no explicit marker.
    let mut sections = HashMap::new();
    while !detail.is_empty() {
        let &[slot, n, ref tail @ ..] = detail else {
            return Err("buildRayScene: truncated section header".into());
        };
        if n == 0 || n as usize > tail.len() / 3 || sections.len() >= words.len() / STRIDE {
            return Err("buildRayScene: invalid section length".into());
        }
        let (ranges, rest) = tail.split_at(n as usize * 3);
        if sections
            .insert(
                slot as usize,
                std::sync::Arc::from(ranges.as_chunks::<3>().0),
            )
            .is_some()
        {
            return Err("buildRayScene: repeated section list".into());
        }
        detail = rest;
    }
    seen.reserve(words.len() / STRIDE);
    let updates = words
        .chunks_exact(STRIDE)
        .map(|row| {
            let slot = (row[0] & !(REMOVE | DEFORMING | POSED)) as usize;
            let edit = row[0] & (REMOVE | DEFORMING | POSED);
            if !matches!(edit, 0 | REMOVE | DEFORMING) && edit != DEFORMING | POSED || slot >= limit || !seen.insert(slot) {
                return Err("buildRayScene: invalid or repeated slot".into());
            }
            let geometry = (row[0] & REMOVE == 0).then(|| Geometry {
                buffers: row[1..8].try_into().unwrap(),
                deforming: row[0] & DEFORMING != 0,
                posed: row[0] & POSED != 0,
                sections: sections.remove(&slot),
            });
            let transform: [f32; 12] = std::array::from_fn(|i| f32::from_bits(row[9 + i]));
            let Some((mask, faces)) = visibility(row[8]).filter(|_| transform.iter().all(|v| v.is_finite())) else {
                return Err("buildRayScene: invalid mask or transform".into());
            };
            Ok(Update {
                slot,
                geometry,
                transform,
                mask,
                faces,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    if !sections.is_empty() {
        return Err("buildRayScene: section without matching instance".into());
    }
    Ok(updates)
}

// A batch references only last frame's live slots. Read poses directly
// from the retained pool and preserve the exact BLAS section layout. Both
// sources enter the same validation pass before any GPU or slot mutation.
fn transaction(
    scene: &Scene,
    words: &[u32],
    sections: &[u32],
    batches: &[u32],
    limit: usize,
) -> Result<Vec<Update>, String> {
    let mut seen = HashSet::new();
    let mut updates = if words.is_empty() && !batches.is_empty() && sections.is_empty() {
        Vec::new()
    } else {
        decode_rows(words, sections, limit, &mut seen)?
    };
    for &id in batches {
        let id = crate::world::PrimitiveId(id);
        if scene.world.placed_batch(id).is_some() {
            continue; // the GPU has its poses
        }
        let batch = scene
            .world
            .ray_batch(id)
            .ok_or("buildRayScene: stale or empty retained batch")?;
        if batch.moved.len() > limit.saturating_sub(updates.len()) {
            return Err("buildRayScene: too many retained instances".into());
        }
        let m = batch.mesh;
        let buffers = [m.pos_buf, m.vertex_count, 0, m.idx_buf, m.idx_count, m.idx_width as u32, 0];
        let (mask, faces) = visibility(batch.mask.into()).ok_or("buildRayScene: invalid retained mask")?;
        seen.reserve(batch.moved.len());
        updates.reserve(batch.moved.len());
        for &local in batch.moved {
            let slot = batch.slots[local as usize] as usize;
            let transform = batch.records[local as usize].world_3x4;
            if slot >= limit || !seen.insert(slot) || !transform.iter().all(|v| v.is_finite()) {
                return Err("buildRayScene: invalid or repeated retained slot".into());
            }
            let mut key = scene
                .slots
                .get(slot)
                .and_then(Option::as_ref)
                .filter(|key| !key.deforming && key.buffers == buffers)
                .ok_or("buildRayScene: retained geometry mismatch")?
                .clone();
            // These copies have only moved. The parts of one geometry can differ in the versions they were built from.
            let built = scene.geometries.get(&key).and_then(|entry| entry.revisions);
            [key.buffers[2], key.buffers[6]] = built.unwrap_or([m.pos_rev, m.idx_rev]);
            updates.push(Update {
                slot,
                geometry: Some(key),
                mask,
                faces,
                transform,
            });
        }
    }
    Ok(updates)
}

#[derive(Default)]
pub(crate) struct BuildStats {
    pub retained_updates: usize,
    // Keep the legacy count (all BLAS commands) and rebind bit intact.
    pub commands: u32,
    pub refits: usize,
    pub quality_rebuilds: usize,
    pub live: usize,
}

/// The resource table and pending writes belong to WebGPU. Resolve the
/// complete transaction before touching a slot, then borrow the same frame
/// encoder as the next dispatch.
pub(crate) fn build(
    g: impl AsRef<Gpu>,
    st: &mut State,
    id: u32,
    words: Vec<u32>,
    sections: Vec<u32>,
    batches: Vec<u32>,
) -> Result<BuildStats, String> {
    let g = g.as_ref();
    ask_sizes(g, st, id);
    let limit = MAX_INSTANCES.min(g.capabilities.max_instances as usize);
    let max_parts = g.device.limits().max_blas_geometry_count;
    let Some(Res::RayScene(old)) = st.slab.get(id) else {
        return Err("buildRayScene: invalid scene".into());
    };
    let mut updates = transaction(old, &words, &sections, &batches, limit)?;
    let retained_updates = updates.len() - words.len() / STRIDE + old.world.placed().moved(None);
    let mut inputs: BTreeMap<Geometry, (Option<Mesh>, [u32; 2])> = BTreeMap::new();
    let mut required = 0;
    for change in &mut updates {
        if let Some(key) = &mut change.geometry {
            required = required.max(change.slot + 1);
            let revisions = key.take_revisions();
            match inputs.entry(key.clone()) {
                std::collections::btree_map::Entry::Vacant(entry) => {
                    // Transform/mask-only updates for an already-built geometry at the
                    // same revisions only need buffer liveness validation — skip `mesh()`
                    // to avoid `part_sizes` Vec allocation and `wgpu::Buffer` Arc clones.
                    let unchanged = old
                        .geometries
                        .get(key)
                        .is_some_and(|g_entry| g_entry.revisions == Some(revisions));
                    let data = if unchanged {
                        // A static structure keeps nothing of its input, which the page may have destroyed since.
                        if key.deforming {
                            validate_mesh_buffers(&st.slab, key)?;
                        }
                        None
                    } else {
                        Some(mesh(&st.slab, key, max_parts, g.capabilities.max_primitives)?)
                    };
                    entry.insert((data, revisions));
                }
                std::collections::btree_map::Entry::Occupied(entry) => {
                    if entry.get().1 != revisions {
                        return Err("buildRayScene: inconsistent versions for a shared mesh".into());
                    }
                }
            }
        } else if !matches!(old.slots.get(change.slot), Some(Some(_))) {
            return Err("buildRayScene: removing an absent instance".into());
        }
    }

    // Batched builds read geometry the page wrote or computed earlier in the frame, so everything
    // queued so far goes out first.
    let batched = SCRATCH_BUDGET.is_some() && {
        let Some(Res::RayScene(scene)) = st.slab.get(id) else { unreachable!() };
        let added: u64 = inputs
            .iter()
            .filter(|(key, _)| !scene.geometries.contains_key(*key))
            .filter_map(|(_, (m, _))| m.as_ref().map(Mesh::triangles))
            .sum();
        added > BATCH_TRIANGLES
    };
    // Never borrow the JS resource table across the writes. The handles in
    // inputs are clones of wgpu handles, not copies of the underlying data.
    if batched {
        crate::flush_writes_now(st, g);
    } else {
        before_build(g, st);
    }
    let Some(Res::RayScene(scene)) = st.slab.get_mut(id) else {
        unreachable!()
    };
    let mut pending = Vec::new();
    // Their instances are to refer to another structure.
    let mut edited = scene.pack(&g.queue);
    for (key, (input, revisions)) in inputs {
        let Some(input) = input else {
            continue;
        };
        let entry = scene.geometries.entry(key.clone()).or_insert_with(|| {
            let usage = if key.deforming {
                scene.policy.deforming()
            } else if input.positions.usage().contains(wgpu::BufferUsages::STORAGE) {
                MeshUsage::Dynamic
            } else if batched || (PACKS && input.triangles() >= PACKED_TRIANGLES) {
                MeshUsage::Compactable // (`prebuild` waits for it anyway)
            } else {
                MeshUsage::Static
            };
            GeometryEntry {
                blas: TriangleMesh::new(&g.device, input.parts.clone(), usage),
                revisions: None,
                references: 0,
                updates: 0,
            }
        });
        if let Some(mut mode) = entry.blas.plan(entry.revisions.replace(revisions), revisions) {
            if entry.blas.compacted() {
                // Its compact copy has no room for another build.
                entry.blas.prepare_edit(&g.device);
                edited.insert(key.clone());
                mode = BuildMode::Build;
            }
            pending.push((key, input, mode));
        }
    }
    // Before anything is placed: packing replaces the structures it has built.
    let (mut prebuilt, mut refits) = (0, 0);
    if let (true, Some(budget)) = (batched, SCRATCH_BUDGET) {
        (prebuilt, refits) = prebuild(g, &mut scene.geometries, &mut pending, budget);
    }
    let capacity = required.max(1).next_power_of_two().min(limit) as u32;
    let rebound = match scene.tlas.as_mut() {
        Some(top) => top.grow(&g.device, capacity),
        None => {
            let make = if can_place(&g.device) { RayScene::new_placeable } else { RayScene::new };
            scene.tlas = Some(make(&g.device, capacity, wgpu::AccelerationStructureFlags::PREFER_FAST_TRACE));
            true
        }
    };
    let top = scene.tlas.as_mut().unwrap();
    scene.slots.resize(top.capacity(), None);
    if !edited.is_empty() {
        for (slot, key) in scene.slots.iter().enumerate() {
            if let Some(key) = key.as_ref().filter(|key| edited.contains(*key)) {
                top.rebind(slot, scene.geometries[key].blas.handle());
            }
        }
    }
    let mut retired = Vec::new();
    for Update {
        slot,
        geometry,
        mask,
        faces,
        transform,
    } in updates
    {
        let old = std::mem::replace(&mut scene.slots[slot], geometry.clone());
        if old == geometry {
            top.update(slot, transform, Some(mask));
            top.show(slot, faces);
            continue;
        }
        if let Some(key) = old {
            let entry = scene.geometries.get_mut(&key).unwrap();
            entry.references -= 1;
            if entry.references == 0 {
                retired.push(key);
            }
        }
        if let Some(key) = geometry {
            let entry = scene.geometries.get_mut(&key).unwrap();
            entry.references += 1;
            top.place(slot, entry.blas.handle(), transform, slot as u32, mask, faces);
        } else {
            top.remove(slot);
        }
    }
    // An instance can move between slots within the same transaction.
    for key in retired {
        if scene.geometries[&key].references == 0 {
            scene.geometries.remove(&key);
        }
    }
    if scene.geometries.is_empty() {
        scene.tlas = None;
        scene.slots.clear();
        return Ok(BuildStats { commands: REBOUND, ..BuildStats::default() });
    }
    let ages: Vec<_> = pending
        .iter()
        .map(|(key, m, mode)| {
            let entry = scene.geometries.get_mut(key).unwrap();
            entry.updates = if *mode == BuildMode::Update { entry.updates + 1 } else { 0 };
            (entry.updates, if key.posed { refresh::POSES } else { refresh::UPDATES }, m.triangles())
        })
        .collect();
    let due = refresh::due(&ages);
    for &i in &due {
        let (key, _, mode) = &mut pending[i];
        *mode = BuildMode::Build;
        scene.geometries.get_mut(key).unwrap().updates = 0;
    }
    let encoder = frame_encoder(&mut st.frame, g);
    if scene.world.placed().moved(None) > 0 && let Some(instances) = top.instances(encoder) {
        let placing = scene.placing.get_or_insert_with(|| placing::Placing::new(&g.device));
        let (world, writes) = (&scene.world, &mut st.writes);
        let mut place = |encoder: &mut _| placing.place(placing::Recorder { device: &g.device, writes, encoder }, world, instances);
        match st.timer.as_mut() {
            Some(timer) => timer.encoder_interval(encoder, "placing", place),
            None => place(encoder),
        }
    }
    let builds: Vec<_> = pending
        .iter()
        .map(|(key, m, mode)| {
            refits += usize::from(*mode == BuildMode::Update);
            let entry = scene.geometries[key].blas.entry(TriangleBuffers {
                vertices: &m.positions,
                first_vertex: 0,
                vertex_stride: 12,
                indices: m.indices.as_ref(),
                first_index: 0,
            });
            (entry, *mode)
        })
        .collect();
    if PACKS {
        for (key, ..) in &pending {
            if scene.geometries[key].blas.compactable() {
                // Building it anew takes back what was asked.
                scene.packing.asked.retain(|k| k != key);
                scene.packing.built.push(key.clone());
            }
        }
    }
    let encode = |enc: &mut wgpu::CommandEncoder| {
        top.encode_with_modes(enc, builds.iter().map(|(entry, mode)| (entry, *mode)), BuildMode::Build)
    };
    if let Some(timer) = st.timer.as_mut() {
        // A diagnostic run may separate the timestamps. Production keeps
        // the two levels together, including the Metal ordering constraint.
        if scene.split_timings && timer.profiling_encoder() && !builds.is_empty() {
            if rebound || !scene.reported_sizes {
                let mut bytes = 0;
                let mut build = 0;
                let mut update = 0;
                for entry in scene.geometries.values() {
                    if let Some(s) = entry.blas.handle().build_sizes() {
                        bytes += s.acceleration_structure_size;
                        build += s.build_scratch_size;
                        if entry.blas.position_mode() == BuildMode::Update {
                            update += s.update_scratch_size;
                        }
                    }
                }
                let s = top.handle().build_sizes().unwrap_or_default();
                eprintln!("[rt-sizes] {}", serde_json::json!({
                    "blas": bytes, "blasBuildScratch": build, "blasUpdateScratch": update,
                    "tlas": s.acceleration_structure_size, "tlasBuildScratch": s.build_scratch_size,
                }));
                scene.reported_sizes = true;
            }
            timer.encoder_interval(encoder, "blas", |enc| {
                enc.build_acceleration_structures_with_modes(
                    builds.iter().map(|(entry, mode)| (entry, *mode)), [],
                );
            });
            timer.encoder_interval(encoder, "tlas", |enc| top.encode_with_modes(enc, [], BuildMode::Build));
        } else {
            let kind = if builds.is_empty() { "tlas" } else { "blas+tlas" };
            timer.encoder_interval(encoder, kind, encode);
        }
    } else {
        encode(encoder);
    }
    scene.rebuilt = true;
    Ok(BuildStats {
        retained_updates,
        commands: (prebuilt + builds.len()) as u32 | if rebound { REBOUND } else { 0 },
        refits,
        quality_rebuilds: due.len(),
        live: scene.geometries.len(),
    })
}

/// Whether the GPU can place copies by itself.
pub(crate) fn can_place(device: &wgpu::Device) -> bool {
    InstanceLayout::of(device).is_some() && std::env::var("THREERT_RT_PLACING").as_deref() != Ok("0")
}

/// Writes how far the copies came that the GPU places. `rows` has pairs of a batch and its first row in `movement`.
/// `movers`, unless it is 0, says of each instance which row it has while it moves.
pub(crate) fn follow(g: impl AsRef<Gpu>, st: &mut State, id: u32, movement: u32, movers: u32, rows: &[u32]) -> Result<(), String> {
    let g = g.as_ref();
    let ours = |id| {
        let to = st.slab.buffer(id)?;
        if to.destroyed || to.map != MapState::Unmapped || !to.usage.contains(wgpu::BufferUsages::STORAGE) {
            return Err("writeMotion: the buffer is unavailable".to_string());
        }
        Ok(to.buf.clone())
    };
    let movement = ours(movement)?;
    let movers = if movers == 0 { None } else { Some(ours(movers)?) };
    before_build(g, st);
    let Some(Res::RayScene(scene)) = st.slab.get_mut(id) else {
        return Err("writeMotion: invalid scene".into());
    };
    let (pairs, []) = rows.as_chunks::<2>() else { return Err("writeMotion: incomplete rows".into()) };
    if pairs.iter().any(|&[id, row]| (u64::from(row) + u64::from(scene.world.instance_count(crate::world::PrimitiveId(id)))) * 64 > movement.size()) {
        return Err("writeMotion: rows outside of the buffer".into());
    }
    let placing = scene.placing.get_or_insert_with(|| placing::Placing::new(&g.device));
    let (encoder, writes, world) = (frame_encoder(&mut st.frame, g), &mut st.writes, &scene.world);
    let mut follow = |encoder: &mut _| placing.follow(placing::Recorder { device: &g.device, writes, encoder }, world, pairs, &movement, movers.as_ref());
    match st.timer.as_mut() {
        Some(timer) => timer.encoder_interval(encoder, "motion", follow),
        None => follow(encoder),
    }
    Ok(())
}

/// Asks what the structures of the last transaction need, now that their builds have been submitted.
fn ask_sizes(g: &Gpu, st: &mut State, id: u32) {
    let Some(Res::RayScene(scene)) = st.slab.get_mut(id) else { return };
    if scene.packing.built.is_empty() {
        return;
    }
    let mut built = std::mem::take(&mut scene.packing.built);
    built.retain(|key| scene.geometries.get(key).is_some_and(|e| e.blas.compactable()));
    let structures: Vec<_> = built.iter().map(|key| scene.geometries[key].blas.handle().clone()).collect();
    scene.packing.asked.extend(built);
    crate::replay::after_submit(st, g, move |_, _| {
        for blas in &structures {
            blas.prepare_compaction_async(|_| {});
        }
    });
}

/// Build scratch is allocated for every BLAS of a build call at once and released only when the
/// GPU is done with that submission. Android drivers ask for a lot of it (Adreno 740: 512 bytes per
/// triangle, four times the BLAS), so a large scene built in one call (EdinburghRT: 5.1 M
/// triangles, 2.6 GB of scratch) exhausts a handheld's memory and takes Android down with it. There,
/// new BLASes go out in batches of bounded scratch. Other platforms keep a single build per frame.
const SCRATCH_BUDGET: Option<u64> = if cfg!(target_os = "android") { Some(256 << 20) } else { None };
/// Transactions adding fewer triangles than this keep the single build in the frame's encoder.
const BATCH_TRIANGLES: u64 = 256 * 1024;

type Build = (Geometry, Mesh, BuildMode);

/// Build static meshes of `pending` in scratch-bounded batches, each in a submission of its own
/// and waited for so its scratch is freed before the next is allocated. Those which allow it are then
/// copied into structures of the size they turned out to need, about half of what a build must reserve.
/// Deforming meshes and the TLAS stay in the frame's encoder. Returns
/// the number of BLASes built here and how many of them were refits.
fn prebuild(g: &Gpu, geometries: &mut HashMap<Geometry, GeometryEntry>, pending: &mut Vec<Build>, budget: u64) -> (usize, usize) {
    let (mut built, mut refits, mut packed) = (0, 0, false);
    let sizes: Vec<u64> = pending
        .iter()
        .map(|(key, _, mode)| {
            geometries[key].blas.handle().build_sizes().map_or(0, |s| {
                if *mode == BuildMode::Update { s.update_scratch_size } else { s.build_scratch_size }
            })
        })
        .collect();
    let mut submit = |batch: &mut Vec<Build>| {
        if batch.is_empty() {
            return;
        }
        let entries: Vec<_> = batch
            .iter()
            .map(|(key, m, mode)| {
                let entry = geometries[key].blas.entry(TriangleBuffers {
                    vertices: &m.positions,
                    first_vertex: 0,
                    vertex_stride: 12,
                    indices: m.indices.as_ref(),
                    first_index: 0,
                });
                (entry, *mode)
            })
            .collect();
        let mut enc = g.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("blas batch") });
        enc.build_acceleration_structures_with_modes(entries.iter().map(|(entry, mode)| (entry, *mode)), []);
        drop(entries);
        g.queue.submit([enc.finish()]);
        built += batch.len();
        refits += batch.iter().filter(|(_, _, mode)| *mode == BuildMode::Update).count();
        let compactable: Vec<_> = batch.drain(..).map(|(key, ..)| key).filter(|key| geometries[key].blas.compactable()).collect();
        for key in &compactable {
            geometries[key].blas.handle().prepare_compaction_async(|_| {});
        }
        let _ = g.device.poll(wgpu::PollType::wait_indefinitely());
        for key in &compactable {
            let m = &mut geometries.get_mut(key).unwrap().blas;
            packed |= m.compact_if_ready(&g.queue);
        }
    };
    let (mut kept, mut batch, mut size) = (Vec::new(), Vec::new(), 0);
    for (item, scratch) in std::mem::take(pending).into_iter().zip(sizes) {
        if item.0.deforming {
            kept.push(item);
            continue;
        }
        if size + scratch > budget {
            submit(&mut batch);
            size = 0;
        }
        size += scratch;
        batch.push(item);
    }
    submit(&mut batch);
    if packed {
        // The copies go with the queue's next submission and must be done before a TLAS refers to them.
        g.queue.submit([]);
        let _ = g.device.poll(wgpu::PollType::wait_indefinitely());
    }
    *pending = kept;
    (built, refits)
}

pub(crate) fn before_build(g: &Gpu, st: &mut State) {
    if !st.writes.ops.is_empty() {
        let mut frame = st.frame.take();
        encode_writes(st, g, frame_encoder(&mut frame, g));
        st.frame = frame;
    }
}

#[cfg(test)]
#[path = "ray_test.rs"]
mod gpu_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(words: &[u32], detail: &[u32], limit: usize) -> Result<Vec<Update>, String> {
        decode_rows(words, detail, limit, &mut HashSet::new())
    }

    #[test]
    fn the_transaction_leaves_a_placed_batch_to_the_gpu() {
        use crate::world::{IDENTITY_4X4, SYNC_PLACE, placed::tests::{COUNT, Wood, poses}};
        let here = IDENTITY_4X4.map(f64::from);
        let mut wood = Wood::new(&here, &poses(0., 5.));
        wood.frame(SYNC_PLACE, &here, &poses(1., 5.), None);
        let id = wood.id.0;
        let mut scene = Scene { world: wood.world, ..Default::default() };
        let all = |scene: &Scene, words: &[u32]| transaction(scene, words, &[], &[id], 2 * COUNT).map(|updates| updates.len());
        assert_eq!(all(&scene, &[]), Ok(0));
        // One of its copies goes in the same frame.
        let mut row = [0; STRIDE];
        row[0] = REMOVE | 4;
        assert_eq!(all(&scene, &row), Ok(1));
        // It was not brought up to date.
        scene.world.begin_frame();
        assert!(all(&scene, &[]).is_err());
    }

    #[test]
    fn retained_transforms_share_the_sparse_transaction_and_preserve_sections() {
        use crate::world::{self, IDENTITY_4X4, RAY_BATCH_MOVED, RAY_BATCH_READY, SYNC_RAY_BATCH};
        let mut scene = Scene::default();
        let mesh = scene.world.insert_mesh(world::tests::unit_mesh()).unwrap();
        let material = scene
            .world
            .insert_material(world::tests::std_material())
            .unwrap();
        let id = scene
            .world
            .insert_primitive(world::PrimitiveDesc {
                object_id: 1,
                flags: world::PrimFlags::VISIBLE,
                layers: 1,
                rt_mask: 0x181,
                mesh,
                material,
                group_order: 0.0,
                render_order: 0.0,
                instance_count: 3,
                local_cull_sphere: None,
            })
            .unwrap();
        let key = Geometry {
            buffers: [1, 3, 0, 0, 0, 0, 0],
            deforming: false,
            posed: false,
            sections: Some(std::sync::Arc::from([[0, 3, 1]])),
        };
        scene.slots = vec![None, Some(key.clone()), None, Some(key.clone())];
        let sync = |scene: &mut Scene, tx: f32, singular: bool, color: f32| {
            scene.world.begin_frame();
            let mut local = IDENTITY_4X4.map(f32::to_bits).repeat(3);
            local[16] = 0;
            local[32] = if singular { 0 } else { 1f32.to_bits() };
            local[32 + 12] = tx.to_bits();
            scene
                .world
                .sync_primitive_transforms_packed(
                    id,
                    SYNC_RAY_BATCH,
                    &IDENTITY_4X4.map(f64::from),
                    Some(&local),
                    Some(&[color.to_bits(); 9]),
                    &mut [0; 3 * world::WORLD_SYNC_STRIDE],
                )
                .unwrap()
        };
        assert_eq!(sync(&mut scene, 0., false, 1.), 3);
        scene.world.commit_ray_frame();
        assert!(scene.bind_world_slots(id, vec![3, u32::MAX, 1]));
        assert_eq!(
            sync(&mut scene, 4., false, 1.),
            RAY_BATCH_READY | RAY_BATCH_MOVED | 1
        );

        let ids = [id.0];
        let mut row = [0; STRIDE];
        row[0] = REMOVE | 1;
        assert!(transaction(&scene, &row, &[], &ids, 4).is_err());
        assert!(transaction(&scene, &[], &[], &[id.0, id.0], 4).is_err());
        assert!(transaction(&scene, &[], &[], &ids, 1).is_err());
        assert!(transaction(&scene, &[], &[0], &ids, 4).is_err());
        assert!(transaction(&scene, &[], &[], &[id.0 + 1], 4).is_err());
        // Rejection did not consume the motion or touch the old scene.
        row[0] = REMOVE | 3;
        let mixed = transaction(&scene, &row, &[], &ids, 4).unwrap();
        assert_eq!(mixed.len(), 2);
        assert!(mixed[0].geometry.is_none());
        let direct = transaction(&scene, &[], &[], &ids, 4).unwrap();
        assert_eq!(direct.len(), 1);
        for update in [&direct[0], &mixed[1]] {
            assert_eq!(update.slot, 1);
            assert_eq!((update.mask, update.faces), (0x81, Faces::Front));
            assert_eq!(update.transform[3], 4.);
            let geometry = update.geometry.as_ref().unwrap();
            assert_eq!(geometry.buffers[2], 1);
            assert_eq!(geometry.sections, key.sections);
        }
        scene.slots[1] = None;
        assert!(transaction(&scene, &[], &[], &ids, 4).is_err());
        scene.slots[1] = Some(Geometry {
            buffers: [99, 3, 0, 0, 0, 0, 0],
            ..key
        });
        assert!(transaction(&scene, &[], &[], &ids, 4).is_err());

        scene.world.commit_ray_frame();
        assert!(transaction(&scene, &[], &[], &ids, 4).is_err());
        // Stopping, tint edits, and clean poses need no TLAS update.
        assert_eq!(sync(&mut scene, 4., false, 1.), RAY_BATCH_READY | 1);
        assert!(scene.world.ray_batch(id).is_none());
        scene.world.commit_ray_frame();
        assert_eq!(sync(&mut scene, 4., false, 0.), RAY_BATCH_READY | 3);
        scene.world.commit_ray_frame();
        assert_eq!(sync(&mut scene, 4., false, 0.), RAY_BATCH_READY);
        scene.world.commit_ray_frame();
        assert_eq!(sync(&mut scene, 4., true, 0.), 1);
        assert!(scene.world.ray_batch(id).is_none());
        // Abandon the gather. Even a matching pose now needs the normal path.
        assert_eq!(sync(&mut scene, 5., false, 0.), 1);
        assert!(scene.world.ray_batch(id).is_none());
    }

    #[test]
    fn scene_requires_complete_instances_and_build_before_binding() {
        assert!(validate_len(0).is_err());
        assert!(validate_len(STRIDE + 1).is_err());
        assert!(validate_len(STRIDE * MAX_INSTANCES).is_ok());
        assert!(validate_len(STRIDE * (MAX_INSTANCES + 1)).is_err());
        assert!(Scene::default().binding().is_err());
    }

    #[test]
    fn vertex_edits_keep_the_mesh_allocation_and_layout_identity() {
        let mut a = Geometry { buffers: [13, 6, 3, 15, 12, 4, 7], deforming: true, posed: false, sections: None };
        let mut b = Geometry { buffers: [13, 6, 9, 15, 12, 4, 8], deforming: true, posed: false, sections: None };
        assert_eq!(a.take_revisions(), [3, 7]);
        assert_eq!(b.take_revisions(), [9, 8]);
        assert_eq!(a, b);
        b.sections = Some(std::sync::Arc::from([[0, 6, 0]]));
        assert_ne!(a, b);
    }

    #[test]
    fn sparse_edits_preserve_slot_mask_geometry_and_row_major_transform() {
        let mut words = [0; STRIDE * 2];
        words[0] = 45 | DEFORMING | POSED;
        let key = [13, 6, 3, 15, 12, 4, 7];
        words[1..8].copy_from_slice(&key);
        words[8] = 0x81;
        let transform: [f32; 12] = [1., 0., 0., 4., 0., 0., 1., -5., 0., -1., 0., 6.];
        words[9..STRIDE].copy_from_slice(&transform.map(f32::to_bits));
        words[STRIDE] = REMOVE | 4;
        let edits = decode(&words, &[], 46).unwrap();
        assert_eq!(edits[0].slot, 45);
        assert_eq!(edits[0].mask, 0x81);
        assert_eq!(
            edits[0].geometry,
            Some(Geometry {
                buffers: key,
                deforming: true,
                posed: true,
                sections: None
            })
        );
        assert_eq!(edits[0].transform, transform);
        assert_eq!(edits[1].slot, 4);
        assert_eq!(edits[1].geometry, None);
        assert_eq!(edits[0].faces, Faces::Both);
        for (word, faces) in [(0x181, Some(Faces::Front)), (0x381, Some(Faces::Back)), (0x281, None), (0x481, None)] {
            words[8] = word;
            let edit = decode(&words, &[], 46).ok().map(|edits| (edits[0].mask, edits[0].faces));
            assert_eq!(edit, faces.map(|f| (0x81, f)));
        }
    }

    #[test]
    fn rejects_an_entire_edit_batch_for_one_invalid_operation() {
        let mut words = [0; STRIDE * 2];
        words[0] = 1;
        for slot in [1, REMOVE | 1, 10, REMOVE | 10, REBOUND, DEFORMING | REMOVE | 9, POSED | 9] {
            words[STRIDE] = slot;
            assert!(decode(&words, &[], 10).is_err());
        }
        words[STRIDE] = 9;
        words[STRIDE + 8] = 0x200;
        assert!(decode(&words, &[], 10).is_err());
        words[STRIDE + 8] = 255;
        for bad in [f32::INFINITY, f32::NEG_INFINITY, f32::NAN] {
            words[STRIDE * 2 - 1] = bad.to_bits();
            assert!(decode(&words, &[], 10).is_err());
        }
        words[STRIDE * 2 - 1] = 1_f32.to_bits();
        assert!(decode(&words, &[], 10).is_ok());
    }

    #[test]
    fn sections_borrow_vertices_and_control_candidate_status() {
        let mut words = [0; STRIDE];
        words[0] = 6;
        words[1..8].copy_from_slice(&[1, 9, 0, 2, 12, 2, 0]);
        let input = [6, 2, 3, 6, 0, 9, 3, 1];
        let edits = decode(&words, &input, 7).unwrap();
        let key = edits[0].geometry.as_ref().unwrap();
        let sizes = part_sizes(key, 2, 3).unwrap();
        assert_eq!((sizes[0].0, sizes[0].1.index_count), (3, Some(6)));
        assert_eq!(sizes[1].1.vertex_count, 9);
        assert_eq!(
            sizes[0].1.flags,
            wgpu::AccelerationStructureGeometryFlags::OPAQUE
        );
        assert!(sizes[1].1.flags.is_empty());
        assert!(part_sizes(key, 1, 3).is_err());
        assert!(part_sizes(key, 2, 2).is_err());
        words[4..8].fill(0);
        let edits = decode(&words, &[6, 1, 3, 6, 1], 7).unwrap();
        let sizes = part_sizes(edits[0].geometry.as_ref().unwrap(), 1, 2).unwrap();
        assert_eq!((sizes[0].0, sizes[0].1.vertex_count), (3, 6));
        assert_eq!(sizes[0].1.index_count, None);
        for invalid in [[3, 0, 0], [0, 4, 0], [7, 3, 1], [0, 6, 2], [u32::MAX, 3, 0]] {
            let [a, b, c] = invalid;
            let updates = decode(&words, &[6, 1, a, b, c], 7).unwrap();
            assert!(part_sizes(updates[0].geometry.as_ref().unwrap(), 2, 10).is_err());
        }
        for data in [
            &[6][..],
            &[6, 0],
            &[6, u32::MAX],
            &[6, 1, 3, 6],
            &[5, 1, 0, 3, 0],
        ] {
            assert!(decode(&words, data, 7).is_err());
        }
        words[0] |= REMOVE;
        assert!(decode(&words, &input, 7).is_err());
    }

    #[test]
    fn only_complete_triangle_lists_and_matching_indices() {
        assert!(geometry_size([1, 0, 0, 0, 0, 0, 0]).is_err());
        assert!(geometry_size([1, 4, 0, 0, 0, 0, 0]).is_err());
        assert!(
            geometry_size([1, 3, 0, 0, 0, 0, 0])
                .unwrap()
                .index_count
                .is_none()
        );
        assert!(geometry_size([1, 4, 0, 2, 4, 2, 0]).is_err());
        assert!(geometry_size([1, 4, 0, 2, 6, 1, 0]).is_err());
        for (width, format) in [
            (2, wgpu::IndexFormat::Uint16),
            (4, wgpu::IndexFormat::Uint32),
        ] {
            let size = geometry_size([1, 4, 0, 2, 6, width, 0]).unwrap();
            assert_eq!(size.index_format, Some(format));
            assert_eq!(size.index_count, Some(6));
        }
    }

    #[test]
    fn validate_mesh_buffers_checks_liveness_mapping_size_and_usage() {
        let (device, _) = wgpu::Device::noop(&Default::default());
        let mut slab = Slab::default();
        let make = |size: u64, usage: wgpu::BufferUsages, map: MapState, destroyed: bool| {
            let buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: None,
                size,
                usage: wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            Res::Buffer(crate::res::BufferRes {
                buf,
                size,
                usage,
                map,
                map_range: 0..0,
                map_write: false,
                map_token: 0.0,
                destroyed,
                arguments: None,
            })
        };
        let pos_ok = slab.insert(make(
            36,
            wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::BLAS_INPUT,
            MapState::Unmapped,
            false,
        ));
        let idx_ok = slab.insert(make(
            12,
            wgpu::BufferUsages::INDEX | wgpu::BufferUsages::BLAS_INPUT,
            MapState::Unmapped,
            false,
        ));
        let pos_small = slab.insert(make(
            24,
            wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::BLAS_INPUT,
            MapState::Unmapped,
            false,
        ));
        let pos_mapped = slab.insert(make(
            36,
            wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::BLAS_INPUT,
            MapState::Mapped,
            false,
        ));
        let idx_destroyed = slab.insert(make(
            12,
            wgpu::BufferUsages::INDEX | wgpu::BufferUsages::BLAS_INPUT,
            MapState::Unmapped,
            true,
        ));
        let idx_no_blas = slab.insert(make(
            12,
            wgpu::BufferUsages::INDEX,
            MapState::Unmapped,
            false,
        ));

        let geo = |buffers| Geometry {
            buffers,
            deforming: false,
            posed: false,
            sections: None,
        };
        // Unindexed valid
        assert!(validate_mesh_buffers(&slab, &geo([pos_ok, 3, 0, 0, 0, 0, 0])).is_ok());
        // Indexed valid (6 u16 indices = 12 bytes)
        assert!(validate_mesh_buffers(&slab, &geo([pos_ok, 3, 0, idx_ok, 6, 2, 0])).is_ok());
        // Undersized vertex buffer
        assert!(validate_mesh_buffers(&slab, &geo([pos_small, 3, 0, 0, 0, 0, 0])).is_err());
        // Mapped vertex buffer
        assert!(validate_mesh_buffers(&slab, &geo([pos_mapped, 3, 0, 0, 0, 0, 0])).is_err());
        // Destroyed index buffer
        assert!(validate_mesh_buffers(&slab, &geo([pos_ok, 3, 0, idx_destroyed, 6, 2, 0])).is_err());
        // Missing BLAS_INPUT usage on index buffer
        assert!(validate_mesh_buffers(&slab, &geo([pos_ok, 3, 0, idx_no_blas, 6, 2, 0])).is_err());
        // Undersized index buffer (6 u32 indices = 24 > 12 bytes)
        assert!(validate_mesh_buffers(&slab, &geo([pos_ok, 3, 0, idx_ok, 6, 4, 0])).is_err());
    }
}
