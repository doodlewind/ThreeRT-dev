import * as THREE from "three/webgpu";
import type { NativeWorld } from "../../three-compat.ts";

// Must stay in sync with `webgpu/src/world.rs`.
export const WORLD_SYNC_STRIDE = 26;
export const SYNC_FORCE_ALL = 1 << 0;
export const SYNC_RESET_HISTORY = 1 << 1;
export const SYNC_WORLD_UNCHANGED = 1 << 2;
export const SYNC_HAS_COLORS = 1 << 3;
// Paired with world.rs. The count comes back with flags.
export const SYNC_RAY_BATCH = 1 << 4;
export const SYNC_PLACE = 1 << 5;
export const SYNC_POSES = 1 << 6;
export const RAY_BATCH_STOPPED = 1 << 27;
export const RAY_BATCH_PLACED = 1 << 28;
export const RAY_BATCH_READY = 1 << 29;
export const RAY_BATCH_MOVED = 1 << 30;
const ENTRIES = (1 << 21) - 1;
export const DIRTY_VALID = 1 << 0;
export const DIRTY_MOVED = 1 << 1;
export const DIRTY_STOPPED = 1 << 2;
export const DIRTY_COLOR = 1 << 3;
export const DIRTY_TRANSFORM = 1 << 4;

type NativeHandle = {
  world: NativeWorld;
  primId: number;
  meshId: number;
  matId: number;
  count: number;
  layers: number;
  seen: number;
  committed: boolean;
  pendingSlots?: Int32Array;
};

function releaseNative(handles: Set<NativeHandle>, h: NativeHandle) {
  if (!handles.delete(h)) return;
  if (h.primId) h.world.removePrimitive(h.primId);
  if (h.meshId) h.world.removeMesh(h.meshId);
  if (h.matId) h.world.removeMaterial(h.matId);
}

// Only ordinary CPU-backed Three instances can be compared by their arrays.
// A custom getter may synthesize a different pose or color on every call.
function comparable(mesh: THREE.InstancedMesh) {
  const { count, instanceMatrix: m, instanceColor: c } = mesh;
  const plain = (a: THREE.InstancedBufferAttribute, width: number) =>
    a.array instanceof Float32Array && a.array.buffer instanceof ArrayBuffer &&
    a.itemSize === width && a.array.length >= count * width && !a.normalized;
  const p = THREE.BufferAttribute.prototype;
  return Number.isSafeInteger(count) && count > 0 && count <= (1 << 20) &&
    mesh.getMatrixAt === THREE.InstancedMesh.prototype.getMatrixAt && plain(m, 16) &&
    (!c || (plain(c, 3) && c.getX === p.getX && c.getY === p.getY && c.getZ === p.getZ));
}

// -1 means a non-invertible transform. It must stay absent until edited.
// A changed instance takes the normal path, including native slot allocation.
export const CHANGED = -2;

class Batch {
  slots: Int32Array;
  singularCount = 0;
  private count = 0;
  private local?: Uint32Array;
  private colors?: Uint32Array;
  private localView?: Uint32Array;
  private colorView?: Uint32Array;
  private readonly world = new THREE.Matrix4();
  /** The matrices' version of the last frame. */
  private revision = -1;
  /** Nothing has changed since the last frame. Only known of copies that no ray meets. */
  steady = false;
  private present?: number[];
  native?: NativeHandle;
  private bindings?: {
    world?: NativeWorld;
    mask: number; geometry: THREE.BufferGeometry; sections?: Uint32Array;
    positions: GPUBuffer | null; position: THREE.BufferAttribute; pv: number; vertices: number;
    indices: GPUBuffer | null; index: THREE.BufferAttribute | null; iv?: number; elements?: number; width?: number;
    material: THREE.Mesh["material"]; version?: number; history?: object;
    matrix?: THREE.InstancedBufferAttribute; color?: THREE.InstancedBufferAttribute | null;
  };
  private groups?: { material: THREE.Material; version: number; track: object }[];
  rayHighest?: number;
  private surface?: Float32Array;
  frame = -1;

  constructor(count: number, instanced: boolean, useNative = false) {
    this.slots = new Int32Array(count);
    this.slots.fill(CHANGED);
    if (instanced && !useNative) this.local = new Uint32Array(count * 16);
  }

  ensureCapacity(minCount: number, maxCount: number, instanced: boolean, useNative: boolean) {
    if (this.slots.length >= minCount) {
      if (instanced && !useNative && (!this.local || this.local.length < this.slots.length * 16)) {
        this.local = new Uint32Array(this.slots.length * 16);
        this.colors = undefined;
      }
      return;
    }
    const grown = Math.max(minCount, Math.min(maxCount, this.slots.length * 2));
    const slots = new Int32Array(grown);
    slots.fill(CHANGED);
    slots.set(this.slots);
    this.slots = slots;
    if (instanced && !useNative) {
      const local = new Uint32Array(grown * 16);
      if (this.local) local.set(this.local);
      this.local = local;
      if (this.colors) {
        const colors = new Uint32Array(grown * 3);
        colors.set(this.colors);
        this.colors = colors;
      }
    }
  }

  setSlot(index: number, value: number) {
    const prev = this.slots[index];
    if (value !== prev) this.native!.pendingSlots = this.slots;
    if (prev === -1 && value !== -1) this.singularCount--;
    else if (prev !== -1 && value === -1) this.singularCount++;
    this.slots[index] = value;
  }

  // A raster upload can consume updateRanges before us. Compare exact words,
  // including unannounced writes, without materializing Matrix4s or hashing.
  private diff(a: THREE.InstancedBufferAttribute, previous: Uint32Array, count: number, reuse: boolean, color: boolean) {
    const width = a.itemSize;
    const len = count * width;
    const src = a.array;
    let now = color ? this.colorView : this.localView;
    if (!now || now.buffer !== src.buffer || now.byteOffset !== src.byteOffset || now.length !== len) {
      now = new Uint32Array(src.buffer, src.byteOffset, len);
      if (color) this.colorView = now;
      else this.localView = now;
    }
    if (!reuse) { previous.set(now); return; }
    const slots = this.slots;
    if (width === 16) {
      for (let i = 0; i < len; i++) {
        const v = now[i];
        if (previous[i] !== v) {
          previous[i] = v;
          slots[i >>> 4] = CHANGED;
        }
      }
    } else {
      for (let inst = 0, off = 0; inst < count; inst++, off += width) {
        let dirty = false;
        for (let k = 0; k < width; k++) {
          const v = now[off + k];
          if (previous[off + k] !== v) {
            previous[off + k] = v;
            dirty = true;
          }
        }
        if (dirty) slots[inst] = CHANGED;
      }
    }
  }

  // Copies that only the camera sees are drawn from what was uploaded, so an
  // unannounced write changes nothing. A pool of a hundred thousand places
  // costs nothing while none of them changes, and else what was announced.
  private follow(a: THREE.InstancedBufferAttribute, count: number) {
    const known = this.revision;
    this.revision = a.version;
    if (a.version === known) { this.steady = true; return; }
    this.present = undefined;
    // Ranges tell of one write. Were there more, some may have been consumed.
    if (a.version !== known + 1 || !a.updateRanges.length) { this.diff(a, this.local!, count, true, false); return; }
    const src = a.array, previous = this.local!, { slots } = this;
    let now = this.localView;
    if (!now || now.buffer !== src.buffer || now.byteOffset !== src.byteOffset || now.length !== count * 16)
      now = this.localView = new Uint32Array(src.buffer, src.byteOffset, count * 16);
    for (const range of a.updateRanges) {
      const end = Math.min(count * 16, range.start + range.count);
      for (let i = range.start; i < end; i++) {
        if (previous[i] === now[i]) continue;
        previous[i] = now[i];
        slots[i >>> 4] = CHANGED;
      }
    }
  }
  /** Where copies stand, as pairs of the first and the one after the last. Of a steady batch. */
  runs(): readonly number[] {
    if (this.present) return this.present;
    const { slots, count } = this, out: number[] = this.present = [];
    for (let i = 0; i < count; i++) {
      if (slots[i] < 0) continue;
      let end = i + 1;
      while (end < count && slots[end] >= 0) end++;
      out.push(i, end);
      i = end;
    }
    return out;
  }

  // Geometry groups share one slot, but each receiving material has its
  // own motion identity. Detect in-place edits to a material array.
  private sameGroups(groups?: ReadonlyMap<THREE.Material, object>) {
    if (!groups?.size && !this.groups?.length) return true;
    const records = this.groups ??= [];
    let i = 0, same = records.length === (groups?.size ?? 0);
    if (groups) for (const [material, track] of groups) {
      const prev = records[i];
      if (!prev || prev.material !== material || prev.version !== material.version || prev.track !== track) {
        records[i] = { material, version: material.version, track };
        same = false;
      }
      i++;
    }
    records.length = i;
    return same;
  }

  begin(mesh: THREE.Mesh, continuous: boolean, geometry: THREE.BufferGeometry, positions: GPUBuffer | null,
      indices: GPUBuffer | null, mask: number, history?: object, sections?: Uint32Array,
      groups?: ReadonlyMap<THREE.Material,object>) {
    const instances = mesh instanceof THREE.InstancedMesh ? mesh : undefined;
    const p = geometry.getAttribute("position") as THREE.BufferAttribute;
    const idx = geometry.index;
    const material = mesh.material;
    const version = Array.isArray(material) ? undefined : material.version;
    const b = this.bindings;
    // Do not rebuild a dependency list for a moving object. Attribute or
    // buffer replacement must invalidate even at the same revision.
    const bound = !!b && !b.world && b.mask === mask && b.geometry === geometry && b.sections === sections &&
      b.positions === positions && b.position === p && b.pv === p.version && b.vertices === p.count &&
      b.indices === indices && b.index === idx && b.iv === idx?.version && b.elements === idx?.count &&
      b.width === idx?.array.BYTES_PER_ELEMENT && b.material === material && b.version === version &&
      b.history === history && b.matrix === instances?.instanceMatrix && b.color === instances?.instanceColor;
    if (!bound) this.bindings = {
      mask, geometry, sections, positions, position: p, pv: p.version, vertices: p.count,
      indices, index: idx, iv: idx?.version, elements: idx?.count, width: idx?.array.BYTES_PER_ELEMENT,
      material, version, history, matrix: instances?.instanceMatrix, color: instances?.instanceColor,
    };
    const reuse = this.sameGroups(groups) && continuous && bound && this.world.equals(mesh.matrixWorld);
    if (!reuse) this.world.copy(mesh.matrixWorld);
    if (!instances) {
      if (!reuse) this.slots[0] = CHANGED;
      return;
    }
    // A pool can grow or shrink without touching the surviving prefix. Tail
    // slots may have been freed and assigned to a different mesh in between.
    const same = reuse && this.count === mesh.count;
    this.steady = false;
    this.slots.fill(CHANGED, reuse ? this.count : 0, mesh.count);
    this.count = mesh.count;
    this.singularCount = 0;
    if (same && !instances.instanceColor) this.follow(instances.instanceMatrix, mesh.count);
    else {
      this.revision = instances.instanceMatrix.version;
      this.present = undefined;
      this.diff(instances.instanceMatrix, this.local!, mesh.count, reuse, false);
    }
    if (instances.instanceColor) {
      this.colors ??= new Uint32Array(this.slots.length * 3);
      this.diff(instances.instanceColor, this.colors, mesh.count, reuse, true);
    } else this.colors = this.colorView = undefined;
  }

  syncNative(
    mesh: THREE.InstancedMesh,
    continuous: boolean,
    geometry: THREE.BufferGeometry,
    positions: GPUBuffer,
    indices: GPUBuffer | null,
    mask: number,
    pv: number,
    iv: number,
    world: NativeWorld,
    handles: Set<NativeHandle>,
    frame: number,
    worldMatF64: Float64Array,
    outU32: Uint32Array,
    history?: object,
    sections?: Uint32Array,
    groups?: ReadonlyMap<THREE.Material, object>,
    reshaped = false,
    poses = false
  ): Pick<NativeSyncResult, "dirty" | "placed"> | undefined {
    const p = geometry.getAttribute("position") as THREE.BufferAttribute;
    const idx = geometry.index;
    const material = mesh.material;
    const version = Array.isArray(material) ? undefined : material.version;
    const b = this.bindings;
    const meshSame = !!b && b.world === world && b.geometry === geometry && b.positions === positions && b.position === p &&
      b.pv === pv && b.vertices === p.count && b.indices === indices && b.index === idx &&
      b.iv === idx?.version && b.elements === idx?.count && b.width === idx?.array.BYTES_PER_ELEMENT;
    const matSame = !!b && b.world === world && b.material === material && b.version === version;
    // What rays meet, and how it looks.
    const met = meshSame && b!.mask === mask && b!.sections === sections && b!.matrix === mesh.instanceMatrix;
    const bound = met && matSame && b!.history === history && b!.color === mesh.instanceColor;
    if (!bound) {
      this.bindings = {
        world, mask, geometry, sections, positions, position: p, pv, vertices: p.count,
        indices, index: idx, iv: idx?.version, elements: idx?.count, width: idx?.array.BYTES_PER_ELEMENT,
        material, version, history, matrix: mesh.instanceMatrix, color: mesh.instanceColor,
      };
    }
    const groupsSame = this.sameGroups(groups);
    // The native pose belongs to the instance, shared by all material groups.
    // Republish changed bindings but let MotionTable validate each group's history.
    const poseContinuous = continuous && b?.world === world;
    const reuse = groupsSame && continuous && bound;

    let h = this.native;
    if (!h || h.world !== world || !handles.has(h)) {
      // An owner change is speculative too. Keep the old handle alive
      // until the build succeeds, even if this new sync falls back to TS.
      h = { world, primId: 0, meshId: 0, matId: 0, count: 0, layers: 0, seen: -1, committed: false };
      this.native = h;
      handles.add(h);
    }
    if (!h.meshId || !meshSame) {
      const id = world.upsertMesh(h.meshId, positions, pv, p.count, indices, iv, idx?.count ?? 0, idx?.array.BYTES_PER_ELEMENT ?? 0);
      if (!id) return;
      h.meshId = id;
    }
    if (!h.matId || !matSame) {
      const id = world.upsertMaterial(h.matId, 1, version ?? 0, 0);
      if (!id) return;
      h.matId = id;
    }
    const layers = mesh.layers.mask >>> 0;
    if (!h.primId || !bound || h.count !== mesh.count || h.layers !== layers) {
      const id = world.upsertPrimitive(h.primId, mesh.id, 1, layers, mask, h.meshId, h.matId, mesh.count);
      if (!id) return;
      h.primId = id;
      h.count = mesh.count;
      h.layers = layers;
    }

    const worldSame = reuse && this.world.equals(mesh.matrixWorld);
    if (!worldSame) this.world.copy(mesh.matrixWorld);
    const elems = mesh.matrixWorld.elements;
    for (let k = 0; k < 16; k++) worldMatF64[k] = elems[k];

    // The ray scene still has all of the copies that were there in the last frame.
    const kept = continuous && met && h.committed && !h.pendingSlots && !reshaped && world.holds(h.primId, this.slots);
    const before = this.count, places = kept && world.places;
    const direct = kept && !places && reuse && mesh.count === before;
    // No slot transfer on ordinary movement, stops or tint changes. Keep
    // the array local until the matching build actually succeeds.
    if (!(places || direct) || mesh.count !== before) h.pendingSlots = this.slots;
    if (!reuse && !places) {
      this.slots.fill(CHANGED, 0, mesh.count);
      this.singularCount = 0;
    } else if (mesh.count > before) {
      this.slots.fill(CHANGED, before, mesh.count);
    } else if (mesh.count < before && this.singularCount > 0) {
      let sc = 0;
      for (let i = 0; i < mesh.count; i++) if (this.slots[i] === -1) sc++;
      this.singularCount = sc;
    }
    this.count = mesh.count;

    let syncFlags = 0;
    if (!reuse) syncFlags |= SYNC_FORCE_ALL;
    if (!poseContinuous) syncFlags |= SYNC_RESET_HISTORY;
    if (worldSame) syncFlags |= SYNC_WORLD_UNCHANGED;
    const colAttr = mesh.instanceColor;
    if (colAttr) syncFlags |= SYNC_HAS_COLORS;
    this.rayHighest = undefined;
    // Copies that only move go to the native scene without their geometry.
    if (places) syncFlags |= poses ? SYNC_PLACE | SYNC_POSES : SYNC_PLACE;
    else if (direct) syncFlags |= SYNC_RAY_BATCH;
    const dirty = world.syncInstanced(
      h.primId,
      syncFlags,
      worldMatF64,
      mesh.instanceMatrix.array as Float32Array,
      colAttr ? (colAttr.array as Float32Array) : null,
      mesh.count,
      outU32
    );
    if (dirty === 0xffff_ffff) {
      this.bindings = undefined;
      this.count = 0;
      return;
    }
    h.seen = frame;
    if (dirty & RAY_BATCH_READY) this.rayHighest = world.retainBatch(h.primId, this.slots, (dirty & RAY_BATCH_MOVED) !== 0);
    return {
      dirty: dirty & ENTRIES,
      placed: dirty & RAY_BATCH_PLACED ? {
        id: h.primId, moved: (dirty & RAY_BATCH_MOVED) !== 0, stopped: (dirty & RAY_BATCH_STOPPED) !== 0,
        relook: !reuse, gone: this.slots.subarray(mesh.count, Math.max(before, mesh.count)),
      } : undefined,
    };
  }

  // Material fields, texture indices, and triangle/UV offsets can all change
  // independently of transforms. The hit row is shared before per-instance tint.
  sameSurface(row: Float32Array) {
    const prev = this.surface;
    const len = row.length;
    if (prev) {
      let i = 0;
      while (i < len && row[i] === prev[i]) i++;
      if (i === len) return true;
    }
    (this.surface ??= new Float32Array(len)).set(row);
    return false;
  }
}

export interface NativeSyncResult {
  world: NativeWorld;
  batch: Batch;
  dirty: number;
  outU32: Uint32Array;
  outF32: Float32Array;
  /** The GPU places the copies. The stream has only those that come or go or have another colour, and of a call with
   * `poses` those that move. */
  placed?: {
    /** The batch as the host knows it. */
    id: number;
    moved: boolean;
    stopped: boolean;
    /** The script has other data for all of the copies. */
    relook: boolean;
    /** The slots of copies after the last one. */
    gone: Int32Array;
  };
}

/** Owned by one hybrid pass. Snapshots from an abandoned gather, an invisible
 * batch or a failed submission must never authorize reusing a native slot. */
export class InstanceTracker {
  private batches = new WeakMap<THREE.Mesh, Batch>();
  private readonly nativeHandles = new Set<NativeHandle>();
  private readonly worldMatF64 = new Float64Array(new ArrayBuffer(16 * Float64Array.BYTES_PER_ELEMENT));
  private outCap = 0;
  private outU32 = new Uint32Array(0);
  private outF32 = new Float32Array(0);
  private committed = -1;

  private ensureOut(count: number) {
    if (count <= this.outCap) return;
    let cap = Math.max(64, this.outCap);
    while (cap < count) cap *= 2;
    const buf = new ArrayBuffer(cap * WORLD_SYNC_STRIDE * 4);
    this.outU32 = new Uint32Array(buf);
    this.outF32 = new Float32Array(buf);
    this.outCap = cap;
  }

  /** Without positions the mesh has no ray instances, and a slot only says that a copy is still what it was. */
  begin(mesh: THREE.Mesh, frame: number, geometry: THREE.BufferGeometry, positions: GPUBuffer | null,
      indices: GPUBuffer | null, mask: number, history?: object, sections?: Uint32Array,
      groups?: ReadonlyMap<THREE.Material,object>) {
    const instances = mesh instanceof THREE.InstancedMesh ? mesh : undefined;
    if (instances ? !comparable(instances) : mesh.count !== 1) return;
    const p = geometry.getAttribute("position") as THREE.BufferAttribute;
    const idx = geometry.index;
    if (p.usage === THREE.DynamicDrawUsage || idx?.usage === THREE.DynamicDrawUsage) return;
    let batch = this.batches.get(mesh);
    if (!batch) {
      batch = new Batch(mesh.count, !!instances, false);
      this.batches.set(mesh, batch);
    } else {
      batch.ensureCapacity(mesh.count, instances?.instanceMatrix.count ?? 1, !!instances, false);
    }
    batch.begin(mesh, this.committed === frame - 1 && batch.frame === frame - 1,
      geometry, positions, indices, mask, history, sections, groups);
    batch.frame = frame;
    return batch;
  }

  syncNative(
    mesh: THREE.InstancedMesh,
    frame: number,
    geometry: THREE.BufferGeometry,
    positions: GPUBuffer,
    indices: GPUBuffer | null,
    mask: number,
    pv: number,
    iv: number,
    world: NativeWorld,
    history?: object,
    sections?: Uint32Array,
    groups?: ReadonlyMap<THREE.Material, object>,
    reshaped = false,
    poses = false
  ): NativeSyncResult | undefined {
    if (!comparable(mesh) || mesh.morphTexture) return;
    const p = geometry.getAttribute("position") as THREE.BufferAttribute;
    const idx = geometry.index;
    if (p.usage === THREE.DynamicDrawUsage || idx?.usage === THREE.DynamicDrawUsage) return;
    let batch = this.batches.get(mesh);
    if (!batch) {
      // The host knows the array of the slots, and copies can come without another one.
      batch = new Batch(mesh.instanceMatrix.count, true, true);
      this.batches.set(mesh, batch);
    } else {
      batch.ensureCapacity(mesh.count, mesh.instanceMatrix.count, true, true);
    }
    this.ensureOut(mesh.count);
    const continuous = this.committed === frame - 1 && batch.frame === frame - 1;
    const synced = batch.syncNative(
      mesh,
      continuous,
      geometry,
      positions,
      indices,
      mask,
      pv,
      iv,
      world,
      this.nativeHandles,
      frame,
      this.worldMatF64,
      this.outU32,
      history,
      sections,
      groups,
      reshaped,
      poses
    );
    if (!synced) return;
    batch.frame = frame;
    return { world, batch, ...synced, outU32: this.outU32, outF32: this.outF32 };
  }

  /** Before a mesh is synchronized: where its copies stood in the last frame, as far as the host knows. */
  poses(mesh: THREE.Mesh, frame: number, out: Float32Array) {
    const batch = this.batches.get(mesh), h = batch?.native;
    if (h?.committed && this.nativeHandles.has(h) && this.follows(frame) && batch!.frame === frame - 1) h.world.poses(h.primId, out);
  }

  // The TLAS is authoritative. Only successfully synchronized batches
  // belong to its retained subset, regardless of JS reachability.
  commit(frame: number, world?: NativeWorld) {
    world?.commitFrame();
    this.committed = frame;
    for (const h of this.nativeHandles) {
      if (h.seen !== frame) {
        releaseNative(this.nativeHandles, h);
        continue;
      }
      if (h.pendingSlots && this.committed === frame) {
        let bound = false;
        try {
          bound = h.world.bindSlots(h.primId, h.pendingSlots, h.count);
        } finally {
          if (!bound) {
            // The TLAS is live. Discard the entire delta before releasing
            // this handle so its surviving slots cannot appear as removals.
            // The next gather republishes every batch, including unchanged ones.
            this.invalidate();
            h.world.discardBindings();
            releaseNative(this.nativeHandles, h);
          }
        }
        if (!bound) continue;
      }
      h.pendingSlots = undefined;
      h.committed = true;
    }
    return this.committed === frame;
  }

  invalidate() { this.committed = -1; }

  /** Whether the rays and the history of the frame before this one can be carried on. */
  follows(frame: number) { return this.committed === frame - 1; }

  abort() {
    this.invalidate();
    for (const h of this.nativeHandles) {
      h.pendingSlots = undefined;
      if (!h.committed) releaseNative(this.nativeHandles, h);
    }
  }

  clear() {
    for (const h of this.nativeHandles) releaseNative(this.nativeHandles, h);
    this.batches = new WeakMap();
    this.committed = -1;
  }
}
