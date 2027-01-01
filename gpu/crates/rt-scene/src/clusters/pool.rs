//! The clusters of a pool as rays meet them: each is built once, when it arrives, and in every frame each instance gets a
//! mesh of those that its distance asks for (gather.wgsl, select.wgsl).
//!
//! The instances belong to an ordinary [`RayScene`], with an ordinary mesh that stands in for theirs. Once the scene has
//! been built, `ClusterPool::build` makes those on its list refer to clusters, and builds the top of the scene again.
use super::{CLUSTER_STORAGE, ClusterApi, Part, SCRATCH_ALIGNMENT, Shape, Sizes, To, storage};
use crate::RayScene;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use wgpu::{Buffer, BufferUsages as U, CommandBuffer, CommandEncoder, Device, Queue};

pub const TRIANGLES: u32 = 64;
const CORNERS: u32 = TRIANGLES * 3;
/// So many are gathered and built at a time.
const ROUND: u32 = 4096;
/// Clusters that are taken from the buffers of a page, and what else the host says of one: `details`.
const DETAIL: u64 = 48;
const LEVELS: u64 = 4;
/// Clusters that all meshes of a frame have together.
const MOST: u32 = 1 << 20;
const SEGMENT: u64 = 64 << 20;
const POSITIONS: u64 = (ROUND * CORNERS * 12) as u64;

/// From where the detail of a frame is chosen.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    pub eye: [f32; 3],
    /// Pixels that a metre covers at a metre.
    pub lod_scale: f32,
    /// Pixels that a surface may be off by.
    pub threshold: f32,
    pub orthographic: bool,
}

/// An instance that rays are to meet the clusters of.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Instance {
    pub slot: u32,
    /// Its clusters in the pool.
    pub base: u32,
    pub count: u32,
    /// An error up to this counts as none: there is nothing finer.
    pub finest: f32,
    /// Whoever traces the ray decides about each hit.
    pub cutout: bool,
}

/// What the GPU did in a frame that is some frames ago.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Stats {
    /// Detail is halved so many times, since there was no room for all of it.
    pub level: u32,
    pub clusters: u32,
    /// Without regard to the room.
    pub wanted: u32,
    pub instances: u32,
    /// Bytes in use for clusters, and for meshes of them.
    pub cluster_bytes: u64,
    pub mesh_bytes: u64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Row {
    slot: u32,
    base: u32,
    count: u32,
    first: u32,
    finest: f32,
    mask: u32,
    cutout: u32,
    pad: u32,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct Uniforms {
    eye: [f32; 3],
    lod_scale: f32,
    threshold: f32,
    orthographic: u32,
    instances: u32,
    threads: u32,
    references: [u32; 2],
    room: u32,
    width: u32,
}

fn bytes<T: Copy>(data: &[T]) -> &[u8] {
    // SAFETY: only for the numbers of this file, which have no gaps.
    unsafe { std::slice::from_raw_parts(data.as_ptr().cast(), size_of_val(data)) }
}

/// Free parts of a buffer, in their order.
struct Line(Vec<(u64, u64)>);
impl Line {
    fn take(&mut self, size: u64) -> Option<u64> {
        let (i, _) = self.0.iter().enumerate().filter(|(_, f)| f.1 >= size).min_by_key(|(_, f)| f.1)?;
        let at = self.0[i].0;
        if self.0[i].1 == size {
            self.0.remove(i);
        } else {
            self.0[i] = (at + size, self.0[i].1 - size);
        }
        Some(at)
    }
    fn give(&mut self, at: u64, size: u64) {
        if size == 0 {
            return;
        }
        let i = self.0.partition_point(|f| f.0 < at);
        self.0.insert(i, (at, size));
        if i + 1 < self.0.len() && at + size == self.0[i + 1].0 {
            self.0[i].1 += self.0.remove(i + 1).1;
        }
        if i > 0 && self.0[i - 1].0 + self.0[i - 1].1 == at {
            self.0[i - 1].1 += self.0.remove(i).1;
        }
    }
}

struct Segment {
    buffer: Buffer,
    address: u64,
    line: Line,
}
/// Where the clusters of one build lie. What of it is not needed goes back as soon as the GPU has said how large they are.
struct Block {
    segment: usize,
    at: u64,
    size: u64,
    live: u32,
}

struct Piece {
    first: u32,
    count: u32,
    block: u32,
}

/// A buffer on its way back from the GPU.
struct Reading {
    buffer: Buffer,
    done: Arc<AtomicBool>,
    /// The blocks that it has the sizes of, or none for the numbers of a frame.
    blocks: Vec<u32>,
}

struct Pipelines {
    gather: wgpu::ComputePipeline,
    pack: wgpu::ComputePipeline,
    count: wgpu::ComputePipeline,
    prepare: wgpu::ComputePipeline,
    collect: wgpu::ComputePipeline,
    refer: wgpu::ComputePipeline,
}

/// What the meshes of a frame are made in. All of it is written anew in each.
struct Frame {
    instances: u32,
    room: u32,
    list: Buffer,
    counts: Buffer,
    meshes: Buffer,
    references: Buffer,
    built: Buffer,
    data: Buffer,
    scratch: Buffer,
}

pub struct ClusterPool {
    api: ClusterApi,
    queue: Queue,
    pipelines: Pipelines,
    shape: Shape,
    vertices: Buffer,
    triangles: Buffer,
    clusters: u32,
    /// Bytes that the structures of clusters may take.
    budget: u64,

    wanted: Buffer,
    positions: Buffer,
    corners: Buffer,
    infos: Buffer,
    scratch: Buffer,
    sizes: Buffer,
    /// Where the driver puts the clusters of a round, and where that is.
    draft: Buffer,
    drafts: Buffer,
    targets: Buffer,
    taken: Buffer,
    places: Buffer,
    details: Buffer,
    view: Buffer,
    plan: Buffer,

    segments: Vec<Segment>,
    blocks: HashMap<u32, Block>,
    next: u32,
    /// Of each cluster its block, or 0.
    owner: Vec<u32>,
    pieces: Vec<Piece>,
    /// What is to be written to `details`, and where.
    written: Vec<(u32, Vec<f32>)>,
    reading: Vec<Reading>,
    frame: Option<Frame>,
    top_scratch: Option<Buffer>,
    last: Option<(View, Vec<Instance>)>,
    stats: Stats,
}

fn uniform(device: &Device, size: u64) -> Buffer {
    device.create_buffer(&wgpu::BufferDescriptor { label: Some("clusters"), size, usage: U::UNIFORM | U::COPY_DST, mapped_at_creation: false })
}
fn bind(device: &Device, pass: &mut wgpu::ComputePass<'_>, pipeline: &wgpu::ComputePipeline, entries: &[(u32, &Buffer)]) {
    let entries: Vec<_> = entries.iter().map(|&(binding, b)| wgpu::BindGroupEntry { binding, resource: b.as_entire_binding() }).collect();
    let group = device.create_bind_group(&wgpu::BindGroupDescriptor { label: Some("clusters"), layout: &pipeline.get_bind_group_layout(0), entries: &entries });
    pass.set_pipeline(pipeline);
    pass.set_bind_group(0, &group, &[]);
}
fn upload(device: &Device, encoder: &mut CommandEncoder, to: &Buffer, at: u64, data: &[u8]) {
    use wgpu::util::DeviceExt;
    if !data.is_empty() {
        let from = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("clusters"), contents: data, usage: U::COPY_SRC });
        encoder.copy_buffer_to_buffer(&from, 0, to, at, data.len() as u64);
    }
}
fn encoder(device: &Device) -> CommandEncoder {
    device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("clusters") })
}

/// Has `copy` fill a buffer that comes back once the GPU is done with `e`.
fn read(device: &Device, e: &mut CommandEncoder, size: u64, blocks: Vec<u32>, copy: impl FnOnce(&mut CommandEncoder, &Buffer)) -> Reading {
    let buffer = device.create_buffer(&wgpu::BufferDescriptor { label: Some("clusters"), size, usage: U::MAP_READ | U::COPY_DST, mapped_at_creation: false });
    copy(e, &buffer);
    let done = Arc::new(AtomicBool::new(false));
    let tell = done.clone();
    e.map_buffer_on_submit(&buffer, wgpu::MapMode::Read, .., move |r| tell.store(r.is_ok(), Ordering::Release));
    Reading { buffer, done, blocks }
}

impl ClusterPool {
    /// `vertices`: 32 bytes each, which begin with a position. `triangles`: 192 numbers of vertices for each of `clusters`
    /// clusters, which one that has fewer triangles is filled up to with triangles whose corners are all the same.
    /// `None` where the GPU does not have this, and for a scene that shaders cannot place instances of.
    pub fn new(device: &Device, queue: &Queue, vertices: &Buffer, triangles: &Buffer, clusters: u32, budget: u64) -> Option<Self> {
        let api = ClusterApi::of(device)?;
        let fits = clusters > 0 && clusters <= api.limits.geometry_index && u64::from(clusters) * u64::from(CORNERS) * 4 <= triangles.size();
        if !fits || !vertices.usage().contains(U::STORAGE) || !triangles.usage().contains(U::STORAGE) || device.limits().max_storage_buffers_per_shader_stage < 9 {
            return None;
        }
        let module = |label, text: &'static str| device.create_shader_module(wgpu::ShaderModuleDescriptor { label: Some(label), source: wgpu::ShaderSource::Wgsl(text.into()) });
        let (gather, select) = (module("gather clusters", include_str!("gather.wgsl")), module("select clusters", include_str!("select.wgsl")));
        let compiled = |module: &wgpu::ShaderModule, entry, constants: &[(&str, f64)]| {
            let compilation_options = wgpu::PipelineCompilationOptions { constants, ..Default::default() };
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor { label: Some(entry), layout: None, module, entry_point: Some(entry), compilation_options, cache: None })
        };
        let pipeline = |module: &wgpu::ShaderModule, entry| compiled(module, entry, &[]);
        let pipelines = Pipelines {
            gather: pipeline(&gather, "gather"),
            pack: compiled(&module("pack clusters", include_str!("pack.wgsl")), "pack", &[("ALIGNMENT", api.limits.cluster_alignment as f64)]),
            count: pipeline(&select, "count"),
            prepare: pipeline(&select, "prepare"),
            collect: pipeline(&select, "collect"),
            refer: pipeline(&select, "refer"),
        };
        let shape = Shape { triangles: TRIANGLES, vertices: CORNERS, geometry_index: clusters - 1, truncated: 0 };
        let need = api.cluster_sizes(ROUND, shape);
        let make = |label, size, usage| storage(device, queue, label, size, usage | U::STORAGE);
        let n = u64::from(clusters);
        Some(Self {
            wanted: make("clusters to build", u64::from(ROUND) * 4, U::empty()),
            positions: make("cluster positions", POSITIONS, U::BLAS_INPUT),
            corners: make("cluster corners", u64::from(ROUND * CORNERS), U::BLAS_INPUT),
            infos: make("cluster builds", u64::from(ROUND) * 64, U::BLAS_INPUT),
            scratch: make("cluster scratch", need.scratch.max(api.move_sizes(ROUND, need.result + api.limits.cluster_alignment).scratch) + api.limits.scratch_alignment, CLUSTER_STORAGE),
            sizes: make("cluster sizes", u64::from(ROUND) * 4, CLUSTER_STORAGE),
            draft: make("cluster draft", need.result + api.limits.cluster_alignment, CLUSTER_STORAGE),
            drafts: make("cluster draft places", u64::from(ROUND) * 8, CLUSTER_STORAGE),
            targets: make("cluster targets", u64::from(ROUND) * 8, CLUSTER_STORAGE),
            taken: make("cluster bytes", u64::from(ROUND) * 4, U::COPY_SRC),
            places: make("cluster places", n * 8, U::empty()),
            details: make("cluster details", n * DETAIL, U::empty()),
            view: uniform(device, size_of::<Uniforms>() as u64),
            plan: make("cluster plan", 16, U::COPY_SRC),
            api,
            queue: queue.clone(),
            pipelines,
            shape,
            vertices: vertices.clone(),
            triangles: triangles.clone(),
            clusters,
            budget,
            segments: Vec::new(),
            blocks: HashMap::new(),
            next: 1,
            owner: vec![0; clusters as usize],
            pieces: Vec::new(),
            written: Vec::new(),
            reading: Vec::new(),
            frame: None,
            top_scratch: None,
            last: None,
            stats: Stats::default(),
        })
    }

    pub fn stats(&self) -> Stats {
        let used = |s: &Segment| s.buffer.size() - s.line.0.iter().map(|f| f.1).sum::<u64>();
        Stats { cluster_bytes: self.segments.iter().map(used).sum(), mesh_bytes: self.frame.as_ref().map_or(0, |f| f.data.size()), ..self.stats }
    }

    fn reserve(&mut self, device: &Device, size: u64) -> Option<(usize, u64)> {
        if let Some(found) = self.segments.iter_mut().enumerate().find_map(|(i, s)| Some((i, s.line.take(size)?))) {
            return Some(found);
        }
        // An address is that of a cluster only if it is a multiple of its alignment. So is that of the buffer, or nearly.
        let align = self.api.limits.cluster_alignment;
        let length = (size + align).max(SEGMENT).min(device.limits().max_buffer_size);
        if size + align > length || self.segments.iter().map(|s| s.buffer.size()).sum::<u64>() + length > self.budget {
            return None;
        }
        let buffer = storage(device, &self.queue, "clusters", length, CLUSTER_STORAGE);
        let address = self.api.address(Part::of(&buffer));
        let skip = address.next_multiple_of(align) - address;
        let mut line = Line(vec![(skip, (length - skip) / align * align)]);
        let at = line.take(size)?;
        self.segments.push(Segment { buffer, address, line });
        Some((self.segments.len() - 1, at))
    }

    /// The clusters from `first` on have new triangles in the pool, or others than before. `details`: 12 numbers for each,
    /// see `Detail` in select.wgsl. They are built with the next frame. False if there is no room for them: rays have to
    /// do without, and their instances must not be on the list.
    pub fn write(&mut self, device: &Device, first: u32, details: &[f32]) -> bool {
        let count = (details.len() / 12) as u32;
        if count == 0 || !details.len().is_multiple_of(12) || first.checked_add(count).is_none_or(|end| end > self.clusters) {
            return false;
        }
        self.discard(first, count);
        let (mut at, mut ours) = (first, Vec::new());
        while at < first + count {
            let n = ROUND.min(first + count - at);
            let size = self.api.cluster_sizes(n, self.shape).result.next_multiple_of(self.api.limits.cluster_alignment);
            let Some((segment, place)) = self.reserve(device, size) else {
                for piece in ours {
                    let Piece { first, count, .. } = piece;
                    self.discard(first, count);
                }
                return false;
            };
            let block = self.next;
            self.next = self.next.wrapping_add(1).max(1);
            self.blocks.insert(block, Block { segment, at: place, size, live: n });
            self.owner[at as usize..][..n as usize].fill(block);
            ours.push(Piece { first: at, count: n, block });
            at += n;
        }
        self.pieces.extend(ours);
        self.written.push((first, details.to_vec()));
        true
    }

    /// Nothing refers to these clusters any more, from the next frame on.
    pub fn discard(&mut self, first: u32, count: u32) {
        let end = first.saturating_add(count).min(self.clusters);
        for cluster in first..end {
            let id = std::mem::take(&mut self.owner[cluster as usize]);
            if id == 0 {
                continue;
            }
            let block = self.blocks.get_mut(&id).unwrap();
            block.live -= 1;
            if block.live == 0 {
                // What is built there next waits for the rays of the frames before.
                let block = self.blocks.remove(&id).unwrap();
                self.segments[block.segment].line.give(block.at, block.size);
            }
        }
        let blocks = &self.blocks;
        self.pieces.retain(|p| blocks.contains_key(&p.block));
    }

    /// What has come back from the GPU.
    fn hear(&mut self) {
        for reading in self.reading.extract_if(.., |r| r.done.load(Ordering::Acquire)) {
            let Ok(data) = reading.buffer.slice(..).get_mapped_range() else { continue };
            let word = |i: usize| u32::from_le_bytes(data[i * 4..i * 4 + 4].try_into().unwrap());
            if reading.blocks.is_empty() {
                (self.stats.level, self.stats.clusters, self.stats.wanted, self.stats.instances) = (word(0), word(1), word(2), word(3));
                continue;
            }
            for (i, id) in reading.blocks.iter().enumerate() {
                if let Some(block) = self.blocks.get_mut(id) {
                    let size = u64::from(word(i)).min(block.size);
                    self.segments[block.segment].line.give(block.at + size, block.size - size);
                    block.size = size;
                }
            }
        }
    }

    /// Whether the scene that the last frame left behind is not the one that is asked for.
    pub fn stale(&self, view: &View, list: &[Instance]) -> bool {
        !self.pieces.is_empty() || self.last.as_ref().is_none_or(|(v, l)| v != view && !(l.is_empty() && list.is_empty()) || l != list)
    }

    fn frame(&mut self, device: &Device, instances: u32, clusters: u32) {
        if self.frame.as_ref().is_some_and(|f| f.instances >= instances && f.room >= clusters.min(MOST)) {
            return;
        }
        let had = self.frame.as_ref().map_or((64, 1 << 14), |f| (f.instances, f.room));
        let (instances, room) = (instances.next_power_of_two().max(had.0), clusters.min(MOST).next_power_of_two().max(had.1));
        let need = self.mesh_sizes(instances, room);
        let n = u64::from(instances);
        let make = |label, size, usage| storage(device, &self.queue, label, size, usage | U::STORAGE);
        self.frame = Some(Frame {
            instances,
            room,
            list: make("cluster instances", n * size_of::<Row>() as u64, U::empty()),
            counts: make("cluster counts", n * LEVELS * 4, U::empty()),
            meshes: make("cluster meshes", n * 16, U::BLAS_INPUT),
            references: make("cluster references", u64::from(room) * 8, U::BLAS_INPUT),
            built: make("cluster mesh places", n * 8, CLUSTER_STORAGE),
            data: make("meshes of clusters", need.result + self.api.limits.mesh_alignment, CLUSTER_STORAGE),
            scratch: make("cluster mesh scratch", need.scratch + self.api.limits.scratch_alignment, CLUSTER_STORAGE),
        });
    }
    /// For so many meshes, of so many clusters together, one after the other.
    pub fn mesh_sizes(&self, meshes: u32, clusters: u32) -> Sizes {
        self.api.packed_mesh_sizes(meshes, clusters, clusters)
    }

    /// Records the clusters that are new and the meshes of this frame behind `first`, and then the top of the scene.
    /// Returns what is finished, in the order in which it has to be submitted, and the encoder to go on with.
    ///
    /// `top` has been built, and each slot on the list has an instance that the pool `accepts`. One that was on the list of the
    /// frame before and is not any more refers to a mesh that is overwritten here: give it its own with [`RayScene::rebind`],
    /// and have `first` build the top with that.
    pub fn build(&mut self, device: &Device, first: CommandEncoder, top: &mut RayScene, view: &View, list: &[Instance]) -> (Vec<CommandBuffer>, CommandEncoder) {
        self.hear();
        let (mut done, mut e) = (Vec::new(), first);
        self.last = Some((*view, list.to_vec()));
        for (at, details) in std::mem::take(&mut self.written) {
            upload(device, &mut e, &self.details, u64::from(at) * DETAIL, bytes(&details));
        }
        let pieces = std::mem::take(&mut self.pieces);
        let mut left = &pieces[..];
        while !left.is_empty() {
            let mut n = 0;
            let fit = left.iter().take_while(|p| { n += p.count; n <= ROUND }).count();
            let (round, rest) = left.split_at(fit);
            left = rest;
            self.clusters(device, &mut done, &mut e, round);
        }
        let rows = self.rows(top, list);
        if rows.is_empty() {
            top.encode(&mut e, &[]);
            return (done, e);
        }
        let threads = rows.last().map_or(0, |r| r.first + r.count);
        self.frame(device, rows.len() as u32, threads + rows.len() as u32);
        let f = self.frame.as_ref().unwrap();
        let references = self.api.address(Part::of(&f.references));
        // As wide as a power of two, so that a row is a whole number of groups.
        let width = 1u32 << 21;
        let uniforms = Uniforms {
            eye: view.eye, lod_scale: view.lod_scale, threshold: view.threshold, orthographic: view.orthographic.into(), instances: rows.len() as u32,
            threads, references: [references as u32, (references >> 32) as u32], room: f.room, width,
        };
        upload(device, &mut e, &self.view, 0, bytes(&[uniforms]));
        upload(device, &mut e, &f.list, 0, bytes(&rows));
        e.clear_buffer(&f.counts, 0, Some(rows.len() as u64 * LEVELS * 4));
        let Some(instances) = top.instances(&mut e).cloned() else { return (done, e) };
        {
            let mut pass = e.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("select clusters"), timestamp_writes: None });
            let p = &self.pipelines;
            let (x, y) = (threads.min(width).div_ceil(64), threads.div_ceil(width));
            bind(device, &mut pass, &p.count, &[(0, &self.view), (1, &f.list), (2, &self.details), (3, &instances), (4, &f.counts)]);
            pass.dispatch_workgroups(x, y, 1);
            bind(device, &mut pass, &p.prepare, &[(0, &self.view), (1, &f.list), (4, &f.counts), (5, &f.meshes), (6, &f.references), (7, &self.places), (8, &self.plan)]);
            pass.dispatch_workgroups(1, 1, 1);
            bind(device, &mut pass, &p.collect, &[(0, &self.view), (1, &f.list), (2, &self.details), (3, &instances), (4, &f.counts), (6, &f.references), (7, &self.places), (8, &self.plan)]);
            pass.dispatch_workgroups(x, y, 1);
        }
        done.push(e.finish());
        e = encoder(device);
        self.api.wait(&mut e);
        let to = To::Packed(Part::at(&f.data, self.api.aligned(Part::of(&f.data), self.api.limits.mesh_alignment)), Part::of(&f.built), None);
        self.api.build_meshes(&mut e, rows.len() as u32, f.room, f.room, Part::of(&f.meshes), Part::of(&f.scratch), to);
        self.api.wait(&mut e);
        done.push(e.finish());
        e = encoder(device);
        // wgpu has not seen who used these. Now they stay as long as this is on its way.
        let kept = self.segments.iter().map(|s| &s.buffer).chain([&f.data, &f.scratch, &self.scratch, &self.draft]);
        e.transition_resources(kept.map(|buffer| wgpu::BufferTransition { buffer, state: wgpu::BufferUses::BOTTOM_LEVEL_ACCELERATION_STRUCTURE_INPUT }), [].into_iter());
        {
            let mut pass = e.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("refer to clusters"), timestamp_writes: None });
            bind(device, &mut pass, &self.pipelines.refer, &[(0, &self.view), (1, &f.list), (3, &instances), (4, &f.counts), (9, &f.built)]);
            pass.dispatch_workgroups((rows.len() as u32).div_ceil(64), 1, 1);
        }
        done.push(e.finish());
        e = encoder(device);
        self.api.wait(&mut e);
        // The empty slots behind the last instance stay out of it.
        let count = top.get().iter().rposition(Option::is_some).map_or(0, |last| last as u32 + 1);
        let need = top.build_sizes().map_or(0, |s| s.build_scratch_size) + SCRATCH_ALIGNMENT;
        let scratch = self.top_scratch.take().filter(|b| b.size() >= need);
        let scratch = scratch.unwrap_or_else(|| storage(device, &self.queue, "scene scratch", need, CLUSTER_STORAGE | U::STORAGE));
        self.api.build_top(&mut e, top, count, Part::of(&scratch));
        self.top_scratch = Some(scratch);
        self.api.wait(&mut e);
        done.push(e.finish());
        e = encoder(device);
        if !self.reading.iter().any(|r| r.blocks.is_empty()) {
            self.reading.push(read(device, &mut e, 16, Vec::new(), |e, to| e.copy_buffer_to_buffer(&self.plan, 0, to, 0, 16)));
        }
        (done, e)
    }

    /// Whether there are such clusters.
    pub fn accepts(&self, i: &Instance) -> bool {
        i.count > 0 && i.base.checked_add(i.count).is_some_and(|end| end <= self.clusters) && self.owner[i.base as usize] != 0
    }

    fn rows(&self, top: &RayScene, list: &[Instance]) -> Vec<Row> {
        let mut first = 0;
        list.iter()
            .filter_map(|i| {
                let instance = top.get().get(i.slot as usize)?.as_ref().filter(|_| self.accepts(i))?;
                let row = Row { slot: i.slot, base: i.base, count: i.count, first, finest: i.finest, mask: instance.mask.into(), cutout: i.cutout.into(), pad: 0 };
                first = first.checked_add(i.count)?;
                Some(row)
            })
            .collect()
    }

    /// Builds the clusters of some pieces, `ROUND` at most.
    fn clusters(&mut self, device: &Device, done: &mut Vec<CommandBuffer>, e: &mut CommandEncoder, pieces: &[Piece]) {
        let numbers: Vec<u32> = pieces.iter().flat_map(|p| p.first..p.first + p.count).collect();
        let split = |a: u64| [a as u32, (a >> 32) as u32];
        let (p, c) = (split(self.api.address(Part::of(&self.positions))), split(self.api.address(Part::of(&self.corners))));
        let job = [p[0], p[1], c[0], c[1], numbers.len() as u32, 0, 0, 0];
        use wgpu::util::DeviceExt;
        let job = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("clusters"), contents: bytes(&job), usage: U::UNIFORM });
        upload(device, e, &self.wanted, 0, bytes(&numbers));
        {
            let mut pass = e.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("gather clusters"), timestamp_writes: None });
            let all = [(0, &job), (1, &self.wanted), (2, &self.vertices), (3, &self.triangles), (4, &self.positions), (5, &self.corners), (6, &self.infos)];
            bind(device, &mut pass, &self.pipelines.gather, &all);
            pass.dispatch_workgroups((numbers.len() as u32).div_ceil(8), 1, 1);
        }
        done.push(std::mem::replace(e, encoder(device)).finish());
        let count = numbers.len() as u32;
        let mut raw = encoder(device);
        let draft = Part::at(&self.draft, self.api.aligned(Part::of(&self.draft), self.api.limits.cluster_alignment));
        self.api.wait(&mut raw);
        let to = To::Packed(draft, Part::of(&self.drafts), Some(Part::of(&self.sizes)));
        self.api.build_clusters(&mut raw, count, self.shape, Part::of(&self.infos), None, Part::of(&self.scratch), to);
        self.api.wait(&mut raw);
        done.push(raw.finish());

        let mut before = 0;
        let rows: Vec<[u32; 8]> = pieces
            .iter()
            .map(|p| {
                let block = &self.blocks[&p.block];
                let to = split(self.segments[block.segment].address + block.at);
                let row = [p.first, p.count, before, 0, to[0], to[1], 0, 0];
                before += p.count;
                row
            })
            .collect();
        let rows = device.create_buffer_init(&wgpu::util::BufferInitDescriptor { label: Some("clusters"), contents: bytes(&rows), usage: U::STORAGE });
        {
            let mut pass = e.begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("pack clusters"), timestamp_writes: None });
            bind(device, &mut pass, &self.pipelines.pack, &[(0, &rows), (1, &self.sizes), (2, &self.places), (3, &self.taken), (4, &self.targets)]);
            pass.dispatch_workgroups(pieces.len() as u32, 1, 1);
        }
        let size = pieces.len() as u64 * 4;
        self.reading.push(read(device, e, size, pieces.iter().map(|p| p.block).collect(), |e, to| e.copy_buffer_to_buffer(&self.taken, 0, to, 0, size)));
        done.push(std::mem::replace(e, encoder(device)).finish());

        let mut raw = encoder(device);
        self.api.wait(&mut raw);
        self.api.move_clusters(&mut raw, count, self.draft.size(), Part::of(&self.drafts), Part::of(&self.scratch), Part::of(&self.targets));
        self.api.wait(&mut raw);
        done.push(raw.finish());
    }
}

impl Drop for ClusterPool {
    /// wgpu does not know of all that the GPU may still be at.
    fn drop(&mut self) {
        let mut kept: Vec<_> = self.segments.drain(..).map(|s| s.buffer).collect();
        kept.extend(self.frame.take().into_iter().flat_map(|f| [f.data, f.scratch, f.built, f.meshes, f.references]));
        kept.extend([&self.scratch, &self.positions, &self.corners, &self.infos, &self.sizes, &self.draft, &self.drafts, &self.targets].map(Clone::clone));
        self.queue.on_submitted_work_done(move || drop(kept));
    }
}
