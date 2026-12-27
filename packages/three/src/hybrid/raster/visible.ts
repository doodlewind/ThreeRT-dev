// Draw only the triangles a view can see. A project made for a desktop GPU
// can put millions of triangles in front of a mobile one: most of them are
// behind something, and both raster passes transform all of them for a
// picture of half a million pixels. The scene's acceleration structures are
// built before the G-buffer, so one camera ray per pixel names exactly the
// triangles that reach the picture. Compact their indices, and let every mesh
// draw its share with one indirect call. The image does not change: the rays
// go through the raster's own sample positions, with the same jitter.
//
// Anything the rays cannot vouch for draws as before, and hides nothing.
import * as T from "three/webgpu";
import type { RayScene } from "../../three-compat.ts";
import type { RayChunks } from "../scene/chunks.ts";
import type { RenderGraph } from "../graph/graph.ts";
import { Shader } from "../graph/shader.ts";
import { f32, struct, u32, vec2u, vec3f } from "../graph/struct.ts";

/** Triangles are marked and drawn in groups that follow each other in the index. */
const GROUP = 1;
/** Frames in which every pixel is traced once. */
const RATE = 2;
/** Frames a group is kept after a ray last hit it. A ray and the raster
 * can disagree about a sample on the edge between two triangles; the other
 * one was very likely hit under one of the previous jitters. */
const KEEP = 20;
const MESH_WORDS = 4;
/** Words before the first mesh's draw arguments: a dispatch, padded. */
const DRAW_START = 4;
const DRAW_WORDS = 5;
/** Smaller meshes cost less as one direct draw. */
const MIN_TRIANGLES = 64;

// What a TLAS slot is to a camera ray. Zero lets the ray pass. The slot of a chunk (scene/chunks.ts) holds its number
// instead, and the triangle's origin names the mesh.
const SOLID = 1, FRONT = 2, BACK = 4, MOVING = 8, ID_SHIFT = 4;
const CHUNK = 0x8000_0000;

const View = struct("View", {
  eye: vec3f,
  near: f32,
  /** The camera's axes, scaled by the lens. The jitter is part of the projection. */
  right: vec3f,
  far: f32,
  up: vec3f,
  /** Entries of a list, with the one for its length. */
  capacity: u32,
  ahead: vec3f,
  meshes: u32,
  size: vec2u,
  /** Frames a group is kept. */
  keep: u32,
  /** The first slot of the chunks' members. */
  members: u32,
  /** The pixel of a group whose turn it is. */
  phase: vec2u,
});

const shader = new Shader("ThreeRT visible triangles", /* wgsl */ `
enable wgpu_ray_query;
${View.wgsl}// First bit in the marks, first index in the pool or none, triangles. Marks,
// lists and counts are of groups of ${GROUP} triangles.
struct Mesh { marks: u32, pool: u32, triangles: u32, pad: u32 }
@group(0) var scene: acceleration_structure;
@group(0) var<uniform> view: View;
@group(0) var<storage, read> slots: array<u32>;
@group(0) var<storage, read> meshes: array<Mesh>;
@group(0) var<storage, read_write> marks: array<atomic<u32>>;
// The number of triangles, then the number for every mesh.
@group(0) var<storage, read_write> counts: array<atomic<u32>>;
// Entry 0 holds the length. The others: mesh | age << 16, triangle.
@group(0) var<storage, read_write> list: array<vec2u>;
@group(0) var<storage, read> last: array<vec2u>;
@group(0) var<storage, read_write> draws: array<u32>;
@group(0) var<storage, read> pool: array<u32>;
@group(0) var<storage, read_write> indices: array<u32>;
@group(0) var<storage, read> origins: array<u32>;
// The marks of the last frame, and a bit for every pixel whose neighbours need a ray of their own.
@group(0) var<storage, read> before: array<u32>;
@group(0) var<storage, read_write> open: array<atomic<u32>>;

fn mark(mesh: u32, group: u32, age: u32) {
  let m = meshes[mesh];
  if (group * ${GROUP}u >= m.triangles) { return; }
  let bit = m.marks + group;
  let mask = 1u << (bit & 31u);
  if ((atomicLoad(&marks[bit >> 5u]) & mask) != 0u) { return; }
  if ((atomicOr(&marks[bit >> 5u], mask) & mask) != 0u) { return; }
  let i = atomicAdd(&counts[0], 1u);
  if (i + 1u >= view.capacity) { return; }
  list[i + 1u] = vec2u(mesh | (age << 16u), group);
  atomicAdd(&counts[mesh + 1u], 1u);
}

@compute @workgroup_size(8, 8)
fn look(@builtin(global_invocation_id) id: vec3u) {
  let pixel = id.xy * vec2u(${RATE>1?2:1}u, ${RATE>2?2:1}u) + vec2u(${RATE == 2 ? "(id.y + view.phase.x) & 1u, 0u" : "view.phase"});
  if (any(pixel >= view.size)) { return; }
  let hit = seen(pixel);
  if (hit.x == 0u) { return; }
  let group = hit.y / ${GROUP}u;
  mark(hit.x - 1u, group, 0u);
  // A triangle that was not there, or moves: there can be more of them between the rays.
  let bit = meshes[hit.x - 1u].marks + group;
  if (hit.z != 0u || (before[bit >> 5u] & (1u << (bit & 31u))) == 0u) {
    let i = pixel.y * view.size.x + pixel.x;
    atomicOr(&open[i >> 5u], 1u << (i & 31u));
  }
}
fn isOpen(p: vec2i) -> bool {
  if (any(p < vec2i(0)) || any(p >= vec2i(view.size))) { return false; }
  let i = u32(p.y) * view.size.x + u32(p.x);
  return (atomicLoad(&open[i >> 5u]) & (1u << (i & 31u))) != 0u;
}
// The other pixels, where it matters.
@compute @workgroup_size(8, 8)
fn fill(@builtin(global_invocation_id) id: vec3u) {
  let pixel = id.xy * vec2u(2u, 1u) + vec2u((id.y + view.phase.x + 1u) & 1u, 0u);
  if (any(pixel >= view.size)) { return; }
  let p = vec2i(pixel);
  if (!isOpen(p + vec2i(-1, 0)) && !isOpen(p + vec2i(1, 0)) && !isOpen(p + vec2i(0, -1)) && !isOpen(p + vec2i(0, 1))) { return; }
  let hit = seen(pixel);
  if (hit.x != 0u) { mark(hit.x - 1u, hit.y / ${GROUP}u, 0u); }
}

// The mesh a pixel shows, plus one, its triangle, and whether it moves.
fn seen(pixel: vec2u) -> vec3u {
  let p = (vec2f(pixel) + 0.5) / vec2f(view.size) * 2.0 - 1.0;
  // The distance along this direction is the view depth.
  let d = view.right * p.x - view.up * p.y + view.ahead;
  var start = view.near;
  for (var i = 0u; i < 12u; i++) {
    var q: ray_query;
    rayQueryInitialize(&q, scene, RayDesc(1u, 255u, start, view.far, view.eye, d));
    rayQueryProceed(&q);
    let hit = rayQueryGetCommittedIntersection(&q);
    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) { return vec3u(0u); }
    var slot = slots[hit.instance_custom_data];
    var triangle = hit.primitive_index;
    if (slot >= ${CHUNK}u) {
      let chunk = 2u * (slot - ${CHUNK}u);
      let origin = origins[origins[chunk] + triangle];
      slot = slots[view.members + origins[chunk + 1u] + (origin >> 20u)];
      triangle = origin & 0xfffffu;
    }
    // The face is that of the mesh in its own space: one that is mirrored keeps it, as in the raster.
    let front = hit.front_face;
    if ((slot & ${SOLID}u) != 0u && !((slot & ${FRONT}u) != 0u && !front) && !((slot & ${BACK}u) != 0u && front)) {
      return vec3u(slot >> ${ID_SHIFT}u, triangle, slot & ${MOVING}u);
    }
    // Glass, a cutout or a face that is not drawn: go on right behind it.
    start = hit.t * 1.000001 + 1e-5;
  }
  return vec3u(0u);
}

@compute @workgroup_size(64)
fn keep(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= last[0].x) { return; }
  let entry = last[id.x + 1u];
  let age = (entry.x >> 16u) + 1u;
  if (age <= view.keep) { mark(entry.x & 0xffffu, entry.y, age); }
}

@compute @workgroup_size(1)
fn place() {
  let count = min(atomicLoad(&counts[0]), view.capacity - 1u);
  list[0] = vec2u(count, 0u);
  draws[0] = (count + 63u) / 64u;
  draws[1] = 1u;
  draws[2] = 1u;
  var first = 0u;
  for (var i = 0u; i < view.meshes; i++) {
    let n = atomicLoad(&counts[i + 1u]);
    let at = ${DRAW_START}u + i * ${DRAW_WORDS}u;
    draws[at] = ${3 * GROUP}u * n;
    draws[at + 1u] = 1u;
    draws[at + 2u] = ${3 * GROUP}u * first;
    draws[at + 3u] = 0u;
    draws[at + 4u] = 0u;
    atomicStore(&counts[i + 1u], first);
    first += n;
  }
}

@compute @workgroup_size(64)
fn gather(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= list[0].x) { return; }
  let entry = list[id.x + 1u];
  let mesh = entry.x & 0xffffu;
  let at = ${3 * GROUP}u * atomicAdd(&counts[mesh + 1u], 1u);
  let m = meshes[mesh];
  for (var i = 0u; i < ${3 * GROUP}u; i++) {
    // The last group of a mesh repeats its last corner.
    let corner = min(${3 * GROUP}u * entry.y + i, 3u * m.triangles - 1u);
    if (m.pool == 0xffffffffu) { indices[at + i] = corner; }
    else { indices[at + i] = pool[m.pool + corner]; }
  }
}
`);

type Entry = {
  id: number;
  geometry: T.BufferGeometry;
  index: T.BufferAttribute | null;
  version: number;
  triangles: number;
  /** What the mesh is to a camera ray, without its number. */
  flags: number;
  world: T.Matrix4;
  /** The last frame that traced this mesh. */
  frame: number;
};

type Pass = {
  drawIndexed(...args: number[]): void;
  draw(...args: number[]): void;
};
type Sets = { index: unknown };
type RenderObject = { object: T.Object3D; group: unknown; geometry: T.BufferGeometry; camera: T.Camera };
type Backend = { _draw?(ro: RenderObject, ...rest: unknown[]): void };

export class VisibleTriangles {
  private readonly renderer: T.WebGPURenderer;
  private readonly device: GPUDevice;
  private readonly rays: RayScene;
  private readonly chunks?: RayChunks;
  private none?: GPUBuffer;
  private readonly entries = new Map<T.Object3D, Entry>();
  private slots = new Uint32Array(1024);
  private sent = new Uint32Array(0);
  private highest = 0;
  private frame = 0;
  private stale = true;
  private restart = true;
  private readonly buffers: Record<string, GPUBuffer | undefined> = {};
  private lists: GPUBuffer[] = [];
  private marks: GPUBuffer[] = [];
  private flip = 0;
  private size = [0, 0];
  private readonly view = View.create();
  private camera?: T.Camera;
  private readonly passes = new WeakMap<object, Pass>();
  private offset = 0;
  private sets?: Sets;

  constructor(renderer: T.WebGPURenderer, device: GPUDevice, rays: RayScene, chunks?: RayChunks) {
    this.renderer = renderer;
    this.device = device;
    this.rays = rays;
    this.chunks = chunks;
    // The one place where r188 turns a render object into a draw call.
    const backend = renderer.backend as unknown as Backend, draw = backend._draw;
    if (typeof draw !== "function") return;
    backend._draw = (ro, ...rest) => {
      const id = ro.group ? undefined : this.drawn(ro.object, ro.geometry, ro.camera);
      if (id === undefined) return draw.call(backend, ro, ...rest);
      // info, context data, pipeline, bindings, vertex buffers, parameters, pass, state
      this.offset = this.drawOffset(id);
      this.sets = rest[7] as Sets;
      rest[6] = this.indirect(rest[6] as Pass);
      draw.call(backend, ro, ...rest);
    };
    this.supported = true;
  }

  readonly supported: boolean = false;

  // --- The scene, while the renderer collects its ray instances.

  begin() {
    this.frame++;
    this.numbered.length = 0;
    this.slots.fill(0, 0, this.highest);
    this.highest = 0;
    this.members.length = 0;
  }
  private readonly members: (number | Entry)[] = [];

  /** A mesh whose triangles are traced as parts of chunks, by its number there. */
  member(id: number, kind: number | Entry) { this.members[id] = kind; }

  chunk(slot: number, number: number) { this.occupy(slot, CHUNK + number); }

  /** What the instances of a mesh are to a camera ray. A whole mesh with one
   * material keeps its triangle numbers and can be drawn from the list. */
  kind(o: T.Mesh, m: T.Material, geometry: T.BufferGeometry, camera: T.Camera, solid: boolean, whole: boolean, turned = false) {
    if (!solid || !m.depthTest || !m.depthWrite || !o.layers.test(camera.layers)) return 0;
    let kind = SOLID;
    if (m.side !== T.DoubleSide) kind |= (m.side === T.FrontSide) !== turned ? FRONT : BACK;
    const position = geometry.getAttribute("position"), index = geometry.index;
    const count = index?.count ?? position.count, triangles = count / 3;
    const { start, count: limit } = o.geometry.drawRange;
    // The triangles of a moving figure are often smaller than a pixel, and others every frame.
    if (!whole || (o as T.InstancedMesh).isInstancedMesh || (o as T.SkinnedMesh).isSkinnedMesh || start || limit < count ||
        !Number.isInteger(triangles) || triangles < MIN_TRIANGLES || index !== o.geometry.index ||
        index?.usage === T.DynamicDrawUsage) return kind;
    const version = index?.version ?? 0;
    let e = this.entries.get(o);
    if (!e || e.geometry !== o.geometry || e.index !== index || e.version !== version || e.triangles !== triangles) {
      e = { id: -1, geometry: o.geometry, index, version, triangles, flags: kind, world: o.matrixWorld.clone(), frame: 0 };
      this.entries.set(o, e);
      this.stale = true;
    }
    if (!e.world.equals(o.matrixWorld)) {
      e.world.copy(o.matrixWorld);
      kind |= MOVING;
    }
    e.flags = kind;
    e.frame = this.frame;
    return e;
  }

  occupy(slot: number, kind: number | Entry) {
    if (slot < 0) return;
    this.reserve(slot + 1);
    this.highest = Math.max(this.highest, slot + 1);
    // A mesh's number is known once every mesh of the frame is.
    this.slots[slot] = typeof kind === "number" ? kind : 0;
    if (typeof kind !== "number") this.numbered.push(slot, kind);
  }
  private readonly numbered: (number | Entry)[] = [];

  private reserve(count: number) {
    if (count <= this.slots.length) return;
    const larger = new Uint32Array(Math.max(count, this.slots.length * 2));
    larger.set(this.slots);
    this.slots = larger;
  }

  // --- The pass, between the acceleration structures and the G-buffer.

  /** False leaves every mesh to its own draw. */
  run(graph: RenderGraph, camera: T.Camera, width: number, height: number) {
    const lens = camera as T.PerspectiveCamera;
    if (!this.supported || !lens.isPerspectiveCamera || !this.rays.blasCount) {
      this.numbered.length = 0;
      return false;
    }
    const { device, buffers } = this;
    if (this.stale) this.layout();
    for (let i = 0; i < this.numbered.length; i += 2) {
      const { flags, id } = this.numbered[i + 1] as Entry;
      this.slots[this.numbered[i] as number] = flags | (id + 1) << ID_SHIFT;
    }
    this.numbered.length = 0;
    const slots = this.highest;
    this.reserve(slots + this.members.length);
    for (let i = 0; i < this.members.length; i++) {
      const kind = this.members[i] ?? 0;
      this.slots[this.highest++] = typeof kind === "number" ? kind : kind.flags | (kind.id + 1) << ID_SHIFT;
    }
    if (width !== this.size[0] || height !== this.size[1]) this.resize(width, height);
    this.sendSlots();
    const { projectionMatrix: { elements: p }, matrixWorld: { elements: w } } = lens, { view } = this;
    for (let i = 0; i < 3; i++) {
      view.eye[i] = w[12 + i];
      view.right[i] = w[i] / p[0];
      view.up[i] = w[4 + i] / p[5];
      view.ahead[i] = w[i] * p[8] / p[0] + w[4 + i] * p[9] / p[5] - w[8 + i];
    }
    view.near = lens.near;
    view.far = lens.far;
    view.capacity = this.capacity;
    view.meshes = this.entries.size;
    view.size.set([width, height]);
    view.keep = KEEP;
    view.members = slots;
    const phase = this.frame % RATE;
    view.phase[0] = RATE > 2 ? +(phase === 1 || phase === 2) : phase;
    view.phase[1] = RATE > 2 ? +(phase === 1 || phase === 3) : 0;
    buffers.view ??= device.createBuffer({ size: View.size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buffers.view, 0, View.bytes(view));
    const origins = this.chunks?.table ?? (this.none ??= device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE }));
    const last = this.flip, now = this.flip ^= 1;
    graph.beginRecording(this.renderer.info.frame);
    const held = (name: string) => graph.import(`visible ${name}`, buffers[name]!);
    const resources = {
      scene: this.rays as unknown as GPUBindingResource, view: held("view"), slots: held("slots"), meshes: held("meshes"),
      origins: graph.import("chunk origins", origins), counts: held("counts"), open: held("open"),
      marks: graph.import("visible marks", this.marks[now]), before: graph.import("last visible marks", this.marks[last]),
      list: graph.import("visible list", this.lists[now]), last: graph.import("last visible list", this.lists[last]),
      draws: held("draws"), pool: held("pool"), indices: held("indices"),
    };
    const stage = (name: string) => shader.kernel(name, `ThreeRT visible ${name}`);
    graph.addClear(resources.marks);
    if (RATE === 2) graph.addClear(resources.open);
    graph.addClear(resources.counts);
    graph.addDispatch(stage("look"), resources, Math.ceil(width / (RATE > 1 ? 16 : 8)), Math.ceil(height / (RATE > 2 ? 16 : 8)));
    if (RATE === 2) graph.addDispatch(stage("fill"), resources, Math.ceil(width / 16), Math.ceil(height / 8));
    if (!this.restart) graph.addDispatchIndirect(stage("keep"), resources, resources.draws);
    graph.addDispatch(stage("place"), resources, 1);
    graph.addDispatchIndirect(stage("gather"), resources, resources.draws);
    const encoder = device.createCommandEncoder();
    graph.endRecordingAndExecute(encoder);
    device.queue.submit([encoder.finish()]);
    this.restart = false;
    this.camera = camera;
    return true;
  }

  end() { this.camera = undefined; }

  /** The number of a mesh whose visible triangles this view has, or undefined. */
  drawn(o: T.Object3D, geometry: T.BufferGeometry, camera: T.Camera) {
    if (camera !== this.camera) return;
    const e = this.entries.get(o);
    return e && e.frame === this.frame && e.id >= 0 && e.geometry === geometry ? e.id : undefined;
  }

  drawOffset(id: number) { return 4 * (DRAW_START + DRAW_WORDS * id); }
  get indexBuffer() { return this.buffers.indices!; }
  get drawBuffer() { return this.buffers.draws!; }

  private indirect(pass: Pass) {
    let p = this.passes.get(pass);
    if (!p) {
      const target = pass as unknown as GPURenderPassEncoder;
      const draw = () => {
        target.setIndexBuffer(this.buffers.indices!, "uint32");
        target.drawIndexedIndirect(this.buffers.draws!, this.offset);
        this.sets!.index = null;
      };
      p = Object.create(pass) as Pass;
      p.draw = p.drawIndexed = draw;
      this.passes.set(pass, p);
    }
    return p;
  }

  private capacity = 0;

  /** Changes with the buffers a recorded draw refers to. */
  revision = 0;

  private storage(name: string, size: number, extra = 0) {
    this.buffers[name]?.destroy();
    this.revision++;
    return this.buffers[name] = this.device.createBuffer({
      label: "ThreeRT visible " + name,
      size: Math.max(16, Math.ceil(size / 16) * 16),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | extra,
    });
  }

  private resize(width: number, height: number) {
    this.size = [width, height];
    // Every pixel can name one new triangle; most name the same as before.
    this.capacity = Math.ceil(Math.min(width * height * 1.25, 4e6 / GROUP)) + 2;
    for (const list of this.lists) list.destroy();
    this.lists = [0, 1].map(() => this.device.createBuffer({
      label: "ThreeRT visible list", size: this.capacity * 8,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    }));
    this.storage("open", Math.ceil(width * height / 32) * 4);
    this.storage("indices", this.capacity * 12 * GROUP, GPUBufferUsage.INDEX);
    this.restart = true;
  }

  private sendSlots() {
    const { slots } = this;
    const words = Math.max(this.highest, 4);
    if (!this.buffers.slots || this.buffers.slots.size < words * 4) {
      this.storage("slots", slots.length * 4);
      this.sent = new Uint32Array(slots.length).fill(0xffff_ffff);
    }
    let first = -1, end = 0;
    for (let i = 0; i < Math.min(this.sent.length, slots.length); i++) {
      const value = i < this.highest ? slots[i] : 0;
      if (this.sent[i] === value) continue;
      this.sent[i] = value;
      if (first < 0) first = i;
      end = i + 1;
    }
    if (first >= 0) this.device.queue.writeBuffer(this.buffers.slots!, first * 4, this.sent, first, end - first);
  }

  // Number the meshes and lay out their marks and indices. Only a change of
  // the scene comes here; forget meshes that left it on the same occasion.
  private layout() {
    this.stale = false;
    this.restart = true;
    let id = 0, marks = 0, words = 0;
    const live: Entry[] = [];
    for (const [o, e] of this.entries) {
      if (this.frame - e.frame > 120) this.entries.delete(o);
      else live.push(e);
    }
    const table = new Uint32Array(Math.max(1, live.length) * MESH_WORDS);
    const pools = new Map<T.BufferAttribute, number>();
    for (const e of live) {
      e.id = id++;
      const at = e.id * MESH_WORDS;
      table[at] = marks;
      marks += Math.ceil(e.triangles / GROUP / 32) * 32;
      table[at + 1] = 0xffff_ffff;
      if (e.index) {
        let first = pools.get(e.index);
        if (first === undefined) {
          pools.set(e.index, first = words);
          words += e.index.count;
        }
        table[at + 1] = first;
      }
      table[at + 2] = e.triangles;
    }
    const pool = this.storage("pool", words * 4);
    for (const [index, first] of pools) {
      const data = index.array instanceof Uint32Array ? index.array : Uint32Array.from(index.array);
      this.device.queue.writeBuffer(pool, first * 4, data as Uint32Array<ArrayBuffer>, 0, index.count);
    }
    this.device.queue.writeBuffer(this.storage("meshes", table.byteLength), 0, table);
    for (const old of this.marks) old.destroy();
    this.marks = [0, 1].map(() => this.device.createBuffer({
      label: "ThreeRT visible marks", size: Math.max(16, marks / 8), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }));
    this.storage("counts", 4 * (live.length + 1));
    this.storage("draws", 4 * (DRAW_START + DRAW_WORDS * live.length), GPUBufferUsage.INDIRECT);
  }

  dispose() {
    this.end();
    this.none?.destroy();
    for (const name in this.buffers) this.buffers[name]?.destroy();
    for (const list of [...this.lists, ...this.marks]) list.destroy();
    this.lists = [];
    this.marks = [];
    this.entries.clear();
  }
}
