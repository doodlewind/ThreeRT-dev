// Shells that rays meet in place of what the camera sees: many triangles, no textures, a colour for each vertex.
import * as THREE from "three/webgpu";
import { sized, StreamedGeometry } from "./geometry.ts";
import { Direct, deviceOf, type ReadRange } from "./open.ts";

/** Triangles in a file: four bytes for each vertex (a colour, and one number more), then the indices (16 bit where there
 *  are at most 65535 vertices, else 32), then three 16-bit numbers for each vertex, its place between `min` and `min + size`. */
export type Shape = { offset: number; bytes: number; vertices: number; indices: number; min: readonly [number, number, number]; size: readonly [number, number, number] };

export type ShapeStreamOptions = {
  /** What the bytes mean: 256 values for the parts of a colour, and 256 for the fourth byte, which the material reads as
   *  the first of two texture coordinates. Default: both from 0 to 1. */
  color?: ArrayLike<number>;
  first?: ArrayLike<number>;
  /** Milliseconds of a frame for unpacking where script has to do it, at least one shape. Default 1. */
  budgetMs?: number;
  /** Megabytes that may be on their way at once where the host streams. Default 64. A shape needs about three times what
   *  it has in the file, until the frame that draws it first. */
  uploadMiB?: number;
};
type Job = { read: ReadRange; shape: Shape; keep: boolean; done(g: THREE.BufferGeometry): void; fail(e: Error): void; bytes?: Uint8Array };

const COPY = 4 | 8; // COPY_SRC | COPY_DST
const wide = (s: Shape) => s.vertices > 65535;
const unit = () => Float32Array.from({ length: 256 }, (_, i) => i / 255);

export class ShapeStream {
  /** Whether the host reads and unpacks by itself. */
  readonly direct: boolean;
  budgetMs: number;
  private readonly tables = new Float32Array(512);
  private readonly renderer: THREE.WebGPURenderer;
  private readonly device: GPUDevice;
  private readonly host?: Direct;
  private readonly arrived: Job[] = [];
  private encoder?: GPUCommandEncoder;
  /** Read once more, and copied by the next command. */
  private readonly spent: GPUBuffer[] = [];
  private readonly room: number;
  /** Bytes on their way, and the requests that wait for room, in their order. */
  private flying = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(renderer: THREE.WebGPURenderer, { color = unit(), first = unit(), budgetMs = 1, uploadMiB = 64 }: ShapeStreamOptions = {}) {
    this.renderer = renderer;
    this.device = deviceOf(renderer);
    this.host = Direct.of(this.device);
    this.direct = !!this.host;
    this.budgetMs = budgetMs;
    this.room = uploadMiB * 2 ** 20;
    this.tables.set(color);
    this.tables.set(first, 256);
  }

  /** Reads a shape. The geometry is there in a later `update`, on the GPU or on its way to it, and belongs to the caller.
   *  `keep`: script reads its positions and indices too, as for a collision. */
  load(read: ReadRange, shape: Shape, { keep = false }: { keep?: boolean } = {}): Promise<THREE.BufferGeometry> {
    return new Promise((done, fail) => {
      const job: Job = { read, shape, keep, done, fail }, file = this.host?.file(read);
      if (file === undefined) this.fetch(job);
      else this.request(file, job.read, shape, keep, (staging, data) => {
        // Whatever the host could not do is done the other way.
        if (!staging) this.fetch(job); else done(this.place(job, staging, data as ArrayBuffer));
      });
    });
  }

  private fetch(job: Job) {
    const { read, shape: s, fail } = job;
    const take = (bytes: Uint8Array) => { job.bytes = bytes.byteOffset & 3 ? bytes.slice() : bytes; this.arrived.push(job); };
    try { const got = read(s.offset, s.bytes); if (got instanceof Uint8Array) take(got); else got.then(take, fail); } catch (e) { fail(e as Error); }
  }

  private request(file: number, _read: ReadRange, s: Shape, keep: boolean, done: (staging: GPUBuffer | undefined, data: ArrayBuffer | string) => void) {
    const index = s.vertices * 4, corners = index + s.indices * (wide(s) ? 4 : 2);
    // Its positions and indices, and 64 bytes of records for each triangle.
    const size = s.vertices * 12 + s.indices * 4 + s.indices / 3 * 64;
    const ask = () => {
      this.flying += size;
      this.host!.to.shape(file, s.offset, s.bytes, Uint32Array.of(s.vertices, s.indices, wide(s) ? 4 : 2, 0, index, corners), Float64Array.of(...s.min, ...s.size), this.tables, keep, (staging, data) => {
        this.flying -= size;
        done(staging, data);
      });
    };
    if (this.waiting.length || (this.flying && this.flying + size > this.room)) this.waiting.push(ask); else ask();
  }

  /** Buffers of its own for what the ray scene is built from. The records stay where they are until the tables have room. */
  private place(job: Job, staging: GPUBuffer, data: ArrayBuffer) {
    const { read, shape, keep } = job, { vertices, indices } = shape, Index = wide(shape) ? Uint32Array : Uint16Array;
    const positions = vertices * 12, words = Math.ceil(indices * Index.BYTES_PER_ELEMENT / 4) * 4, normals = positions + words, corners = normals + indices / 3 * 16;
    const position = sized(keep ? new Float32Array(data, 0, vertices * 3) : new Float32Array(3), 3, vertices);
    const index = sized(keep ? new Index(data, positions, indices) : new Index(1), 1, indices);
    const fill = (from: GPUBuffer) => {
      const { device } = this, encoder = this.encoder ??= device.createCommandEncoder({ label: "ThreeRT streamed shapes" });
      const own = [device.createBuffer({ label: "ThreeRT streamed positions", size: positions, usage: GPUBufferUsage.VERTEX | COPY }), device.createBuffer({ label: "ThreeRT streamed indices", size: words, usage: GPUBufferUsage.INDEX | COPY })];
      encoder.copyBufferToBuffer(from, 0, own[0], 0, positions);
      encoder.copyBufferToBuffer(from, positions, own[1], 0, words);
      // three.js creates a buffer only for an attribute that has none.
      for (const [i, a] of [position, index].entries()) (this.renderer.backend as unknown as { get(a: THREE.BufferAttribute): { buffer?: GPUBuffer } }).get(a).buffer = own[i];
      return own;
    };
    const again = (to: StreamedGeometry) => this.request(this.host!.file(read)!, read, shape, false, from => {
      if (!to.returned(from && { buffer: from, normals, corners }, () => fill(from!)) && from) this.spent.push(from);
    });
    const g = new StreamedGeometry(position, index, fill(staging), again, keep);
    g.arrive({ buffer: staging, normals, corners });
    return bounded(g, shape);
  }

  /** Once a frame, before the scene is rendered. */
  update() {
    this.host?.to.take();
    while (this.waiting.length && (!this.flying || this.flying < this.room)) this.waiting.shift()!();
    if (this.encoder) this.device.queue.submit([this.encoder.finish()]);
    this.encoder = undefined;
    for (const b of this.spent.splice(0)) b.destroy();
    for (const start = performance.now(); this.arrived.length;) {
      const job = this.arrived.shift()!;
      job.done(unpack(job.bytes!, job.shape, this.tables));
      if (performance.now() - start > this.budgetMs) return;
    }
  }
}

function bounded(g: THREE.BufferGeometry, { min, size }: Shape) {
  const low = new THREE.Vector3(...min);
  g.boundingBox = new THREE.Box3(low, low.clone().add(new THREE.Vector3(...size)));
  g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
  return g;
}

/** A shape as an ordinary geometry, with `position`, `color` and `uv`. */
export function unpack(bytes: Uint8Array, s: Shape, tables: Float32Array): THREE.BufferGeometry {
  const { vertices: n, indices } = s, o = bytes.byteOffset, tint = new Uint8Array(bytes.buffer, o, n * 4), size = wide(s) ? 4 : 2, list = bytes.slice(n * 4, n * 4 + indices * size);
  const index = size === 4 ? new Uint32Array(list.buffer) : new Uint16Array(list.buffer), from = new Uint16Array(bytes.buffer, o + n * 4 + list.byteLength, n * 3);
  const position = new Float32Array(n * 3), color = new Float32Array(n * 3), uv = new Float32Array(n * 2), [x, y, z] = s.min, kx = s.size[0] / 65535, ky = s.size[1] / 65535, kz = s.size[2] / 65535;
  for (let i = 0; i < n; i++) {
    const a = i * 3, b = i * 4;
    position[a] = x + from[a] * kx; position[a + 1] = y + from[a + 1] * ky; position[a + 2] = z + from[a + 2] * kz;
    color[a] = tables[tint[b]]; color[a + 1] = tables[tint[b + 1]]; color[a + 2] = tables[tint[b + 2]];
    uv[i * 2] = tables[256 + tint[b + 3]];
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(position, 3));
  g.setAttribute("color", new THREE.BufferAttribute(color, 3));
  g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  return bounded(g, s);
}
