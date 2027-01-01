// What the compute passes subdivide: the triangles of a mesh, none too long, with the lines where relief has to stop, in
// cells that lie apart in space. All of it happens once for a geometry, on the CPU.
import * as THREE from "three/webgpu";

/** Where an attribute is among the numbers of a vertex. */
export type Column = { name: string; size: number; offset: number };
/** Numbers of a vertex before its columns: position, normal, and how far it is from the nearest seam. */
export const FIXED = 7;
export const SEAM = 6;
/** The distance of a vertex that has no seam near it. */
const NONE = 1e6;

export interface Cell {
  /** Corners of its triangles in the order of the source. */
  index: Uint32Array;
  sphere: THREE.Sphere;
  box: THREE.Box3;
  /** Cells with the same number lie together. While none of them has triangles of its own they are drawn as one. */
  block: number;
}

export interface Surface {
  /** `stride` numbers for each vertex. */
  vertices: Float32Array;
  stride: number;
  count: number;
  columns: Column[];
  /** One number for all vertices at the same place. */
  places: Uint32Array;
  cells: Cell[];
  /** Units of length in one unit of uv. Zero without a uv. */
  unitsPerUV: number;
  triangles: number;
}

export interface SurfaceOptions {
  /** Longer edges are split before anything else, in the units of the geometry. */
  maxEdge: number;
  /** The size of a cell in the same units. */
  cell: number;
  /** Relief begins this far from a seam. Zero: the mesh has no seams that matter. */
  seam: number;
  /** The attribute with the coordinates of the height map. */
  uv: string;
}

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

/** A hash table from pairs of numbers to their order of arrival. */
class Pairs {
  private keys: Uint32Array;
  private slots: Int32Array;
  private mask: number;
  size = 0;
  constructor(expected: number) {
    const room = 2 ** Math.ceil(Math.log2(Math.max(16, expected * 2)));
    this.slots = new Int32Array(room).fill(-1);
    this.keys = new Uint32Array(room);
    this.mask = room - 1;
  }
  /** The number of a pair, or `~number` if it has just come. */
  of(a: number, b: number) {
    if (this.size * 2 > this.mask) this.grow();
    const { keys, slots, mask } = this;
    let at = this.start(a, b) & mask;
    for (; slots[at] >= 0; at = (at + 2) & mask) if (keys[at] === a && keys[at + 1] === b) return slots[at];
    keys[at] = a; keys[at + 1] = b; slots[at] = this.size;
    return ~this.size++;
  }
  private start(a: number, b: number) {
    let h = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b);
    h = Math.imul(h ^ h >>> 15, 0xc2b2ae35);
    return ((h ^ h >>> 13) >>> 0) << 1;
  }
  private grow() {
    const { keys, slots } = this, room = keys.length * 2;
    this.keys = new Uint32Array(room);
    this.slots = new Int32Array(room).fill(-1);
    this.mask = room - 1;
    for (let i = 0; i < keys.length; i += 2) {
      if (slots[i] < 0) continue;
      let at = this.start(keys[i], keys[i + 1]) & this.mask;
      while (this.slots[at] >= 0) at = (at + 2) & this.mask;
      this.keys[at] = keys[i]; this.keys[at + 1] = keys[i + 1]; this.slots[at] = slots[i];
    }
  }
}

/** Numbers vertices whose first `width` numbers are the same bits. */
function weld(vertices: Float32Array, stride: number, count: number, width: number) {
  const bits = new Uint32Array(vertices.buffer, vertices.byteOffset, count * stride);
  // (Minus zero is the same place as zero.)
  const word = (i: number) => bits[i] === 0x80000000 ? 0 : bits[i];
  let ids = new Uint32Array(count), total = 0;
  for (let k = 0; k < width; k++) {
    if (!k) { for (let v = 0; v < count; v++) ids[v] = word(v * stride); continue; }
    const pairs = new Pairs(count), next = new Uint32Array(count);
    for (let v = 0; v < count; v++) {
      const id = pairs.of(ids[v], word(v * stride + k));
      next[v] = id < 0 ? ~id : id;
    }
    ids = next;
    total = pairs.size;
  }
  return { ids, total };
}

/** The mesh while it is cut. A triangle has a bit for each edge that is a seam: bit `j` for the one from corner `j` on. */
class Cutting {
  vertices: Float32Array;
  count: number;
  index: Uint32Array;
  seams: Uint8Array;
  /** Vertices on a seam. */
  pinned?: Uint8Array;
  readonly stride: number;

  constructor(vertices: Float32Array, stride: number, count: number, index: Uint32Array) {
    this.vertices = vertices;
    this.stride = stride;
    this.count = count;
    this.index = index;
    this.seams = new Uint8Array(index.length / 3);
  }

  length(a: number, b: number) {
    const { vertices: v, stride: s } = this;
    return Math.hypot(v[a * s] - v[b * s], v[a * s + 1] - v[b * s + 1], v[a * s + 2] - v[b * s + 2]);
  }

  private vertex(from: readonly number[]) {
    const { stride: s } = this, at = this.count * s;
    if (at + s > this.vertices.length) {
      const more = new Float32Array(Math.ceil(this.vertices.length * 1.5 / s + 64) * s);
      more.set(this.vertices);
      this.vertices = more;
    }
    if (this.pinned && this.count >= this.pinned.length) {
      const more = new Uint8Array(this.pinned.length * 2 + 64);
      more.set(this.pinned);
      this.pinned = more;
    }
    const { vertices: v } = this;
    // The sum of two numbers does not depend on their order: both sides of an edge get the same bits.
    for (let k = 0; k < s; k++) {
      let sum = v[from[0] * s + k] + v[from[1] * s + k];
      if (from.length === 3) sum = (sum + v[from[2] * s + k]) / 3; else sum *= 0.5;
      v[at + k] = sum;
    }
    const n = Math.hypot(v[at + 3], v[at + 4], v[at + 5]) || 1;
    for (let k = 3; k < 6; k++) v[at + k] /= n;
    return this.count++;
  }

  /** Splits all edges that `long` wants to, until there are none. What it says may only depend on the edge. */
  split(long: (a: number, b: number, seam: boolean) => boolean, rounds = 24) {
    for (let round = 0; round < rounds; round++) {
      const { index, seams } = this, triangles = index.length / 3;
      const mids = new Pairs(triangles / 4), made: number[] = [];
      let out = new Uint32Array(index.length * 1.5 + 48), marks = new Uint8Array(out.length / 3 | 0), at = 0, any = false;
      const put = (a: number, b: number, c: number, seam: number) => {
        if (at + 3 > out.length) {
          const more = new Uint32Array(Math.ceil(out.length / 3 * 1.6) * 3); more.set(out); out = more;
          const flags = new Uint8Array(more.length / 3); flags.set(marks); marks = flags;
        }
        marks[at / 3] = seam;
        out[at++] = a; out[at++] = b; out[at++] = c;
      };
      const middle = (a: number, b: number, seam: boolean) => {
        const id = mids.of(Math.min(a, b), Math.max(a, b));
        if (id >= 0) return made[id];
        const v = made[~id] = this.vertex([a, b]);
        if (this.pinned) this.pinned[v] = Number(seam);
        return v;
      };
      for (let t = 0; t < triangles; t++) {
        const c = [index[3 * t], index[3 * t + 1], index[3 * t + 2]], seam = seams[t];
        const m = c.map((a, j) => { const b = c[(j + 1) % 3], s = !!(seam >> j & 1); return long(a, b, s) ? middle(a, b, s) : -1; });
        const cuts = m.filter(v => v >= 0).length;
        if (!cuts) { put(c[0], c[1], c[2], seam); continue; }
        any = true;
        const s = (j: number) => seam >> j % 3 & 1;
        if (cuts === 3) {
          for (let j = 0; j < 3; j++) put(c[j], m[j], m[(j + 2) % 3], s(j) | s(j + 2) << 2);
          put(m[0], m[1], m[2], 0);
        } else if (cuts === 1) {
          const j = m.findIndex(v => v >= 0), a = c[j], b = c[(j + 1) % 3], o = c[(j + 2) % 3];
          put(a, m[j], o, s(j) | s(j + 2) << 2);
          put(m[j], b, o, s(j) | s(j + 1) << 1);
        } else {
          // Edge j stays. The corner across from it is cut off, and the rest is two triangles.
          const j = m.findIndex(v => v < 0), a = c[j], b = c[(j + 1) % 3], o = c[(j + 2) % 3], p = m[(j + 1) % 3], q = m[(j + 2) % 3];
          put(o, q, p, s(j + 2) | s(j + 1) << 2);
          put(a, b, p, s(j) | s(j + 1) << 1);
          put(a, p, q, s(j + 2) << 2);
        }
      }
      this.index = out.subarray(0, at);
      this.seams = marks.subarray(0, at / 3);
      if (!any) return;
    }
  }

  /** Finds the edges where the two sides are not one smooth surface, or where there is no other side. */
  findSeams(uv?: number) {
    const { vertices: v, stride: s, index } = this;
    const { ids, total } = weld(v, s, this.count, 3);
    const edges = new Pairs(index.length / 2), first: number[] = [], state: number[] = [];
    const alike = (a: number, b: number) => {
      const p = a * s, q = b * s;
      if (Math.abs(v[p + 3] - v[q + 3]) + Math.abs(v[p + 4] - v[q + 4]) + Math.abs(v[p + 5] - v[q + 5]) > 1e-4) return false;
      if (uv === undefined) return true;
      // A map that repeats goes on across a step of whole numbers.
      for (let k = uv; k < uv + 2; k++) { const d = v[p + k] - v[q + k]; if (Math.abs(d - Math.round(d)) > 1e-4) return false; }
      return true;
    };
    // 1: seen once, 2: the same surface on both sides, 3: a seam.
    for (let i = 0; i < index.length; i++) {
      const j = i % 3, a = index[i], b = index[j === 2 ? i - 2 : i + 1], x = ids[a], y = ids[b];
      const e = edges.of(Math.min(x, y), Math.max(x, y));
      if (e < 0) { first[~e] = i; state[~e] = 1; continue; }
      if (state[e] !== 1) { state[e] = 3; continue; }
      const o = first[e], oj = o % 3, c = index[o], d = index[oj === 2 ? o - 2 : o + 1];
      const same = ids[c] === x ? alike(a, c) && alike(b, d) : alike(a, d) && alike(b, c);
      state[e] = same ? 2 : 3;
    }
    const pins = new Uint8Array(total);
    for (let i = 0; i < index.length; i++) {
      const j = i % 3, x = ids[index[i]], y = ids[index[j === 2 ? i - 2 : i + 1]];
      if (state[edges.of(Math.min(x, y), Math.max(x, y))] === 2) continue;
      this.seams[i / 3 | 0] |= 1 << j;
      pins[x] = pins[y] = 1;
    }
    this.pinned = Uint8Array.from({ length: this.count + 64 }, (_, k) => k < this.count ? pins[ids[k]] : 0);
  }

  /** A triangle that only has corners on seams gets one inside, or no relief could be there. */
  center(least: number) {
    const { index, seams } = this, pinned = () => this.pinned!, out: number[] = [], marks: number[] = [];
    for (let t = 0; t < index.length / 3; t++) {
      const a = index[3 * t], b = index[3 * t + 1], c = index[3 * t + 2], s = seams[t];
      const x = this.length(a, b), y = this.length(b, c), z = this.length(c, a), h = (x + y + z) / 2;
      const inner = Math.sqrt(Math.max(0, (h - x) * (h - y) * (h - z) / h));
      if (!(pinned()[a] && pinned()[b] && pinned()[c]) || !(inner > least)) { out.push(a, b, c); marks.push(s); continue; }
      const m = this.vertex([a, b, c]);
      pinned()[m] = 0;
      out.push(a, b, m, b, c, m, c, a, m);
      marks.push(s & 1, s >> 1 & 1, s >> 2 & 1);
    }
    this.index = Uint32Array.from(out);
    this.seams = Uint8Array.from(marks);
  }

  /** How far each vertex is from the seams of the triangles around its place. */
  measure(places: Uint32Array, total: number) {
    const { vertices: v, stride: s, index, seams, count, pinned } = this;
    const far = new Float32Array(total).fill(NONE);
    for (let t = 0; t < seams.length; t++) for (let j = 0; j < 3; j++) {
      const a = index[3 * t + j], b = index[3 * t + (j + 1) % 3], c = index[3 * t + (j + 2) % 3], x = places[a];
      if (pinned![a]) { far[x] = 0; continue; }
      let d = far[x];
      if (pinned![b]) d = Math.min(d, this.length(a, b));
      if (pinned![c]) d = Math.min(d, this.length(a, c));
      if (seams[t] >> (j + 1) % 3 & 1) {
        const p = a * s, q = b * s, r = c * s;
        const ux = v[r] - v[q], uy = v[r + 1] - v[q + 1], uz = v[r + 2] - v[q + 2];
        const wx = v[p] - v[q], wy = v[p + 1] - v[q + 1], wz = v[p + 2] - v[q + 2];
        d = Math.min(d, Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx) / (Math.hypot(ux, uy, uz) || 1));
      }
      far[x] = d;
    }
    for (let k = 0; k < count; k++) v[k * s + SEAM] = far[places[k]];
  }
}

/** Reads the attributes of a geometry into one array. */
function gather(g: THREE.BufferGeometry) {
  const position = g.getAttribute("position") as Attribute, normal = g.getAttribute("normal") as Attribute, count = position.count;
  const columns: Column[] = [];
  let stride = FIXED;
  for (const [name, a] of Object.entries(g.attributes) as [string, Attribute][]) {
    if (name === "position" || name === "normal") continue;
    columns.push({ name, size: a.itemSize, offset: stride });
    stride += a.itemSize;
  }
  const vertices = new Float32Array(count * stride);
  const copy = (a: Attribute, size: number, offset: number) => {
    const plain = a instanceof THREE.BufferAttribute && a.array instanceof Float32Array && !a.normalized ? a.array : undefined;
    for (let k = 0; k < count; k++) for (let c = 0; c < size; c++) {
      vertices[k * stride + offset + c] = plain ? plain[k * a.itemSize + c] : a.getComponent(k, c);
    }
  };
  copy(position, 3, 0);
  copy(normal, 3, 3);
  for (const { name, size, offset } of columns) copy(g.getAttribute(name) as Attribute, size, offset);
  return { vertices, stride, count, columns };
}

/** Which vertices are the same in everything: a triangle list without an index has each up to six times. */
function join(vertices: Float32Array, stride: number, count: number, index: Uint32Array) {
  const { ids, total } = weld(vertices, stride, count, stride);
  if (total > count * 0.8) return { vertices, count, index };
  const out = new Float32Array(total * stride);
  for (let k = 0; k < count; k++) out.set(vertices.subarray(k * stride, (k + 1) * stride), ids[k] * stride);
  return { vertices: out, count: total, index: index.map(k => ids[k]) };
}

function density(vertices: Float32Array, stride: number, index: Uint32Array, uv: number | undefined) {
  if (uv === undefined) return 0;
  let area = 0, map = 0;
  const step = 3 * Math.max(1, Math.floor(index.length / 3 / 20000));
  for (let i = 0; i < index.length; i += step) {
    const a = index[i] * stride, b = index[i + 1] * stride, c = index[i + 2] * stride;
    const d = (p: number, k: number) => vertices[p + k] - vertices[a + k];
    area += Math.hypot(d(b, 1) * d(c, 2) - d(b, 2) * d(c, 1), d(b, 2) * d(c, 0) - d(b, 0) * d(c, 2), d(b, 0) * d(c, 1) - d(b, 1) * d(c, 0));
    map += Math.abs(d(b, uv) * d(c, uv + 1) - d(b, uv + 1) * d(c, uv));
  }
  return map > 0 ? Math.sqrt(area / map) : 0;
}

export function prepareSurface(g: THREE.BufferGeometry, options: SurfaceOptions): Surface {
  const read = gather(g), { stride, columns } = read;
  const { start, count: limit } = g.drawRange, corners = g.index?.count ?? read.count;
  const from = Math.max(0, start), end = Math.min(corners, start + limit), length = Math.floor((end - from) / 3) * 3;
  const index = Uint32Array.from({ length }, (_, i) => g.index ? g.index.getX(from + i) : from + i);
  const joined = join(read.vertices, stride, read.count, index);
  const uv = columns.find(c => c.name === options.uv && c.size >= 2)?.offset;
  const mesh = new Cutting(joined.vertices, stride, joined.count, joined.index);
  mesh.split((a, b) => mesh.length(a, b) > options.maxEdge);
  if (options.seam > 0) {
    mesh.findSeams(uv);
    // An edge from seam to seam would keep all of its length flat.
    mesh.split((a, b, seam) => !seam && !!mesh.pinned![a] && !!mesh.pinned![b] && mesh.length(a, b) > 2 * options.seam, 1);
    mesh.center(options.seam);
  }
  const { vertices, count } = mesh, { ids: places, total } = weld(vertices, stride, count, 3);
  if (options.seam > 0) mesh.measure(places, total);
  else for (let k = 0; k < count; k++) vertices[k * stride + SEAM] = NONE;
  return {
    vertices: vertices.subarray(0, count * stride), stride, count, columns, places, triangles: mesh.index.length / 3,
    unitsPerUV: density(vertices, stride, mesh.index, uv), cells: cells(mesh, options.cell),
  };
}

/** Cells to the side of a block. */
const BLOCK = 4;
function cells({ vertices: v, stride: s, index }: Cutting, size: number): Cell[] {
  const middle = (i: number, k: number) => (v[index[i] * s + k] + v[index[i + 1] * s + k] + v[index[i + 2] * s + k]) / 3;
  const box = new THREE.Box3(), p = new THREE.Vector3();
  for (let i = 0; i < index.length; i++) box.expandByPoint(p.fromArray(v, index[i] * s));
  const extent = box.getSize(new THREE.Vector3());
  const lists = new Map<string, number[]>(), blocks = new Map<string, number>();
  // What is not much larger than a cell stays whole.
  const whole = extent.length() < 2.5 * size;
  for (let i = 0; i < index.length; i += 3) {
    const key = whole ? "0,0,0" : [0, 1, 2].map(k => Math.floor((middle(i, k) - box.min.getComponent(k)) / size)).join();
    let list = lists.get(key);
    if (!list) lists.set(key, list = []);
    list.push(index[i], index[i + 1], index[i + 2]);
  }
  return [...lists].map(([key, list]) => {
    const around = new THREE.Box3();
    for (const k of list) around.expandByPoint(p.fromArray(v, k * s));
    const sphere = around.getBoundingSphere(new THREE.Sphere());
    const together = key.split(",").map(k => Math.floor(Number(k) / BLOCK)).join();
    if (!blocks.has(together)) blocks.set(together, blocks.size);
    return { index: Uint32Array.from(list), sphere, box: around.clone(), block: blocks.get(together)! };
  });
}

/** Four numbers for each patch: its corners by the number of their place, and 1 if that turned it around. On both sides of an
 *  edge its ends then come in the same order, and so does everything that is computed from them. */
export function patches({ index }: Cell, places: Uint32Array) {
  const out = new Uint32Array(index.length / 3 * 4);
  for (let i = 0, at = 0; i < index.length; i += 3, at += 4) {
    let a = index[i], b = index[i + 1], c = index[i + 2], turned = 0;
    if (places[a] > places[b]) { [a, b] = [b, a]; turned ^= 1; }
    if (places[b] > places[c]) { [b, c] = [c, b]; turned ^= 1; }
    if (places[a] > places[b]) { [a, b] = [b, a]; turned ^= 1; }
    out[at] = a; out[at + 1] = b; out[at + 2] = c; out[at + 3] = turned;
  }
  return out;
}
