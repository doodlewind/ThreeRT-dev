// Keeps on the GPU what the camera can resolve. Every mesh is resident up to one of the steps of its file, the first
// always is while the mesh is known. The store finds the step each mesh needs so that no error it draws exceeds a
// pixel, now and where the camera will be shortly, reads the files in the order of how much a mesh is off, and gives up
// detail that has gone out of reach only when memory is needed. A step is read and uploaded once: the vertices that are
// there stay where they are, the triangles are moved by the GPU, and to give up detail is to forget the end of a mesh.
import * as THREE from "three/webgpu";
import { CHUNK_FLOATS, CLUSTER_TRIANGLES, createPacked, readStep, ROOT, writeCluster, VERTEX_BYTES, type MeshData, type MeshRecord, type Packed, type PackIndex } from "./format.ts";
import type { VirtualCopies } from "./batch.ts";
import { VirtualGeometry, type Resident } from "./geometry.ts";
import { Direct, deviceOf, openFile, type ReadRange } from "../streaming/open.ts";
import { BUCKETS, bucketOf, sizeOf } from "./buckets.ts";
import { VirtualGeometryPipeline, type VirtualPipelineOptions } from "./pipeline.ts";
import { VirtualPool, virtualLayout, type Range } from "./pool.ts";
import { share, shortage, ViewCone } from "./view.ts";

export type VirtualStoreOptions = VirtualPipelineOptions & {
  /** Stream to the view on a fast drive (default), or install an entire bounded scene before presentation.
   *  A resident store never evicts, partially reveals or reduces the requested meshes to fit. */
  delivery?: "stream" | "resident";
  /** GPU memory for vertices and triangles together. Default 1 GB. */
  memoryMiB?: number;
  /** Error in pixels that a mesh is refined below. Default 1. */
  pixelError?: number;
  /** Seconds that detail is fetched ahead of the camera's motion. Default 1.5. */
  lookahead?: number;
  /** Bytes asked for and not yet on the GPU, at most. What is needed most is decided this late. Default 64 MB. */
  inFlightMiB?: number;
  /** Milliseconds of a frame for unpacking and uploading. Default 2. */
  budgetMs?: number;
  /** What a frame uploads at most, or one mesh's share of it. Default 16 MB. */
  uploadMiB?: number;
  /** The same where the host reads and unpacks by itself (`@threert/three/streaming`): the GPU copies, and script only
   *  says where to. Default 4 times `uploadMiB`. */
  directMiB?: number;
  /** How much coarser than the picture the things beside it may be where memory is short. They go first; the picture is only
   *  softer once this is not enough. 1: no difference is made. Default 6. */
  beside?: number;
};

/** Metres from the nearest of two points (the camera now, and where it will be shortly) to the nearest placement of an
 *  instanced mesh, divided by the size of that placement. */
export type Nearest = (eyes: readonly THREE.Vector3[]) => number;

/** Where a geometry stands: a mesh, an instanced mesh, a part of a batch, or all its copies there. */
export type Placement = { geometry: THREE.BufferGeometry; matrixWorld: THREE.Matrix4 };

/** Whether it stands at many places. */
const isMany = (p: Placement) => (p as THREE.InstancedMesh).isInstancedMesh || (p as VirtualCopies).isVirtualCopies;
/** The places of what stands at many: their matrices, how many there are, and where each of them is among the matrices. */
function placesOf(p: Placement): { matrices: ArrayLike<number>; count: number; slots?: readonly number[] } | undefined {
  const mesh = p as THREE.InstancedMesh, copies = p as VirtualCopies;
  return mesh.isInstancedMesh ? { matrices: mesh.instanceMatrix.array, count: mesh.count } : copies.isVirtualCopies ? { matrices: copies.matrices, count: copies.count, slots: copies.slots } : undefined;
}

type State = {
  geometry: VirtualGeometry;
  read: ReadRange;
  /** Its place among all of the store. */
  at: number;
  /** Placements in the scene, and who knows their distance if the store is not to work it out. */
  meshes: Placement[];
  nearest?: Nearest;
  /** Metres from the camera to the nearest placement, now or shortly. */
  distance: number;
  /** World size of one unit of the mesh, the largest of its placements. */
  scale: number;
  errorScale: number;
  /** 0 in the picture, 1 well beside it. */
  beside: number;
  /** The smallest prefix that may be installed or retained. */
  minimum: number;
  wanted: number;
  loading: number;
  failures: number;
  checked: number;
  /** What the picture gains by the steps that it lacks. */
  gain: number;
  /** The clusters of what is on the GPU and their errors, at the end of tables with room for more before them: the finer
   *  ones come first. So a mesh that changes its detail, as some do in every frame, copies nothing that it has. */
  chunks?: Float32Array;
  errors?: Float32Array;
  waiting?: { done: () => void; fail: (error: Error) => void }[];
};
/** Brings a mesh from `from` steps to `steps`. */
type Job = {
  state: State; from: number; steps: number; bytes?: Uint8Array; packed?: Packed; step: number; phase: "unpack" | "write"; size: number; over?: boolean;
  /** What it adds, and how much of that is on the GPU. */
  vertices: Range[]; sent: number; clusters: number; at: number;
  /** Where the clusters of the whole mesh will be, the new ones first. `inPlace`: right before those that are there. */
  clusterBase: number; inPlace: boolean;
  /** Where the host reads: its number of the request, and then the vertices and triangles in a buffer and the table of the clusters. */
  ticket?: number; staging?: GPUBuffer; table?: Float32Array;
};
/** What a mesh was drawn as until now, and what of its memory is free once no frame draws it. */
type Retired = { resident?: Resident; vertices: readonly Range[]; clusterBase: number; clusters: number };

export type VirtualStats = {
  meshes: number; resident: number; triangles: number; clusters: number;
  /** Share of the pool in use. */
  memory: number;
  loading: number; queued: number;
  /** Largest error drawn, in pixels, and how many meshes are above their target. */
  worstPixels: number; behind: number;
  /** Above 1 where memory does not hold the wanted detail: all targets are multiplied by it. */
  pressure: number;
  /** The same for what is not in the picture, on top of `pressure`. */
  beside: number;
  readMiB: number; frameMs: number;
  /** Clusters that have made room for others by changing their place. */
  moved: number;
};

const inverse = new THREE.Matrix4(), point = new THREE.Vector3();
const eyes = [new THREE.Vector3(), new THREE.Vector3()], local = [new THREE.Vector3(), new THREE.Vector3()];
const PER_CLUSTER = CLUSTER_TRIANGLES * 12, SPAN = 512;
/** Bytes that a mesh asks for in one go. */
const AT_ONCE = 2 ** 19;
/** Clusters that change their place in one frame, 12 MB of triangles. */
const MOVES = 2 ** 14;
/** What `writeBuffer` copies from. */
const corners = new Uint32Array(SPAN * CLUSTER_TRIANGLES * 3);

/** By how much a matrix makes something larger, at most. This runs for every mesh in every frame, where three calls of
 *  `Math.hypot` take ten times as long. */
const growthOf = (e: ArrayLike<number>) => Math.sqrt(Math.max(e[0] * e[0] + e[1] * e[1] + e[2] * e[2], e[4] * e[4] + e[5] * e[5] + e[6] * e[6], e[8] * e[8] + e[9] * e[9] + e[10] * e[10]));

const byGain = (a: State, b: State) => b.gain - a.gain;

export class VirtualStore {
  readonly delivery: "stream" | "resident";
  /** Actual bytes of complete meshes installed in this store. Wait for complete, then render a warm frame. */
  readonly preparation = { installed: 0, total: 0, complete: false };
  private readonly demand = { vertices: 0, clusters: 0 };
  readonly pool: VirtualPool;
  readonly pipeline: VirtualGeometryPipeline;
  readonly stats: VirtualStats = { meshes: 0, resident: 0, triangles: 0, clusters: 0, memory: 0, loading: 0, queued: 0, worstPixels: 0, behind: 0, pressure: 1, beside: 1, readMiB: 0, frameMs: 0, moved: 0 };
  pixelError: number;
  private readonly lookahead: number;
  private readonly inFlight: number;
  /** Both may change on the way: more while a picture waits for the scene, less while the camera moves. */
  budgetMs: number;
  uploadMiB: number;
  directMiB?: number;
  private readonly direct?: Direct;
  private readonly device: GPUDevice;
  private readonly states = new Map<VirtualGeometry, State>();
  /** The same in no order. Every frame goes through them, thousands, and leaves nothing to collect. */
  private readonly all: State[] = [];
  private readonly queue: State[] = [];
  private readonly jobs: Job[] = [];
  private readonly retired: Retired[] = [];
  /** Bytes that are on their way, or here and not yet on the GPU. */
  private flying = 0;
  /** By how much memory is short, and what of it the picture and the things beside it bear. */
  private short = 1;
  private pressure = 1;
  private aside = 1;
  private readonly mostBeside: number;
  private readonly view = new ViewCone();
  /** Pixels that a metre covers at a metre. */
  private pixels = 1;
  private allowed = 0;
  private asideWas = 1;
  private frame = 0;
  private readonly last = new THREE.Vector3(NaN);
  private readonly velocity = new THREE.Vector3();

  constructor(renderer: THREE.WebGPURenderer, options: VirtualStoreOptions = {}) {
    const { delivery = "stream", memoryMiB = 1024, pixelError = 1, lookahead = 1.5, inFlightMiB = 64, budgetMs = 2, uploadMiB = 16, directMiB, beside = 6, ...pipeline } = options;
    this.delivery = delivery;
    if (delivery === "resident" && (![memoryMiB, inFlightMiB, budgetMs, uploadMiB].every(x => Number.isFinite(x) && x > 0))) throw new RangeError("Resident scene budgets must be positive");
    // A cluster takes room for all of its triangles, 12 bytes each. Over the levels of a mesh there are 1.1 vertices of 32
    // bytes to one: a city seen from its streets has 0.8 in its nearest houses, 1.2 in the far ones, and 1.4 in its leaves.
    const bytes = memoryMiB * 2 ** 20;
    this.pool = new VirtualPool(renderer, { vertices: Math.floor(bytes * 0.74 / VERTEX_BYTES), clusters: Math.floor(bytes * 0.26 / PER_CLUSTER) });
    this.pipeline = new VirtualGeometryPipeline(this.pool, { lodThreshold: pixelError, prebuiltOnly: delivery === "resident", ...pipeline });
    this.pixelError = pixelError;
    this.lookahead = lookahead;
    this.mostBeside = Math.max(1, beside);
    this.inFlight = inFlightMiB * 2 ** 20;
    this.budgetMs = budgetMs;
    this.uploadMiB = uploadMiB;
    this.directMiB = directMiB;
    this.device = deviceOf(renderer);
    this.direct = this.device && Direct.of(this.device);
  }

  /** A mesh of a pack. `proxy` is what rays meet and what is drawn nowhere: a cut of the same mesh. `errorScale`: what
   *  its errors count for. In a crown of leaves nobody sees that each is a few pixels off: with 0.4 there are far fewer. */
  geometry(record: MeshRecord, read: ReadRange, proxy: MeshData & { color?: Float32Array }, { errorScale = 1, minimumSteps = 1 }: {
    errorScale?: number;
    /** Stream the first N steps as one unit. Even under pressure this mesh will never expose a shorter prefix.
     *  Budget these prefixes together with the roots of the rest of the scene. A resident store always takes every step. */
    minimumSteps?: number;
  } = {}) {
    if (!Number.isSafeInteger(minimumSteps) || minimumSteps < 1 || minimumSteps > record.steps.length)
      throw new RangeError(`Invalid minimum steps for ${record.name}`);
    const fixed = this.delivery === "resident", minimum = fixed ? record.steps.length : minimumSteps;
    if (fixed || minimum > 1) {
      const end = record.steps[minimum - 1];
      if (record.steps[0].offset !== 0 || (fixed && end.offset + end.bytes !== record.bytes)) throw new RangeError(`Incomplete mesh record: ${record.name}`);
      const d = this.demand;
      if (d.vertices + end.vertices > this.pool.vertices.size || d.clusters + end.clusters > this.pool.clusters.size) {
        if (!fixed) throw new RangeError(`Minimum mesh detail exceeds the GPU budget at ${record.name}`);
        throw new RangeError(`Resident scene exceeds its GPU budget at ${record.name}. Choose a smaller scene.`);
      }
      d.vertices += end.vertices;
      d.clusters += end.clusters;
    }
    if (fixed) {
      this.preparation.total += record.bytes;
      this.preparation.complete = false;
    }
    const g = new VirtualGeometry(record, proxy);
    const s: State = { geometry: g, read, at: this.all.length, meshes: [], distance: Infinity, scale: 1, errorScale, beside: 0, minimum, wanted: minimum, loading: 0, failures: 0, checked: -1, gain: 0 };
    this.states.set(g, s);
    this.all.push(s);
    return g;
  }

  /** The store watches the distance of a mesh once it is told of it. Call `remove` when it leaves the scene. Whoever
   *  places thousands of instances knows better than the store which are near, and says so with `nearest`. */
  add(mesh: Placement, nearest?: Nearest) { const s = this.state(mesh); if (!s.meshes.includes(mesh)) s.meshes.push(mesh); s.nearest = nearest; s.checked = -1; }
  remove(mesh: Placement) {
    const s = this.state(mesh);
    const k = s.meshes.indexOf(mesh);
    if (k >= 0) s.meshes.splice(k, 1);
    if (!s.meshes.length) s.distance = Infinity;
  }
  private state(mesh: Placement) {
    const s = this.states.get(mesh.geometry as VirtualGeometry);
    if (!s) throw new Error("The mesh has no geometry of this store");
    return s;
  }

  /** Frees a mesh's memory for good. */
  forget(g: VirtualGeometry) {
    const r = g.resident;
    if (r) this.retired.push({ resident: r, vertices: r.vertices, clusterBase: r.clusterBase, clusters: r.chunkCount });
    g.resident = undefined;
    const s = this.states.get(g);
    if (s) {
      if (this.delivery === "resident" || s.minimum > 1) {
        const end = g.record.steps[s.minimum - 1];
        this.demand.vertices -= end.vertices;
        this.demand.clusters -= end.clusters;
      }
      if (this.delivery === "resident") {
        for (const w of s.waiting ?? []) w.fail(new Error("Resident mesh was removed during preparation"));
        s.waiting = undefined;
        this.preparation.total -= g.record.bytes;
        if (r) this.preparation.installed -= g.record.bytes;
        this.preparation.complete = false;
        for (const job of this.jobs.slice()) if (job.state === s) this.cancel(job);
      }
      const last = this.all.pop()!;
      if (last !== s) this.all[last.at = s.at] = last;
      this.states.delete(g);
    }
    g.dispose();
  }

  /** Is the measured target for this view on the GPU? Call after update, for
   * example before revealing a foreground object in a streaming scene. */
  atTarget(g: VirtualGeometry): boolean {
    const s = this.states.get(g);
    return !!(s && g.resident && g.resident.steps >= (this.delivery === "resident" ? g.record.steps.length : s.wanted));
  }

  /** Resolves when the initial prefix is on the GPU (one step by default, every step in resident mode). */
  ready(g: VirtualGeometry): Promise<void> {
    const s = this.states.get(g);
    if (this.delivery === "resident" && (!s || s.failures)) return Promise.reject(new Error("Resident mesh is unavailable"));
    if (!s || g.resident) return Promise.resolve();
    return new Promise((done, fail) => (s.waiting ??= []).push({ done, fail }));
  }

  /** Once a frame, before the scene is rendered. `height` is that of the picture drawn, in pixels. */
  update(camera: THREE.PerspectiveCamera, height: number, dt: number) {
    const start = performance.now(), { stats } = this;
    this.frame++;
    for (const r of this.retired) this.drop(r);
    this.retired.length = 0;
    camera.updateWorldMatrix(true, false);
    eyes[0].setFromMatrixPosition(camera.matrixWorld);
    const jumped = Number.isNaN(this.last.x) || eyes[0].distanceTo(this.last) > 50;
    if (jumped) this.velocity.set(0, 0, 0);
    else if (dt > 0) this.velocity.lerp(point.copy(eyes[0]).sub(this.last).divideScalar(dt), Math.min(1, dt * 6));
    this.last.copy(eyes[0]);
    eyes[1].copy(eyes[0]).addScaledVector(this.velocity, this.lookahead);
    const pixels = this.pixels = camera.projectionMatrix.elements[5] * height / 2;
    this.view.update(camera, dt);
    this.direct?.to.take();
    if (this.delivery === "resident") this.prepareSet();
    else {
      this.measure(pixels, jumped);
      this.request(pixels);
      this.install(performance.now());
    }
    stats.meshes = this.states.size;
    stats.memory = 1 - Math.min(this.pool.vertices.free / this.pool.vertices.size, this.pool.clusters.free / this.pool.clusters.size);
    stats.pressure = this.pressure;
    stats.beside = this.aside;
    stats.frameMs = performance.now() - start;
  }

  /** One read per mesh, even if its DAG has many steps. Admission was checked for the entire set at registration.
   *  In particular a missing file, a short read or a fragmented pool must never reveal the coarse step after a timeout. */
  private prepareSet() {
    const { stats, preparation: p } = this;
    if (p.complete) return;
    const start = performance.now();
    let queued = 0, admitted = false;
    for (const s of this.all) {
      if (s.loading || s.geometry.resident) continue;
      const r = s.geometry.record;
      if (s.failures) throw new Error(`Could not read the complete mesh ${r.name}`);
      if ((this.flying && this.flying + r.bytes > this.inFlight) || (admitted && performance.now() - start >= this.budgetMs)) { queued++; continue; }
      s.wanted = r.steps.length;
      if (!this.fetch(s, 0, s.wanted)) throw new RangeError(`No contiguous space for ${r.name}. Use a fresh resident store.`);
      admitted = true;
    }
    this.install(start);
    stats.loading = this.jobs.length;
    stats.queued = queued;
    stats.resident = stats.triangles = stats.clusters = 0;
    for (const s of this.all) {
      const r = s.geometry.resident;
      if (!r) continue;
      stats.resident++;
      stats.triangles += s.geometry.record.steps[r.steps - 1].triangles;
      stats.clusters += r.chunkCount;
    }
    stats.behind = this.all.length - stats.resident;
    p.complete = !stats.behind && p.installed === p.total;
  }

  /** The error of a mesh as it would be drawn now, in pixels: Infinity before it has arrived. For whoever shows one mesh
   *  in place of another, as a house for its street: the one that takes over should not be the coarser of the two. */
  error(mesh: Placement) {
    const s = this.state(mesh), r = s.geometry.resident;
    if (!r) return Infinity;
    if (s.checked < 0) { this.distance(s); this.look(s); this.want(s); s.checked = this.frame; }
    return this.seen(s, r.error, this.pixels);
  }
  /** Whether `mesh` can take the place of `shown` without a loss. */
  replaces(mesh: Placement, shown?: Placement) {
    const e = this.error(mesh);
    if (e === Infinity || !shown || e <= Math.max(this.pixelError * this.pressure * 1.01, this.error(shown))) return e < Infinity;
    // The box of one may reach the eye and that of the other not. What is as true to the original is no loss at any distance.
    const metres = (m: Placement) => { const s = this.state(m), r = s.geometry.resident; return r ? r.error * s.scale : Infinity; };
    return metres(mesh) <= metres(shown);
  }

  /** Pixels that an error of a mesh covers; beside the picture they count for less. */
  private seen(s: State, error: number, pixels: number) { return s.distance === Infinity ? 0 : error * s.errorScale * s.scale * pixels / (Math.max(s.distance, 0.05) * (1 + s.beside * (this.aside - 1))); }
  /** By what factor a distance counts for more at a place, for those who give `nearest`: 1 in the picture. */
  away(center: THREE.Vector3, radius: number) { return 1 + this.view.beside(center, radius) * (this.aside - 1); }

  private look(s: State) {
    s.beside = 1;
    const ball = s.geometry.boundingSphere!;
    // One by one, here and below: a loop over a list makes an object each time, thousands in a frame.
    for (let k = 0; k < s.meshes.length; k++) {
      const mesh = s.meshes[k];
      if (isMany(mesh)) { s.beside = 0; return; }
      const e = mesh.matrixWorld.elements, size = growthOf(e);
      s.beside = Math.min(s.beside, this.view.beside(point.copy(ball.center).applyMatrix4(mesh.matrixWorld), ball.radius * size));
      if (!s.beside) return;
    }
  }

  private measure(pixels: number, jumped: boolean) {
    const { stats } = this;
    let vertices = 0, clusters = 0, finer = false;
    stats.resident = stats.triangles = stats.clusters = stats.behind = stats.worstPixels = 0;
    // The error, in metres at one metre, that may be seen. What it asks of a mesh changes with it and with the distance.
    const allowed = this.pixelError * this.pressure / pixels, again = allowed !== this.allowed || this.aside !== this.asideWas;
    this.allowed = allowed;
    this.asideWas = this.aside;
    for (let k = 0; k < this.all.length; k++) {
      const s = this.all[k];
      if (!s.meshes.length) continue;
      const mesh = s.meshes[0], many = isMany(mesh) ? (mesh as VirtualCopies).count : 1;
      // What is far away hardly changes its share of the picture in a few frames, however fast the camera goes. And
      // thousands of placements take a while to go through.
      const far = Math.min(16, Math.max(1, Math.floor(s.distance / 15))), period = s.distance === Infinity ? 1 : Math.max(far, many > 256 ? 8 : 1);
      const { steps } = s.geometry.record, due = s.checked < 0 || jumped || (this.frame + s.geometry.id) % period === 0;
      if (due) { this.distance(s); s.checked = this.frame; }
      const { beside } = s;
      // A mesh that comes into the picture may wait for one frame more: its next step takes longer to arrive.
      if (due || period === 1 || ((this.frame ^ s.geometry.id) & 1) === 0) this.look(s);
      if (due || again || s.beside !== beside) this.want(s);
      const want = s.wanted;
      vertices += steps[want - 1].vertices;
      clusters += steps[want - 1].clusters;
      finer ||= want > s.minimum;
      const r = s.geometry.resident;
      if (!r) continue;
      stats.resident++;
      stats.triangles += steps[r.steps - 1].triangles;
      stats.clusters += r.chunkCount;
      if (r.steps < want) { stats.behind++; stats.worstPixels = Math.max(stats.worstPixels, this.seen(s, steps[r.steps - 1].error, pixels)); }
    }
    // One factor for the whole scene, so that memory running short is a slightly softer picture and not a missing house. What
    // nobody looks at goes without first.
    const full = Math.max(vertices / this.pool.vertices.size, clusters / this.pool.clusters.size);
    // With every mesh at its coarsest there is nothing left to give up, however short memory is.
    if (finer || full < 0.85) this.short = shortage(this.short, full);
    const { beside, picture } = share(this.short, this.mostBeside);
    this.aside = beside;
    this.pressure = picture;
  }

  private want(s: State) {
    const { steps } = s.geometry.record;
    s.wanted = s.minimum;
    while (s.wanted < steps.length && this.seen(s, steps[s.wanted - 1].error, 1) > this.allowed) s.wanted++;
  }

  private distance(s: State) {
    if (s.nearest) { s.distance = Math.max(0, s.nearest(eyes)); s.scale = 1; return; }
    let near = Infinity, scale = 0;
    const box = s.geometry.boundingBox!;
    for (let m = 0; m < s.meshes.length; m++) {
      const mesh = s.meshes[m];
      const places = isMany(mesh) ? placesOf(mesh) : undefined;
      const e = mesh.matrixWorld.elements;
      const size = growthOf(e);
      inverse.copy(mesh.matrixWorld).invert();
      for (let k = 0; k < 2; k++) local[k].copy(eyes[k]).applyMatrix4(inverse);
      if (!places) {
        scale = Math.max(scale, size);
        near = Math.min(near, box.distanceToPoint(local[0]) * size, box.distanceToPoint(local[1]) * size);
        continue;
      }
      const { matrices: a, slots } = places, r = s.geometry.record.radius, c = s.geometry.record.center;
      for (let i = 0; i < places.count; i++) {
        const o = (slots ? slots[i] : i) * 16, x = a[o] * c[0] + a[o + 4] * c[1] + a[o + 8] * c[2] + a[o + 12];
        const y = a[o + 1] * c[0] + a[o + 5] * c[1] + a[o + 9] * c[2] + a[o + 13], z = a[o + 2] * c[0] + a[o + 6] * c[1] + a[o + 10] * c[2] + a[o + 14];
        const sq = a[o] * a[o] + a[o + 1] * a[o + 1] + a[o + 2] * a[o + 2], sy = a[o + 4] * a[o + 4] + a[o + 5] * a[o + 5] + a[o + 6] * a[o + 6];
        const own = Math.sqrt(Math.max(sq, sy, a[o + 8] * a[o + 8] + a[o + 9] * a[o + 9] + a[o + 10] * a[o + 10]));
        if (own * size > scale) scale = own * size;
        for (let k = 0; k < 2; k++) {
          const eye = local[k], d = (Math.sqrt((x - eye.x) ** 2 + (y - eye.y) ** 2 + (z - eye.z) ** 2) - r * own) * size;
          if (d < near) near = d;
        }
      }
    }
    s.distance = Math.max(0, near);
    s.scale = scale || 1;
  }

  private request(pixels: number) {
    // What was on its way for a place that the camera has left would only be in the way of what is needed now.
    for (let k = this.jobs.length - 1; k >= 0; k--) {
      const job = this.jobs[k], { state: s } = job, r = s.geometry.resident;
      if (!this.states.has(s.geometry) || (r && job.steps > r.steps && (!s.meshes.length || s.wanted <= r.steps))) this.cancel(job);
    }
    const { queue } = this;
    queue.length = 0;
    for (let k = 0; k < this.all.length; k++) {
      const s = this.all[k];
      if (s.loading || s.failures > 5) continue;
      const r = s.geometry.resident;
      if (r && (!s.meshes.length || r.steps >= s.wanted)) continue;
      s.gain = this.lack(s, pixels);
      queue.push(s);
    }
    this.stats.queued = queue.length;
    // Most frames ask for nothing: as much as may be is on its way.
    if (this.flying < this.inFlight) queue.sort(byGain);
    let clusters = 0, vertices = 0, cramped = 0;
    for (const s of queue) {
      if (this.flying >= this.inFlight) break;
      // Not all at once where the mesh is far off its target: a part of it is on screen much sooner. A small one comes whole.
      const have = s.geometry.resident?.steps ?? 0, { steps: all } = s.geometry.record, begin = all[have].offset;
      let steps = Math.max(have + 1, s.minimum);
      while (steps < s.wanted && all[steps].offset + all[steps].bytes - begin < AT_ONCE) steps++;
      const last = all[steps - 1];
      const more = last.vertices - (have ? all[have - 1].vertices : 0), { pool } = this;
      // Room that something more urgent waits for is not given to what comes after it.
      const first = !clusters && !cramped, fits = pool.clusters.free - clusters - cramped >= last.clusters && pool.vertices.free - vertices >= more;
      if ((first || fits) && this.fetch(s, have, steps)) continue;
      // There is room for it, but in pieces.
      if (fits && !cramped) { cramped = last.clusters; continue; }
      clusters += last.clusters;
      vertices += more;
    }
    if (clusters) this.relieve(vertices, clusters);
    if (cramped) this.compact(cramped);
    this.stats.loading = this.jobs.length;
  }

  /** How much the picture lacks without a mesh, or with it as it is: first what there is nothing of, from near to far. */
  private lack(s: State, pixels: number) { const r = s.geometry.resident; return r ? Math.min(1e6, this.seen(s, r.error, pixels)) : 1e6 + 1e6 / (1 + s.distance); }

  /** Asks for the steps after the first `from`. False if there is no room for them. */
  private fetch(s: State, from: number, steps: number): boolean {
    const { record, resident } = s.geometry, last = record.steps[steps - 1], had = from ? record.steps[from - 1] : undefined, { vertices, clusters } = this.pool;
    const more = last.vertices - (had?.vertices ?? 0), add = last.clusters - (had?.clusters ?? 0), great = last.clusters > clusters.size / 1024;
    if (vertices.free < more) return false;
    const inPlace = !!resident && clusters.takeBefore(resident.clusterBase, add), clusterBase = inPlace ? resident!.clusterBase - add : great ? clusters.takeLast(last.clusters) : clusters.take(last.clusters);
    if (clusterBase < 0) return false;
    const offset = record.steps[from].offset, bytes = last.offset + last.bytes - offset;
    const job: Job = { state: s, from, steps, step: from, at: 0, sent: 0, vertices: vertices.gather(more)!, clusters: add, clusterBase, inPlace, size: bytes, phase: "unpack" };
    s.loading = steps;
    this.flying += bytes;
    this.jobs.push(job);
    const fail = () => {
      if (job.over) return;
      this.cancel(job);
      s.failures++;
      if (this.delivery === "resident") {
        for (const w of s.waiting ?? []) w.fail(new Error(`Could not read the complete mesh ${record.name}`));
        s.waiting = undefined;
      }
    };
    const file = this.direct?.file(s.read);
    if (file !== undefined) {
      const totals = [had?.vertices ?? 0, had?.clusters ?? 0, had?.refs ?? 0, 0], ranges: number[] = [];
      for (let k = from; k < steps; k++) { const t = record.steps[k]; totals.push(t.vertices, t.clusters, t.refs, t.offset - offset); }
      for (const r of resident?.vertices ?? []) ranges.push(r.at, r.count);
      for (const r of job.vertices) ranges.push(r.at, r.count);
      job.ticket = this.direct!.to.mesh(file, record.offset + offset, bytes, Uint32Array.from(totals), Uint32Array.from(ranges), s.errorScale, (staging, data) => {
        job.ticket = undefined;
        if (!staging) return fail();
        job.staging = staging;
        job.table = new Float32Array(data as ArrayBuffer);
        this.stats.readMiB += bytes / 2 ** 20;
      });
      return true;
    }
    try {
      const got = s.read(record.offset + offset, bytes);
      const accept = (b: Uint8Array) => {
        if (job.over) return;
        if (b.byteLength !== bytes) return fail();
        job.bytes = b;
        this.stats.readMiB += bytes / 2 ** 20;
      };
      if (got instanceof Uint8Array) accept(got);
      else got.then(accept, fail);
    } catch { fail(); }
    return true;
  }
  private cancel(job: Job) {
    for (const r of job.vertices) this.pool.vertices.give(r.at, r.count);
    this.pool.clusters.give(job.clusterBase, job.inPlace ? job.clusters : job.state.geometry.record.steps[job.steps - 1].clusters);
    this.end(job);
  }
  private end(job: Job) {
    if (job.ticket) this.direct!.to.cancel(job.ticket);
    job.staging?.destroy();
    job.staging = undefined;
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.flying -= job.size;
    job.over = true;
    job.state.loading = 0;
  }

  /** Joins free room for `clusters` clusters to one piece, which is free from the next frame on. The meshes that lie between
   *  move up: the GPU copies their triangles, and all that is to be told is where they begin. */
  private compact(clusters: number) {
    const { pool } = this, placed = new Map<number, Resident>();
    for (const s of this.all) { const r = s.geometry.resident; if (r && !s.loading) placed.set(r.clusterBase, r); }
    // What a mesh on its way will take, or has just left, belongs to none of them.
    const between = (from: number, to: number) => { let at = from; while (at < to) { const r = placed.get(at); if (!r) return -1; at += r.chunkCount; } return to - from; };
    const found = pool.clusters.cheapest(clusters, between);
    if (!found) return;
    const { first } = found, moves: { from: number; to: number; count: number }[] = [];
    let { last } = found, to = pool.clusters.start(first), units = 0;
    // As far as one frame goes: the next one has less to move.
    for (let k = first; k < last; k++) {
      units += between(pool.clusters.end(k), pool.clusters.start(k + 1));
      if (units > MOVES && k > first) { last = k; break; }
    }
    for (let k = first; k < last; k++) for (let at = pool.clusters.end(k); at < pool.clusters.start(k + 1);) {
      const r = placed.get(at)!, count = r.chunkCount;
      moves.push({ from: at, to, count });
      r.clusterBase = to;
      r.triangleBase = to * CLUSTER_TRIANGLES;
      this.pipeline.moved(r);
      at += count;
      to += count;
    }
    if (!moves.length) return;
    pool.moveTriangles(...moves);
    this.retired.push({ vertices: [], clusterBase: to, clusters: pool.clusters.close(first, last) });
    this.stats.moved += moves.reduce((n, m) => n + m.count, 0);
  }

  /** Drops the detail that is furthest beyond what its mesh needs, until there will be room for so many vertices and clusters. */
  private relieve(vertices: number, clusters: number) {
    const spare: { s: State; waste: number }[] = [];
    for (const s of this.all) {
      const r = s.geometry.resident;
      if (!r || s.loading || r.steps <= s.wanted) continue;
      const { steps } = s.geometry.record;
      spare.push({ s, waste: (steps[r.steps - 1].clusters - steps[s.wanted - 1].clusters) / (1 + this.seen(s, r.error, this.pixels) * 100) });
    }
    spare.sort((a, b) => b.waste - a.waste);
    // What stays of a mesh goes to the tables of the pipeline once more.
    let bytes = this.uploadMiB * 2 ** 20;
    for (const { s } of spare) {
      if ((vertices <= 0 && clusters <= 0) || bytes <= 0) return;
      const { steps } = s.geometry.record, last = steps[s.wanted - 1], now = steps[s.geometry.resident!.steps - 1];
      this.shorten(s, s.wanted);
      vertices -= now.vertices - last.vertices;
      clusters -= now.clusters - last.clusters;
      bytes -= last.clusters * CHUNK_FLOATS * 4;
    }
  }

  /** Leaves the first `steps` steps of a mesh. The clusters lie in the pool with those of the last step first. */
  private shorten(s: State, steps: number) {
    const g = s.geometry, r = g.resident!, last = g.record.steps[steps - 1], gone = r.chunkCount - last.clusters, kept: Range[] = [], free: Range[] = [];
    let left = last.vertices;
    for (const { at, count } of r.vertices) {
      const n = Math.min(left, count);
      if (n) kept.push({ at, count: n });
      if (n < count) free.push({ at: at + n, count: count - n });
      left -= n;
    }
    g.resident = this.resident(s, steps, kept, r.clusterBase + gone, last.clusters);
    this.retired.push({ resident: r, vertices: free, clusterBase: r.clusterBase, clusters: gone });
  }

  /** Where the host has unpacked a mesh, the GPU copies it to its places. */
  private copy() {
    const here = this.jobs.filter(j => j.staging).map(job => ({ job, gain: this.lack(job.state, this.pixels) }));
    if (!here.length) return;
    here.sort((a, b) => b.gain - a.gain);
    const encoder = this.device.createCommandEncoder({ label: "ThreeRT streamed meshes" }), ready: Job[] = [];
    let bytes = (this.directMiB ?? this.uploadMiB * 4) * 2 ** 20;
    for (const { job } of here) {
      if (bytes <= 0) break;
      this.pool.copyIn(encoder, job.staging!, job.vertices, job.clusterBase, job.clusters);
      bytes -= job.staging!.size;
      ready.push(job);
    }
    this.device.queue.submit([encoder.finish()]);
    for (const job of ready) {
      this.end(job);
      this.swap(job, job.table!);
    }
  }

  // Unpacking is spread over frames by the milliseconds it takes. A mesh changes hands between two frames as a whole.
  private install(start: number) {
    let bytes = this.uploadMiB * 2 ** 20;
    // Even a sub-timer budget must make progress on one unit of a resident upload.
    let started = false;
    const left = () => !started && this.delivery === "resident" || bytes > 0 && performance.now() - start < this.budgetMs;
    const here = this.jobs.filter(j => j.bytes).map(job => ({ job, gain: this.lack(job.state, this.pixels) }));
    here.sort((a, b) => b.gain - a.gain);
    this.copy();
    for (const { job } of here) {
      const { record, resident } = job.state.geometry, there = job.from ? record.steps[job.from - 1].vertices : 0;
      if (!left()) return;
      const p = job.packed ??= createPacked(record, job.steps, job.bytes!, job.from);
      while (job.phase === "unpack") {
        if (!left()) return;
        readStep(record, job.step, p);
        started = true;
        if (++job.step === job.steps) { job.phase = "write"; job.step = job.from; }
      }
      const slice = 2 ** 15;
      let first = 0;
      for (const r of job.vertices) {
        while (job.sent < first + r.count) {
          if (!left()) return;
          // The vertices of a step are in the file as they are on the GPU.
          const v = there + job.sent;
          while (record.steps[job.step].vertices <= v) job.step++;
          const s = record.steps[job.step], from = job.step ? record.steps[job.step - 1].vertices : 0;
          const n = Math.min(slice, first + r.count - job.sent, s.vertices - v);
          this.pool.writeVertices(r.at + job.sent - first, p.bytes, s.offset - p.base + (v - from) * VERTEX_BYTES, n * VERTEX_BYTES);
          job.sent += n;
          started = true;
          bytes -= n * VERTEX_BYTES;
        }
        first += r.count;
      }
      while (job.at < p.clusters) {
        if (!left()) return;
        // The pipeline reads the clusters fine first, the file has them coarse first.
        const n = Math.min(SPAN, p.clusters - job.at), place = placer(resident ? [...resident.vertices, ...job.vertices] : job.vertices);
        for (let c = 0; c < n; c++) writeCluster(p, p.clusters - 1 - job.at - c, place, corners, c * CLUSTER_TRIANGLES * 3);
        this.pool.writeTriangles(job.clusterBase + job.at, corners, 0, n * CLUSTER_TRIANGLES * 3);
        bytes -= n * PER_CLUSTER;
        job.at += n;
        started = true;
      }
      this.end(job);
      this.swap(job, tableOf(p, job.state.errorScale));
    }
  }

  /** `table`: the clusters that a job has brought, the finest first. */
  private swap(job: Job, table: Float32Array) {
    const { state: s, clusters } = job, g = s.geometry, r = g.resident, all = clusters + (r?.chunkCount ?? 0);
    const { chunks, errors } = this.room(s, r?.chunkCount ?? 0, all, table), first = errors.length - all;
    if (chunks !== table) chunks.set(table, first * CHUNK_FLOATS);
    for (let c = 0; c < clusters; c++) errors[first + c] = table[c * CHUNK_FLOATS + 16];
    if (r) {
      if (!job.inPlace) this.pool.moveTriangles({ from: r.clusterBase, to: job.clusterBase + clusters, count: r.chunkCount });
      this.retired.push({ resident: r, vertices: [], clusterBase: r.clusterBase, clusters: job.inPlace ? 0 : r.chunkCount });
    }
    g.resident = this.resident(s, job.steps, r ? [...r.vertices, ...job.vertices] : job.vertices, job.clusterBase, all);
    if (this.delivery === "resident") this.preparation.installed += job.size;
    s.failures = 0;
    for (const w of s.waiting ?? []) w.done();
    s.waiting = undefined;
  }

  /** The tables of a mesh with room for `all` clusters, `had` of which are there. The first ones it gets are its tables. */
  private room(s: State, had: number, all: number, table: Float32Array) {
    const { chunks, errors } = s;
    if (chunks && errors && errors.length >= all) return { chunks, errors };
    if (!had) return { chunks: s.chunks = table, errors: s.errors = new Float32Array(all) };
    const size = Math.min(all * 2, Math.max(all, s.geometry.record.steps.at(-1)!.clusters)), from = errors!.length - had;
    s.chunks = new Float32Array(size * CHUNK_FLOATS);
    s.errors = new Float32Array(size);
    s.chunks.set(chunks!.subarray(from * CHUNK_FLOATS), (size - had) * CHUNK_FLOATS);
    s.errors.set(errors!.subarray(from), size - had);
    return { chunks: s.chunks, errors: s.errors };
  }

  /** What is drawn of a mesh whose first `steps` steps are in the pool: the last `count` clusters of its tables. */
  private resident(s: State, steps: number, vertices: Range[], clusterBase: number, count: number): Resident {
    const g = s.geometry, last = g.record.steps[steps - 1], from = s.errors!.length - count;
    const chunks = s.chunks!.subarray(from * CHUNK_FLOATS), errors = s.errors!.subarray(from);
    // The finest clusters loaded are the finest there are for now, at any distance.
    for (let c = 0; c < errors.length; c++) chunks[c * CHUNK_FLOATS + 16] = errors[c] <= last.error ? 0 : errors[c] * s.errorScale;
    const lods = bands(chunks);
    // Meshes of about one size share a draw.
    const all = g.record.steps.at(-1)!.clusters, alone = s.meshes.some(m => (m as THREE.InstancedMesh).isInstancedMesh), size = alone ? sizeOf(all) : BUCKETS[bucketOf(all)][0];
    // Values of each instance, set on the geometry as on any other of three.js.
    const instanced = Object.entries(g.attributes).filter(([, a]) => (a as THREE.InstancedBufferAttribute).isInstancedBufferAttribute).map(([name, a]) => ({ name, itemSize: a.itemSize }));
    return {
      virtual: true, steps, error: last.error, vertices, clusterBase,
      triangleBase: clusterBase * CLUSTER_TRIANGLES, chunkArray: chunks, errors, chunkCount: errors.length, lodOffsetValues: lods, lodCount: lods.length,
      hierarchy: true, maxChunks: size, instancedAttributes: instanced, attributeLayout: virtualLayout,
      layoutKey: ["virtual", alone ? "one" : "many", size, ...instanced.map(a => a.name + a.itemSize)].join(":"),
      geometry: g, pool: this.pool, errorScale: s.errorScale, boundingSphere: g.boundingSphere!, boundingBox: g.boundingBox!,
    };
  }

  private drop({ resident, vertices, clusterBase, clusters }: Retired) {
    if (resident) this.pipeline.release(resident);
    for (const v of vertices) this.pool.vertices.give(v.at, v.count);
    this.pool.clusters.give(clusterBase, clusters);
  }

  dispose() {
    for (const job of this.jobs.slice()) this.cancel(job);
    for (const g of [...this.states.keys()]) this.forget(g);
    this.pipeline.dispose();
    this.pool.dispose();
  }
}

/** The clusters of some steps as the pipeline reads them: fine first, where the file has them coarse first. */
function tableOf(p: Packed, errorScale: number) {
  const out = new Float32Array(p.clusters * CHUNK_FLOATS);
  for (let c = 0; c < p.clusters; c++) {
    const at = c * CHUNK_FLOATS, from = (p.clusters - 1 - c) * CHUNK_FLOATS;
    for (let j = 0; j < CHUNK_FLOATS; j++) out[at + j] = p.chunks[from + j];
    if (out[at + 17] < ROOT) out[at + 17] *= errorScale;
  }
  return out;
}

/** Where a vertex of a mesh is in the pool. Those of a cluster lie close to each other, so the last range is tried first. */
export function placer(ranges: readonly Range[]): (vertex: number) => number {
  if (ranges.length === 1) { const { at } = ranges[0]; return v => at + v; }
  const first: number[] = [0];
  for (const r of ranges) first.push(first[first.length - 1] + r.count);
  let k = 0;
  return v => {
    if (v < first[k] || v >= first[k + 1]) { let lo = 0, hi = ranges.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (first[m] <= v) lo = m; else hi = m - 1; } k = lo; }
    return ranges[k].at + v - first[k];
  };
}

const MAX_BANDS = 6;
/** Up to six runs of clusters that lie in the order of their parents' error, with the errors each run spans. A mesh
 *  passes over the runs that none of its distances can choose from. */
export function bands(chunks: Float32Array) {
  const n = chunks.length / CHUNK_FLOATS, count = Math.min(MAX_BANDS, Math.max(1, Math.ceil(Math.log2(n / 32 + 1)))), out: THREE.Vector4[] = [];
  let at = 0;
  for (let b = 0; b < count && at < n; b++) {
    // The finest run has half of the clusters, the next a quarter: as many as the levels of the DAG have.
    const end = b === count - 1 ? n : Math.min(n, at + Math.max(1, Math.ceil((n - at) / 2)));
    let low = Infinity, high = 0;
    for (let i = at; i < end; i++) {
      low = Math.min(low, chunks[i * CHUNK_FLOATS + 16]);
      high = Math.max(high, chunks[i * CHUNK_FLOATS + 17]);
    }
    out.push(new THREE.Vector4(at * CLUSTER_TRIANGLES, (end - at) * CLUSTER_TRIANGLES, low, high));
    at = end;
  }
  return out;
}

/** The meshes of a pack by name, read with byte ranges. */
export async function loadPack(url: string): Promise<{ index: PackIndex; read: ReadRange }> {
  const index = await (await fetch(url)).json() as PackIndex;
  return { index, read: openFile(new URL(index.file, new URL(url, globalThis.location?.href ?? "file:///")).href) };
}
