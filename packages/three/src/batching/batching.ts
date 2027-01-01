// Draws the objects of a scene that only differ in their place and in numbers of their materials with one command each. The
// scene stays as the application made it: nothing is merged, hidden or replaced in it. `WebGPURenderer` asks its drawing
// pipeline what to draw for every view (the picture, and each shadow map), and this one answers with batches.
//
// Instead of one search through the scene for every view there is one for the picture, and it leaves out bones.
import * as T from "three/webgpu";
import { Batch, Member } from "./batch.ts";
import { Poses } from "./poses.ts";
import { Look, single, type Reason } from "./rules.ts";
import { StillShadows } from "./still.ts";

export interface BatchingOptions {
  /** So many objects at least make a batch. Default 4. */
  min?: number;
  /** Figures with the same geometry are one draw as well. Default true. */
  skinned?: boolean;
  /** Keep the shadows of what stands still, for directional lights. Default true. */
  stillShadows?: boolean;
}

export interface BatchingStats {
  /** Objects that were drawn in the last frame, over all its views, and the draws that they took. */
  objects: number;
  draws: number;
  /** Batches that had something to draw, and the objects of the scene that are in one. */
  batches: number;
  batched: number;
  /** Objects of the scene with a draw of their own, by reason. */
  alone: Partial<Record<Reason | "few", number>>;
  /** Shadow maps that took what stands still from the frame before, and those for which it was drawn again. */
  kept: number;
  renewed: number;
}

type List = Parameters<T.StandardDrawingPipeline["project"]>[3];
type Clip = Parameters<T.StandardDrawingPipeline["project"]>[4];
type Any = T.Object3D & Partial<Record<"isMesh" | "isLine" | "isPoints" | "isSprite" | "isLineLoop" | "isLight" | "isLOD" | "isGroup" | "isClippingGroup" | "isBundleGroup" | "isBone" | "isSkinnedMesh" | "isInstancedMesh", boolean>>;

/** Frames after which an object that is not there any more is forgotten. */
const KEPT = 300;
/** Frames after which an object that moved stands still. */
const QUIET = 30;
/** With fewer triangles than this among what stands still it is no work to draw them again. */
const WORTH = 20000;
const at = new T.Vector4();
const planes = new Float64Array(24);

export class Batching extends T.StandardDrawingPipeline {
  readonly options: Required<BatchingOptions>;
  readonly stats: BatchingStats = { objects: 0, draws: 0, batches: 0, batched: 0, alone: {}, kept: 0, renewed: 0 };
  /** Where something looks at each draw, as the rays of `HybridRenderer` do, every object has its own. */
  readonly listsObjects = true as const;
  /** False: the next frame is drawn as without. */
  enabled = true;
  private readonly members = new WeakMap<T.Mesh, Member>();
  private readonly looks = new WeakMap<T.Material, Look>();
  private readonly batches = new Map<string, Batch>();
  private readonly poses = new Poses();
  /** What the last search found besides batches: lights, objects with a draw of their own, and parts of the scene that
   *  three.js goes through itself. */
  private readonly lights: T.Light[] = [];
  private readonly singles: Any[] = [];
  private readonly others: Any[] = [];
  /** Bones that have nothing to draw below them. */
  private readonly bare = new WeakMap<T.Object3D, boolean>();
  private scene?: T.Scene;
  /** The last picture was drawn without a search, so that the next shadow map needs one. */
  private stale = true;
  private frame = 0;
  private readonly before: T.StandardDrawingPipeline;
  private readonly still?: StillShadows;
  /** Of objects with a draw of their own: what was last seen of them, and when that was something else. */
  private readonly places = new WeakMap<T.Object3D, { state: number[]; moved: number }>();
  /** Of all casters that stand still. */
  private signature = 0;
  private triangles = 0;
  /** The part of the casters that the current shadow map is to have. */
  private part: "all" | "still" | "moving" = "all";
  private context!: Parameters<T.StandardDrawingPipeline["begin"]>[1];

  constructor(renderer: T.WebGPURenderer, { min = 4, skinned = true, stillShadows = true }: BatchingOptions = {}) {
    super();
    this.options = { min, skinned, stillShadows };
    if (stillShadows) this.still = new StillShadows();
    this.before = renderer.drawingPipeline;
    renderer.drawingPipeline = this;
  }

  override begin(camera: T.Camera, context: Parameters<T.StandardDrawingPipeline["begin"]>[1]) {
    this.context = context;
    super.begin(camera, context);
  }

  override project(object: T.Object3D, camera: T.Camera, groupOrder: number, list: List, clipping: Clip) {
    const scene = object as T.Scene;
    if (!this.enabled || !this.reads() || !scene.isScene || !scene.visible || (camera as T.ArrayCamera).isArrayCamera) return super.project(object, camera, groupOrder, list, clipping);
    const shadow = clipping.shadowPass === true;
    if (!shadow && this.each()) { this.stale = true; return super.project(object, camera, groupOrder, list, clipping); }
    if (!shadow || this.stale || this.scene !== scene) this.collect(scene);
    if (!shadow || this.part === "still" || !this.still || this.triangles < WORTH) return this.draw(camera, list, clipping, shadow);
    const { context } = this, renderer = this.renderer as T.WebGPURenderer;
    const kept = this.still.use(renderer, camera, this.signature, this.frame, (own) => {
      this.part = "still";
      try { renderer.render(scene, own); } finally { this.part = "all"; }
      this.begin(camera, context);
    });
    this.stats.kept = this.still.copied;
    this.stats.renewed = this.still.renewed;
    if (!kept) return this.draw(camera, list, clipping, shadow);
    this.stats.draws++;
    this.pushRenderItem(list, kept, kept.geometry, kept.material as T.Material, 0, 0, null, clipping);
    this.part = "moving";
    this.draw(camera, list, clipping, shadow);
    this.part = "all";
  }

  /** The next shadow map looks at the scene again. */
  renew() { this.stale = true; }

  /** Vertex shaders can read the rows. Without WebGPU three.js draws with WebGL 2, which has no storage buffers, and WebGPU's
   *  compatibility mode may have none for vertices. */
  private reads() {
    const { backend } = this.renderer as unknown as { backend?: { isWebGLBackend?: boolean; device?: { limits: { maxStorageBuffersInVertexStage?: number } } } };
    return !backend?.isWebGLBackend && (backend?.device?.limits.maxStorageBuffersInVertexStage ?? 8) >= 2;
  }

  /** Somebody has to see each object: a function of the application that draws them, or an output that says how far they moved. */
  private each() {
    const renderer = this.renderer as T.WebGPURenderer;
    if (renderer.getRenderObjectFunction()) return true;
    const mrt = renderer.getMRT() as { has?(name: string): boolean } | null;
    return !!mrt?.has?.("velocity");
  }

  private collect(scene: T.Scene) {
    this.scene = scene;
    this.stale = false;
    const frame = ++this.frame, { stats, singles, batches, poses, options } = this;
    this.lights.length = singles.length = this.others.length = 0;
    stats.objects = stats.draws = stats.batches = stats.batched = 0;
    stats.alone = {};
    for (const b of batches.values()) b.live.length = 0;
    poses.begin();
    const { children } = scene;
    for (let i = 0; i < children.length; i++) this.visit(children[i] as Any, frame);
    poses.reserve();
    for (const b of batches.values()) {
      const n = b.live.length;
      if (!n) continue;
      b.used = frame;
      if (!b.made && n < options.min) {
        for (const m of b.live) singles.push(m.mesh);
        stats.alone.few = (stats.alone.few ?? 0) + n;
        b.live.length = 0;
        continue;
      }
      b.update(frame, poses);
      stats.batched += n;
      for (const m of b.live) if (m.odd) { singles.push(m.mesh); stats.batched--; this.count("moved by a shear"); }
    }
    poses.write();
    if (this.still) { this.still.copied = this.still.renewed = 0; this.sign(frame); }
    if (frame % KEPT) return;
    for (const [key, b] of batches) if (b.sweep(frame - KEPT)) { b.dispose(); batches.delete(key); }
    poses.sweep(frame - KEPT);
    this.still?.sweep(frame - KEPT);
  }

  /** Which casters stand still, and a number that changes with them. */
  private sign(frame: number) {
    let hash = 17, triangles = 0;
    const size = (g: T.BufferGeometry) => (g.index ?? g.attributes.position).count / 3;
    for (const b of this.batches.values()) {
      if (!b.cast || b.skinned || !b.live.length) continue;
      const each = size(b.geometry), { index, attributes, drawRange } = b.geometry;
      hash = Math.imul(hash ^ (attributes.position as T.BufferAttribute).version, 16777619) + (index?.version ?? 0) + drawRange.start + Math.min(drawRange.count, 1e9);
      for (const m of b.live) if (!m.odd && frame - m.moved > QUIET) { hash = Math.imul(hash ^ m.mesh.id, 16777619) + m.moved; triangles += each; }
    }
    for (const o of this.singles) {
      if (!o.castShadow || !this.stands(o, frame)) continue;
      const mesh = o as unknown as T.InstancedMesh;
      hash = Math.imul(hash ^ o.id, 16777619) + this.places.get(o)!.moved;
      triangles += size(mesh.geometry) * (mesh.isInstancedMesh ? mesh.count : 1);
    }
    this.signature = hash;
    this.triangles = triangles;
  }

  private stands(o: Any, frame: number) {
    const mesh = o as unknown as T.InstancedMesh, m = mesh.material as T.Material;
    // Vertices that a shader moves, a figure and a shape that changes cast another shadow in each frame.
    if (!o.isMesh || o.isSkinnedMesh || Array.isArray(mesh.material) || mesh.morphTargetInfluences?.length || (m as unknown as T.NodeMaterial).isNodeMaterial ||
      (mesh as unknown as T.BatchedMesh).isBatchedMesh || m.transparent || m.alphaTest > 0) return false;
    let place = this.places.get(o);
    if (!place) this.places.set(o, place = { state: [], moved: -QUIET });
    const { state } = place, e = o.matrixWorld.elements, { geometry } = mesh;
    const now = (i: number, v: number) => { if (state[i] !== v) { if (state.length > i) place.moved = frame; state[i] = v; } };
    for (let i = 0; i < 16; i++) now(i, e[i]);
    now(16, geometry.id); now(17, (geometry.attributes.position as T.BufferAttribute).version); now(18, m.version); now(19, m.side);
    if (mesh.isInstancedMesh) { now(20, mesh.count); now(21, mesh.instanceMatrix.version); }
    return frame - place.moved > QUIET;
  }

  private count(reason: Reason) { this.stats.alone[reason] = (this.stats.alone[reason] ?? 0) + 1; }

  private visit(o: Any, frame: number) {
    if (!o.visible) return;
    if (o.isBone && this.isBare(o)) return;
    if (o.isLOD || o.isClippingGroup || o.isBundleGroup || (o.isGroup && o.renderOrder !== 0)) { this.others.push(o); return; }
    if (o.isLight) this.lights.push(o as unknown as T.Light);
    else if (o.isMesh) this.mesh(o as unknown as T.Mesh, frame);
    else if (o.isSprite || o.isLine || o.isPoints || o.isLineLoop) this.singles.push(o);
    const { children } = o;
    for (let i = 0; i < children.length; i++) this.visit(children[i] as Any, frame);
  }

  /** Something was hung on a bone: it and those above it are looked at again. One function, so that no object has it twice. */
  private readonly hung = ({ target }: { target: T.Object3D }) => { for (let o: T.Object3D | null = target; o; o = o.parent) this.bare.delete(o); };

  /** A skeleton is most of the objects of a scene with figures, and none of them is drawn. What hangs on a bone is. */
  private isBare(bone: T.Object3D): boolean {
    let bare = this.bare.get(bone);
    if (bare === undefined) {
      bare = true;
      bone.traverse((o) => { if (!(o as Any).isBone && o.type !== "Object3D") bare = false; });
      this.bare.set(bone, bare);
      bone.traverse((o) => o.addEventListener("childadded", this.hung));
    }
    return bare;
  }

  private mesh(mesh: T.Mesh, frame: number) {
    let m = this.members.get(mesh);
    if (!m) this.members.set(mesh, m = new Member(mesh));
    m.seen = frame;
    if (m.pose) m.pose.kept = frame;
    const { material, geometry } = mesh, { skeleton } = mesh as T.SkinnedMesh;
    const flags = (mesh.castShadow ? 1 : 0) | (mesh.receiveShadow ? 2 : 0);
    let other = m.geometry !== geometry || m.material !== material || m.flags !== flags || m.layers !== mesh.layers.mask || m.order !== mesh.renderOrder || m.skeleton !== skeleton;
    if (!Array.isArray(material)) {
      let look = m.look;
      if (!look || look.material !== material) {
        look = this.looks.get(material);
        if (!look) this.looks.set(material, look = new Look(material));
        m.look = look;
        other = true;
      }
      const { key } = look;
      look.look(frame);
      if (look.key !== key || !m.batch) other = true;
      else if (!other && m.batch.look.key !== look.key) other = true;
      if (!material.visible) return;
    }
    if (other) {
      // Another look or shape may cast another shadow.
      if (m.geometry) m.moved = frame;
      m.geometry = geometry; m.material = material; m.flags = flags; m.layers = mesh.layers.mask; m.order = mesh.renderOrder; m.skeleton = skeleton;
      m.batch?.leave(m);
      const reason = single(mesh, this.options.skinned) ?? m.look!.reason;
      if (reason) { this.count(reason); this.singles.push(mesh as unknown as Any); return; }
      const skinned = (mesh as T.SkinnedMesh).isSkinnedMesh === true;
      const key = geometry.id + "|" + flags + "|" + m.layers + "|" + m.order + "|" + (skinned ? 1 : 0) + m.look!.key;
      let batch = this.batches.get(key);
      if (!batch) this.batches.set(key, batch = new Batch(key, m));
      m.batch = batch;
      if (skinned) { m.pose = this.poses.of(mesh as T.SkinnedMesh); m.pose.kept = frame; }
    } else if (single(mesh, this.options.skinned)) {
      m.batch!.leave(m);
      this.singles.push(mesh as unknown as Any);
      return;
    }
    m.batch!.live.push(m);
  }

  private draw(camera: T.Camera, list: List, clipping: Clip, shadow: boolean) {
    const { stats, renderer, part, frame } = this, mask = camera.layers, every = (renderer as T.WebGPURenderer).shadowMap.type === T.VSMShadowMap;
    const still = (m: Member) => frame - m.moved > QUIET, moving = (m: Member) => frame - m.moved <= QUIET;
    this._frustum.planes.forEach((p, i) => { planes[i * 4] = p.normal.x; planes[i * 4 + 1] = p.normal.y; planes[i * 4 + 2] = p.normal.z; planes[i * 4 + 3] = p.constant; });
    for (const light of this.lights) if (light.layers.test(mask)) (list as { pushLight(light: T.Light): void }).pushLight(light);
    if (part !== "still") for (const o of this.others) super.project(o, camera, 0, list, clipping);
    for (const o of this.singles) {
      if (shadow && !o.castShadow && !(every && o.receiveShadow)) continue;
      if (part !== "all" && this.stands(o, frame) !== (part === "still")) continue;
      if (o.layers.test(mask)) this.one(o, camera, list, clipping);
    }
    for (const b of this.batches.values()) {
      if (!b.live.length || (shadow && !b.cast && !(every && b.receive)) || !(b.layers & mask.mask)) continue;
      if (part === "still" && b.skinned) continue;
      const mesh = b.draw(camera, planes, frame, part === "all" || b.skinned ? undefined : part === "still" ? still : moving);
      if (!mesh) continue;
      stats.batches++;
      stats.draws++;
      stats.objects += b.shown(camera);
      this.pushRenderItem(list, mesh, mesh.geometry, mesh.material as T.Material, 0, 0, null, clipping);
    }
  }

  /** What `StandardDrawingPipeline.project` does for one object without its children. */
  private one(o: Any, camera: T.Camera, list: List, clipping: Clip) {
    if (o.isLineLoop || this.isCulled(o, camera)) return;
    const { geometry, material } = o as unknown as T.Mesh;
    if (this.renderer!.sortObjects) {
      if (o.isSprite) at.setFromMatrixPosition(o.matrixWorld);
      else {
        if (!geometry.boundingSphere) geometry.computeBoundingSphere();
        at.set(...geometry.boundingSphere!.center.toArray(), 1).applyMatrix4(o.matrixWorld);
      }
      at.applyMatrix4(this._projScreenMatrix);
    }
    const push = (m: T.Material | undefined, group: unknown) => {
      if (!m?.visible) return;
      this.stats.draws++;
      this.stats.objects++;
      this.pushRenderItem(list, o, geometry, m, 0, at.z, group as null, clipping);
    };
    if (Array.isArray(material)) for (const group of geometry.groups) push(material[group.materialIndex ?? 0], group);
    else push(material, null);
  }

  override dispose() {
    for (const b of this.batches.values()) b.dispose();
    this.batches.clear();
    this.still?.dispose();
    const { renderer } = this;
    if (renderer && renderer.drawingPipeline === this) renderer.drawingPipeline = this.before;
  }
}

/** From now on `renderer` draws what is alike in one go. `dispose()` of what comes back ends that. */
export function enableBatching(renderer: T.WebGPURenderer, options?: BatchingOptions) {
  return new Batching(renderer, options);
}
