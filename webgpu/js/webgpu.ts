// WebGPU (navigator.gpu) over threert-webgpu (wgpu). See webgpu/src/lib.rs for the
// design; the short version:
//
// * Native objects are integer ids (`_id`). Objects the page drops are released in batches
//   (FinalizationRegistry → `N.release` at the next submit), never while a stream may use them.
// * GPUCommandEncoder and its pass encoders write 32-bit words into a pooled growable stream
//   (opcodes below mirror webgpu/src/cmd.rs); `finish()` is the only native call of an
//   encoder. A finished render bundle owns native commands and replays by id.
// * Creation dictionaries are passed as JSON with GPU objects replaced by their ids.
import { RayUpdates, type Deforming } from "./ray-updates.ts";
import { installThreeRTCapabilities } from "../../runtime/js/core/capabilities.ts";
import { Event, EventTarget } from "../../runtime/js/core/events.ts";
import { fire } from "../../runtime/js/core/fire.ts";
import { surfaces, type CanvasHost } from "../../runtime/js/shared/surfaces.ts";

const g = globalThis as any;
let N: any;
let hasSubmitOne = false;
let hasWriteBuffers = false;
let hasWriteBuffersSubmitOne = false;
let hasCreateDefaultView = false;

// -------------------------------------------------------------------------------------- constants

export const GPUBufferUsage = Object.freeze({ MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 });
export const GPUTextureUsage = Object.freeze({ COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 });
export const GPUMapMode = Object.freeze({ READ: 1, WRITE: 2 });
export const GPUShaderStage = Object.freeze({ VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
export const GPUColorWrite = Object.freeze({ RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 });

/** Command stream opcodes (crates/webgpu/src/cmd.rs `op`). */
const OP = {
  BEGIN_RENDER_PASS: 1, BEGIN_COMPUTE_PASS: 2, END_PASS: 3, COPY_B2B: 4, COPY_B2T: 5, COPY_T2B: 6, COPY_T2T: 7, CLEAR_BUFFER: 8, RESOLVE_QUERY_SET: 9,
  SET_PIPELINE: 16, SET_BIND_GROUP: 17, SET_VERTEX_BUFFER: 18, SET_INDEX_BUFFER: 19, DRAW: 20, DRAW_INDEXED: 21, DRAW_INDIRECT: 22, DRAW_INDEXED_INDIRECT: 23,
  SET_VIEWPORT: 24, SET_SCISSOR: 25, SET_BLEND_CONSTANT: 26, SET_STENCIL_REF: 27, BEGIN_OCCLUSION: 28, END_OCCLUSION: 29, DISPATCH: 30, DISPATCH_INDIRECT: 31,
  RASTER: 32, EXECUTE_BUNDLES: 33,
} as const;
const NONE = 0xffffffff;

// -------------------------------------------------------------------------------------- errors

function domError(message: string, name: string) {
  const D = g.DOMException;
  if (typeof D === "function") return new D(message, name);
  const e = new Error(message); e.name = name; return e;
}

/** Native errors are "Kind: message"; map them to the WebGPU exception types. */
function rethrow(e: any): never {
  const m = String(e?.message ?? e);
  const k = /^(TypeError|RangeError|OperationError|InvalidStateError|AbortError): ?([\s\S]*)$/.exec(m);
  if (!k) throw e;
  if (k[1] === "TypeError") throw new TypeError(k[2]);
  if (k[1] === "RangeError") throw new RangeError(k[2]);
  throw domError(k[2], k[1]);
}

export class GPUError { message: string; constructor(message: string) { this.message = String(message ?? ""); } }
export class GPUValidationError extends GPUError {}
export class GPUOutOfMemoryError extends GPUError {}
export class GPUInternalError extends GPUError {}
const ERROR_KINDS = [GPUValidationError, GPUOutOfMemoryError, GPUInternalError];
// three.js logs an error by its class's name, which minifying takes away.
for (const [kind, name] of [[GPUError, "GPUError"], [GPUValidationError, "GPUValidationError"], [GPUOutOfMemoryError, "GPUOutOfMemoryError"], [GPUInternalError, "GPUInternalError"]] as const)
  Object.defineProperty(kind, "name", { value: name, configurable: true });

export class GPUPipelineError extends Error {
  reason: string;
  constructor(message = "", options: { reason?: string } = {}) { super(message); this.name = "GPUPipelineError"; this.reason = options.reason ?? "validation"; }
}

export class GPUUncapturedErrorEvent extends Event {
  error: GPUError;
  constructor(type: string, init: { error: GPUError }) { super(type); this.error = init.error; }
}

export class GPUDeviceLostInfo { reason: string; message: string; constructor(reason: string, message: string) { this.reason = reason; this.message = message; } }
export class GPUCompilationMessage {
  message: string; type: string; lineNum: number; linePos: number; offset: number; length: number;
  constructor(m: any) { this.message = m.message; this.type = m.type; this.lineNum = m.lineNum; this.linePos = m.linePos; this.offset = m.offset; this.length = m.length; }
}
export class GPUCompilationInfo { messages: GPUCompilationMessage[]; constructor(m: GPUCompilationMessage[]) { this.messages = m; } }

const devices = new Set<GPUDevice>();

/** Deliver queued uncaptured errors to the devices' `uncapturederror` listeners. */
function drainErrors() {
  const e = N.takeErrors();
  if (!e) return;
  for (let i = 0; i < e.length; i += 2) {
    const error = new ERROR_KINDS[e[i]](e[i + 1]);
    for (const d of devices) {
      try { fire(d, new GPUUncapturedErrorEvent("uncapturederror", { error })); } catch (x) { console.error(x); }
    }
  }
}

function validationError(msg: string) { N.reportError(0, msg); }

// -------------------------------------------------------------------------------------- object lifetime

const released: number[] = [];
const registry = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>((id) => { released.push(id); }) : null;
function flushReleased(): boolean {
  if (!released.length) return false;
  if (activeStreams.length) {
    // A nested submit can run between another encoder's begin and submit.
    // Its live words include all referenced IDs, even in native draw lists.
    // A matching literal only defers that release until the stream retires.
    // The usual single-encoder path never scans or allocates this set.
    const ready = new Set(released);
    for (let k = 0; k < activeStreams.length && ready.size; k++) {
      const s = activeStreams[k];
      for (let i = 0; i < s.n && ready.size; i++) ready.delete(s.u[i]);
    }
    if (!ready.size) return false;
    if (wbOps) flushWriteBatch();
    const relErr = Boolean(N.release(Array.from(ready), ready.size));
    let keep = 0;
    for (const id of released) if (!ready.has(id)) released[keep++] = id;
    released.length = keep;
    return relErr;
  }
  if (wbOps) flushWriteBatch();
  const relErr = Boolean(N.release(released, released.length));
  released.length = 0;
  return relErr;
}

/** Base of native-backed objects; JSON descriptors replace them with their id. */
export class GPUObjectBase {
  /** @internal */ _id: number;
  label: string;
  /** @internal */ constructor(id: number, label?: string, track = true) {
    this._id = id; this.label = label ?? "";
    if (track && id && registry) registry.register(this, id);
  }
}
const lower = (_k: string, v: any) => (v instanceof GPUObjectBase ? v._id : v);
// These dependencies are not part of the public descriptor. Keep the exact
// objects whose IDs were serialized, even if the caller then mutates it.
const dependencies = new WeakMap<GPUObjectBase, GPUObjectBase | readonly unknown[]>();
function toJSON(d: any, refs?: GPUObjectBase[]) {
  if (!refs) return JSON.stringify(d ?? {}, lower);
  return JSON.stringify(d ?? {}, (_key, value) => {
    if (!(value instanceof GPUObjectBase)) return value;
    refs.push(value);
    return value._id;
  });
}

// Capture the generational handle. A late call after destroy must keep
// addressing that retired generation, never the legacy unscoped world.
function sceneWorld(scene: number, updates: RayUpdates) {
  return {
    beginFrame: (): number => N.worldBeginFrame(scene),
    commitFrame: () => { N.worldCommitFrame(scene); },
    discardBindings: () => { N.worldDiscardBindings(scene); },
    bindSlots: (id: number, slots: Int32Array, count: number) =>
      !!N.worldBindSlots(scene, id, slots, count) && updates.bindBatch(id, slots, count),
    rebindSlots: (id: number, slots: Int32Array, copies: readonly number[]) => {
      const pairs = new Uint32Array(2 * copies.length);
      copies.forEach((copy, i) => pairs.set([copy, slots[copy]], 2 * i));
      return !!N.worldRebindSlots(scene, id, pairs, copies.length) && updates.rebindBatch(id, slots, copies);
    },
    written: (id: number, copies: readonly number[]): void => { N.worldWritten(scene, id, copies, copies.length / 2); },
    holds: (id: number, slots: Int32Array) => updates.holds(id, slots),
    retainBatch: (id: number, slots: Int32Array, moved: boolean) => updates.retainBatch(id, slots, moved),
    leave: (slot: number) => { updates.leave(slot); },
    places: !!N.worldPlaces(),
    moved: (id: number, balls: Float32Array, regions: Float64Array): number => N.worldMoved(scene, id, balls, regions),
    poses: (id: number, out: Float32Array): boolean => !!N.worldPoses(scene, id, out),
    writeMotion: (movement: GPUBuffer, movers: GPUBuffer | undefined, rows: Uint32Array, length: number): void => {
      if (wbOps) flushWriteBatch();
      N.worldWriteMotion(scene, movement._id, movers?._id ?? 0, rows, length);
    },
    upsertMesh: (id: number, pos: GPUBuffer, posRev: number, verts: number, idx: GPUBuffer | null, idxRev: number, idxCount: number, idxWidth: number): number =>
      N.worldUpsertMesh(id, pos._id, posRev, verts, idx?._id ?? 0, idxRev, idxCount, idxWidth, scene),
    removeMesh: (id: number): void => { N.worldRemoveMesh(id, scene); },
    upsertMaterial: (id: number, flags: number, version: number, tableRow: number): number =>
      N.worldUpsertMaterial(id, flags, version, tableRow, scene),
    removeMaterial: (id: number): void => { N.worldRemoveMaterial(id, scene); },
    upsertPrimitive: (id: number, objectId: number, flags: number, layers: number, rtMask: number, meshId: number, matId: number, count: number): number =>
      N.worldUpsertPrimitive(id, objectId, flags, layers, rtMask, meshId, matId, count, scene),
    removePrimitive: (id: number): void => { N.worldRemovePrimitive(id, scene); },
    syncInstanced: (primId: number, syncFlags: number, worldMat: Float64Array, localMats: Float32Array, localCols: Float32Array | null, count: number, outWords: Uint32Array): number =>
      N.worldSyncInstanced(primId, syncFlags, worldMat, localMats, localCols, count, outWords, scene),
  };
}

/** Native extension. Each geometry borrows the page actual draw buffers. */
class GPURayScene extends GPUObjectBase {
  private updates = new RayUpdates();
  readonly viewTiming = N.beginViewSample ? {
    begin: () => { if (wbOps) flushWriteBatch(); return N.beginViewSample(this._id); },
    end: () => { if (wbOps) flushWriteBatch(); N.endViewSample(this._id); },
    readMs: () => N.readViewSample(this._id),
  } : undefined;
  get hasOidn(): boolean { return !!N.denoiseHdr; }
  get library(): string { return N.rayLibrary; }
  get radianceLibrary(): string | undefined { return N.rayRadianceLibrary; }
  readonly profileHybrid = N.profileHybrid;
  // Ray-scene preparation can wait for a validated module without blocking
  // a draw. The standard GPUDevice factories keep their usual semantics.
  readonly prepareShader = async ({ code, label }: { code: string; label: string }) => {
    const id = await compilationResult(N.queueShaderModule(code, label));
    return new GPUShaderModule(id, label);
  };
  /** What is wrong with what `make` creates, or null. The device answers at once, where an error scope has a promise. */
  errorOf(make: () => void): string | null {
    if (wbOps) flushWriteBatch();
    N.pushErrorScope("internal");
    N.pushErrorScope("validation");
    wbErrorScopeDepth += 2;
    let error: [number, string] | null = null;
    try { make(); } finally {
      if (wbOps) flushWriteBatch();
      for (let i = 0; i < 2; i++) {
        const found = N.popErrorScope(1);
        error ??= found;
        if (wbErrorScopeDepth > 0) wbErrorScopeDepth--;
      }
    }
    return error && error[1];
  }
  prepareReconstruction(mode: string, iw: number, ih: number, w: number, h: number) {
    return JSON.parse(N.prepareReconstruction(this._id, mode, iw, ih, w, h));
  }
  reconstruct(color: GPUTexture, output: GPUTexture, depth: GPUTexture, normals: GPUTexture,
      velocity: GPUTexture | undefined, movement: GPUBuffer | undefined, specular: GPUTexture | undefined,
      camera: Float32Array, reflectionSurface?: GPUTexture, materialAlbedo?: GPUTexture) {
    if (wbOps) flushWriteBatch();
    return JSON.parse(N.reconstruct(this._id, color._id, output._id, depth._id, normals._id,
      velocity?._id ?? 0, movement?._id ?? 0, specular?._id ?? 0, camera, reflectionSurface?._id ?? 0, materialAlbedo?._id ?? 0));
  }
  denoiseHdr(color: GPUTexture, exposure: number) { return !!N.denoiseHdr?.(color._id, exposure); }
  get version() { return this.updates.version; }
  get changes() { return this.updates.changes; }
  get blasRefits() { return this.updates.refits; }
  get blasQualityRebuilds() { return this.updates.qualityRebuilds; }
  get blasCount() { return this.updates.live; }
  get room() { return this.updates.room; }

  constructor() {
    super(N.createRayScene(), "ThreeRT scene", false);
    registry?.register(this, this._id, this);
  }

  begin() {
    N.profileScene?.(true);
    this.updates.begin();
  }

  abort() {
    this.updates.abort();
    N.profileScene?.(false);
  }

  retain(slot: number) { this.updates.retain(slot); }
  retainRange(slots: Int32Array, start: number, end: number) {
    return this.updates.retainRange(slots, start, end);
  }

  add(key: number, position: GPUBuffer, vertices: number, positionVersion: number,
      index: GPUBuffer | null, indices: number, indexSize: number, indexVersion: number,
      mask: number, world: ArrayLike<number>, sections?: Uint32Array, deforming: Deforming = false) {
    return this.updates.add(key, position._id, vertices, positionVersion,
      index?._id ?? 0, indices, indexSize, indexVersion, mask, world, sections, deforming);
  }

  addRowMajor(key: number, position: GPUBuffer, vertices: number, positionVersion: number,
      index: GPUBuffer | null, indices: number, indexSize: number, indexVersion: number,
      mask: number, world3x4: Float32Array, offset: number, sections?: Uint32Array, deforming: Deforming = false) {
    return this.updates.addRowMajor(key, position._id, vertices, positionVersion,
      index?._id ?? 0, indices, indexSize, indexVersion, mask, world3x4, offset, sections, deforming);
  }

  /** Regroups the triangles of static meshes in space, natively (webgpu/src/ray/chunks.rs). */
  readonly chunks = {
    add: (positions: Float32Array, index: Uint16Array | Uint32Array | null) =>
      !!N.rayChunkAdd(positions, index, index?.BYTES_PER_ELEMENT ?? 0),
    sort: (limit: number): number => N.rayChunkSort(limit),
    size: (chunk: number): number => N.rayChunkSize(chunk),
    take: (chunk: number, positions: Float32Array, origins: Uint32Array) => !!N.rayChunkTake(chunk, positions, origins),
    end: () => { N.rayChunkSort(0); },
  };

  /** Rays meet what the camera draws of virtual meshes, natively (webgpu/src/ray/clusters.rs). */
  readonly clusters = N.rayClusters && {
    open: (vertices: GPUBuffer, triangles: GPUBuffer, count: number) => !!N.rayClusters(this._id, vertices._id, triangles._id, count),
    write: (first: number, chunks: Float32Array, errors: Float32Array, errorScale: number) =>
      !!N.rayClustersWrite(this._id, first, chunks, errors, errorScale),
    discard: (first: number, count: number) => { N.rayClustersDiscard(this._id, first, count); },
    build: (view: Float32Array, instances: Uint32Array, count: number) => {
      if (wbOps) flushWriteBatch();
      return N.rayClustersBuild(this._id, view, instances, count) as number[] | undefined;
    },
  };

  /** Finds the copies that rays meet when there are more than a scene holds, natively (webgpu/src/ray/crowds.rs). */
  readonly crowds = {
    add: (): number => N.crowdAdd(),
    remove: (crowd: number) => { N.crowdRemove(crowd); },
    look: (crowd: number, matrices: Float32Array, count: number, ball: Float32Array, written?: Uint32Array) => {
      N.crowdLook(crowd, matrices, count, ball, written);
    },
    choose: (crowds: Uint32Array, eyes: Float64Array, room: number): number => N.crowdChoose(crowds, eyes, room),
    take: (crowd: number, matrices: Float32Array, near: Float32Array, colors: Float32Array | null, tints: Float32Array | null,
        copies: Uint32Array, numbers: Uint32Array | null, moved: Uint32Array | undefined, tinted: Uint32Array | undefined, most: number,
        report: Uint32Array) => {
      N.crowdTake(crowd, matrices, near, colors, tints, copies, numbers, moved, tinted, most, report);
    },
  };

  readonly prepassBundles = N.raster === 1;
  readonly world = sceneWorld(this._id, this.updates);

  build(): number {
    if (wbOps) flushWriteBatch();
    const result = this.updates.build((words, used, sections, batches) =>
      N.buildRayScene(this._id, words, used, sections, sections?.length ?? 0, batches, batches?.length ?? 0));
    N.profileScene?.(false);
    return result;
  }

  destroy() {
    if (!this._id) return;
    if (wbOps) flushWriteBatch();
    registry?.unregister(this);
    N.release([this._id], 1);
    this._id = 0;
  }
}

// -------------------------------------------------------------------------------------- async completion

type PipelineResult = [number, string | null, ("internal" | "validation")?];
type ScopeError = [number, string] | null;
type Completion = number | PipelineResult | ScopeError;
const waiting = new Map<number, (status: Completion) => void>();
let pollTimer: number | undefined;

function wait(token: number, cb: (status: Completion) => void) {
  waiting.set(token, cb);
  if (pollTimer === undefined) pollTimer = g.setTimeout(pollTick, 0);
}

async function compilationResult(request: number | PipelineResult) {
  const [id, error, reason] = typeof request === "number"
    ? await new Promise<PipelineResult>((resolve, reject) => wait(request, result => {
      if (typeof result === "number") reject(new Error("Unexpected WebGPU compiler response"));
      else resolve(result as PipelineResult);
    })) : request;
  if (error !== null) throw new GPUPipelineError(error, { reason: reason ?? "validation" });
  return id;
}

function pollTick() {
  pollTimer = undefined;
  const ev = N.poll();
  if (ev) {
    for (let i = 0; i < ev.length; i += 2) {
      const cb = waiting.get(ev[i]);
      if (cb) { waiting.delete(ev[i]); try { cb(ev[i + 1]); } catch (e) { console.error(e); } }
    }
  }
  drainErrors();
  if (waiting.size && pollTimer === undefined) pollTimer = g.setTimeout(pollTick, 1);
}

// -------------------------------------------------------------------------------------- command streams

class Stream {
  u: Uint32Array; f: Float32Array; n = 0;
  commandId = 0;
  owner: GPUCommandEncoder | GPUCommandBuffer | null = null;
  queued = false;
  active = false;
  constructor(cap = 2048) { this.u = new Uint32Array(cap); this.f = new Float32Array(this.u.buffer); }
  grow(k: number) {
    const u = new Uint32Array(Math.max(this.u.length * 2, this.n + k + 64));
    u.set(this.u.subarray(0, this.n));
    this.u = u; this.f = new Float32Array(u.buffer);
  }
}
const streamPool: Stream[] = [];
const takeStream = () => streamPool.pop() ?? new Stream();
function giveStream(s: Stream) { s.n = s.commandId = 0; s.owner = null; s.active = false; if (streamPool.length < 8 && s.u.length <= 1 << 20) streamPool.push(s); }

// The lifetime token follows an encoder into its one command buffer. The
// stream holds only numeric words, so it cannot keep its owner alive. An
// abandoned finish() must release its native copy on the next submit too.
// Registration in FinalizationRegistry is deferred to a microtask so normal
// same-turn createCommandEncoder -> finish -> submit lifecycles avoid any
// register/unregister churn or token allocation.
const activeStreams: Stream[] = [];
function removeActiveStream(s: Stream) {
  if (!s.active) return;
  s.active = false;
  const last = activeStreams.length - 1;
  if (last < 0) return;
  if (activeStreams[last] === s) { activeStreams.pop(); return; }
  const idx = activeStreams.indexOf(s);
  if (idx >= 0) { activeStreams[idx] = activeStreams[last]; activeStreams.pop(); }
}
const deferTrack = typeof g.queueMicrotask === "function" && typeof FinalizationRegistry === "function"
  && Function.prototype.toString.call(FinalizationRegistry).includes("[native code]");
const abandoned = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<Stream>((s) => {
  removeActiveStream(s);
  if (s.commandId) released.push(s.commandId);
}) : null;
const pendingTrack: Stream[] = [];
let trackScheduled = false;
function flushPendingTracks() {
  trackScheduled = false;
  for (let i = 0; i < pendingTrack.length; i++) {
    const s = pendingTrack[i];
    s.queued = false;
    const owner = s.owner;
    s.owner = null;
    if (owner && abandoned && s.active) {
      const token = {};
      owner._token = token;
      abandoned.register(token, s, token);
    }
  }
  pendingTrack.length = 0;
}
function trackStream(s: Stream, owner: GPUCommandEncoder) {
  s.active = true;
  activeStreams.push(s);
  if (!abandoned) return;
  if (!deferTrack) {
    const token = {};
    owner._token = token;
    abandoned.register(token, s, token);
    return;
  }
  s.owner = owner;
  if (!s.queued) {
    s.queued = true;
    pendingTrack.push(s);
    if (!trackScheduled) {
      trackScheduled = true;
      g.queueMicrotask(flushPendingTracks);
    }
  }
}
function transferStream(s: Stream, cb: GPUCommandBuffer, token?: object) {
  cb._s = s;
  if (token) {
    cb._token = token;
  } else if (s.owner) {
    s.owner = cb;
  }
}
function retireStream(s: Stream, token?: object) {
  if (token) {
    abandoned!.unregister(token);
  }
  if (s.owner) {
    s.owner = null;
    if (pendingTrack.length && pendingTrack[pendingTrack.length - 1] === s) {
      pendingTrack.pop();
      s.queued = false;
    }
  }
  removeActiveStream(s);
  giveStream(s);
}

const vu32 = (v: any) => (v === undefined ? NONE : v >>> 0);

function colorOf(c: any): [number, number, number, number] {
  if (!c) return [0, 0, 0, 0];
  if (c.r !== undefined) return [+c.r || 0, +c.g || 0, +c.b || 0, +c.a || 0];
  if (Array.isArray(c) || ArrayBuffer.isView(c)) {
    const seq = c as ArrayLike<number>;
    return [+seq[0] || 0, +seq[1] || 0, +seq[2] || 0, +seq[3] || 0];
  }
  return [+c.r || 0, +c.g || 0, +c.b || 0, +c.a || 0];
}
function originOf(o: any): [number, number, number] {
  if (!o) return [0, 0, 0];
  if (Array.isArray(o)) return [o[0] >>> 0, o[1] >>> 0, o[2] >>> 0];
  return [o.x >>> 0, o.y >>> 0, o.z >>> 0];
}
function extentOf(e: any): [number, number, number] {
  if (Array.isArray(e)) return [e[0] >>> 0, e[1] === undefined ? 1 : e[1] >>> 0, e[2] === undefined ? 1 : e[2] >>> 0];
  return [e.width >>> 0, e.height === undefined ? 1 : e.height >>> 0, e.depthOrArrayLayers === undefined ? 1 : e.depthOrArrayLayers >>> 0];
}
const aspectCode = (a: any) => (a === "stencil-only" ? 1 : a === "depth-only" ? 2 : 0);
const viewId = (v: any) => (v ? (v instanceof GPUTexture ? v.createView()._id : v._id) : 0);

// -------------------------------------------------------------------------------------- pass encoders

/** Commands shared by render passes and render bundles. */
class RenderCommands {
  /** @internal */ _s!: Stream;
  /** @internal */ _ended = false;
  label = "";
  setPipeline(p: GPURenderPipeline) {
    const s = this._s; if (s.n + 2 > s.u.length) s.grow(2);
    const u = s.u, n = s.n; u[n] = OP.SET_PIPELINE; u[n + 1] = p._id; s.n = n + 2;
  }
  setBindGroup(index: number, bg: GPUBindGroup | null, offsets?: any, offStart?: number, offLen?: number) {
    const s = this._s;
    if (offsets === undefined) {
      if (s.n + 4 > s.u.length) s.grow(4);
      const u = s.u, n = s.n;
      u[n] = OP.SET_BIND_GROUP; u[n + 1] = index >>> 0; u[n + 2] = bg ? bg._id : 0; u[n + 3] = 0;
      s.n = n + 4;
      return;
    }
    const k = offsets ? (offLen !== undefined ? offLen >>> 0 : offsets.length - (offStart ?? 0)) : 0;
    if (s.n + 4 + k > s.u.length) s.grow(4 + k);
    const u = s.u; let n = s.n;
    u[n++] = OP.SET_BIND_GROUP; u[n++] = index >>> 0; u[n++] = bg ? bg._id : 0; u[n++] = k;
    if (k) { const o = offStart ?? 0; for (let j = 0; j < k; j++) u[n++] = offsets[o + j] >>> 0; }
    s.n = n;
  }
  setVertexBuffer(slot: number, b: GPUBuffer | null, offset = 0, size?: number) {
    const s = this._s; if (s.n + 5 > s.u.length) s.grow(5);
    const u = s.u, n = s.n; u[n] = OP.SET_VERTEX_BUFFER; u[n + 1] = slot >>> 0; u[n + 2] = b ? b._id : 0; u[n + 3] = offset >>> 0; u[n + 4] = vu32(size); s.n = n + 5;
  }
  setIndexBuffer(b: GPUBuffer, format: string, offset = 0, size?: number) {
    const s = this._s; if (s.n + 5 > s.u.length) s.grow(5);
    const u = s.u, n = s.n; u[n] = OP.SET_INDEX_BUFFER; u[n + 1] = b._id; u[n + 2] = format === "uint32" ? 1 : 0; u[n + 3] = offset >>> 0; u[n + 4] = vu32(size); s.n = n + 5;
  }
  draw(vertexCount: number, instanceCount = 1, firstVertex = 0, firstInstance = 0) {
    const s = this._s; if (s.n + 5 > s.u.length) s.grow(5);
    const u = s.u, n = s.n; u[n] = OP.DRAW; u[n + 1] = vertexCount >>> 0; u[n + 2] = instanceCount >>> 0; u[n + 3] = firstVertex >>> 0; u[n + 4] = firstInstance >>> 0; s.n = n + 5;
  }
  drawIndexed(indexCount: number, instanceCount = 1, firstIndex = 0, baseVertex = 0, firstInstance = 0) {
    const s = this._s; if (s.n + 6 > s.u.length) s.grow(6);
    const u = s.u, n = s.n; u[n] = OP.DRAW_INDEXED; u[n + 1] = indexCount >>> 0; u[n + 2] = instanceCount >>> 0; u[n + 3] = firstIndex >>> 0; u[n + 4] = baseVertex | 0; u[n + 5] = firstInstance >>> 0; s.n = n + 6;
  }
  drawIndirect(b: GPUBuffer, offset: number) { this._op2(OP.DRAW_INDIRECT, b._id, offset >>> 0); }
  drawIndexedIndirect(b: GPUBuffer, offset: number) { this._op2(OP.DRAW_INDEXED_INDIRECT, b._id, offset >>> 0); }
  /** @internal */ _op2(op: number, a: number, b: number) {
    const s = this._s; if (s.n + 3 > s.u.length) s.grow(3);
    const u = s.u, n = s.n; u[n] = op; u[n + 1] = a; u[n + 2] = b; s.n = n + 3;
  }
  pushDebugGroup(_l: string) {}
  popDebugGroup() {}
  insertDebugMarker(_l: string) {}
}

export class GPURenderPassEncoder extends RenderCommands {
  /** @internal */ _enc: GPUCommandEncoder;
  /** @internal */ declare _raster?: (words: Uint32Array, length: number) => void;
  /** @internal */ declare _rasterEnd?: number;
  /** @internal */ declare _rasterHeader?: number;
  /** @internal */ constructor(enc: GPUCommandEncoder) { super(); this._enc = enc; this._s = enc._s; }
  setViewport(x: number, y: number, w: number, h: number, minDepth: number, maxDepth: number) {
    const s = this._s; if (s.n + 7 > s.u.length) s.grow(7);
    const f = s.f, n = s.n; s.u[n] = OP.SET_VIEWPORT; f[n + 1] = x; f[n + 2] = y; f[n + 3] = w; f[n + 4] = h; f[n + 5] = minDepth; f[n + 6] = maxDepth; s.n = n + 7;
  }
  setScissorRect(x: number, y: number, w: number, h: number) {
    const s = this._s; if (s.n + 5 > s.u.length) s.grow(5);
    const u = s.u, n = s.n; u[n] = OP.SET_SCISSOR; u[n + 1] = x >>> 0; u[n + 2] = y >>> 0; u[n + 3] = w >>> 0; u[n + 4] = h >>> 0; s.n = n + 5;
  }
  setBlendConstant(color: any) {
    const c = colorOf(color);
    const s = this._s; if (s.n + 5 > s.u.length) s.grow(5);
    const f = s.f, n = s.n; s.u[n] = OP.SET_BLEND_CONSTANT; f[n + 1] = c[0]; f[n + 2] = c[1]; f[n + 3] = c[2]; f[n + 4] = c[3]; s.n = n + 5;
  }
  setStencilReference(ref: number) { const s = this._s; if (s.n + 2 > s.u.length) s.grow(2); s.u[s.n] = OP.SET_STENCIL_REF; s.u[s.n + 1] = ref >>> 0; s.n += 2; }
  beginOcclusionQuery(index: number) { const s = this._s; if (s.n + 2 > s.u.length) s.grow(2); s.u[s.n] = OP.BEGIN_OCCLUSION; s.u[s.n + 1] = index >>> 0; s.n += 2; }
  endOcclusionQuery() { const s = this._s; if (s.n + 1 > s.u.length) s.grow(1); s.u[s.n++] = OP.END_OCCLUSION; }
  executeBundles(bundles: Iterable<GPURenderBundle>) {
    if (!bundles?.[Symbol.iterator]) throw new TypeError("Expected a sequence of render bundles");
    const list = Array.isArray(bundles) ? bundles : Array.from(bundles);
    for (const b of list) if (!(b instanceof GPURenderBundle)) throw new TypeError("Expected a GPURenderBundle");
    if (this._ended) { validationError("GPURenderPassEncoder.executeBundles: the pass already ended"); return; }
    // Keep the capture graph alive across nested submits. Only the bundle ID
    // (or the old stream's immediate operands) is visible to flushReleased.
    if (list.length) {
      const refs = this._enc._bundles ??= [];
      for (const bundle of list) refs.push(bundle);
    }
    const s = this._s;
    if (s.n + 2 + list.length > s.u.length) s.grow(2 + list.length);
    s.u[s.n++] = OP.EXECUTE_BUNDLES;
    s.u[s.n++] = list.length;
    for (const b of list) s.u[s.n++] = b._id;
  }
  end() {
    if (this._ended) { validationError("GPURenderPassEncoder.end: the pass already ended"); return; }
    this._ended = true;
    const s = this._s; if (s.n + 1 > s.u.length) s.grow(1); s.u[s.n++] = OP.END_PASS;
    this._enc._state = "open";
  }
}

// One bounded batch can span adjacent native calls. Each chunk keeps its own
// length so an incomplete packet can never consume the next call's payload.
// No native state survives any intervening WebGPU command, including viewport
// and stencil changes. Copy immediately since callers reuse the packet array.
const RASTER_LIMIT = 1 << 20;
function raster(this: GPURenderPassEncoder, words: Uint32Array, length: number) {
  if (this._ended || this._enc._state !== "locked") throw domError("Native raster pass already ended", "InvalidStateError");
  if (!(words instanceof Uint32Array)) throw new TypeError("Native raster expects Uint32Array words");
  if (!Number.isInteger(length) || length < 0 || length > words.length || length >= RASTER_LIMIT)
    throw new RangeError("Invalid native raster word count");
  if (length === 0) return;
  const s = this._s;
  if (s.n + length + 3 > s.u.length) s.grow(length + 3);
  const u = s.u;
  let n = s.n, header = this._rasterHeader;
  if (header === undefined || n !== this._rasterEnd || u[header] + length + 1 > RASTER_LIMIT) {
    u[n++] = OP.RASTER;
    header = n++;
    u[header] = 0;
    this._rasterHeader = header;
  }
  u[n++] = length;
  // TSL can retain one exact-length view per packet layout. JSC copies it
  // in bulk without running a JS loop or allocating another view per draw.
  if (length === words.length) {
    u.set(words, n);
  } else if (length <= 32) {
    for (let i = 0; i < length; i++) u[n + i] = words[i];
  } else {
    u.set(words.subarray(0, length), n);
  }
  u[header] += length + 1;
  this._rasterEnd = s.n = n + length;
}

export class GPUComputePassEncoder {
  /** @internal */ _enc: GPUCommandEncoder;
  /** @internal */ _s: Stream;
  /** @internal */ _ended = false;
  label = "";
  /** @internal */ constructor(enc: GPUCommandEncoder) { this._enc = enc; this._s = enc._s; }
  setPipeline(p: GPUComputePipeline) {
    const s = this._s; if (s.n + 2 > s.u.length) s.grow(2);
    const u = s.u, n = s.n; u[n] = OP.SET_PIPELINE; u[n + 1] = p._id; s.n = n + 2;
  }
  setBindGroup(index: number, bg: GPUBindGroup | null, offsets?: any, offStart?: number, offLen?: number) {
    const s = this._s;
    if (offsets === undefined) {
      if (s.n + 4 > s.u.length) s.grow(4);
      const u = s.u, n = s.n;
      u[n] = OP.SET_BIND_GROUP; u[n + 1] = index >>> 0; u[n + 2] = bg ? bg._id : 0; u[n + 3] = 0;
      s.n = n + 4;
      return;
    }
    const k = offsets ? (offLen !== undefined ? offLen >>> 0 : offsets.length - (offStart ?? 0)) : 0;
    if (s.n + 4 + k > s.u.length) s.grow(4 + k);
    const u = s.u; let n = s.n;
    u[n++] = OP.SET_BIND_GROUP; u[n++] = index >>> 0; u[n++] = bg ? bg._id : 0; u[n++] = k;
    if (k) { const o = offStart ?? 0; for (let j = 0; j < k; j++) u[n++] = offsets[o + j] >>> 0; }
    s.n = n;
  }
  dispatchWorkgroups(x: number, y = 1, z = 1) {
    const s = this._s; if (s.n + 4 > s.u.length) s.grow(4);
    const u = s.u, n = s.n; u[n] = OP.DISPATCH; u[n + 1] = x >>> 0; u[n + 2] = y >>> 0; u[n + 3] = z >>> 0; s.n = n + 4;
  }
  dispatchWorkgroupsIndirect(b: GPUBuffer, offset: number) {
    const s = this._s; if (s.n + 3 > s.u.length) s.grow(3);
    const u = s.u, n = s.n; u[n] = OP.DISPATCH_INDIRECT; u[n + 1] = b._id; u[n + 2] = offset >>> 0; s.n = n + 3;
  }
  pushDebugGroup(_l: string) {}
  popDebugGroup() {}
  insertDebugMarker(_l: string) {}
  end() {
    if (this._ended) { validationError("GPUComputePassEncoder.end: the pass already ended"); return; }
    this._ended = true;
    const s = this._s; if (s.n + 1 > s.u.length) s.grow(1); s.u[s.n++] = OP.END_PASS;
    this._enc._state = "open";
  }
}

export class GPURenderBundle extends GPUObjectBase {}

export class GPURenderBundleEncoder extends RenderCommands {
  private id: number;
  private refs: unknown[] = [];
  /** @internal */ constructor(id: number, label?: string) {
    super();
    this._s = new Stream(256);
    this.label = label ?? "";
    this.id = id;
    if (id) registry?.register(this, id, this);
  }
  private open() {
    if (!this._ended) return true;
    validationError("GPURenderBundleEncoder: the encoder is already finished");
    return false;
  }
  // The page can submit other command buffers before this encoder is finished.
  setPipeline(p: GPURenderPipeline) { if (this.open()) { this.refs.push(p); super.setPipeline(p); } }
  setBindGroup(index: number, bg: GPUBindGroup | null, offsets?: any, start?: number, length?: number) {
    if (this.open()) { this.refs.push(bg); super.setBindGroup(index, bg, offsets, start, length); }
  }
  setVertexBuffer(slot: number, b: GPUBuffer | null, offset = 0, size?: number) {
    if (this.open()) { this.refs.push(b); super.setVertexBuffer(slot, b, offset, size); }
  }
  setIndexBuffer(b: GPUBuffer, format: string, offset = 0, size?: number) {
    if (this.open()) { this.refs.push(b); super.setIndexBuffer(b, format, offset, size); }
  }
  draw(count: number, instances = 1, first = 0, firstInstance = 0) {
    if (this.open()) super.draw(count, instances, first, firstInstance);
  }
  drawIndexed(count: number, instances = 1, first = 0, base = 0, firstInstance = 0) {
    if (this.open()) super.drawIndexed(count, instances, first, base, firstInstance);
  }
  drawIndirect(b: GPUBuffer, offset: number) { if (this.open()) { this.refs.push(b); super.drawIndirect(b, offset); } }
  drawIndexedIndirect(b: GPUBuffer, offset: number) { if (this.open()) { this.refs.push(b); super.drawIndexedIndirect(b, offset); } }
  finish(desc?: any) {
    const label = desc?.label ?? "";
    if (!this.open()) return new GPURenderBundle(0, label);
    this._ended = true;
    const id = N.finishBundle(this.id, this._s.u, this._s.n, label);
    registry?.unregister(this);
    const bundle = new GPURenderBundle(id, label);
    // Native handles alone cannot prevent host reclamation of a dropped texture.
    if (id) dependencies.set(bundle, this.refs);
    this.refs = [];
    this._s = new Stream(0);
    return bundle;
  }
}

// -------------------------------------------------------------------------------------- command encoder

export class GPUCommandBuffer extends GPUObjectBase {
  /** @internal */ _bundles: GPURenderBundle[] | undefined = undefined;
  /** @internal */ _s: Stream | undefined = undefined;
  /** @internal */ _token: object | undefined = undefined;
  /** @internal */ constructor(id: number, label?: string, track = true) {
    super(id, label, track);
    this._bundles = undefined;
    this._s = undefined;
    this._token = undefined;
  }
  /** @internal */ _retire() {
    if (!this._s) return;
    retireStream(this._s, this._token);
    this._bundles = undefined;
    this._s = this._token = undefined;
  }
}

export class GPUCommandEncoder {
  /** @internal */ _bundles: GPURenderBundle[] | undefined = undefined;
  /** @internal */ _s: Stream;
  /** @internal */ _token: object | undefined = undefined;
  /** @internal */ _state: "open" | "locked" | "ended" = "open";
  label: string;
  /** @internal */ constructor(desc: any) {
    this._bundles = undefined;
    this._token = undefined;
    this._s = takeStream();
    this._state = "open";
    this.label = desc?.label ?? "";
    trackStream(this._s, this);
  }

  /** @internal */ _begin(what: string) {
    if (this._state !== "open") { validationError(`GPUCommandEncoder.${what}: the encoder is ${this._state === "locked" ? "locked by an open pass" : "finished"}`); return false; }
    return true;
  }

  beginRenderPass(desc: any) {
    const ok = this._begin("beginRenderPass");
    const pass = new GPURenderPassEncoder(this);
    if (!ok) { pass._s = new Stream(64); pass._ended = true; return pass; }
    this._state = "locked";
    pass.label = desc?.label ?? "";
    const ca = desc.colorAttachments ?? [];
    const k = ca.length;
    const s = this._s; if (s.n + 2 + k * 9 + 15 > s.u.length) s.grow(2 + k * 9 + 15);
    const u = s.u, f = s.f; let n = s.n;
    u[n++] = OP.BEGIN_RENDER_PASS; u[n++] = k;
    for (let i = 0; i < k; i++) {
      const a = ca[i];
      if (!a) { for (let j = 0; j < 9; j++) u[n++] = 0; continue; }
      u[n++] = viewId(a.view); u[n++] = vu32(a.depthSlice); u[n++] = viewId(a.resolveTarget);
      u[n++] = a.loadOp === "clear" ? 1 : 0; u[n++] = a.storeOp === "discard" ? 1 : 0;
      const c = a.clearValue;
      if (!c) {
        f[n++] = 0; f[n++] = 0; f[n++] = 0; f[n++] = 0;
      } else if (c.r !== undefined) {
        f[n++] = +c.r || 0; f[n++] = +c.g || 0; f[n++] = +c.b || 0; f[n++] = +c.a || 0;
      } else if (Array.isArray(c) || ArrayBuffer.isView(c)) {
        const seq = c as ArrayLike<number>;
        f[n++] = +seq[0] || 0; f[n++] = +seq[1] || 0; f[n++] = +seq[2] || 0; f[n++] = +seq[3] || 0;
      } else {
        f[n++] = +c.r || 0; f[n++] = +c.g || 0; f[n++] = +c.b || 0; f[n++] = +c.a || 0;
      }
    }
    const ds = desc.depthStencilAttachment;
    if (ds) {
      u[n++] = 1; u[n++] = viewId(ds.view);
      u[n++] = ds.depthLoadOp === "clear" ? 2 : ds.depthLoadOp === "load" ? 1 : 0;
      u[n++] = ds.depthStoreOp === "discard" ? 2 : ds.depthStoreOp === "store" ? 1 : 0;
      f[n++] = ds.depthClearValue ?? 0; u[n++] = ds.depthReadOnly ? 1 : 0;
      u[n++] = ds.stencilLoadOp === "clear" ? 2 : ds.stencilLoadOp === "load" ? 1 : 0;
      u[n++] = ds.stencilStoreOp === "discard" ? 2 : ds.stencilStoreOp === "store" ? 1 : 0;
      u[n++] = (ds.stencilClearValue ?? 0) >>> 0; u[n++] = ds.stencilReadOnly ? 1 : 0;
    } else u[n++] = 0;
    u[n++] = desc.occlusionQuerySet ? desc.occlusionQuerySet._id : 0;
    const tw = desc.timestampWrites;
    u[n++] = tw?.querySet ? tw.querySet._id : 0; u[n++] = vu32(tw?.beginningOfPassWriteIndex); u[n++] = vu32(tw?.endOfPassWriteIndex);
    s.n = n;
    return pass;
  }

  beginComputePass(desc?: any) {
    const ok = this._begin("beginComputePass");
    const pass = new GPUComputePassEncoder(this);
    if (!ok) { pass._s = new Stream(64); pass._ended = true; return pass; }
    this._state = "locked";
    const tw = desc?.timestampWrites;
    const s = this._s; if (s.n + 4 > s.u.length) s.grow(4);
    const u = s.u, n = s.n;
    u[n] = OP.BEGIN_COMPUTE_PASS;
    u[n + 1] = tw?.querySet ? tw.querySet._id : 0;
    u[n + 2] = vu32(tw?.beginningOfPassWriteIndex);
    u[n + 3] = vu32(tw?.endOfPassWriteIndex);
    s.n = n + 4;
    return pass;
  }

  /** @internal */ _w(words: number[]) {
    const s = this._s; if (s.n + words.length > s.u.length) s.grow(words.length);
    for (let i = 0; i < words.length; i++) s.u[s.n + i] = words[i];
    s.n += words.length;
  }

  copyBufferToBuffer(src: GPUBuffer, a: any, b?: any, c?: any, d?: any) {
    if (!this._begin("copyBufferToBuffer")) return;
    // (src, srcOffset, dst, dstOffset, size) or (src, dst, size?)
    let so = 0, dst: GPUBuffer, dOff = 0, size: number;
    if (a instanceof GPUBuffer) { dst = a; size = b === undefined ? src.size : b; }
    else { so = a; dst = b; dOff = c; size = d === undefined ? src.size - so : d; }
    const s = this._s; if (s.n + 6 > s.u.length) s.grow(6);
    const u = s.u, n = s.n;
    u[n] = OP.COPY_B2B;
    u[n + 1] = src._id;
    u[n + 2] = so >>> 0;
    u[n + 3] = dst._id;
    u[n + 4] = dOff >>> 0;
    u[n + 5] = size >>> 0;
    s.n = n + 6;
  }
  /** @internal */ _texInfo(t: any) { t.texture._used = true; const o = originOf(t.origin); return [t.texture._id, (t.mipLevel ?? 0) >>> 0, o[0], o[1], o[2], aspectCode(t.aspect)]; }
  /** @internal */ _bufInfo(b: any) { return [b.buffer._id, (b.offset ?? 0) >>> 0, vu32(b.bytesPerRow), vu32(b.rowsPerImage)]; }
  copyBufferToTexture(src: any, dst: any, size: any) {
    if (!this._begin("copyBufferToTexture")) return;
    this._w([OP.COPY_B2T, ...this._bufInfo(src), ...this._texInfo(dst), ...extentOf(size)]);
  }
  copyTextureToBuffer(src: any, dst: any, size: any) {
    if (!this._begin("copyTextureToBuffer")) return;
    this._w([OP.COPY_T2B, ...this._texInfo(src), ...this._bufInfo(dst), ...extentOf(size)]);
  }
  copyTextureToTexture(src: any, dst: any, size: any) {
    if (!this._begin("copyTextureToTexture")) return;
    this._w([OP.COPY_T2T, ...this._texInfo(src), ...this._texInfo(dst), ...extentOf(size)]);
  }
  clearBuffer(b: GPUBuffer, offset = 0, size?: number) {
    if (!this._begin("clearBuffer")) return;
    this._w([OP.CLEAR_BUFFER, b._id, offset >>> 0, vu32(size)]);
  }
  resolveQuerySet(q: GPUQuerySet, first: number, count: number, dst: GPUBuffer, dstOffset: number) {
    if (!this._begin("resolveQuerySet")) return;
    this._w([OP.RESOLVE_QUERY_SET, q._id, first >>> 0, count >>> 0, dst._id, dstOffset >>> 0]);
  }
  writeTimestamp() { validationError("writeTimestamp is not supported (use timestampWrites)"); }
  pushDebugGroup(_l: string) {}
  popDebugGroup() {}
  insertDebugMarker(_l: string) {}

  finish(desc?: any) {
    let id = 0;
    if (this._state !== "open") validationError(`GPUCommandEncoder.finish: the encoder is ${this._state === "locked" ? "locked by an open pass" : "already finished"}`);
    else {
      id = N.finish(this._s.u, this._s.n);
      if (!id) {
        retireStream(this._s, this._token);
        this._token = undefined;
        this._bundles = undefined;
        this._state = "ended";
        throw new Error("finish: bad command stream");
      }
    }
    const cb = new GPUCommandBuffer(id, desc?.label, false);
    if (id) {
      this._s.commandId = id;
      transferStream(this._s, cb, this._token);
      cb._bundles = this._bundles;
    } else if (this._state !== "ended") {
      retireStream(this._s, this._token);
    }
    this._token = undefined;
    this._bundles = undefined;
    this._state = "ended";
    return cb;
  }
}

// -------------------------------------------------------------------------------------- resources

type MapRange = { offset: number; size: number; ab: ArrayBuffer };

export class GPUBuffer extends GPUObjectBase {
  readonly size: number;
  readonly usage: number;
  /** @internal */ _state: "unmapped" | "pending" | "mapped" = "unmapped";
  /** @internal */ _mode = 0;
  /** @internal */ _mapOff = 0;
  /** @internal */ _mapEnd = 0;
  /** @internal */ _ranges: MapRange[] = [];
  /** @internal */ _pending: { token: number; reject: (e: any) => void } | null = null;
  /** @internal */ _fresh = false;
  /** @internal */ _destroyed = false;
  /** @internal */ constructor(id: number, desc: any) {
    super(id, desc.label);
    this.size = desc.size; this.usage = desc.usage;
    if (desc.mappedAtCreation) { this._state = "mapped"; this._mode = GPUMapMode.WRITE; this._mapOff = 0; this._mapEnd = desc.size; this._fresh = true; }
  }
  get mapState() { return this._state; }
  mapAsync(mode: number, offset = 0, size?: number): Promise<undefined> {
    if (this._state !== "unmapped") {
      validationError("GPUBuffer.mapAsync: the buffer is already mapped or has a pending map");
      return Promise.reject(domError("The buffer is already mapped or has a pending map", "OperationError"));
    }
    if (wbOps) flushWriteBatch();
    const token = N.mapAsync(this._id, mode, offset, size === undefined ? -1 : size);
    if (!token) return Promise.reject(domError("mapAsync failed validation", "OperationError"));
    this._state = "pending";
    return new Promise((resolve, reject) => {
      this._pending = { token, reject };
      wait(token, (status) => {
        if (this._pending?.token !== token) return; // unmapped meanwhile (already rejected)
        this._pending = null;
        if (status !== 0) { this._state = "unmapped"; reject(domError("mapAsync failed", "OperationError")); return; }
        this._state = "mapped"; this._mode = mode; this._mapOff = offset; this._mapEnd = size === undefined ? this.size : offset + size;
        this._fresh = false;
        resolve(undefined);
      });
    });
  }
  getMappedRange(offset = 0, size?: number): ArrayBuffer {
    if (this._state !== "mapped") throw domError("The buffer is not mapped", "OperationError");
    const sz = size === undefined ? Math.max(0, this._mapEnd - offset) : size;
    if (offset % 8 || sz % 4 || offset < this._mapOff || offset + sz > this._mapEnd) throw domError("getMappedRange: range is outside the mapped range or unaligned", "OperationError");
    for (const r of this._ranges) if (offset < r.offset + r.size && r.offset < offset + sz) throw domError("getMappedRange: overlapping range", "OperationError");
    // A JS-created buffer: native access pins an ArrayBuffer (JSObjectGetTypedArrayBytesPtr),
    // and the page's buffer must stay detachable for unmap.
    const ab = new ArrayBuffer(sz);
    if (!this._fresh && sz) { try { new Uint8Array(ab).set(N.getMappedRange(this._id, offset, sz)); } catch (e) { rethrow(e); } }
    this._ranges.push({ offset, size: sz, ab });
    return ab;
  }
  unmap() {
    if (this._state === "pending") {
      if (wbOps) flushWriteBatch();
      const p = this._pending; this._pending = null;
      p?.reject(domError("The buffer was unmapped before mapAsync completed", "AbortError"));
      N.unmap(this._id, null);
    } else if (this._state === "mapped") {
      if (wbOps) flushWriteBatch();
      // Detach the page's buffers like a real unmap does; for write mappings their contents move
      // (transfer) into the buffers handed to native.
      const write = this._mode === GPUMapMode.WRITE;
      const list: any[] = [];
      for (const r of this._ranges) {
        let moved: ArrayBuffer | null = null;
        try { moved = (r.ab as any).transfer ? (r.ab as any).transfer() : r.ab.slice(0); } catch { /* already detached */ }
        if (write && moved && moved.byteLength) list.push(r.offset, new Uint8Array(moved));
      }
      N.unmap(this._id, list.length ? list : null);
    }
    this._ranges = [];
    this._state = "unmapped";
    this._fresh = false;
  }
  destroy() {
    if (this._destroyed) return;
    if (this._state !== "unmapped") this.unmap();
    this._destroyed = true;
    if (wbOps) flushWriteBatch();
    N.bufferDestroy(this._id);
  }
}

/** What has become of a request: a buffer to copy from, whose owner destroys it, and what the page itself is to know.
 *  Without a buffer the request has failed. */
export type Streamed = (buffer: GPUBuffer | undefined, data: ArrayBuffer | string) => void;

/** Parts of the program's own files on their way to the GPU (webgpu/src/stream.rs): the host reads them, unpacks them and
 *  puts them into a buffer that is ready to be copied from. `@threert/three/streaming` uses it where a device has it, and
 *  `fetch` where not. */
export class GPUStreaming {
  private readonly waiting = new Map<number, Streamed | undefined>();
  /** The number of a file, or undefined if it is not one that came with the program. */
  open(url: string): number | undefined {
    const at = new URL(url, location.href), file = at.origin === location.origin ? (globalThis as any).__native.sys.files?.[decodeURIComponent(at.pathname)] : undefined;
    return file ? N.streamOpen(file[0]) : undefined;
  }
  /** Steps of a virtual mesh. `steps`: the totals before the first of them, then those of each, as vertices, clusters,
   *  vertex numbers and where the step begins in the bytes that are read. `ranges`: where the vertices of the whole mesh
   *  are in the pool, as first and count. The buffer has the vertices and then the triangles, the data the table of the
   *  clusters. */
  mesh(file: number, offset: number, bytes: number, steps: Uint32Array, ranges: Uint32Array, errorScale: number, done: Streamed): number {
    const ticket = N.streamMesh(file, offset, bytes, steps, ranges, errorScale);
    this.waiting.set(ticket, done);
    return ticket;
  }
  /** Triangles with 16-bit corners and four bytes a vertex. `counts`: vertices, indices, bytes of an index, and where the
   *  bytes, the indices and the corners begin. `bounds`: the least corner and the size. `tables`: what the first three bytes
   *  mean as a colour, and what the fourth means as the first texture coordinate. The buffer has positions, indices filled
   *  up to a multiple of four bytes, and the hit records: 16 bytes a triangle for its normals and 48 for its corners. The
   *  data are positions and indices once more if `keep` is set. */
  shape(file: number, offset: number, bytes: number, counts: Uint32Array, bounds: Float64Array, tables: Float32Array, keep: boolean, done: Streamed): number {
    const ticket = N.streamShape(file, offset, bytes, counts, bounds, tables, keep);
    this.waiting.set(ticket, done);
    return ticket;
  }
  /** Its `done` is not called any more. */
  cancel(ticket: number) { if (this.waiting.get(ticket)) { this.waiting.set(ticket, undefined); N.streamCancel(ticket); } }
  /** Hands over what has arrived since the last call. */
  take() {
    if (!this.waiting.size) return;
    for (let r = N.streamPoll(); r; r = N.streamPoll()) {
      const [ticket, id, size, data] = r, done = this.waiting.get(ticket);
      const buffer = id ? new GPUBuffer(id, { size, usage: GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC, label: "ThreeRT streamed" }) : undefined;
      this.waiting.delete(ticket);
      if (done) done(buffer, data);
      else buffer?.destroy();
    }
  }
  /** Bytes read so far, and the milliseconds that all threads together took to read and to unpack them. */
  get times(): { bytes: number; read: number; unpack: number } { const [bytes, read, unpack] = N.streamTimes(); return { bytes, read, unpack }; }
}

export class GPUTextureView extends GPUObjectBase {}

export class GPUTexture extends GPUObjectBase {
  readonly width: number; readonly height: number; readonly depthOrArrayLayers: number;
  readonly mipLevelCount: number; readonly sampleCount: number; readonly dimension: string;
  readonly format: string; readonly usage: number;
  /** @internal */ _view: GPUTextureView | null = null;
  /** A command may use it. Its first contents before that need not wait for earlier commands. @internal */ _used = false;
  /** @internal */ constructor(id: number, desc: any, track = true) {
    super(id, desc.label, track);
    const [w, h, d] = extentOf(desc.size);
    this.width = w; this.height = h; this.depthOrArrayLayers = d;
    this.mipLevelCount = desc.mipLevelCount ?? 1; this.sampleCount = desc.sampleCount ?? 1;
    this.dimension = desc.dimension ?? "2d"; this.format = desc.format; this.usage = desc.usage;
  }
  createView(desc?: any) {
    this._used = true;
    if (desc == null) {
      if (this._view) return this._view;
      const v = new GPUTextureView(hasCreateDefaultView ? N.createDefaultView(this._id) : N.createView(this._id, null), undefined);
      dependencies.set(v, this);
      this._view = v;
      return v;
    }
    const plain = desc.format === undefined && desc.dimension === undefined && (desc.aspect ?? "all") === "all" && !desc.baseMipLevel && desc.mipLevelCount === undefined && !desc.baseArrayLayer && desc.arrayLayerCount === undefined && !desc.usage;
    if (plain && this._view) return this._view;
    const id = plain && hasCreateDefaultView ? N.createDefaultView(this._id) : N.createView(this._id, plain ? null : toJSON(desc));
    const v = new GPUTextureView(id, desc.label);
    dependencies.set(v, this);
    if (plain) this._view = v;
    return v;
  }
  destroy() { if (wbOps) flushWriteBatch(); N.textureDestroy(this._id); }
}

export class GPUSampler extends GPUObjectBase {}
export class GPUBindGroupLayout extends GPUObjectBase {}
export class GPUBindGroup extends GPUObjectBase {}
export class GPUPipelineLayout extends GPUObjectBase {}
export class GPUShaderModule extends GPUObjectBase {
  getCompilationInfo() {
    const msgs = JSON.parse(N.shaderInfo(this._id)).map((m: any) => new GPUCompilationMessage(m));
    return Promise.resolve(new GPUCompilationInfo(msgs));
  }
}
class PipelineBase extends GPUObjectBase {
  getBindGroupLayout(index: number) { return new GPUBindGroupLayout(N.getBindGroupLayout(this._id, index >>> 0)); }
}
export class GPURenderPipeline extends PipelineBase {}
export class GPUComputePipeline extends PipelineBase {}
export class GPUQuerySet extends GPUObjectBase {
  readonly type: string; readonly count: number;
  /** @internal */ constructor(id: number, desc: any) { super(id, desc.label); this.type = desc.type; this.count = desc.count; }
  destroy() { N.querySetDestroy(this._id); }
}
export class GPUExternalTexture {}

// -------------------------------------------------------------------------------------- queue

/** Pixels of an image source: [kind, source, width, height] (see crates/webgpu js.rs copyExternal). */
function imageSource(src: any): [number, any, number, number] | null {
  if (!src) throw new TypeError("copyExternalImageToTexture: source is null");
  if (src instanceof GPUCanvasContext) src = src.canvas;
  if ("_imageId" in src) { // HTMLImageElement / ImageBitmap
    const w = src.naturalWidth ?? src.width ?? 0, h = src.naturalHeight ?? src.height ?? 0;
    return src._imageId ? [1, src._imageId, w, h] : null;
  }
  if (ArrayBuffer.isView(src.data) && typeof src.width === "number" && typeof src.getContext !== "function") return [2, src.data, src.width, src.height]; // ImageData
  if (typeof src._surfaceId === "number") return [1, src._surfaceId, src.width, src.height];
  const c = src._context;
  if (c instanceof GPUCanvasContext) return [3, c._cid, src.width, src.height];
  if (c && typeof c._surfaceId === "number") return [1, c._surfaceId, src.width >>> 0, src.height >>> 0];
  if (c && typeof c._readPixelsForExport === "function") { const e = c._readPixelsForExport(); return e ? [2, e.data, e.width, e.height] : null; }
  return null;
}

const submitId0 = new Uint32Array(0);
const submitId1 = new Uint32Array(1);
let submitIds = new Uint32Array(16);

const WB_MAX_OP_BYTES = 65536;
const WB_MAX_BUF_BYTES = 4 * 1024 * 1024;
let wbBuf = new ArrayBuffer(131072);
let wbU8 = new Uint8Array(wbBuf);
let wbF32 = new Float32Array(wbBuf);
let wbU32 = new Uint32Array(wbBuf);
let wbI32 = new Int32Array(wbBuf);
let wbMeta = new Uint32Array(4096);
let wbOps = 0;
let wbBytes = 0;
let wbErrorScopeDepth = 0;
let wbMicrotaskScheduled = false;

function flushWriteBatch() {
  if (wbOps === 0) return;
  const ops = wbOps, bytes = wbBytes;
  wbOps = 0; wbBytes = 0;
  N.writeBuffers(wbMeta, ops, wbU8, bytes);
}
function flushWriteBatchMicrotask() {
  wbMicrotaskScheduled = false;
  flushWriteBatch();
}
function scheduleWriteBatchFlush() {
  if (wbMicrotaskScheduled) return;
  wbMicrotaskScheduled = true;
  const qm = g.queueMicrotask;
  if (typeof qm === "function") qm(flushWriteBatchMicrotask);
  else Promise.resolve().then(flushWriteBatchMicrotask);
}
function growWriteBatchBuf(need: number) {
  let next = wbBuf.byteLength * 2;
  while (next < need) next *= 2;
  if (next > WB_MAX_BUF_BYTES) next = WB_MAX_BUF_BYTES;
  const nb = new ArrayBuffer(next);
  const nu8 = new Uint8Array(nb);
  if (wbBytes) nu8.set(wbU8.subarray(0, wbBytes));
  wbBuf = nb; wbU8 = nu8; wbF32 = new Float32Array(nb); wbU32 = new Uint32Array(nb); wbI32 = new Int32Array(nb);
}
// Uniform blocks can mix floats and integers. Reading a float as a JS number can canonicalize
// a NaN and change the bytes of an integer such as -1, so a range with one is copied as bytes.
function batchFloats(data: Float32Array, start: number, count: number, dst: number) {
  for (let i = 0; i < count; i++) {
    const v = data[start + i];
    if (v !== v) return false;
    wbF32[dst + i] = v;
  }
  return true;
}

function throwWriteError(err: number): never {
  if (err === 1) throw new TypeError("writeBuffer data must be an ArrayBuffer or ArrayBufferView");
  throw domError("writeBuffer data range is out of bounds", "OperationError");
}

export class GPUQueue {
  label = "";
  submit(cbs: Iterable<GPUCommandBuffer>) {
    if (Array.isArray(cbs) && cbs.length === 1) {
      const cb = cbs[0];
      if (!(cb instanceof GPUCommandBuffer)) throw new TypeError("Expected a GPUCommandBuffer");
      let hasErr: number | undefined;
      if (wbOps > 0 && hasWriteBuffersSubmitOne) {
        const ops = wbOps, bytes = wbBytes;
        wbOps = 0; wbBytes = 0;
        hasErr = N.writeBuffersSubmitOne(wbMeta, ops, wbU8, bytes, cb._id);
      } else {
        if (wbOps) flushWriteBatch();
        if (hasSubmitOne) hasErr = N.submitOne(cb._id);
        else { submitId1[0] = cb._id; hasErr = N.submit(submitId1, 1); }
      }
      cb._retire();
      if (released.length) flushReleased();
      if (hasErr === undefined || hasErr) drainErrors();
      return;
    }
    const commands = Array.isArray(cbs) ? cbs : Array.from(cbs);
    const n = commands.length;
    if (n === 1) {
      const cb = commands[0];
      if (!(cb instanceof GPUCommandBuffer)) throw new TypeError("Expected a GPUCommandBuffer");
      let hasErr: number | undefined;
      if (wbOps > 0 && hasWriteBuffersSubmitOne) {
        const ops = wbOps, bytes = wbBytes;
        wbOps = 0; wbBytes = 0;
        hasErr = N.writeBuffersSubmitOne(wbMeta, ops, wbU8, bytes, cb._id);
      } else {
        if (wbOps) flushWriteBatch();
        if (hasSubmitOne) hasErr = N.submitOne(cb._id);
        else { submitId1[0] = cb._id; hasErr = N.submit(submitId1, 1); }
      }
      cb._retire();
      const relErr = released.length ? flushReleased() : false;
      if (hasErr === undefined || hasErr || relErr) drainErrors();
      return;
    }
    if (n > submitIds.length) submitIds = new Uint32Array(Math.max(submitIds.length * 2, n));
    for (let i = 0; i < n; i++) {
      const cb = commands[i];
      if (!(cb instanceof GPUCommandBuffer)) throw new TypeError("Expected a GPUCommandBuffer");
      submitIds[i] = cb._id;
    }
    if (wbOps) flushWriteBatch();
    const hasErr = N.submit(n === 0 ? submitId0 : submitIds.subarray(0, n), n);
    for (let i = 0; i < n; i++) commands[i]._retire();
    const relErr = released.length ? flushReleased() : false;
    if (hasErr === undefined || hasErr || relErr) drainErrors();
  }
  writeBuffer(b: GPUBuffer, offset: number, data: any, dataOffset?: number, size?: number) {
    if (
      wbErrorScopeDepth === 0 && hasWriteBuffers &&
      b instanceof GPUBuffer && b._id !== 0 && !b._destroyed && b._state === "unmapped" && (b.usage & 8) !== 0 &&
      typeof offset === "number" && (offset >>> 0) === offset && (offset & 3) === 0 &&
      data != null
    ) {
      let kind = 0;
      let bpe = 4;
      if (data instanceof Float32Array) kind = 1;
      else if (data instanceof Uint32Array) kind = 2;
      else if (data instanceof Int32Array) kind = 3;
      else if (data instanceof Uint8Array) { kind = 4; bpe = 1; }
      if (kind !== 0 && data.byteLength > 0) {
        const elemStart = dataOffset === undefined ? 0 : dataOffset;
        const len = data.length;
        if (typeof elemStart === "number" && (elemStart >>> 0) === elemStart && elemStart <= len) {
          const elemCount = size === undefined ? len - elemStart : size;
          if (typeof elemCount === "number" && (elemCount >>> 0) === elemCount && elemStart + elemCount <= len) {
            const byteSize = elemCount * bpe;
            if (byteSize > 0 && byteSize <= WB_MAX_OP_BYTES && (byteSize & 3) === 0 && offset + byteSize <= b.size) {
              const id = b._id;
              let dstByte = wbBytes;
              let overwrite = false;
              if (wbOps > 0) {
                const prev = (wbOps - 1) * 3;
                if (wbMeta[prev] === id && wbMeta[prev + 1] === offset && wbMeta[prev + 2] === byteSize) {
                  dstByte = wbBytes - byteSize;
                  overwrite = true;
                }
              }
              if (!overwrite) {
                if (wbBytes + byteSize > WB_MAX_BUF_BYTES) flushWriteBatch();
                else if (wbBytes + byteSize > wbBuf.byteLength) growWriteBatchBuf(wbBytes + byteSize);
                dstByte = wbBytes;
                if (wbOps > 0) {
                  const prev = (wbOps - 1) * 3;
                  if (wbMeta[prev] === id && wbMeta[prev + 1] + wbMeta[prev + 2] === offset) {
                    wbMeta[prev + 2] += byteSize;
                  } else {
                    const m = wbOps * 3;
                    if (m + 3 > wbMeta.length) {
                      const nm = new Uint32Array(wbMeta.length * 2);
                      nm.set(wbMeta);
                      wbMeta = nm;
                    }
                    wbMeta[m] = id; wbMeta[m + 1] = offset; wbMeta[m + 2] = byteSize;
                    wbOps++;
                  }
                } else {
                  wbMeta[0] = id; wbMeta[1] = offset; wbMeta[2] = byteSize;
                  wbOps = 1;
                }
                wbBytes = dstByte + byteSize;
              }
              if (kind === 1) {
                if (elemStart === 0 && elemCount === len) wbF32.set(data, dstByte >>> 2);
                else if (elemCount > 32 || !batchFloats(data, elemStart, elemCount, dstByte >>> 2)) wbU8.set(new Uint8Array(data.buffer, data.byteOffset + elemStart * bpe, byteSize), dstByte);
              } else if (kind === 2) {
                const dst = dstByte >>> 2;
                if (elemStart === 0 && elemCount === len) wbU32.set(data, dst);
                else if (elemCount <= 32) { for (let i = 0; i < elemCount; i++) wbU32[dst + i] = data[elemStart + i]; }
                else wbU32.set(data.subarray(elemStart, elemStart + elemCount), dst);
              } else if (kind === 3) {
                const dst = dstByte >>> 2;
                if (elemStart === 0 && elemCount === len) wbI32.set(data, dst);
                else if (elemCount <= 32) { for (let i = 0; i < elemCount; i++) wbI32[dst + i] = data[elemStart + i]; }
                else wbI32.set(data.subarray(elemStart, elemStart + elemCount), dst);
              } else {
                if (elemStart === 0 && elemCount === len) wbU8.set(data, dstByte);
                else if (elemCount <= 32) { for (let i = 0; i < elemCount; i++) wbU8[dstByte + i] = data[elemStart + i]; }
                else wbU8.set(data.subarray(elemStart, elemStart + elemCount), dstByte);
              }
              scheduleWriteBatchFlush();
              return;
            }
          }
        }
      }
    }
    if (wbOps) flushWriteBatch();
    if (ArrayBuffer.isView(data) && data.byteLength === 0 && (data.buffer as any).detached) {
      throwWriteError(1);
    }
    let byteOffset = 0, byteSize = -1;
    if (dataOffset !== undefined || size !== undefined) {
      const bpe = ArrayBuffer.isView(data) ? ((data as any).BYTES_PER_ELEMENT ?? 1) : 1;
      byteOffset = (dataOffset ?? 0) * bpe;
      if (size !== undefined) byteSize = size * bpe;
    }
    let err: number | undefined;
    try { err = N.writeBuffer(b._id, offset, data, byteOffset, byteSize); } catch (e) { rethrow(e); }
    if (err) throwWriteError(err);
  }
  writeTexture(dst: any, data: any, layout: any, size: any) {
    if (wbOps) flushWriteBatch();
    const o = originOf(dst.origin), e = extentOf(size);
    try {
      N.writeTexture(dst.texture._id, (dst.mipLevel ?? 0) >>> 0, o[0], o[1], o[2], aspectCode(dst.aspect), data, (layout.offset ?? 0), layout.bytesPerRow ?? -1, layout.rowsPerImage ?? -1, e[0], e[1], e[2], !dst.texture._used);
    } catch (x) { rethrow(x); }
  }
  copyExternalImageToTexture(source: any, dst: any, size: any) {
    if (wbOps) flushWriteBatch();
    const s = imageSource(source.source);
    const so = Array.isArray(source.origin) ? source.origin : [source.origin?.x ?? 0, source.origin?.y ?? 0];
    const o = originOf(dst.origin), e = extentOf(size);
    if (!s) return; // blank source: nothing to copy
    try {
      N.copyExternal(s[0], s[1], s[2] >>> 0, s[3] >>> 0, so[0] >>> 0, so[1] >>> 0, !!source.flipY, dst.texture._id, (dst.mipLevel ?? 0) >>> 0, o[0], o[1], o[2], !!dst.premultipliedAlpha, e[0], e[1], !dst.texture._used);
    } catch (x) { rethrow(x); }
  }
  onSubmittedWorkDone(): Promise<undefined> {
    if (wbOps) flushWriteBatch();
    return new Promise((resolve, reject) => {
      wait(N.workDone(), (status) => {
        if (status === 0) resolve(undefined);
        else reject(domError("Unable to confirm completion of submitted work", "OperationError"));
      });
    });
  }
}

// -------------------------------------------------------------------------------------- device

class GPUSupportedFeatures extends Set<string> {}
class GPUSupportedLimits { [k: string]: number; constructor(l: Record<string, number>) { Object.assign(this, l); } }
class GPUAdapterInfo {
  vendor: string; architecture: string; device: string; description: string; subgroupMinSize = 4; subgroupMaxSize = 128; isFallbackAdapter: boolean;
  constructor(i: any) { this.vendor = i.vendor; this.architecture = i.architecture; this.device = i.device; this.description = i.description; this.isFallbackAdapter = !!i.isFallbackAdapter; }
}

export class GPUDevice extends EventTarget {
  /** Present only when the host enabled hardware ray queries. */
  declare readonly createRayScene?: () => GPURayScene;
  /** With ray queries: the hybrid's per-triangle hit records packed natively (webgpu/src/ray/pack.rs). */
  declare readonly hitRecords?: { normals: Function; colors: Function; uv: Function };
  /** Where the host has the program's files on a drive: reads and unpacks parts of them into buffers, off this thread. */
  declare readonly streaming?: GPUStreaming;
  readonly features: GPUSupportedFeatures;
  readonly limits: GPUSupportedLimits;
  readonly adapterInfo: GPUAdapterInfo;
  readonly queue = new GPUQueue();
  readonly lost: Promise<GPUDeviceLostInfo>;
  label = "";
  /** @internal */ _lost!: (i: GPUDeviceLostInfo) => void;
  /** @internal */ _onerror: any = null;
  /** @internal */ constructor(features: GPUSupportedFeatures, limits: GPUSupportedLimits, info: GPUAdapterInfo) {
    super();
    this.features = features; this.limits = limits; this.adapterInfo = info;
    if (N.createRayScene) this.createRayScene = () => new GPURayScene();
    if (N.hitNormals) this.hitRecords = { normals: N.hitNormals, colors: N.hitColors, uv: N.hitUV };
    if (N.streamOpen) this.streaming = new GPUStreaming();
    this.lost = new Promise((r) => (this._lost = r));
    devices.add(this);
  }
  get onuncapturederror() { return this._onerror; }
  set onuncapturederror(f: any) {
    if (this._onerror) this.removeEventListener("uncapturederror", this._onerror);
    this._onerror = typeof f === "function" ? f : null;
    if (this._onerror) this.addEventListener("uncapturederror", this._onerror);
  }
  destroy() {
    if (!devices.has(this)) return;
    devices.delete(this);
    this._lost(new GPUDeviceLostInfo("destroyed", "device.destroy() was called"));
  }
  createBuffer(desc: any) {
    const d = { size: Number(desc.size) || 0, usage: desc.usage >>> 0, mappedAtCreation: !!desc.mappedAtCreation, label: desc.label };
    let id: number;
    try { id = N.createBuffer(d.size, d.usage, d.mappedAtCreation, desc.label ?? null); } catch (e) { rethrow(e); }
    return new GPUBuffer(id, d);
  }
  createTexture(desc: any) {
    let id: number;
    try { id = N.createTexture(toJSON(desc)); } catch (e) { throw new TypeError(String((e as any)?.message ?? e)); }
    return new GPUTexture(id, desc);
  }
  createSampler(desc?: any) { return new GPUSampler(this._create("createSampler", desc), desc?.label); }
  createBindGroupLayout(desc: any) { return new GPUBindGroupLayout(this._create("createBindGroupLayout", desc), desc.label); }
  createPipelineLayout(desc: any) { return new GPUPipelineLayout(this._create("createPipelineLayout", desc), desc.label); }
  /** The resource of an entry can also be a list of views or of samplers, for a `binding_array` in WGSL. */
  createBindGroup(desc: any) {
    const refs: GPUObjectBase[] = [];
    const group = new GPUBindGroup(this._create("createBindGroup", desc, refs), desc.label);
    if (group._id) dependencies.set(group, refs);
    return group;
  }
  createShaderModule(desc: any) { return new GPUShaderModule(N.createShaderModule(String(desc.code ?? ""), desc.label ?? null), desc.label); }
  createRenderPipeline(desc: any) { return new GPURenderPipeline(this._create("createRenderPipeline", desc), desc.label); }
  createComputePipeline(desc: any) { return new GPUComputePipeline(this._create("createComputePipeline", desc), desc.label); }
  createRenderPipelineAsync(desc: any) { return this._async(desc, GPURenderPipeline); }
  createComputePipelineAsync(desc: any) { return this._async(desc, GPUComputePipeline); }
  createCommandEncoder(desc?: any) { return new GPUCommandEncoder(desc); }
  createRenderBundleEncoder(desc: any) {
    if (!desc?.colorFormats?.[Symbol.iterator]) throw new TypeError("colorFormats is required");
    const id = this._create("createRenderBundleEncoder", {
      label: desc.label, colorFormats: Array.from(desc.colorFormats), depthStencilFormat: desc.depthStencilFormat,
      sampleCount: desc.sampleCount, depthReadOnly: desc.depthReadOnly, stencilReadOnly: desc.stencilReadOnly,
    });
    return new GPURenderBundleEncoder(id, desc.label);
  }
  createQuerySet(desc: any) {
    let id: number;
    try { id = N.createQuerySet(desc.type, desc.count >>> 0); } catch (e) { rethrow(e); }
    return new GPUQuerySet(id, desc);
  }
  importExternalTexture(_d: any): any { throw domError("importExternalTexture is not supported", "NotSupportedError"); }
  pushErrorScope(filter: string) {
    if (wbOps) flushWriteBatch();
    try { N.pushErrorScope(filter); } catch (e) { rethrow(e); }
    wbErrorScopeDepth++;
  }
  popErrorScope(): Promise<GPUError | null> {
    if (wbOps) flushWriteBatch();
    let r: any;
    try { r = N.popErrorScope(); } catch (e) { return Promise.reject(domError(String((e as any).message).replace(/^OperationError: /, ""), "OperationError")); }
    if (wbErrorScopeDepth > 0) wbErrorScopeDepth--;
    const outcome = (error: ScopeError) => error && new ERROR_KINDS[error[0]](error[1]);
    // A number stands for a scope with pipelines that are still compiling.
    if (typeof r === "number") return new Promise(resolve => wait(r, error => resolve(outcome(error as ScopeError))));
    return Promise.resolve(outcome(r));
  }
  /** @internal */ _create(fn: string, desc: any, refs?: GPUObjectBase[]): number {
    try { return N[fn](toJSON(desc, refs)); } catch (e) { throw new TypeError(String((e as any)?.message ?? e)); }
  }
  /** @internal */ async _async(desc: any, C: any) {
    const label = desc?.label;
    let request: number | PipelineResult;
    try {
      request = N.queuePipeline(toJSON(desc), C === GPUComputePipeline ? 1 : 0);
    } catch (e) {
      throw new TypeError(String((e as Error)?.message ?? e));
    }
    return new C(await compilationResult(request), label);
  }
}

export class GPUAdapter {
  readonly features: GPUSupportedFeatures;
  readonly limits: GPUSupportedLimits;
  readonly info: GPUAdapterInfo;
  readonly isFallbackAdapter: boolean;
  /** @internal */ constructor(info: any) {
    this.features = new GPUSupportedFeatures(info.features);
    this.limits = new GPUSupportedLimits(info.limits);
    this.info = new GPUAdapterInfo(info.info);
    this.isFallbackAdapter = this.info.isFallbackAdapter;
  }
  requestAdapterInfo() { return Promise.resolve(this.info); }
  requestDevice(desc?: any): Promise<GPUDevice> {
    for (const f of desc?.requiredFeatures ?? []) {
      if (!this.features.has(f)) return Promise.reject(new TypeError(`requestDevice: feature '${f}' is not supported`));
    }
    const req = desc?.requiredLimits ?? {};
    for (const k of Object.keys(req)) {
      if (req[k] === undefined) continue;
      if (!(k in this.limits)) return Promise.reject(domError(`requestDevice: unknown limit '${k}'`, "OperationError"));
      const better = /^min/.test(k) ? req[k] >= this.limits[k] : req[k] <= this.limits[k];
      if (!better) return Promise.reject(domError(`requestDevice: limit ${k}=${req[k]} exceeds the adapter's ${this.limits[k]}`, "OperationError"));
    }
    return Promise.resolve(new GPUDevice(this.features, this.limits, this.info));
  }
}

export class GPU {
  readonly wgslLanguageFeatures = new Set<string>();
  requestAdapter(_opts?: any): Promise<GPUAdapter | null> {
    const info = N.info();
    return Promise.resolve(info ? new GPUAdapter(JSON.parse(info)) : null);
  }
  getPreferredCanvasFormat() { return N.preferredFormat(); }
}

// -------------------------------------------------------------------------------------- canvas

const canvasRegistry = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>((id) => { try { if (wbOps) flushWriteBatch(); N.canvasRelease(id); } catch { /* */ } }) : null;

export class GPUCanvasContext {
  readonly canvas: any;
  /** @internal */ _cid: number;
  /** @internal */ _config: any = null;
  /** @internal */ _tex: GPUTexture | null = null;
  /** @internal */ constructor(canvas: any, cid: number, track = true) {
    this.canvas = canvas; this._cid = cid;
    if (track && canvasRegistry) canvasRegistry.register(this, cid);
  }
  configure(config: any) {
    if (!config?.device) throw new TypeError("configure: device is required");
    if (wbOps) flushWriteBatch();
    const usage = config.usage ?? GPUTextureUsage.RENDER_ATTACHMENT;
    try { N.canvasConfigure(this._cid, String(config.format), usage, config.alphaMode === "premultiplied", JSON.stringify(config.viewFormats ?? [])); } catch (e) { rethrow(e); }
    this._config = { ...config, usage, alphaMode: config.alphaMode ?? "opaque", viewFormats: config.viewFormats ?? [] };
    this._tex = null;
  }
  unconfigure() { if (wbOps) flushWriteBatch(); N.canvasUnconfigure(this._cid); this._config = null; this._tex = null; }
  getConfiguration() { return this._config ? { ...this._config } : null; }
  getCurrentTexture(): GPUTexture {
    if (!this._config) throw domError("getCurrentTexture: the context is not configured", "InvalidStateError");
    let id: number;
    try { id = N.canvasTexture(this._cid); } catch (e) { rethrow(e); }
    if (!id) throw domError("getCurrentTexture: canvas texture unavailable", "InvalidStateError");
    if (this._tex && this._tex._id === id) return this._tex;
    const c = this._config;
    this._tex = new GPUTexture(id, { size: [this.canvas.width >>> 0, this.canvas.height >>> 0, 1], format: c.format, usage: c.usage, label: "canvas" }, false);
    this._tex._used = true; // it is cleared before its first use
    return this._tex;
  }
  /** @internal canvas.toDataURL / drawImage / texImage2D of this canvas */
  _readPixelsForExport() {
    if (wbOps) flushWriteBatch();
    const r = N.canvasRead(this._cid);
    return r ? { width: r[0], height: r[1], data: r[2] } : null;
  }
}

/** The window canvas: renders into the host's frame texture (webgpu `set_window_target`). */
export class WindowGpuCanvas extends EventTarget implements CanvasHost {
  id = "";
  private windowSurface: boolean;
  private _contextType?: string;
  private attributes = new Map<string, string>();
  /** @internal */ _onResize: CanvasHost["_onResize"] = null;
  /** @internal */ _setSurface() {}
  style: Record<string, string> = {};
  /** @internal */ _cid = 0;
  /** @internal */ _w = -1;
  /** @internal */ _h = -1;
  /** @internal */ _ctx: GPUCanvasContext | null = null;
  /** @internal */ _context: any = null;
  /** Document-created canvases start detached. A renderer can adopt one
   * before it gets a context, leaving scratch canvases independent. */
  constructor(windowSurface = true) {
    super();
    this.windowSurface = windowSurface;
    if (!windowSurface) { this._w = 300; this._h = 150; }
  }
  /** @internal */ _attachWindow() {
    if (this.windowSurface) return;
    if (this._context) throw new Error("Cannot present a canvas that already has an offscreen context");
    this.windowSurface = true;
    if (wbOps) flushWriteBatch();
    N.canvasResize(this._id(), this._w, this._h);
  }
  private resize() {
    if (this.windowSurface) {
      if (wbOps) flushWriteBatch();
      N.canvasResize(this._id(), this._w, this._h);
    } else this._onResize?.(this._w, this._h);
  }
  /** @internal */ _id() {
    if (!this._cid) this._cid = N.windowCanvas();
    return this._cid;
  }
  /** @internal */ _init() {
    if (this._w >= 0) return;
    const i = N.windowInfo();
    const dpr = g.devicePixelRatio || 1;
    this._w = i[0] || Math.round((g.innerWidth || 300) * dpr);
    this._h = i[1] || Math.round((g.innerHeight || 150) * dpr);
    if (wbOps) flushWriteBatch();
    N.canvasResize(this._id(), this._w, this._h);
  }
  get width() { this._init(); return this._w; }
  set width(v: number) { this._init(); this._w = Math.max(0, v >>> 0); this.resize(); }
  get height() { this._init(); return this._h; }
  set height(v: number) { this._init(); this._h = Math.max(0, v >>> 0); this.resize(); }
  get clientWidth() { if (!this.windowSurface) return this.width; const i = N.windowInfo(); return i[2] || g.innerWidth || this.width / (g.devicePixelRatio || 1); }
  get clientHeight() { if (!this.windowSurface) return this.height; const i = N.windowInfo(); return i[3] || g.innerHeight || this.height / (g.devicePixelRatio || 1); }
  get offsetWidth() { return this.clientWidth; }
  get offsetHeight() { return this.clientHeight; }
  get isConnected() { return this.windowSurface; }
  getBoundingClientRect() {
    const w = this.clientWidth, h = this.clientHeight;
    return { x: 0, y: 0, left: 0, top: 0, width: w, height: h, right: w, bottom: h, toJSON() { return this; } };
  }
  getContext(type: string, attrs?: unknown) {
    if (!this.windowSurface) {
      if (this._context) return this._contextType === type ? this._context : null;
      const factory = surfaces.contextFactories.get(type);
      if (!factory) return null;
      this._contextType = type;
      return this._context = factory(this, attrs);
    }
    if (type !== "webgpu") return null;
    if (!this._ctx) { this._init(); this._ctx = new GPUCanvasContext(this, this._id(), false); this._context = this._ctx; }
    return this._ctx;
  }
  get ownerDocument() { return g.document; }
  getRootNode() { return this.ownerDocument; }
  override _eventParent() { return g.document instanceof EventTarget ? g.document : null; }
  setAttribute(name: string, value: string) {
    if (name === "id") this.id = String(value);
    else this.attributes.set(name, String(value));
  }
  getAttribute(name: string) { return name === "id" ? this.id || null : this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { if (name === "id") this.id = ""; else this.attributes.delete(name); }
  hasAttribute(name: string) { return this.getAttribute(name) !== null; }
  focus() {}
  private captured = new Set<number>();
  setPointerCapture(pointerId: number) { this.captured.add(pointerId); }
  hasPointerCapture(pointerId: number) { return this.captured.has(pointerId); }
  releasePointerCapture(pointerId: number) { this.captured.delete(pointerId); }
  toDataURL(type?: string, quality?: number) { return surfaces.toDataURL ? surfaces.toDataURL(this as any, type, quality) : "data:,"; }
}

// -------------------------------------------------------------------------------------- installation

export function installWebGPU() {
  N = g.__native?.gpu;
  if (!N) return;
  hasSubmitOne = typeof N.submitOne === "function";
  hasWriteBuffers = typeof N.writeBuffers === "function";
  hasWriteBuffersSubmitOne = typeof N.writeBuffersSubmitOne === "function";
  hasCreateDefaultView = typeof N.createDefaultView === "function";
  wbOps = 0; wbBytes = 0; wbErrorScopeDepth = 0; wbMicrotaskScheduled = false;
  // The host can signal a ready queue callback before the next timer fires.
  // Keep the timer for compilation and runtimes without a wake hook.
  if (g.__rt) {
    g.__rt.gpu = () => {
      if (pollTimer !== undefined) g.clearTimeout(pollTimer);
      pollTick();
    };
    g.__rt.flushGpu = flushWriteBatch;
  }
  // (A driver that does not tell has no number.)
  if (N.memoryAvailable?.() != null) installThreeRTCapabilities().addMemorySource({ features: ["available-gpu"], availableGpu: () => N.memoryAvailable() });
  if (N.streamOpen) installThreeRTCapabilities().setStreamingFeatures(["direct"]);
  if (N.raster === 1) Object.defineProperty(GPURenderPassEncoder.prototype, "_raster", {value: raster, configurable: true});
  else if (GPURenderPassEncoder.prototype._raster === raster) delete GPURenderPassEncoder.prototype._raster;
  N.reportError ??= (_k: number, m: string) => console.warn("[webgpu]", m);
  const gpu = new GPU();
  Object.assign(g, {
    GPU, GPUAdapter, GPUDevice, GPUQueue, GPUBuffer, GPUTexture, GPUTextureView, GPUSampler, GPUBindGroupLayout, GPUBindGroup,
    GPUPipelineLayout, GPUShaderModule, GPURenderPipeline, GPUComputePipeline, GPUQuerySet, GPUCommandEncoder, GPUCommandBuffer,
    GPURenderPassEncoder, GPUComputePassEncoder, GPURenderBundleEncoder, GPURenderBundle, GPUCanvasContext, GPUExternalTexture,
    GPUError, GPUValidationError, GPUOutOfMemoryError, GPUInternalError, GPUPipelineError, GPUUncapturedErrorEvent, GPUDeviceLostInfo,
    GPUCompilationInfo, GPUCompilationMessage, GPUSupportedFeatures, GPUSupportedLimits, GPUAdapterInfo,
    GPUBufferUsage, GPUTextureUsage, GPUMapMode, GPUShaderStage, GPUColorWrite,
  });
  if (!g.navigator) g.navigator = {};
  try { Object.defineProperty(g.navigator, "gpu", { value: gpu, configurable: true, enumerable: true }); } catch { g.navigator.gpu = gpu; }

  surfaces.contextFactories.set("webgpu", (canvas: CanvasHost) => {
    if (canvas._context instanceof GPUCanvasContext) return canvas._context;
    const ctx = new GPUCanvasContext(canvas, N.canvasCreate(canvas.width >>> 0, canvas.height >>> 0));
    canvas._onResize = (w, h) => { if (wbOps) flushWriteBatch(); N.canvasResize(ctx._cid, w >>> 0, h >>> 0); };
    return ctx;
  });
  // toDataURL of a WebGPU canvas goes through `_readPixelsForExport` (runtime/js/canvas2d.ts)

  const windowCanvas = new WindowGpuCanvas();
  g.__threertGpuCanvas = windowCanvas;
  g.__pocketGpuCanvas = windowCanvas;
}
