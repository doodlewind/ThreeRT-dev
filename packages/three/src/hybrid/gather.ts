/// <reference types="@webgpu/types" />
// Select camera receivers, off-screen casters and secondary surfaces once.
// Previews stop after selection. Only a live draw can advance instance and
// motion history or submit acceleration-structure inputs.
import * as THREE from "three/webgpu";
import { writeMovers } from "./scene/movers.ts";
import type { VisibleTriangles } from "./view/draws/visible.ts";
import type { RayChunks } from "./tables/rays/chunks.ts";
import { cutoutMask } from "./passes/hits/cutouts.ts";
import type { MeshletView, MeshletVelocity } from "./view/draws/meshlet.ts";
import { mirrorMask } from "./passes/hits/alpha.ts";
import { attributeBuffer, geometryManagers, rendererTime, type NativeWorld, type RayScene } from "../three-compat.ts";
import type { TemporalFilter } from "./passes/history/temporal.ts";
import type { HybridOptions, HybridStats } from "./settings/options.ts";
import type { ReflectionEmitters } from "./passes/reflections/emitter-sampling.ts";
import type { ReflectionPass } from "./passes/reflections/reflections.ts";
import { type ParticlePass, particleDraw, type ParticleBatch, usesObject } from "./passes/prepare/particles.ts";
import type { ParticleSet } from "./passes/prepare/particle-sets.ts";
import { effectSettings, hasSettings, unmarkedParticles, type RayEffects } from "./scene/effects.ts";
import { meshPose } from "./scene/pose.ts";
import { type DeformationPass, deformationIssue, placedVertex } from "./passes/prepare/deform.ts";
import type { Shader } from "./graph/shader.ts";
import { shadowLightCapacity, type ViewParams } from "./shared/view.ts";
import { drawInstances, storedVertices } from "./scene/attributes.ts";
import { decalSettings } from "./scene/decals.ts";
import {
  blendLayer,
  hitMaterial,
  rayCutout,
  drawSections,
  geometryIssue,
  materialIssue,
  needsSections,
  sectionPacket,
  transmits,
  PositionGroups,
  type PositionGroup,
  type DrawSection,
  type Surface,
} from "./scene/sections.ts";
import { compositeOnly, problem, type HybridInspector, type HybridDraw } from "./tables/diagnostics.ts";
import { RayGeometry } from "./tables/rays/geometry.ts";
import { setOutlinesApart } from "./scene/outlines.ts";
import { BatchedObjects, isBatched } from "./scene/batched.ts";
import { ObjectVertices } from "./scene/instance-vertices.ts";
import {
  CHANGED,
  DIRTY_COLOR,
  DIRTY_MOVED,
  DIRTY_TRANSFORM,
  DIRTY_VALID,
  InstanceTracker,
  type NativeSyncResult,
  WORLD_SYNC_STRIDE,
} from "./scene/instances.ts";
import { ShadowSet } from "./tables/lights/shadow-set.ts";
import { castsShadow, isDirectLight, isDistant, sunOf, type DirectLight as Light } from "./tables/lights/lights.ts";
import { reflectionInput, reflectivePane, sharpPane, takesAirLight, supportsAlbedo, tracedSky, type Sky } from "./shared/receiver.ts";
import { CameraDraws } from "./view/camera-draws.ts";
import { type BounceMaterials, type HitRecord, missingCoverage } from "./tables/bounce.ts";
import { isStreamed } from "../streaming/geometry.ts";
import { isRayGroup, type RayGroup, type RayShape } from "../streaming/group.ts";

type EffectObject = THREE.Sprite | THREE.Points | THREE.Mesh | THREE.Line;

type Part = DrawSection & {
  side: THREE.Side;
  /** The material of ray hits. `material` is the one drawn. */
  traced: THREE.Material;
  diagnostic?: HybridDraw;
  program?: ReturnType<BounceMaterials["compileMaterial"]>;
  hit?: ReturnType<BounceMaterials["reserve"]>;
  vertex?: NonNullable<ReturnType<DeformationPass["displacement"]>>;
  history?: ReturnType<TemporalFilter["motion"]["register"]>;
};

/** Met by rays without being drawn (`threeRTTraced` is "only"), or about to be ("soon"). */
function onlyTraced(o: THREE.Object3D) {
  const { threeRTTraced: t } = o.userData;
  return t === "only" || t === "soon";
}
/** Groups with a material that they cannot have. */
const refused = new WeakSet<RayGroup>();
/** All that rays need of it is made, and none meets it yet. */
const parked = (o: THREE.Object3D) => o.userData.threeRTTraced === "soon";

/** How many particles an effect can have in rays that nobody marked. */
const unmarkedLimit = { marked: 0, reflections: unmarkedParticles, world: Infinity };

/** The bits after an instance's mask: rays that cull meet the front of its triangles only, or their back, for which the
 * instance is turned round. Without them they meet both. */
const FRONT = 0x100, BACK = 0x300;
/** The side that all of these parts show. What light passes through needs both, and sheets compare theirs at each hit. */
function facesOf(parts: readonly Part[], grouped: boolean) {
  const { side } = parts[0];
  for (const p of parts) {
    if (p.side !== side || p.decal || p.layer || transmits(p.traced)) return 0;
    // The hits' own material may have been left at the default.
    if (side === THREE.FrontSide && p.material.side !== side) return 0;
  }
  // A hit on several rows cannot tell that its instance was turned (passes/hits/paths.ts).
  return side === THREE.FrontSide ? FRONT : side === THREE.BackSide && !grouped ? BACK : 0;
}

/** A material that is only drawn: the checks of the cached plan that its hits' own material does not cover. */
function plainlyDrawn(m: Surface) {
  return m.visible && !m.transparent && m.depthWrite && m.depthTest && m.colorWrite && !m.stencilWrite && !m.polygonOffset &&
    m.blending === THREE.NormalBlending && !m.receivedShadowPositionNode && !m.castShadowNode &&
    !m.userData.threeRTComposite && !m.userData.threeRTDecal && m.onBeforeRender === THREE.Material.prototype.onBeforeRender;
}

const identity = new THREE.Matrix4();
/** For a view without a motion table. */
const nowhere = { balls: new Float32Array(4), regions: new Float64Array(1) };

/** One mesh to trace, or the part of it that moves with one material. */
interface Drawn {
  o: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  mask: number;
  /** The sides that rays which cull meet of it, see facesOf. */
  faces?: number;
  parts: Part[];
  sections?: Uint32Array;
  triangles: number;
  shadowOnly?: boolean;
  owner: { id: number };
  /** Every draw of this mesh covers exactly its triangles. */
  solid?: boolean;
  deformed?: ReturnType<DeformationPass["add"]>;
  batch?: ParticleBatch;
  /** Every copy has a shape of its own. */
  batched?: BatchedObjects;
  /** It stands for all shapes of this group. */
  group?: RayGroup;
}

/** What the ray scene has of a shape of a group. */
interface KeptShape {
  shape: RayShape;
  /** The frame that had it last. */
  frame: number;
  slot: number;
  met: number;
  /** The last build of the ray scene that had it. */
  built: number;
  /** The frame that it came in, until its geometry has been told that it is built. */
  since: number;
  hit?: HitRecord;
  /** Where its row says that the normals and the corners are. */
  normal: number;
  corner: number;
  triangles: number;
}
/** The row that the shapes of a group have in common, as it was written last. */
interface KeptRow { values: Float32Array; side: number; receiver?: boolean; frame: number }
/** So many frames later the GPU has the commands that built a shape. */
const BUILT = 3;

/** Copies whose transforms the native side compared with those of the last frame. */
interface Copies {
  o: THREE.Mesh;
  parts: Part[];
  batch: NonNullable<ReturnType<InstanceTracker["syncNative"]>>["batch"];
  /** One record for all of the copies, and whether they already have it. */
  surface?: Float32Array;
  sameSurface: boolean;
  tint?: THREE.InstancedBufferAttribute | null;
  tracks?: Map<THREE.Material, NonNullable<Part["history"]>>;
  emitter: ReturnType<ReflectionEmitters["prepare"]>;
  reuse: boolean;
  batched?: BatchedObjects;
}

// Outside of the loops over the scene, where a function would be made again for every mesh.
function waits(parts: readonly Part[], pending: ReadonlySet<number>) {
  for (const { hit } of parts) if (hit && pending.has(hit.values[7])) return true;
  return false;
}

/** The record of a hit on a copy. Those of a batch begin at the triangles of its shape. */
function surfaceOf(hits: BounceMaterials, { parts: [first], batched, surface }: Pick<Copies, "parts" | "batched" | "surface">, i: number) {
  if (!batched) return surface!;
  return hits.surface(first.hit!, batched.shapes[i]!.start / 3, first.decal, first.side, first.layer);
}

interface CachedOpaquePlan {
  shadows: boolean;
  bounce: boolean;
  occlusion: boolean;
  traceReflections?: boolean;
  geometry: THREE.BufferGeometry;
  material: Surface;
  /** The drawn material, where hits have one of their own. */
  shown: Surface;
  shownVer: number;
  shownSide: THREE.Side;
  pos: THREE.BufferAttribute;
  posCount: number;
  index: THREE.BufferAttribute | null;
  idxVer: number;
  idxCount: number;
  drStart: number;
  drCount: number;
  matVer: number;
  side: THREE.Side;
  roughness: number;
  metalness: number;
  clearcoat: number;
  map: THREE.Texture | null;
  roughnessMap: THREE.Texture | null;
  metalnessMap: THREE.Texture | null;
  normalMap: THREE.Texture | null;
  bumpMap: THREE.Texture | null;
  envMap: THREE.Texture | null;
  specularIntensityMap: THREE.Texture | null;
  specularColorMap: THREE.Texture | null;
  vertexColors: boolean;
  castShadow: boolean;
  receiveShadow: boolean;
  sky: Sky;
  /** `userData.threeRTTraced`. */
  traced: unknown;
  /** Met by rays without being drawn. */
  shadowOnly: boolean;
  reflectionSurface: boolean;
  draw: Drawn;
}

interface SceneInput {
  renderer: THREE.WebGPURenderer;
  device: GPUDevice;
  rays: RayScene;
  deformations: DeformationPass;
  motion?: TemporalFilter["motion"];
  shadows: boolean;
  /** So many lights with a shadow need no slots at the pixels. */
  fixedLights: number;
  /** The rays that meet effects without a `threeRTEffect`. */
  effects: NonNullable<HybridOptions["effects"]>;
  bounce: boolean;
  /** The paths meet nothing but solid surfaces. */
  solidPaths?: boolean;
  /** Rays may pass the backs of geometry that stands in for another one, and meet both sides of everything else. */
  closedProxies?: boolean;
  /** False: transparent surfaces leave the light alone. */
  tintedShadows?: boolean;
  /** Metres from which a figure's acceleration structure can lag behind its pose. */
  distantRefits?: number;
  occlusion: boolean;
  /** Occlusion rays meet only what is not of a scene whose light is known. */
  stillOcclusion?: boolean;
  reflections?: ReflectionPass;
  emitters?: ReflectionEmitters;
  traceReflections?: boolean;
  materialGuides?: boolean;
  visible?: VisibleTriangles;
  chunks?: RayChunks;
}

interface ScenePrograms {
  hits: BounceMaterials;
  effects: RayEffects;
  particles: ParticlePass;
}

export interface TraceEstimate {
  groups: boolean;
  slots: number;
}

export interface Preview extends ScenePrograms, TraceEstimate {
  vertices: Map<string, () => Shader>;
}

interface View extends ScenePrograms {
  stats: HybridStats;
  preview?: Preview;
  projections?: { mesh: THREE.Mesh; grouped: boolean }[];
  lights: Light[];
  params: ViewParams;
  inspector?: HybridInspector;
  // Shadow layers are selected by a uniform, so lamps may change order.
  routed?: boolean;
  origins: boolean;
  customOrigin?: boolean;
  projection?: MeshletView;
  velocity?: MeshletVelocity;
  seedVelocity?: boolean;
  rasterPoses?: THREE.Mesh[];
  /** The environment the rays bring. */
  sky: Sky;
  /** The camera can see sharp glass or water, and anything see-through that takes light. */
  glass: boolean;
  air: boolean;
  vertexMotion: boolean;
  pending?: ReadonlySet<number>;
}

export class SceneDraws {
  private readonly input: Readonly<SceneInput>;
  private readonly matrix = new THREE.Matrix4();
  private readonly local = new THREE.Matrix4();
  private readonly size = new THREE.Vector2();
  private readonly sectionState = {
    view: null as unknown as View,
    o: null as unknown as THREE.Mesh,
    effect: undefined as EffectObject | undefined,
    batch: undefined as ParticleBatch | undefined,
    batched: undefined as BatchedObjects | undefined,
    shadowOnly: false,
    copies: 0,
    issue: undefined as ReturnType<typeof geometryIssue>,
    instanceMorph: false,
    pose: false,
    animated: false,
    colorMorph: false,
    parts: [] as Part[],
    glass: false,
    layers: false,
    tinted: false,
    opaque: false,
    masked: false,
    decals: false,
    mirrored: false,
    triangles: 0,
  };
  /** Those of the view being gathered and drawn. A compile puts its own here. */
  camera = new CameraDraws();
  private readonly frustum = new THREE.Frustum();
  private readonly clip = new THREE.Matrix4();
  private readonly selection = new ShadowSet();
  /** What the parameters of the view have as their sun. */
  sun?: Light;
  private readonly positionGroups = new PositionGroups();
  private readonly visible: Drawn[] = [];
  /** The effects among them that rays meet, which share structures. */
  private readonly traced = new Map<ParticleBatch, Drawn>();
  /** Where in `visible` back faces are, which can be the outline of another mesh. */
  private readonly backs: number[] = [];
  private readonly geometry: RayGeometry;
  private readonly instances = new InstanceTracker();
  /** Meshes that the chunks trace: only their motion is tracked, never a slot. */
  private readonly regrouped = new InstanceTracker();
  private readonly sections = new WeakMap<object, Uint32Array>();
  private opaqueCache = new WeakMap<THREE.Mesh, CachedOpaquePlan>();
  private readonly batched = new WeakMap<THREE.BatchedMesh, BatchedObjects>();
  private shapes = new WeakMap<RayGroup, KeptShape[]>();
  private shapeRows = new WeakMap<RayGroup, KeptRow>();
  /** The slots of the shapes of a group that are as they were. */
  private steady = new Int32Array(256);
  /** The frame whose instances the ray scene has. */
  private lastBuild = -1;
  private currentFrame = 0;
  private pending = false;
  /** A mesh of `threeRTMorph` has been drawn. Its attachment stays: the pipelines depend on it. */
  private morphs = false;
  private lastScene = -1;
  private lastCamera = -1;
  private lastTarget?: THREE.RenderTarget | null;
  get frame() {
    return this.currentFrame;
  }
  constructor(input: SceneInput) {
    this.input = input;
    const { _attributes, _geometries } = geometryManagers(input.renderer);
    this.geometry = new RayGeometry(_attributes, _geometries?.attributeCall);
  }

  collect(scene: THREE.Scene, camera: THREE.Camera, view: View) {
    const { renderer, rays, motion } = this.input;
    const { hits, effects, particles, lights, params, inspector, stats, preview, routed } = view;
    const target = renderer.getRenderTarget();
    if (this.morphs && !preview) view.vertexMotion = true;
    if (!preview) {
      this.abort();
      const cut = this.lastScene !== scene.id || this.lastCamera !== camera.id || this.lastTarget !== target;
      this.lastScene = scene.id;
      this.lastCamera = camera.id;
      this.lastTarget = target;
      this.pending = true;
      lights.length = 0;
      this.visible.length = this.backs.length = 0;
      motion?.begin(cut);
      if (cut || motion?.renewed) {
        this.instances.invalidate();
        this.regrouped.invalidate();
      }
      this.geometry.begin();
      this.input.visible?.begin();
      rays.begin();
      rays.world?.beginFrame();
      this.currentFrame++;
    }
    this.camera.clear();
    this.camera.discards = hits.discards;
    const clock = rendererTime(renderer);
    const size = target ?? renderer.getDrawingBufferSize(this.size);
    effects.begin(camera, size.height);
    particles.begin(scene, camera, clock, size.width, size.height, params.normalBias);
    if (!preview) this.input.deformations.begin(scene, camera, clock);
    hits.begin(scene, camera, params, clock);
    if (view.projection?.canSimplify) view.origins = !this.input.reflections?.reuse || hits.textures.reserveOrigin();
    view.sky = tracedSky(scene, !!params.environment);
    // A shadow proxy is often on a layer the main camera never draws.
    // Defer only those meshes until we know the lights, in either scene order.
    let proxies: THREE.Mesh[] | undefined, groups: RayGroup[] | undefined;
    let sun: Light | undefined;
    // Without rays that could meet it, an effect that nobody marked is not missing anywhere.
    const unmarked = this.input.bounce ? unmarkedLimit[this.input.effects] : 0;
    if (!preview && scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    if (!preview && !camera.parent && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
    const addMesh = (o: THREE.Mesh, shadowOnly = false) => {
      if (isBatched(o)) {
        let objects = this.batched.get(o);
        if (!objects) this.batched.set(o, objects = new BatchedObjects(o));
        this.addGroup(view, objects.begin(), undefined, undefined, undefined, shadowOnly, objects);
        return;
      }
      if (!preview && !inspector && !Array.isArray(o.material)) {
        const cached = this.opaqueCache.get(o);
        if (cached?.shadowOnly === shadowOnly && this.tryCachedOpaque(view, o, cached)) return;
      }
      const groups = this.positionGroups.split(o);
      if (!groups) this.addGroup(view, o, undefined, undefined, undefined, shadowOnly);
      else {
        const skipped = stats.skippedMeshes;
        for (const group of groups.values()) this.addGroup(view, o, undefined, undefined, group, shadowOnly);
        stats.skippedMeshes = skipped + Number(stats.skippedMeshes - skipped === groups.size);
      }
    };
    const addEffect = (o: EffectObject, batch: ReturnType<ParticlePass["add"]>) => {
      if (!("reason" in batch)) return this.addGroup(view, batch.mesh, o, batch);
      const { index, attributes: { position } } = o.geometry;
      const row = inspector?.record(o, o.material as THREE.Material, -1, 0, index?.count ?? position?.count ?? 0, batch.reason);
      if (row) {
        row.issues[0].slot = batch.slot;
        row.issues[0].needs = batch.needs;
      }
      stats.skippedMeshes++;
    };
    // The sprites with a material that share a batch. Once the first one has gone through the questions below, others with
    // no settings of their own only have to join it.
    const crowds = new Map<THREE.Material, THREE.Sprite[]>();
    scene.traverseVisible(o => {
      if (isRayGroup(o)) {
        if (o.shapes.length && (this.input.shadows || this.input.bounce)) (groups ??= []).push(o);
        return;
      }
      if (!o.layers.test(camera.layers)) {
        if (
          (this.input.shadows || this.input.bounce || onlyTraced(o)) &&
          (o.castShadow || onlyTraced(o)) &&
          o instanceof THREE.Mesh &&
          !(o.material instanceof THREE.VolumeNodeMaterial) &&
          (Array.isArray(o.material) || !particleDraw(o, o.material))
        ) {
          (proxies ??= []).push(o);
          return;
        }
        if (
          inspector &&
          (o.userData.threeRTComposite === true ||
            o instanceof THREE.Points ||
            o instanceof THREE.Sprite ||
            o instanceof THREE.Line)
        )
          inspector.other(o, "camera-layers");
        return;
      }
      const plain = o instanceof THREE.Sprite && o.count === 1 && !hasSettings(o);
      if (plain) {
        const crowd = crowds.get(o.material);
        if (crowd) {
          crowd.push(o);
          return;
        }
      }
      // Match the LOD the subsequent raster projection will select.
      if (!preview && o instanceof THREE.LOD && o.autoUpdate) o.update(camera);
      if (this.input.bounce && o.userData.threeRTVolume) hits.media.add(o, o.userData.threeRTVolume, params);
      if (this.input.bounce && o instanceof THREE.Light) hits.sceneLight(o);
      if ((o as { isStillAir?: boolean }).isStillAir) this.stillLamps = (o as unknown as { lamps: THREE.PointLight[] }).lamps;
      if (isDirectLight(o)) {
        if ((this.input.shadows || this.input.bounce) && castsShadow(o)) lights.push(o);
        if (isDistant(o)) sun = sunOf(sun, o);
      }
      if (!view.air && this.input.bounce && o instanceof THREE.Mesh) view.air = this.inAir(o, camera, view);
      if (o instanceof THREE.Mesh && o.material instanceof THREE.VolumeNodeMaterial) {
        const m = o.material;
        if (!m.visible) return;
        const settings = effectSettings(o, m, unmarked);
        if (
          !this.input.bounce ||
          compositeOnly(o, m) ||
          !settings ||
          o.userData.threeRTVolume
        ) {
          inspector?.other(o, !this.input.bounce ? "effect-visibility" : "overlay");
          return;
        }
        const count = o.geometry.index?.count ?? o.geometry.getAttribute("position")?.count ?? 0;
        hits.volume(o, m, params, this.mirrored(o, m), inspector?.record(o, m, -1, 0, count));
        return;
      }
      if (o instanceof THREE.Mesh && (Array.isArray(o.material) || !particleDraw(o, o.material))) {
        if (!preview) view.projection?.rays.delete(o);
        addMesh(o);
        if (view.velocity && (!this.input.motion || !this.camera.receivers.has(o))) (view.rasterPoses ??= []).push(o);
      } else if (
        o instanceof THREE.Points ||
        o instanceof THREE.Sprite ||
        o instanceof THREE.Mesh ||
        o instanceof THREE.Line
      ) {
        const m = o.material;
        if (Array.isArray(m) || !m.visible || compositeOnly(o, m)) {
          inspector?.other(o);
          return;
        }
        const settings = effectSettings(o, m, unmarked);
        if (!settings) {
          inspector?.other(o, unmarked && effectSettings(o, m, Infinity) ? "effect-count" : undefined);
          return;
        }
        if (
          this.input.bounce &&
          blendLayer(o, m, true) &&
          (particleDraw(o, m) || (o instanceof THREE.Points && (settings.batch ?? (this.input.effects === "world" || this.mirrored(o, m)))))
        ) {
          // Diagnostics have a row for each sprite.
          const joined = o instanceof THREE.Sprite && o.count === 1 &&
            particles.join(o, m, !this.mirrored(o, m), inspector ? o : m);
          if (!Array.isArray(joined)) addEffect(o, joined || particles.add(o, m, settings));
          else if (plain && !inspector) crowds.set(m, joined);
          return;
        }
        const effect = !this.input.bounce
          ? "effect-visibility"
          : !blendLayer(o, m, true) || o instanceof THREE.Mesh || o instanceof THREE.Line
            ? "effect-blend"
            : effects.add(o as THREE.Points, m as THREE.PointsMaterial, settings);
        if (typeof effect === "string") {
          inspector?.other(o, effect);
          stats.skippedMeshes++;
        } else this.addGroup(view, effect, o);
      } else inspector?.other(o);
    });
    for (const { sprite, batch } of particles.joined()) addEffect(sprite, batch);

    const { shadows, fixedLights } = this.input;
    // Lamps can trade places where a uniform selects them. With few lights each has a place of its own in the material.
    const free = shadows && routed && lights.length > fixedLights;
    if (shadows && (free || lights.length > shadowLightCapacity)) {
      const pool = this.camera.shadowCandidates;
      for (const light of lights) pool.push(light);
      pool.sort((a, b) => a.id - b.id);
    }
    this.selection.select(lights, camera, shadowLightCapacity, !!preview, free);
    // Defer registration until the selected set is stable. Geometry masks
    // are assigned later at submission, including off-camera proxies.
    for (const [i,light] of lights.entries()) hits.writeLight(light, params.lights[i]);
    if (sun) hits.writeLight(sun, params.sun);
    else params.sun.color.fill(0);
    if (!preview) this.sun = sun;
    if (this.input.bounce) hits.finishLights(camera);
    if (proxies) for (const proxy of proxies) if (onlyTraced(proxy) || hits.shadowLayers.caster(proxy)) addMesh(proxy, true);
    if (groups) for (const group of groups) {
      const { sample, shapes } = group, at = this.visible.length;
      sample.geometry = shapes[0].geometry;
      sample.layers.mask = group.layers.mask;
      sample.castShadow = group.castShadow;
      addMesh(sample, true);
      if (preview) preview.slots += shapes.length - 1;
      else if (this.visible.length > at) this.addShapes(view, this.visible[at], group);
    }
    if (this.backs.length && !preview)
      setOutlinesApart(this.visible, this.backs, ({ parts }) => {
        for (const { diagnostic } of parts) if (diagnostic) inspector?.keep(diagnostic, "outline");
      });
    // A light can follow its caster in traversal order. Only count
    // projected shadows that survive the same layer test as submission.
    if (preview && view.projections) {
      for (const { mesh, grouped } of view.projections) {
        if (!hits.shadowLayers.caster(mesh)) continue;
        preview.slots++;
        preview.groups ||= grouped;
      }
    }
    stats.lights = this.input.shadows ? lights.length : 0;
    const s = this.sectionState;
    s.view = null as unknown as View;
    s.o = null as unknown as THREE.Mesh;
    s.effect = undefined;
    s.batch = undefined;
    s.batched = undefined;
    s.parts = [];

    return view;
  }

  private readonly visitSection: Parameters<typeof drawSections>[1] = (material, group, start, count) => {
    const s = this.sectionState;
    const { renderer, rays } = this.input;
    const { view, o, effect, batch, batched, shadowOnly, copies, issue, animated, colorMorph, parts } = s;
    const { hits, params, inspector, stats } = view;
    if (batch) count = batch.vertices;
    const decal = batch ? undefined : decalSettings(o, material);
    const shown = material as Surface;
    const traced = batch || effect ? material : hitMaterial(material);
    const m = traced as Surface;
    const layer = decal ? undefined : blendLayer(o, m, !!effect, unmarkedLimit[this.input.effects]);
    // A TSL Fn can discard inside an otherwise opaque color. Compile
    // once per layout before choosing opaque versus candidate sections.
    const placed = m.positionNode || m.vertexNode;
    const surface =
      !batch && !issue && (placed || m.colorNode || m.opacityNode || m.fragmentNode || m.alphaTestNode)
        ? hits.compileMaterial(m, o.geometry, copies, o)
        : undefined;
    const program = placed ? surface : undefined;
    const discards = !!surface?.fn?.discards;
    const vertex = program
      ? program.result?.vertex
      : !issue && (m.displacementMap || animated)
        ? this.input.deformations.displacement(m, animated)
        : undefined;
    const reason = compositeOnly(o, material)
      ? "overlay"
      : (issue ??
        (batched && group >= 0 ? "batched-mesh" : undefined) ??
        (vertex && placedVertex(o, vertex) && !rays.supportsSections ? "native-sections" : undefined) ??
        (program || m.displacementMap || animated ? deformationIssue(o, traced, vertex) : undefined) ??
        materialIssue(traced, this.input.bounce, decal, !!vertex || !!batch, layer) ??
        (layer && !this.input.bounce && !(layer !== "additive" && o.castShadow && this.input.shadows)
          ? "transparent"
          : undefined) ??
        (layer && !rays.supportsSections ? "native-sections" : undefined) ??
        (!Number.isInteger(start) ? "draw-range" : undefined) ??
        (!rays.supportsSections && (discards || group >= 0 || needsSections(o.geometry, start, count, traced))
          ? "native-sections"
          : undefined) ??
        hits.alphaIssue(traced, o.geometry, layer, copies, batch, discards, colorMorph, surface, o));
    const diagnostic = inspector?.record(effect ?? batched?.source ?? o, material, group, start, count, reason);
    if (diagnostic && batched) diagnostic.instances = copies;
    if (!shadowOnly && !reason && o.receiveShadow && this.input.shadows && !layer && !decal && !transmits(m)) {
      if (typeof shown.receivedShadowNode === "function") diagnostic?.compiled.push("receivedShadowNode");
      if (shown.receivedShadowPositionNode) {
        if (view.origins || !this.input.reflections?.reuse || hits.textures.reserveOrigin()) {
          view.origins = view.customOrigin = true;
          diagnostic?.compiled.push("receivedShadowPositionNode");
        } else if (diagnostic) {
          diagnostic.coverage = "partial";
          diagnostic.issues.push(problem("texture", "receivedShadowPositionNode", ["shadow origin texture budget"]));
        }
      }
    }
    if (diagnostic && !reason && o.castShadow && m.castShadowNode && !renderer.shadowMap.transmitted) {
      diagnostic.coverage = "partial";
      diagnostic.issues.push(problem("shadow-transmission", "castShadowNode"));
    }
    if (diagnostic && effect) {
      diagnostic.instances = batch?.count ?? (o as THREE.InstancedMesh).count;
      if (batch && !reason)
        diagnostic.compiled.push(
          ...batch.plan.program.used.filter(slot =>
            ["positionNode", "scaleNode", "rotationNode", "sizeNode", "vertexNode"].includes(slot)
          )
        );
    }
    if (diagnostic && reason === "custom-alpha" && !batch) {
      const entry = surface ?? hits.compileMaterial(m, o.geometry, copies, o);
      const failed = missingCoverage(entry.result);
      diagnostic.issues[0].slot = failed?.slot;
      diagnostic.issues[0].needs = failed?.needs ?? [entry.failure ?? "camera-only coverage"];
    }
    if (diagnostic && program && (reason === "positionNode" || reason === "vertexNode")) {
      diagnostic.issues[0].slot = reason;
      diagnostic.issues[0].needs = program.result?.dropped.find(d => d.slot === reason)?.needs ?? [
        program.failure ?? (vertex ? "a mesh of its own (back faces are the outline of another one or a sky)" : "unknown vertex input"),
      ];
    }
    if (reason) return;
    if (!layer || !((effect || !blendLayer(o, m)) && this.mirrored(effect ?? o, m))) s.mirrored = false;
    // Transmissive surfaces participate in secondary paths only.
    if (decal) {
      if (diagnostic) diagnostic.role = "decal";
      params.decalDepth = Math.max(params.decalDepth, decal.depth);
      hits.decals = s.decals = true;
      stats.decalGroups++;
    } else if (layer) {
      s.layers = true;
      s.tinted ||= layer !== "additive" && o.castShadow && this.input.tintedShadows !== false;
      stats.transparentGroups++;
      if (diagnostic) {
        diagnostic.role = effect ? "effect" : "blend";
        diagnostic.coverage = "partial";
        diagnostic.issues.push(problem(effect ? "effect" : "blend"));
        if (effect && m.alphaToCoverage) diagnostic.issues.push(problem("effect-coverage", "alphaToCoverage"));
      }
    } else if (transmits(m)) s.glass = true;
    else s.opaque = true;
    if (m.castShadowNode && o.castShadow && renderer.shadowMap.transmitted && this.input.tintedShadows !== false) s.tinted = true;
    if (diagnostic) {
      for (const slot of ["alphaHash", "alphaToCoverage", "wireframe"] as const) {
        if (!m[slot] || (effect && slot === "alphaToCoverage")) continue;
        diagnostic.coverage = "partial";
        diagnostic.issues.push(problem("ray-coverage", slot));
      }
      if (layer === "custom") diagnostic.issues.push(problem("blend-rgb", "blending"));
    }
    if (discards) hits.discards.add(traced);
    if (discards || rayCutout(traced)) {
      s.masked = true;
      stats.maskedGroups++;
    }
    if (group >= 0) stats.materialGroups++;
    s.triangles += count / 3;
    // The screen-facing quad is generated geometry. An observer on the
    // opposite side of the camera still sees the front of a billboard.
    // Preserve the side of real meshes and explicit back-face draws.
    const side = effect && traced.side === THREE.FrontSide ? THREE.DoubleSide : traced.side;
    if (diagnostic && shadowOnly) diagnostic.role = "shadow";
    parts.push({
      material,
      traced,
      group,
      start,
      count,
      diagnostic,
      program: surface,
      decal,
      layer,
      side,
      discards,
      vertex: vertex ?? undefined,
    });
  };

  /** Whether only the rays for reflections meet this effect. */
  private mirrored(o: THREE.Object3D, m: THREE.Material) {
    return this.input.effects === "reflections" && !effectSettings(o, m);
  }

  // Classify sections first. A failed material must not turn the other
  // sections of the same mesh into opaque occluders.
  private selectSections(
    view: View,
    o: THREE.Mesh,
    effect?: EffectObject,
    batch?: ParticleBatch,
    split?: PositionGroup,
    shadowOnly = false,
    batched?: BatchedObjects
  ) {
    const copies = drawInstances(o);
    // Three emits no draw for an empty instance range. Skip it before
    // compiling a material or retaining the previous frame's geometry.
    if (!copies) return;
    const issue = geometryIssue(o);
    const instanceMorph = o instanceof THREE.InstancedMesh && !!o.morphTexture;
    const pose = !issue && !batch && meshPose(o, this.input.device.limits);
    // Vertices that only the GPU has take the same way as those of a pose.
    const animated = instanceMorph || pose || (!issue && !batch && !effect && storedVertices(o.geometry));
    const colorMorph = animated && !!o.geometry.morphAttributes.color?.length;
    const s = this.sectionState;
    s.view = view;
    s.o = o;
    s.effect = effect;
    s.batch = batch;
    s.batched = batched;
    s.shadowOnly = shadowOnly;
    s.copies = copies;
    s.issue = issue;
    s.instanceMorph = instanceMorph;
    s.pose = pose;
    s.animated = animated;
    s.colorMorph = colorMorph;
    s.parts = [];
    s.glass = s.layers = s.tinted = s.opaque = s.masked = s.decals = false;
    s.mirrored = true;
    s.triangles = 0;
    if (split) for (const d of split.draws) this.visitSection(d.material, d.group, d.start, d.count);
    else drawSections(o, this.visitSection);
    if (!s.parts.length) {
      view.stats.skippedMeshes++;
      return;
    }
    return s;
  }

  /** Fast steady-frame path for rigid single-material standard opaque meshes.
   *  Validates every mutable geometry, material, flag and userData dependency
   *  before reusing the cached classification plan (fail-closed on any edit). */
  private tryCachedOpaque(view: View, o: THREE.Mesh, c: CachedOpaquePlan): boolean {
    const g = o.geometry;
    const shown = o.material as Surface;
    const m = hitMaterial(shown) as Surface;
    if (g !== c.geometry || shown !== c.shown || m !== c.material) return false;
    if (shown !== m && (shown.version !== c.shownVer || shown.side !== c.shownSide || !plainlyDrawn(shown))) return false;
    const { shadows, bounce, occlusion, traceReflections } = this.input;
    if (
      c.shadows !== shadows ||
      c.bounce !== bounce ||
      c.occlusion !== occlusion ||
      c.traceReflections !== traceReflections
    ) return false;
    if (
      g.drawRange.start !== c.drStart ||
      g.drawRange.count !== c.drCount ||
      g.getAttribute("position") !== c.pos ||
      !(c.pos.array instanceof Float32Array) ||
      c.pos.count !== c.posCount ||
      g.index !== c.index ||
      (c.index && (c.index.version !== c.idxVer || c.index.count !== c.idxCount || c.index.usage === THREE.DynamicDrawUsage)) ||
      g.morphAttributes.position?.length ||
      geometryIssue(o)
    )
      return false;
    if (
      m.version !== c.matVer ||
      (m.isNodeMaterial && shown === m && !c.shadowOnly) ||
      materialIssue(m, bounce) ||
      rayCutout(m) ||
      transmits(m) ||
      m.colorNode ||
      m.fragmentNode ||
      m.opacityNode ||
      m.castShadowPositionNode ||
      !m.visible ||
      m.transparent ||
      !m.depthWrite ||
      !m.depthTest ||
      !m.colorWrite ||
      m.stencilWrite ||
      m.polygonOffset ||
      m.blending !== THREE.NormalBlending ||
      m.side !== c.side ||
      m.alphaMap ||
      m.roughness !== c.roughness ||
      m.metalness !== c.metalness ||
      m.clearcoat !== c.clearcoat ||
      m.map !== c.map ||
      m.roughnessMap !== c.roughnessMap ||
      m.metalnessMap !== c.metalnessMap ||
      m.normalMap !== c.normalMap ||
      m.bumpMap !== c.bumpMap ||
      m.envMap !== c.envMap ||
      m.specularIntensityMap !== c.specularIntensityMap ||
      m.specularColorMap !== c.specularColorMap ||
      m.vertexColors !== c.vertexColors ||
      m.userData.threeRTComposite === true ||
      m.userData.threeRTDecal ||
      m.onBeforeRender !== THREE.Material.prototype.onBeforeRender
    )
      return false;
    if (
      o.castShadow !== c.castShadow ||
      o.receiveShadow !== c.receiveShadow ||
      o.userData.threeRTTraced !== c.traced ||
      o.userData.threeRTComposite === true ||
      o.userData.threeRTDecal ||
      o.onBeforeRender !== THREE.Object3D.prototype.onBeforeRender ||
      o.morphTargetInfluences?.length ||
      (o instanceof THREE.InstancedMesh && o.morphTexture) ||
      c.sky !== view.sky
    )
      return false;
    const copies = drawInstances(o);
    if (!copies) return true;
    if (!c.shadowOnly) this.camera.receivers.set(o, shown);
    const { draw } = c, part = draw.parts[0];
    if (!draw.mask && !this.input.motion) return true;
    part.hit = draw.mask && this.input.bounce ? view.hits.reserve(m, g, o, part, undefined, undefined, false, g) : undefined;
    part.history = undefined;
    if (c.shadowOnly) {
      this.visible.push(draw);
      return true;
    }
    if (this.input.materialGuides && !this.camera.albedoSurfaces.has(shown) && supportsAlbedo(shown, o)) this.camera.albedoSurfaces.add(shown);
    if (c.reflectionSurface) {
      view.stats.reflectionGuide = true;
      this.camera.reflectionSurfaces.add(shown);
    }
    if (part.side === THREE.BackSide) this.backs.push(this.visible.length);
    this.visible.push(draw);
    return true;
  }

  /** The records of all shapes of a group. `draw` is that of its sample. */
  private addShapes({ hits }: View, draw: Drawn, group: RayGroup) {
    const { parts, sections, deformed, geometry } = draw, [{ hit }] = parts;
    if (parts.length > 1 || sections || deformed || geometry !== group.sample.geometry || hit?.extra || hit?.copies || hit?.attr?.wire) {
      this.visible.pop();
      if (!refused.has(group)) console.warn("ThreeRT: the material of a RayGroup has to be opaque, and to leave its vertices where they are.");
      refused.add(group);
      return;
    }
    draw.group = group;
    let kept = this.shapes.get(group);
    if (!kept) this.shapes.set(group, kept = []);
    for (const shape of group.shapes) {
      let k = kept[shape.id];
      if (k?.shape !== shape) kept[shape.id] = k = { shape, frame: -1, slot: -1, met: 0, built: -1, since: Infinity, normal: -1, corner: -1, triangles: 0 };
      k.hit = hit && hits.like(hit, shape.geometry, k.hit);
    }
  }

  /** The shapes of a group: those that are as they were keep their places. */
  private submitShapes({ hits, stats }: View, { group, parts: [part] }: Drawn, mask: number) {
    const { rays, renderer, visible: seen } = this.input, { frame, lastBuild } = this;
    const { shapes, id } = group!, kept = this.shapes.get(group!)!, follows = !!rays.retain && this.instances.follows(frame);
    const same = this.sameRow(group!, part, follows);
    if (this.steady.length < shapes.length) this.steady = new Int32Array(shapes.length * 2);
    const { steady } = this;
    let still = 0, highest = -1, triangles = 0, count = 0;
    for (const shape of shapes) {
      const k = kept[shape.id], met = shape.met ? mask : 0, { hit } = k;
      if (k.frame === lastBuild) k.built = lastBuild;
      // The ray scene stays as it is through frames that were given up.
      if (lastBuild < 0 || k.built !== lastBuild) {
        // A streamed one lets go of its buffers once it is built. They come again, and the shape with them.
        const { geometry } = shape;
        if (isStreamed(geometry) && !geometry.solid()) continue;
        k.since = frame;
      } else if (frame - k.since >= BUILT) {
        k.since = Infinity;
        const { geometry } = shape;
        if (isStreamed(geometry)) geometry.built();
      }
      const stays = follows && k.frame === frame - 1;
      if (stays && k.met === met) steady[still++] = k.slot;
      else {
        const { geometry } = shape, position = geometry.getAttribute("position") as THREE.BufferAttribute, { index } = geometry;
        this.geometry.track(geometry, position, index);
        k.slot = rays.add(id * 0x100000 + shape.id, attributeBuffer(renderer, position, 1), position.count, position.version,
          index && attributeBuffer(renderer, index, 2), index?.count ?? 0, index?.array.BYTES_PER_ELEMENT ?? 0, index?.version ?? 0,
          met, shape.matrix.elements);
        k.met = met;
        k.triangles = (index?.count ?? position.count) / 3;
      }
      k.frame = frame;
      if (k.slot > highest) highest = k.slot;
      if (hit) {
        // Only a row that is not as it was goes to the GPU.
        const normal = hit.normal?.offset ?? -1, corner = hit.attr?.offset ?? -1;
        if (!same || !stays || k.normal !== normal || k.corner !== corner) {
          hits.add(hits.surface(hit, 0, undefined, part.side), k.slot);
          k.normal = normal;
          k.corner = corner;
        }
      }
      count++;
      triangles += k.triangles;
    }
    if (highest < 0) return;
    if (still) {
      if (rays.retainRange) rays.retainRange(steady, 0, still);
      else for (let i = 0; i < still; i++) rays.retain!(steady[i]);
    }
    if (part.hit) hits.retain(highest);
    // They are nothing to a camera ray, as every slot is until something says otherwise.
    seen?.occupy(highest, 0);
    stats.reusedInstances += still;
    stats.instances += count;
    stats.triangles += triangles;
  }

  /** Whether the rows of a group's shapes differ from those of the last frame in their addresses at most. */
  private sameRow(group: RayGroup, { hit, side }: Part, follows: boolean) {
    if (!hit) return true;
    const { values, shadowReceiver } = hit;
    const row = this.shapeRows.get(group);
    if (!row || row.values.length !== values.length) {
      this.shapeRows.set(group, { values: values.slice(), side, receiver: shadowReceiver, frame: this.frame });
      return false;
    }
    let same = follows && row.frame === this.frame - 1 && row.side === side && row.receiver === shadowReceiver;
    for (let i = 0; same && i < values.length; i++) same = row.values[i] === values[i];
    row.frame = this.frame;
    if (same) return true;
    row.values.set(values);
    row.side = side;
    row.receiver = shadowReceiver;
    return false;
  }

  /** Whether the camera sees something see-through here that takes light. */
  private inAir(o: THREE.Mesh, camera: THREE.Camera, { sky }: View) {
    const lit = (m: THREE.Material) => m.visible && m.opacity > 0 && takesAirLight(m, sky);
    if (Array.isArray(o.material) ? !o.material.some(lit) : !lit(o.material)) return false;
    return !o.frustumCulled || this.frustum.setFromProjectionMatrix(this.clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem, camera.reversedDepth).intersectsObject(o);
  }

  private addPanes(view: View, o: THREE.Mesh, parts: readonly Part[]) {
    const { draws, mapped } = this.camera.panes;
    for (const { material } of parts) {
      const sharp = reflectivePane(material, view.sky) && sharpPane(material, o);
      if (!sharp) continue;
      view.glass = true;
      const selected = draws.get(o);
      if (selected) selected.add(material);
      else draws.set(o, new Set([material]));
      if (sharp === "some") mapped.add(material);
    }
  }

  private addGroup(
    view: View,
    o: THREE.Mesh,
    effect?: EffectObject,
    batch?: ParticleBatch,
    split?: PositionGroup,
    shadowOnly = false,
    batched?: BatchedObjects
  ) {
    const { rays, motion } = this.input;
    const { hits, inspector, stats, preview } = view;
    const { visible, camera: { receivers: meshes, reflectionSurfaces, albedoSurfaces } } = this;
    const owner = split?.owner ?? o;
    /** What the camera draws. */
    const drawn = batched?.source ?? o;
    const selection = this.selectSections(view, o, effect, batch, split, shadowOnly, batched);
    if (!selection) return;
    const {
      parts,
      copies,
      instanceMorph,
      pose,
      animated,
      colorMorph,
      glass,
      layers,
      tinted,
      opaque,
      masked,
      decals,
      mirrored,
      triangles,
    } = selection;
    if (opaque && !shadowOnly) {
      if (!split && parts.length === 1) meshes.set(drawn, parts[0].material);
      else {
        const previous = meshes.get(drawn);
        const receivers = previous instanceof Set ? previous : new Set<THREE.Material>();
        for (const part of parts)
          if (!part.layer && !part.decal && !transmits(part.traced)) receivers.add(part.material);
        meshes.set(drawn, receivers);
      }
    }
    // The light of a prepared scene has its own shade in it.
    const still = !!this.input.stillOcclusion && (o.userData.threeRTStill === true || (parts[0].material as THREE.Material).userData.stillLit === true);
    // Bit 2 identifies solid occluders for both AO and a soft particle's
    // depth query. It must work with AO disabled and omit other emitters.
    let mask =
      (((opaque && o.castShadow) || tinted) && (this.input.shadows || this.input.bounce) ? 1 : 0) |
      (opaque && !still && (this.input.occlusion || this.input.bounce) ? 2 : 0) |
      ((opaque || glass || layers) && this.input.bounce ? 4 : 0) |
      (decals ? 8 : 0);
    // Pre-filter whole instances after either path budget runs out.
    // Both exhausted selects the existing solid mask. Only mixed draws
    // still need to reject individual candidate sections.
    if (this.input.bounce && !this.input.solidPaths && (opaque || layers)) mask |= 16;
    if (this.input.bounce && (opaque || glass)) mask |= 32;
    if (mirrored) mask = (mask & 1) | (this.input.bounce ? mirrorMask : 0);
    if (masked && mask & 1 && (!this.input.bounce || this.input.solidPaths)) mask |= cutoutMask;
    // On a layer the camera does not draw: a shadow, or all that rays meet of something drawn from other meshes.
    if (shadowOnly) {
      if (!onlyTraced(o)) mask &= 1;
      if (!mask) return;
    }
    // Drawn, but met by no ray: small parts whose shape another mesh's geometry already has.
    if (o.userData.threeRTTraced === false) mask = 0;
    // The camera places the vertices of a batch itself.
    if (batched && !mask) parts[0].vertex = undefined;
    /** Its objects have vertices of their own. */
    const apart = !!batched && !!parts[0].vertex && placedVertex(o, parts[0].vertex);
    if (apart) hits.runs = true;
    // A receiver-only mesh still needs its deformed positions in the prepass.
    if (!mask && !motion && !parts[0].vertex) return;
    const track = !shadowOnly && !!motion && opaque && !!parts[0].vertex && (!batched || apart);
    const ranges = batched && !preview ? batched.ranges() : parts;
    if (!ranges.length) return;
    const source =
      preview || batch ? o.geometry : this.geometry.align(owner, animated ? o.geometry : this.geometry.get(o), ranges);
    const mixedGlass = glass && (opaque || layers || tinted);
    const previous = this.sections.get(owner);
    // Each object of a batch has the section of its shape.
    const sections = preview || batched ? undefined : sectionPacket(source, parts, mixedGlass, previous);
    if (sections && sections !== previous) this.sections.set(owner, sections);
    // It also matters to a program that reads it (`batchColor`).
    const fades = !!batched?.tinted && (layers || glass || masked ||
      !!hits.compileMaterial(parts[0].traced as Surface, o.geometry, drawInstances(o), o).fn?.inputs.tint);
    if (batched && !preview) {
      batched.place(parts[0], mixedGlass, fades);
      if (apart || (parts[0].traced as Surface).castShadowPositionNode) batched.arrange();
      if (apart && !batched.mesh.layout.vertices) return;
    }
    let geometry = source;
    let deformed: ReturnType<DeformationPass["add"]>;
    const first = parts[0].traced as Surface;
    if (!preview && parts[0].vertex) {
      deformed = this.input.deformations.add(
        o,
        geometry,
        first,
        parts[0].vertex,
        false,
        sections,
        owner,
        pose,
        track,
        parts
      );
      if (!deformed) {
        stats.skippedMeshes++;
        const receivers = meshes.get(o);
        if (receivers instanceof Set) receivers.delete(parts[0].material);
        else meshes.delete(o);
        for (const part of parts) if (part.diagnostic) inspector?.reject(part.diagnostic, "position-data");
        return;
      }
      geometry = deformed.geometry;
      for (const part of parts) {
        if (first.displacementMap) part.diagnostic?.compiled.push("displacementMap");
        if (first.positionNode) part.diagnostic?.compiled.push("positionNode");
        if (first.vertexNode) part.diagnostic?.compiled.push("vertexNode");
        if (instanceMorph) part.diagnostic?.compiled.push("morphTexture");
        if (pose && o instanceof THREE.SkinnedMesh) part.diagnostic?.compiled.push("skinning");
        if (pose && o.morphTargetInfluences?.length) part.diagnostic?.compiled.push("morphTargetInfluences");
        if (colorMorph && part.traced.vertexColors) part.diagnostic?.compiled.push("morphColor");
      }
    }
    // The vertices of `threeRTMorph` move in the drawing pipeline, and the G-buffer tells how far.
    if (!preview && !shadowOnly && motion && !this.morphs) this.morphs = parts.some(p => !!p.material.userData?.threeRTMorph);
    // The camera still draws the see-through surface itself. This only finds the light for its reflection.
    if ((layers || glass) && this.input.traceReflections && !shadowOnly && !effect && !batch) this.addPanes(view, drawn, parts);
    if (this.morphs || (preview ? track : deformed?.track)) view.vertexMotion = true;
    const participates = mask !== 0;
    // A shadow projection replaces positionNode in local space. It must
    // neither move the camera mesh nor be intersected by AO and mirrors.
    let shadowVertex: Part["vertex"];
    let hasCastShadowPos = !!first.castShadowPositionNode;
    if (!hasCastShadowPos && parts.length > 1) {
      for (let i = 1; i < parts.length; i++) {
        if ((parts[i].traced as Surface).castShadowPositionNode) { hasCastShadowPos = true; break; }
      }
    }
    if (mask & 1 && hasCastShadowPos) {
      const same = first.castShadowPositionNode && first.castShadowPositionNode === first.positionNode && !first.vertexNode;
      const compiled = hits.compileMaterial(first, o.geometry, copies, o).result;
      const projection = compiled?.shadowVertex;
      const issue = deformationIssue(o, first, projection);
      const placed = !!projection && placedVertex(o, projection);
      if (placed && batched) hits.runs = true;
      if (!same && !issue && projection && (!placed || rays.supportsSections)) {
        shadowVertex = projection;
        if (preview) {
          (view.projections ??= []).push({ mesh: o, grouped: placed || parts.length > 1 });
          mask &= ~1;
        }
      }
      const caster = !preview && shadowVertex
        ? this.input.deformations.add(o, source, first, shadowVertex, true, sections, owner, pose, false, parts)
        : undefined;
      for (const part of parts) {
        const row = part.diagnostic;
        const slot = "castShadowPositionNode";
        if (!row || !(part.traced as Surface)[slot]) continue;
        if ((same || caster) && part.traced === first) row.compiled.push(slot);
        else {
          row.coverage = "partial";
          const needs = compiled?.dropped.find(d => d.slot === slot)?.needs;
          row.issues.push(problem("node", slot, needs ?? [issue ?? "shadow position data"]));
        }
      }
      if (caster) {
        const projected: Part[] = [];
        for (const part of parts) {
          const hit = hits.reserve(
            part.traced,
            caster.geometry,
            o,
            part,
            undefined,
            batched ? undefined : caster.instances?.count,
            colorMorph,
            source
          );
          caster.register(hit);
          projected.push({ ...part, diagnostic: undefined, hit });
        }
        visible.push({
          o,
          owner,
          geometry: caster.geometry,
          mask: 1,
          parts: projected,
          sections,
          triangles,
          deformed: caster,
          batched,
          shadowOnly: true,
        });
        mask &= ~1;
      }
    }
    if (layers && mask) hits.layers = true;
    if (fades && mask) hits.fades = true;
    if (tinted) hits.tintedShadows = true;
    if (participates && (layers || masked || (glass && opaque) || (decals && (glass || opaque))))
      hits.candidates = true;
    if (participates && opaque && (layers || masked || glass || decals)) hits.solidCandidates = true;
    if (participates && (this.input.bounce || masked || layers)) {
      for (const part of parts) {
        part.hit = hits.reserve(
          part.traced,
          geometry,
          o,
          part,
          batch,
          batched ? undefined : deformed?.instances?.count,
          colorMorph,
          source
        );
        if (batch && batch.plan.program.surface && !part.hit.info.fn) {
          stats.skippedMeshes++;
          if (part.diagnostic) inspector?.reject(part.diagnostic, "effect-input");
          batch.block = undefined;
          return;
        }
        deformed?.register(part.hit);
      }
    }
    // A compiled Fn can reveal camera callbacks hidden by a closure.
    // Decide once per draw and use the same selection for the prepass.
    let reflectionSurface = false;
    const albedo = this.input.materialGuides && !effect && !batch;
    if ((this.input.traceReflections || albedo) && opaque && !shadowOnly) {
      for (const part of parts) {
        if (part.layer || part.decal || transmits(part.traced)) continue;
        const updates = part.traced === part.material && part.hit?.info.entry.result?.cameraUpdates;
        if (albedo && !updates && !albedoSurfaces.has(part.material) && supportsAlbedo(part.material, o))
          albedoSurfaces.add(part.material);
        if (!this.input.traceReflections) continue;
        let input = reflectionInput(part.material, view.sky, o);
        if (input === "surface" && updates) input = "fallback";
        if (part.diagnostic) part.diagnostic.reflectionInput = input;
        if (input === "surface") {
          stats.reflectionGuide = true;
          reflectionSurface = true;
          reflectionSurfaces.add(part.material);
        }
      }
    }
    if (preview) {
      // Placed geometry shares a slot across all copies. Rigid instances
      // each need a transform in the secondary hit queue.
      const placed = !!parts[0].vertex && placedVertex(o, parts[0].vertex);
      if (mask) preview.slots += !placed && o instanceof THREE.InstancedMesh ? copies : 1;
      for (const vertex of [parts[0].vertex, shadowVertex]) {
        if (vertex)
          this.input.deformations.preview(
            preview.vertices,
            o,
            first,
            vertex,
            parts.map(part => part.hit),
            vertex !== parts[0].vertex,
            owner,
            pose,
            track && vertex === parts[0].vertex
          );
      }
      if (mask) preview.groups ||= (parts.length > 1 || placed || !!batch) && !!parts[0].hit;
      return;
    }
    if (effect) stats.effectInstances += batch?.count ?? (o as THREE.InstancedMesh).count;
    if (batch) stats.particleBatches++;
    const solid = opaque && !(layers || glass || decals || masked || tinted || effect || batch || shadowOnly);
    // Shadow rays that cull pass the backs of the proxies only: what moves among them may be open below, as a car is.
    const culled = this.input.closedProxies ? o.userData.threeRTTraced === "only" : mask & 2 || still;
    const faces = mask && culled && rays.supportsSides ? facesOf(parts, parts.length > 1 || !!deformed?.instances) : 0;
    if (parts[0].side === THREE.BackSide) this.backs.push(visible.length);
    visible.push({ o, owner, geometry, mask, faces, parts, sections, triangles, deformed, batch, batched, shadowOnly, solid });
    if (
      !inspector &&
      !effect &&
      !batch &&
      !batched &&
      !split &&
      !Array.isArray(o.material) &&
      !(o instanceof THREE.SkinnedMesh) &&
      !o.morphTargetInfluences?.length &&
      !(o instanceof THREE.InstancedMesh && o.morphTexture) &&
      o.onBeforeRender === THREE.Object3D.prototype.onBeforeRender &&
      parts.length === 1 &&
      opaque &&
      !layers &&
      !glass &&
      !decals &&
      !masked &&
      !tinted &&
      !parts[0].vertex &&
      !hasCastShadowPos &&
      !sections &&
      source === o.geometry &&
      geometry === o.geometry
    ) {
      const m = parts[0].traced as Surface;
      const shown = parts[0].material as Surface;
      const pos = o.geometry.getAttribute("position");
      const idx = o.geometry.index;
      if (
        // Nodes of a drawn material can call for the camera, which is known once they are compiled.
        (!m.isNodeMaterial || ((shadowOnly || shown !== m) && !m.colorNode && !m.opacityNode && !m.fragmentNode)) &&
        (shown === m || plainlyDrawn(shown)) &&
        m.onBeforeRender === THREE.Material.prototype.onBeforeRender &&
        !m.displacementMap &&
        !m.alphaMap &&
        pos instanceof THREE.BufferAttribute &&
        pos.array instanceof Float32Array &&
        !(pos instanceof THREE.StorageBufferAttribute) &&
        !(pos instanceof THREE.InstancedBufferAttribute) &&
        (!idx || idx.usage !== THREE.DynamicDrawUsage)
      ) {
        const cachedPart: Part = {
          material: parts[0].material,
          traced: parts[0].traced,
          group: parts[0].group,
          start: parts[0].start,
          count: parts[0].count,
          side: parts[0].side,
          discards: false,
        };
        this.opaqueCache.set(o, {
          shadows: this.input.shadows,
          bounce: this.input.bounce,
          occlusion: this.input.occlusion,
          traceReflections: this.input.traceReflections,
          traced: o.userData.threeRTTraced,
          shadowOnly,
          geometry: o.geometry,
          material: m,
          shown,
          shownVer: shown.version,
          shownSide: shown.side,
          pos,
          posCount: pos.count,
          index: idx,
          idxVer: idx?.version ?? 0,
          idxCount: idx?.count ?? 0,
          drStart: o.geometry.drawRange.start,
          drCount: o.geometry.drawRange.count,
          matVer: m.version,
          side: m.side,
          roughness: m.roughness,
          metalness: m.metalness,
          clearcoat: m.clearcoat,
          map: m.map,
          roughnessMap: m.roughnessMap,
          metalnessMap: m.metalnessMap,
          normalMap: m.normalMap,
          bumpMap: m.bumpMap,
          envMap: m.envMap,
          specularIntensityMap: m.specularIntensityMap,
          specularColorMap: m.specularColorMap,
          vertexColors: m.vertexColors,
          castShadow: o.castShadow,
          receiveShadow: o.receiveShadow,
          sky: view.sky,
          reflectionSurface,
          draw: { o, owner: o, geometry: o.geometry, mask, faces, parts: [cachedPart], triangles, shadowOnly, solid: !shadowOnly },
        });
      }
    }
  }

  // Estimate the full scene before excluding pending materials. Submission
  // still checks transforms, shadow layers and the actual (possibly sparse) slots.
  pendingLayout(hits: BounceMaterials): TraceEstimate {
    let groups = false, slots = 0;
    for (const { o, parts, deformed, mask, group } of this.visible) {
      if (!mask || (mask === 1 && !hits.shadowLayers.caster(o))) continue;
      groups ||= !!parts[0].hit && (parts.length > 1 || !!deformed?.instances);
      if (group) slots += group.shapes.length;
      else slots += !deformed?.instances && o instanceof THREE.InstancedMesh ? drawInstances(o) : 1;
    }
    return { groups, slots };
  }

  /** Those in the light of a prepared scene. */
  stillLamps: readonly THREE.PointLight[] = [];
  private readonly poses = new WeakMap<THREE.Mesh, { geometry: THREE.BufferGeometry; revision: number }>();
  /** The revision of a figure's positions to trace: the latest near the camera, else that of a recent frame. */
  private pose(o: THREE.Mesh, geometry: THREE.BufferGeometry, revision: number, camera: THREE.Camera, near: number) {
    const traced = this.poses.get(o);
    const a = o.matrixWorld.elements, b = camera.matrixWorld.elements;
    const distance = Math.hypot(a[12] - b[12], a[13] - b[13], a[14] - b[14]);
    const period = distance < near ? 1 : distance < 3 * near ? 2 : 4;
    if (traced?.geometry === geometry && (this.frame + o.id) % period) return traced.revision;
    if (traced) {
      traced.geometry = geometry;
      traced.revision = revision;
    } else this.poses.set(o, { geometry, revision });
    return revision;
  }

  submit(camera: THREE.Camera, view: View) {
    const { renderer, rays, motion } = this.input;
    const { matrix, local, visible } = this;
    const { hits, inspector, stats, particles, pending } = view;
    const emitters = this.input.emitters;
    if (this.input.stillOcclusion) writeMovers(view.params, visible);
    emitters?.begin();
    const waiting = pending && new Set<THREE.Mesh>();
    const chunks = view.projection || inspector ? undefined : this.input.chunks;
    if (!chunks) this.input.chunks?.suspend();
    chunks?.arrange(visible, ({ o, mask, faces = 0 }) => {
      const met = parked(o) ? 0 : mask & 1 ? (mask & ~1) | hits.shadowLayers.caster(o) : mask;
      return met && met | faces;
    });
    for (const draw of visible) {
      const {
        o,
        owner,
        geometry,
        mask: categories,
        faces = 0,
        parts,
        sections,
        triangles,
        deformed,
        shadowOnly,
        solid,
        batch: particle,
        batched,
      } = draw;
      // Filter just the shadow bit. A camera-visible mesh can still be hit
      // by AO and reflection rays when a light excludes its layer.
      let mask = categories & 1 ? (categories & ~1) | hits.shadowLayers.caster(o) : categories;
      // A cutout with no compiled case must not block rays as a solid.
      // Preserve its camera draw, animation and history. Exclude the entire
      // instance when any of its material sections needs the new switch.
      if (mask && pending && waits(parts, pending)) {
        mask = 0;
        waiting?.add(o);
        for (const part of parts) if (part.diagnostic) inspector?.reject(part.diagnostic, "surface-compiling");
      }
      // An instance of no category is in the scene and out of every ray's way.
      const met = parked(o) || !mask ? 0 : mask | faces;
      if (draw.group) {
        this.submitShapes(view, draw, met);
        continue;
      }
      if (inspector)
        for (const part of parts) {
          if (part.diagnostic && part.hit)
            hits.describe(inspector, part.diagnostic, part.traced, geometry, part.hit.info);
        }
      if (particle) {
        // Its hits are all there is of it. They share ray structures, which are known after the last one.
        if (!met) continue;
        this.traced.set(particle, draw);
        particles.sets.add(particle, met, particle.moves || usesObject(parts[0].hit!.info.fn));
        continue;
      }
      const p = geometry.getAttribute("position") as THREE.BufferAttribute;
      const placed = deformed?.instances;
      // Its vertices are finite, so the triangles stay the same ones. The
      // native side separately checks topology and indices.
      // The shapes that the objects of a batch share are like those of any other geometry.
      const deforming = !!deformed && (!batched || !!placed) &&
        (o instanceof THREE.SkinnedMesh && !placed && !parts[0].vertex && !o.morphTargetInfluences?.length ? "skin" : true);
      const idx = placed?.index ?? geometry.index;
      if (mask) this.geometry.track(o.geometry, deformed ? undefined : p, idx);
      const positions = mask ? (deformed?.buffer ?? attributeBuffer(renderer, p, 1)) : null;
      const indices = mask && idx ? attributeBuffer(renderer, idx, 2) : null;
      const instances = o instanceof THREE.InstancedMesh ? o : null;
      const tint = instances?.instanceColor;
      const count = placed?.count ?? (instances ? drawInstances(instances) : 1);
      const rayIds = !shadowOnly && !placed && view.origins && view.projection?.canSimplify && o.userData.threeRTTraced !== false
        ? view.projection.instances(o, count) : undefined;
      const array = Array.isArray(o.material);
      const first = parts[0];
      const seen = this.input.visible;
      let emitter: ReturnType<ReflectionEmitters["prepare"]>, glow = 0;
      if (emitters && (met & 4) && parts.length === 1 && !deformed && first.hit) {
        const { values, info } = first.hit;
        // Spend directional samples on HDR sources. Ordinary surface
        // colours and weak self-lighting keep the same sample pattern
        // whether the mesh is rigid, baked or deformed on the GPU.
        const power = Math.max(values[4], values[5], values[6]);
        if (!info.fn && power > 1) {
          if (batched) glow = power;
          else emitter = emitters.prepare(geometry, power, count, first.start, first.count);
        }
      }
      // A material used by several groups shares a single motion identity.
      const tracks = array && motion ? new Map<THREE.Material, NonNullable<Part["history"]>>() : undefined;
      if (motion && !shadowOnly)
        for (const part of parts) {
          if (part.decal || part.layer || transmits(part.traced)) continue;
          part.history = tracks?.get(part.material) ?? motion.register(o, count, array ? part.material : undefined, !!placed && !batched);
          tracks?.set(part.material, part.history);
          if (batched) motion.drawnBy(batched.source, part.history);
        }
      const history = first.history;
      // The parts of a mesh move as one.
      const pose: Part["history"] = history ?? tracks?.values().next().value;
      if (view.velocity && motion && !shadowOnly && !deformed && !placed && this.camera.receivers.has(o)) {
        for (const part of parts) if (part.history)
          view.velocity.add(o, count, part.history.offset, view.seedVelocity ? part.history.instances : undefined,
            view.seedVelocity ? last => this.instances.poses(o, this.frame, last) : undefined);
      }
      // DynamicDrawUsage re-uploads even if the attribute version did not change.
      const latest =
        deformed?.revision ?? (p.usage === THREE.DynamicDrawUsage ? this.frame : p.version);
      const pv = deforming && !placed && this.input.distantRefits
        ? this.pose(o, geometry, latest, camera, this.input.distantRefits) : latest;
      // A camera ray goes through a figure whose traced pose is an old one. It hides other surfaces than the drawn one.
      const kind = seen?.kind(o, first.material, geometry, camera, !!solid && pv === latest, !array && !placed && owner === o,
        faces === BACK) ?? 0;
      const iv = idx?.usage === THREE.DynamicDrawUsage ? this.frame : (idx?.version ?? 0);
      // A rigid object already moving in the previous frame has its last
      // world matrix in the motion table. While it keeps moving the full
      // update is mandatory, so avoid maintaining a second snapshot.
      const prior = !instances && !deformed && history?.instances[0];
      const moving = prior && prior.moved && prior.matrix && !prior.matrix.equals(o.matrixWorld);
      const chunked = chunks?.member(o);
      if (chunked !== undefined && positions) {
        const batch = this.regrouped.begin(o, this.frame, geometry, positions, indices, met, history);
        if (batch && batch.slots[0] !== CHANGED) {
          if (history) motion!.retain(history, 0);
          stats.reusedInstances++;
        } else {
          if (history) motion!.add(o, history, 0, o.matrixWorld, geometry);
          if (batch) batch.slots[0] = 0;
        }
        seen?.member(chunked, kind);
        stats.instances++;
        stats.triangles += triangles;
        continue;
      }
      const reuse = this.input.reflections?.mode === "hit-reuse";
      const start = stats.instances;
      // Object3D.id is independent of traversal order. Reserve 20 bits for the instance.
      // A separate projection gets the last key in this object's range,
      // leaving the low keys available for ordinary instanced placement.
      const base = owner.id * 0x100000 + (shadowOnly && o.layers.test(camera.layers) ? 0xfffff : 0);
      // Native RetainedWorld instanced fast path: one zero-copy Rust word-diff +
      // transform + motion pass streams only dirty instances back to JS.
      const native =
        !moving &&
        (!deformed || (batched && !placed)) &&
        instances &&
        owner === o &&
        o.count === count &&
        positions &&
        rays.retain &&
        rays.addRowMajor &&
        rays.world &&
        !instances.morphTexture
          ? this.instances.syncNative(
              instances,
              this.frame,
              geometry,
              positions,
              indices,
              met,
              pv,
              iv,
              rays.world,
              history,
              sections,
              tracks,
              batched?.reshaped,
              !!emitter
            )
          : undefined;
      if (native) {
        const { batch, dirty, outU32, outF32, placed: gpu } = native;
        const slots = batch.slots;
        // Rust already has these transforms and slot IDs. Hit surfaces and
        // motion still use the same dirty stream as individual submission.
        const direct = batch.rayHighest !== undefined;
        const surface =
          first.hit && parts.length === 1
            ? hits.surface(first.hit, first.start / 3, first.decal, first.side, first.layer)
            : undefined;
        const sameSurface = surface && batch.sameSurface(surface) && !(history?.recolored && reuse);
        const copies: Copies = { o, parts, batch, surface, sameSurface: !!sameSurface, tint, tracks, emitter, reuse, batched };
        if (gpu) this.follow(view, copies, gpu, count, native.world, geometry);
        let cursor = 0;
        for (let k = 0; k < dirty; k++) {
          const off = k * WORLD_SYNC_STRIDE;
          const i = outU32[off];
          const df = outU32[off + 1];
          if (i > cursor) this.retainRun(view, copies, cursor, i);
          cursor = i + 1;
          if ((df & DIRTY_VALID) === 0) {
            if (gpu && slots[i] >= 0) this.leave(native.world, slots[i]);
            batch.setSlot(i, -1);
            continue;
          }
          const colorChanged = (df & DIRTY_COLOR) !== 0;
          const moved = (df & DIRTY_MOVED) !== 0;
          let slot = slots[i];
          const transformChanged = (df & DIRTY_TRANSFORM) !== 0 || slot < 0;
          const looks = colorChanged || !!gpu?.relook;
          if (transformChanged || looks) {
            if (tracks) {
              for (const [material, track] of tracks) {
                motion!.addPrecomputed(
                  o, track, i, native.world, outF32, off + 2, outF32, off + 14, moved, colorChanged, geometry, material
                );
              }
            } else if (history) {
              motion!.addPrecomputed(
                o, history, i, native.world, outF32, off + 2, outF32, off + 14, moved, colorChanged, geometry,
                undefined, batched?.motion(i, deformed?.historyRevision)
              );
            }
          } else if (tracks) {
            for (const track of tracks.values()) motion!.retain(track, i);
          } else if (history) motion!.retain(history, i);
          if (transformChanged && !(direct && slot >= 0)) {
            const shape = batched?.shapes[i];
            slot = rays.addRowMajor!(
              base + i,
              positions!,
              p.count,
              deformed ? pv : shape?.positions ?? pv,
              indices,
              idx?.count ?? 0,
              idx?.array.BYTES_PER_ELEMENT ?? 0,
              shape?.indices ?? iv,
              met,
              outF32,
              off + 2,
              shape ? shape.sections : sections,
              deforming
            );
            batch.setSlot(i, slot);
          } else if (!transformChanged) {
            if (!direct) rays.retain!(slot);
            stats.reusedInstances++;
          }
          if (moved && pose) motion!.place(pose, i, slot);
          if (emitter) emitters!.placeRowMajor(emitter, o, i, slot, outF32, off + 2);
          if (first.hit) {
            if (!surface) {
              hits.startGroup(slot);
              for (const part of parts) {
                const data = hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer);
                hits.add(data, slot, tint ?? undefined, i, reuse ? part.history?.instances[i]?.id : undefined, true);
              }
            } else if (!transformChanged && !looks && sameSurface) hits.retain(slot);
            else hits.add(surfaceOf(hits, copies, i), slot, tint ?? undefined, i, reuse ? history?.instances[i]?.id : undefined);
          }
          stats.instances++;
        }
        if (cursor < count) this.retainRun(view, copies, cursor, count);
        if (rayIds) for (let i = 0; i < count; i++) rayIds[i] = slots[i] + 1;
        if (seen) for (let i = 0; i < count; i++) seen.occupy(slots[i], kind);
        if (glow) emitters!.placeObjects(batched!, geometry, glow, slots);
        stats.triangles += batched ? batched.triangles : triangles * (stats.instances - start);
        continue;
      }
      const batch =
        !moving && !deformed && owner === o && o.count === count &&
        (positions ? rays.retain : history && !instances?.morphTexture)
          ? this.instances.begin(o, this.frame, geometry, positions, indices, met, history, sections, tracks)
          : undefined;
      if (batch?.steady && !positions && !tracks) {
        const runs = batch.runs();
        for (let i = 0; i < runs.length; i += 2) motion!.retainRange(history!, runs[i], runs[i + 1]);
        continue;
      }
      if (batch && instances && history && !positions && !tracks && !batched && motion!.addCopies(instances, history, batch.slots, count, geometry)) continue;
      if (placed instanceof ObjectVertices) {
        const slot = this.addObjects(view, draw, placed, positions, indices, met, base, iv);
        if (slot >= 0) seen?.occupy(slot, kind);
        continue;
      }
      if (placed) {
        // The compute pass already applied the instance matrices. A shared
        // BLAS can use a single section for consecutive complete copies.
        const world = o.matrixWorld,
          det = world.determinant();
        if (!Number.isFinite(det) || det === 0) continue;
        const range = geometry.index?.count ?? p.count;
        const packet = placed.packet(range, sections);
        const slot = positions
          ? rays.add(
              base,
              positions,
              deformed.total,
              pv,
              indices,
              placed.indexCount,
              idx?.array.BYTES_PER_ELEMENT ?? 0,
              iv,
              met,
              world.elements,
              packet.sections,
              deforming
            )
          : -1;
        if (tracks) {
          for (const [material, track] of tracks)
            for (let i = 0; i < track.instances.length; i++)
              motion!.add(o, track, i, world, geometry, material, deformed.historyRevision);
        } else if (history) {
          for (let i = 0; i < history.instances.length; i++)
            motion!.add(o, history, i, world, geometry, undefined, deformed.historyRevision);
        }
        if (slot >= 0 && first.hit) {
          const shared = !!packet.trianglesPerCopy && !reuse && (!tint || !!first.hit.attr?.morphed);
          hits.startGroup(slot, packet.trianglesPerCopy, shared);
          for (let i = 0; i < (shared ? 1 : count); i++) {
            for (const part of parts) {
              const data = hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer, (i * range) / 3);
              const id = reuse ? part.history?.instances[i]?.id : undefined;
              hits.add(data, slot, part.hit!.attr?.morphed ? undefined : (tint ?? undefined), i, id, true);
            }
          }
        }
        if (slot >= 0) {
          if (pose) motion!.place(pose, 0, slot);
          seen?.occupy(slot, kind);
          stats.instances++;
          stats.triangles += triangles * count;
        }
        continue;
      }
      const surface = first.hit && parts.length === 1
        ? hits.surface(first.hit, first.start / 3, first.decal, first.side, first.layer)
        : undefined;
      // Compare the shared surface before applying a per-instance tint.
      // Group rows, unlike ordinary hit rows, are packed in traversal order.
      const sameSurface = surface && batch?.sameSurface(surface) && !(history?.recolored && reuse);
      // Short pools cost less to visit directly than to scan for runs.
      const runs = count >= 32 && !tracks && (!first.hit || sameSurface) && rays.retainRange
        ? batch?.slots : undefined;
      for (let i = 0; i < count; i++) {
        let slot = batch ? batch.slots[i] : CHANGED;
        const retained = slot !== CHANGED;
        if (retained) {
          if (slot < 0) continue;
          if (!positions) {
            // Only the camera sees these copies. Their history is all there is to keep.
            let end = i + 1;
            while (end < count && batch!.slots[end] >= 0) end++;
            if (tracks) for (const track of tracks.values()) motion!.retainRange(track, i, end);
            else motion!.retainRange(history!, i, end);
            i = end - 1;
            continue;
          }
          if (runs && i + 1 < count && runs[i + 1] >= 0) {
            // Split at edited copies and singular transforms. Retained slot
            // IDs may still be sparse after removals or a pool resize.
            let end = i + 2;
            while (end < count && runs[end] >= 0) end++;
            const highest = rays.retainRange!(runs, i, end);
            if (rayIds) for (let j = i; j < end; j++) rayIds[j] = runs[j] + 1;
            if (seen) for (let j = i; j < end; j++) seen.occupy(runs[j], kind);
            if (emitter) emitters!.retainRange(emitter, o, runs, i, end);
            if (history) motion!.retainRange(history, i, end);
            if (first.hit) hits.retain(highest);
            stats.reusedInstances += end - i;
            stats.instances += end - i;
            i = end - 1;
            continue;
          }
          rays.retain!(slot);
          if (emitter) emitters!.retainRange(emitter, o, batch!.slots, i, i + 1);
          if (tracks) {
            for (const track of tracks.values()) motion!.retain(track, i);
          } else if (history) motion!.retain(history, i);
          stats.reusedInstances++;
        } else {
          if (instances) {
            instances.getMatrixAt(i, local);
            matrix.multiplyMatrices(o.matrixWorld, local);
          }
          const world = instances ? matrix : o.matrixWorld;
          const det = world.determinant();
          if (!Number.isFinite(det) || det === 0) {
            if (batch) batch.slots[i] = -1;
            continue;
          }
          if (tracks) {
            for (const [material, track] of tracks)
              motion!.add(o, track, i, world, geometry, material, deformed?.historyRevision);
          } else if (history) motion!.add(o, history, i, world, geometry, undefined, deformed?.historyRevision, batched?.motion(i, deformed?.historyRevision));
          if (!positions) {
            if (batch) batch.slots[i] = 0;
            continue;
          }
          const shape = batched?.shapes[i];
          slot = rays.add(
            base + i,
            positions,
            p.count,
            deformed ? pv : shape?.positions ?? pv,
            indices,
            idx?.count ?? 0,
            idx?.array.BYTES_PER_ELEMENT ?? 0,
            shape?.indices ?? iv,
            met,
            world.elements,
            shape ? shape.sections : sections,
            deforming
          );
          if (batch) batch.slots[i] = slot;
          if (pose) motion!.place(pose, i, slot);
          if (emitter) emitters!.place(emitter, o, i, slot, world);
        }
        if (rayIds) rayIds[i] = slot + 1;
        seen?.occupy(slot, kind);
        if (first.hit) {
          if (!surface) {
            hits.startGroup(slot);
            for (const part of parts) {
              const data = hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer);
              hits.add(data, slot, tint ?? undefined, i, reuse ? part.history?.instances[i]?.id : undefined, true);
            }
          } else if (retained && sameSurface) hits.retain(slot);
          else hits.add(batched ? surfaceOf(hits, { parts, batched }, i) : surface, slot, tint ?? undefined, i, reuse ? history?.instances[i]?.id : undefined);
        }
        stats.instances++;
      }
      if (glow && batch) emitters!.placeObjects(batched!, geometry, glow, batch.slots);
      stats.triangles += batched ? batched.triangles : triangles * (stats.instances - start);
    }
    for (const set of particles.sets.arrange(this.input.device)) this.addParticles(view, set);
    this.traced.clear();
    stats.rayChunks = chunks?.submit((slot, chunk) => this.input.visible?.chunk(slot, chunk)) ?? 0;
    if (view.velocity && view.rasterPoses) for (const mesh of view.rasterPoses) view.velocity.rigid(mesh);
    emitters?.feedback?.end();
    motion?.end();
    stats.pendingMeshes = waiting?.size ?? 0;
    visible.length = 0;
    this.input.deformations.end();
    particles.end();
    this.geometry.end();
    stats.preparedVertexBytes = this.geometry.preparedBytes;
  }

  private addParticles({ hits, stats }: View, { key, buffer, vertices, revision, mask, world, sections, members }: ParticleSet) {
    const { matrixWorld } = members[0].mesh;
    const slot = this.input.rays.add(key, buffer!, vertices, revision, null, 0, 0, 0, mask, (world ? identity : matrixWorld).elements, sections);
    // Always a group, so that a second effect needs no other shader.
    hits.startGroup(slot);
    for (const batch of members) {
      const { parts: [part], triangles } = this.traced.get(batch)!;
      hits.add(hits.surface(part.hit!, 0, undefined, part.side, part.layer), slot, undefined, 0, 0, true);
      stats.triangles += triangles;
    }
    this.input.visible?.occupy(slot, 0);
    stats.instances++;
  }

  /** The objects of a batch that have vertices of their own: one ray structure, with a record for each. */
  private addObjects(view: View, { o, geometry, parts: [part], deformed, batched }: Drawn, placed: ObjectVertices,
      positions: GPUBuffer | null, indices: GPUBuffer | null, mask: number, key: number, indexVersion: number) {
    const { rays, motion, reflections } = this.input, { frame } = this, { hits, stats } = view;
    const { shapes, edits, mesh: { layout, instanceColor: tint } } = batched!, { matrixWorld: world } = o;
    const { hit, history, decal, side, layer } = part, material = o.material as THREE.Material;
    const det = world.determinant(), follows = this.instances.follows(frame), moved = deformed!.historyRevision;
    if (!Number.isFinite(det) || det === 0) return -1;
    let kept = true;
    if (history) {
      kept = placed.motion.same(frame, [history, geometry, material, material.version, edits, tint, tint?.version, moved, ...world.elements]) && follows;
      for (let i = 0; i < shapes.length; i++) {
        if (!shapes[i]) continue;
        const from = i;
        if (!kept) motion!.add(o, history, i, world, geometry, undefined, moved, batched!.motion(i, moved));
        else {
          while (shapes[i + 1]) i++;
          motion!.retainRange(history, from, i + 1);
        }
      }
    }
    if (!positions) return -1;
    const { sections, runs, objects } = placed.packets(shapes, edits);
    if (!objects.length) return -1;
    const slot = rays.add(key, positions, deformed!.total, deformed!.revision, indices, placed.indexCount,
      Uint32Array.BYTES_PER_ELEMENT, indexVersion, mask, world.elements, sections, true);
    if (hit) {
      const ids = reflections?.mode === "hit-reuse", row = hits.groupRow;
      hits.startGroup(slot);
      const state = [row, edits, layout.version, tint, tint?.version, ...hits.surface(hit, 0, decal, side, layer)];
      if (placed.records.same(frame, state) && follows && !(ids && (!kept || history?.recolored))) hits.retainGroup(runs.length / 2 + objects.length);
      else {
        hits.addRuns(runs);
        for (const i of objects) {
          const first = shapes[i]!.start / 3, data = hits.surface(hit, first, decal, side, layer, layout.starts[i] / 3 - first);
          hits.add(data, slot, tint as THREE.InstancedBufferAttribute ?? undefined, i, ids ? history?.instances[i]?.id : undefined, true);
        }
      }
    }
    if (history) motion!.place(history, 0, slot);
    stats.instances++;
    stats.triangles += batched!.triangles;
    return slot;
  }

  /** What the script has to know of copies that the GPU places. */
  private follow({ stats }: View, { parts: [{ history }], tracks, batch, batched }: Copies,
      { id, moved, stopped, gone }: NonNullable<NativeSyncResult["placed"]>, count: number, world: NativeWorld, geometry: THREE.BufferGeometry) {
    const { motion } = this.input;
    for (const slot of gone) if (slot >= 0) this.leave(world, slot);
    if (!moved && !stopped) return;
    const moving = !moved ? 0 : motion ? motion.bounds.placed(geometry, world, id, batched?.balls()) : world.moved!(id, nowhere.balls, nowhere.regions);
    stats.reusedInstances -= moving;
    for (const track of tracks?.values() ?? (history ? [history] : [])) motion!.follow(track, count, world, id, moving, batch.rayHighest!);
  }

  private leave(world: NativeWorld, slot: number) {
    world.leave!(slot);
    this.input.motion?.leave(slot);
  }

  // Copies that stay as they are, in as few calls as their slots allow.
  private retainRun(view: View, copies: Copies, start: number, end: number) {
    const { rays, motion, emitters } = this.input;
    const { hits, stats } = view;
    const { o, parts, batch, surface, sameSurface, tint, tracks, emitter, reuse } = copies;
    const { slots, rayHighest } = batch;
    const [first] = parts, { history } = first;
    const direct = rayHighest !== undefined;
    const fast = !tracks && (!first.hit || sameSurface) && !!rays.retainRange;
    const length = end - start;
    if (length <= 0) return;
    if (emitter) emitters!.retainRange(emitter, o, slots, start, end);
    if (fast && batch.singularCount === 0) {
      if (length === 1) {
        const s = slots[start];
        if (!direct) rays.retain!(s);
        if (history) motion!.retain(history, start);
        if (first.hit) hits.retain(s);
      } else {
        const highest = rayHighest ?? rays.retainRange!(slots, start, end);
        if (history) motion!.retainRange(history, start, end);
        if (first.hit) hits.retain(highest);
      }
      stats.reusedInstances += length;
      stats.instances += length;
      return;
    }
    for (let j = start; j < end; j++) {
      const s = slots[j];
      if (s < 0) continue;
      if (fast && j + 1 < end && slots[j + 1] >= 0) {
        let e = j + 2;
        while (e < end && slots[e] >= 0) e++;
        const highest = rayHighest ?? rays.retainRange!(slots, j, e);
        if (history) motion!.retainRange(history, j, e);
        if (first.hit) hits.retain(highest);
        stats.reusedInstances += e - j;
        stats.instances += e - j;
        j = e - 1;
        continue;
      }
      if (!direct) rays.retain!(s);
      if (tracks) {
        for (const track of tracks.values()) motion!.retain(track, j);
      } else if (history) motion!.retain(history, j);
      if (first.hit) {
        if (!surface) {
          hits.startGroup(s);
          for (const part of parts) {
            const data = hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer);
            hits.add(data, s, tint ?? undefined, j, reuse ? part.history?.instances[j]?.id : undefined, true);
          }
        } else if (sameSurface) hits.retain(s);
        else hits.add(surfaceOf(hits, copies, j), s, tint ?? undefined, j, reuse ? history?.instances[j]?.id : undefined);
      }
      stats.reusedInstances++;
      stats.instances++;
    }
  }

  // Publish on the same boundary as the native TLAS, including empty
  // scenes and builds with no writes. Drawing can still fail afterwards.
  build() {
    const result = this.input.rays.build();
    this.pending = false;
    this.lastBuild = this.frame;
    this.input.chunks?.built();
    this.regrouped.commit(this.frame);
    if (!this.instances.commit(this.frame, this.input.rays.world)) this.invalidateHistory();
    return result;
  }

  invalidateHistory() {
    this.lastCamera = -1;
  }

  abort() {
    if (!this.pending) return;
    this.pending = false;
    this.invalidateHistory();
    this.instances.abort();
    this.regrouped.abort();
    this.input.rays.abort?.();
  }

  dispose() {
    this.abort();
    this.lastTarget = undefined;
    this.instances.clear();
    this.regrouped.clear();
    this.opaqueCache = new WeakMap();
    this.shapes = new WeakMap();
    this.shapeRows = new WeakMap();
    this.lastBuild = -1;
    this.geometry.dispose();
    this.camera.clear();
    this.sun = undefined;
    this.visible.length = 0;
    const s = this.sectionState;
    s.view = null as unknown as View;
    s.o = null as unknown as THREE.Mesh;
    s.effect = undefined;
    s.batch = undefined;
    s.parts = [];
  }
}
