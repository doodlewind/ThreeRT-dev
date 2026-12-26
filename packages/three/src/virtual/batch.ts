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
  /** @internal */ shelf?: Shelf;
  constructor(batch: VirtualBatch, geometry: VirtualGeometry, matrix: THREE.Matrix4) { this.batch = batch; this.geometry = geometry; this.matrixWorld = matrix.clone(); }
}

/** The geometry of a shelf: nothing by itself, and to the pipeline the parts of the shelf. */
export class ShelfGeometry extends THREE.BufferGeometry {
  readonly isVirtualGeometry = true;
  resident?: Resident & { parts: readonly (VirtualPart | undefined)[] };
}

/** The parts of about one size: one draw. Each keeps its slot for life, so that nothing seems to move when others go. The
 *  slots without a part are drawn as nothing: were there more of them for each part that comes, the rows of all objects
 *  behind would move up. */
class Shelf {
  readonly mesh: THREE.InstancedMesh<ShelfGeometry>;
  readonly parts: (VirtualPart | undefined)[] = [];
  private readonly free: number[] = [];
  private readonly bucket: number;
  private readonly owner: VirtualBatch;

  constructor(owner: VirtualBatch, capacity: number, bucket: number) {
    this.bucket = bucket;
    this.owner = owner;
    const g = new ShelfGeometry();
    for (const [name, size] of Object.entries(owner.instanced)) g.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size));
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(6), 2));
    g.setIndex([0, 1, 2]);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
    this.mesh = new THREE.InstancedMesh(g, owner.material, capacity);
    this.mesh.visible = this.mesh.frustumCulled = this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = owner.castShadow;
    this.mesh.receiveShadow = owner.receiveShadow;
    Object.assign(this.mesh.userData, owner.userData);
    owner.add(this.mesh);
  }

  take(part: VirtualPart) {
    const { mesh, parts } = this, slot = part.slot = this.free.pop() ?? parts.length;
    parts[slot] = part;
    part.shelf = this;
    if (slot >= mesh.instanceMatrix.count) {
      const next = new THREE.InstancedBufferAttribute(new Float32Array(mesh.instanceMatrix.array.length * 2), 16);
      next.array.set(mesh.instanceMatrix.array);
      mesh.instanceMatrix = next;
      mesh.count = next.count;
      for (const [name, size] of Object.entries(this.owner.instanced)) {
        const wide = new THREE.InstancedBufferAttribute(new Float32Array(next.count * size), size);
        wide.array.set(mesh.geometry.getAttribute(name).array);
        mesh.geometry.setAttribute(name, wide);
      }
    }
    mesh.setMatrixAt(slot, part.matrixWorld);
    mesh.instanceMatrix.needsUpdate = true;
  }
  holds(geometry: VirtualGeometry) { return bucketOf(geometry.record.steps.at(-1)!.clusters) <= this.bucket; }
  give(part: VirtualPart) {
    this.parts[part.slot] = undefined;
    this.free.push(part.slot);
    part.slot = -1;
    part.shelf = undefined;
  }
  /** The pipeline takes the shelf for a mesh with clusters as soon as there is something to draw, and from then on. It would
   *  forget the draw of one that was away for a while, and compile its material again, which takes some frames. */
  update() {
    if (!this.mesh.visible && this.parts.some(p => p?.visible && p.geometry.resident)) this.open();
  }
  open() {
    if (this.mesh.visible) return;
    const { geometry } = this.mesh, sphere = EMPTY.boundingSphere, instanced = Object.entries(this.owner.instanced).map(([name, itemSize]) => ({ name, itemSize }));
    geometry.resident = {
      ...EMPTY, steps: 0, error: 0, vertices: [], clusterBase: 0, hierarchy: true, maxChunks: BUCKETS[this.bucket][0], instancedAttributes: instanced, attributeLayout: virtualLayout,
      layoutKey: ["virtual", this.bucket, ...instanced.map(a => a.name + a.itemSize)].join(":"), geometry: geometry as unknown as VirtualGeometry, boundingSphere: sphere, boundingBox: new THREE.Box3(sphere.center, sphere.center), parts: this.parts,
    };
    this.mesh.visible = true;
  }
}

export class VirtualBatch extends THREE.Group {
  readonly material: THREE.Material;
  /** Attributes with a value for each part, by name, and how many numbers they have. */
  readonly instanced: Readonly<Record<string, number>>;
  private readonly shelves = new Map<number, Shelf>();

  /** The meshes that draw the parts have places for as many as `material.userData.threeRTRoom` says, see `Room`, and
   *  for twice as many whenever they run out. They take over `castShadow`, `receiveShadow` and `userData`. */
  constructor(material: THREE.Material, options: { castShadow?: boolean; receiveShadow?: boolean; userData?: Record<string, unknown>; instanced?: Record<string, number> } = {}) {
    super();
    this.material = material;
    this.instanced = options.instanced ?? {};
    this.castShadow = options.castShadow ?? true;
    this.receiveShadow = options.receiveShadow ?? true;
    Object.assign(this.userData, options.userData);
  }
  /** Draws nothing yet for meshes of so many clusters, in all their levels of detail. The first mesh of a size compiles the
   *  material for it, which takes some frames: better while the scene is loading than when that mesh comes into view. */
  warm(clusters: Iterable<number>) { for (const n of clusters) this.shelf(bucketOf(n)).open(); }
  private shelf(bucket: number) {
    let shelf = this.shelves.get(bucket);
    if (!shelf) this.shelves.set(bucket, shelf = new Shelf(this, (this.material.userData.threeRTRoom as Room | undefined)?.(BUCKETS[bucket][0]) ?? 64, bucket));
    return shelf;
  }

  /** A geometry of a store at a place. The store has to be told of the part as of a mesh. `clusters`: room for a mesh
   *  larger than this one, which the part may show later. */
  place(geometry: VirtualGeometry, matrix: THREE.Matrix4, clusters = 0): VirtualPart {
    const part = new VirtualPart(this, geometry, matrix);
    this.shelf(bucketOf(Math.max(clusters, geometry.record.steps.at(-1)!.clusters))).take(part);
    return part;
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
  get triangles() { let n = 0; for (const s of this.shelves.values()) for (const p of s.parts) if (p?.visible) n += p.geometry.record.steps.at(-1)!.triangles; return n; }

  /** Once a frame, after the parts have been shown and hidden. */
  update() { for (const s of this.shelves.values()) s.update(); }

  dispose() {
    for (const s of this.shelves.values()) { s.mesh.dispose(); s.mesh.geometry.dispose(); }
    this.shelves.clear();
    this.clear();
  }
}
