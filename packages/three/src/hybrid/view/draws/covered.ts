// Draw only the triangles that get a sample of the picture. A camera has half of what stands in front of it from behind,
// and of a scene with much detail most of the rest falls between the samples of a small picture. A raster finds that out
// for each triangle by itself, but after its corners went through the vertex stage: in the G-buffer, then once more in the
// camera pass. Here one compute pass asks each triangle first, and both passes draw what is left. The image does not
// change. Unlike with rays (visible.ts) the triangles stay that something hides. For it the scene that is drawn can be
// another one than the one that is traced, and change its triangles in every frame.
import * as T from "three/webgpu";
import { Access, type RenderGraph } from "../../graph/graph.ts";
import { Shader, type Kernel } from "../../graph/shader.ts";
import { f32, mat4x4f, struct, u32, vec2f, type View } from "../../graph/struct.ts";
import { BUCKET, GROUP, keptWGSL } from "../../shared/kept.ts";
import { ListedTriangles } from "../../shared/listed.ts";

/** Smaller meshes cost less as one direct draw. */
const MIN_TRIANGLES = 512;
const DRAW_WORDS = 5;
/** What of an index is drawn, where that is not one range: pairs of where a piece begins and how many triangles it has, up to
 * this many. The index stays on the GPU as it is, with every level of detail there may be, and a choice among them is a few
 * bytes. Such a mesh is drawn with this view alone, so its geometry carries the pieces (PIECES). */
export const PIECE = GROUP;
export type Pieces = { array: Uint32Array<ArrayBuffer>; count: number; triangles: number; version: number };
export const PIECES = Symbol.for("ThreeRT.pieces");
/** A raster rounds corners to a 256th of a pixel. What is closer to a sample than this may have it. */
const MARGIN = 1 / 64;

const Mesh = struct("Mesh", {
  /** From the mesh to the picture. */
  clip: mat4x4f,
  /** Pixels. */
  size: vec2f,
  /** Its place in the index, and how many triangles are drawn from there. */
  first: u32,
  triangles: u32,
  /** The place of its share in the list, of its draw, its groups and its buckets. */
  to: u32,
  draw: u32,
  group: u32,
  bucket: u32,
  /** The turn of the corners that is not drawn: 1 or -1, or 0 for none. */
  back: f32,
  /** One more than the place of its pieces, or zero without any. */
  pieces: u32,
});
/** Uniform buffers are bound at multiples of this. */
const STRIDE = 256;

const shader = new Shader("ThreeRT covered triangles", /* wgsl */ `
${Mesh.wgsl}
@group(0) var<uniform> mesh: Mesh;
@group(0) var<storage, read> index: array<u32>;
@group(0) var<storage, read> position: array<f32>;
@group(0) var<storage, read> pieces: array<vec2u>;
@group(0) var<storage, read_write> draws: array<atomic<u32>>;
@group(0) var<storage, read_write> list: array<u32>;
${keptWGSL}

fn corner(i: u32) -> vec4f { return mesh.clip * vec4f(position[3u*i], position[3u*i+1u], position[3u*i+2u], 1.0); }

// Whether a raster can have a sample of it. When in doubt it does.
fn covers(a: vec4f, b: vec4f, c: vec4f) -> bool {
  let w = vec3f(a.w, b.w, c.w);
  let x = vec3f(a.x, b.x, c.x);
  let y = vec3f(a.y, b.y, c.y);
  if (all(x > w) || all(x < -w) || all(y > w) || all(y < -w)) { return false; }
  // One that reaches behind the camera has no box.
  if (any(w < vec3f(1e-4))) { return true; }
  let u = (x / w * 0.5 + 0.5) * mesh.size.x;
  let v = (y / w * 0.5 + 0.5) * mesh.size.y;
  let least = vec2f(min(min(u.x, u.y), u.z), min(min(v.x, v.y), v.z)) - ${MARGIN};
  let most = vec2f(max(max(u.x, u.y), u.z), max(max(v.x, v.y), v.z)) + ${MARGIN};
  if (any(ceil(least - 0.5) > floor(most - 0.5))) { return false; }
  let twice = (u.y - u.x) * (v.z - v.x) - (u.z - u.x) * (v.y - v.x);
  let span = most - least;
  return twice * mesh.back <= (span.x + span.y) * ${MARGIN};
}

// Where the corners of a triangle are in the index.
fn placeOf(group: u32, local: u32) -> u32 {
  if (mesh.pieces != 0u) {
    let piece = pieces[mesh.pieces - 1u + group];
    return select(NONE, piece.x + 3u * local, local < piece.y);
  }
  let triangle = group * ${GROUP}u + local;
  return select(NONE, mesh.first + 3u * triangle, triangle < mesh.triangles);
}
fn corners(at: u32) -> vec3u { return vec3u(index[at], index[at + 1u], index[at + 2u]); }

@compute @workgroup_size(${GROUP})
fn ask(@builtin(local_invocation_index) local: u32, @builtin(workgroup_id) group: vec3u) {
  let at = placeOf(group.x, local);
  if (at != NONE) {
    let c = corners(at);
    if (covers(corner(c.x), corner(c.y), corner(c.z))) { keep(local); }
  }
  workgroupBarrier();
  if (local == 0u) {
    let count = countKept(group.x, mesh.group, mesh.bucket);
    if (count > 0u) { atomicAdd(&draws[mesh.draw], 3u * count); }
  }
}

@compute @workgroup_size(${GROUP})
fn write(@builtin(local_invocation_index) local: u32, @builtin(workgroup_id) group: vec3u) {
  let place = placeKept(local, group.x, mesh.group, mesh.bucket);
  if (place == NONE) { return; }
  let c = corners(placeOf(group.x, local));
  let at = mesh.to + 3u * place;
  list[at] = c.x;
  list[at + 1u] = c.y;
  list[at + 2u] = c.z;
}
`);

type Entry = {
  id: number;
  geometry: T.BufferGeometry;
  /** The last frame that drew this mesh. */
  frame: number;
  triangles: number;
  /** In workgroups of `ask`. */
  groups: number;
  /** Its pieces, the version of them that was sent, and where to. */
  pieces?: Pieces;
  sent: number;
  at: number;
  bound: readonly (GPUBuffer | number)[];
  /** What `ask` and `write` are given. */
  ask?: GPUBindGroup;
  write?: GPUBindGroup;
};
/** What the camera draws, each mesh with its material or with several. */
type Shown = ReadonlyMap<T.Object3D, T.Material | ReadonlySet<T.Material>>;
/** Three.js sends what is new in an attribute when it draws from it, which is too late here. */
type Attributes = { update(attribute: T.BufferAttribute, type: number): void };
const VERTEX = 1, INDEX = 2;
type Create = (attribute: T.BufferAttribute | T.InterleavedBuffer, usage: number) => void;
type Backend = { get(resource: object): { buffer?: GPUBuffer }; attributeUtils?: { createAttribute: Create } };

const known = new WeakMap<object, WeakSet<GPUBuffer>>();
/** What a compute pass can read has to say so when its buffer is made, and an application can have that done before the first
 * picture: then it marks the attribute with this. Not for what rays meet, since that would count as written by the GPU. */
const READ = Symbol.for("ThreeRT.read");
/** Makes buffers with the mark readable from here on. Gives those that are. */
export function readableBuffers(renderer: T.WebGPURenderer) {
  const backend = renderer.backend as unknown as Backend, utils = backend.attributeUtils, there = known.get(backend);
  if (there || typeof utils?.createAttribute !== "function") return there;
  const readable = new WeakSet<GPUBuffer>(), create = utils.createAttribute;
  known.set(backend, readable);
  utils.createAttribute = function (this: unknown, attribute, usage) {
    const reads = READ in attribute && !backend.get(attribute).buffer;
    create.call(this, attribute, reads ? usage | GPUBufferUsage.STORAGE : usage);
    const buffer = reads ? backend.get(attribute).buffer : undefined;
    if (buffer) readable.add(buffer);
  };
  return readable;
}

export class CoveredTriangles extends ListedTriangles {
  private readonly device: GPUDevice;
  private readonly renderer: T.WebGPURenderer;
  private readonly backend: Backend;
  private readonly readable?: WeakSet<GPUBuffer>;
  private readonly ask: Kernel = shader.kernel("ask", "ThreeRT covered triangles");
  private readonly write: Kernel = shader.kernel("write", "ThreeRT covered list");
  private readonly entries = new Map<T.Object3D, Entry>();
  private readonly free: number[] = [];
  private used = 0;
  private frame = 0;
  private camera?: T.Camera;
  private meshes?: GPUBuffer;
  private draws?: GPUBuffer;
  private list?: GPUBuffer;
  private kept?: GPUBuffer;
  private buckets?: GPUBuffer;
  private pieces?: GPUBuffer;
  private blocks: View<typeof Mesh>[] = [];
  private memory = new ArrayBuffer(0);
  private calls = new Uint32Array(0);
  private readonly clip = new T.Matrix4();
  private readonly seen = new T.Matrix4();

  constructor(renderer: T.WebGPURenderer, device: GPUDevice) {
    super(renderer);
    this.device = device;
    this.renderer = renderer;
    this.backend = renderer.backend as unknown as Backend;
    this.readable = readableBuffers(renderer);
  }

  /** Between the choice of what is drawn and its G-buffer. False leaves every mesh to its own draw. */
  record(graph: RenderGraph, shown: Shown, deformed: { has(o: T.Object3D): boolean }, camera: T.Camera, width: number, height: number) {
    this.camera = undefined;
    const { _attributes: attributes } = this.renderer as unknown as { _attributes?: Attributes };
    if (!this.supported || !this.readable || !attributes || (camera as T.ArrayCamera).isArrayCamera) return false;
    this.frame++;
    const { device } = this, turn: [T.Mesh, Entry, GPUBuffer, GPUBuffer, T.Side][] = [];
    let corners = 0, groups = 0;
    for (const [o, material] of shown) {
      if (!(o instanceof T.Mesh) || o.userData.threeRTTraced !== false || !(material instanceof T.Material) || deformed.has(o) || !o.layers.test(camera.layers) || (material as T.MeshStandardMaterial).wireframe ||
          (o as T.InstancedMesh).isInstancedMesh || (o as T.SkinnedMesh).isSkinnedMesh || (o as T.BatchedMesh).isBatchedMesh) continue;
      const geometry = o.geometry as T.BufferGeometry;
      const { index, drawRange: { start, count } } = geometry, position = geometry.getAttribute("position"), pieces = (geometry as { [PIECES]?: Pieces })[PIECES];
      if (!index || !(position instanceof T.BufferAttribute)) continue;
      const triangles = pieces?.triangles ?? Math.floor(Math.min(count, index.count - start) / 3);
      if (!pieces && triangles < MIN_TRIANGLES) continue;
      // Shorter indices would be made longer for it, and a vertex with fewer or other numbers has gaps.
      if (!(index.array instanceof Uint32Array) || !(position.array instanceof Float32Array) || position.itemSize !== 3) continue;
      Object.assign(index, { [READ]: true });
      Object.assign(position, { [READ]: true });
      attributes.update(index, INDEX);
      attributes.update(position, VERTEX);
      const from = this.backend.get(index).buffer, at = this.backend.get(position).buffer;
      if (!from || !at || !this.readable.has(from) || !this.readable.has(at)) continue;
      let e = this.entries.get(o);
      if (!e) this.entries.set(o, e = { id: this.free.pop() ?? this.used++, geometry, frame: 0, triangles, groups: 0, sent: -1, at: -1, bound: [] });
      if (e.pieces !== pieces) { e.pieces = pieces; e.sent = -1; }
      e.geometry = geometry;
      e.triangles = triangles;
      e.groups = pieces ? pieces.count : Math.ceil(triangles / GROUP);
      groups += e.groups;
      e.frame = this.frame;
      corners += 3 * triangles;
      turn.push([o, e, from, at, material.side]);
    }
    if (this.frame % 64 === 0) for (const [o, e] of this.entries) if (this.frame - e.frame > 120) { this.entries.delete(o); this.free.push(e.id); }
    if (!turn.length) return false;
    this.reserve(corners, groups);
    this.seen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    let to = 0, group = 0, bucket = 0;
    for (const [o, e, , , side] of turn) {
      const block = this.blocks[e.id], call = DRAW_WORDS * e.id;
      this.clip.multiplyMatrices(this.seen, o.matrixWorld).toArray(block.clip);
      block.size[0] = width;
      block.size[1] = height;
      block.first = o.geometry.drawRange.start;
      block.triangles = e.triangles;
      block.to = to;
      block.draw = call;
      block.group = group;
      block.bucket = bucket;
      block.back = side === T.DoubleSide ? 0 : (side === T.FrontSide) === (o.matrixWorld.determinant() < 0) ? 1 : -1;
      const { pieces } = e;
      // The groups of all meshes are in one row, so every mesh has room for its pieces at its own.
      block.pieces = pieces ? group + 1 : 0;
      if (pieces && (e.sent !== pieces.version || e.at !== group)) {
        device.queue.writeBuffer(this.pieces!, 8 * group, pieces.array, 0, 2 * pieces.count);
        e.sent = pieces.version;
        e.at = group;
      }
      this.calls.set([0, 1, to, 0, 0], call);
      to += 3 * e.triangles;
      group += e.groups;
      bucket += Math.ceil(e.groups / BUCKET);
    }
    device.queue.writeBuffer(this.meshes!, 0, this.memory, 0, STRIDE * this.used);
    device.queue.writeBuffer(this.draws!, 0, this.calls, 0, DRAW_WORDS * this.used);
    const list = graph.import("covered list", this.list!), buckets = graph.import("covered buckets", this.buckets!);
    graph.addClear(buckets, 0, 4 * bucket);
    // One pass for all of them. Each has a group of its own.
    graph.addComputePass("ThreeRT covered triangles").useBuffer(buckets, Access.readWrite).useBuffer(list, Access.write).setRenderFunc(({ compute }) => {
      for (const kernel of [this.ask, this.write]) {
        compute.setPipeline(kernel.pipeline(device));
        for (const [, e, index, position] of turn) {
          const bound = [this.meshes!, index, position, this.draws!, this.list!, this.pieces!, e.id];
          if (!e.ask || !e.write || bound.some((b, i) => b !== e.bound[i])) {
            const table = { mesh: { buffer: this.meshes!, offset: STRIDE * e.id, size: Mesh.size }, index, position, draws: this.draws!, list: this.list!,
              kept: this.kept!, buckets: this.buckets!, pieces: this.pieces! };
            const group = (kernel: Kernel) => kernel.group(device, kernel.resources<GPUBindingResource | GPUBuffer>(table));
            e.bound = bound;
            e.ask = group(this.ask);
            e.write = group(this.write);
          }
          compute.setBindGroup(0, kernel === this.ask ? e.ask : e.write);
          if (e.groups) compute.dispatchWorkgroups(e.groups);
        }
      }
    });
    this.camera = camera;
    return true;
  }

  /** Room for all meshes there are, for a list of so many corners, and for what is known of so many groups of triangles. */
  private reserve(corners: number, asked: number) {
    const { device, used, revision: before } = this;
    if (used > this.blocks.length) {
      const room = Math.ceil(used * 1.5);
      this.meshes?.destroy();
      this.draws?.destroy();
      this.memory = new ArrayBuffer(STRIDE * room);
      this.blocks = Array.from({ length: room }, (_, i) => Mesh.view(this.memory, STRIDE * i));
      this.calls = new Uint32Array(DRAW_WORDS * room);
      this.meshes = device.createBuffer({ label: "ThreeRT covered meshes", size: STRIDE * room, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.draws = device.createBuffer({ label: "ThreeRT covered draws", size: 4 * DRAW_WORDS * room,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
      this.revision++;
    }
    // Each mesh begins a bucket, so more of them need more room.
    if (this.revision !== before || 4 * corners > (this.list?.size ?? 0) || 8 * asked > (this.kept?.size ?? 0)) {
      const room = Math.ceil(corners * 1.25), groups = Math.ceil(asked * 1.25);
      for (const old of [this.list, this.kept, this.buckets, this.pieces]) old?.destroy();
      this.list = device.createBuffer({ label: "ThreeRT covered list", size: 4 * room, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDEX });
      this.kept = device.createBuffer({ label: "ThreeRT covered groups", size: 8 * groups, usage: GPUBufferUsage.STORAGE });
      this.buckets = device.createBuffer({ label: "ThreeRT covered buckets", size: 4 * (Math.ceil(groups / BUCKET) + this.blocks.length),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.pieces = device.createBuffer({ label: "ThreeRT covered pieces", size: 8 * groups, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      for (const e of this.entries.values()) e.sent = -1;
      this.revision++;
    }
  }

  end() { this.camera = undefined; }

  drawn(o: T.Object3D, geometry: T.BufferGeometry, camera: T.Camera) {
    if (camera !== this.camera) return;
    const e = this.entries.get(o);
    return e && e.frame === this.frame && e.geometry === geometry ? e.id : undefined;
  }

  /** What of a mesh may be in the picture. The renderer counts the range of its geometry, which says nothing where it is in pieces. */
  protected override triangles(o: T.Object3D) {
    const e = this.entries.get(o);
    return e?.pieces ? e.triangles : undefined;
  }

  drawOffset(id: number) { return 4 * DRAW_WORDS * id; }
  get indexBuffer() { return this.list!; }
  get drawBuffer() { return this.draws!; }

  dispose() {
    this.end();
    this.meshes?.destroy();
    this.draws?.destroy();
    for (const buffer of [this.list, this.kept, this.buckets, this.pieces]) buffer?.destroy();
    this.entries.clear();
  }
}
