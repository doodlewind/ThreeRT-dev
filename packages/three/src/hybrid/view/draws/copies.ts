// Draw only the copies of an InstancedMesh that can be in the picture. Three.js asks for the mesh as a whole, and some
// part of a forest is always in view: so all of its trees go through the vertex stage, for the G-buffer and once more for
// the camera pass. Here one compute pass asks every copy first, and puts what the vertex stage reads of those in view one
// after the other. Both passes draw from there. No shader changes, and neither does the image. Rays meet all copies as ever.
import * as T from "three/webgpu";
import { Shader, type Kernel } from "../../graph/shader.ts";
import { array, struct, u32, vec4f, vec4u, type View } from "../../graph/struct.ts";
import { stored } from "../../scene/attributes.ts";
import { BUCKET, GROUP, keptWGSL } from "../../shared/kept.ts";
import type { Pass } from "../../shared/listed.ts";
import { callsBack } from "../../passes/surfaces/prepass.ts";

/** With fewer triangles in all of its copies a mesh costs less as one direct draw. */
const MIN_TRIANGLES = 4096;
/** Values that a copy can have, such as its matrix, that of the frame before, its color and its number. */
const COLUMNS = 8;
const DRAW_WORDS = 5;
/** The view is so much wider here. The jitter of an upscaler comes later and moves the picture by up to half a pixel. */
const SLACK = 1 / 64;
/** Frames for which a mesh that has left the picture is still asked, and for which it keeps its place. */
const RECENT = 8, KEPT = 600;

const Batch = struct("Batch", {
  /** The sides of the view in the space of the mesh. What they measure are distances in the world. */
  sides: array(vec4f, 6),
  /** Around the geometry. */
  sphere: vec4f,
  /** Where the values of the first copy are, and how many words each copy has there. The matrix is the first. */
  columns: array(vec4u, COLUMNS),
  used: u32,
  copies: u32,
  /** The place of its first group and its first bucket. */
  group: u32,
  bucket: u32,
});

const shader = new Shader("ThreeRT copies in view", /* wgsl */ `
${Batch.wgsl}
@group(0) var<storage, read> batches: array<Batch>;
// The batch of every group.
@group(0) var<storage, read> owners: array<u32>;
@group(0) var<storage, read> values: array<u32>;
@group(0) var<storage, read_write> packed: array<u32>;
@group(0) var<storage, read_write> draws: array<atomic<u32>>;
${keptWGSL}

fn axis(at: u32) -> vec3f { return bitcast<vec3f>(vec3u(values[at], values[at + 1u], values[at + 2u])); }

// Whether some of its sphere is on the inner side of every side. When in doubt it is.
fn inView(batch: u32, copy: u32) -> bool {
  let at = batches[batch].columns[0].x + 16u * copy;
  let place = axis(at + 12u);
  let matrix = mat4x3f(axis(at), axis(at + 4u), axis(at + 8u), place);
  let sphere = batches[batch].sphere;
  for (var i = 0u; i < 6u; i++) {
    let side = batches[batch].sides[i];
    // The same side in the space of the copy, where the sphere is round however the copy is stretched.
    let own = side.xyz * matrix;
    let rounding = 1e-6 * (dot(abs(side.xyz), abs(place)) + abs(side.w));
    if (dot(own.xyz, sphere.xyz) + own.w + side.w < -sphere.w * length(own.xyz) - rounding) { return false; }
  }
  return true;
}

@compute @workgroup_size(${GROUP})
fn ask(@builtin(local_invocation_index) local: u32, @builtin(workgroup_id) id: vec3u) {
  let batch = owners[id.x];
  let group = id.x - batches[batch].group;
  let copy = ${GROUP}u * group + local;
  if (copy < batches[batch].copies && inView(batch, copy)) { keep(local); }
  workgroupBarrier();
  if (local == 0u) {
    let count = countKept(group, batches[batch].group, batches[batch].bucket);
    if (count > 0u) { atomicAdd(&draws[${DRAW_WORDS}u * batch + 1u], count); }
  }
}

@compute @workgroup_size(${GROUP})
fn write(@builtin(local_invocation_index) local: u32, @builtin(workgroup_id) id: vec3u) {
  let batch = owners[id.x];
  let group = id.x - batches[batch].group;
  let place = placeKept(local, group, batches[batch].group, batches[batch].bucket);
  if (place == NONE) { return; }
  let copy = ${GROUP}u * group + local;
  for (var i = 0u; i < batches[batch].used; i++) {
    let column = batches[batch].columns[i];
    for (var word = 0u; word < column.y; word++) {
      packed[column.x + column.y * place + word] = values[column.x + column.y * copy + word];
    }
  }
}
`);

type Values = (T.BufferAttribute | T.InterleavedBuffer) & {
  isInstancedBufferAttribute?: boolean; isInterleavedBuffer?: boolean; isInstancedInterleavedBuffer?: boolean;
  isStorageInstancedBufferAttribute?: boolean;
};
type Call = { vertexCount: number; firstVertex: number; instanceCount: number };
type RenderObject = {
  object: T.InstancedMesh; material: T.Material; geometry: T.BufferGeometry; camera: T.Camera; group: unknown;
  getIndex(): T.BufferAttribute | null;
  getNodeBuilderState(): { vertexShader: string };
};
type Sets = { attributes: (Values | undefined)[] };
type Draw = (ro: RenderObject, ...rest: unknown[]) => void;
type Backend = { _draw?: Draw; get(resource: object): { buffer?: GPUBuffer } };
type Attributes = { has(attribute: object): boolean; update(attribute: object, type: number): void };
const VERTEX = 1;

/** One value of every copy. */
type Column = {
  values: Values; words: number;
  /** The place in `values` and in `packed`. */
  at: number;
  /** The last frame that drew with it, and the last that has it packed. */
  drawn: number; packed: number;
  /** What was copied last. */
  buffer?: GPUBuffer; version: number;
};
type Entry = {
  columns: Column[];
  /** Copies it has room for. */
  room: number;
  geometry: T.BufferGeometry;
  /** The last frame that drew it, and with what. */
  drawn: number; count: number; first: number; indexed: boolean;
  /** The last frame that has it packed, and how many copies were asked. */
  packed: number; copies: number;
  /** Below zero without a place. */
  id: number; group: number; bucket: number;
};

/** For each renderer who draws only copies in view, by the camera. */
const views = new WeakMap<Backend, Map<T.Camera, CopiesInView>>();
function viewsOf(backend: Backend) {
  let cameras = views.get(backend);
  if (cameras) return cameras;
  views.set(backend, cameras = new Map());
  // The one place where r188 turns a render object into a draw call.
  const draw = backend._draw;
  if (typeof draw !== "function") return;
  backend._draw = (ro, ...rest) => {
    const view = ro.object.isInstancedMesh ? cameras!.get(ro.camera) : undefined;
    if (view) view.draw(ro, rest, () => draw.call(backend, ro, ...rest));
    else draw.call(backend, ro, ...rest);
  };
  return cameras;
}

const wordsOf = (values: Values) =>
  Math.ceil((values.isInterleavedBuffer ? (values as T.InterleavedBuffer).stride : (values as T.BufferAttribute).itemSize) * values.array.BYTES_PER_ELEMENT / 4);
/** Whether a draw goes on in these from copy to copy, and not from vertex to vertex. */
const ofCopies = (values: Values) => !!(values.isInterleavedBuffer ? values.isInstancedInterleavedBuffer : values.isInstancedBufferAttribute);

const { prototype } = T.NodeMaterial;
const stages = ["setupVertex", "setupPosition", "setupPositionView", "setupModelViewProjection"] as const;
/** Whether a material leaves every vertex where the geometry and the matrices have it. */
export function leavesVertices(material: T.Material) {
  const m = material as T.NodeMaterial & { displacementMap?: unknown; geometryNode?: unknown };
  return !m.positionNode && !m.vertexNode && !m.geometryNode && !m.displacementMap && !m.contextNode &&
    stages.every(name => !m[name] || m[name] === prototype[name]);
}

const programs = new WeakMap<object, boolean>();
/** Whether a program asks for the number of the copy it draws. That would be another one here. */
function counts(ro: RenderObject) {
  const state = ro.getNodeBuilderState();
  let known = programs.get(state);
  if (known === undefined) programs.set(state, known = state.vertexShader.includes("instance_index"));
  return known;
}

const spheres = new WeakMap<object, { version: number; sphere: T.Sphere }>();
/** Around the vertices as they are now. The sphere that a geometry has can be an older one, or that of an application. */
export function sphereOf(geometry: T.BufferGeometry) {
  const position = geometry.getAttribute("position") as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
  if (!position || stored(position)) return;
  const data = position instanceof T.InterleavedBufferAttribute ? position.data : position;
  // Some have their values on the GPU alone.
  if (data.usage !== T.StaticDrawUsage || data.array.length < data.count * (position === data ? position.itemSize : (data as T.InterleavedBuffer).stride)) return;
  let known = spheres.get(position);
  if (known?.version !== data.version) {
    const shell = new T.BufferGeometry().setAttribute("position", position);
    shell.computeBoundingSphere();
    spheres.set(position, known = { version: data.version, sphere: shell.boundingSphere! });
  }
  return known!.sphere;
}

export class CopiesInView {
  private readonly device: GPUDevice;
  private readonly renderer: T.WebGPURenderer;
  private readonly backend: Backend;
  private readonly cameras?: Map<T.Camera, CopiesInView>;
  private readonly kernels: Kernel[] = [shader.kernel("ask", "ThreeRT copies in view"), shader.kernel("write", "ThreeRT copies packed")];
  /** The meshes that the last frames have drawn. A draw tells what its vertex stage reads, and the next frame packs that. */
  private readonly entries = new Map<T.InstancedMesh, Entry>();
  /** Someone needs a place. */
  private crowded = false;
  private camera?: T.Camera;
  private frame = 0;
  private groups = 0;
  private buckets = 0;
  private buffers?: Record<"batches" | "owners" | "values" | "packed" | "draws" | "kept" | "buckets", GPUBuffer>;
  private bound: GPUBindGroup[] = [];
  private memory = new ArrayBuffer(0);
  private blocks: View<typeof Batch>[] = [];
  private calls = new Uint32Array(0);
  private readonly passes = new WeakMap<Pass, Pass>();
  private offset = 0;
  private readonly frustum = new T.Frustum();
  private readonly projection = new T.Matrix4();

  constructor(renderer: T.WebGPURenderer, device: GPUDevice) {
    this.device = device;
    this.renderer = renderer;
    this.backend = renderer.backend as unknown as Backend;
    this.cameras = viewsOf(this.backend);
  }

  /** Once everything is in its place. From here to `end` the draws of the camera show only copies in view. Says how many were asked. */
  run(camera: T.Camera) {
    this.end();
    const { _attributes: attributes } = this.renderer as unknown as { _attributes?: Attributes };
    if (!this.cameras || !attributes || (camera as T.ArrayCamera).isArrayCamera) return 0;
    this.frame++;
    this.cameras.set(this.camera = camera, this);
    for (const [mesh, e] of this.entries) if (this.frame - e.drawn > KEPT) {
      this.entries.delete(mesh);
      this.crowded = true;
    }
    if (this.crowded) this.arrange();
    if (!this.buffers) return 0;
    const { device, buffers } = this, encoder = device.createCommandEncoder();
    this.projection.makeScale(1 - SLACK, 1 - SLACK, 1).multiply(camera.projectionMatrix).multiply(camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projection, camera.coordinateSystem, (camera as T.PerspectiveCamera).reversedDepth);
    let asked = 0;
    for (const [mesh, e] of this.entries) {
      if (e.id < 0) continue;
      const block = this.blocks[e.id], sphere = this.frame - e.drawn > RECENT ? undefined : sphereOf(e.geometry);
      block.copies = 0;
      if (!mesh.count || !sphere || !attributes.has(e.columns[0].values)) continue;
      this.fill(e, attributes, encoder);
      sphere.center.toArray(block.sphere);
      block.sphere[3] = sphere.radius;
      const m = mesh.matrixWorld.elements;
      this.frustum.planes.forEach(({ normal: { x, y, z }, constant }, i) => {
        // A view without an end has no plane there. Zeros leave nothing out.
        const known = Number.isFinite(x + y + z + constant);
        for (let k = 0; k < 4; k++) block.sides[4 * i + k] = known ? x * m[4 * k] + y * m[4 * k + 1] + z * m[4 * k + 2] + (k === 3 ? constant : 0) : 0;
      });
      e.copies = block.copies = Math.min(mesh.count, e.room);
      e.packed = this.frame;
      asked += e.copies;
      this.calls.set([e.count, 0, e.first, 0, 0], DRAW_WORDS * e.id);
    }
    if (asked) {
      device.queue.writeBuffer(buffers.batches, 0, this.memory);
      device.queue.writeBuffer(buffers.draws, 0, this.calls);
      encoder.clearBuffer(buffers.buckets, 0, 4 * this.buckets);
      const pass = encoder.beginComputePass({ label: "ThreeRT copies in view" });
      this.kernels.forEach((kernel, i) => {
        pass.setPipeline(kernel.pipeline(device));
        pass.setBindGroup(0, this.bound[i]);
        pass.dispatchWorkgroups(this.groups);
      });
      pass.end();
      device.queue.submit([encoder.finish()]);
    }
    return asked;
  }

  /** The view is drawn. */
  end() {
    if (this.camera && this.cameras?.get(this.camera) === this) this.cameras.delete(this.camera);
    this.camera = undefined;
  }

  /** Whether this frame has the copies of a mesh in view. A recorded draw would have those of its own frame. */
  has(object: T.Object3D) {
    return !!this.camera && this.entries.get(object as T.InstancedMesh)?.packed === this.frame;
  }

  /** Draws the copies in view if they are there with all that the program reads, or else the mesh as it is. */
  draw(ro: RenderObject, rest: unknown[], draw: () => void) {
    // info, context data, pipeline, bindings, vertex buffers, parameters, pass, state
    const values = rest[4] as Values[], pass = rest[6] as GPURenderPassEncoder, { attributes } = rest[7] as Sets;
    const e = this.note(ro, values, rest[5] as Call, pass);
    if (!e) return draw();
    const own = e.columns.map(c => values.indexOf(c.values));
    own.forEach((slot, i) => {
      if (slot < 0) return;
      const { at, words } = e.columns[i];
      pass.setVertexBuffer(slot, this.buffers!.packed, 4 * at, 4 * words * e.copies);
      attributes[slot] = values[slot];
    });
    this.offset = 4 * DRAW_WORDS * e.id;
    rest[6] = this.indirect(rest[6] as Pass);
    draw();
    for (const slot of own) if (slot >= 0) attributes[slot] = undefined;
  }

  /** Remembers what a draw reads. Its entry if this frame has all of that. */
  private note(ro: RenderObject, values: Values[], { vertexCount: count, firstVertex: first, instanceCount }: Call, pass: GPURenderPassEncoder) {
    const { object: mesh, geometry, material } = ro, matrix = mesh.instanceMatrix as Values & T.InstancedBufferAttribute;
    if (ro.group || !mesh.frustumCulled || instanceCount * count < 3 * MIN_TRIANGLES || !values.includes(matrix) || !(matrix.array instanceof Float32Array) ||
        geometry.morphAttributes.position || geometry.indirect || callsBack(mesh) || !pass.executeBundles || !leavesVertices(material) || counts(ro)) return;
    const { frame } = this, indexed = !!ro.getIndex();
    let e = this.entries.get(mesh);
    if (e?.columns[0].values !== matrix || e.room !== matrix.count) {
      this.entries.set(mesh, e = { columns: [], room: matrix.count, geometry, drawn: 0, count, first, indexed, packed: 0, copies: 0, id: -1, group: 0, bucket: 0 });
    }
    let ready = e.packed === frame && e.copies === instanceCount && e.geometry === geometry && e.count === count && e.first === first && e.indexed === indexed;
    for (const data of [matrix, ...values]) {
      if (!ofCopies(data)) continue;
      let column = e.columns.find(c => c.values === data);
      if (!column) {
        e.columns.push(column = { values: data, words: wordsOf(data), at: 0, drawn: 0, packed: 0, version: -1 });
        this.crowded = true;
      }
      column.drawn = frame;
      ready &&= column.packed === frame && column.version === data.version;
    }
    Object.assign(e, { geometry, count, first, indexed, drawn: frame });
    if (ready) return e;
  }

  /** The values of all copies as the draws of this frame would have them. */
  private fill(e: Entry, attributes: Attributes, encoder: GPUCommandEncoder) {
    for (const c of e.columns) {
      const { values } = c;
      if (!attributes.has(values)) continue;
      // Three.js sends what is new when it draws, which is too late here.
      attributes.update(values, VERTEX);
      const buffer = this.backend.get(values).buffer!;
      if (c.buffer !== buffer || c.version !== values.version || values.usage === T.DynamicDrawUsage || values.isStorageInstancedBufferAttribute) {
        encoder.copyBufferToBuffer(buffer, 0, this.buffers!.values, 4 * c.at, Math.min(buffer.size, 4 * c.words * e.room));
        c.buffer = buffer;
        c.version = values.version;
      }
      c.packed = this.frame;
    }
  }

  /** Gives every mesh its place, as far as there is room. */
  private arrange() {
    const { device, entries } = this, { limits } = device;
    const most = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize) / 4;
    let words = 0, batches = 0;
    this.crowded = false;
    this.groups = this.buckets = 0;
    const owners: number[] = [];
    for (const e of entries.values()) {
      e.columns = e.columns.filter((c, i) => !i || this.frame - c.drawn <= RECENT);
      const groups = Math.ceil(e.room / GROUP), size = e.room * e.columns.reduce((sum, c) => sum + c.words, 0);
      e.id = -1;
      if (e.columns.length > COLUMNS || words + size > most || this.groups + groups > limits.maxComputeWorkgroupsPerDimension) continue;
      e.id = batches++;
      e.group = this.groups;
      e.bucket = this.buckets;
      for (const c of e.columns) {
        c.at = words;
        c.buffer = undefined;
        words += c.words * e.room;
      }
      for (let i = 0; i < groups; i++) owners.push(e.id);
      this.groups += groups;
      this.buckets += Math.ceil(groups / BUCKET);
    }
    if (!batches) return;
    const { STORAGE, COPY_SRC, COPY_DST, VERTEX, INDIRECT } = GPUBufferUsage;
    const sizes = { batches: Batch.size * batches, owners: 4 * this.groups, values: 4 * words, packed: 4 * words, draws: 4 * DRAW_WORDS * batches,
      kept: 8 * this.groups, buckets: 4 * this.buckets };
    const usages = { packed: STORAGE | VERTEX, draws: STORAGE | INDIRECT | COPY_SRC | COPY_DST, kept: STORAGE };
    const old: Partial<NonNullable<CopiesInView["buffers"]>> = this.buffers ?? {}, next = { ...old };
    for (const name of Object.keys(sizes) as (keyof typeof sizes)[]) {
      if (sizes[name] <= (old[name]?.size ?? 0)) continue;
      old[name]?.destroy();
      const size = Math.min(4 * most, 4 * Math.ceil(sizes[name] * 1.25 / 4));
      next[name] = device.createBuffer({ label: `ThreeRT copies ${name}`, size, usage: (usages as Record<string, number>)[name] ?? STORAGE | COPY_DST });
    }
    this.buffers = next as NonNullable<CopiesInView["buffers"]>;
    this.bound = this.kernels.map(kernel => kernel.group(device, kernel.resources<GPUBindingResource | GPUBuffer>(this.buffers!)));
    device.queue.writeBuffer(this.buffers.owners, 0, new Uint32Array(owners));
    this.memory = new ArrayBuffer(Batch.size * batches);
    this.blocks = Array.from({ length: batches }, (_, i) => Batch.view(this.memory, Batch.size * i));
    this.calls = new Uint32Array(DRAW_WORDS * batches);
    for (const e of entries.values()) {
      if (e.id < 0) continue;
      const block = this.blocks[e.id];
      e.columns.forEach((c, i) => block.columns.set([c.at, c.words], 4 * i));
      block.used = e.columns.length;
      block.group = e.group;
      block.bucket = e.bucket;
    }
  }

  private indirect(pass: Pass) {
    let p = this.passes.get(pass);
    if (!p) {
      const target = pass as unknown as GPURenderPassEncoder;
      p = Object.create(pass) as Pass;
      p.draw = () => target.drawIndirect(this.buffers!.draws, this.offset);
      p.drawIndexed = () => target.drawIndexedIndirect(this.buffers!.draws, this.offset);
      this.passes.set(pass, p);
    }
    return p;
  }

  dispose() {
    this.end();
    for (const buffer of Object.values(this.buffers ?? {})) buffer.destroy();
    this.buffers = undefined;
    this.entries.clear();
  }
}
