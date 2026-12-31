// Many virtual meshes of one material, each at a place of its own, drawn as a handful of objects. A streamed world has
// thousands of them, and all that a renderer does for each object in each frame, in script, would be done for things that
// never move. Like a THREE.BatchedMesh, whose parts have geometries of their own.
import * as THREE from "three/webgpu";
import type { VirtualGeometry, Resident } from "./geometry.ts";
import { BUCKETS, bucketOf } from "./buckets.ts";
import { CHUNK_FLOATS } from "./format.ts";
import type { Room } from "./pipeline.ts";
import { virtualLayout } from "./pool.ts";

/** What stands in a slot where nothing is to be drawn: a point far under the ground, which every view culls. */
export const EMPTY = { virtual: true, chunkCount: 1, chunkArray: new Float32Array(CHUNK_FLOATS), triangleBase: 0, lodOffsetValues: [new THREE.Vector4()], lodCount: 1, maxChunks: 1, boundingSphere: new THREE.Sphere(new THREE.Vector3(0, -1e9, 0), 0) } as unknown as Resident;

/** A mesh of a batch. It has a place there from the time it is added, and is drawn while it is visible and on the GPU. */
export class VirtualPart {
  /** Set with `batch.show`. */
  geometry: VirtualGeometry;
  readonly matrixWorld: THREE.Matrix4;
  readonly batch: VirtualBatch;
  visible = false;
  /** @internal */ slot = -1;
  /** @internal */ shelf?: PartShelf;
  constructor(batch: VirtualBatch, geometry: VirtualGeometry, matrix: THREE.Matrix4) { this.batch = batch; this.geometry = geometry; this.matrixWorld = matrix.clone(); }
}

/** The geometry of a shelf: nothing by itself, and to the pipeline what is on the shelf. */
export class ShelfGeometry extends THREE.BufferGeometry {
  readonly isVirtualGeometry = true;
  resident?: Resident & { parts?: readonly (VirtualPart | undefined)[]; copies?: CopyShelf };
}

/** What is of about one size: one draw. Each keeps its slot for life, so that nothing seems to move when others go. The
 *  slots without anything are drawn as nothing: were there more of them for each part that comes, the rows of all objects
 *  behind would move up. */
abstract class Shelf {
  readonly mesh: THREE.InstancedMesh<ShelfGeometry>;
  /** Clusters that its largest mesh may have. */ protected readonly most: number;
  protected readonly owner: VirtualBatch;

  constructor(owner: VirtualBatch, capacity: number, most: number) {
    this.most = most;
    this.owner = owner;
    const g = new ShelfGeometry();
    for (const [name, size] of Object.entries(owner.instanced)) g.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size));
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(6), 2));
    // The node compiler inspects the shelf before the meshlet pipeline binds the pool.
    for (const [name, { itemSize }] of virtualLayout) {
      if (!g.hasAttribute(name)) g.setAttribute(name, new THREE.BufferAttribute(new Uint8Array(3 * itemSize), itemSize, true));
    }
    g.setIndex([0, 1, 2]);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
    this.mesh = new THREE.InstancedMesh(g, owner.material, capacity);
    this.mesh.visible = this.mesh.frustumCulled = this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = owner.castShadow;
    this.mesh.receiveShadow = owner.receiveShadow;
    Object.assign(this.mesh.userData, owner.userData);
    owner.add(this.mesh);
  }
  /** Places for twice as many. */
  protected grow() {
    const { mesh } = this, next = new THREE.InstancedBufferAttribute(new Float32Array(mesh.instanceMatrix.array.length * 2), 16);
    next.array.set(mesh.instanceMatrix.array);
    mesh.instanceMatrix = next;
    for (const [name, size] of Object.entries(this.owner.instanced)) {
      const wide = new THREE.InstancedBufferAttribute(new Float32Array(next.count * size), size);
      wide.array.set(mesh.geometry.getAttribute(name).array);
      mesh.geometry.setAttribute(name, wide);
    }
  }
  protected abstract readonly holding: Pick<NonNullable<ShelfGeometry["resident"]>, "parts" | "copies">;
  /** From then on the pipeline takes the shelf for a mesh with clusters. It would forget the draw of one that was away for a
   *  while, and compile its material again, which takes some frames. */
  open() {
    if (this.mesh.visible) return;
    const { geometry } = this.mesh, sphere = EMPTY.boundingSphere, instanced = Object.entries(this.owner.instanced).map(([name, itemSize]) => ({ name, itemSize }));
    geometry.resident = {
      ...EMPTY, steps: 0, error: 0, vertices: [], clusterBase: 0, hierarchy: true, maxChunks: this.most, instancedAttributes: instanced, attributeLayout: virtualLayout,
      layoutKey: ["virtual", this.most, ...instanced.map(a => a.name + a.itemSize)].join(":"), geometry: geometry as unknown as VirtualGeometry, boundingSphere: sphere, boundingBox: new THREE.Box3(sphere.center, sphere.center), ...this.holding,
    };
    this.mesh.visible = true;
  }
}

/** Parts, each with a mesh of its own. */
class PartShelf extends Shelf {
  readonly parts: (VirtualPart | undefined)[] = [];
  private readonly free: number[] = [];

  take(part: VirtualPart) {
    const { mesh, parts } = this, slot = part.slot = this.free.pop() ?? parts.length;
    parts[slot] = part;
    part.shelf = this;
    if (slot >= mesh.instanceMatrix.count) { this.grow(); mesh.count = mesh.instanceMatrix.count; }
    mesh.setMatrixAt(slot, part.matrixWorld);
    mesh.instanceMatrix.needsUpdate = true;
  }
  holds(geometry: VirtualGeometry) { return geometry.record.steps.at(-1)!.clusters <= this.most; }
  give(part: VirtualPart) {
    this.parts[part.slot] = undefined;
    this.free.push(part.slot);
    part.slot = -1;
    part.shelf = undefined;
  }
  /** It is there as soon as there is something to draw. */
  update() { if (!this.mesh.visible && this.parts.some(p => p?.visible && p.geometry.resident)) this.open(); }
  protected get holding() { return { parts: this.parts }; }
}

/** Slots, in order, as runs [first, after the last]. What lies between two that are close goes along with them, and with
 *  many runs those further apart are close. */
export function runsOf(slots: ArrayLike<number>, gap = 16, most = 64): [from: number, to: number][] {
  for (;; gap *= 4) {
    const out: [number, number][] = [];
    for (let i = 0; i < slots.length; i++) {
      const at = slots[i], last = out[out.length - 1];
      if (last && at <= last[1] + gap) last[1] = at + 1; else out.push([at, at + 1]);
    }
    if (out.length <= most) return out;
  }
}

/** Changes that are remembered one by one. Whoever has missed more than these looks at all slots. */
const REMEMBERED = 2 ** 16;
/** Slots that are drawn from the start, or all if there are fewer. */
const OPENED = 1024;

/** Copies: a few meshes, each at thousands of places. Nobody goes through these from frame to frame: what is written is
 *  noted, and each of those who read it asks for what is new to it. */
export class CopyShelf extends Shelf {
  /** Of which mesh the copy in a slot is. */
  readonly of: (VirtualCopies | undefined)[] = [];
  readonly kinds: VirtualCopies[] = [];
  /** How many slots have been written, each time counted. */
  changes = 0;
  private readonly noted = new Int32Array(REMEMBERED);
  private announced = 0;
  private readonly free: number[] = [];
  /** Free from the next frame on. What stands in a slot in one frame and in the next is taken for the same thing on its way. */
  private readonly gone: number[] = [];
  /** Where a slot is in the list of its copies. */
  private readonly index: number[] = [];
  private asked?: { from: number; to: number; slots: Int32Array };

  constructor(owner: VirtualBatch, capacity: number, most: number) {
    super(owner, capacity, most);
    this.clear(0, capacity);
    this.mesh.count = Math.min(capacity, OPENED);
  }
  /** Nothing stands there: a point far under the ground. */
  private clear(from: number, to: number) {
    const m = this.mesh.instanceMatrix.array.fill(0, from * 16, to * 16);
    for (let i = from; i < to; i++) { m[i * 16 + 13] = -1e9; m[i * 16 + 15] = 1; }
  }
  private note(slot: number) { this.noted[this.changes++ % REMEMBERED] = slot; }

  get left() { return this.mesh.instanceMatrix.count - this.of.length + this.free.length + this.gone.length; }
  take(copies: VirtualCopies, elements: ArrayLike<number>, first: number) {
    const { mesh, of } = this;
    let slot = this.free.pop() ?? -1;
    if (slot < 0) {
      const all = mesh.instanceMatrix.count;
      // A larger draw is a new one, with its material to compile.
      if (of.length === all) slot = this.gone.pop() ?? -1;
      if (slot < 0) {
        slot = of.length;
        if (slot === all) { this.grow(); this.clear(all, all * 2); }
        if (slot >= mesh.count) mesh.count = Math.min(mesh.instanceMatrix.count, Math.max(slot + 1, Math.ceil(mesh.count * 1.5)));
      }
    }
    of[slot] = copies;
    this.index[slot] = copies.slots.push(slot) - 1;
    const { array } = mesh.instanceMatrix;
    for (let i = 0, at = slot * 16; i < 16; i++) array[at + i] = elements[first + i];
    this.note(slot);
    return slot;
  }
  give(copies: VirtualCopies, slot: number) {
    if (this.of[slot] !== copies) return;
    const last = copies.slots.pop()!;
    if (last !== slot) { copies.slots[this.index[slot]] = last; this.index[last] = this.index[slot]; }
    this.of[slot] = undefined;
    this.clear(slot, slot + 1);
    this.gone.push(slot);
    this.note(slot);
  }
  value(slot: number, name: string, values: ArrayLike<number>, first: number) {
    const a = this.mesh.geometry.getAttribute(name) as THREE.InstancedBufferAttribute, array = a.array as Float32Array, at = slot * a.itemSize;
    let changed = false;
    for (let i = 0; i < a.itemSize; i++) { const v = values[first + i]; if (array[at + i] !== Math.fround(v)) { array[at + i] = v; changed = true; } }
    // Most are set right after the copy was placed.
    if (changed && !(this.changes > this.announced && this.noted[(this.changes - 1) % REMEMBERED] === slot)) this.note(slot);
  }
  /** The slots written since there were `from` changes, each once and in order. Undefined where that is not known any more. */
  since(from: number): Int32Array | undefined {
    const to = this.changes, n = to - from;
    if (n > REMEMBERED) return undefined;
    if (this.asked?.from === from && this.asked.to === to) return this.asked.slots;
    const all = new Int32Array(n);
    for (let i = 0; i < n; i++) all[i] = this.noted[(from + i) % REMEMBERED];
    all.sort();
    let k = 0;
    for (let i = 0; i < n; i++) if (!i || all[i] !== all[i - 1]) all[k++] = all[i];
    this.asked = { from, to, slots: all.subarray(0, k) };
    return this.asked.slots;
  }
  /** One version for all that was written in a frame, and the ranges of it. */
  update() {
    if (this.changes === this.announced) return;
    const { mesh } = this, slots = this.since(this.announced), runs = slots && runsOf(slots);
    for (const a of [mesh.instanceMatrix, ...Object.keys(this.owner.instanced).map(name => mesh.geometry.getAttribute(name) as THREE.InstancedBufferAttribute)]) {
      a.clearUpdateRanges();
      for (const [from, to] of runs ?? []) a.addUpdateRange(from * a.itemSize, (to - from) * a.itemSize);
      a.needsUpdate = true;
    }
    this.announced = this.changes;
    // Taken from the end: in the order in which they lie.
    while (this.gone.length) this.free.push(this.gone.pop()!);
  }
  protected get holding(): { copies: CopyShelf } { return { copies: this }; }
}

/** One mesh at many places of a batch: the lamps of a city, its windows. They share their detail, so the store is told of
 *  them once, as of a mesh. A place costs something in the frame in which it is taken or left, and nothing from then on. */
export class VirtualCopies {
  readonly isVirtualCopies = true;
  readonly geometry: VirtualGeometry;
  readonly batch: VirtualBatch;
  /** Of all of them together. */
  readonly matrixWorld = new THREE.Matrix4();
  /** @internal */ readonly shelf: CopyShelf;
  /** @internal Its number among the kinds of the shelf. */ readonly id: number;
  /** The numbers of the copies there are, in no order. */
  readonly slots: number[] = [];
  /** @internal */
  constructor(batch: VirtualBatch, geometry: VirtualGeometry, shelf: CopyShelf) { this.batch = batch; this.geometry = geometry; this.shelf = shelf; this.id = shelf.kinds.push(this) - 1; }
  get count() { return this.slots.length; }
  /** How many more of this size, whatever their mesh, there are places for. */
  get left() { return this.shelf.left; }
  /** The matrices of all that share the draw, 16 numbers for each number of a copy. To read. */
  get matrices() { return this.shelf.mesh.instanceMatrix.array as Float32Array; }
  /** A copy more, by the elements of its matrix, which begin at `first`. Returns its number, which is another's once it is
   *  withdrawn. */
  place(elements: ArrayLike<number>, first = 0): number { return this.shelf.take(this, elements, first); }
  /** Sets the value of an attribute of `instanced` for one copy: as many numbers as it has, from `first` on. */
  value(copy: number, name: string, values: ArrayLike<number>, first = 0) { this.shelf.value(copy, name, values, first); }
  withdraw(copy: number) { this.shelf.give(this, copy); }
}

export class VirtualBatch extends THREE.Group {
  readonly material: THREE.Material;
  /** Attributes with a value for each part, by name, and how many numbers they have. */
  readonly instanced: Readonly<Record<string, number>>;
  private readonly shelves = new Map<number, PartShelf>();
  private readonly stores = new Map<number, CopyShelf>();
  private readonly sizes: readonly number[];

  /** The meshes that draw the parts have places for as many as `material.userData.threeRTRoom` says, see `Room`, and
   *  for twice as many whenever they run out. They take over `castShadow`, `receiveShadow` and `userData`.
   *
   *  `sizes`: up to how many clusters the meshes of each draw have, in place of the steps of `BUCKETS`. Each draw costs
   *  script in every pass of every frame, and a place in it four bytes for each cluster of the largest mesh. So where a few
   *  hundred parts are spread over ten sizes, three or four do. What is larger than the last has a size of `BUCKETS`. */
  constructor(material: THREE.Material, options: { castShadow?: boolean; receiveShadow?: boolean; userData?: Record<string, unknown>; instanced?: Record<string, number>; sizes?: readonly number[] } = {}) {
    super();
    this.material = material;
    this.sizes = options.sizes ?? [];
    this.instanced = options.instanced ?? {};
    this.castShadow = options.castShadow ?? true;
    this.receiveShadow = options.receiveShadow ?? true;
    Object.assign(this.userData, options.userData);
  }
  /** Draws nothing yet for meshes of so many clusters, in all their levels of detail. The first mesh of a size compiles the
   *  material for it, which takes some frames: better while the scene is loading than when that mesh comes into view. */
  warm(clusters: Iterable<number>) { for (const n of clusters) this.shelf(this.sizeFor(n)).open(); }
  /** The size of the draw that a mesh with so many clusters is part of: what `threeRTRoom` is asked for. */
  sizeFor(clusters: number) { return this.sizes.find(most => clusters <= most) ?? BUCKETS[bucketOf(clusters)][0]; }
  private room(size: number) { return (this.material.userData.threeRTRoom as Room | undefined)?.(size) ?? 64; }
  private shelf(size: number) {
    let shelf = this.shelves.get(size);
    if (!shelf) this.shelves.set(size, shelf = new PartShelf(this, this.room(size), size));
    return shelf;
  }

  /** A geometry of a store at a place. The store has to be told of the part as of a mesh. `clusters`: room for a mesh
   *  larger than this one, which the part may show later. */
  place(geometry: VirtualGeometry, matrix: THREE.Matrix4, clusters = 0): VirtualPart {
    const part = new VirtualPart(this, geometry, matrix);
    this.shelf(this.sizeFor(Math.max(clusters, geometry.record.steps.at(-1)!.clusters))).take(part);
    return part;
  }
  /** A mesh of a store that will stand at many places. The store has to be told of it as of a mesh. The draw for its size is
   *  there from now on, see `warm`. */
  copies(geometry: VirtualGeometry): VirtualCopies {
    const size = this.sizeFor(geometry.record.steps.at(-1)!.clusters);
    let shelf = this.stores.get(size);
    if (!shelf) { this.stores.set(size, shelf = new CopyShelf(this, this.room(size), size)); shelf.open(); }
    return new VirtualCopies(this, geometry, shelf);
  }
  /** Moves a part. It stays the same thing on its way, so its motion is known. */
  move(part: VirtualPart, elements: ArrayLike<number>) {
    const { instanceMatrix: m } = part.shelf!.mesh;
    part.matrixWorld.fromArray(elements);
    (m.array as Float32Array).set(elements, part.slot * 16);
    m.needsUpdate = true;
  }
  /** Another mesh at the same place: a figure that takes its next step. */
  show(part: VirtualPart, geometry: VirtualGeometry) {
    if (!part.shelf!.holds(geometry)) throw new Error("The mesh is too large for the part's place: give `place` its clusters");
    part.geometry = geometry;
  }
  /** Sets the value of an attribute of `instanced` for one part. */
  value(part: VirtualPart, name: string, values: ArrayLike<number>) {
    const a = part.shelf!.mesh.geometry.getAttribute(name) as THREE.InstancedBufferAttribute, array = a.array as Float32Array, at = part.slot * a.itemSize;
    for (let i = 0; i < a.itemSize; i++) if (array[at + i] !== Math.fround(values[i])) { array[at + i] = values[i]; a.needsUpdate = true; }
  }
  withdraw(part: VirtualPart) { part.shelf?.give(part); }

  /** Triangles that all the parts shown have at full detail. */
  get triangles() {
    let n = 0;
    for (const s of this.shelves.values()) for (const p of s.parts) if (p?.visible) n += p.geometry.record.steps.at(-1)!.triangles;
    for (const s of this.stores.values()) for (const k of s.kinds) n += k.count * k.geometry.record.steps.at(-1)!.triangles;
    return n;
  }

  /** Once a frame, after the parts have been shown and hidden, and the copies placed and withdrawn. */
  update() { for (const s of this.shelves.values()) s.update(); for (const s of this.stores.values()) s.update(); }

  dispose() {
    for (const s of [...this.shelves.values(), ...this.stores.values()]) { s.mesh.dispose(); s.mesh.geometry.dispose(); }
    this.shelves.clear();
    this.stores.clear();
    this.clear();
  }
}
