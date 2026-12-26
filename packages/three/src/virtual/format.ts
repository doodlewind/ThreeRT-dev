// A virtual mesh on disk: the clusters of a level-of-detail DAG, coarse first.
//
// Every cluster knows its own error and the error of the group that replaces it. For any threshold t the clusters
// with `error <= t < parentError` are a watertight mesh. The file is cut at a few thresholds ("steps"), coarse to
// fine, and holds the clusters with a parentError above each threshold. A prefix of the file that ends at a step is
// therefore a complete DAG of its own, whose finest mesh has that step's error: loading more of the file refines the
// mesh, and dropping its end makes it coarser. There is never a hole, and never a second representation to swap in.

export const CLUSTER_TRIANGLES = 64;
/** The error of what has no coarser version (three.js r188's ROOT_ERROR). */
export const ROOT = 3e38;
/** A vertex as the GPU reads it: position (3 floats), octahedral normal and uv (2 signed 16-bit each), `surf`, `paint`,
 *  four spare bytes. The file holds the same bytes, so streaming a mesh in copies them and decodes nothing. */
export const VERTEX_BYTES = 32;
/** uv is stored over -4 to 4: a quarter of a texel at 2048. */
export const UV_RANGE = 4;
export const CLUSTER_BYTES = 64;

export type MeshData = {
  position: Float32Array;
  normal: Float32Array;
  /** Two values a vertex. Zero if absent. */
  uv?: Float32Array;
  /** Two sets of four bytes a vertex, read as `surf` and `paint` (0 to 1) by the material. */
  surf?: Uint8Array;
  paint?: Uint8Array;
  index: Uint32Array;
};

/** One step of the file: what it adds to the steps before it. */
export type Step = {
  /** The error in metres of the finest mesh once this step is loaded. */
  error: number;
  /** Totals up to and including this step. */
  clusters: number;
  vertices: number;
  refs: number;
  /** Triangles of the finest mesh at this step. */
  triangles: number;
  /** The step's bytes, relative to the mesh. */
  offset: number;
  bytes: number;
};

export type MeshRecord = {
  name: string;
  /** Where the mesh starts in its pack. */
  offset: number;
  bytes: number;
  center: [number, number, number];
  radius: number;
  size: [number, number, number];
  steps: Step[];
  user?: unknown;
};

export type PackIndex = { version: 1; file: string; meshes: MeshRecord[]; user?: unknown };

/** The loaded prefix of a mesh: vertices as stored, triangles and cluster table as three.js r188's culling reads them. */
export type Decoded = {
  clusters: number;
  vertices: number;
  vertex: Uint8Array;
  /** Bounds, cone, the group spheres and errors: 20 floats a cluster, as MeshletGeometryUtils.CHUNK_STRIDE. */
  chunks: Float32Array;
  /** 64 triangles a cluster, padded with degenerate ones. */
  index: Uint32Array;
  /** Triangles that are not padding. */
  used: Uint8Array;
};

export const CHUNK_FLOATS = 20;

const octWrap = (a: number, b: number) => (1 - Math.abs(b)) * (a >= 0 ? 1 : -1);
export function octEncode(x: number, y: number, z: number, out: Int16Array | number[], at: number) {
  const l = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
  let u = x / l, v = y / l;
  if (z < 0) { const t = octWrap(u, v); v = octWrap(v, u); u = t; }
  out[at] = Math.round(u * 32767);
  out[at + 1] = Math.round(v * 32767);
}
function octDecode(a: number, b: number, out: Float32Array, at: number) {
  let x = a / 32767, y = b / 32767;
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) { const t = octWrap(x, y); y = octWrap(y, x); x = t; }
  const l = Math.hypot(x, y, z) || 1;
  out[at] = x / l; out[at + 1] = y / l; out[at + 2] = z / l;
}

/** Room for the first `steps` steps of a mesh. Filled step by step with `decodeStep`, in any number of calls. */
export function createDecoded(mesh: MeshRecord, steps: number): Decoded {
  const s = mesh.steps[steps - 1];
  return {
    clusters: s.clusters, vertices: s.vertices, vertex: new Uint8Array(s.vertices * VERTEX_BYTES),
    chunks: new Float32Array(s.clusters * CHUNK_FLOATS), index: new Uint32Array(s.clusters * CLUSTER_TRIANGLES * 3),
    used: new Uint8Array(s.clusters),
  };
}

function head(f32: Float32Array, i8: Int8Array, f: number, chunks: Float32Array, o: number) {
  for (let j = 0; j < 4; j++) chunks[o + j] = f32[f + j];
  for (let j = 0; j < 4; j++) chunks[o + 4 + j] = i8[f * 4 + 16 + j] / 127;
  for (let j = 0; j < 8; j++) chunks[o + 8 + j] = f32[f + 5 + j];
  chunks[o + 16] = f32[f + 13];
  chunks[o + 17] = f32[f + 14];
}

/** The clusters of some steps of a mesh, one after the other. Their vertices and triangles stay packed in the bytes as they were read. */
export type Packed = {
  /** The steps before these, which are not in the bytes, and where the first of these begins in the file. */
  from: number;
  base: number;
  clusters: number;
  chunks: Float32Array;
  used: Uint8Array;
  bytes: Uint8Array;
  words: Uint32Array;
  /** Of each cluster: how many vertices it has, where their numbers begin in `words`, and its corners in `bytes`. */
  span: Uint16Array;
  refs: Uint32Array;
  corners: Uint32Array;
};
/** Room for the clusters of the first `steps` steps, less those of the first `from`. The bytes are those of these steps.
 *  Filled step by step with `readStep`. */
export function createPacked(mesh: MeshRecord, steps: number, bytes: Uint8Array, from = 0): Packed {
  const clusters = mesh.steps[steps - 1].clusters - (from ? mesh.steps[from - 1].clusters : 0), whole = bytes.byteOffset & 3 ? bytes.slice() : bytes;
  return {
    from, base: mesh.steps[from].offset, clusters, chunks: new Float32Array(clusters * CHUNK_FLOATS), used: new Uint8Array(clusters), bytes: whole,
    words: new Uint32Array(whole.buffer, whole.byteOffset, whole.byteLength >> 2),
    span: new Uint16Array(clusters), refs: new Uint32Array(clusters), corners: new Uint32Array(clusters),
  };
}
/** Reads what step `k` says of its clusters. They are numbered from the first of `p`. */
export function readStep(mesh: MeshRecord, k: number, p: Packed) {
  const step = mesh.steps[k], prior = k ? mesh.steps[k - 1] : undefined, before = prior?.clusters ?? 0, nc = step.clusters - before, c0 = before - (p.from ? mesh.steps[p.from - 1].clusters : 0);
  const at = step.offset - p.base + (step.vertices - (prior?.vertices ?? 0)) * VERTEX_BYTES, { bytes, words } = p;
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset + at, nc * 16), i8 = new Int8Array(bytes.buffer, bytes.byteOffset + at, nc * CLUSTER_BYTES);
  let ref = (at + nc * CLUSTER_BYTES) >> 2, corner = at + nc * CLUSTER_BYTES + (step.refs - (prior?.refs ?? 0)) * 4;
  for (let i = 0; i < nc; i++) {
    const c = c0 + i, f = i * 16, counts = words[(at >> 2) + f + 15];
    head(f32, i8, f, p.chunks, c * CHUNK_FLOATS);
    p.used[c] = counts & 0xff;
    p.span[c] = counts >>> 8;
    p.refs[c] = ref;
    p.corners[c] = corner;
    ref += counts >>> 8;
    corner += (counts & 0xff) * 3;
  }
}
const placed = new Uint32Array(0x10000);
/** The triangles of cluster `c` as the numbers that `place` gives its vertices, padded with degenerate ones. */
export function writeCluster(p: Packed, c: number, place: (vertex: number) => number, out: Uint32Array, at: number) {
  const { bytes, words } = p, ref = p.refs[c], corner = p.corners[c], span = p.span[c], n = p.used[c] * 3;
  for (let j = 0; j < span; j++) placed[j] = place(words[ref + j]);
  for (let j = 0; j < n; j++) out[at + j] = placed[bytes[corner + j]];
  for (let j = n; j < CLUSTER_TRIANGLES * 3; j++) out[at + j] = placed[0];
}

/** Reads step `k` out of its bytes. */
export function decodeStep(mesh: MeshRecord, k: number, bytes: Uint8Array, d: Decoded) {
  const step = mesh.steps[k], prior = k ? mesh.steps[k - 1] : undefined;
  const v0 = prior?.vertices ?? 0, c0 = prior?.clusters ?? 0, r0 = prior?.refs ?? 0;
  const nv = step.vertices - v0, nc = step.clusters - c0, nr = step.refs - r0;
  // A step starts on a multiple of four bytes, the read buffer may not.
  if (bytes.byteOffset & 3) bytes = bytes.slice();
  d.vertex.set(bytes.subarray(0, nv * VERTEX_BYTES), v0 * VERTEX_BYTES);
  let at = nv * VERTEX_BYTES;
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset + at, nc * 16), i8 = new Int8Array(bytes.buffer, bytes.byteOffset + at, nc * CLUSTER_BYTES);
  const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset + at, nc * 16);
  at += nc * CLUSTER_BYTES;
  const refs = new Uint32Array(bytes.buffer, bytes.byteOffset + at, nr);
  at += nr * 4;
  const { chunks, index } = d;
  for (let i = 0, ref = 0; i < nc; i++) {
    const c = c0 + i, f = i * 16;
    head(f32, i8, f, chunks, c * CHUNK_FLOATS);
    const counts = u32[f + 15], tris = counts & 0xff, verts = counts >>> 8;
    d.used[c] = tris;
    const t = c * CLUSTER_TRIANGLES * 3, n = tris * 3;
    for (let j = 0; j < n; j++) index[t + j] = refs[ref + bytes[at + j]];
    for (let j = n; j < CLUSTER_TRIANGLES * 3; j++) index[t + j] = refs[ref];
    at += n;
    ref += verts;
  }
}

/** The triangles of the watertight mesh at threshold `t`: what the ray scene, a collision mesh or a parent tile uses. */
export function cut(d: Decoded, t: number): { index: Uint32Array; vertices: Uint32Array } {
  const remap = new Map<number, number>(), vertices: number[] = [], index: number[] = [];
  for (let c = 0; c < d.clusters; c++) {
    const o = c * CHUNK_FLOATS;
    if (d.chunks[o + 16] > t || d.chunks[o + 17] <= t) continue;
    const at = c * CLUSTER_TRIANGLES * 3;
    for (let j = 0; j < d.used[c] * 3; j++) {
      const v = d.index[at + j];
      let i = remap.get(v);
      if (i === undefined) { remap.set(v, i = vertices.length); vertices.push(v); }
      index.push(i);
    }
  }
  return { index: Uint32Array.from(index), vertices: Uint32Array.from(vertices) };
}

export function cutMesh(d: Decoded, t: number): Required<MeshData> {
  const { index, vertices } = cut(d, t), n = vertices.length;
  const out = { position: new Float32Array(n * 3), normal: new Float32Array(n * 3), uv: new Float32Array(n * 2), surf: new Uint8Array(n * 4), paint: new Uint8Array(n * 4), index };
  const f32 = new Float32Array(d.vertex.buffer), i16 = new Int16Array(d.vertex.buffer);
  for (let i = 0; i < n; i++) {
    const v = vertices[i];
    for (let c = 0; c < 3; c++) out.position[i * 3 + c] = f32[v * 8 + c];
    octDecode(i16[v * 16 + 6], i16[v * 16 + 7], out.normal, i * 3);
    for (let c = 0; c < 2; c++) out.uv[i * 2 + c] = i16[v * 16 + 8 + c] / 32767 * UV_RANGE;
    for (let c = 0; c < 4; c++) { out.surf[i * 4 + c] = d.vertex[v * 32 + 20 + c]; out.paint[i * 4 + c] = d.vertex[v * 32 + 24 + c]; }
  }
  return out;
}
