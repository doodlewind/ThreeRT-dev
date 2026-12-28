//! Parts of packaged files on their way to the GPU, off the page's thread.
//!
//! A streamed world reads some megabytes for each frame. Through `fetch` every one of them becomes a JavaScript array,
//! is unpacked there and copied twice more before the GPU has it. Here a request names what lies in the file. Threads
//! read it, unpack it, and write it into a buffer that the GPU copies from. The page gets that buffer and the few numbers
//! it decides by, and says where in its own buffers the parts belong.
//!
//! The buffers are ordinary ones of the page's slab, so the copies keep their order with its other commands.
use std::collections::HashMap;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use wgpu::BufferUsages as U;

/// As `VERTEX_BYTES`, `CLUSTER_BYTES`, `CLUSTER_TRIANGLES`, `CHUNK_FLOATS` and `ROOT` of packages/three/src/virtual/format.ts.
const VERTEX: usize = 32;
const CLUSTER: usize = 64;
const CORNERS: usize = 64 * 3;
const CHUNK: usize = 20;
const ROOT: f32 = 3e38;

/// Totals of a mesh up to and including one step of its file, and where that step begins in the bytes that are read.
#[derive(Clone, Copy, Debug, Default)]
pub struct Step {
    pub vertices: usize,
    pub clusters: usize,
    pub refs: usize,
    pub at: usize,
}

/// Steps of a virtual mesh (format.ts), without those that are on the GPU already.
#[derive(Clone, Debug)]
pub struct Mesh {
    pub before: Step,
    pub steps: Vec<Step>,
    /// Where the vertices of the whole mesh are in the page's buffer, in their order: first and count.
    pub ranges: Vec<(u32, u32)>,
    pub error_scale: f32,
}

/// Triangles with quantized corners, and all that a ray asks of them once it has met one.
#[derive(Clone, Debug)]
pub struct Shape {
    pub vertices: usize,
    pub indices: usize,
    /// Bytes of an index: 2 or 4.
    pub wide: usize,
    /// Where each part begins in the bytes that are read: four bytes a vertex, the indices, three 16-bit numbers a vertex.
    pub bytes_at: usize,
    pub index_at: usize,
    pub position_at: usize,
    pub min: [f64; 3],
    pub size: [f64; 3],
    /// What the first three bytes of a vertex mean as a colour, and the fourth as the first texture coordinate.
    pub tables: Arc<[f32; 512]>,
    /// The page wants the corners and the indices too.
    pub keep: bool,
}

pub enum Kind {
    Mesh(Mesh),
    Shape(Shape),
}

struct Request {
    ticket: u32,
    path: PathBuf,
    offset: u64,
    bytes: usize,
    kind: Kind,
}

/// What the page gets of a request.
pub struct Loaded {
    pub ticket: u32,
    pub result: Result<(wgpu::Buffer, u64, Vec<u8>), String>,
}

#[derive(Default)]
struct Times {
    read_bytes: AtomicU64,
    read_ns: AtomicU64,
    unpack_ns: AtomicU64,
}

/// Lives as long as the page.
pub struct Streams {
    directory: PathBuf,
    files: Vec<PathBuf>,
    queue: Sender<Request>,
    done: Receiver<Loaded>,
    dropped: Arc<Mutex<std::collections::HashSet<u32>>>,
    times: Arc<Times>,
    next: u32,
}

impl Streams {
    /// `directory` has the page's files. A drive answers several requests at once faster than one after the other, and
    /// unpacking takes about as long as reading does.
    pub fn new(directory: PathBuf, device: wgpu::Device) -> Self {
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get() / 2).clamp(2, 6);
        let (queue, requests) = channel::<Request>();
        let (finished, done) = channel::<Loaded>();
        let requests = Arc::new(Mutex::new(requests));
        let (dropped, times) = (Arc::<Mutex<std::collections::HashSet<u32>>>::default(), Arc::<Times>::default());
        for _ in 0..threads {
            let (requests, finished, device) = (requests.clone(), finished.clone(), device.clone());
            let (dropped, times) = (dropped.clone(), times.clone());
            let work = move || {
                let (mut open, mut bytes) = (HashMap::new(), Vec::new());
                loop {
                    let Ok(r) = requests.lock().unwrap().recv() else { return };
                    if dropped.lock().unwrap().remove(&r.ticket) {
                        // (The page keeps its ticket until it hears of it.)
                        if finished.send(Loaded { ticket: r.ticket, result: Err("cancelled".into()) }).is_err() {
                            return;
                        }
                        continue;
                    }
                    let t0 = Instant::now();
                    let read = read(&mut open, &r, &mut bytes);
                    let t1 = Instant::now();
                    times.read_ns.fetch_add((t1 - t0).as_nanos() as u64, Relaxed);
                    times.read_bytes.fetch_add(r.bytes as u64, Relaxed);
                    let result = read.and_then(|()| unpack(&device, &bytes, &r.kind));
                    times.unpack_ns.fetch_add(t1.elapsed().as_nanos() as u64, Relaxed);
                    if finished.send(Loaded { ticket: r.ticket, result }).is_err() {
                        return;
                    }
                }
            };
            std::thread::Builder::new().name("threert-stream".into()).spawn(work).expect("a thread for streaming");
        }
        Self { directory, files: Vec::new(), queue, done, dropped, times, next: 1 }
    }

    /// The number of a file, by its name in the page's folder.
    pub fn open(&mut self, name: &str) -> Result<usize, String> {
        if name.is_empty() || Path::new(name).components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
            return Err("invalid asset name".into());
        }
        let path = self.directory.join(name);
        if let Some(i) = self.files.iter().position(|p| *p == path) {
            return Ok(i);
        }
        if !path.is_file() {
            return Err(format!("no such asset: {name}"));
        }
        self.files.push(path);
        Ok(self.files.len() - 1)
    }

    pub fn request(&mut self, file: usize, offset: u64, bytes: usize, kind: Kind) -> Result<u32, String> {
        let path = self.files.get(file).ok_or("no such file")?.clone();
        let ticket = self.next;
        self.next = self.next.wrapping_add(1).max(1);
        self.queue.send(Request { ticket, path, offset, bytes, kind }).map_err(|e| e.to_string())?;
        Ok(ticket)
    }

    /// The page does not want it any more. It comes back as an error if it has not begun, else as any other.
    pub fn cancel(&self, ticket: u32) {
        self.dropped.lock().unwrap().insert(ticket);
    }

    pub fn finished(&self) -> Option<Loaded> {
        let loaded = self.done.try_recv().ok()?;
        self.dropped.lock().unwrap().remove(&loaded.ticket);
        Some(loaded)
    }

    /// Bytes read, and the milliseconds of all threads for reading and for unpacking, since the page began.
    pub fn times(&self) -> [f64; 3] {
        let t = &self.times;
        [t.read_bytes.load(Relaxed) as f64, t.read_ns.load(Relaxed) as f64 / 1e6, t.unpack_ns.load(Relaxed) as f64 / 1e6]
    }
}

fn read(open: &mut HashMap<PathBuf, File>, r: &Request, bytes: &mut Vec<u8>) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom};
    let error = |e: std::io::Error| format!("read bundled asset: {e}");
    if !open.contains_key(&r.path) {
        open.insert(r.path.clone(), File::open(&r.path).map_err(error)?);
    }
    let file = open.get_mut(&r.path).unwrap();
    // (Not cleared first: a thread's buffer keeps its pages, and is read over.)
    bytes.resize(r.bytes, 0);
    file.seek(SeekFrom::Start(r.offset)).map_err(error)?;
    file.read_exact(bytes).map_err(error)
}

/// A buffer of `parts`, one after the other, that the GPU can copy from.
fn staging(device: &wgpu::Device, label: &str, parts: &[&[u8]]) -> Result<(wgpu::Buffer, u64), String> {
    let size = parts.iter().map(|p| p.len() as u64).sum::<u64>();
    let (buffer, error) = crate::gpu::capture(|| {
        device.create_buffer(&wgpu::BufferDescriptor { label: Some(label), size: size.max(4), usage: U::COPY_SRC | U::MAP_WRITE, mapped_at_creation: true })
    });
    if let Some(e) = error {
        return Err(e);
    }
    if size != 0 {
        let mut view = buffer.slice(..size).get_mapped_range_mut().map_err(|e| e.to_string())?;
        let mut at = 0;
        for p in parts {
            view.slice(at..at + p.len()).copy_from_slice(p);
            at += p.len();
        }
    }
    buffer.unmap();
    Ok((buffer, size.max(4)))
}

/// The bytes of plain numbers.
fn raw<T: Copy>(v: &[T]) -> &[u8] {
    // SAFETY: only used with u16, u32 and f32, which have no padding.
    unsafe { std::slice::from_raw_parts(v.as_ptr().cast(), size_of_val(v)) }
}

fn unpack(device: &wgpu::Device, bytes: &[u8], kind: &Kind) -> Result<(wgpu::Buffer, u64, Vec<u8>), String> {
    match kind {
        Kind::Mesh(m) => {
            let (vertices, triangles, chunks) = mesh(bytes, m).ok_or("the file does not hold the steps of the mesh")?;
            let mut parts = vertices;
            parts.push(raw(&triangles));
            let (buffer, size) = staging(device, "ThreeRT streamed mesh", &parts)?;
            Ok((buffer, size, raw(&chunks).to_vec()))
        }
        Kind::Shape(s) => {
            let t = shape(bytes, s).ok_or("the file does not hold the shape")?;
            let parts = [raw(&t.position), raw(&t.index), raw(&t.normals), raw(&t.corners)];
            let (buffer, size) = staging(device, "ThreeRT streamed shape", &parts)?;
            Ok((buffer, size, if s.keep { parts[..2].concat() } else { Vec::new() }))
        }
    }
}

fn word(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

/// The vertices of each step as they are in the file, then the triangles as numbers of the page's vertices with the
/// finest cluster first, and the table of the clusters in the same order. The same words as `writeCluster` and `swap`
/// of packages/three/src/virtual make.
pub fn mesh<'a>(bytes: &'a [u8], m: &Mesh) -> Option<(Vec<&'a [u8]>, Vec<u32>, Vec<f32>)> {
    let clusters = m.steps.last()?.clusters.checked_sub(m.before.clusters)?;
    let mut triangles = vec![0u32; clusters.checked_mul(CORNERS)?];
    let mut chunks = vec![0f32; clusters * CHUNK];
    let mut vertices = Vec::with_capacity(m.steps.len());
    // Where the first vertex of each range is in the mesh.
    let mut first = Vec::with_capacity(m.ranges.len() + 1);
    let mut total = 0u32;
    for &(_, count) in &m.ranges {
        first.push(total);
        total = total.checked_add(count)?;
    }
    first.push(total);
    let mut near = 0;
    let mut place = |v: u32| -> Option<u32> {
        if v < first[near] || v >= first[near + 1] {
            if v >= total {
                return None;
            }
            near = first.partition_point(|&f| f <= v) - 1;
        }
        Some(m.ranges[near].0 + v - first[near])
    };
    let mut placed = Vec::new();
    let mut prior = m.before;
    for s in &m.steps {
        let (nv, nc, nr) = (s.vertices.checked_sub(prior.vertices)?, s.clusters.checked_sub(prior.clusters)?, s.refs.checked_sub(prior.refs)?);
        let heads = s.at + nv * VERTEX;
        vertices.push(bytes.get(s.at..heads)?);
        let mut refs = heads + nc * CLUSTER;
        let mut corners = refs + nr * 4;
        for i in 0..nc {
            let head = heads + i * CLUSTER;
            let f = |k: usize| Some(f32::from_bits(word(bytes, head + k * 4)?));
            let counts = word(bytes, head + 60)?;
            let (used, span) = ((counts & 0xff) as usize * 3, (counts >> 8) as usize);
            // The pipeline reads the clusters fine first, the file has them coarse first.
            let c = clusters - 1 - (prior.clusters - m.before.clusters + i);
            let chunk = &mut chunks[c * CHUNK..(c + 1) * CHUNK];
            for k in 0..4 {
                chunk[k] = f(k)?;
                chunk[4 + k] = (*bytes.get(head + 16 + k)? as i8 as f64 / 127.) as f32;
            }
            for k in 0..8 {
                chunk[8 + k] = f(5 + k)?;
            }
            chunk[16] = f(13)?;
            chunk[17] = f(14)?;
            if chunk[17] < ROOT {
                chunk[17] *= m.error_scale;
            }
            placed.clear();
            for j in 0..span {
                placed.push(place(word(bytes, refs + j * 4)?)?);
            }
            let out = &mut triangles[c * CORNERS..(c + 1) * CORNERS];
            let pad = *placed.first()?;
            for (o, &corner) in out.iter_mut().zip(bytes.get(corners..corners + used)?) {
                *o = *placed.get(corner as usize)?;
            }
            out.get_mut(used..)?.fill(pad);
            refs += span * 4;
            corners += used;
        }
        prior = *s;
    }
    Some((vertices, triangles, chunks))
}

/// What the GPU needs of a shape.
pub struct Traced {
    pub position: Vec<f32>,
    /// Padded to whole words.
    pub index: Vec<u8>,
    pub normals: Vec<u32>,
    pub corners: Vec<u32>,
}

/// Corners in metres, the indices as they are, and the records of `HitNormals` and `HitCorners` (packages/three) for a
/// mesh with a colour and a texture coordinate for each vertex.
#[cfg(feature = "ray-query")]
pub fn shape(bytes: &[u8], s: &Shape) -> Option<Traced> {
    use crate::ray::pack::{self, Floats, Index};
    let (n, count) = (s.vertices, s.indices);
    if count % 3 != 0 {
        return None;
    }
    let paint = bytes.get(s.bytes_at..s.bytes_at + n * 4)?;
    let from = bytes.get(s.position_at..s.position_at + n * 6)?;
    let list = bytes.get(s.index_at..s.index_at + count * s.wide)?;
    let mut position = Vec::with_capacity(n * 3);
    let scale = s.size.map(|v| v / 65535.);
    for v in from.as_chunks::<6>().0 {
        for k in 0..3 {
            position.push((s.min[k] + u16::from_le_bytes([v[k * 2], v[k * 2 + 1]]) as f64 * scale[k]) as f32);
        }
    }
    let (mut color, mut uv) = (Vec::with_capacity(n * 3), Vec::with_capacity(n * 2));
    for v in paint.as_chunks::<4>().0 {
        for k in 0..3 {
            color.push(s.tables[v[k] as usize]);
        }
        uv.extend([s.tables[256 + v[3] as usize], 0.]);
    }
    let (halves, words): (Vec<u16>, Vec<u32>) = match s.wide {
        2 => (list.as_chunks::<2>().0.iter().map(|&b| u16::from_le_bytes(b)).collect(), Vec::new()),
        4 => (Vec::new(), list.as_chunks::<4>().0.iter().map(|&b| u32::from_le_bytes(b)).collect()),
        _ => return None,
    };
    let ids = if s.wide == 2 { Index::U16(&halves) } else { Index::U32(&words) };
    let p = Floats { data: &position, stride: 3, offset: 0 };
    let st = Floats { data: &uv, stride: 2, offset: 0 };
    let triangles = count / 3;
    let (mut normals, mut corners) = (vec![0u32; triangles * 4], vec![0u32; triangles * 12]);
    pack::normals(p, None, ids, count, &mut normals, 0)?;
    pack::colors(Floats { data: &color, stride: 3, offset: 0 }, 3, ids, count, &mut corners, 0, 12)?;
    pack::uv(p, st, Some(st), ids, count, &mut corners, 4, 12)?;
    let mut index = list.to_vec();
    index.resize(index.len().next_multiple_of(4), 0);
    Some(Traced { position, index, normals, corners })
}

#[cfg(not(feature = "ray-query"))]
pub fn shape(_: &[u8], _: &Shape) -> Option<Traced> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One step: vertices, cluster heads, references, corners.
    fn step(out: &mut Vec<u8>, vertices: u8, clusters: &[(f32, f32, &[u32], &[u8])]) {
        for v in 0..vertices {
            out.extend([v; VERTEX]);
        }
        for (error, parent, refs, corners) in clusters {
            for k in 0..4 {
                out.extend((*error + k as f32).to_le_bytes());
            }
            out.extend([127u8, 0, 129, 64]);
            for k in 0..8 {
                out.extend((k as f32).to_le_bytes());
            }
            out.extend(error.to_le_bytes());
            out.extend(parent.to_le_bytes());
            out.extend(((corners.len() / 3) as u32 | (refs.len() as u32) << 8).to_le_bytes());
        }
        for c in clusters {
            for r in c.2 {
                out.extend(r.to_le_bytes());
            }
        }
        for c in clusters {
            out.extend(c.3);
        }
        out.resize(out.len().next_multiple_of(4), 0);
    }

    #[test]
    fn steps_become_triangles_of_the_pool_with_the_finest_cluster_first() {
        let mut bytes = Vec::new();
        step(&mut bytes, 4, &[(8., f32::INFINITY, &[0, 1, 2, 3], &[0, 1, 2, 2, 1, 3])]);
        let second = bytes.len();
        step(&mut bytes, 2, &[(1., 8., &[4, 0, 1], &[0, 1, 2]), (0., 8., &[5, 4], &[0, 1, 1])]);
        let steps = vec![Step { vertices: 4, clusters: 1, refs: 4, at: 0 }, Step { vertices: 6, clusters: 3, refs: 9, at: second }];
        // The vertices lie in two pieces of the pool.
        let whole = Mesh { before: Step::default(), steps: steps.clone(), ranges: vec![(100, 5), (40, 1)], error_scale: 0.5 };
        let (vertices, triangles, chunks) = mesh(&bytes, &whole).unwrap();
        assert_eq!(vertices.iter().map(|v| v.len()).collect::<Vec<_>>(), [4 * VERTEX, 2 * VERTEX]);
        assert_eq!(triangles.len(), 3 * CORNERS);
        assert_eq!(triangles[..4], [40, 104, 104, 40]);
        assert_eq!(triangles[CORNERS..CORNERS + 4], [104, 100, 101, 104]);
        assert_eq!(triangles[2 * CORNERS..2 * CORNERS + 7], [100, 101, 102, 102, 101, 103, 100]);
        assert_eq!([chunks[16], chunks[17]], [0., 4.]);
        assert_eq!([chunks[2 * CHUNK], chunks[2 * CHUNK + 4], chunks[2 * CHUNK + 6], chunks[2 * CHUNK + 16], chunks[2 * CHUNK + 17]], [8., 1., -1., 8., f32::INFINITY]);
        // The second step alone, for a mesh whose first is there.
        let rest = Mesh { before: steps[0], steps: vec![Step { at: 0, ..steps[1] }], ..whole.clone() };
        let (vertices, more, table) = mesh(&bytes[second..], &rest).unwrap();
        assert_eq!(vertices[0], &bytes[second..second + 2 * VERTEX]);
        assert_eq!(more, triangles[..2 * CORNERS]);
        assert_eq!(table, chunks[..2 * CHUNK]);
        // Bytes that end early, and vertices that no range has.
        assert!(mesh(&bytes[..bytes.len() - 8], &whole).is_none());
        assert!(mesh(&bytes, &Mesh { ranges: vec![(100, 5)], ..whole }).is_none());
    }

    #[cfg(feature = "ray-query")]
    #[test]
    fn a_shape_has_its_corners_in_metres_and_the_records_of_the_hit_tables() {
        let mut bytes = Vec::new();
        bytes.extend([255u8, 0, 0, 0, 0, 255, 0, 127, 0, 0, 255, 255]);
        for i in [0u16, 1, 2] {
            bytes.extend(i.to_le_bytes());
        }
        for v in [[0u16, 0, 0], [65535, 0, 0], [0, 65535, 0]] {
            v.iter().for_each(|c| bytes.extend(c.to_le_bytes()));
        }
        let mut tables = [0f32; 512];
        for i in 0..256 {
            tables[i] = i as f32 / 255.;
            tables[256 + i] = i as f32;
        }
        let s = Shape { vertices: 3, indices: 3, wide: 2, bytes_at: 0, index_at: 12, position_at: 18, min: [1., 2., 3.], size: [4., 8., 0.], tables: Arc::new(tables), keep: false };
        let t = shape(&bytes, &s).unwrap();
        assert_eq!(t.position, [1., 2., 3., 5., 2., 3., 1., 10., 3.]);
        assert_eq!(t.index, [0, 0, 1, 0, 2, 0, 0, 0]);
        // The face looks along z, and so do the corners.
        assert_eq!(t.normals, [1022 << 20 | 511 << 10 | 511; 4]);
        assert_eq!(t.corners[..4], [0xff, 0xff00, 0xff0000, 1f32.to_bits()]);
        assert_eq!(t.corners[4..10], [0f32, 0., 127., 0., 255., 0.].map(f32::to_bits));
        assert!(shape(&bytes[..bytes.len() - 2], &s).is_none());
        assert!(shape(&bytes, &Shape { position_at: 0, index_at: 0, ..s }).is_none());
    }
}
