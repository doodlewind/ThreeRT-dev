// Keeps on the GPU what the camera can resolve. Every mesh is resident up to one of the steps of its file, the first
// always is while the mesh is known. The store finds the step each mesh needs so that no error it draws exceeds a
// pixel, now and where the camera will be shortly, reads the files in the order of how much a mesh is off, and gives up
// detail that has gone out of reach only when memory is needed.
import * as THREE from "three/webgpu";
import { CHUNK_FLOATS, CLUSTER_TRIANGLES, createPacked, readStep, writeCluster, VERTEX_BYTES, type MeshData, type MeshRecord, type Packed, type PackIndex } from "./format.ts";
import { VirtualGeometry, type Resident } from "./geometry.ts";
import { BUCKETS, bucketOf, sizeOf } from "./buckets.ts";
import { VirtualGeometryPipeline, type VirtualPipelineOptions } from "./pipeline.ts";
import { VirtualPool, virtualLayout, type Range } from "./pool.ts";
import { share, ViewCone } from "./view.ts";

/** Reads part of a pack. */
export type ReadRange = (offset: number, bytes: number) => Promise<Uint8Array> | Uint8Array;

export type VirtualStoreOptions = VirtualPipelineOptions & {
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
  /** How much coarser than the picture the things beside it may be where memory is short. They go first; the picture is only
   *  softer once this is not enough. 1: no difference is made. Default 6. */
  beside?: number;
};

/** Metres from the nearest of two points (the camera now, and where it will be shortly) to the nearest placement of an
 *  instanced mesh, divided by the size of that placement. */
export type Nearest = (eyes: readonly THREE.Vector3[]) => number;

/** Where a geometry stands: a mesh, an instanced mesh, or a part of a batch. */
export type Placement = { geometry: THREE.BufferGeometry; matrixWorld: THREE.Matrix4 };

type State = {
  geometry: VirtualGeometry;
  read: ReadRange;
  /** Placements in the scene, and who knows their distance if the store is not to work it out. */
  meshes: Set<Placement>;
  nearest?: Nearest;
  /** Metres from the camera to the nearest placement, now or shortly. */
  distance: number;
  /** World size of one unit of the mesh, the largest of its placements. */
  scale: number;
  /** 0 in the picture, 1 well beside it. */
  beside: number;
  wanted: number;
  loading: number;
  failures: number;
  checked: number;
  waiting?: (() => void)[];
};
type Job = { state: State; steps: number; bytes?: Uint8Array; packed?: Packed; step: number; at: number; /** Vertices on the GPU. */ sent: number; vertices: Range[]; clusterBase: number; size: number; over?: boolean; phase: "unpack" | "write"; order?: Uint32Array; bands?: Resident["lodOffsetValues"] };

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
};

const inverse = new THREE.Matrix4(), point = new THREE.Vector3();
const eyes = [new THREE.Vector3(), new THREE.Vector3()], local = [new THREE.Vector3(), new THREE.Vector3()];
const PER_CLUSTER = CLUSTER_TRIANGLES * 12;

export class VirtualStore {
  readonly pool: VirtualPool;
  readonly pipeline: VirtualGeometryPipeline;
  readonly stats: VirtualStats = { meshes: 0, resident: 0, triangles: 0, clusters: 0, memory: 0, loading: 0, queued: 0, worstPixels: 0, behind: 0, pressure: 1, beside: 1, readMiB: 0, frameMs: 0 };
  pixelError: number;
  private readonly lookahead: number;
  private readonly inFlight: number;
  /** Both may change on the way: more while a picture waits for the scene, less while the camera moves. */
  budgetMs: number;
  uploadMiB: number;
  private readonly states = new Map<VirtualGeometry, State>();
  private readonly jobs: Job[] = [];
  private readonly retired: Resident[] = [];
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
    const { memoryMiB = 1024, pixelError = 1, lookahead = 1.5, inFlightMiB = 64, budgetMs = 2, uploadMiB = 16, beside = 6, ...pipeline } = options;
    // Welded facades and props have about 0.8 vertices a triangle: 26 bytes beside the 12 of its corners.
    const bytes = memoryMiB * 2 ** 20;
    this.pool = new VirtualPool(renderer, { vertices: Math.floor(bytes * 0.66 / VERTEX_BYTES), clusters: Math.floor(bytes * 0.34 / PER_CLUSTER) });
    this.pipeline = new VirtualGeometryPipeline(this.pool, { lodThreshold: pixelError, ...pipeline });
    this.pixelError = pixelError;
    this.lookahead = lookahead;
    this.mostBeside = Math.max(1, beside);
    this.inFlight = inFlightMiB * 2 ** 20;
    this.budgetMs = budgetMs;
    this.uploadMiB = uploadMiB;
  }

  /** A mesh of a pack. `proxy` is what rays meet and what is drawn nowhere: a cut of the same mesh. */
  geometry(record: MeshRecord, read: ReadRange, proxy: MeshData & { color?: Float32Array }) {
    const g = new VirtualGeometry(record, proxy);
    this.states.set(g, { geometry: g, read, meshes: new Set(), distance: Infinity, scale: 1, beside: 0, wanted: 1, loading: 0, failures: 0, checked: -1 });
    return g;
  }

  /** The store watches the distance of a mesh once it is told of it. Call `remove` when it leaves the scene. Whoever
   *  places thousands of instances knows better than the store which are near, and says so with `nearest`. */
  add(mesh: Placement, nearest?: Nearest) { const s = this.state(mesh); s.meshes.add(mesh); s.nearest = nearest; s.checked = -1; }
  remove(mesh: Placement) {
    const s = this.state(mesh);
    s.meshes.delete(mesh);
    if (!s.meshes.size) s.distance = Infinity;
  }
  private state(mesh: Placement) {
    const s = this.states.get(mesh.geometry as VirtualGeometry);
    if (!s) throw new Error("The mesh has no geometry of this store");
    return s;
  }

  /** Frees a mesh's memory for good. */
  forget(g: VirtualGeometry) {
    if (g.resident) this.retired.push(g.resident);
    g.resident = undefined;
    this.states.delete(g);
    g.dispose();
  }

  /** Resolves when the first step of a mesh is on the GPU, so that it can enter the scene without a gap. */
  ready(g: VirtualGeometry): Promise<void> {
    const s = this.states.get(g);
    if (!s || g.resident) return Promise.resolve();
    return new Promise(done => (s.waiting ??= []).push(done));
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
    this.measure(pixels, jumped);
    this.request(pixels);
    this.install(performance.now());
    stats.meshes = this.states.size;
    stats.memory = 1 - Math.min(this.pool.vertices.free / this.pool.vertices.size, this.pool.clusters.free / this.pool.clusters.size);
    stats.pressure = this.pressure;
    stats.beside = this.aside;
    stats.frameMs = performance.now() - start;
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
  private seen(s: State, error: number, pixels: number) { return s.distance === Infinity ? 0 : error * s.scale * pixels / (Math.max(s.distance, 0.05) * (1 + s.beside * (this.aside - 1))); }
  /** By what factor a distance counts for more at a place, for those who give `nearest`: 1 in the picture. */
  away(center: THREE.Vector3, radius: number) { return 1 + this.view.beside(center, radius) * (this.aside - 1); }

  private look(s: State) {
    s.beside = 1;
    const ball = s.geometry.boundingSphere!;
    for (const mesh of s.meshes) {
      if ((mesh as THREE.InstancedMesh).isInstancedMesh) { s.beside = 0; return; }
      const e = mesh.matrixWorld.elements, size = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
      s.beside = Math.min(s.beside, this.view.beside(point.copy(ball.center).applyMatrix4(mesh.matrixWorld), ball.radius * size));
      if (!s.beside) return;
    }
  }

  private measure(pixels: number, jumped: boolean) {
    const { stats } = this;
    let vertices = 0, clusters = 0;
    stats.resident = stats.triangles = stats.clusters = stats.behind = stats.worstPixels = 0;
    // The error, in metres at one metre, that may be seen. What it asks of a mesh changes with it and with the distance.
    const allowed = this.pixelError * this.pressure / pixels, again = allowed !== this.allowed || this.aside !== this.asideWas;
    this.allowed = allowed;
    this.asideWas = this.aside;
    for (const s of this.states.values()) {
      if (!s.meshes.size) continue;
      const many = s.meshes.values().next().value as unknown as THREE.InstancedMesh;
      // What is far away hardly changes its share of the picture in a few frames, however fast the camera goes. And
      // thousands of placements take a while to go through.
      const far = Math.min(16, Math.max(1, Math.floor(s.distance / 15))), period = s.distance === Infinity ? 1 : Math.max(far, many.isInstancedMesh && many.count > 256 ? 8 : 1);
      const { steps } = s.geometry.record, due = s.checked < 0 || jumped || (this.frame + s.geometry.id) % period === 0;
      if (due) { this.distance(s); s.checked = this.frame; }
      const { beside } = s;
      this.look(s);
      if (due || again || s.beside !== beside) this.want(s);
      const want = s.wanted;
      vertices += steps[want - 1].vertices;
      clusters += steps[want - 1].clusters;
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
    if (full > 0.85) this.short *= Math.min(1.15, 1 + (full - 0.85));
    else if (full < 0.75 && this.short > 1) this.short = Math.max(1, this.short * 0.99);
    const { beside, picture } = share(this.short, this.mostBeside);
    this.aside = beside;
    this.pressure = picture;
  }

  private want(s: State) {
    const { steps } = s.geometry.record;
    s.wanted = 1;
    while (s.wanted < steps.length && this.seen(s, steps[s.wanted - 1].error, 1) > this.allowed) s.wanted++;
  }

  private distance(s: State) {
    if (s.nearest) { s.distance = Math.max(0, s.nearest(eyes)); s.scale = 1; return; }
    let near = Infinity, scale = 0;
    const box = s.geometry.boundingBox!;
    for (const mesh of s.meshes) {
      const instances = (mesh as THREE.InstancedMesh).isInstancedMesh ? mesh as THREE.InstancedMesh : undefined;
      const e = mesh.matrixWorld.elements;
      const size = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
      inverse.copy(mesh.matrixWorld).invert();
      for (let k = 0; k < 2; k++) local[k].copy(eyes[k]).applyMatrix4(inverse);
      if (!instances) {
        scale = Math.max(scale, size);
        for (const eye of local) near = Math.min(near, box.distanceToPoint(eye) * size);
        continue;
      }
      const a = instances.instanceMatrix.array, r = s.geometry.record.radius, c = s.geometry.record.center;
      for (let i = 0; i < instances.count; i++) {
        const o = i * 16, x = a[o] * c[0] + a[o + 4] * c[1] + a[o + 8] * c[2] + a[o + 12];
        const y = a[o + 1] * c[0] + a[o + 5] * c[1] + a[o + 9] * c[2] + a[o + 13], z = a[o + 2] * c[0] + a[o + 6] * c[1] + a[o + 10] * c[2] + a[o + 14];
        const sq = a[o] * a[o] + a[o + 1] * a[o + 1] + a[o + 2] * a[o + 2], sy = a[o + 4] * a[o + 4] + a[o + 5] * a[o + 5] + a[o + 6] * a[o + 6];
        const own = Math.sqrt(Math.max(sq, sy, a[o + 8] * a[o + 8] + a[o + 9] * a[o + 9] + a[o + 10] * a[o + 10]));
        if (own * size > scale) scale = own * size;
        for (const eye of local) {
          const d = (Math.sqrt((x - eye.x) ** 2 + (y - eye.y) ** 2 + (z - eye.z) ** 2) - r * own) * size;
          if (d < near) near = d;
        }
      }
    }
    s.distance = Math.max(0, near);
    s.scale = scale || 1;
  }

  private request(pixels: number) {
    // What was on its way for a place that the camera has left would only be in the way of what is needed now.
    for (const job of [...this.jobs]) {
      const { state: s } = job, r = s.geometry.resident;
      if (!this.states.has(s.geometry) || (r && job.steps > r.steps && (!s.meshes.size || s.wanted <= r.steps))) this.cancel(job);
    }
    const queue: { s: State; gain: number }[] = [];
    for (const s of this.states.values()) {
      if (s.loading || s.failures > 5) continue;
      const r = s.geometry.resident;
      if (!r || (s.meshes.size && r.steps < s.wanted)) queue.push({ s, gain: this.lack(s, pixels) });
    }
    queue.sort((a, b) => b.gain - a.gain);
    this.stats.queued = queue.length;
    let clusters = 0, vertices = 0;
    for (const { s } of queue) {
      if (this.flying >= this.inFlight) break;
      // Not all at once where the mesh is far off its target: a part of it is on screen much sooner.
      const have = s.geometry.resident?.steps ?? 0, steps = Math.min(s.wanted, have ? have + 2 : 1), last = s.geometry.record.steps[steps - 1];
      if (this.room(last.vertices, last.clusters)) this.fetch(s, steps, last.offset + last.bytes);
      else { clusters += last.clusters; vertices += last.vertices; }
    }
    if (clusters) this.relieve(pixels, vertices, clusters);
    this.stats.loading = this.jobs.length;
  }

  /** How much the picture lacks without a mesh, or with it as it is: first what there is nothing of, from near to far. */
  private lack(s: State, pixels: number) { const r = s.geometry.resident; return r ? Math.min(1e6, this.seen(s, r.error, pixels)) : 1e6 + 1e6 / (1 + s.distance); }

  private fetch(s: State, steps: number, bytes: number) {
    const last = s.geometry.record.steps[steps - 1];
    const { vertices, clusters } = this.pool, great = last.clusters > clusters.size / 1024;
    const job: Job = { state: s, steps, step: 0, at: 0, sent: 0, vertices: vertices.gather(last.vertices)!, clusterBase: great ? clusters.takeLast(last.clusters) : clusters.take(last.clusters), size: bytes, phase: "unpack" };
    s.loading = steps;
    this.flying += bytes;
    this.jobs.push(job);
    const fail = () => { if (job.over) return; this.cancel(job); s.failures++; };
    try {
      const got = s.read(s.geometry.record.offset, bytes);
      if (got instanceof Uint8Array) { job.bytes = got; this.stats.readMiB += bytes / 2 ** 20; }
      else got.then(b => { job.bytes = b; this.stats.readMiB += bytes / 2 ** 20; }, fail);
    } catch { fail(); }
  }
  private cancel(job: Job) {
    const last = job.state.geometry.record.steps[job.steps - 1];
    for (const r of job.vertices) this.pool.vertices.give(r.at, r.count);
    this.pool.clusters.give(job.clusterBase, last.clusters);
    this.end(job);
  }
  private end(job: Job) {
    this.jobs.splice(this.jobs.indexOf(job), 1);
    this.flying -= job.size;
    job.over = true;
    job.state.loading = 0;
  }

  private room(vertices: number, clusters: number) { return this.pool.vertices.free >= vertices && this.pool.clusters.longest >= clusters; }

  /** Drops the detail that is furthest beyond what its mesh needs, until there will be room for so many vertices and clusters. */
  private relieve(pixels: number, vertices: number, clusters: number) {
    const spare: { s: State; waste: number }[] = [];
    for (const s of this.states.values()) {
      const r = s.geometry.resident;
      if (!r || s.loading || r.steps <= s.wanted) continue;
      const { steps } = s.geometry.record;
      spare.push({ s, waste: (steps[r.steps - 1].clusters - steps[s.wanted - 1].clusters) / (1 + this.seen(s, r.error, pixels) * 100) });
    }
    spare.sort((a, b) => b.waste - a.waste);
    for (const { s } of spare) {
      if ((vertices <= 0 && clusters <= 0) || this.flying >= this.inFlight) return;
      const { steps } = s.geometry.record, last = steps[s.wanted - 1], now = steps[s.geometry.resident!.steps - 1];
      if (!this.room(last.vertices, last.clusters)) continue;
      this.fetch(s, s.wanted, last.offset + last.bytes);
      vertices -= now.vertices - last.vertices;
      clusters -= now.clusters - last.clusters;
    }
  }

  // Unpacking is spread over frames by the milliseconds it takes. A mesh changes hands between two frames as a whole.
  private install(start: number) {
    let bytes = this.uploadMiB * 2 ** 20;
    const left = () => bytes > 0 && performance.now() - start < this.budgetMs;
    // What gives up detail makes the room that others wait for.
    const here = this.jobs.filter(j => j.bytes).map(job => ({ job, gain: job.steps < (job.state.geometry.resident?.steps ?? 0) ? 1e9 : this.lack(job.state, this.pixels) }));
    here.sort((a, b) => b.gain - a.gain);
    for (const { job } of here) {
      const { record } = job.state.geometry;
      if (!left()) return;
      const p = job.packed ??= createPacked(record, job.steps, job.bytes!);
      while (job.phase === "unpack") {
        if (!left()) return;
        readStep(record, job.step, p);
        if (++job.step === job.steps) { job.phase = "write"; job.step = 0; }
      }
      const span = 512, slice = 2 ** 15;
      let first = 0;
      for (const r of job.vertices) {
        while (job.sent < first + r.count) {
          if (!left()) return;
          // The vertices of a step are in the file as they are on the GPU.
          while (record.steps[job.step].vertices <= job.sent) job.step++;
          const s = record.steps[job.step], from = job.step ? record.steps[job.step - 1].vertices : 0;
          const n = Math.min(slice, first + r.count - job.sent, s.vertices - job.sent);
          this.pool.writeVertices(r.at + job.sent - first, p.bytes, s.offset + (job.sent - from) * VERTEX_BYTES, n * VERTEX_BYTES);
          job.sent += n;
          bytes -= n * VERTEX_BYTES;
        }
        first += r.count;
      }
      while (job.at < p.clusters) {
        if (!left()) return;
        if (!job.order) {
          const order = bands(p, record.steps[job.steps - 1].error);
          job.order = order.order;
          job.bands = order.bands;
        }
        // The pipeline reads the clusters fine first, the file has them coarse first.
        const n = Math.min(span, p.clusters - job.at), out = new Uint32Array(n * CLUSTER_TRIANGLES * 3), place = placer(job.vertices);
        for (let c = 0; c < n; c++) writeCluster(p, job.order![job.at + c], place, out, c * CLUSTER_TRIANGLES * 3);
        this.pool.writeTriangles(job.clusterBase + job.at, out);
        bytes -= out.byteLength;
        job.at += n;
      }
      this.end(job);
      this.swap(job);
    }
  }

  private swap(job: Job) {
    const { state: s, packed: p } = job, g = s.geometry, last = g.record.steps[job.steps - 1];
    const chunks = new Float32Array(p!.clusters * CHUNK_FLOATS);
    for (let c = 0; c < p!.clusters; c++) {
      const from = job.order![c] * CHUNK_FLOATS;
      for (let j = 0; j < CHUNK_FLOATS; j++) chunks[c * CHUNK_FLOATS + j] = p!.chunks[from + j];
      // The finest clusters loaded are the finest there are for now, at any distance.
      if (chunks[c * CHUNK_FLOATS + 16] <= last.error) chunks[c * CHUNK_FLOATS + 16] = 0;
    }
    // Meshes of about one size share a draw.
    const all = g.record.steps.at(-1)!.clusters, alone = [...s.meshes].some(m => (m as THREE.InstancedMesh).isInstancedMesh), size = alone ? sizeOf(all) : BUCKETS[bucketOf(all)][0];
    // Values of each instance, set on the geometry as on any other of three.js.
    const instanced = Object.entries(g.attributes).filter(([, a]) => (a as THREE.InstancedBufferAttribute).isInstancedBufferAttribute).map(([name, a]) => ({ name, itemSize: a.itemSize }));
    const resident: Resident = {
      virtual: true, steps: job.steps, error: last.error, vertices: job.vertices, clusterBase: job.clusterBase,
      triangleBase: job.clusterBase * CLUSTER_TRIANGLES, chunkArray: chunks, chunkCount: p!.clusters, lodOffsetValues: job.bands!, lodCount: job.bands!.length,
      hierarchy: true, maxChunks: size, instancedAttributes: instanced, attributeLayout: virtualLayout,
      layoutKey: ["virtual", alone ? "one" : "many", size, ...instanced.map(a => a.name + a.itemSize)].join(":"),
      geometry: g, boundingSphere: g.boundingSphere!, boundingBox: g.boundingBox!,
    };
    if (g.resident) this.retired.push(g.resident);
    g.resident = resident;
    s.failures = 0;
    for (const done of s.waiting ?? []) done();
    s.waiting = undefined;
  }

  private drop(r: Resident) {
    this.pipeline.release(r);
    for (const v of r.vertices) this.pool.vertices.give(v.at, v.count);
    this.pool.clusters.give(r.clusterBase, r.chunkCount);
  }

  dispose() {
    for (const g of [...this.states.keys()]) this.forget(g);
    this.pipeline.dispose();
    this.pool.dispose();
  }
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
/** Clusters in the order of their parents' error, and up to six runs of them with the errors each run spans. A mesh
 *  passes over the runs that none of its distances can choose from. */
export function bands(d: Pick<Packed, "clusters" | "chunks">, finest: number) {
  const n = d.clusters, order = new Uint32Array(n), parent = (c: number) => d.chunks[c * CHUNK_FLOATS + 17];
  for (let i = 0; i < n; i++) order[i] = n - 1 - i;
  const count = Math.min(MAX_BANDS, Math.max(1, Math.ceil(Math.log2(n / 32 + 1)))), out: THREE.Vector4[] = [];
  let at = 0;
  for (let b = 0; b < count && at < n; b++) {
    // The finest run has half of the clusters, the next a quarter: as many as the levels of the DAG have.
    const end = b === count - 1 ? n : Math.min(n, at + Math.max(1, Math.ceil((n - at) / 2)));
    let low = Infinity, high = 0;
    for (let i = at; i < end; i++) {
      const e = d.chunks[order[i] * CHUNK_FLOATS + 16];
      low = Math.min(low, e <= finest ? 0 : e);
      high = Math.max(high, parent(order[i]));
    }
    out.push(new THREE.Vector4(at * CLUSTER_TRIANGLES, (end - at) * CLUSTER_TRIANGLES, low, high));
    at = end;
  }
  return { order, bands: out };
}

/** The meshes of a pack by name, read through `fetch` with byte ranges. */
export async function loadPack(url: string): Promise<{ index: PackIndex; read: ReadRange }> {
  const index = await (await fetch(url)).json() as PackIndex;
  const file = new URL(index.file, new URL(url, globalThis.location?.href ?? "file:///")).href;
  return {
    index,
    async read(offset, bytes) {
      const r = await fetch(file, { headers: { Range: `bytes=${offset}-${offset + bytes - 1}` } });
      if (!r.ok) throw new Error(`${file}: ${r.status}`);
      const body = new Uint8Array(await r.arrayBuffer());
      // A server that knows no ranges sends the whole file.
      return body.byteLength === bytes ? body : body.subarray(offset, offset + bytes);
    },
  };
}
