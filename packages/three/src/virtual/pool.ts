// GPU memory of the virtual meshes: one buffer of vertices and one of triangles, both of a fixed size. Meshes take and
// return ranges of them as they are refined and dropped. Nothing is mirrored on the CPU and nothing ever moves, so a
// change costs the bytes of the mesh that changed. The vertices of a mesh may lie in several ranges, as its triangles
// name them by their place in the pool; its triangles are one range, as the pipeline goes through them by their number.
import * as THREE from "three/webgpu";
import { bitcast, float, storage, unpackSnorm2x16, unpackUnorm4x8, vec3, vec4 } from "three/tsl";
import { CLUSTER_TRIANGLES, UV_RANGE, VERTEX_BYTES } from "./format.ts";

export type Range = { at: number; count: number };

/** Hands out ranges of a line of `size` units, best fit first. */
export class Ranges {
  private starts: number[] = [0];
  private sizes: number[];
  free: number;
  readonly size: number;
  constructor(size: number) { this.size = this.free = size; this.sizes = [size]; }

  take(count: number): number {
    let best = -1, room = Infinity;
    for (let i = 0; i < this.sizes.length; i++) {
      const s = this.sizes[i];
      if (s >= count && s < room) { best = i; room = s; if (s === count) break; }
    }
    if (best < 0) return -1;
    const at = this.starts[best];
    if (room === count) { this.starts.splice(best, 1); this.sizes.splice(best, 1); }
    else { this.starts[best] += count; this.sizes[best] -= count; }
    this.free -= count;
    return at;
  }

  /** The same from the far end. Great ranges taken there and small ones by best fit do not cut up each other's room. */
  takeLast(count: number): number {
    let i = this.sizes.length - 1;
    while (i >= 0 && this.sizes[i] < count) i--;
    if (i < 0) return -1;
    const at = this.starts[i] + this.sizes[i] - count;
    if (this.sizes[i] === count) { this.starts.splice(i, 1); this.sizes.splice(i, 1); }
    else this.sizes[i] -= count;
    this.free -= count;
    return at;
  }

  /** The `count` units before `at`, if all of them are free. */
  takeBefore(at: number, count: number): boolean {
    const i = this.starts.findIndex((s, k) => s + this.sizes[k] === at);
    if (i < 0 || this.sizes[i] < count) return false;
    if (this.sizes[i] === count) { this.starts.splice(i, 1); this.sizes.splice(i, 1); }
    else this.sizes[i] -= count;
    this.free -= count;
    return true;
  }

  /** Ranges that hold `count` units together: one if any is long enough, or else the longest there are. */
  gather(count: number): Range[] | undefined {
    if (count > this.free) return undefined;
    const out: Range[] = [];
    for (let left = count; left > 0;) {
      const longest = this.longest, n = Math.min(left, longest);
      out.push({ at: this.take(n), count: n });
      left -= n;
    }
    return out;
  }

  give(at: number, count: number) {
    if (!count) return;
    const { starts, sizes } = this;
    let lo = 0, hi = starts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (starts[m] < at) lo = m + 1; else hi = m; }
    const joinsPrior = lo > 0 && starts[lo - 1] + sizes[lo - 1] === at;
    const joinsNext = lo < starts.length && at + count === starts[lo];
    if (joinsPrior && joinsNext) { sizes[lo - 1] += count + sizes[lo]; starts.splice(lo, 1); sizes.splice(lo, 1); }
    else if (joinsPrior) sizes[lo - 1] += count;
    else if (joinsNext) { starts[lo] = at; sizes[lo] += count; }
    else { starts.splice(lo, 0, at); sizes.splice(lo, 0, count); }
    this.free += count;
  }

  /** Which free ranges, one after the other, to join for a piece of `count` units by moving as few as possible of those
   *  between them. `between` says how many units lie from one place to another, all of which can move, or -1. */
  cheapest(count: number, between: (from: number, to: number) => number): { first: number; last: number; units: number } | undefined {
    const { starts, sizes } = this;
    let best: { first: number; last: number; units: number } | undefined;
    // Grows at its end until it is long enough, and then lets go of its beginning. It starts anew behind what cannot move.
    for (let first = 0, last = 0, room = 0, units = 0, k = 0; k < starts.length; k++) {
      if (k > first) {
        const n = between(starts[k - 1] + sizes[k - 1], starts[k]);
        if (n < 0) { first = k; room = units = 0; } else units += n;
      }
      room += sizes[k];
      last = k;
      while (first < last && room - sizes[first] >= count) {
        room -= sizes[first];
        units -= starts[first + 1] - starts[first] - sizes[first];
        first++;
      }
      if (room >= count && (!best || units < best.units)) best = { first, last, units };
    }
    return best;
  }
  /** Where a free range begins, and where it ends. */
  start(k: number) { return this.starts[k]; }
  end(k: number) { return this.starts[k] + this.sizes[k]; }
  /** Takes the free ranges `first` to `last`, and says how many units they had. */
  close(first: number, last: number) {
    this.starts.splice(first, last - first + 1);
    const units = this.sizes.splice(first, last - first + 1).reduce((a, b) => a + b, 0);
    this.free -= units;
    return units;
  }

  /** The longest range that is free. */
  get longest() { return this.sizes.reduce((a, b) => Math.max(a, b), 0); }
}

type Uint = THREE.Node<"uint">;
type Backend = { device: GPUDevice; get(attribute: THREE.BufferAttribute): { buffer?: GPUBuffer } };

/** A storage attribute whose buffer is made here, at a size that no array on the CPU has. */
function gpuOnly(backend: Backend, label: string, bytes: number, itemSize: number) {
  const attribute = new THREE.StorageBufferAttribute(new Uint32Array(itemSize), itemSize);
  attribute.name = label;
  const buffer = backend.device.createBuffer({
    label, size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.VERTEX,
  });
  // three.js creates a buffer only for an attribute that has none.
  backend.get(attribute).buffer = buffer;
  return { attribute, buffer };
}

export class VirtualPool {
  readonly vertices: Ranges;
  readonly clusters: Ranges;
  readonly vertexBytes: number;
  readonly indexBytes: number;
  private readonly device: GPUDevice;
  private readonly vertex: ReturnType<typeof gpuOnly>;
  private readonly index: ReturnType<typeof gpuOnly>;
  /** Between two places of one buffer a copy has to go through another one. */
  private between?: GPUBuffer;
  /** What the drawing pipeline reads vertices and triangles through, in the shape of three.js's own pool. */
  readonly vertexNode: { element(at: Corner): THREE.Node };
  readonly indexNode: { element(at: Uint): Corner };

  constructor(renderer: THREE.WebGPURenderer, options: { vertices: number; clusters: number }) {
    const backend = renderer.backend as unknown as Backend;
    this.device = backend.device;
    const limit = Math.min(this.device.limits.maxStorageBufferBindingSize, this.device.limits.maxBufferSize);
    const per = CLUSTER_TRIANGLES * 3 * 4;
    const vertices = Math.min(options.vertices, Math.floor(limit / VERTEX_BYTES)), clusters = Math.min(options.clusters, Math.floor(limit / per));
    this.vertices = new Ranges(vertices);
    this.clusters = new Ranges(clusters);
    this.vertexBytes = vertices * VERTEX_BYTES;
    this.indexBytes = clusters * per;
    this.vertex = gpuOnly(backend, "ThreeRT virtual vertices", this.vertexBytes, 4);
    this.index = gpuOnly(backend, "ThreeRT virtual triangles", this.indexBytes, 1);
    const words = storage(this.vertex.attribute, "uvec4").toReadOnly();
    const indices = storage(this.index.attribute, "uint").toReadOnly();
    this.indexNode = { element: at => new Corner(indices.element(at) as unknown as Uint, words as unknown as Words) };
    this.vertexNode = { element: corner => corner.value() };
  }

  /** For whoever else reads the meshes. */
  get buffers(): readonly [vertices: GPUBuffer, triangles: GPUBuffer] { return [this.vertex.buffer, this.index.buffer]; }

  writeVertices(at: number, bytes: Uint8Array, from = 0, size = bytes.byteLength - from) {
    this.device.queue.writeBuffer(this.vertex.buffer, at * VERTEX_BYTES, bytes as Uint8Array<ArrayBuffer>, from, size);
  }
  /** Triangles of clusters, as vertex numbers of the whole pool. */
  writeTriangles(cluster: number, index: Uint32Array, from = 0, count = index.length - from) {
    this.device.queue.writeBuffer(this.index.buffer, cluster * CLUSTER_TRIANGLES * 12, index as Uint32Array<ArrayBuffer>, from, count);
  }

  /** Copies a mesh from a buffer that has its vertices, for `ranges` in their order, and then its triangles. */
  copyIn(encoder: GPUCommandEncoder, from: GPUBuffer, ranges: readonly Range[], cluster: number, clusters: number) {
    let at = 0;
    for (const { at: to, count } of ranges) {
      encoder.copyBufferToBuffer(from, at, this.vertex.buffer, to * VERTEX_BYTES, count * VERTEX_BYTES);
      at += count * VERTEX_BYTES;
    }
    encoder.copyBufferToBuffer(from, at, this.index.buffer, cluster * CLUSTER_TRIANGLES * 12, clusters * CLUSTER_TRIANGLES * 12);
  }

  /** Copies the triangles of `count` clusters to another place, in the order of the queue. To a place before their own
   *  they can move by less than their length. */
  moveTriangles(...moves: { from: number; to: number; count: number }[]) {
    const per = CLUSTER_TRIANGLES * 12, room = 8192, encoder = this.device.createCommandEncoder({ label: "ThreeRT virtual triangles" });
    this.between ??= this.device.createBuffer({ label: "ThreeRT virtual triangles on their way", size: room * per, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    for (const { from, to, count } of moves) for (let i = 0; i < count; i += room) {
      const bytes = Math.min(room, count - i) * per;
      encoder.copyBufferToBuffer(this.index.buffer, (from + i) * per, this.between, 0, bytes);
      encoder.copyBufferToBuffer(this.between, 0, this.index.buffer, (to + i) * per, bytes);
    }
    this.device.queue.submit([encoder.finish()]);
  }

  dispose() {
    this.between?.destroy();
    this.vertex.attribute.dispose();
    this.index.attribute.dispose();
  }
}

type Words = { element(at: Uint): THREE.Node<"uvec4"> };

/** One corner of a triangle: the pipeline adds the number of a field to it and reads that. 0 is the position and uv.x,
 *  1 the normal and uv.y, then `surf` and `paint`. */
class Corner {
  private readonly fields: THREE.Node[] = [];
  private readonly field: number;
  private readonly at: Uint;
  private readonly words: Words;
  private readonly root: Corner;
  constructor(at: Uint, words: Words, field = 0, root?: Corner) {
    this.at = at;
    this.words = words;
    this.field = field;
    this.root = root ?? this;
  }
  add(field: number) { return new Corner(this.at, this.words, field, this.root); }
  value() { return this.root.fields[this.field] ??= this.root.decode(this.field); }

  private decode(field: number): THREE.Node {
    const first = this.words.element(this.at.mul(2)), second = this.words.element(this.at.mul(2).add(1));
    const uv = pair(second.x).mul(UV_RANGE);
    if (field === 0) return vec4(bitcast(first.xyz, "vec3") as unknown as THREE.Node<"vec3">, uv.x);
    if (field === 1) return vec4(octahedral(pair(first.w)), uv.y);
    return unpackUnorm4x8(field === 2 ? second.y : second.z);
  }
}

// Its declaration leaves out what it returns.
const pair = (word: THREE.Node<"uint">) => unpackSnorm2x16(word) as unknown as THREE.Node<"vec2">;

function octahedral(e: THREE.Node<"vec2">) {
  const z = float(1).sub(e.x.abs()).sub(e.y.abs());
  const t = z.negate().max(0);
  return vec3(e.x.sub(e.x.sign().mul(t)), e.y.sub(e.y.sign().mul(t)), z).normalize();
}

/** The extra attributes of a virtual mesh, by the name a material reads them with. */
export const virtualLayout = new Map([["surf", { offset: 2, itemSize: 4 }], ["paint", { offset: 3, itemSize: 4 }]]);
