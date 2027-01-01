// Builds the cluster DAG of a mesh, offline (Node, or a tool in the page). The method is Nanite's (Karis et al. 2021):
// clusters of 64 triangles, groups of neighbouring clusters simplified to half with their outer edges locked, split
// into new clusters, and again. meshoptimizer (MIT) makes the clusters and does the edge collapses.
import { MeshoptClusterizer } from "three/addons/libs/meshopt_clusterizer.module.js";
import { MeshoptSimplifier } from "three/addons/libs/meshopt_simplifier.module.js";
import { bucketOf } from "./buckets.ts";
import { join } from "./joints.ts";
import { CLUSTER_BYTES, CLUSTER_TRIANGLES, ROOT, UV_RANGE, VERTEX_BYTES, octEncode, type MeshData, type MeshRecord, type Step } from "./format.ts";

export const ready = Promise.all([MeshoptClusterizer.ready, MeshoptSimplifier.ready]);
const Clusterizer = MeshoptClusterizer as any, Simplifier = MeshoptSimplifier as any;

const MAX_VERTICES = 128;
const GROUP = 16;
/** A group that keeps more of its triangles than this waits for a larger error and other neighbours. */
const KEEP = 0.75;
/** A way that leaves no more than this is good enough: of those the one with the smallest error is taken. */
const ENOUGH = 0.6;
/** The error that the groups of a level may have grows by this from one level to the next. It starts at a share of the
 *  middle length of an edge. Every group is simplified as far as that error lets it, not to a set count: what is flat
 *  goes at once, and what is fine does not spoil the error of its neighbours. */
const GROWTH = 2.2, START = 0.04;
/** Of a triangle whose sides meet at less than the root of this, two directions are too alike to tell how a texture goes on. */
const SLIVER = 1e-4;
/** Two ways to simplify a group: keeping the lines between materials, or crossing them at a price. */
const WAYS: [number, ...string[]][] = [[1, "Prune"], [12, "Permissive", "Prune"]];
/** Normals of a simpler mesh are taken from its own faces: those of the bevels and grooves that are gone would shade a
 *  flat face as if it were a cushion. Faces that meet at less than the angle of the first cosine are smooth to each
 *  other. A vertex that is there already is used if its normal is within the second; within the third if the normal is
 *  that of a face or a curved sheet of the input: a pane that has got a little out of true still mirrors as it did. */
const SMOOTH = 0.766, ALIKE = 0.995, TRUE = 0.97;

/** How far a material may be from the ground it covers in the mesh itself: by this share of the error along its
 *  borders, but never by more than it has, and by this share of its own. To move a border in its plane is no error of
 *  shape, and against a wide wall hardly one of colour: level by level a dark joint would spread over all of it. */
/** Of meshoptimizer: a discontinuity that `Permissive` does not cross. */
const PROTECT = 2;
const CREEP = 0.3, SHARE = 0.1, TINT = 8;
/** Steps of a colour from black to white, where faces that meet stay apart by it. */
const HUES = 6;

type Sphere = [number, number, number, number];
type Cluster = {
  triangles: Uint32Array;
  bounds: { centerX: number; centerY: number; centerZ: number; radius: number; coneAxisX: number; coneAxisY: number; coneAxisZ: number; coneCutoff: number };
  sphere: Sphere;
  error: number;
  parentSphere: Sphere;
  parentError: number;
  level: number;
  /** Square metres each material has of this place in the mesh itself. Without it, those of the triangles. */
  truth?: Map<number, number>;
};

export type BuildOptions = {
  name?: string;
  /** The error the input itself already has, for a mesh made of other meshes' cuts (metres). */
  error?: number;
  /** Detail below this error (metres) is not stored: what nobody will come close enough to see. */
  finest?: number;
  /** Errors the file is cut at. By default from the mesh itself: each step has about a third more clusters than the last. */
  steps?: number[];
  /** What a difference in normal, uv, `surf` and `paint` costs, as metres of error at a difference of one. */
  weights?: { normal?: number; uv?: number; surf?: number; paint?: number };
  /** Beyond this error in metres, a distant static mesh may simplify across
   * material boundaries. Use for large landscapes with many narrow strips
   * of different colours. Defaults to preserving boundaries at all levels. */
  blend?: number;
  /** Lets groups that edge collapses cannot reduce (many small separate parts) be merged on a grid. It takes no heed of
   *  materials: only for meshes that have one. */
  sloppy?: boolean;
  /** How much larger the error of each level is than that of the one before, 2.2 if not given. Groups keep their outer edges, so
   *  a level is not as simple as its error would allow: with smaller steps there are half as many triangles at a large
   *  error, for a quarter more on all levels and twice the time. */
  growth?: number;
  /** The mesh is a crowd of small separate parts seen as one volume: leaves, needles, gravel, grass. Edge collapses
   *  would thin it out. Instead half of the parts go at each level and the rest grow by half in area. The number is the
   *  error of a part, as a share of its size; parts thinner than a fifth of the error, as twigs among leaves, are left
   *  out. The parts are drawn from both sides: no cluster is culled by its cone. */
  aggregate?: number;
  /** How many rounds of making it coarser there are, at most. With 0 there is only the mesh itself, in clusters: made
   *  two to four times sooner, to look at a shape that is still being worked on. It costs the same to draw from any distance. */
  levels?: number;
  /** Errors count this many times over: for things whose outline and highlights the eye follows, as cars. */
  detail?: number;
  /** More that a difference costs, besides `weights`: `size` numbers a vertex, each times its weight in metres. For what
   *  the file does not hold but the picture shows, as the light that was baked for a vertex. The first `hue` of them are
   *  its colour. With them a place counts as one where faces meet, whatever light and texture each has there: only
   *  colours that differ much stay apart. The corners of a simpler triangle then get the light of the face it stands for,
   *  and the texture as it goes on from there: that costs no error at all. */
  extra?: { data: Float32Array; size: number; weights: number[]; hue: number };
  /** The mesh is made of loose pieces that stand close together, as the stones of a wall. No edge collapse joins what does
   *  not touch, so gaps close first that are narrower than so many times the error a level may have. One that is less than
   *  two pixels wide only flickers. */
  joints?: number;
  /** One number a vertex: how far one gets from there on average, in metres. Where a gap closes, its corners meet at the
   *  place with the largest. */
  outer?: Float32Array;
  /** How far a triangle is at most from what it faces, or Infinity if a picture with that error shows the gap between them:
   *  it gets the nine numbers of its corners, and for each a vertex of the input that it is like. Otherwise it goes, and
   *  what it is the side of grows by half of the gap: stones do not stand corner to corner, and nothing is left open. */
  gap?: (corners: ArrayLike<number>, like: readonly [number, number, number], error: number) => number;
  user?: unknown;
};

/** Errors are compared as the 32-bit floats they are stored as. Equal ones would let a parent and its child both draw. */
const EPSILON = 1e-7;

function weld(mesh: MeshData, extra?: BuildOptions["extra"]) {
  const { position, normal, uv, surf, paint } = mesh, n = position.length / 3, wide = extra?.size ?? 0, more = extra?.data!;
  const s32 = surf && new Uint32Array(surf.slice().buffer), p32 = paint && new Uint32Array(paint.slice().buffer);
  const f = new Float32Array(8), bits = new Uint32Array(f.buffer);
  const size = 2 ** Math.ceil(Math.log2(n * 2 + 2)), table = new Int32Array(size).fill(-1);
  const remap = new Uint32Array(n), source: number[] = [];
  const same = (a: number, b: number) => {
    for (let c = 0; c < 3; c++) if (position[a * 3 + c] !== position[b * 3 + c] || normal[a * 3 + c] !== normal[b * 3 + c]) return false;
    if (uv && (uv[a * 2] !== uv[b * 2] || uv[a * 2 + 1] !== uv[b * 2 + 1])) return false;
    for (let c = 0; c < wide; c++) if (more[a * wide + c] !== more[b * wide + c]) return false;
    return (!s32 || s32[a] === s32[b]) && (!p32 || p32[a] === p32[b]);
  };
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) { f[c] = position[i * 3 + c] + 0; f[3 + c] = normal[i * 3 + c] + 0; }
    if (uv) { f[6] = uv[i * 2] + 0; f[7] = uv[i * 2 + 1] + 0; }
    let h = 2166136261;
    for (let c = 0; c < 8; c++) h = Math.imul(h ^ bits[c], 16777619);
    if (s32) h = Math.imul(h ^ s32[i], 16777619);
    if (p32) h = Math.imul(h ^ p32[i], 16777619);
    for (let c = 0; c < wide; c++) { f[0] = more[i * wide + c] + 0; h = Math.imul(h ^ bits[0], 16777619); }
    h ^= h >>> 15;
    let slot = (h >>> 0) & (size - 1);
    while (table[slot] !== -1 && !same(source[table[slot]], i)) slot = (slot + 1) & (size - 1);
    if (table[slot] === -1) { table[slot] = source.length; source.push(i); }
    remap[i] = table[slot];
  }
  return { remap, source: Uint32Array.from(source) };
}

/** Vertices at the same place share an id: seams of normals or colours are not borders. */
function placeIds(position: Float32Array) {
  const n = position.length / 3, bits = new Uint32Array(position.buffer, position.byteOffset, position.length);
  const size = 2 ** Math.ceil(Math.log2(n * 2 + 2)), table = new Int32Array(size).fill(-1);
  const id = new Uint32Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) {
    let h = Math.imul(bits[i * 3] ^ 2166136261, 16777619);
    h = Math.imul(h ^ bits[i * 3 + 1], 16777619); h = Math.imul(h ^ bits[i * 3 + 2], 16777619); h ^= h >>> 15;
    let slot = (h >>> 0) & (size - 1);
    for (;;) {
      const v = table[slot];
      if (v === -1) { table[slot] = i; id[i] = count++; break; }
      if (bits[v * 3] === bits[i * 3] && bits[v * 3 + 1] === bits[i * 3 + 1] && bits[v * 3 + 2] === bits[i * 3 + 2]) { id[i] = id[v]; break; }
      slot = (slot + 1) & (size - 1);
    }
  }
  return { id, count };
}

/** Numbers in the order in which they came, for each of many keys from 0 up. A `Map` has no room for the vertices of a large scan. */
class Lists {
  private first = new Int32Array(0);
  private last = new Int32Array(0);
  private next = new Int32Array(0);
  /** `keys` and `values`: how many there are to begin with. */
  constructor(keys: number, values: number) { this.keys(keys); this.values(values); }
  private keys(n: number) { const { first, last } = this; this.first = new Int32Array(n).fill(-1); this.first.set(first); this.last = new Int32Array(n); this.last.set(last); }
  private values(n: number) { const { next } = this; this.next = new Int32Array(n); this.next.set(next); }
  /** Each value has one key. */
  add(key: number, value: number) {
    if (key >= this.first.length) this.keys(key * 2);
    if (value >= this.next.length) this.values(value * 2);
    this.next[value] = -1;
    if (this.first[key] < 0) this.first[key] = value; else this.next[this.last[key]] = value;
    this.last[key] = value;
  }
  get(key: number) { const out: number[] = []; for (let v = this.first[key]; v >= 0; v = this.next[v]) out.push(v); return out; }
}

/** What meshoptimizer takes at once: its memory ends at 4 GB. */
const PORTION = 8_000_000;
/** The first clusters of a mesh of any size: neighbours are found in portions, each from one part of space. */
function clusterizeAll(indices: Uint32Array, position: Float32Array, error: number, lo: number[], hi: number[]): Cluster[] {
  const count = indices.length / 3, portions = Math.ceil(count / PORTION);
  if (portions < 2) return clusterize(indices, position, 0, error);
  const e = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]), cell = new Uint16Array(count), sums = new Uint32Array(2 ** 15 + 1);
  for (let t = 0; t < count; t++) {
    const at = (c: number) => ((position[indices[t * 3] * 3 + c] + position[indices[t * 3 + 1] * 3 + c] + position[indices[t * 3 + 2] * 3 + c]) / 3 - lo[c]) / e;
    cell[t] = morton(at(0), at(1), at(2)) >>> 15;
    sums[cell[t] + 1]++;
  }
  for (let k = 0; k < 2 ** 15; k++) sums[k + 1] += sums[k];
  const order = new Uint32Array(count);
  for (let t = 0; t < count; t++) order[sums[cell[t]]++] = t;
  const local = new Int32Array(position.length / 3).fill(-1), out: Cluster[] = [];
  for (let p = 0; p < portions; p++) {
    const mine = order.subarray(Math.floor(count * p / portions), Math.floor(count * (p + 1) / portions)), part = new Uint32Array(mine.length * 3), list: number[] = [];
    mine.forEach((t, i) => { for (let c = 0; c < 3; c++) { const v = indices[t * 3 + c]; if (local[v] < 0) { local[v] = list.length; list.push(v); } part[i * 3 + c] = local[v]; } });
    const points = new Float32Array(list.length * 3);
    list.forEach((v, i) => { points.set(position.subarray(v * 3, v * 3 + 3), i * 3); local[v] = -1; });
    for (const c of clusterize(part, points, 0, error)) { for (let i = 0; i < c.triangles.length; i++) c.triangles[i] = list[c.triangles[i]]; out.push(c); }
  }
  return out;
}

function clusterize(indices: Uint32Array, position: Float32Array, level: number, error: number, sphere?: Sphere): Cluster[] {
  const buffers = Clusterizer.buildMeshlets(indices, position, 3, MAX_VERTICES, CLUSTER_TRIANGLES, 0.25);
  const bounds = Clusterizer.computeMeshletBounds(buffers, position, 3);
  const out: Cluster[] = [];
  for (let m = 0; m < buffers.meshletCount; m++) {
    const vo = buffers.meshlets[m * 4], to = buffers.meshlets[m * 4 + 1], tc = buffers.meshlets[m * 4 + 3];
    const triangles = new Uint32Array(tc * 3);
    for (let i = 0; i < tc * 3; i++) triangles[i] = buffers.vertices[vo + buffers.triangles[to + i]];
    const b = bounds.length !== undefined ? bounds[m] : bounds;
    const s: Sphere = sphere ?? [b.centerX, b.centerY, b.centerZ, b.radius];
    out.push({ triangles, bounds: b, sphere: s, error, parentSphere: s, parentError: ROOT, level });
  }
  return out;
}

function merge(spheres: Sphere[]): Sphere {
  let [x, y, z, r] = spheres[0];
  for (const [sx, sy, sz, sr] of spheres) {
    const dx = sx - x, dy = sy - y, dz = sz - z, d = Math.hypot(dx, dy, dz);
    if (d + sr <= r) continue;
    if (d + r <= sr) { x = sx; y = sy; z = sz; r = sr; continue; }
    const radius = (d + r + sr) / 2, t = (radius - r) / d;
    x += dx * t; y += dy * t; z += dz * t; r = radius;
  }
  return [x, y, z, r * (1 + 1e-6)];
}

function morton(x: number, y: number, z: number) {
  const part = (v: number) => {
    v = Math.min(1023, Math.max(0, Math.floor(v * 1023)));
    v = (v | (v << 16)) & 0x030000ff; v = (v | (v << 8)) & 0x0300f00f; v = (v | (v << 4)) & 0x030c30c3;
    return (v | (v << 2)) & 0x09249249;
  };
  return part(x) | (part(y) << 1) | (part(z) << 2);
}

/**
 * About GROUP clusters each: those that share the most vertices, then the nearest for parts that touch nothing. Of `loose`
 * pieces, as the stones of a street, those next to each other count as well, and a group stays compact: it is decided
 * about as one, by its nearest point, and one that reaches down the street is always near.
 */
function groups(clusters: Cluster[], place: Uint32Array, loose: boolean): number[][] {
  const n = clusters.length;
  if (n <= GROUP) return [clusters.map((_, i) => i)];
  // Which clusters have a corner at each place, in the order of the places.
  let corners = 0;
  for (const c of clusters) corners += c.triangles.length;
  const last = new Int32Array(place.length).fill(-1), places: number[] = [], lists = new Lists(place.length, corners), of = new Uint32Array(corners);
  let uses = 0;
  for (let c = 0; c < n; c++) for (const v of clusters[c].triangles) {
    const p = place[v];
    if (last[p] === c) continue;
    if (last[p] < 0) places.push(p);
    last[p] = c; of[uses] = c; lists.add(p, uses++);
  }
  const near: Map<number, number>[] = Array.from({ length: n }, () => new Map());
  for (const p of places) { const l = lists.get(p).map(u => of[u]); if (l.length > 1 && l.length < 32) for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) {
    near[l[i]].set(l[j], (near[l[i]].get(l[j]) ?? 0) + 1);
    near[l[j]].set(l[i], (near[l[j]].get(l[i]) ?? 0) + 1);
  } }
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const at = new Float64Array(4 * n);
  clusters.forEach(({ bounds: b }, i) => {
    at.set([b.centerX, b.centerY, b.centerZ, b.radius], 4 * i);
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], at[4 * i + k]); hi[k] = Math.max(hi[k], at[4 * i + k]); }
  });
  const between = (a: number, b: number) => Math.hypot(at[4 * a] - at[4 * b], at[4 * a + 1] - at[4 * b + 1], at[4 * a + 2] - at[4 * b + 2]);
  // Those around a cluster, whether they touch it or not.
  const usual = clusters.map(({ bounds }) => bounds.radius).sort((a, b) => a - b)[n >> 1] || 1, side = 3 * usual, cells = new Map<number, number[]>();
  const wide = [0, 1, 2].map(k => Math.floor((hi[k] - lo[k]) / side) + 3), cell = (c: number, x: number, y: number, z: number) => Math.floor((at[4 * c] - lo[0]) / side) + 1 + x + wide[0] * (Math.floor((at[4 * c + 1] - lo[1]) / side) + 1 + y + wide[1] * (Math.floor((at[4 * c + 2] - lo[2]) / side) + 1 + z));
  if (loose) for (let c = 0; c < n; c++) { const key = cell(c, 0, 0, 0), l = cells.get(key); if (l) l.push(c); else cells.set(key, [c]); }
  const around = (c: number) => {
    const out: number[] = [];
    for (let x = -1; x < 2; x++) for (let y = -1; y < 2; y++) for (let z = -1; z < 2; z++) for (const o of cells.get(cell(c, x, y, z)) ?? []) if (o !== c) out.push(o);
    return out;
  };
  const e = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9);
  const key = clusters.map((_, i) => morton((at[4 * i] - lo[0]) / e, (at[4 * i + 1] - lo[1]) / e, (at[4 * i + 2] - lo[2]) / e));
  const order = key.map((_, i) => i).sort((a, b) => key[a] - key[b]);
  const owner = new Int32Array(n).fill(-1), out: number[][] = [];
  let cursor = 0;
  for (const seed of order) {
    if (owner[seed] >= 0) continue;
    const group = [seed], weight = new Map<number, number>(), middle = [at[4 * seed], at[4 * seed + 1], at[4 * seed + 2]];
    let size = at[4 * seed + 3];
    owner[seed] = out.length;
    const add = (c: number) => {
      for (const [k, w] of near[c]) if (owner[k] < 0) weight.set(k, (weight.get(k) ?? 0) + w);
      // As much as one vertex in common where they are at the same place.
      if (loose) for (const k of around(c)) if (owner[k] < 0) { const d = between(c, k), r = at[4 * c + 3] + at[4 * k + 3]; if (d < r) weight.set(k, (weight.get(k) ?? 0) + 1 - d / r); }
    };
    add(seed);
    while (group.length < GROUP) {
      let best = -1, top = 0;
      // A neighbour counts for less the further it is from the middle of what the group will cover.
      for (const [k, w] of weight) if (owner[k] < 0) {
        const d = Math.hypot(at[4 * k] - middle[0], at[4 * k + 1] - middle[1], at[4 * k + 2] - middle[2]) / (2 * size || 1), score = loose ? w / (1 + d * d) : w;
        if (score > top) { best = k; top = score; }
      }
      if (best < 0) {
        while (cursor < n && owner[order[cursor]] >= 0) cursor++;
        let d = Infinity;
        for (let i = cursor, seen = 0; i < n && seen < 16; i++) {
          const c = order[i];
          if (owner[c] >= 0) continue;
          seen++;
          const q = between(c, seed);
          if (q < d) { d = q; best = c; }
        }
        // What is left lies elsewhere. A few that stand alone have to go together all the same, or nothing gets fewer.
        if (best < 0 || (loose && group.length >= GROUP / 4 && d > 8 * size)) break;
      }
      owner[best] = out.length; weight.delete(best); group.push(best); add(best);
      for (let k = 0; k < 3; k++) middle[k] += (at[4 * best + k] - middle[k]) / group.length;
      size += (at[4 * best + 3] - size) / group.length;
    }
    out.push(group);
  }
  // A last group of one or two clusters has nothing to halve. The one before takes them, or of loose pieces the nearest.
  if (!loose) { if (out.length > 1 && out[out.length - 1].length < GROUP / 4) out[out.length - 2].push(...out.pop()!); return out; }
  for (let g = 0; g < out.length; g++) if (out[g].length < GROUP / 4) for (const c of out[g].splice(0)) {
    let best = -1, d = Infinity;
    for (const k of [...near[c].keys(), ...around(c)]) if (owner[k] !== g && out[owner[k]].length && out[owner[k]].length < GROUP * 1.5) { const q = between(c, k); if (q < d) { d = q; best = owner[k]; } }
    if (best < 0) { out[g].push(c); continue; }
    owner[c] = best;
    out[best].push(c);
  }
  return out.filter(g => g.length);
}

export type Built = { record: MeshRecord; bytes: Uint8Array };
/** The clusters of a mesh before they are written: vertices were added, and `source` says which of the input each is like. */
export type Dag = { clusters: DagCluster[]; position: Float32Array; normal: Float32Array; uv?: Float32Array; source: Uint32Array; frame: Frame };
export type DagCluster = Pick<Cluster, "triangles" | "bounds" | "sphere" | "error" | "parentSphere" | "parentError" | "level">;

export function buildVirtualMesh(mesh: MeshData, options: BuildOptions = {}): Built {
  const { clusters, position, normal, source, frame } = buildDag(mesh, options);
  return pack(clusters as Cluster[], mesh, position, normal, source, options, frame);
}

export function buildDag(mesh: MeshData, options: BuildOptions = {}): Dag {
  if (options.blend !== undefined && (!Number.isFinite(options.blend) || options.blend <= 0))
    throw new RangeError("blend must be a positive distance in metres");
  if (options.aggregate) return crowd(mesh, options, options.aggregate);
  const { remap, source } = weld(mesh, options.extra), n = source.length;
  // Vertices are added where triangles of one material reach a corner that only others have, or need another normal.
  let position = new Float32Array(n * 3), normal = new Float32Array(n * 3), size = n;
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) { position[i * 3 + c] = mesh.position[source[i] * 3 + c] + 0; normal[i * 3 + c] = mesh.normal[source[i] * 3 + c]; }
  const w = { normal: 0.02, uv: 0, surf: 0.05, paint: 0.05, ...options.weights };
  // Attributes of the collapse cost: normal, uv, surf, paint. meshoptimizer scales them by the weights as positions.
  const { extra, joints, outer, gap } = options;
  const width = 3 + (w.uv ? 2 : 0) + (w.surf && mesh.surf ? 4 : 0) + (w.paint && mesh.paint ? 4 : 0) + (extra?.size ?? 0);
  let attributes = new Float32Array(n * width); const weights: number[] = [w.normal, w.normal, w.normal];
  if (w.uv) weights.push(w.uv, w.uv);
  if (w.surf && mesh.surf) weights.push(w.surf, w.surf, w.surf, w.surf * 4);
  if (w.paint && mesh.paint) weights.push(w.paint, w.paint, w.paint, w.paint);
  if (extra) weights.push(...extra.weights);
  for (let i = 0; i < n; i++) {
    const s = source[i];
    let o = i * width;
    for (let c = 0; c < 3; c++) attributes[o++] = mesh.normal[s * 3 + c];
    if (w.uv) for (let c = 0; c < 2; c++) attributes[o++] = mesh.uv?.[s * 2 + c] ?? 0;
    if (w.surf && mesh.surf) for (let c = 0; c < 4; c++) attributes[o++] = mesh.surf[s * 4 + c] / 255;
    if (w.paint && mesh.paint) for (let c = 0; c < 4; c++) attributes[o++] = mesh.paint[s * 4 + c] / 255;
    if (extra) for (let c = 0; c < extra.size; c++) attributes[o++] = extra.data[s * extra.size + c];
  }
  // The texture of each vertex, and of the input the triangle that says most about how it goes on, of those that each is a
  // corner of: the one that is widest where it is narrow. Along a sliver nobody can tell.
  let chart = extra && mesh.uv ? new Float32Array(n * 2) : undefined;
  const faces = new Int32Array(chart ? mesh.position.length / 3 : 0), sizes = new Float32Array(faces.length);
  if (chart) {
    for (let i = 0; i < n; i++) chart.set(mesh.uv!.subarray(source[i] * 2, source[i] * 2 + 2), i * 2);
    for (let t = 0; t < mesh.index.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map(k => mesh.index[t + k] * 3), P = mesh.position, u = [0, 1, 2].map(k => P[b + k] - P[a + k]), v = [0, 1, 2].map(k => P[c + k] - P[a + k]);
      const twice = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
      const narrow = twice / (Math.max(Math.hypot(u[0], u[1], u[2]), Math.hypot(v[0], v[1], v[2]), Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2])) || 1);
      for (let k = 0; k < 3; k++) { const i = mesh.index[t + k]; for (const j of [i, source[remap[i]]]) if (narrow > sizes[j]) { sizes[j] = narrow; faces[j] = t; } }
    }
  }
  /** What the attributes of these triangles cost. A stripe of another colour that goes is no dent, but an error as wide as
   *  the stripe: where colours meet, they count as much as the smaller patch is wide, times how much they differ. What
   *  hardly differs, as one stone from the next, keeps the weight it was given. And the borders of patches that count for
   *  more than the error a level may have are lines, which `held` says of their corners: to move them costs too. */
  const weigh = (index: Uint32Array, p: Float32Array, a: Float32Array, at: (corner: number) => number, limit: number, held: Uint8Array) => {
    const out = weights.slice();
    if (!extra?.hue) return out;
    const from = width - extra.size, to = from + extra.hue, apart = (i: number, j: number) => { let d = 0; for (let c = from; c < to; c++) d = Math.max(d, Math.abs(a[i * width + c] - a[j * width + c])); return d; };
    const long = (i: number, j: number) => Math.hypot(p[i * 3] - p[j * 3], p[i * 3 + 1] - p[j * 3 + 1], p[i * 3 + 2] - p[j * 3 + 2]);
    const hues = new Map<string, number>(), hue = Array.from({ length: a.length / width }, (_, i) => { const key = Array.from(a.subarray(i * width + from, i * width + to), c => Math.round(Math.sqrt(Math.max(0, c)) * HUES)).join(); let h = hues.get(key); if (h === undefined) hues.set(key, h = hues.size); return h; });
    // The area of each colour and the length of its borders. An edge along which a colour changes is as wide as it is long.
    const area = new Float64Array(hues.size), line = new Float64Array(hues.size), open = new Map<string, [number, number]>(), borders: [number, number, number, number, number[]][] = [];
    let sum = 0, all = 0;
    for (let t = 0; t < index.length; t += 3) {
      const third = triangleArea(p, index[t], index[t + 1], index[t + 2]) / 3;
      for (let k = 0; k < 3; k++) {
        const i = index[t + k], j = index[t + (k + 1) % 3], l = long(i, j), d = apart(i, j);
        area[hue[i]] += third; sum += l * d * d * l; all += l * d;
        const x = at(i), y = at(j), key = x < y ? `${x},${y}` : `${y},${x}`, other = open.get(key);
        if (!other) { open.set(key, x < y ? [i, j] : [j, i]); continue; }
        const [u, v] = x < y ? [i, j] : [j, i], off = Math.max(apart(u, other[0]), apart(v, other[1]));
        open.delete(key);
        if (hue[u] !== hue[other[0]]) { line[hue[u]] += l; line[hue[other[0]]] += l; borders.push([hue[u], hue[other[0]], l, off, [u, v, ...other]]); }
      }
    }
    for (const [u, v, l, d, corners] of borders) {
      const counts = Math.min(1, 1.5 * d) ** 2 * Math.min(2 * area[u] / line[u], 2 * area[v] / line[v]);
      sum += l * counts; all += l * d;
      if (counts > limit) for (const i of corners) held[i] |= PROTECT;
    }
    if (all) for (let c = from; c < to; c++) out[c] = Math.max(weights[c], sum / all);
    return out;
  };
  let index = new Uint32Array(mesh.index.length), corners = 0;
  const { id, count } = placeIds(position);
  let places = count, place = id, like = source, local = new Int32Array(n).fill(-1), closed = new Uint32Array(n), honest = new Uint8Array(n);
  // Vertices that differ in their normals alone are one to the simplifier: a crease is no seam.
  const s32 = mesh.surf && new Uint32Array(mesh.surf.slice().buffer), p32 = mesh.paint && new Uint32Array(mesh.paint.slice().buffer), kinds = new Map<number | string, number>();
  const kind = (v: number, at = place[v]) => {
    // (Nothing else tells them apart.)
    if (!extra && !mesh.surf && !mesh.uv && !mesh.paint) return at;
    const s = like[v], surf = s32 ? s32[s] : 0, pictured = mesh.uv && (mesh.uv[s * 2] || mesh.uv[s * 2 + 1]);
    const key = extra ? `${at},${Array.from(extra.data.subarray(s * extra.size, s * extra.size + extra.hue), c => Math.round(Math.sqrt(Math.max(0, c)) * HUES)).join()}` : pictured ? `${at},${surf},${mesh.uv![s * 2]},${mesh.uv![s * 2 + 1]},${p32?.[s]}` : at < 2 ** 21 ? at * 2 ** 32 + surf : `${at},${surf}`;
    let k = kinds.get(key); if (k === undefined) kinds.set(key, k = kinds.size); return k;
  };
  for (let i = 0; i < n; i++) closed[i] = kind(i);
  for (let t = 0; t < mesh.index.length; t += 3) {
    const a = remap[mesh.index[t]], b = remap[mesh.index[t + 1]], c = remap[mesh.index[t + 2]];
    if (place[a] !== place[b] && place[b] !== place[c] && place[a] !== place[c]) { index[corners++] = a; index[corners++] = b; index[corners++] = c; }
  }
  index = index.slice(0, corners);
  if (!index.length) throw new Error(`${options.name ?? "mesh"}: no triangles`);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const v of index) for (let c = 0; c < 3; c++) { const p = position[v * 3 + c]; if (p < lo[c]) lo[c] = p; if (p > hi[c]) hi[c] = p; }
  const center: [number, number, number] = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  let radius = 0;
  for (const v of index) radius = Math.max(radius, Math.hypot(position[v * 3] - center[0], position[v * 3 + 1] - center[1], position[v * 3 + 2] - center[2]));
  // three.js tests an object's bands against a sphere of twice its radius. No group may reach past it.
  const largest: Sphere = [...center, radius * 2];

  const base = Math.fround(options.error ?? 0);
  const all: Cluster[] = [];
  let current = clusterizeAll(index, position, base, lo, hi);
  let owner = new Int32Array(places), locked = new Uint8Array(places);
  /** A new vertex at the place of one, in all else like another, with its own normal and texture if they are given. */
  const mixed = (at: number, as: number, facing?: readonly number[], texture?: readonly number[]) => {
    if (size === place.length) {
      const wide = <T extends Float32Array | Uint32Array | Int32Array | Uint8Array>(a: T, k: number, rest = 0): T => { const o = new (a.constructor as any)(size * 2 * k) as T; if (rest) o.fill(rest); o.set(a as any); return o; };
      position = wide(position, 3); normal = wide(normal, 3); attributes = wide(attributes, width); place = wide(place, 1); like = wide(like, 1); local = wide(local, 1, -1); closed = wide(closed, 1); honest = wide(honest, 1); chart &&= wide(chart, 2);
    }
    position.copyWithin(size * 3, at * 3, at * 3 + 3); attributes.copyWithin(size * width, as * width, as * width + width); place[size] = place[at]; like[size] = like[as];
    if (facing) { normal.set(facing, size * 3); attributes.set(facing, size * width); } else { normal.copyWithin(size * 3, as * 3, as * 3 + 3); honest[size] = honest[as]; }
    if (chart) { if (texture) chart.set(texture, size * 2); else chart.copyWithin(size * 2, as * 2, as * 2 + 2); }
    closed[size] = kind(size); return size++;
  };
  /** The same vertex at a place of its own. */
  const moved = (v: number, at: ArrayLike<number>) => { const o = mixed(v, v); position.set(at, o * 3); place[o] = places++; closed[o] = kind(o); return o; };
  /** What the simplifier left, `heads` being one vertex of each closed kind, as triangles that are each of one material.
   *  Where lines between materials were crossed, a corner may have been left with the stuff of its neighbour. */
  const layer = (v: number) => mesh.surf ? mesh.surf[like[v] * 4 + 3] : 0;
  const sorted = (triangles: Uint32Array, heads: number[]) => {
    const out = new Uint32Array(triangles.length); let there: Map<number, number> | undefined;
    for (let t = 0; t < triangles.length; t += 3) {
      const v = [heads[triangles[t]], heads[triangles[t + 1]], heads[triangles[t + 2]]], l = v.map(layer), k = l[0] !== l[1] && l[1] === l[2] ? 1 : 0;
      for (let c = 0; c < 3; c++) {
        if (l[c] === l[k]) { out[t + c] = v[c]; continue; }
        if (!there) { there = new Map(); for (const u of heads) { const key = place[u] * 256 + layer(u); if (!there.has(key)) there.set(key, u); } }
        const key = place[v[c]] * 256 + l[k]; let u = there.get(key); if (u === undefined) { there.set(key, u = mixed(v[c], v[k])); wedge(u); } out[t + c] = u;
      }
    }
    return out;
  };
  /** Vertices of each closed kind. */
  const wedges = new Lists(n, n), wedge = (v: number) => wedges.add(closed[v], v);
  for (let i = 0; i < n; i++) wedge(i);
  /** The triangle of the input that a vertex has its looks from: which way it faces, and how its texture goes on. */
  const origin = (v: number) => {
    const t = faces[like[v]], P = mesh.position, U = mesh.uv!, [a, b, c] = [mesh.index[t], mesh.index[t + 1], mesh.index[t + 2]];
    const u = [0, 1, 2].map(k => P[b * 3 + k] - P[a * 3 + k]), w = [0, 1, 2].map(k => P[c * 3 + k] - P[a * 3 + k]);
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], area = Math.hypot(n[0], n[1], n[2]) || 1;
    const dot = (x: number[], y: number[]) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2], uu = dot(u, u), uw = dot(u, w), ww = dot(w, w), det = uu * ww - uw * uw;
    return {
      area, way: n.map(x => x / area), sliver: det <= SLIVER * uu * ww,
      at: (p: number) => {
        const d = [0, 1, 2].map(k => position[p * 3 + k] - P[a * 3 + k]), du = dot(d, u), dw = dot(d, w), s = (ww * du - uw * dw) / det, r = (uu * dw - uw * du) / det;
        return [0, 1].map(k => U[a * 2 + k] + s * (U[b * 2 + k] - U[a * 2 + k]) + r * (U[c * 2 + k] - U[a * 2 + k]));
      },
    };
  };
  /** Gives the corners of a new triangle the light and the texture of the face that it stands for: of those that met at its
   *  corners the one that looks its way. */
  const dress = (t: Uint32Array, i: number, way: number[], facing: [number, number, number][]) => {
    const best: number[] = [];
    let from: ReturnType<typeof origin> | undefined, most = -9;
    for (let k = 0; k < 3; k++) {
      const n = facing[k];
      let one = t[i + k], top = -9, its: ReturnType<typeof origin> | undefined;
      for (const w of wedges.get(closed[t[i + k]])) {
        const d = normal[w * 3] * n[0] + normal[w * 3 + 1] * n[1] + normal[w * 3 + 2] * n[2];
        if (d + 1.05 < top) continue;
        const o = origin(w), score = d + o.way[0] * way[0] + o.way[1] * way[1] + o.way[2] * way[2] + (outer ? 0.1 * outer[like[w]] : 0);
        if (score > top) { top = score; one = w; its = o; }
      }
      best.push(one);
      const along = its!.way[0] * way[0] + its!.way[1] * way[1] + its!.way[2] * way[2] + Math.min(0.02, its!.area) - Number(its!.sliver);
      if (along > most) { most = along; from = its; }
    }
    // Where all three have the same map it is kept: on something round it does not go on in a straight line.
    const on = [0, 1, 2].map(k => from!.sliver ? [chart![best[k] * 2], chart![best[k] * 2 + 1]] : from!.at(best[k])), wide = Math.max(...[0, 1, 2].flatMap(k => [0, 1].map(c => Math.abs(on[k][c] - on[(k + 1) % 3][c]))));
    for (let k = 0; k < 3; k++) {
      const w = best[k], n = facing[k], fits = (v: number) => { const d = normal[v * 3] * n[0] + normal[v * 3 + 1] * n[1] + normal[v * 3 + 2] * n[2]; return d >= (honest[v] ? TRUE : ALIKE); };
      const off = Math.max(Math.abs(chart![w * 2] - on[k][0]), Math.abs(chart![w * 2 + 1] - on[k][1])), uv = off <= 0.02 + 0.25 * wide ? [chart![w * 2], chart![w * 2 + 1]] : on[k];
      let same = -1;
      for (const v of [w, ...wedges.get(closed[t[i + k]])]) if (fits(v) && Math.abs(chart![v * 2] - uv[0]) < 0.01 && Math.abs(chart![v * 2 + 1] - uv[1]) < 0.01) { same = v; break; }
      if (same < 0) wedge(same = mixed(w, w, fits(w) ? undefined : n, uv));
      t[i + k] = same;
    }
  };
  /** Gives the corners of new triangles their normals, from all faces of this level that meet there. */
  const shade = (fresh: Uint32Array[], rest: Uint32Array[], judge = false) => {
    const all = [...fresh, ...rest], count = all.reduce((s, t) => s + t.length, 0) / 3, face = new Float32Array(count * 3), weight = new Float32Array(count * 3), first = new Uint32Array(places + 1);
    for (const t of all) for (const v of t) first[place[v] + 1]++;
    for (let i = 0; i < places; i++) first[i + 1] += first[i];
    const at = first.slice(), corners = new Uint32Array(count * 3); let f = 0;
    for (const t of all) for (let i = 0; i < t.length; i += 3, f++) {
      const p = [t[i] * 3, t[i + 1] * 3, t[i + 2] * 3], e = [0, 1, 2].map(k => [0, 1, 2].map(c => position[p[(k + 1) % 3] + c] - position[p[k] + c])), L = e.map(q => Math.hypot(q[0], q[1], q[2]) || 1e-12);
      const nx = e[0][1] * e[1][2] - e[0][2] * e[1][1], ny = e[0][2] * e[1][0] - e[0][0] * e[1][2], nz = e[0][0] * e[1][1] - e[0][1] * e[1][0], area = Math.hypot(nx, ny, nz);
      if (area > 0) { face[f * 3] = nx / area; face[f * 3 + 1] = ny / area; face[f * 3 + 2] = nz / area; }
      for (let k = 0; k < 3; k++) { const a = e[k], b = e[(k + 2) % 3]; weight[f * 3 + k] = area * Math.acos(Math.max(-1, Math.min(1, -(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (L[k] * L[(k + 2) % 3])))); corners[at[place[t[i + k]]]++] = f * 3 + k; }
    }
    f = 0;
    for (const t of fresh) for (let i = 0; i < t.length; i += 3, f++) {
      const fx = face[f * 3], fy = face[f * 3 + 1], fz = face[f * 3 + 2]; if (!fx && !fy && !fz) continue;
      const facing: [number, number, number][] = [];
      for (let k = 0; k < 3; k++) {
        const v = t[i + k], p = place[v]; let x = 0, y = 0, z = 0;
        for (let j = first[p]; j < first[p + 1]; j++) { const c = corners[j], g = Math.floor(c / 3) * 3; if (face[g] * fx + face[g + 1] * fy + face[g + 2] * fz >= SMOOTH) { x += face[g] * weight[c]; y += face[g + 1] * weight[c]; z += face[g + 2] * weight[c]; } }
        const l = Math.hypot(x, y, z); if (l > 0) { x /= l; y /= l; z /= l; } else { x = fx; y = fy; z = fz; }
        if (judge) { if (normal[v * 3] * x + normal[v * 3 + 1] * y + normal[v * 3 + 2] * z >= ALIKE) honest[v] = 1; continue; }
        if (chart) { facing.push([x, y, z]); continue; }
        let best = -1, top = -1;
        for (const w of wedges.get(closed[v])) { const d = normal[w * 3] * x + normal[w * 3 + 1] * y + normal[w * 3 + 2] * z; if (d > top && d >= (honest[w] ? TRUE : ALIKE)) { top = d; best = w; } }
        if (best < 0) wedge(best = mixed(v, v, [x, y, z]));
        t[i + k] = best;
      }
      if (chart && !judge) dress(t, i, [fx, fy, fz], facing);
    }
  };
  shade([index], [], true);
  /** Ground that each material covers in a group, and the length of its borders to others. */
  const stuff = (v: number) => { const s = like[v] * 4, c = mesh.surf!; return (c[s + 3] << 9) | ((c[s] >> 5) << 6) | ((c[s + 1] >> 5) << 3) | (c[s + 2] >> 5); };
  const ground = (triangles: Uint32Array, heads: number[], outline: boolean) => {
    const out = new Map<number, { area: number; line: number }>(), edges = new Map<number, [number, number]>(), kinds = heads.map(stuff), of = (k: number) => { let g = out.get(k); if (!g) out.set(k, g = { area: 0, line: 0 }); return g; };
    for (let t = 0; t < triangles.length; t += 3) {
      const v = [triangles[t], triangles[t + 1], triangles[t + 2]], p = v.map(i => heads[i] * 3), k = kinds[v[0]] === kinds[v[1]] || kinds[v[0]] === kinds[v[2]] ? kinds[v[0]] : kinds[v[1]] === kinds[v[2]] ? kinds[v[1]] : kinds[v[0]], P = position;
      const ux = P[p[1]] - P[p[0]], uy = P[p[1] + 1] - P[p[0] + 1], uz = P[p[1] + 2] - P[p[0] + 2], vx = P[p[2]] - P[p[0]], vy = P[p[2] + 1] - P[p[0] + 1], vz = P[p[2] + 2] - P[p[0] + 2];
      of(k).area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
      if (outline) for (let e = 0; e < 3; e++) {
        const a = p[e], b = p[(e + 1) % 3], i = place[a / 3], j = place[b / 3], key = Math.min(i, j) * places + Math.max(i, j), had = edges.get(key);
        if (!had) edges.set(key, [k, Math.hypot(P[a] - P[b], P[a + 1] - P[b + 1], P[a + 2] - P[b + 2])]);
        else if (had[0] === k) had[0] = -1; else if (had[0] >= 0) { of(k).line += had[1]; of(had[0]).line += had[1]; had[0] = -1; }
      }
    }
    return out;
  };
  /** The same for one cluster. */
  const covers = (c: Cluster) => { const out = new Map<number, number>(); for (const [k, g] of ground(Uint32Array.from(c.triangles.keys()), Array.from(c.triangles), false)) out.set(k, g.area); return out; };
  /** Hands the ground of a group on to its new clusters. That of a material that is gone goes to the others. */
  const share = (parts: Cluster[], truth: Map<number, number>) => {
    const each = parts.map(covers), all = new Map<number, number>(); let whole = 0, left = 0;
    for (const m of each) for (const [k, a] of m) all.set(k, (all.get(k) ?? 0) + a);
    for (const [k, a] of truth) { whole += a; if (all.get(k)) left += a; }
    parts.forEach((c, i) => { c.truth = new Map(); for (const [k, a] of each[i]) if (all.get(k)) c.truth.set(k, (left ? (truth.get(k) ?? 0) * whole / left : all.get(k)!) * a / all.get(k)!); });
  };
  const lengths: number[] = []; for (let t = 0; t < index.length; t += 3 * Math.max(1, Math.floor(index.length / 30000))) { const a = index[t] * 3, b = index[t + 1] * 3; lengths.push(Math.hypot(position[a] - position[b], position[a + 1] - position[b + 1], position[a + 2] - position[b + 2])); }
  let limit = Math.max(lengths.sort((a, b) => a - b)[lengths.length >> 1] * START, base * 0.5, radius * 1e-6);
  for (let level = 0, most = options.levels ?? 64; level < most && current.length > 1; level++) {
    // Once a material edge can be lost, coarsen the entire mesh together.
    // There is then no neighbouring group whose side of a seam must stay in place.
    const blend = !!mesh.surf && !joints && !extra && limit > (options.blend ?? Infinity);
    const sets = blend ? [Array.from(current.keys())] : groups(current, place, joints !== undefined);
    if (places > owner.length) { owner = new Int32Array(places * 2); locked = new Uint8Array(places * 2); }
    owner.fill(-1); locked.fill(0);
    sets.forEach((set, g) => { for (const c of set) for (const v of current[c].triangles) { const p = place[v]; if (owner[p] === -1) owner[p] = g; else if (owner[p] !== g) locked[p] = 1; } });
    const next: Cluster[] = [], made: { triangles: Uint32Array; error: number; sphere: Sphere; truth?: Map<number, number> }[] = [];
    let progress = 0;
    for (const set of sets) {
      const children = set.map(c => current[c]), vertices: number[] = [], heads: number[] = [], slots = new Map<number, number>();
      let total = 0;
      for (const c of children) total += c.triangles.length;
      const indices = new Uint32Array(total);
      let k = 0;
      for (const c of children) for (const v of c.triangles) {
        if (local[v] < 0) { vertices.push(v); let s = slots.get(closed[v]); if (s === undefined) { slots.set(closed[v], s = heads.length); heads.push(v); } local[v] = s; }
        indices[k++] = local[v];
      }
      const lp = new Float32Array(heads.length * 3), la = new Float32Array(heads.length * width), lock = new Uint8Array(heads.length);
      heads.forEach((v, i) => { lp.set(position.subarray(v * 3, v * 3 + 3), i * 3); la.set(attributes.subarray(v * width, v * width + width), i * width); lock[i] = locked[place[v]]; });
      // A closed vertex has the middle of its normals, and of all else that may differ.
      const many = new Uint32Array(heads.length), columns = extra ? width : 3;
      for (const v of vertices) { const h = local[v], i = h * width; many[h]++; if (heads[h] !== v) for (let c = 0; c < columns; c++) la[i + c] += attributes[v * width + c]; local[v] = -1; }
      for (let i = 0; i < la.length; i += width) { const l = Math.hypot(la[i], la[i + 1], la[i + 2]) || 1; for (let c = 0; c < 3; c++) la[i + c] /= l; for (let c = 3; c < columns; c++) la[i + c] /= many[i / width]; }
      // Seams of normals and uv may be crossed. A line between two materials is an outline: corners go along it only.
      const outline = (from: number[], lock: Uint8Array, at = (i: number) => place[from[i]]) => {
        const first = new Map<number, number>();
        from.forEach((v, i) => { const o = first.get(at(i)); if (o === undefined) first.set(at(i), i); else if (stuff(from[o]) !== stuff(v)) { lock[o] |= PROTECT; lock[i] |= PROTECT; } });
        return lock;
      };
      if (mesh.surf && !blend) outline(heads, lock);
      let simple: Uint32Array | undefined, error = 0, unfair = false, used = heads;
      const several = mesh.surf && !blend && heads.some(v => stuff(v) !== stuff(heads[0])), was = several && ground(indices, heads, true), truth = new Map<number, number>();
      if (was) {
        for (const c of children) for (const [k, a] of c.truth ?? covers(c)) truth.set(k, (truth.get(k) ?? 0) + a);
        // Folds have been ironed out since: only the shares are of the mesh itself.
        let now = 0, then = 0; for (const g of was.values()) now += g.area; for (const a of truth.values()) then += a;
        for (const [k, a] of truth) truth.set(k, a * now / (then || 1));
      }
      /** Whether every material covers what it should. One as thin as the error may go. */
      const fair = (got: Uint32Array, e: number, from: number[], gone?: Set<number>) => {
        if (!was) return true;
        const now = ground(got, from, false); let given = 0;
        if (gone) for (const k of gone) given += truth.get(k) ?? 0;
        for (const [k, a] of truth) {
          if (gone?.has(k)) continue;
          const g = was.get(k), area = now.get(k)?.area ?? 0, line = g?.line ?? 0, own = SHARE * a, slack = own + Math.min(CREEP * limit * line, a);
          if (area > a + given + own + Math.min(CREEP * e * line, a) + e * e) return false;
          if (g && area < Math.min(a, g.area) - slack - 10 * limit * limit && g.area > limit * line && line > 0) return false;
        }
        return true;
      };
      const offer = (got: Uint32Array, e: number, from = heads, gone?: Set<number>) => {
        // Nothing may be left of a group: it was all smaller than the error. The mesh itself never goes.
        if (got.length > total * KEEP || (!got.length && sets.length < 2)) return;
        const enough = got.length <= total * ENOUGH, had = simple && simple.length <= total * ENOUGH;
        if (!simple || (enough && had ? e < error : got.length < simple.length)) { if (fair(got, e, from, gone)) { simple = got; error = e; used = from; } else unfair = true; }
      };
      /**
       * A small piece may go as a whole ("Prune"), but not one that goes on in the next group: that has the rest of it, and
       * there would be a hole. The simplifier drops those too, so they are put back.
       */
      const rejoin = (all: Uint32Array, got: Uint32Array, from: number[], lock: Uint8Array) => {
        if (got.length === all.length) return got;
        const up = new Int32Array(from.length), first = new Map<number, number>(), root = (i: number) => { while (up[i] !== i) i = up[i] = up[up[i]]; return i; };
        from.forEach((v, i) => { const o = first.get(place[v]); if (o === undefined) first.set(place[v], i); up[i] = o ?? i; });
        for (let i = 0; i < all.length; i += 3) { const a = root(all[i]); up[root(all[i + 1])] = a; up[root(all[i + 2])] = a; }
        const state = new Uint8Array(from.length);
        lock.forEach((l, i) => { if (l & 1) state[root(i)] = 1; });
        for (const i of got) state[root(i)] = 0;
        const back: number[] = [];
        for (let i = 0; i < all.length; i += 3) if (state[root(all[i])]) back.push(all[i], all[i + 1], all[i + 2]);
        if (!back.length) return got;
        const out = new Uint32Array(got.length + back.length); out.set(got); out.set(back, got.length); return out;
      };
      if (joints) {
        const first = new Map<number, number>(), head = heads.map((v, i) => { const o = first.get(place[v]); if (o === undefined) first.set(place[v], i); return o ?? i; });
        const joined = join({
          indices, position: lp, look: la, width, head, lock, rank: i => outer ? outer[like[heads[i]]] : 0, kind: (i, at) => kind(heads[i], place[heads[at]]),
          gap: gap && ((v, error) => gap(v.flatMap(i => [lp[i * 3], lp[i * 3 + 1], lp[i * 3 + 2]]), [like[heads[v[0]]], like[heads[v[1]]], like[heads[v[2]]]], error)),
        }, limit, joints);
        if (joined) {
          const { triangles, corners, position: q, moved: has } = joined, p1 = new Float32Array(corners.length * 3), a1 = new Float32Array(corners.length * width), l1 = new Uint8Array(corners.length);
          // A corner has the middle of all that it is like.
          corners.forEach(({ like: all, at }, o) => {
            p1.set(q.subarray(at * 3, at * 3 + 3), o * 3); l1[o] = lock[at] & 1;
            for (const i of all) { l1[o] |= lock[i] & PROTECT; for (let c = 0; c < width; c++) a1[o * width + c] += la[i * width + c] / all.length; }
            const n = o * width, l = Math.hypot(a1[n], a1[n + 1], a1[n + 2]) || 1; for (let c = 0; c < 3; c++) a1[n + c] /= l;
          });
          const looks = corners.map(c => heads[c.like[0]]), at = corners.map(c => heads[c.at]);
          if (mesh.surf) outline(looks, l1, o => place[at[o]]);
          let got: Uint32Array = Uint32Array.from(triangles), e = 0;
          if (triangles.length) {
            const all = got;
            const costs = weigh(all, p1, a1, o => corners[o].at, limit, l1);
            [got, e] = Simplifier.simplifyWithAttributes(all, p1, 3, a1, width, costs, l1, 0, limit, ["ErrorAbsolute", ...WAYS[1].slice(1)]) as [Uint32Array, number];
            got = rejoin(all, got, at, l1);
          }
          if (got.length <= total * KEEP && (got.length || sets.length > 1)) {
            // Those that moved are new vertices: the finer clusters still have them where they were. Each comes with all that
            // it was a corner of, so that a face finds the light of what looked its way.
            const from: number[] = new Array(corners.length).fill(-1), there = new Map<number, number>();
            for (const o of got) {
              if (from[o] >= 0) continue;
              const { at: a, like: all } = corners[o], stays = !has(a);
              let one = there.get(a); if (one === undefined) there.set(a, one = stays ? heads[a] : moved(heads[a], q.subarray(a * 3, a * 3 + 3)));
              const seen = new Set<string>();
              for (const i of all) for (const v of wedges.get(closed[heads[i]]).slice(0, 8)) {
                if (stays && place[v] === place[one]) { if (from[o] < 0) from[o] = v; continue; }
                const key = [0, 1, 2].map(c => Math.round(normal[v * 3 + c] * 8)).join(); if (seen.has(key)) continue; seen.add(key);
                const u = mixed(one, v); wedge(u); if (from[o] < 0) from[o] = u;
              }
            }
            simple = got; used = from; error = Math.max(e, joined.error);
          }
        }
      }
      if (blend) {
        const [got, e]: [Uint32Array, number] = Simplifier.simplifyWithAttributes(indices, lp, 3, la, width, weights.map(w => w * 0.25), lock, 0, limit, ["ErrorAbsolute", "Permissive", "Prune"]);
        offer(got, e);
      }
      for (let bound = limit; !blend && !simple && bound > limit * 0.2; bound *= 0.5) {
        unfair = false;
        const held = lock.slice(), costs = weigh(indices, lp, la, i => place[heads[i]], bound, held);
        for (const [strength, ...extra] of WAYS) {
          const [got, e]: [Uint32Array, number] = Simplifier.simplifyWithAttributes(indices, lp, 3, la, width, costs.map(w => w * strength), held, 0, bound, ["ErrorAbsolute", ...extra]);
          offer(rejoin(indices, got, heads, lock), e);
        }
        if (!unfair) break;
      }
      // A joint, a frame or a stripe that is thinner than the error is taken for what it lies in, and all of it can go.
      // What covers much of the place gives it its colour, and goes later.
      let floor = 0; if (was) for (const g of was.values()) floor += g.area;
      const across = (g: { area: number; line: number }) => 2 * g.area / g.line * (1 + TINT * g.area / floor), thin = was && [...was].filter(([, g]) => g.line > 0 && across(g) < limit);
      if (thin && thin.length) {
        const main = [...was].reduce((a, b) => b[1].area > a[1].area ? b : a)[0], gone = new Set(thin.map(t => t[0])); gone.delete(main);
        if (gone.size) {
          const from = heads.slice(), at = new Map<number, number>(), kinds = heads.map(stuff), head = kinds.indexOf(main); let strip = 0;
          for (const [k, g] of thin) if (gone.has(k)) strip = Math.max(strip, across(g));
          heads.forEach((v, i) => { if (gone.has(kinds[i])) return; const o = at.get(place[v]); if (o === undefined || (was.get(kinds[i])?.area ?? 0) > (was.get(kinds[o])?.area ?? 0)) at.set(place[v], i); });
          const to = heads.map((v, i) => { if (!gone.has(kinds[i])) return i; let o = at.get(place[v]); if (o === undefined) { at.set(place[v], o = from.length); const u = mixed(v, heads[head]); wedge(u); from.push(u); } return o; });
          // Only what is still used: a vertex of the old material that lies about would hold its place.
          const slot = new Int32Array(from.length).fill(-1), kept: number[] = [], painted = indices.map(i => { const o = to[i]; if (slot[o] < 0) { slot[o] = kept.length; kept.push(o); } return slot[o]; });
          const now = kept.map(o => from[o]), p2 = new Float32Array(now.length * 3), a2 = new Float32Array(now.length * width), l2 = new Uint8Array(now.length);
          now.forEach((v, i) => { p2.set(position.subarray(v * 3, v * 3 + 3), i * 3); a2.set(kept[i] < heads.length ? la.subarray(kept[i] * width, kept[i] * width + width) : attributes.subarray(v * width, v * width + width), i * width); l2[i] = locked[place[v]]; });
          outline(now, l2);
          for (const [strength, ...extra] of WAYS) {
            const [got, e]: [Uint32Array, number] = Simplifier.simplifyWithAttributes(painted, p2, 3, a2, width, weights.map(w => w * strength), l2, 0, limit, ["ErrorAbsolute", ...extra]);
            offer(rejoin(painted, got, now, l2), Math.max(e, strip), now, gone);
          }
        }
      }
      if (!simple && unfair) {
        // The lines between materials stay where they are, and all the rest is simplified.
        const first = new Map<number, number>(), held = lock.slice(); heads.forEach((v, i) => { const p = place[v], o = first.get(p); if (o === undefined) first.set(p, i); else if (stuff(heads[o]) !== stuff(v)) held[o] = held[i] = 1; });
        const [got, e]: [Uint32Array, number] = Simplifier.simplifyWithAttributes(indices, lp, 3, la, width, weights, held, 0, limit, ["ErrorAbsolute", "Prune"]); offer(rejoin(indices, got, heads, lock), e);
      }
      if (options.sloppy && level > 1 && !(simple && simple.length <= total * ENOUGH)) {
        const scale = Simplifier.getScale(lp, 3), [rough, e]: [Uint32Array, number] = Simplifier.simplifySloppy(indices, lp, 3, lock, 0, Math.min(1, limit / scale / 2));
        if (rough.length) offer(rough, e * scale * 2);
      }
      if (!simple) { next.push(...children); continue; }
      progress++;
      let sphere = merge(children.map(c => c.sphere));
      if (Math.hypot(sphere[0] - center[0], sphere[1] - center[1], sphere[2] - center[2]) + sphere[3] > largest[3]) sphere = largest;
      let before = 0;
      for (const c of children) before = Math.max(before, c.error);
      // The collapses are measured against the children, which are already off by `before`.
      // Even an almost planar collapse changes material coverage. Keep that
      // cut out of views with a tighter error allowance.
      const e = Math.fround(Math.max(before * (1 + 1e-5) + EPSILON, before * 0.5 + error * (options.detail ?? 1), blend ? options.blend! : 0));
      for (const c of children) { c.parentSphere = sphere; c.parentError = e; all.push(c); }
      if (!simple.length) continue;
      made.push({ triangles: sorted(simple, used), error: e, sphere, ...(was && { truth }) });
    }
    shade(made.map(m => m.triangles), next.map(c => c.triangles));
    for (const { triangles, error, sphere, truth } of made) {
      const list: number[] = [];
      for (let i = 0; i < triangles.length; i++) { const v = triangles[i]; if (local[v] < 0) { local[v] = list.length; list.push(v); } triangles[i] = local[v]; }
      const points = new Float32Array(list.length * 3);
      list.forEach((v, i) => { points.set(position.subarray(v * 3, v * 3 + 3), i * 3); local[v] = -1; });
      const parts = clusterize(triangles, points, level + 1, error, sphere);
      for (const c of parts) { for (let i = 0; i < c.triangles.length; i++) c.triangles[i] = list[c.triangles[i]]; next.push(c); }
      if (truth) share(parts, truth);
    }
    current = next;
    if (!progress && limit > radius * 8) break;
    limit *= options.growth ?? GROWTH;
  }
  for (const c of current) all.push(c);
  return { clusters: all, position, normal, uv: chart, source: like, frame: { lo, hi, center, radius, base } };
}

function triangleArea(p: ArrayLike<number>, a: number, b: number, c: number): number {
  const at = (v: number, k: number) => p[v * 3 + k] - p[a * 3 + k], [ux, uy, uz, vx, vy, vz] = [at(b, 0), at(b, 1), at(b, 2), at(c, 0), at(c, 1), at(c, 2)];
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
}

function crowd(input: MeshData, options: BuildOptions, share: number): Dag {
  const n = input.position.length / 3, parent = Uint32Array.from({ length: n }, (_, i) => i);
  const find = (i: number) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (let t = 0; t < input.index.length; t += 3) { const a = find(input.index[t]); parent[find(input.index[t + 1])] = a; parent[find(input.index[t + 2])] = a; }
  type Part = { corners: number[]; vertices: number[]; center: [number, number, number]; radius: number; area: number; key: number };
  const byRoot = new Map<number, Part>(), parts: Part[] = [];
  for (let t = 0; t < input.index.length; t += 3) {
    const r = find(input.index[t]);
    let p = byRoot.get(r);
    // A part that has no room in a cluster is cut: then it is several.
    if (!p || p.corners.length === CLUSTER_TRIANGLES * 3 || p.vertices.length > MAX_VERTICES - 3) { byRoot.set(r, p = { corners: [], vertices: [], center: [0, 0, 0], radius: 0, area: 0, key: 0 }); parts.push(p); }
    for (let c = 0; c < 3; c++) {
      const v = input.index[t + c];
      let k = p.vertices.indexOf(v);
      if (k < 0) { k = p.vertices.length; p.vertices.push(v); }
      p.corners.push(k);
    }
  }
  if (!parts.length) throw new Error(`${options.name ?? "mesh"}: no triangles`);
  // Vertices are added for every size a part is drawn at.
  const position: number[] = Array.from(input.position), source: number[] = Array.from({ length: n }, (_, i) => i);
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    for (const v of p.vertices) for (let c = 0; c < 3; c++) p.center[c] += input.position[v * 3 + c] / p.vertices.length;
    for (const v of p.vertices) p.radius = Math.max(p.radius, Math.hypot(...[0, 1, 2].map(c => input.position[v * 3 + c] - p.center[c])));
    for (let i = 0; i < p.corners.length; i += 3) p.area += triangleArea(input.position, p.vertices[p.corners[i]], p.vertices[p.corners[i + 1]], p.vertices[p.corners[i + 2]]);
    for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], p.center[c] - p.radius); hi[c] = Math.max(hi[c], p.center[c] + p.radius); }
  }
  const extent = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9), area = parts.reduce((s, p) => s + p.area, 0);
  // The size that counts is that of the parts which make up the surface.
  const size = area > 0 ? parts.reduce((s, p) => s + p.radius * 2 * p.area, 0) / area : parts.reduce((s, p) => s + p.radius * 2, 0) / parts.length;
  for (const p of parts) p.key = morton((p.center[0] - lo[0]) / extent, (p.center[1] - lo[1]) / extent, (p.center[2] - lo[2]) / extent);
  const center: [number, number, number] = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  // One by one: an engine takes no more than some 125,000 arguments in a call.
  let radius = 0;
  for (const p of parts) radius = Math.max(radius, Math.hypot(p.center[0] - center[0], p.center[1] - center[1], p.center[2] - center[2]) + p.radius);
  const largest: Sphere = [...center, radius * 2];
  type Group = Cluster & { parts: Part[] };
  const clusters = (list: Part[], level: number, error: number, sphere?: Sphere): Group[] => {
    const out: Group[] = [];
    for (let i = 0; i < list.length;) {
      const mine: Part[] = [], triangles: number[] = [];
      let vertices = 0;
      while (i < list.length && triangles.length + list[i].corners.length <= CLUSTER_TRIANGLES * 3 && vertices + list[i].vertices.length <= MAX_VERTICES) {
        const p = list[i++]; mine.push(p); vertices += p.vertices.length;
        for (const c of p.corners) triangles.push(p.vertices[c]);
      }
      const [x, y, z, r] = merge(mine.map(p => [...p.center, p.radius] as Sphere)), s: Sphere = sphere ?? [x, y, z, r];
      out.push({ parts: mine, triangles: Uint32Array.from(triangles), bounds: { centerX: x, centerY: y, centerZ: z, radius: r, coneAxisX: 0, coneAxisY: 0, coneAxisZ: 1, coneCutoff: 1 }, sphere: s, error, parentSphere: s, parentError: ROOT, level });
    }
    return out;
  };
  const base = Math.fround(options.error ?? 0), all: Cluster[] = [];
  let current = clusters([...parts].sort((a, b) => a.key - b.key), 0, base);
  for (let level = 1, most = options.levels ?? 23; level <= most && current.length > 1; level++) {
    const grow = Math.SQRT2, next: Group[] = [], error = Math.fround(base + share * size * grow ** level);
    for (let i = 0; i < current.length;) {
      // The last group takes what would be too few for one of their own.
      const end = current.length - i < GROUP * 1.5 ? current.length : i + GROUP, set = current.slice(i, end), every = set.flatMap(c => c.parts).sort((a, b) => a.key - b.key), seen = every.filter(p => p.area / (2 * p.radius) > error * 0.2), list = seen.length ? seen : every;
      i = end;
      // Neighbours along the curve are neighbours in space: one of each two stays, by turns the first and the second.
      const kept = list.filter((_, k) => k % 2 === (k >> 1) % 2).map((p): Part => ({
        ...p, radius: p.radius * grow, area: p.area * 2,
        vertices: p.vertices.map(v => { const at = position.length / 3; for (let c = 0; c < 3; c++) position.push(p.center[c] + (position[v * 3 + c] - p.center[c]) * grow); source.push(source[v]); return at; }),
      }));
      let sphere = merge(set.map(c => c.sphere));
      if (Math.hypot(sphere[0] - center[0], sphere[1] - center[1], sphere[2] - center[2]) + sphere[3] > largest[3]) sphere = largest;
      for (const { parts: _, ...c } of set) all.push({ ...c, parentSphere: sphere, parentError: error });
      next.push(...clusters(kept, level, error, sphere));
    }
    current = next;
  }
  for (const { parts: _, ...c } of current) all.push(c);
  const like = (a: Float32Array, k: number) => { const out = new Float32Array(source.length * k); source.forEach((v, i) => { for (let c = 0; c < k; c++) out[i * k + c] = a[v * k + c]; }); return out; };
  return { clusters: all, position: Float32Array.from(position), normal: like(input.normal, 3), uv: input.uv && like(input.uv, 2), source: Uint32Array.from(source), frame: { lo, hi, center, radius: radius * 1.5, base } };
}

function chooseSteps(all: Cluster[], base: number): number[] {
  const errors = [...new Set(all.filter(c => c.parentError < ROOT && c.parentError >= base).map(c => c.parentError))].sort((a, b) => b - a);
  const parents = Float64Array.from(all, c => c.parentError).sort(), count = (t: number) => { let lo = 0, hi = parents.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (parents[mid] > t) hi = mid; else lo = mid + 1; } return parents.length - lo; };
  const steps: number[] = [];
  let last = 0;
  for (const e of errors) {
    // Just below a parent error the group's children are in. Each step has more of the mesh and is finer for it. What a mesh
    // needs lies somewhere between two steps, and it gets the larger: with 1.7 between them a city took a fifth more memory.
    const c = count(e);
    if (!steps.length ? c >= Math.min(8, all.length) || e === errors[errors.length - 1] : c >= last * 1.3 && e <= steps[steps.length - 1] * 0.88) { steps.push(e); last = c; }
  }
  const whole = count(base);
  if (last < whole || !steps.length) { if (steps.length && whole < last * 1.12) steps.pop(); steps.push(base); }
  return steps;
}

type Frame = { lo: number[]; hi: number[]; center: [number, number, number]; radius: number; base: number };
function pack(all: Cluster[], mesh: MeshData, position: Float32Array, normal: Float32Array, source: Uint32Array, options: BuildOptions, f: Frame): Built {
  const last = Math.max(f.base, Math.fround(options.finest ?? 0));
  const thresholds = [...new Set([...(options.steps?.map(Math.fround).filter(s => s > last) ?? chooseSteps(all, last)), last])].sort((a, b) => b - a);
  const order = new Int32Array(source.length).fill(-1);
  const steps: Step[] = [], parts: Uint8Array[] = [];
  let vertices = 0, clusters = 0, refs = 0, offset = 0, above = Infinity;
  for (const t of thresholds) {
    const set = all.filter(c => c.parentError > t && c.parentError <= above).sort((a, b) => b.parentError - a.parentError || b.error - a.error);
    above = t;
    if (!set.length && steps.length) { steps[steps.length - 1].error = t; continue; }
    const fresh: number[] = [], lists: Uint32Array[] = [], locals: Uint8Array[] = [];
    for (const c of set) {
      const map = new Map<number, number>(), list: number[] = [], tri = new Uint8Array(c.triangles.length);
      c.triangles.forEach((v, i) => {
        if (order[v] < 0) { order[v] = vertices + fresh.length; fresh.push(v); }
        let l = map.get(v);
        if (l === undefined) { map.set(v, l = list.length); list.push(order[v]); }
        tri[i] = l;
      });
      lists.push(Uint32Array.from(list)); locals.push(tri);
    }
    const nr = lists.reduce((s, l) => s + l.length, 0), nt = locals.reduce((s, l) => s + l.length, 0);
    const size = (fresh.length * VERTEX_BYTES + set.length * CLUSTER_BYTES + nr * 4 + nt + 3) & ~3;
    const bytes = new Uint8Array(size), i16 = new Int16Array(bytes.buffer), f32 = new Float32Array(bytes.buffer), u32 = new Uint32Array(bytes.buffer), i8 = new Int8Array(bytes.buffer);
    fresh.forEach((v, i) => {
      const s = source[v], a = i * 16;
      for (let c = 0; c < 3; c++) f32[i * 8 + c] = position[v * 3 + c] + 0;
      octEncode(normal[v * 3], normal[v * 3 + 1], normal[v * 3 + 2], i16, a + 6);
      if (mesh.uv) for (let c = 0; c < 2; c++) i16[a + 8 + c] = Math.round(Math.min(1, Math.max(-1, mesh.uv[s * 2 + c] / UV_RANGE)) * 32767);
      for (let c = 0; c < 4; c++) { bytes[a * 2 + 20 + c] = mesh.surf?.[s * 4 + c] ?? 255; bytes[a * 2 + 24 + c] = mesh.paint?.[s * 4 + c] ?? 255; }
    });
    let at = fresh.length * VERTEX_BYTES;
    set.forEach((c, i) => {
      const o = at / 4 + i * 16, b = c.bounds;
      f32.set([b.centerX, b.centerY, b.centerZ, b.radius], o);
      // The cone's cutoff rounds towards 1 (never culled), its axis is off by less than a degree.
      i8.set([Math.round(b.coneAxisX * 127), Math.round(b.coneAxisY * 127), Math.round(b.coneAxisZ * 127), Math.min(127, Math.ceil(b.coneCutoff * 127) + 1)], o * 4 + 16);
      f32.set([...c.sphere, ...c.parentSphere, c.error, c.parentError], o + 5);
      u32[o + 15] = (c.triangles.length / 3) | (lists[i].length << 8);
    });
    at += set.length * CLUSTER_BYTES;
    for (const l of lists) { u32.set(l, at / 4); at += l.length * 4; }
    for (const l of locals) { bytes.set(l, at); at += l.length; }
    vertices += fresh.length; clusters += set.length; refs += nr;
    let triangles = 0;
    for (const c of all) if (c.error <= t && c.parentError > t) triangles += c.triangles.length / 3;
    steps.push({ error: t, clusters, vertices, refs, triangles, offset, bytes: size });
    parts.push(bytes);
    offset += size;
  }
  bucketOf(clusters); // Throws here and not in the program if there are too many.
  const bytes = new Uint8Array(offset);
  let at = 0;
  for (const p of parts) { bytes.set(p, at); at += p.length; }
  return {
    bytes,
    record: {
      name: options.name ?? "", offset: 0, bytes: offset, center: f.center, radius: f.radius,
      size: [f.hi[0] - f.lo[0], f.hi[1] - f.lo[1], f.hi[2] - f.lo[2]], steps, ...(options.user !== undefined && { user: options.user }),
    },
  };
}
