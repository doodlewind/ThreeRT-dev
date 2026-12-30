/// <reference types="@webgpu/types" />
// Select camera receivers, off-screen casters and secondary surfaces once.
// Previews stop after selection. Only a live draw can advance instance and
// motion history or submit acceleration-structure inputs.
import * as THREE from "three/webgpu";
import { writeMovers } from "./scene/movers.ts";
import type { VisibleTriangles } from "./view/draws/visible.ts";
import type { RayChunks } from "./tables/rays/chunks.ts";
import { cutoutMask } from "./passes/hits/cutouts.ts";
import { type MeshletView, type MeshletVelocity, RayNumbers, VelocityReader } from "./view/draws/meshlet.ts";
import { mirrorMask } from "./passes/hits/alpha.ts";
import { rendererTime, type RayScene } from "../three-compat.ts";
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
  facesOf,
  geometryIssue,
  materialIssue,
  sectionPacket,
  transmits,
  PositionGroups,
  type PositionGroup,
  type Surface,
} from "./scene/sections.ts";
import { compositeOnly, problem, type HybridInspector, type HybridDraw } from "./tables/diagnostics.ts";
import { MotionReader } from "./tables/motion-reader.ts";
import { HitReader } from "./tables/hit-reader.ts";
import { Placing } from "./tables/rays/placing.ts";
import { RayShapes } from "./tables/rays/shapes.ts";
import type { InstanceReader, TracedMesh, TracedPart } from "./tables/rays/reader.ts";
import { setOutlinesApart } from "./scene/outlines.ts";
import { BatchedObjects, isBatched } from "./scene/batched.ts";
import { contentOf, newRound } from "./scene/geometry-content.ts";
import { ShadowSet } from "./tables/lights/shadow-set.ts";
import { castsShadow, isDirectLight, isDistant, sunOf, type DirectLight as Light } from "./tables/lights/lights.ts";
import { reflectionInput, reflectivePane, sharpPane, takesAirLight, supportsAlbedo, tracedSky, type Sky } from "./shared/receiver.ts";
import { CameraDraws } from "./view/camera-draws.ts";
import { type BounceMaterials, missingCoverage } from "./tables/bounce.ts";
import { isRayGroup, type RayGroup } from "../streaming/group.ts";

type EffectObject = THREE.Sprite | THREE.Points | THREE.Mesh | THREE.Line;

type Part = TracedPart & {
  diagnostic?: HybridDraw;
  program?: ReturnType<BounceMaterials["compileMaterial"]>;
  vertex?: NonNullable<ReturnType<DeformationPass["displacement"]>>;
};

/** Met by rays without being drawn (`threeRTTraced` is "only"), or about to be ("soon"). */
function onlyTraced(o: THREE.Object3D) {
  const { threeRTTraced: t } = o.userData;
  return t === "only" || t === "soon";
}
/** All that rays need of it is made, and none meets it yet. */
const parked = (o: THREE.Object3D) => o.userData.threeRTTraced === "soon";

/** How many particles an effect can have in rays that nobody marked. */
const unmarkedLimit = { marked: 0, reflections: unmarkedParticles, world: Infinity };

/** A material that is only drawn: the checks of the cached plan that its hits' own material does not cover. */
function plainlyDrawn(m: Surface) {
  return m.visible && !m.transparent && m.depthWrite && m.depthTest && m.colorWrite && !m.stencilWrite && !m.polygonOffset &&
    m.blending === THREE.NormalBlending && !m.receivedShadowPositionNode && !m.castShadowNode &&
    !m.userData.threeRTComposite && !m.userData.threeRTDecal && m.onBeforeRender === THREE.Material.prototype.onBeforeRender;
}

const identity = new THREE.Matrix4();
/** One mesh to trace, or the part of it that moves with one material. */
interface Drawn extends TracedMesh {
  mask: number;
  parts: Part[];
  deformed?: ReturnType<DeformationPass["add"]>;
  batch?: ParticleBatch;
  /** It stands for all shapes of this group. */
  group?: RayGroup;
}

// Outside of the loops over the scene, where a function would be made again for every mesh.
function waits(parts: readonly Part[], pending: ReadonlySet<number>) {
  for (const { hit } of parts) if (hit && pending.has(hit.values[7])) return true;
  return false;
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
  private readonly placing: Placing;
  private readonly shapes: RayShapes;
  private readonly sections = new WeakMap<object, Uint32Array>();
  private opaqueCache = new WeakMap<THREE.Mesh, CachedOpaquePlan>();
  private readonly batched = new WeakMap<THREE.BatchedMesh, BatchedObjects>();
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
    this.placing = new Placing(input.renderer, input.rays, input.distantRefits);
    this.shapes = new RayShapes(input.renderer, input.rays, this.placing);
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
      this.placing.begin(cut || !!motion?.renewed);
      rays.begin();
      rays.world.beginFrame();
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
      else if (this.visible.length > at) {
        if (this.shapes.add(hits, this.visible[at], group)) this.visible[at].group = group;
        else this.visible.pop();
      }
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
    const { renderer } = this.input;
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
        (program || m.displacementMap || animated ? deformationIssue(o, traced, vertex) : undefined) ??
        materialIssue(traced, this.input.bounce, decal, !!vertex || !!batch, layer) ??
        (layer && !this.input.bounce && !(layer !== "additive" && o.castShadow && this.input.shadows)
          ? "transparent"
          : undefined) ??
        (!Number.isInteger(start) ? "draw-range" : undefined) ??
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
    const owner = split?.owner ?? o, record = this.placing.record(o);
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
      preview || batch ? o.geometry : this.placing.geometry.align(owner, animated ? o.geometry : this.placing.geometry.get(o), ranges);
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
      if (!same && !issue && projection) {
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
          record,
          owner,
          geometry: caster.geometry,
          content: contentOf(caster.geometry),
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
    const faces = mask && culled ? facesOf(parts, parts.length > 1 || !!deformed?.instances) : 0;
    if (parts[0].side === THREE.BackSide) this.backs.push(visible.length);
    const content = contentOf(geometry);
    visible.push({ o, record, owner, geometry, content, mask, faces, parts, sections, triangles, deformed, batch, batched, shadowOnly, solid });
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
          draw: { o, record, owner: o, geometry, content, mask, faces, parts: [cachedPart], triangles, shadowOnly, solid: !shadowOnly },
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

  /** Everything that keeps something for the instances of the ray scene, in the order in which it hears of them. */
  private readers(view: View) {
    const { motion, reflections, emitters, visible } = this.input, readers: InstanceReader[] = [];
    // The others know a copy by the history that it gets here.
    if (motion) readers.push(new MotionReader(motion));
    if (view.velocity) readers.push(new VelocityReader(view.velocity, this.camera.receivers, view.rasterPoses,
      view.seedVelocity ? (mesh, out) => this.placing.last(mesh, out) : undefined));
    readers.push(new HitReader(view.hits, reflections?.mode === "hit-reuse"));
    if (emitters) readers.push(emitters);
    if (visible) readers.push(visible);
    if (view.origins && view.projection?.canSimplify) readers.push(new RayNumbers(view.projection));
    return readers;
  }

  submit(camera: THREE.Camera, view: View) {
    const { visible, placing, frame } = this, { hits, inspector, stats, particles, pending } = view;
    if (this.input.stillOcclusion) writeMovers(view.params, visible);
    const waiting = pending && new Set<THREE.Mesh>();
    const chunks = view.projection || inspector ? undefined : this.input.chunks;
    if (!chunks) this.input.chunks?.suspend();
    // The one look at what has become of every mesh and its geometry. All that follows only reads it.
    const round = newRound();
    for (const { record, content, batch } of visible) {
      record.look(frame);
      if (!batch) content.look(round);
    }
    chunks?.arrange(visible, ({ o, mask, faces = 0 }) => {
      const met = parked(o) ? 0 : mask & 1 ? (mask & ~1) | hits.shadowLayers.caster(o) : mask;
      return met && met | faces;
    });
    placing.start(frame, camera, stats, this.readers(view), chunks);
    for (const draw of visible) {
      const { o, geometry, mask: categories, faces = 0, parts, batch, group } = draw;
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
      if (group) {
        this.shapes.place(hits, stats, group, parts[0], met, frame);
        continue;
      }
      if (inspector) for (const { diagnostic, hit, traced } of parts)
        if (diagnostic && hit) hits.describe(inspector, diagnostic, traced, geometry, hit.info);
      if (!batch) placing.place(draw, mask !== 0, met);
      else if (met) {
        // Its hits are all there is of it. They share ray structures, which are known after the last one.
        this.traced.set(batch, draw);
        particles.sets.add(batch, met, batch.moves || usesObject(parts[0].hit!.info.fn));
      }
    }
    for (const set of particles.sets.arrange(this.input.device)) this.addParticles(view, set);
    this.traced.clear();
    stats.pendingMeshes = waiting?.size ?? 0;
    visible.length = 0;
    this.input.deformations.end();
    particles.end();
    placing.end();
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
    this.placing.other(slot);
    stats.instances++;
  }

  // Publish on the same boundary as the native TLAS, including empty
  // scenes and builds with no writes. Drawing can still fail afterwards.
  build() {
    const result = this.input.rays.build();
    this.pending = false;
    this.input.chunks?.built();
    if (!this.placing.commit(this.frame)) this.invalidateHistory();
    return result;
  }

  invalidateHistory() {
    this.lastCamera = -1;
  }

  abort() {
    if (!this.pending) return;
    this.pending = false;
    this.invalidateHistory();
    this.placing.abort();
    this.input.rays.abort();
  }

  dispose() {
    this.abort();
    this.lastTarget = undefined;
    this.opaqueCache = new WeakMap();
    this.placing.dispose();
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
