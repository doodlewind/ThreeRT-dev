import * as THREE from "three/webgpu";
import { instanceIndex, uniform, modelWorldMatrix, overrideNodes, positionGeometry, positionPrevious, storage, velocity } from "three/tsl";
import { cameFrom } from "../../../came-from.ts";
import { nodeCoverage, untracedSurface, type Surface } from "../../scene/sections.ts";
import type { MotionTable } from "../../tables/motion.ts";
import type { InstanceReader, Placed } from "../../tables/rays/reader.ts";

// Borrow the scene/camera list supplied by r188, including batches built
// during compileAsync. The addon owns its entries, culling and materials.
// Keep these read-only layout assumptions local to the optional adapter.
type Item = Parameters<THREE.StandardDrawingPipeline["pushRenderItem"]>;
type Project = Parameters<THREE.StandardDrawingPipeline["project"]>;
type RenderList = {
  readonly renderItems: {
    object: THREE.Object3D; geometry: THREE.BufferGeometry; material: THREE.Material;
    groupOrder: number; z: number; group: Item[6]; clippingContext: Item[7];
  }[];
  readonly renderItemsIndex: number;
  readonly lightsArray: THREE.Light[];
  begin(): void;
  push(...args: unknown[]): void;
  finish(): void;
  pushLight(light: THREE.Light): void;
};
type DrawBatch = { meshes: THREE.Mesh[]; capacity: number };
type Entry = {
  objects: THREE.Mesh[];
  /** `virtual`: the mesh's own geometry, which rays meet, is a coarse cut. */
  objectClusters: { lodCount: number; virtual?: boolean }[];
  material: THREE.Material;
  count: number;
  batch: DrawBatch | null;
};
type Pipeline = THREE.StandardDrawingPipeline & {
  isMeshletDrawingPipeline: true;
  lodThreshold: number;
  coarseScreenRadius: number;
  getImpostor(mesh: THREE.Object3D): unknown;
  readonly _renderListBatches: { get(list: RenderList): { entries: Entry[]; view?: { hardware?: boolean } | null } | undefined };
};

export function meshletPipeline(pipeline: THREE.StandardDrawingPipeline): pipeline is Pipeline {
  const p = pipeline as Partial<Pipeline>;
  return p?.isMeshletDrawingPipeline === true && typeof p.getImpostor === "function" && typeof p._renderListBatches?.get === "function";
}

// r188's visibility buffer discards its software view when an MRT forces
// hardware rasterization. Give that case its own batch key, shared by all
// hybrid passes. Every draw still goes to the original list.
const hardwareLists = new WeakMap<RenderList, RenderList>();
function hardwareList(source: Pipeline, list: RenderList) {
  if (source._renderListBatches.get(list)?.view?.hardware !== false) return list;
  let key = hardwareLists.get(list);
  if (!key) {
    key = Object.create(list) as RenderList;
    key.begin = list.begin.bind(list);
    key.push = list.push.bind(list);
    key.pushLight = list.pushLight.bind(list);
    key.finish = list.finish.bind(list);
    hardwareLists.set(list,key);
  }
  return key;
}

// The regular instanceIndex is local to each object. Get the batch slot
// already used by the world matrix, without indexing Three's GPU buffers.
function instanceSlot(material: THREE.NodeMaterial) {
  const context = material.contextNode as { getFlowContextData(): { overrideNodes?: Map<THREE.Node, () => THREE.Node> } } | null;
  const matrix = context?.getFlowContextData?.()?.overrideNodes?.get(modelWorldMatrix);
  // A stage-dependent override needs a live builder, e.g. software resolve.
  if (typeof matrix !== "function" || matrix.length !== 0) return;
  const world = matrix();
  let index: THREE.Node<"uint"> | undefined;
  world?.traverse(node => {
    const v = node as THREE.Node & { isVaryingNode?: boolean; name?: string };
    if (v.isVaryingNode && v.name === "vMeshletInstance") index = node as THREE.Node<"uint">;
  });
  return index;
}

export type Slot = { batch: Batch; source: THREE.Material; index?: THREE.Node<"uint">; row?: THREE.Node<"float">; surface?: THREE.Node<"float"> };
type Pose = { submission: number; offset: number; frame: number;
  /** Both may have room for more than there is: a crowd is another number in every frame. `had`: how many `last` has. */
  current: Float32Array; last?: Float32Array; had: number;
  /** What `current` was made of. While it is the same the object rests. */
  count: number; source?: THREE.InstancedBufferAttribute; version: number; world: Float32Array;
  /** Its number among the owners of rows, and whether its rows still hold the pose at rest. */
  id: number; settled: boolean };
type RayInstances = WeakMap<THREE.Object3D, Uint32Array>;

const poseRoom = (count: number) => new Float32Array(16 * THREE.MathUtils.ceilPowerOfTwo(count));

// Own just the slot tables. Detaching a pass leaves Three's batches live.
export class MeshletTables extends Set<WeakRef<Batch>> {
  dispose() {
    for (const ref of this) ref.deref()?.dispose();
    this.clear();
  }
}

// Color, dither and depth draws of a batch share one lookup table. No
// previous matrices are allocated unless the application requests velocity.
class Batch {
  private readonly entry: Entry;
  private readonly ids: THREE.StorageBufferAttribute;
  private frame = -1;
  /** What the rows of an object without ray instances were made of. They stay while this does: a pool of thousands of
   * places that no ray meets is not gone through in every frame. */
  private readonly kept: { object?: THREE.Object3D; from: number; base: number; count: number; surface: number }[] = [];

  constructor(entry: Entry, { meshes, capacity }: DrawBatch,
      slots: WeakMap<THREE.Object3D, Slot>, tables: MeshletTables) {
    this.entry = entry;
    const ids = this.ids = new THREE.StorageBufferAttribute(new Uint32Array(capacity*2), 2);
    const table = storage(ids, "uvec2").toReadOnly();
    for (const mesh of meshes) {
      const material = mesh.material as THREE.NodeMaterial;
      const index = material.colorWrite ? instanceSlot(material) : undefined;
      const pair = index && table.element(index);
      slots.set(mesh, { batch: this, source: entry.material, index, row: pair?.x.toFloat(), surface: pair?.y.toFloat() });
    }
    const ref = new WeakRef(this);
    tables.add(ref);
    const material = meshes[0].material as THREE.Material;
    this.dispose = () => {
      material.removeEventListener("dispose",this.dispose);
      tables.delete(ref);
      ids.dispose();
    };
    material.addEventListener("dispose",this.dispose);
  }

  readonly dispose: () => void;

  update(frame: number, motion?: MotionTable, rays?: RayInstances, poses?: MeshletVelocity) {
    if (this.frame === frame) return true;
    const { entry, ids } = this;
    const values = ids.array;
    let slot = 0, changed = false, valid = true;
    for (let k=0; k<entry.objects.length; k++) {
      const object = entry.objects[k];
      const base = motion ? motion.offset(object, Array.isArray(object.material) ? entry.material : undefined) : poses?.offset(object);
      if ((motion || poses) && base === undefined) { valid = false; break; }
      const surfaces = rays && (entry.objectClusters[k].lodCount > 1 || entry.objectClusters[k].virtual) ? rays.get(object) : undefined;
      const count = object instanceof THREE.InstancedMesh ? object.count : 1;
      const other = rays && object.userData.threeRTTraced === false ? untracedSurface(object) : 0;
      const kept = this.kept[k] ??= { from: 0, base: 0, count: 0, surface: 0 };
      if (other || !surfaces) {
        const first = base ?? 0;
        if (kept.object === object && kept.from === slot && kept.base === first && kept.count === count && kept.surface === other) {
          slot += count;
          continue;
        }
        Object.assign(kept, { object, from: slot, base: first, count, surface: other });
      } else kept.object = undefined;
      for (let i=0; i<count; i++, slot++) {
        const row = (base ?? 0) + i, surface = other || (surfaces?.[i] ?? 0);
        if (values[slot*2] === row && values[slot*2+1] === surface) continue;
        values[slot*2] = row;
        values[slot*2+1] = surface;
        changed = true;
      }
    }
    this.kept.length = entry.objects.length;
    if (changed) ids.needsUpdate = true;
    if (!valid || slot !== entry.count || slot > ids.count) return false;
    this.frame = frame;
    return true;
  }
}

const matricesOf = (table: THREE.StorageBufferAttribute) => storage(table,"mat4").toReadOnly();

// Three's temporal nodes use the previous transform of the draw object.
// Batches can be compacted and progressive preparation can change a direct
// draw into an indirect one. Keep the same pose history for both paths.
export class MeshletVelocity {
  private readonly cameras = new WeakMap<THREE.Camera, WeakMap<THREE.Object3D, Pose>>();
  private poses!: WeakMap<THREE.Object3D, Pose>;
  private readonly world = new THREE.Matrix4();
  private previous?: THREE.StorageBufferAttribute;
  /** What the programs read the table by. It stays the same when the table grows: with another node every material of the
   * scene would compile again, seconds in which a streamed world stands still. */
  private matrices?: ReturnType<typeof matricesOf>;
  private frame = -1;
  private count = 0;
  private submission = 0;
  private changed = false;
  private enabled = false;
  // Which pose wrote each row last. Another camera, or a list in another order, writes over them.
  private owners = new Uint32Array(0);
  private readonly known: (WeakRef<Pose> | undefined)[] = [undefined];

  begin(camera: THREE.Camera, frame: number, meshlets = true) {
    this.enabled ||= meshlets;
    let poses = this.cameras.get(camera);
    if (!poses) this.cameras.set(camera, poses = new WeakMap());
    this.poses = poses;
    this.frame = frame;
    this.submission++;
    this.count = 0;
    this.changed = false;
  }

  offset(object: THREE.Object3D) {
    const pose = this.poses.get(object);
    return pose?.submission === this.submission ? pose.offset : undefined;
  }

  add(object: THREE.Mesh, count: number, offset = this.count,
      seed?: readonly {matrix?: THREE.Matrix4; nativeWorld?: object}[], poses?: (last: Float32Array) => void) {
    // Several materials and PassNodes can request the same pose. Advance
    // only once per animation frame, independently for each camera.
    let pose = this.poses.get(object);
    const fresh = !pose, instances = object instanceof THREE.InstancedMesh ? object.instanceMatrix : undefined;
    const version = instances?.version ?? 0, world = object.matrixWorld.elements;
    // Three uploads a dynamic buffer on every draw, any other when its version says so.
    const rests = pose !== undefined && instances?.usage !== THREE.DynamicDrawUsage && pose.count === count && pose.source === instances && pose.version === version && world.every((v,i) => pose!.world[i] === Math.fround(v));
    if (!pose) {
      pose = { frame:this.frame, current:poseRoom(count), had:0, offset, submission:0, count, source:instances, version, world:new Float32Array(world), id:this.known.length, settled:false };
      this.known.push(new WeakRef(pose));
      this.poses.set(object, pose);
    } else if (rests) {
      // Nothing to work out: a city's thousands of instances cost nothing here from the second frame on.
      if (pose.frame !== this.frame) { pose.last = pose.current; pose.had = count; pose.frame = this.frame; }
      pose.submission = this.submission;
      if (pose.settled && pose.offset === offset && pose.last === pose.current) {
        this.count = Math.max(this.count, offset + count);
        return;
      }
    } else if (pose.frame !== this.frame) {
      const spare = pose.last;
      pose.last = pose.current;
      pose.had = pose.count;
      pose.current = spare && spare !== pose.last && spare.length >= count*16 ? spare : poseRoom(count);
      pose.frame = this.frame;
    } else if (pose.current.length < count*16 || pose.current === pose.last) pose.current = poseRoom(count);
    pose.offset = offset;
    pose.settled = false;
    if (pose.submission !== this.submission) {
      pose.submission = this.submission;
      pose.count = count; pose.source = instances; pose.version = version; pose.world.set(world);
      if (instances && world.every((v,i) => v === (i%5 ? 0 : 1))) {
        // The usual crowd stands in the world itself: its matrices are the poses.
        const { array } = instances;
        pose.current.set(array.length === count*16 ? array : (array as Float32Array).subarray(0,count*16));
      } else if (object instanceof THREE.InstancedMesh) {
        for (let i=0; i<count; i++) {
          object.getMatrixAt(i,this.world);
          this.world.premultiply(object.matrixWorld).toArray(pose.current,i*16);
        }
      } else object.matrixWorld.toArray(pose.current);
      // MotionTable reserves sparse slots for newly visible instances.
      // Missing transforms start at the current pose, never a zero matrix.
      if (fresh && seed?.some(Boolean)) {
        pose.last = pose.current.slice();
        pose.had = count;
        // A matrix retained from an earlier non-native draw can be stale. The host has those of the last frame.
        for (let i=0; i<count; i++) if (!seed[i]?.nativeWorld) seed[i]?.matrix?.toArray(pose.last,16*i);
        poses?.(pose.last);
      }
    }
    if (!this.enabled) return;
    this.count = Math.max(this.count, offset + count);
    if (!this.previous || this.previous.count < this.count) {
      const size = THREE.MathUtils.ceilPowerOfTwo(Math.max(16,this.count));
      const next = new THREE.StorageBufferAttribute(new Float32Array(16*size),16), owners = new Uint32Array(size);
      owners.set(this.owners);
      this.owners = owners;
      if (this.previous) {
        next.array.set(this.previous.array);
        this.previous.dispose();
      }
      this.previous = next;
      if (this.matrices) this.matrices.value = next;
    }
    const values = this.previous.array, { owners } = this;
    for (let i=offset, last=0; i<offset+count; i++) {
      const id = owners[i];
      if (id !== pose.id && id !== last) { const other = this.known[id]?.deref(); if (other) other.settled = false; last = id; }
      owners[i] = pose.id;
    }
    pose.settled = pose.last === pose.current;
    const start = 16*offset;
    if (pose.last && pose.had < count) {
      // Instances added since the last frame have no pose before this one.
      if (pose.last.length < count*16) {
        const more = poseRoom(count);
        more.set(pose.last.subarray(0,pose.had*16));
        pose.last = more;
      }
      for (let i=pose.had*16; i<count*16; i++) pose.last[i] = pose.current[i];
      pose.had = count;
    }
    const rows = pose.last ?? pose.current;
    let from = 0, to = count*16;
    while (from < to && values[start+from] === rows[from]) from++;
    while (to > from && values[start+to-1] === rows[to-1]) to--;
    // The table holds every instance in view, and few of them move.
    if (from === to) return;
    (values as Float32Array).set(rows.subarray(from,to), start+from);
    this.previous.addUpdateRange(start+from, to-from);
    this.changed = true;
  }

  finish() {
    if (this.previous && this.changed) this.previous.needsUpdate = true;
    return this.count ? this.previous : undefined;
  }

  // Rigid draws outside the ray scene can share material programs with
  // receivers. They need valid rows of their own for application velocity.
  rigid(o: THREE.Mesh) {
    if (o instanceof THREE.SkinnedMesh || o instanceof THREE.BatchedMesh ||
        o.geometry.morphAttributes.position?.length) return;
    const materials = (Array.isArray(o.material) ? o.material : [o.material]) as Surface[];
    if (materials.some(m => m?.positionNode || m?.displacementMap)) return;
    const count = o instanceof THREE.InstancedMesh ? o.count : 1;
    if (count) this.add(o,count);
  }

  raster(scene: THREE.Scene, camera: THREE.Camera, frame: number, meshlets: boolean) {
    if (!meshlets && !this.enabled) return;
    this.begin(camera,frame,meshlets);
    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    scene.traverseVisible(o => {
      if (o instanceof THREE.Mesh && o.layers.test(camera.layers)) this.rigid(o);
    });
    return this.finish();
  }

  install<B extends { object: THREE.Object3D }>(overrides: Map<THREE.Node,((b: B)=>THREE.Node)|null>,
      batch: (object: THREE.Object3D) => Slot | undefined) {
    const matrix = this.matrices ??= matricesOf(this.previous!);
    const base = uniform(0,"uint").onObjectUpdate(({object}) => this.offset(object!) ?? 0);
    const { velocityViewZ } = THREE.TSL as typeof THREE.TSL & { velocityViewZ: THREE.Node<"float"> };
    for (const node of [velocity,velocityViewZ]) {
      if (overrides.has(node)) continue;
      overrides.set(node,({object}) => {
        const row = batch(object)?.row;
        if (!row && this.offset(object) === undefined) return node;
        const index = row ? row.toUint() : base.add(instanceIndex);
        return overrideNodes([[velocity.previousModelWorldMatrix,matrix.element(index)],[positionPrevious,positionGeometry.add(cameFrom)]],node);
      });
    }
  }

  dispose() { this.previous?.dispose(); }
}

/** What a mesh is drawn with for the surfaces, or nothing if it is not among them. */
export type Guide = (object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material) => THREE.Material | undefined;
/** Draws the surfaces. */
/** Asks for the last places of what the camera draws. They stand in rows of the same numbers as the histories of the motion
 * table, which comes before this. */
export class VelocityReader implements InstanceReader {
  private readonly velocity: MeshletVelocity;
  private readonly receivers: { has(o: THREE.Mesh): boolean };
  /** Where copies were that this has not seen before. */
  private readonly last?: (mesh: Placed, out: Float32Array) => void;
  /** Meshes that only the camera sees. */
  private readonly others: readonly THREE.Mesh[];

  constructor(velocity: MeshletVelocity, receivers: { has(o: THREE.Mesh): boolean }, others: readonly THREE.Mesh[] = [],
      last?: (mesh: Placed, out: Float32Array) => void) {
    this.velocity = velocity;
    this.receivers = receivers;
    this.others = others;
    this.last = last;
  }

  open(mesh: Placed) {
    const { draw: { o, parts, shadowOnly, deformed }, count } = mesh, { last } = this;
    if (!shadowOnly && !deformed && this.receivers.has(o)) for (const { history } of parts) if (history)
      this.velocity.add(o, count, history.offset, last && history.instances, last && (out => last(mesh, out)));
    return false;
  }

  end() { for (const o of this.others) this.velocity.rigid(o); }

  // It needs no copy of its own.
  keep() {}
  change() {}
  whole() {}
}

/** Tells the drawn meshlets by which instance rays meet each copy. */
export class RayNumbers implements InstanceReader {
  private readonly view: MeshletView;
  private numbers: Uint32Array = new Uint32Array(0);

  constructor(view: MeshletView) {
    this.view = view;
  }

  open({ draw: { o, shadowOnly, deformed }, count, traced, clustered }: Placed) {
    if (shadowOnly || deformed?.instances || o.userData.threeRTTraced === false) return false;
    this.numbers = this.view.instances(o, count);
    // Rays that start on such a mesh start on what they meet.
    return traced && !clustered;
  }

  keep({ slots }: Placed, start: number, end: number) {
    for (let i = start; i < end; i++) this.numbers[i] = slots[i] + 1;
  }

  change({ slot }: Placed, i: number) { this.numbers[i] = slot + 1; }

  whole() {}
}

export class GuidePipeline extends THREE.StandardDrawingPipeline {
  private readonly guide: Guide;
  /** It has left out an opaque mesh. */
  mixed = false;

  constructor(guide: Guide) {
    super();
    this.guide = guide;
  }

  override pushRenderItem(...args: Item) {
    const [list, object, geometry, source, order, z, group, clip] = args;
    const material = this.guide(object, geometry, source);
    if (material) super.pushRenderItem(list, object, geometry, material, order, z, group, clip);
    else if (!source.transparent) this.mixed = true;
  }
}

/** What a mesh is drawn with for the picture, or nothing if a batch cannot have it. */
export type Select = (object: THREE.Object3D, material: THREE.Material) => THREE.Material | undefined;

export class MeshletView extends THREE.StandardDrawingPipeline {
  readonly rays: RayInstances = new WeakMap();
  private readonly source: Pipeline;
  private readonly select: Select;
  private readonly guides: GuidePipeline;
  private readonly tables: MeshletTables;
  private readonly slots = new WeakMap<THREE.Object3D, Slot>();
  /** What the camera draws, the first `count`. The rest is room for a frame that draws more. */
  private readonly items: Item[] = [];
  private count = 0;
  private readonly lights: THREE.Light[] = [];
  private list?: RenderList;
  private frame = 0;
  private scene?: THREE.Scene;
  private camera?: THREE.Camera;
  private renderContext?: unknown;
  private motion?: MotionTable;
  private fallback = false;
  private velocity?: MeshletVelocity;
  private raster = false;
  /** Drawn before all else into the camera's target: the depth that the G-buffer has. */
  seed?: THREE.Mesh;

  constructor(source: Pipeline, guides: GuidePipeline, select: Select, tables = new MeshletTables()) {
    super();
    this.source = source;
    this.guides = guides;
    this.tables = tables;
    this.select = select;
  }

  batch(object: THREE.Object3D) { return this.slots.get(object); }

  // r188 can force the coarsest level below a screen radius even when
  // error-based LOD is off. Exact geometry needs no ray-origin attachment.
  get canSimplify() { return this.source.lodThreshold > 0 || this.source.coarseScreenRadius > 0; }

  instances(object: THREE.Mesh, count: number) {
    let ids = this.rays.get(object);
    if (!ids || ids.length < count) this.rays.set(object, ids = new Uint32Array(count));
    else ids.fill(0,0,count);
    return ids;
  }

  start(scene: THREE.Scene, camera: THREE.Camera, motion: MotionTable | undefined, velocity?: MeshletVelocity, raster = false) {
    this.scene = scene;
    this.camera = camera;
    this.motion = motion;
    this.velocity = velocity;
    this.raster = raster;
    this.fallback = false;
    return this;
  }

  end() {
    // The room stays, but holds on to nothing that leaves the scene.
    for (let i=0; i<this.count; i++) this.items[i].fill(undefined as never);
    this.count = this.lights.length = 0;
    this.list = this.scene = this.camera = this.motion = this.velocity = this.seed = undefined;
    this.renderContext = undefined;
  }

  override begin(camera: THREE.Camera, renderContext: unknown) {
    super.begin(camera, renderContext);
    this.renderContext = renderContext;
  }

  override isCulled(object: THREE.Object3D, camera: THREE.Camera) {
    return this.list && !this.fallback && camera === this.camera
      ? this.source.isCulled(object, camera) : super.isCulled(object, camera);
  }

  // Both run for every object of the scene in every frame: a list of their arguments would be garbage each time.
  override pushRenderItem(list: Item[0], object: Item[1], geometry: Item[2], material: Item[3], order: Item[4], z: Item[5], group: Item[6], clip: Item[7]) {
    // Alpha-tested textures are supported. Custom coverage can depend on
    // source properties absent from the addon's temporary depth materials.
    // A virtual mesh has no triangles of its own to draw instead. The addon
    // evaluates its maskNode in the depth and in the color draw.
    if (list === this.list && !this.fallback &&
        (this.raster ? this.velocity?.offset(object) !== undefined : this.select(object,material) === material) &&
        (!nodeCoverage(material as Surface) || (geometry as { isVirtualGeometry?: boolean }).isVirtualGeometry === true) && !(material as Surface).receivedShadowPositionNode &&
        !this.source.getImpostor(object)) this.source.pushRenderItem(list, object, geometry, material, order, z, group, clip);
    else super.pushRenderItem(list, object, geometry, material, order, z, group, clip);
  }

  // Only inspect the addon's record on the first draw of a new batch.
  // Precompiled batches skip createBatch() during the actual render.
  private bindBatches(list: RenderList) {
    const entries = this.source._renderListBatches.get(list)?.entries;
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const batch = entry.batch;
      if (entry.count && batch?.meshes?.length && !this.slots.has(batch.meshes[0])) {
        new Batch(entry, batch, this.slots, this.tables);
      }
    }
  }

  private updateBatches(list: RenderList, first: number) {
    const rays = !this.raster && this.canSimplify ? this.rays : undefined;
    let scanned = false;
    this.frame++;
    // Only the addon appends draws here. User-owned indirect draws have
    // already been submitted by the scene traversal.
    for (let i=first; i<list.renderItemsIndex; i++) {
      const {object,geometry,material} = list.renderItems[i];
      if (!scanned && !this.slots.has(object)) {
        this.bindBatches(list);
        scanned = true;
      }
      const slot = this.slots.get(object);
      if (!slot && geometry.indirect) return false;
      if (slot && material.colorWrite && (!slot.index || !slot.batch.update(this.frame,this.motion,rays,this.velocity))) return false;
    }
    return true;
  }

  override project(object: Project[0], camera: Project[1], order: Project[2], target: Project[3], clip: Project[4]) {
    if (target === this.list && (object as THREE.BundleGroup).isBundleGroup) {
      // Recorded bundles cannot rebind guide attachments or motion rows.
      if (object.visible) for (const child of object.children) {
        this.project(child, camera, object.layers.test(camera.layers) ? object.renderOrder : order, target, clip);
      }
      return;
    }
    if (object !== this.scene || camera !== this.camera) return super.project(object, camera, order, target, clip);

    const primary = this.list !== undefined;
    if (!this.list) {
      const list = this.list = hardwareList(this.source,target as RenderList);
      this.source.begin(camera, this.renderContext);
      this.source.beginRenderList(list);
      // Keep explicit THREE.LOD selection in sync with the ray scene. The
      // addon still picks the clusters and submits culling once for both draws.
      let firstBatch: number;
      try {
        super.project(object, camera, order, list, clip);
        firstBatch = list.renderItemsIndex;
      } finally {
        this.source.finishRenderList(list);
      }
      if (!this.updateBatches(list,firstBatch)) {
        // Rebuild both submissions from ordinary draws if any slot is
        // unknown. Finish resets per-list state such as occlusion queries.
        this.fallback = true;
        super.beginRenderList(list);
        try { super.project(object, camera, order, list, clip); }
        finally { super.finishRenderList(list); }
      }
      if (this.raster) return;
      // begin() recycles the render items in place. Preserve their draw
      // arguments and undo the depth sign that push() will apply again.
      for (let i=0; i<list.renderItemsIndex; i++) {
        const {object,geometry,material,groupOrder,z,group,clippingContext} = list.renderItems[i];
        const item = this.items[i] ??= [] as unknown as Item;
        item[0] = list; item[1] = object; item[2] = geometry; item[3] = material; item[4] = groupOrder;
        item[5] = camera.reversedDepth ? -z : z; item[6] = group; item[7] = clippingContext;
      }
      this.count = list.renderItemsIndex;
      this.lights.push(...list.lightsArray);
      super.beginRenderList(list);
    }
    for (const light of this.lights) (target as RenderList).pushLight(light);
    const { seed } = this;
    if (primary && seed) super.pushRenderItem(target, seed, seed.geometry, seed.material as THREE.Material, -Infinity, 0, null, null as unknown as Item[7]);
    for (let i=0; i<this.count; i++) {
      const item = this.items[i], object = item[1], slot = this.slots.get(object);
      if (primary) {
        if (!slot) item[3] = this.select(object,item[3]) ?? item[3];
        super.pushRenderItem(target as RenderList, object, item[2], item[3], item[4], item[5], item[6], item[7]);
      } else if (item[3].colorWrite || !slot) {
        this.guides.pushRenderItem(target as RenderList, object, item[2], item[3], item[4], item[5], item[6], item[7]);
      }
    }
  }
}
