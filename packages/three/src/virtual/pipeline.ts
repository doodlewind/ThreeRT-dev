// Draws virtual meshes with three.js r188's meshlet pipeline: its GPU culling, two-phase occlusion and error-based choice
// of clusters, over clusters that were made offline and arrive while the camera moves.
//
// The addon builds the clusters of a mesh itself, on the main thread, and only ever adds them to its tables. Three things
// are different here. A virtual mesh brings its clusters. Their vertices are read from a pool of fixed size. And the
// tables take and return ranges, so that refining a mesh is an upload of that mesh, never a rebuild of all of them.
import * as THREE from "three/webgpu";
import { varying, vec3, vec4 } from "three/tsl";
import * as addon from "three/addons/pipelines/MeshletDrawingPipeline.js";
import { MeshletDrawingPipeline, type MeshletDrawingPipelineParameters } from "three/addons/pipelines/MeshletDrawingPipeline.js";
import { cameFrom, cameFromInWorld } from "../came-from.ts";
import { EMPTY, runsOf, type CopyShelf, type ShelfGeometry, type VirtualCopies } from "./batch.ts";
import { BUCKETS, bucketOf } from "./buckets.ts";
import { drawnCorners, drawnInstance, drawnTriangle } from "./drawn.ts";
import { isVirtual, type Resident } from "./geometry.ts";
import { Ranges, type VirtualPool } from "./pool.ts";

// The parts of the addon that this file relies on. They are private there: a new three.js needs a look at each of them,
// and test/virtual-pipeline.test.ts fails when one is gone.
type Clusters = Resident | { virtual?: undefined; chunkCount: number };
type Capacity = { batches: number; objects: number; data: number; queue: number; clusters: number; visibility: number; visibilityFits: boolean; required?: { visibility: number; queue: number }; chunks: number; geometries: number };
type Slots = [from: number, to: number][];
type Batch = {
  capacity: number; added: boolean; index: number; objectOffset: number;
  clusters: Clusters; maxChunks: number; maxPairChunks: number; farMaterial: THREE.Material | null; queueBudget: number; queueCapacity: number; queueOffset: number;
  /** What was last written of each object: where its slots begin, how many there are, and with which row. */
  geometryStates: { slot: number; count: number; value: number }[];
  objectStates: { object: THREE.Mesh | null; slot: number; count: number; version: number; level: object | null; matrix: Float64Array; instanceMatrix: THREE.InstancedBufferAttribute | null; attributes: THREE.BufferAttribute[] }[];
  instanceDataStride: number; instanceLocalArray: Float32Array; instanceDataArray: Float32Array; instanceAttribute: THREE.BufferAttribute; instanceLayout: { local: number; data: number };
  writeGeometries(objects: THREE.Mesh[], rows: number[]): void;
  write(objects: THREE.Mesh[], levels: (object | null)[] | null): { transform: Slots; object: Slots };
};
type Entry = {
  clusters: Clusters; objects: THREE.Mesh[]; objectClusters: Clusters[]; count: number; instanced: boolean;
  queueBudget: number; queueMeasured: boolean; maxChunks: number; batch: Batch | null;
  material: THREE.Material; receiveShadow: boolean; instanceColor: boolean; maxPairChunks: number; farMaterial: THREE.Material | null;
};
type Culling = {
  capacity: Capacity; chunkEnd: number; geometryEnd: number; queueEnd: number; tableBits: Uint32Array;
  /** Gives a batch its ranges, or `false` if there is no room. */
  add(batch: Batch): boolean;
  geometryIndices: WeakMap<object, number>;
  addGeometry(clusters: Clusters, triangleBase: number): number;
  getGeometry(clusters: Clusters): number;
  resize(capacity: Capacity): void;
  /** The rows of the meshes, one after the other. The sixth word of a row is the first triangle of its mesh. */
  geometryArray: Float32Array;
  geometryBits: Uint32Array;
  chunkAttribute: THREE.BufferAttribute;
  recordArray: Uint32Array;
  recordAttribute: THREE.BufferAttribute;
  attributes: THREE.BufferAttribute[];
  visibilityAttribute: THREE.BufferAttribute | null;
  queueAttribute: THREE.BufferAttribute | null;
  bufferNodes: [{ value: object; bufferCount: number }, string][];
};
type Base = {
  renderer: THREE.WebGPURenderer | null;
  _geometryPool: object;
  _records: Set<WeakRef<{ culling: Culling | null }>>;
  _hasClusters(geometry: THREE.BufferGeometry, group: object | null): boolean;
  _getClusters(geometry: THREE.BufferGeometry, group?: object | null, prepare?: boolean): Clusters | null;
  _isSupportedMaterial(material: THREE.Material): boolean;
  _usesDither(entry: Entry): boolean;
  _getCullingCapacity(entries: Entry[], capacities: number[], occlusion: boolean, shadow: boolean, budget?: number): Capacity;
  _addGeometries(culling: Culling, entries: Entry[]): boolean;
  _usesDepthPrepass(): boolean;
  _isMeshlet(object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material, group: object | null): boolean;
  createBatch(entry: Entry, capacity: number, view: object | null, culling: Culling): Batch;
};
const QUEUE = 1 << 16, UNMEASURED = 1 << 20, ROOM = 1.06;
const { getQueueCapacity } = addon as unknown as { getQueueCapacity(objects: number, clusters: number, budget?: number): number };
/** The largest queue of one draw, as the addon has it. */
const MOST = 1 << 22;
/** Room for the clusters of one draw that a view sees at once: some for each object, or `budget` once more than that have
 *  been counted. The addon has room for 64 of the largest mesh. That is right for copies of one mesh, but in a draw of
 *  many meshes the largest is there once: a city's queues took a quarter of a gigabyte. */
const queueOf = ({ clusters, queueBudget }: Pick<Entry, "clusters" | "queueBudget">, objects: number, most: number) =>
  clusters.virtual ? Math.min(objects * most, MOST, Math.max(objects * 4, queueBudget, QUEUE)) : getQueueCapacity(objects, most, queueBudget);
/** The buffers of a culling that only the GPU writes: their field in its capacity, and numbers for each place. */
const OWN = [["visibilityAttribute", "visibility", 1], ["queueAttribute", "queue", 4]] as const;
/** Gives a culling another capacity. The queue and the visibility are most of its memory, and only the GPU writes them: as
 *  long as what is asked for fits into those there are, they stay. New ones would stand beside the old ones until the GPU is
 *  done with these. */
export function resizeKeeping(culling: Pick<Culling, "capacity" | "attributes" | "visibilityAttribute" | "queueAttribute" | "bufferNodes">, capacity: Capacity, resize: (capacity: Capacity) => void) {
  const kept = OWN.flatMap(([key, field, size]) => {
    // A buffer capped at the binding limit may have no spare room at all.
    const a = culling[key], needed = capacity.required?.[field] ?? capacity[field];
    return a && needed * size <= a.array.length ? [{ key, field, a, room: culling.capacity[field] }] : [];
  });
  culling.attributes = culling.attributes.filter(a => !kept.some(k => k.a === a));
  const next = { ...capacity }; for (const k of kept) next[k.field] = 1;
  resize(next);
  for (const { key, field, a, room } of kept) {
    culling.attributes[culling.attributes.indexOf(culling[key]!)] = a;
    culling[key] = a; next[field] = room;
    for (const [node, name] of culling.bufferNodes) if (name === key) { node.value = a; node.bufferCount = a.count; }
  }
}

const Meshlets = MeshletDrawingPipeline as unknown as new (options?: MeshletDrawingPipelineParameters) => THREE.StandardDrawingPipeline & Base;
/** The members above, for the test. */
export const relied = ["_geometryPool", "_records", "_hasClusters", "_getClusters", "_usesDither", "_getCullingCapacity", "_addGeometries", "_isMeshlet", "_isSupportedMaterial", "createBatch"] as const;
/** Those of its batches. */
export const reliedOfBatch = ["createPulledContext", "writeGeometries", "write", "relocate"] as const;

/** Poses that lead into each other. Each is a mesh of its own, whose vertices say in an attribute how they came there
 *  from the pose before; what is drawn lies between the two. `material.userData.threeRTMorph` returns two offsets from a
 *  vertex, in the space of the mesh: to where it is now, and to where it was in the last frame, for the motion of the
 *  picture. `read` gives an attribute of the vertex, or of the part. The offsets are to be small against the clusters,
 *  whose bounds stay those of the pose. */
export type Morph = (read: (name: string) => THREE.Node<"vec4">) => { now: THREE.Node<"vec3">; before: THREE.Node<"vec3"> };
type Element = (at: unknown) => THREE.Node<"vec4">;
type Matrices = { element(at: unknown): THREE.Node<"mat4"> };
type Source = { triangle: THREE.Node<"uint">; corner: THREE.Node<"uint">; instance: THREE.Node<"uint"> };
type Shared = { material: THREE.Material; clusters: Resident; position(vertex: unknown): THREE.Node<"vec3">; attribute(name: string, vertex: unknown): THREE.Node<"vec4">; hasAttribute(name: string): boolean; indexBuffer: { element: Element }; instanceData: { element: Element }; instanced: boolean; instanceWorld: Matrices; objectWorld: Matrices; instanceLocal: Matrices };
type Pulled = { context: { value: { overrideNodes: Map<THREE.Node, unknown> } } };
const morphOf = (material: THREE.Material) => material.userData?.threeRTMorph as Morph | undefined;
const tells = (material: THREE.Material) => !!material.userData?.threeRTDrawn;

/** The declarations of the addon leave this class out. */
export const { MeshletBatch } = addon as unknown as { MeshletBatch: { prototype: Record<string, unknown> } };
const Meshes = MeshletBatch as unknown as new (...args: unknown[]) => Batch & { instanceDataStride: number; createPulledContext(source: Source, shared: Shared, transition?: unknown): Pulled };
class OwnBatch extends Meshes {
  override createPulledContext(source: Source, shared: Shared, transition: unknown = null) {
    const morph = morphOf(shared.material), own: [THREE.Node, unknown][] = [];
    let pulled: Pulled;
    if (morph) {
      const { instancedAttributes } = shared.clusters, vertex = shared.indexBuffer.element(source.triangle.mul(3).add(source.corner));
      const { now, before } = morph(name => {
        const i = instancedAttributes.findIndex(a => a.name === name);
        return i < 0 ? shared.attribute(name, vertex) : shared.instanceData.element(source.instance.mul(this.instanceDataStride).add(1 + i));
      });
      pulled = super.createPulledContext(source, { ...shared, position: at => shared.position(at).add(now) }, transition);
      const came = before.sub(now), turned = shared.instanced ? shared.instanceLocal.element(source.instance).mul(vec4(came, 0)) : vec4(came, 0), world = (shared.instanced ? shared.objectWorld : shared.instanceWorld).element(source.instance).mul(turned);
      own.push([cameFrom, varying(came)], [cameFromInWorld, varying(world.xyz)]);
    } else pulled = super.createPulledContext(source, shared, transition);
    if (tells(shared.material)) own.push([drawnTriangle, varying(source.triangle)], [drawnInstance, varying(source.instance)], [drawnCorners, varying(vec3(source.corner.equal(0).toFloat(), source.corner.equal(1).toFloat(), source.corner.equal(2).toFloat()))]);
    for (const [node, value] of own) pulled.context.value.overrideNodes.set(node, () => value);
    return pulled;
  }
}

/** Work items that the queue of a draw has at first, 16 bytes each. A queue that overflows grows for the next frame. */

/** Up to where a batch has read what was written on the shelves of copies, and the row that each mesh of them had then. */
type Read = Map<CopyShelf, { changes: number; rows?: number[] }>;
const countOf = (o: THREE.Mesh) => (o as THREE.InstancedMesh).isInstancedMesh ? (o as THREE.InstancedMesh).count : 1;
const copiesOf = (o: THREE.Mesh) => (o.geometry as ShelfGeometry).resident?.copies;
/** What the record of a slot says: its batch, and the row of its mesh. */
const valueOf = (batch: Batch, row: number) => (batch.index | (row << 16)) >>> 0;

// The addon looks at all instances of an object when one of them has changed. Of copies it is known which have. What is
// written here it finds as it should be, and goes on; whatever else may have changed about an object is left to it.
function writeCopies(batch: Batch, objects: THREE.Mesh[], read: Read): Slots {
  const { instanceLocalArray: local, instanceDataArray: data, instanceDataStride: stride, instanceAttribute, instanceLayout } = batch, written: Slots = [];
  let first = 0;
  for (const [k, o] of objects.entries()) {
    const shelf = copiesOf(o), mesh = o as THREE.InstancedMesh, count = countOf(o), base = first, state = batch.objectStates[k], before = shelf && read.get(shelf);
    first += count;
    if (!shelf || !before || state?.object !== o || state.slot !== base || state.count !== count || state.level || state.instanceMatrix !== mesh.instanceMatrix || state.matrix.some((v, i) => v !== mesh.matrixWorld.elements[i])) continue;
    const values = (mesh.geometry as unknown as { resident: Resident }).resident.instancedAttributes.map(({ name }) => mesh.geometry.getAttribute(name) as THREE.BufferAttribute);
    const slots = values.length === state.attributes.length && values.every((a, i) => a === state.attributes[i]) ? shelf.since(before.changes) : undefined;
    if (!slots) continue;
    const from = mesh.instanceMatrix.array;
    for (const slot of slots) {
      const at = (base + slot) * 16, own = slot * 16;
      for (let j = 0; j < 16; j++) local[at + j] = from[own + j];
      for (const [a, { array, itemSize }] of values.entries()) for (let c = 0; c < itemSize; c++) data[((base + slot) * stride + 1 + a) * 4 + c] = array[slot * itemSize + c];
    }
    for (const [a, b] of runsOf(slots)) {
      written.push([base + a, base + b]);
      instanceAttribute.addUpdateRange(instanceLayout.local + (base + a) * 16, (b - a) * 16);
      instanceAttribute.addUpdateRange(instanceLayout.data + (base + a) * stride * 4, (b - a) * stride * 4);
      instanceAttribute.needsUpdate = true;
    }
    state.version = values.reduce((n, a) => n + a.version, mesh.instanceMatrix.version);
  }
  return written;
}
type Tables = { chunks: Ranges; rows: Ranges; taken: Map<Resident, { row: number; chunk: number }> };

/** Instances of meshes that a material is to be drawn on at once, all of those of a size together: up to `clusters`
 *  clusters in all their levels of detail, one of the sizes of a `VirtualBatch`, and one that `sizeOf` gives for instanced meshes. */
export type Room = (clusters: number) => number | undefined;

export type VirtualPipelineOptions = MeshletDrawingPipelineParameters & {
  /** Meshes that can be resident at once. */
  meshes?: number;
  /** Only prebuilt virtual meshes use this pipeline. Ordinary meshes retain
   * their regular draws instead of triggering cluster generation on a client. */
  prebuiltOnly?: boolean;
};

export class VirtualGeometryPipeline extends Meshlets {
  /** Error in pixels that may be seen. It may change from frame to frame. */
  declare lodThreshold: number;
  private readonly store: VirtualPool;
  private readonly meshes: number;
  readonly prebuiltOnly: boolean;
  private readonly tables = new WeakMap<Culling, Tables>();

  constructor(pool: VirtualPool, { meshes = 8192, prebuiltOnly = false, ...options }: VirtualPipelineOptions = {}) {
    super({ dag: true, ...options });
    this.prebuiltOnly = prebuiltOnly;
    this.store = pool;
    this.meshes = meshes;
  }

  /** Whether the clusters of a virtual mesh are drawn. Of one that the addon does not take, as with a flat material or
   *  turned inside out by its matrix, three.js draws the proxy. */
  drawsClusters(mesh: THREE.Mesh) {
    return isVirtual(mesh.geometry) && !!mesh.geometry.resident && !Array.isArray(mesh.material) && mesh.matrixWorld.determinant() > 0 && this._isSupportedMaterial(mesh.material);
  }

  override _hasClusters(geometry: THREE.BufferGeometry, group: object | null) {
    return isVirtual(geometry) ? !!geometry.resident : this.prebuiltOnly || super._hasClusters(geometry, group);
  }
  override _getClusters(geometry: THREE.BufferGeometry, group?: object | null, prepare?: boolean) {
    return isVirtual(geometry) ? (geometry.resident ?? null) : this.prebuiltOnly ? null : super._getClusters(geometry, group, prepare);
  }
  // The addon makes the clusters of an ordinary mesh when it first comes into the picture, some milliseconds for each
  // thousand triangles. Large flat ones that a page adds on the way do without.
  override _isMeshlet(object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material, group: object | null) {
    return (isVirtual(geometry) || (!this.prebuiltOnly && object.userData.threeRTMeshlets !== false)) && super._isMeshlet(object, geometry, material, group);
  }
  // The error of the clusters keeps a change of detail under a pixel. Nothing fades.
  override _usesDither(entry: Entry) { return !entry.clusters.virtual && super._usesDither(entry); }

  private warned = false;
  /** A draw is made once, with room for what may come: making it again compiles its material. An application that knows
   *  how many instances it will draw at once says so in `material.userData.threeRTRoom`. */
  private room(entry: Entry, capacity: number) {
    if (!entry.clusters.virtual) return capacity;
    const [, usual] = BUCKETS[bucketOf(entry.clusters.maxChunks)], own = (entry.objects[0]?.material as THREE.Material | undefined)?.userData?.threeRTRoom as Room | undefined;
    return Math.max(entry.count, own?.(entry.clusters.maxChunks) ?? Math.max(capacity, usual));
  }

  override _getCullingCapacity(entries: Entry[], capacities: number[], occlusion: boolean, shadow: boolean, budget = 0) {
    let virtual = false;
    for (const e of entries) {
      if (!e.clusters.virtual) continue;
      virtual = true;
      // The addon would shrink these to what the first frame drew.
      e.queueMeasured = true;
      if (e.queueBudget === UNMEASURED) e.queueBudget = QUEUE;
    }
    const rooms = capacities.map((c, i) => this.room(entries[i], c));
    const capacity = super._getCullingCapacity(entries, rooms, occlusion, shadow, budget);
    if (virtual) {
      if (occlusion && !capacity.visibilityFits && !this.warned) { this.warned = true; console.warn(`Virtual geometry: the draws have room for more clusters (${(capacity.visibility / 2 ** 20 * 4).toFixed(0)} MB for what was seen of them) than one buffer holds. Nothing hidden is culled. See userData.threeRTRoom.`); }
      // A quarter more than there are clusters: meshes come and go, and what is free lies in pieces. New tables cost a long frame.
      capacity.chunks += Math.ceil(this.store.clusters.size * 1.25);
      capacity.geometries = Math.min(capacity.geometries + this.meshes, 65535);
      // The addon grows the buffers by half, then clamps them to the device's binding limit.
      // Apply our smaller margin to the actual draws. Scaling down the clamped result can
      // leave too few visibility words for even the first frame.
      let visibility = 0, queue = 0;
      for (const [i, e] of entries.entries()) {
        const chunks = Math.max(e.maxChunks, e.batch?.maxChunks ?? 0);
        if (occlusion) visibility += rooms[i] * chunks;
        queue += queueOf(e, rooms[i], Math.max(chunks, e.maxPairChunks, e.batch?.maxPairChunks ?? 0)) * (e.farMaterial && !shadow ? 2 : 1);
      }
      capacity.required = { visibility, queue };
      capacity.visibility = Math.min(Math.ceil(visibility * ROOM), capacity.visibility);
      capacity.queue = Math.min(Math.ceil(queue * ROOM), capacity.queue);
    }
    return capacity;
  }

  override createBatch(entry: Entry, capacity: number, view: object | null, culling: Culling) {
    if (!entry.clusters.virtual) return super.createBatch(entry, capacity, view, culling);
    const own = this._geometryPool;
    this._geometryPool = this.store;
    try {
      const batch = this.makeBatch(entry, this.room(entry, capacity), view, culling), { writeGeometries, write } = batch, rowsRead: Read = new Map(), placesRead: Read = new Map();
      let last: THREE.Mesh[] = [];
      batch.writeGeometries = (objects, rows) => {
        // Where the addon writes an object anew, all its slots have the row of an empty one.
        let slot = 0;
        const kept = objects.map((o, i) => {
          const s = batch.geometryStates[i], count = countOf(o), same = !!s && last[i] === o && s.slot === slot && s.count === count && s.value === valueOf(batch, rows[i]);
          slot += count;
          return same;
        });
        last = [...objects];
        writeGeometries.call(batch, objects, rows);
        this.writeParts(batch, objects, culling, kept, rowsRead);
      };
      batch.write = (objects, levels) => {
        const transform = levels?.some(l => l) ? [] : writeCopies(batch, objects, placesRead), rest = write.call(batch, objects, levels);
        for (const o of objects) { const shelf = copiesOf(o); if (shelf) placesRead.set(shelf, { changes: shelf.changes }); }
        return { transform: [...transform, ...rest.transform], object: rest.object };
      };
      return batch;
    } finally { this._geometryPool = own; }
  }

  private makeBatch(entry: Entry, capacity: number, view: object | null, culling: Culling): Batch {
    if (!morphOf(entry.material) && !tells(entry.material)) return super.createBatch(entry, capacity, view, culling);
    return new OwnBatch(entry.clusters, entry.material, entry.receiveShadow, capacity, this.renderer, culling, {
      depthPrepass: this._usesDepthPrepass(), instanced: entry.instanced, instanceColor: entry.instanceColor, queueBudget: entry.queueBudget,
      maxChunks: entry.maxChunks, maxPairChunks: entry.maxPairChunks, pool: this._geometryPool, view,
    });
  }

  // The addon writes one geometry for all instances of an object. Those of a shelf each have their own.
  private writeParts(batch: Batch, objects: THREE.Mesh[], culling: Culling, kept: boolean[], read: Read) {
    const { recordArray: records, recordAttribute: attribute } = culling, empty = culling.getGeometry(EMPTY), changed: number[] = [];
    const rowOf = (g?: { resident?: Resident }) => g?.resident ? culling.getGeometry(g.resident) : empty;
    let first = batch.objectOffset;
    const put = (slot: number, row: number) => { const value = valueOf(batch, row), at = slot * 4 + 3; if (records[at] !== value) { records[at] = value; changed.push(slot); } };
    for (const [k, o] of objects.entries()) {
      const count = countOf(o), shelf = copiesOf(o), parts = (o.geometry as ShelfGeometry).resident?.parts;
      if (parts) for (let i = 0; i < count; i++) { const part = parts[i]; put(first + i, part?.visible ? rowOf(part.geometry) : empty); }
      if (shelf) {
        const before = read.get(shelf), fresh = before && kept[k] ? shelf.since(before.changes) : undefined, rows = before?.rows ?? [], start = changed.length;
        const rowAt = (slot: number) => { const kind = shelf.of[slot]; return kind ? rows[kind.id] : empty; };
        // Hundreds of kinds, and in most frames each is what it was.
        for (let i = 0; i < shelf.kinds.length; i++) {
          const kind = shelf.kinds[i], row = rowOf(kind.geometry);
          if (rows[i] === row) continue;
          rows[i] = row;
          if (fresh) for (const slot of kind.slots) put(first + slot, row);
        }
        if (!fresh) for (let i = 0; i < count; i++) put(first + i, rowAt(i));
        else {
          for (const slot of fresh) put(first + slot, rowAt(slot));
          // The copies of a kind lie in no order.
          if (changed.length > start) { const own = Int32Array.from(changed.splice(start)).sort(); for (const slot of own) changed.push(slot); }
        }
        read.set(shelf, { changes: shelf.changes, rows });
      }
      first += count;
    }
    for (const [from, to] of runsOf(changed)) { attribute.addUpdateRange(from * 4, (to - from) * 4); attribute.needsUpdate = true; }
  }

  override _addGeometries(culling: Culling, entries: Entry[]) {
    const regular: Entry[] = [], known = (c: Resident) => culling.getGeometry(c) !== -1 || culling.addGeometry(c, c.triangleBase) !== -1;
    if (!this.tables.has(culling)) this.manage(culling);
    for (const e of entries) {
      if (!e.clusters.virtual) { regular.push(e); continue; }
      for (const c of e.objectClusters as NonNullable<ShelfGeometry["resident"]>[]) {
        if (!c.parts && !c.copies) { if (!known(c)) return false; continue; }
        // A shelf has no clusters of its own. Its row is that of an empty slot.
        if (!known(EMPTY)) return false;
        culling.geometryIndices.set(c, culling.getGeometry(EMPTY));
        for (const part of c.parts ?? []) if (part?.visible && part.geometry.resident && !known(part.geometry.resident)) return false;
        for (const { geometry } of c.copies?.kinds ?? []) if (geometry.resident && !known(geometry.resident)) return false;
      }
    }
    return super._addGeometries(culling, regular);
  }

  // The addon appends to the tables of a culling. Point its ends at a free range for the time of the call.
  private manage(culling: Culling) {
    const fresh = (): Tables => ({ chunks: new Ranges(culling.capacity.chunks), rows: new Ranges(culling.capacity.geometries), taken: new Map() });
    this.tables.set(culling, fresh());
    const add = culling.addGeometry, resize = culling.resize, addBatch = culling.add;
    culling.add = batch => {
      if (!batch.clusters.virtual) return addBatch.call(culling, batch);
      const { capacity } = culling, room = capacity.queue, own = queueOf(batch, batch.capacity, batch.maxPairChunks), end = culling.queueEnd + own * (batch.farMaterial ? 2 : 1);
      if (end > room) return false;
      capacity.queue = Infinity;
      const added = addBatch.call(culling, batch);
      capacity.queue = room;
      if (!added) return false;
      // The fourth word of its row, of four times four.
      culling.tableBits[batch.index * 16 + 3] = batch.queueCapacity = own;
      culling.queueEnd = end;
      return true;
    };
    culling.addGeometry = (clusters, triangleBase) => {
      const known = culling.geometryIndices.get(clusters);
      if (known !== undefined) return known;
      const t = this.tables.get(culling)!;
      const row = t.rows.take(1), chunk = row < 0 ? -1 : t.chunks.take(clusters.chunkCount);
      if (chunk < 0) { if (row >= 0) t.rows.give(row, 1); return -1; }
      culling.geometryEnd = row;
      culling.chunkEnd = chunk;
      const index = add.call(culling, clusters, triangleBase);
      if (clusters.virtual) t.taken.set(clusters, { row, chunk });
      return index;
    };
    culling.resize = capacity => { resizeKeeping(culling, capacity, c => resize.call(culling, c)); this.tables.set(culling, fresh()); };
  }

  /** Tells the tables that the triangles of a mesh lie at another place of the pool. */
  moved(resident: Resident) {
    for (const ref of this._records) {
      const culling = ref.deref()?.culling, row = culling?.geometryIndices.get(resident);
      if (!culling || row === undefined) continue;
      const { geometryArray, geometryBits, chunkAttribute } = culling, at = row * geometryArray.length / culling.capacity.geometries + 5;
      geometryBits[at] = resident.triangleBase;
      chunkAttribute.addUpdateRange(geometryArray.byteOffset / 4 + at, 1);
      chunkAttribute.needsUpdate = true;
    }
  }
  /** Forgets clusters that are not drawn any more. Their ranges are free for the next mesh. */
  release(resident: Resident) {
    for (const ref of this._records) {
      const culling = ref.deref()?.culling, t = culling && this.tables.get(culling), at = t?.taken.get(resident);
      if (!culling || !t || !at) continue;
      t.taken.delete(resident);
      t.rows.give(at.row, 1);
      t.chunks.give(at.chunk, resident.chunkCount);
      culling.geometryIndices.delete(resident);
    }
  }
}
