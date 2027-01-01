/// <reference types="@webgpu/types" />
// Owns the resources and execution order of one hybrid view. Both explicit
// compilation and a draw use the same scene selection and shader variants.
import * as THREE from "three/webgpu";
import { attributeBuffer, compileDraws, fillVolumes, flow, type Context, type Draw, type NativeBackend, type RayScene } from "../three-compat.ts";
import { MeshletVelocity } from "./view/draws/meshlet.ts";
import { MeshDraws, type CameraPass } from "./view/draws/draws.ts";
import { context, mrt, uniform } from "three/tsl";
import type { ReflectionDebugView } from "./passes/reflections/reflection-debug.ts";
import { viewShaders } from "./passes/shaders.ts";
import { Light as SceneLight } from "./shared/light.ts";
import { ViewParams, writeCamera, writeSettings, writeStillLamps } from "./shared/view.ts";
import { HitQueue, type QueueFrame, queueTables, type RayCells } from "./passes/hits/hit-queue.ts";
import { probeCells, probeSpacing } from "./passes/indirect/probes.ts";
import { CutoutCells } from "./passes/hits/cutouts.ts";
import { directPlan, type FramePlan } from "./view/frame-plan.ts";
import { Reconstruction, type DisplayPlan } from "./passes/upscale/reconstruction.ts";
import { LightLoops } from "./passes/camera/light-loop.ts";
import { SkyTint } from "./passes/camera/sky-tint.ts";
import { CameraLighting, routesShadows, separateShadows } from "./passes/camera/camera-lighting.ts";
import { CameraDraws } from "./view/camera-draws.ts";
import { Features, featureTables, hasFeatures, sharedFeatures } from "./passes/features.ts";
import { ShadowMask } from "./passes/shadows/shadow-mask.ts";
import { sharedSlots } from "./passes/shadows/shadow-slots.ts";
import { ViewRecording } from "./shared/recording.ts";
import { hasCoat } from "./shared/receiver.ts";
import { fixedLights, slotLimit } from "./shared/shadow-channels.ts";
import { reportBuilds, reportMaterials, reportSizes } from "./view/report.ts";
import { SpecularAA } from "./passes/surfaces/specular-aa.ts";
import { TextureBias } from "./passes/surfaces/texture-bias.ts";
import { VisibilityPipelines } from "./passes/pipelines.ts";
import { reportVariant, variantKey, visibilityVariant, type VariantSetup } from "./passes/variant.ts";
import type { EffectShader, FeatureSwitches, VisibilityVariant } from "./shared/program.ts";
import { planSignals, type SignalPlan } from "./shared/signals.ts";
import { TemporalFilter } from "./passes/history/temporal.ts";
import { meteredGain } from "./scene/exposure.ts";
import { EmissionHistory, writeEnvironmentTint } from "./tables/lights/light-history.ts";
import { ParticlePass } from "./passes/prepare/particles.ts";
import { RayEffects } from "./scene/effects.ts";
import { DeformationPass } from "./passes/prepare/deform.ts";
import { ReflectionEmitters } from "./passes/reflections/emitter-sampling.ts";
import { EmitterFeedback, supportsEmitterFeedback } from "./passes/reflections/emitter-feedback.ts";
import type { HybridInspector } from "./tables/diagnostics.ts";
import { displaySurface, fitsSurface, normalTarget, surfaceLayout, type NormalTarget, type SurfaceLayout } from "./passes/surfaces/gbuffer.ts";
import { NormalMaterials, SurfaceContext } from "./passes/surfaces/prepass.ts";
import { mutePrepassCallbacks } from "./scene/callbacks.ts";
import { steadyVelocity } from "./passes/surfaces/steady.ts";
import { RayChunks } from "./tables/rays/chunks.ts";
import { MAX_INSTANCES } from "./passes/prepare/crowds.ts";
import { DepthSeed } from "./passes/surfaces/depth-seed.ts";
import { Access, RenderGraph, type Handle, type Resources } from "./graph/graph.ts";
import type { Kernel, Shader } from "./graph/shader.ts";
import { ReflectionPass } from "./passes/reflections/reflections.ts";
import { RayProbe } from "./shared/counters.ts";
import { rayBuffers } from "./shared/limits.ts";
import { unfiltered } from "./shared/unfiltered.ts";
import type { DirectLight as Light } from "./tables/lights/lights.ts";
import { BounceMaterials } from "./tables/bounce.ts";
import { type HitShader, Lack, Needs } from "./tables/materials/programs.ts";
import { clamp, emptyStats, planSampling, type RasterReason, type RayGrid, type HybridOptions, type HybridStats } from "./settings/options.ts";
import { SceneDraws } from "./gather.ts";
import type { Preview } from "./passes/prepare/drawn.ts";

/** What the passes of the camera are drawn with. */
interface CameraView {
  stats: HybridStats;
  plan: FramePlan;
  on: Readonly<FeatureSwitches>;
  lights: readonly Light[];
  /** Rays that miss everything meet an environment. */
  seesSky: boolean;
  /** Of the picture. It can be smaller than the display. */
  size: THREE.Vector2;
  gbuffer: NormalTarget;
  /** Of a view that is only compiled. */
  variant?: VisibilityVariant;
  /** Takes the draws of such a view. */
  collect?: (scene: THREE.Scene, camera: THREE.Camera, draw: Draw, lead?: THREE.Mesh) => void;
}

/** What the parts of the pass have to say about the draws of a view while their shaders are built. */
interface BuildState {
  camera: CameraDraws;
  vertices: DeformationPass["draws"];
  light: CameraLighting["state"];
  shadows: boolean;
}

/** A view, and what its shaders depend on. */
interface ShadedView {
  hits: BounceMaterials;
  stats: HybridStats;
  plan: FramePlan;
  wanted: FeatureSwitches;
  surface?: SurfaceLayout;
  /** What the ray scene will have, before it is there. */
  slots?: number;
}

/** The shaders of a view: their key, what they are for and what they can do. */
interface ViewShaders {
  key: string;
  switches: string;
  features: FeatureSwitches;
  variant: VisibilityVariant;
  signals: SignalPlan;
  shader: HitShader;
}

/** With their text, for those that are not there yet. */
interface ChosenShaders { shaders: ViewShaders; code: () => EffectShader[] }

/** Shaders that are there, and what the view needs besides. */
interface HeldShaders { ready: ViewShaders; lack: Lack }

/** Who draws again after this frame: the loop of Three.js, or a page with one of its own. */
type Frames = "loop" | "page" | undefined;

/** After so many draws shaders are made again without what no view has asked for. */
const leanAfter = 600;
const nothing = new Lack(new Needs(), new Needs());

/** Three's own compile. */
export type Compile = (scene: THREE.Scene, camera: THREE.Camera) => Promise<void>;

/** A part of the rays that the options ask for, but at least one if they ask for any. */
const raysOf = (most: number, part: number) => most && Math.max(1, Math.round(most * part));

export class VisibilityPass {
  // Isolate the diffuse contribution after reconstruction without changing
  // the ray distribution, exposure, individual light state or specular paths.
  readonly diffuseVisibility = uniform(1);
  readonly specularVisibility = uniform(1);
  private readonly reflectionLimit = uniform(1);
  private directSpecular = true;

  reserveGpuTime(milliseconds: number) {
    if (this.reconstruction) this.reconstruction.budget.reserved = milliseconds;
  }

  setViewScale(share: number | null) {
    this.reconstruction?.budget.hold(share);
  }

  /** The rays of each receiver as a share of what the options ask for, never less than one of a kind. */
  private rayShare = 1;
  private readonly most: Pick<ViewParams, "reflectionRays" | "shadowSamples" | "occlusionSamples">;
  setRayShare(share: number) {
    this.rayShare = share;
  }

  setDirectSpecularVisible(visible: boolean) {
    if (this.directSpecular === visible) return;
    this.directSpecular = visible;
    this.resetAccumulation();
  }
  private gbuffer = normalTarget();
  private surface = surfaceLayout();
  private readonly normals = new NormalMaterials();
  private readonly surfaceContext: SurfaceContext;
  private readonly deformations: DeformationPass;
  private readonly effects = new RayEffects();
  private readonly particles: ParticlePass;
  /** The diffuse and the specular light. */
  private readonly outputs: THREE.StorageTexture[] = [];
  /** The light of the probes for what is under a clear coat, once the camera has seen one. */
  private readonly gloss = new THREE.StorageTexture();
  private coats = false;
  private readonly params = ViewParams.create();
  private readonly secondaryDistance?: number;
  readonly reflections?: ReflectionPass;
  private readonly graph: RenderGraph;
  readonly probe?: RayProbe;
  private readonly samplingPlan: ReturnType<typeof planSampling>;
  /** For a frame that goes straight into the target. */
  private readonly directPlan: FramePlan;
  private readonly features: Features;
  /** Those that this view has. */
  private on!: FeatureSwitches;
  private diffuseRays = 0;
  private readonly size = new THREE.Vector2();
  private readonly viewport = new THREE.Vector4();
  private readonly backgroundCompile: HybridOptions["backgroundCompile"];
  private readonly materialBinning?: boolean;
  private readonly queue?: HitQueue;
  private readonly queueSize = new THREE.Vector2();
  private readonly draws: SceneDraws;
  private readonly emitters?: ReflectionEmitters;
  private readonly lights: Light[] = [];
  private readonly pipelines: VisibilityPipelines<ViewShaders>;
  private current?: ViewShaders;
  /** What the views have asked of their shaders, since this draw. */
  private readonly lately = new Needs();
  private since = 0;
  private readonly cutouts?: CutoutCells;
  private readonly temporal?: TemporalFilter;
  private readonly setup: VariantSetup;
  private readonly reconstruction?: Reconstruction;
  private readonly outputTextures: GPUTexture[] = [];
  private readonly bounce?: BounceMaterials;
  private readonly hits: BounceMaterials;
  private readonly uniform: GPUBuffer;
  private readonly renderer: THREE.WebGPURenderer;
  private readonly backend: NativeBackend;
  private readonly device: GPUDevice;
  private readonly rays: RayScene;
  inspector?: HybridInspector;
  private readonly shadows: boolean;
  private readonly proxyTolerance: number;
  private readonly closedProxies: boolean;
  private readonly raySpread?: number;
  private readonly reflectionRoughness?: number;
  private readonly solidPaths: boolean;
  private readonly meshes: MeshDraws;
  private readonly chunks?: RayChunks;
  private readonly mask: ShadowMask;
  private readonly skyTint = new SkyTint();
  private readonly loops?: LightLoops;
  private readonly lighting: CameraLighting;
  private readonly specularAA?: SpecularAA;
  private readonly textureBias?: TextureBias;

  constructor(
    renderer: THREE.WebGPURenderer,
    options: HybridOptions,
    backend: NativeBackend,
    device: GPUDevice,
    rays: RayScene,
    inspector?: HybridInspector
  ) {
    this.inspector = inspector;
    this.backgroundCompile = options.backgroundCompile;
    this.materialBinning = options.materialBinning;
    this.renderer = renderer;
    this.device = device;
    this.rays = rays;
    const errorOf = rays.errorOf.bind(rays);
    this.particles = new ParticlePass(renderer, device, a => attributeBuffer(renderer, a, 3), errorOf);
    this.deformations = new DeformationPass(
      device,
      renderer,
      a => attributeBuffer(renderer, a, 3),
      t => backend.get(t).texture,
      errorOf
    );
    steadyVelocity(renderer);
    fillVolumes(renderer);
    rays.profileHybrid?.(this);
    this.backend = backend;
    this.shadows = options.shadows ?? true;
    this.proxyTolerance = options.proxyTolerance ?? 0;
    this.closedProxies = !!options.closedProxies;
    this.raySpread = options.raySpread;
    this.reflectionRoughness = options.reflectionRoughness;
    const { maxShadowLights = 7 } = options;
    if (!Number.isInteger(maxShadowLights) || maxShadowLights < 1 || maxShadowLights > slotLimit)
      throw new RangeError("maxShadowLights must be an integer from 1 to " + slotLimit);
    // The third channel is for the lamps that are in the light of the scene already.
    const lightsAtOnce = options.stillOcclusion ? Math.min(2, maxShadowLights) : maxShadowLights;
    this.mask = new ShadowMask(lightsAtOnce);
    const plan = planSampling(options);
    this.samplingPlan = plan;
    this.directPlan = directPlan(plan.rays.own);
    this.graph = new RenderGraph(device);
    if (options.cutoutPass) this.cutouts = new CutoutCells(device);
    const countRays = (options.reflectionSamples ?? 0) >= 1 && !!options.reflectionCounters;
    if (options.samplingCounters || countRays) this.probe = new RayProbe(device, !!options.samplingCounters, countRays);
    if (plan.reuseMode) this.reflections = new ReflectionPass(device, plan.reuseMode);
    const { params } = this;
    writeSettings(params, options);
    this.most = { reflectionRays: params.reflectionRays, shadowSamples: params.shadowSamples, occlusionSamples: params.occlusionSamples };
    if (plan.reconstruct) {
      if (options.specularAA && options.denoiser !== "oidn") this.specularAA = new SpecularAA();
      this.reconstruction = new Reconstruction(renderer, this.graph, rays, t => backend.get(t).texture, options, plan);
      if (this.reconstruction.enlarges) this.textureBias = new TextureBias();
    }
    this.surfaceContext = new SurfaceContext(this.textureBias);
    if (plan.motion) {
      this.temporal = new TemporalFilter(
        device,
        Math.floor(clamp(options.historyLength ?? 12, 2, 32)),
        plan.validateColor,
        // Native reconstruction guides also read the two unsigned digits.
        // Preserve their storage layout across existing host versions.
        !this.reconstruction
      );
      this.temporal.motion.classifyReflections = plan.classifyReflections;
    }
    this.pipelines = new VisibilityPipelines(device, rays.prepareShader.bind(rays), errorOf);
    if ((options.diffuseSamples ?? 0) >= 1 || (options.reflectionSamples ?? 0) >= 1) {
      this.bounce = new BounceMaterials(
        renderer,
        device,
        t => backend.get(t).texture,
        this.reflections?.mode,
        countRays
      );
      this.bounce.setReserve(options.reserveTriangles ?? 0);
      this.diffuseRays = Math.floor(clamp(options.diffuseSamples ?? 0, 0, 64));
      if (this.temporal) this.bounce.emissions = new EmissionHistory();
      if (options.materialBinning !== false)
        this.queue = new HitQueue(device, options.materialBinBudgetMiB);
      this.outputs.push(new THREE.StorageTexture(), new THREE.StorageTexture());
    }
    this.hits =
      this.bounce ?? new BounceMaterials(renderer, device, t => backend.get(t).texture, "hardware", false, true);
    this.features = new Features({
      device,
      options,
      plan,
      bounce: !!this.bounce,
      diffuse: !!this.diffuseRays,
      reflections: params.reflectionRays > 0,
      occlusion: params.occlusionSamples > 0,
    });
    const { parts } = this.features;
    // The other effects that trace for light meet all there is.
    this.solidPaths = !!options.solidReflections && !parts.radianceCache && !parts.screenProbes && !parts.lightVolume && !parts.volumetricFog;
    if (parts.interleavedAO?.sky) this.outputs.push(new THREE.StorageTexture());
    for (const texture of [...this.outputs, this.gloss]) unfiltered(texture).type = THREE.HalfFloatType;
    const writer = this.hits.lightWriter;
    writer.finiteLightSpecular = options.finiteLightSpecular === true;
    if (options.lightRadius !== undefined) writer.lampRadius = writer.sunRadius = clamp(options.lightRadius, 0, 1000);
    if (this.temporal) this.temporal.lighting.writer = writer;
    const limit = options.secondaryDistance ?? options.shadowDistance;
    if (limit !== undefined) this.secondaryDistance = clamp(limit, 0.001, 1e8);
    // With lighting history, both full and half grids resolve the
    // reflection numerator and weight across nearby opaque receivers.
    const samples = params.reflectionRays;
    if (samples >= 2 || (samples === 1 && plan.accumulate)) {
      // Skip instance history on uniform-only views. The final shader
      // layout can still require the spare binding for other resources.
      const feedback = plan.accumulate && supportsEmitterFeedback(device.limits, this.traceBuffers(this.hits))
        ? new EmitterFeedback() : undefined;
      this.emitters = new ReflectionEmitters(params, feedback);
    }
    const { limits } = device;
    this.setup = {
      limits,
      plan,
      bounce: !!this.bounce,
      diffuse: !!this.diffuseRays,
      occlusion: params.occlusionSamples > 0,
      stillOcclusion: !!options.stillOcclusion,
      reflectionDenoising: plan.accumulate && options.reflectionDenoising !== false && samples >= 1,
      emitterFeedback: !!this.emitters?.feedback,
      cutouts: !!this.cutouts,
      solidReflections: this.solidPaths,
    };
    const { lightWriter } = this.hits;
    if (options.nearLights) this.loops = new LightLoops(renderer, device, lightWriter);
    if (options.rayChunks && !this.bounce) this.chunks = new RayChunks(device, rays);
    this.meshes = new MeshDraws(renderer, device, {
      rays,
      chunks: this.chunks,
      visibleTriangles: options.visibleTriangles,
      retained: !!rays.prepassBundles && options.retainedPrepass !== false,
      diagnostic: () => !!this.inspector?.visual,
      guide: (object, geometry, material) => this.guide(object, geometry, material),
      select: (object, material) => this.select(object, material),
    });
    const { effects = "reflections" } = options;
    this.draws = new SceneDraws({
      visible: this.meshes.visible,
      chunks: this.chunks,
      renderer,
      device,
      rays,
      deformations: this.deformations,
      motion: this.temporal?.motion,
      shadows: this.shadows,
      fixedLights: Math.min(fixedLights, lightsAtOnce),
      stillOcclusion: options.stillOcclusion,
      effects: effects === "reflections" && !params.reflectionRays ? "marked" : effects,
      bounce: !!this.bounce,
      solidPaths: this.solidPaths,
      closedProxies: this.closedProxies,
      occlusion: params.occlusionSamples > 0 || plan.interleavedGI,
      tintedShadows: options.tintedShadows,
      distantRefits: options.distantRefits,
      maxRayInstances: options.maxRayInstances,
      reflections: this.reflections,
      emitters: this.emitters,
      traceReflections: params.reflectionRays > 0 && options.reflectionGuide !== false,
      materialGuides: this.reconstruction?.wantsMaterial,
    });
    this.seed = new DepthSeed(this.renderer.reversedDepthBuffer);
    this.lighting = new CameraLighting({
      outputs: this.outputs,
      gloss: this.gloss,
      mask: this.mask,
      fog: parts.volumetricFog,
      panes: parts.thinReflections,
      air: parts.lightVolume,
      skyTint: this.skyTint,
      media: this.hits.media,
      writer: lightWriter,
      loops: this.loops,
      textures: this.textureBias,
      shadows: this.shadows,
      occlusion: params.occlusionSamples > 0 || !!this.bounce,
      stillOcclusion: params.occlusionSamples > 0 && !!options.stillOcclusion,
      diffuse: !!this.diffuseRays,
      specular: params.reflectionRays > 0,
      lean: options.leanVaryings ?? !!this.meshes.list,
      reflectionLimit: options.reflectionRoughness ? this.reflectionLimit : undefined,
      diffuseVisibility: this.diffuseVisibility,
      specularVisibility: this.specularVisibility,
      receives: (object, material) => this.receives(object, material),
      seesCoat: (object, material) => this.draws.camera.reflectionSurfaces.has(this.meshes.batch(object)?.source ?? this.deformations.source(material)),
      batch: object => this.meshes.batch(object),
    });
    this.uniform = device.createBuffer({
      size: ViewParams.size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  private prepare(stats: HybridStats, { shaders, code }: ChosenShaders) {
    const { device, hits } = this;
    const motion = this.temporal?.motion;
    if (motion) {
      stats.motionUploadBytes = motion.upload(device, !!this.features.parts.screenProbes);
      stats.movingInstances = motion.moving;
    }
    stats.denoiser = this.samplingPlan.rays.own.denoiser;
    stats.normalUploadBytes = hits.upload(device);
    reportMaterials(stats, hits);
    const { batch, source } = this.pipelines.use(shaders.key, code, shaders);
    this.current = shaders;
    stats.pipelineSource = source;
    return batch;
  }

  readReflectionDebug(view: ReflectionDebugView, sampling: HybridStats["raySampling"]) {
    if (!sampling) return null;
    return this.temporal?.readDebug(view, {
      phase: this.params.phase,
      spacing: this.samplingPlan.rays.own.grid.reflection,
      samples: this.params.reflectionRays,
      sampling,
    }) ?? null;
  }

  /** The shaders for a view: those that are `ready`, if their key comes out, or the ones for all that it asks for. Nothing if
   * it has no room for the rays. */
  private shadersFor(view: ShadedView, ready?: ViewShaders): ChosenShaders | undefined {
    const { hits, stats, plan, surface = this.surface } = view;
    let features = this.featuresOf(view, ready);
    if (!features) return;
    if (!ready && hits === this.hits) {
      // What was asked for lately comes along, as it is likely to be back, if that leaves room for all there can be.
      const wider = this.featuresOf(view, undefined, this.lately.common);
      const room = !!wider && hasFeatures(wider, features) &&
        this.traceBuffers(hits) + featureTables(wider) + queueTables < rayBuffers(this.device.limits);
      if (!room) features = this.featuresOf(view)!;
    }
    this.assemble(view, features);
    const variant = visibilityVariant(this.setup, {
      hits,
      features,
      buffers: this.traceBuffers(hits),
      rays: plan.rays,
      sky: hits.seesSky,
      lights: stats.lights,
      lightSlots: this.mask.slotsFor(stats.lights),
      guide: stats.reflectionGuide,
      origins: surface.origins,
      deformed: surface.vertexMotion,
    });
    reportVariant(stats, variant);
    const switches = variantKey(variant);
    const signals = this.current?.switches === switches ? this.current.signals : planSignals(variant, !!hits.paths);
    const code = () => viewShaders({
      ...variant,
      library: this.rays.library,
      radianceLibrary: this.rays.radianceLibrary,
      grid: plan.rays.grid,
      probeSpacing: probeSpacing(this.samplingPlan),
      signals,
      bounces: Math.max(1, this.samplingPlan.bounces),
      motion: !!this.temporal,
      proxyTolerance: this.proxyTolerance,
      closedProxies: this.closedProxies,
      raySpread: this.raySpread,
      reflectionRoughness: this.reflectionRoughness,
      coverage: hits.coverage,
      pictures: hits.pictures,
      paths: hits.paths,
      counters: this.probe,
    });
    return { shaders: { key: switches + "|" + hits.shaderKey, switches, features, variant, signals, shader: hits.shader! }, code };
  }

  /** Whether shaders have all that a view asks for, and has room for. */
  private serves({ shader, features }: ViewShaders, view: ShadedView) {
    if (shader.lack(view.hits.asked)) return false;
    const own = hasFeatures(features, view.wanted) ? view.wanted : this.featuresOf(view);
    return !!own && hasFeatures(features, own);
  }

  /** Shaders that are there and do for a view. */
  private readyFor(view: ShadedView) {
    for (const ready of this.pipelines.views) {
      if (!this.serves(ready, view)) continue;
      const found = this.shadersFor(view, ready);
      // Textures, lights and the surfaces of the camera have to be the same too.
      if (found?.shaders.key === ready.key) return { ...found, shaders: ready };
    }
  }

  /** The shaders of this frame, or why it has none. */
  private choose(view: ShadedView, frames: Frames, held?: HeldShaders): ChosenShaders | RasterReason {
    const { pipelines, draws: { frame }, lately } = this, { needs } = view.hits;
    if (held) {
      // A singular transform or a filtered shadow proxy can change what the rays need during submission.
      const found = this.shadersFor(view, held.ready);
      if (found?.shaders.key !== held.ready.key) return "pipeline-compiling";
      lately.add(needs);
      view.stats.pendingPrograms = held.lack.slots.size;
      return { ...found, shaders: held.ready };
    }
    // What no view has asked for in a long time costs a little in every ray.
    if (frame - this.since >= leanAfter) {
      const spare = frames && this.current && !this.current.shader.needs.within(lately), lean = spare ? this.shadersFor(view) : undefined;
      const reason = lean && pipelines.defer(lean.shaders.key, lean.code, frame, lean.shaders);
      if (reason !== "pipeline-compiling") {
        this.since = frame;
        lately.clear();
      }
      if (reason === null) return lean!;
    }
    const ready = this.readyFor(view);
    lately.add(needs);
    if (ready) return ready;
    const made = this.shadersFor(view);
    if (!made) return "storage-limit";
    const { shaders, code } = made;
    // Only the loop of Three.js waits with a picture that has no rays. To others a pause is less of a surprise.
    if (frames === "loop") return pipelines.defer(shaders.key, code, frame, shaders) ?? made;
    return pipelines.make(shaders.key, code, shaders) ? made : "pipeline-error";
  }

  // The optional cache gets a spare binding only after accounting for
  // the full trace group. It must never push a working view to raster.
  private traceBuffers(hits: BounceMaterials) {
    return (
      hits.storageBuffers +
      Number(!!this.temporal) +
      Number(this.reflections?.mode === "screen-first") +
      Number(!!this.probe)
    );
  }

  // Unsupported combinations retain the whole inline path. In particular
  // media can contribute on a miss, and probes must count every traversal.
  private queueIssue(hits: BounceMaterials, buffers: number, slots: number, grids: readonly RayCells[]): HybridStats["materialBinningReason"] {
    if (!this.queue) return "inline";
    if (this.reflections) return "reflection-mode";
    if (this.probe) return "counters";
    if (hits.media.count) return "media";
    if (hits.dispersive) return "dispersion";
    return this.queue.blocker(buffers, slots, grids, this.materialBinning === undefined);
  }

  /** Who puts hits into the queue: the receivers, then the probes if they bring the diffuse light, and last the glass. */
  private queuedCells({ rays: { spread, grid } }: FramePlan, width: number, height: number, on: FeatureSwitches): RayCells[] {
    const samples = (on.screenProbes ? 0 : raysOf(this.diffuseRays, spread.diffuse)) + raysOf(this.most.reflectionRays, spread.reflection);
    return [
      { width: Math.ceil(width / grid.receivers), height: Math.ceil(height / grid.receivers), samples: Math.max(samples, 1) },
      ...on.screenProbes ? [probeCells(width, height, probeSpacing(this.samplingPlan))] : [],
      ...on.thinReflections ? [{ width, height, samples: 1 }] : [],
    ];
  }

  /** The features that a view has room for, or nothing if there is none for the rays. With shaders that are `ready` they are
   * among those. `also`: what the shader is to have besides. */
  private featuresOf({ hits, stats, plan, wanted }: ShadedView, ready?: ViewShaders, also?: Readonly<Needs>) {
    hits.aim(ready?.shader, also);
    const { limits } = this.device, buffers = this.traceBuffers(hits);
    if (buffers > rayBuffers(limits) || hits.maxBytes > limits.maxStorageBufferBindingSize)
      return;
    const { width, height } = this.renderer.getRenderTarget() ?? this.renderer.getDrawingBufferSize(this.queueSize);
    return this.features.allowed(ready ? sharedFeatures(ready.features, wanted) : wanted, {
      limits, buffers, denoiser: plan.rays.denoiser, sky: hits.seesSky, width, height, stats,
    });
  }

  /** Writes what hits shade, or takes that of the shaders which are ready. */
  private assemble({ hits, stats, plan, slots = hits.slots }: ShadedView, features: FeatureSwitches) {
    const { limits } = this.device, { width, height } = this.renderer.getRenderTarget() ?? this.renderer.getDrawingBufferSize(this.queueSize);
    stats.materialBinningReason = this.materialBinning && !this.queue ? "inline" : null;
    hits.sharesRadiance = features.radianceCache;
    hits.assemble(Math.max(1, this.samplingPlan.bounces), this.params.reflectionBounces, recommended => {
      if (!this.queue || !(this.materialBinning ?? recommended)) return false;
      const used = this.traceBuffers(hits) + featureTables(features);
      // The feedback of the emitters comes first where there is no room for both.
      const feedback = this.materialBinning === undefined && this.setup.emitterFeedback &&
        plan.rays.denoiser === "temporal" && supportsEmitterFeedback(limits, used);
      stats.materialBinningReason = this.queueIssue(hits, used + Number(feedback), Math.min(slots, MAX_INSTANCES),
        this.queuedCells(plan, width, height, features));
      return !stats.materialBinningReason;
    });
  }

  /** Makes the programs of a view before its first frame, and with `draws` those of its materials too. Nothing if the
   * rays do nothing for it. It shares the decisions with render(), without advancing motion, touching live geometry or
   * recording a hidden render into the target of the application. */
  compile(scene: THREE.Scene, camera: THREE.Camera, draws?: Compile): Promise<unknown> | undefined {
    const hits = new BounceMaterials(
      this.renderer,
      this.device,
      t => this.backend.get(t).texture,
      "hardware",
      false,
      false,
      this.hits
    );
    const preview = {
      hits,
      effects: new RayEffects(),
      particles: new ParticlePass(),
      slots: 0,
      vertices: new Map<string, () => Shader>(),
    };
    const stats = emptyStats(), release = () => {
      preview.effects.dispose();
      preview.particles.dispose();
      hits.dispose();
    };
    const state: BuildState = { camera: new CameraDraws(), vertices: new Map(), light: CameraLighting.idle(), shadows: false };
    const leave = this.enter(state);
    let jobs: Promise<unknown>[] | undefined;
    try {
      const display = this.reconstruction?.plan(camera), plan = display ?? this.directPlan;
      const { surface, wanted, lights } = this.gather(scene, camera, stats, plan, preview);
      state.shadows = stats.lights > 0;
      if (hits.shadowLayers.overflow || !preview.slots || (!stats.lights && !this.params.occlusionSamples && !this.bounce))
        return;
      const view = { hits, stats, plan, wanted, surface, slots: preview.slots }, ready = this.readyFor(view);
      const chosen = ready ?? this.shadersFor(view);
      if (!chosen) return;
      const compile = async () => {
        for (let next: ChosenShaders | undefined = ready ? undefined : chosen; next; next = this.shadersFor(view)) {
          const { shaders, code } = next;
          try { return await this.pipelines.compileAsync(shaders.key, code, shaders); }
          catch (error) { if (!this.leaveOut(hits)) throw error; }
        }
      };
      jobs = [compile(), this.particles.compileAsync(preview.particles), this.deformations.compileAsync(preview.vertices)];
      if (draws) {
        const gbuffer = normalTarget(this.displayed(surface, stats, plan));
        const { features: on, variant } = chosen.shaders;
        const shown = { stats, plan, on, lights, gbuffer, variant, seesSky: hits.seesSky, size: new THREE.Vector2() };
        jobs.push(this.compileDraws(scene, camera, shown, state, draws, display));
      }
      // One that fails leaves the others at work.
      void Promise.allSettled(jobs).then(release);
      return Promise.all(jobs);
    } finally {
      leave();
      if (!jobs) release();
    }
  }

  /** A frame that hands its draws over to Three's compile. */
  private async compileDraws(scene: THREE.Scene, camera: THREE.Camera, view: CameraView, state: BuildState, compile: Compile, display?: DisplayPlan) {
    const { renderer } = this, { stats, size, gbuffer } = view, { view: scaled } = display ?? {};
    const picture = display && this.reconstruction!.preview(display), target = renderer.getRenderTarget();
    if (scaled) {
      [stats.outputWidth, stats.outputHeight] = scaled.size;
      size.set(...scaled.provider?.input ?? scaled.desired);
    }
    const jobs: Promise<void>[] = [];
    view.collect = (stage, eye, draw, lead) => {
      jobs.push(compileDraws(renderer, () => compile(stage, eye), draw, () => this.enter(state), lead));
    };
    try {
      if (picture) renderer.setRenderTarget(picture.target);
      try {
        this.prepass(scene, camera, view);
        this.loops?.update(camera, view.lights, gbuffer);
        this.shade(scene, camera, view);
      } finally {
        if (picture) renderer.setRenderTarget(target);
      }
      await Promise.all(jobs);
    } finally {
      gbuffer.dispose();
      picture?.dispose();
    }
  }

  private enter({ camera, vertices, light, shadows }: BuildState) {
    const { draws, deformations, lighting, renderer: { shadowMap } } = this;
    const before = { camera: draws.camera, vertices: deformations.draws, light: lighting.state, enabled: shadowMap.enabled };
    draws.camera = camera;
    deformations.draws = vertices;
    lighting.state = light;
    if (shadows) shadowMap.enabled = true;
    return () => {
      draws.camera = before.camera;
      deformations.draws = before.vertices;
      lighting.state = before.light;
      shadowMap.enabled = before.enabled;
    };
  }

  private gather(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, plan: FramePlan, preview?: Preview) {
    const projection = this.meshes.meshlets();
    if (!preview) {
      const { renderer } = this;
      this.viewVelocity = (projection || this.velocity || !this.temporal?.motion) && renderer.getMRT()?.has("velocity")
        ? (this.velocity ??= new MeshletVelocity()) : undefined;
      this.viewVelocity?.begin(camera, renderer.info.frame, !!projection);
    }
    // Sparse rays bring the light of the sky, and they need a history here.
    (preview?.hits ?? this.hits).sky = !!this.features.parts.interleavedAO?.sky && plan.rays.denoiser === "temporal";
    const view = this.draws.collect(scene, camera, {
      projection,
      velocity: preview ? undefined : this.viewVelocity,
      seedVelocity: !!this.viewVelocity && this.temporal?.hasView(scene, camera),
      stats,
      preview,
      hits: preview?.hits ?? this.hits,
      effects: preview?.effects ?? this.effects,
      particles: preview?.particles ?? this.particles,
      lights: preview ? [] : this.lights,
      params: preview ? ViewParams.copy(this.params) : this.params,
      inspector: preview ? undefined : this.inspector,
      routed: routesShadows(this.renderer.contextNode),
      sky: null,
      glass: false,
      air: false,
      origins: false,
      vertexMotion: false,
    });
    const { origins, vertexMotion } = view;
    if (stats.reflectionGuide) {
      const limits = this.device.limits;
      const requested = surfaceLayout({ origins, vertexMotion, guide: true });
      // Two sampled slots in the normal texture budget already cover motion
      // and the previous HDR view. Split and single-pass layouts use the same budget.
      const extra = this.samplingPlan.historyTextures + Number(origins) + 1 - 2;
      if (!fitsSurface(requested, limits)) {
        stats.reflectionGuideReason = "attachment-limit";
      } else if (extra > 0 && !view.hits.textures.reserveGuides(extra)) {
        stats.reflectionGuideReason = "texture-limit";
      }
      if (stats.reflectionGuideReason) stats.reflectionGuide = false;
    }
    const guide = stats.reflectionGuide;
    const wanted = this.features.wanted({
      scene,
      fog: view.hits.media.fog,
      glass: view.glass,
      air: view.air,
      limits: this.device.limits,
      textures: view.hits.textures,
      guides: Number(origins) + Number(guide) + this.samplingPlan.historyTextures,
      // The shadows, the diffuse and the specular light, and the color of the shadows.
      outputs: 3 + Number(view.hits.shadowTint === "color" && stats.lights > 0),
    }, !!preview);
    const surface = surfaceLayout({ origins, vertexMotion, guide, scalar: origins && !view.customOrigin });
    if (!preview) {
      // Adding a display-only guide, a motion attachment or meshlet IDs
      // leaves the visibility and lighting of existing receivers unchanged.
      const before = this.surface;
      if ((before.origins && !before.scalar) !== !!view.customOrigin || before.guide !== guide) this.resetAccumulation();
      this.surface = surface;
    }
    view.hits.layout(this.device.limits.maxStorageBufferBindingSize);
    const frames = preview ? undefined : this.frames(), held = frames && this.hold({ hits: view.hits, stats, plan, wanted });
    if (!preview) {
      view.lack = held?.lack;
      this.draws.submit(camera, view);
    }
    return { surface, lights: view.lights, wanted, frames, held };
  }

  /** Who draws again after this frame, if anybody does. Only then can it wait for something. */
  private frames(): Frames {
    const { backgroundCompile: again } = this;
    const page = typeof again === "function" ? again() : false;
    return !again ? undefined : this.renderer.getAnimationLoop?.() ? "loop" : page ? "page" : undefined;
  }

  /** While the shaders for all of a view are made, others go on that are there. What needs more than they have waits. */
  private hold(view: ShadedView): HeldShaders | undefined {
    const { hits } = view, { pipelines, draws } = this, [active] = pipelines.views;
    if (!active || hits.shadowLayers.overflow || this.serves(active, view)) return;
    view.slots = draws.estimate(hits);
    if (this.readyFor(view)) return;
    const near = pipelines.latest.map(ready => ({ ready, lack: ready.shader.lack(hits.asked) ?? nothing }));
    near.sort((a, b) => a.lack.size - b.lack.size);
    const held = near.find(({ ready, lack }) => !hits.isGlobal(lack.slots) && this.shadersFor(view, ready)?.shaders.key === ready.key);
    if (!held) return;
    const next = this.shadersFor(view);
    if (next && pipelines.defer(next.shaders.key, next.code, draws.frame, next.shaders) === "pipeline-compiling") return held;
  }

  private receives(object: THREE.Object3D, material: THREE.Material) {
    if (this.meshes.batch(object)) return true;
    if ((material as THREE.NodeMaterial).positionNode) material = this.deformations.source(material);
    return this.draws.camera.receives(object, material);
  }

  private normalFor(object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material, deformed?: boolean) {
    const { discards } = this.draws.camera;
    return this.normals.get(
      material,
      geometry,
      Array.isArray((object as THREE.Mesh).material),
      this.temporal?.motion,
      discards.size > 0 && discards.has(material),
      deformed === false ? undefined : this.deformations.prepass(object, material),
      object,
      this.meshes.batch(object)
    );
  }

  private readonly singleOutput = mrt({});
  private velocity?: MeshletVelocity;
  private viewVelocity?: MeshletVelocity;

  /** What a batch may have, with its own material. */
  private select(object: THREE.Object3D, material: THREE.Material) {
    if (!this.receives(object, material)) return;
    if (this.deformations.has(object)) return this.deformations.material(object, material, material);
    // An opaque color or opacity graph can discard without alphaTest.
    if (!this.draws.camera.discards.has(material)) return material;
  }

  /** What a batch and everything beside it are drawn with for the surfaces. */
  private guide(object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material) {
    const receives = this.receives(object, material);
    this.checkCoverage(object, this.meshes.batch(object)?.source ?? material, receives);
    if (!receives) return;
    const normal = this.normalFor(object, geometry, material);
    return this.deformations.has(object) ? this.deformations.material(object, material, normal) : normal;
  }

  // The depth seed needs known depth coverage. Ordinary draws and the meshlet
  // pipeline submit the same view through different paths.
  private checkCoverage(object: THREE.Object3D, material: THREE.Material, receives: boolean) {
    // Three batches only what a depth pass of its own could draw first.
    if (!this.meshes.batch(object)) this.seed.add(object, material, receives, this.discardsLate);
  }

  private readonly discardsLate = (material: THREE.Material) =>
    !!(material as THREE.NodeMaterial).isNodeMaterial && this.hits.discardsLate(material as THREE.MeshPhysicalNodeMaterial);

  private drawNormals: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    const receives = this.receives(object, material);
    if (!this.meshes.outside) this.checkCoverage(object, material, receives);
    if (!receives) return;
    const deformed = this.deformations.has(object);
    const normal = this.normalFor(object, geometry, material, deformed);
    const plain = !deformed && !group && !this.draws.camera.discards.has(material);
    if (this.meshes.repeat(object, plain, scene, camera, geometry, material, normal, lights, clipping, id, this.temporal?.motion)) return;
    const restore = mutePrepassCallbacks(object);
    try {
      if (deformed) {
        this.deformations.draw(
          this.renderer,
          object,
          scene,
          camera,
          geometry,
          material,
          group,
          lights,
          clipping,
          normal,
          id ?? "threeRT:normal"
        );
      } else this.renderer.renderObject(object, scene, camera, geometry, normal, group, lights, clipping, id);
    } finally {
      restore?.();
    }
  };

  /** Draws the scene with one of the passes of the camera. */
  private drawScene({ collect, stats }: CameraView, pass: CameraPass, scene: THREE.Scene, camera: THREE.Camera, draw: Draw, lead?: THREE.Mesh) {
    if (!collect) return this.meshes.render(pass, scene, camera, draw, stats, { moved: !this.surfaceContext.standard, lead });
    collect(scene, camera, draw, lead);
    return false;
  }

  /** The attachments of the G-buffer, with those that the upscaler wants. */
  private displayed(surface: SurfaceLayout, stats: HybridStats, { rays }: FramePlan) {
    const materials = this.draws.camera.albedoSurfaces.size > 0, provided = rays.denoiser === "provider";
    const layout = displaySurface(surface, this.device.limits, provided, materials);
    if (provided && !layout.albedo) stats.materialGuideReason = materials ? "attachment-limit" : "no-material";
    return layout;
  }

  private selectSurface(stats: HybridStats, plan: FramePlan) {
    const layout = this.displayed(this.surface, stats, plan), old = this.gbuffer;
    if (old.layout === layout) return;
    this.gbuffer = normalTarget(layout);
    this.gbuffer.setSize(old.width, old.height);
    old.dispose();
  }

  /** Only a picture that will be enlarged has highlights finer than its pixels. */
  private activeSpecularAA({ stats, plan: { rays }, size }: CameraView) {
    const { specularAA: aa } = this;
    return aa && rays.denoiser !== "provider" && stats.outputWidth && stats.outputHeight &&
      aa.begin(size.x, size.y, stats.outputWidth, stats.outputHeight) ? aa : undefined;
  }

  /** With probes, a clear coat and the surface under it have light of their own. */
  private coatsApart({ stats, on }: CameraView) {
    return on.screenProbes && !stats.reflectionGuideReason;
  }

  /** Everything that has the size of the picture. */
  private resize({ stats, plan, on }: CameraView) {
    const { renderer, gbuffer, size } = this;
    const previous = renderer.getRenderTarget();
    if (previous) size.set(previous.width, previous.height);
    else renderer.getDrawingBufferSize(size);
    stats.materialGuideBytes = gbuffer.layout.materialBytesPerSample * size.x * size.y;
    if (size.x !== gbuffer.width || size.y !== gbuffer.height) {
      gbuffer.setSize(size.x, size.y);
      for (const output of this.outputs) output.setSize(size.x, size.y, 1);
      this.temporal?.resize(size.x,size.y,plan.resize);
    }
    // The passes that read them are recorded before the camera has drawn into them.
    renderer.initRenderTarget(gbuffer);
    if (on.thinReflections) this.features.parts.thinReflections!.resize(renderer, size.x, size.y);
  }

  private prepass(scene: THREE.Scene, camera: THREE.Camera, view: CameraView) {
    const { renderer } = this, { stats, plan, gbuffer } = view;
    const previous = renderer.getRenderTarget();
    const mrt = renderer.getMRT();
    const { background, backgroundNode, matrixWorldAutoUpdate } = scene;
    const { autoClear, autoClearColor, autoClearDepth, contextNode } = renderer;
    const { enabled } = renderer.shadowMap;
    this.textureBias?.begin(plan.textureBias);
    const specularAA = this.activeSpecularAA(view);
    stats.specularAA = !!specularAA;
    const surfaces = this.surfaceContext.update(contextNode, specularAA);
    this.seed.begin(scene);
    const restore = mutePrepassCallbacks(scene);
    try {
      // The same cutout and vertex graphs run in both camera passes. They
      // must see the same effective shadow state. Three's analytic lights
      // only allocate shadow nodes when shadows are enabled.
      if (stats.lights) renderer.shadowMap.enabled = true;
      // SceneDraws.collect() already updated world matrices and prepass mutes
      // callbacks, so skip redundant scene-graph walks in the G-buffer passes.
      scene.matrixWorldAutoUpdate = false;
      // Do not run application lighting or color grading on packed data.
      renderer.contextNode = surfaces;
      scene.background = null;
      scene.backgroundNode = null;
      renderer.autoClear = renderer.autoClearColor = renderer.autoClearDepth = true;
      // r188's visibility buffer needs an explicit MRT to draw triangles
      // instead of a resolve box, which every layout supplies.
      renderer.setMRT(gbuffer.layout.mrt);
      renderer.setRenderTarget(gbuffer);
      this.normals.begin(gbuffer.layout, this.draws.camera, true, renderer.info.frame, this.coatsApart(view));
      this.drawScene(view, "surfaces", scene, camera, this.drawNormals);
      if (view.on.thinReflections) this.features.parts.thinReflections!.draw(renderer, this.draws.camera, this.deformations,
        (stage, draw) => this.drawScene(view, "panes", stage, camera, draw));
    } finally {
      restore?.();
      scene.matrixWorldAutoUpdate = matrixWorldAutoUpdate;
      this.normals.end(() => this.draws.camera.materials());
      renderer.setRenderTarget(previous);
      renderer.setMRT(mrt);
      renderer.autoClear = autoClear;
      renderer.autoClearColor = autoClearColor;
      renderer.autoClearDepth = autoClearDepth;
      renderer.contextNode = contextNode;
      renderer.shadowMap.enabled = enabled;
      scene.background = background;
      scene.backgroundNode = backgroundNode;
    }
  }

  /** What the shaders of this frame read. Three systems write their own part: the lights, the sky and the history. */
  private writeParams(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, plan: FramePlan) {
    const { params, lights, renderer, hits, most, rayShare } = this, { variant, signals } = this.current!;
    writeCamera(params, camera);
    params.clock = this.draws.frame;
    params.textureBias = plan.textureBias;
    params.lightCount = stats.lights;
    if (variant.stillOcclusion) writeStillLamps(params, this.draws.lights.still, hits.lightWriter.lampRadius);
    // Keep the shadow budget independent from a large world-space camera.
    const far = (camera as THREE.PerspectiveCamera).far;
    params.secondaryDistance = this.secondaryDistance ?? (Number.isFinite(far) ? clamp(far, 1000, 1e8) : 1000);
    writeEnvironmentTint(params, scene, stats.tracedSky);
    const { shadow, diffuse, reflection } = plan.rays.spread;
    params.diffuseRays = variant.screenProbes ? 0 : raysOf(this.diffuseRays, rayShare * diffuse);
    params.reflectionRays = raysOf(most.reflectionRays, rayShare * reflection);
    // Less than one ray for each receiver: the roughest have none, whose reflections are missed the least.
    const wanted = Math.min(1, most.reflectionRays * rayShare * reflection);
    params.reflectionLimit = this.reflectionLimit.value = (this.reflectionRoughness ?? 1) * wanted ** 0.42;
    params.shadowSamples = raysOf(most.shadowSamples, rayShare * shadow);
    params.occlusionSamples = raysOf(most.occlusionSamples, rayShare * shadow);
    params.exposure = Math.max(renderer.toneMappingExposure, 1e-5);
    // Shadows-only views have no list for the rays. Include all candidates
    // even when the view budget selects a different subset this frame.
    const { lights: { sun }, camera: { shadowCandidates } } = this.draws;
    let sources: readonly Light[] = shadowCandidates.length ? shadowCandidates : lights;
    // Their interleaved light is that of the sun, with or without a shadow.
    if (variant.interleavedGI && sun && !sources.includes(sun)) sources = [...sources, sun];
    this.mask.setSize(this.size.x, this.size.y, variant.lightSlots);
    // Materials can glow, and they can have lights that the scene does not.
    const changed = hits.emissions?.finish() ?? false;
    stats.historyFrames = this.temporal?.prepare(
      params, scene, camera, renderer.getRenderTarget(), signals, lights,
      this.bounce ? hits.sceneLights : sources,
      changed || hits.materialLightsChanged, plan.jitter
    ) ?? 0;
    if (this.temporal?.lighting.jumped) this.features.lightJumped();
    params.fewLights = variant.lightSlots ? sharedSlots(params) : 0;
    stats.localMotionRegions = params.regionCount;
  }

  /** The passes from the surfaces of the picture to the light on them. `color` is the last picture. */
  private trace(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, plan: FramePlan, chosen: ChosenShaders, color?: GPUTexture) {
    const { device, graph, renderer, backend, uniform, lights, params, size, reflections } = this;
    const batch = this.prepare(stats, chosen);
    const adaptive = stats.raySampling === "adaptive";
    if (!adaptive) stats.rayBudgetLevel = 0;
    reportSizes(stats, size.x, size.y, plan.rays.grid);
    this.writeParams(scene, camera, stats, plan);
    if (params.reflectionRays) stats.reflectionMode = reflections?.mode ?? "hardware";
    if (reflections?.reuse) {
      reflections.color = color;
      const medium = this.hits.media.fog || this.hits.media.count > 0;
      stats.reflectionHistoryReason = reflections.historyBlocker(color, stats.historyFrames, medium);
      stats.reflectionHistory = stats.reflectionHistoryReason === null;
      params.reusesPicture = Number(stats.reflectionHistory);
    }
    params.rayBudgetLevel = adaptive && params.hasHistory ? stats.rayBudgetLevel : 0;
    const feedback = this.current!.variant.emitterFeedback ? this.emitters?.feedback : undefined;
    if (feedback) stats.materialUploadBytes += feedback.prepare(device, params);
    stats.reflectionEmitterBytes = this.emitters?.feedback?.buffer?.size ?? 0;
    device.queue.writeBuffer(uniform, 0, ViewParams.bytes(params, ViewParams.offset("lights") + SceneLight.size * lights.length));
    // The meter of the last frame. Without one this stays zero.
    const gain = meteredGain(renderer);
    const metered: GPUTexture | undefined = gain && backend.get(gain)?.texture;
    if (metered) graph.addUnsafePass("Metered exposure").useBuffer(graph.import("view", uniform), Access.write).setRenderFunc(({ encoder }) =>
      encoder.copyTextureToBuffer({ texture: metered }, { buffer: uniform, offset: ViewParams.offset("meteredExposure") }, [1, 1]));
    stats.deformationUploadBytes += this.deformations.recordFaces(graph, this.hits);
    this.light(new ViewRecording(graph, renderer, scene, stats, { batch, variant: this.current!.variant }), plan, this.current!.signals, feedback);
  }

  /** The surfaces that the camera sees, for every pass of the frame. */
  private surfaceInputs(view: ViewRecording): Resources {
    const { gbuffer, temporal, graph } = this;
    return {
      depth: view.attachment("depth", gbuffer.depthTexture!), normals: view.attachment("normals", gbuffer.texture),
      params: graph.import("view", this.uniform),
      movement: temporal && graph.import("movement", temporal.motion.rows.buffer!),
      reflectionSurface: gbuffer.reflectionSurface && view.attachment("reflection guide", gbuffer.reflectionSurface),
      vertexDelta: gbuffer.vertexDelta && view.attachment("vertex motion", gbuffer.vertexDelta),
    };
  }

  private light(view: ViewRecording, plan: FramePlan, signals: SignalPlan, feedback?: EmitterFeedback) {
    const { graph, batch, variant, stats, scene, width, height } = view, { rayWidth, rayHeight } = stats;
    const { gbuffer, temporal, reflections } = this;
    const { interleavedAO, thinReflections, radianceCache, screenProbes, lightVolume, volumetricFog } = this.features.begin(variant);
    const { resolve } = batch;

    const surfaces = this.surfaceInputs(view);
    const outputs = [view.import("visibility", this.mask.texture), ...this.outputs
      .filter((_, i) => i || !this.features.parts.interleavedAO?.sky || variant.interleavedGI)
      .map((texture, i) => view.import(["diffuse light", "specular light"][i], texture))];
    this.outputTextures.length = 0;
    this.outputTextures.push(...outputs.map(output => output.resource!));
    const motion = temporal?.reproject(graph, batch.reproject!, surfaces, outputs);
    // Which lights every pixel has a shadow of.
    const lightSlots = batch.pickLights && this.mask.recordSlots(view);
    if (lightSlots) view.dispatch(batch.pickLights!, {
      ...surfaces, velocity: motion?.velocity, lightSlotsOut: lightSlots,
      ...batch.accumulateShadows && temporal!.keptSlots(graph, lightSlots),
      ...stats.raySampling === "adaptive" && temporal?.previousShadows(graph, outputs[0], lightSlots),
    }, width, height);
    if (reflections?.reuse) Object.assign(surfaces, reflections.record(graph, surfaces.depth as Handle<GPUTexture>, motion!.velocity, stats.reflectionHistory));
    this.bounce?.updateLights(graph);

    // The rays write their own grid. The resolve expands it, and the history adds the last frames.
    const targets = temporal?.targets(graph, outputs, signals, !!batch.filterReflections) ?? outputs;
    const lightWidth = Math.ceil(width / plan.rays.grid.receivers), lightHeight = Math.ceil(height / plan.rays.grid.receivers);
    const traced = targets.map((target, i) => resolve ? graph.createTexture({
      name: "traced " + outputs[i].name, layers: target.shape.layers,
      ...i ? { width: lightWidth, height: lightHeight, format: "rgba16float" } : { width: rayWidth, height: rayHeight, format: "rgba8unorm" },
    }) : target);
    const color = variant.colored ? this.mask.recordTints(view, !!resolve) : undefined;
    const expansion: Resources = { visibility: targets[0], diffuseOut: targets[1], specularOut: targets[2], ...color?.expansion };
    const cutouts = batch.testCutouts && this.cutouts, cutoutCells = cutouts?.begin(graph, rayWidth, rayHeight);
    const rayCounts = this.probe && graph.import("ray counts", this.probe.buffer);
    if (rayCounts) graph.addClear(rayCounts);
    const cache = radianceCache?.begin(view), probes = screenProbes?.begin(view);
    const rays: Resources = {
      ...surfaces, ...this.hits.inputs(), scene: this.rays as unknown as GPUBindingResource,
      velocity: motion?.velocity, lightPast: motion?.lightPast,
      previousDiffuse: motion && temporal!.previousDiffuse(graph, motion),
      ...(probes && { movers: graph.import("movement of hits", temporal!.motion.movers.buffer!), lastGloss: temporal!.previousGloss(graph, motion!) }),
      sources: feedback?.record(graph, stats.historyFrames <= 1),
      shadowDelta: gbuffer.shadowDelta && view.attachment("shadow origins", gbuffer.shadowDelta),
      visibility: traced[0], diffuseOut: traced[1], specularOut: traced[2],
      ...color?.rays, ...thinReflections?.record(view),
      cutoutCells, rayCounts, radiance: cache, lightSlots, ...probes,
    };

    // The shadows take the occlusion of the same cells along, which has rays of its own.
    const open = batch.traceOcclusion && graph.createTexture({ name: "traced occlusion", width: rayWidth, height: rayHeight, format: variant.stillOcclusion ? "rgba8unorm" : "r32float" });
    const direct = { ...rays, occlusionOut: open, occlusionIn: open };
    if (batch.traceOcclusion) view.dispatch(batch.traceOcclusion, direct, rayWidth, rayHeight);
    view.dispatch(batch.traceShadows, direct, rayWidth, rayHeight);
    cutouts?.trace(graph, cutoutCells!, direct, batch.testCutouts!);
    Object.assign(expansion, interleavedAO?.record(view, rays));
    let queue: QueueFrame | undefined;
    if (batch.traceHits) {
      const { traceHits, shadeHits, indirectLight, tracePanes, lightPanes } = batch;
      const cells = (kernel: Kernel, resources: Resources, w: number, h: number) => view.dispatch(kernel, resources, w, h);
      const grids = this.queuedCells(plan, width, height, variant);
      queue = this.queue!.begin(graph, batch, this.hits.slots, grids, stats);
      queue.run(0, { trace: traceHits, shade: shadeHits, light: indirectLight }, rays, cells);
      if (tracePanes) queue.run(grids.length - 1, { trace: tracePanes, shade: shadeHits, light: lightPanes! }, rays, cells);
    } else {
      this.queue?.dispose();
      if (batch.indirectLight) view.dispatch(batch.indirectLight, rays, lightWidth, lightHeight);
      if (batch.lightPanes) view.dispatch(batch.lightPanes, rays, width, height);
    }
    if (probes) screenProbes!.record(view, { ...rays, ...probes }, queue);
    const air = lightVolume?.record(view, rays);
    volumetricFog?.record(view, { ...rays, ...air }, this.params);
    if (cache) radianceCache!.resolve(view, cache, rays);
    thinReflections?.filter(view, rays);
    if (resolve) view.dispatch(resolve, { raw: traced[0], diffuseIn: traced[1], specularIn: traced[2], ...rays, ...expansion }, width, height);
    if (targets !== outputs) {
      for (const material of this.draws.camera.reflectionSurfaces) this.coats ||= hasCoat(material);
      this.gloss.setSize(this.coats ? width : 1, this.coats ? height : 1, 1);
      temporal!.accumulate(graph, batch, { ...surfaces, wideIn: expansion.wideIn, lightSlots, ...probes }, motion!, targets, outputs,
        this.coats ? view.import("gloss", this.gloss) : undefined);
    }
    stats.reflectionDenoisingBytes = temporal?.reflectionBytes ?? 0;
    this.features.report(stats);
  }

  private context(view: CameraView, variant: VisibilityVariant, original: Context, rasterShadows: boolean) {
    return this.lighting.update({
      original,
      lights: view.lights,
      candidates: this.draws.camera.shadowCandidates,
      variant,
      coatsApart: this.coatsApart(view),
      environment: view.seesSky,
      glass: !!this.features.parts.thinReflections,
      air: !!this.features.parts.lightVolume,
      mixed: this.meshes.mixed,
      meshlets: this.meshes.batched,
      directSpecular: this.directSpecular,
      specularAA: this.surfaceContext.specularAA,
      velocity: this.viewVelocity,
    }, rasterShadows);
  }

  viewIssue(camera: THREE.Camera): RasterReason | null {
    const { renderer } = this;
    const target = renderer.getRenderTarget();
    // Validate the receiver target, including pass nodes with extra outputs.
    if (
      target &&
      ((target.textures.length !== 1 && !renderer.getMRT()) ||
        target.depth !== 1 ||
        target.scissorTest ||
        (target.texture as THREE.CubeTexture).isCubeTexture ||
        renderer.getActiveCubeFace() ||
        renderer.getActiveMipmapLevel())
    )
      return "target";
    const v = target ? target.viewport : renderer.getViewport(this.viewport);
    const size = target ? this.size.set(target.width, target.height) : renderer.getSize(this.size);
    if (v.x || v.y || v.z !== size.x || v.w !== size.y || !size.x || !size.y) return "viewport";
    if (camera instanceof THREE.ArrayCamera) return "camera";
    return null;
  }

  render(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats): RasterReason | null {
    try {
      let reason = this.renderFrame(scene, camera, stats);
      while (reason === "pipeline-error" && this.leaveOut(this.hits)) {
        Object.assign(stats, emptyStats());
        this.inspector?.begin();
        reason = this.renderFrame(scene, camera, stats);
      }
      return reason;
    } catch (error) {
      // The history counts passes that have not run.
      this.resetAccumulation();
      throw error;
    } finally {
      this.meshes.end();
      this.draws.abort();
    }
  }

  // One program that does not compile must not cost the view all of its light.
  private leaveOut(hits: BounceMaterials) {
    return this.pipelines.recover(errorOf => hits.leaveOut(errorOf));
  }

  private renderFrame(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats): RasterReason | null {
    const { coordinateSystem } = this.renderer;
    if (camera.coordinateSystem !== coordinateSystem) {
      // Three.js does this in its first draw, which is after the passes with this camera have been recorded.
      camera.coordinateSystem = coordinateSystem;
      (camera as THREE.PerspectiveCamera).updateProjectionMatrix();
    }
    const display = this.reconstruction?.plan(camera, stats);
    const plan = display ?? this.directPlan;
    const { wanted, frames, held } = this.gather(scene, camera, stats, plan);
    if (this.hits.shadowLayers.overflow) return "shadow-layers";
    if (!stats.instances) {
      if (!held) this.queue?.dispose();
      this.draws.build(camera, 1, stats); // release slots when the last eligible object disappears
      stats.instanceUpdates = this.rays.changes;
      return held ? "pipeline-compiling" : "no-geometry";
    }
    if (!stats.lights && !this.params.occlusionSamples && !this.bounce) return "no-effects";
    if (
      this.temporal &&
      (!this.temporal.motion.fits || this.temporal.motion.rows.bytes > this.device.limits.maxStorageBufferBindingSize)
    )
      return "storage-limit";
    const chosen = this.choose({ hits: this.hits, stats, plan, wanted }, frames, held);
    if (typeof chosen === "string") return chosen;
    this.on = chosen.shaders.features;
    stats.bounce = !!this.bounce;
    stats.diffuseBounces = this.samplingPlan.bounces;
    stats.tracedSky = (!!this.bounce || !!this.features.parts.interleavedAO?.sky) && this.hits.seesSky;
    if (this.meshes.begin(scene, camera, this.temporal?.motion, this.viewVelocity)) this.resetAccumulation();
    this.recordScene(camera, stats, this.heightOf(display));
    const draw = (color?: GPUTexture, finish?: (surfaces: NormalTarget) => void) => {
      this.selectSurface(stats, plan);
      const { graph, on, lights, size, gbuffer, hits: { seesSky } } = this;
      graph.beginRecording(this.renderer.info.frame);
      this.recordPicture(scene, camera, { stats, plan, on, lights, size, gbuffer, seesSky },
        () => this.trace(scene, camera, stats, plan, chosen, color));
      finish?.(gbuffer);
      graph.endRecordingAndExecute();
    };
    if (display) {
      this.reconstruction!.render(
        display,
        camera,
        this.temporal,
        this.outputTextures,
        stats,
        draw,
        this.hits.media.fog || this.hits.media.count > 0
      );
    } else {
      draw();
    }
    return null;
  }

  /** So many rows of pixels the camera draws. */
  private heightOf(display?: { view?: { provider?: { input: readonly [number, number] }; desired: readonly [number, number] } }) {
    if (display?.view) return (display.view.provider?.input ?? display.view.desired)[1];
    return (this.renderer.getRenderTarget() ?? this.renderer.getDrawingBufferSize(new THREE.Vector2())).height;
  }

  /** The passes that prepare what the camera and the rays see. */
  private recordScene(camera: THREE.Camera, stats: HybridStats, height: number) {
    const { graph, particles, deformations } = this;
    graph.beginRecording(this.renderer.info.frame);
    // Before the GPU builds the ray scene, which the G-buffer does not need. After it the draws would wait for both.
    stats.askedCopies = this.meshes.recordCopies(graph, camera);
    if (particles.active) {
      particles.record(graph, this.hits.prepareParticles(this.device));
      stats.computedParticles = particles.dispatched;
      stats.particleUploadBytes = particles.bytes;
    }
    deformations.record(graph);
    stats.deformedVertices = deformations.dispatched;
    stats.deformationUploadBytes = deformations.bytes;
    graph.addExternalPass("Ray scene", () => reportBuilds(stats, this.rays, this.draws.build(camera, height, stats)));
    graph.endRecordingAndExecute();
  }

  /** The passes of a picture, in order. */
  private recordPicture(scene: THREE.Scene, camera: THREE.Camera, view: CameraView, trace: () => void) {
    const { graph, size } = this;
    this.resize(view);
    view.stats.visibleTriangles = this.meshes.recordTriangles(graph, camera, size.x, size.y,
      { receivers: this.draws.camera.receivers, deformed: this.deformations });
    graph.addExternalPass("Surfaces", () => this.prepass(scene, camera, view));
    trace();
    this.loops?.update(camera, view.lights, view.gbuffer, graph);
    graph.addExternalPass("Picture", () => this.shade(scene, camera, view));
  }

  // Auxiliary and primary cameras can use identical attachment formats and
  // lighting. Keep their render objects apart so switching the lighting
  // context does not tear down both sets of uniforms and shaders every frame.
  private drawLit: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    // A transparent receiver or a material-local light list can require
    // raster shadows even when all the scene's shadow lights are traced.
    const receives = this.receives(object, material);
    const { renderer } = this;
    const previous = renderer.contextNode;
    const separate = separateShadows(object, material, receives);
    const visual = this.inspector?.visual;
    const output = visual ? this.inspector!.color(object, material) : material;
    const deformed = this.deformations.has(object);
    const pass = visual ? "threeRT:coverage" : deformed || receives ? "threeRT:lit" : "threeRT:raster";
    const passId = id == null || (visual && !deformed) ? pass : pass + ":" + id;
    try {
      if (separate) renderer.contextNode = this.lighting.raster;
      if (deformed) {
        this.deformations.draw(
          renderer,
          object,
          scene,
          camera,
          geometry,
          material,
          group,
          lights,
          clipping,
          output,
          passId
        );
      } else renderer.renderObject(object, scene, camera, geometry, output, group, lights, clipping, passId);
    } finally {
      if (separate) renderer.contextNode = previous;
    }
  };

  private readonly seed: DepthSeed;
  // Every pixel of the G-buffer has to be a sample of the target. With a logarithmic depth the materials write their own,
  // and are rejected after they have run.
  private depthSeed(scene: THREE.Scene, target: THREE.RenderTarget | null, { gbuffer, size, collect }: CameraView) {
    const { renderer } = this;
    if (scene.overrideMaterial || this.inspector?.visual || renderer.logarithmicDepthBuffer ||
        (target ?? renderer).samples > 1 || !(target ? target.depthBuffer : renderer.depth) ||
        (!collect && target && (target.width !== size.x || target.height !== size.y || target.scissorTest))) return;
    return this.seed.of(gbuffer.depthTexture!, !!collect);
  }

  /** Draws the scene with the light that the rays have found. */
  private shade(scene: THREE.Scene, camera: THREE.Camera, view: CameraView) {
    const { renderer } = this, { stats } = view;
    const { contextNode: original } = renderer;
    const target = renderer.getRenderTarget();
    const isolate = this.meshes.batched && target && !renderer.getMRT();
    const enabled = renderer.shadowMap.enabled, { backgroundNode } = scene;
    try {
      if (stats.lights) renderer.shadowMap.enabled = true;
      const variant = view.variant ?? this.current!.variant;
      if (isolate) {
        this.singleOutput.setBlendMode(target.texture.name, this.singleOutput.getBlendMode("output"));
        renderer.setMRT(this.singleOutput);
      }
      const { thinReflections, volumetricFog } = this.features.parts;
      if (variant.interleavedGI || thinReflections) this.skyTint.update(this.params);
      renderer.contextNode = this.context(view, variant, original, enabled);
      this.lighting.state.drawing = true;
      if (view.on.volumetricFog) scene.backgroundNode = volumetricFog!.plain(scene, renderer) ?? backgroundNode;
      const { spare } = this.meshes;
      stats.depthReused = this.drawScene(view, "picture", scene, camera, this.drawLit, this.depthSeed(scene, target, view));
      stats.earlyDraws = spare.objects;
      stats.earlyMs = spare.spent;
      stats.active = true;
    } finally {
      // The shaders of a compile are built later, as if it still drew.
      this.lighting.state.drawing = !!view.collect;
      scene.backgroundNode = backgroundNode;
      if (isolate) renderer.setMRT(null);
      renderer.contextNode = original;
      renderer.shadowMap.enabled = enabled;
    }
  }

  private resetAccumulation() {
    this.temporal?.reset();
    this.reconstruction?.reset();
    this.features.invalidate();
  }

  resetHistory() {
    this.meshes.forget();
    this.draws.invalidateHistory();
    this.resetAccumulation();
  }

  // A scissor or application draw hook can temporarily bypass RT while a
  // PassNode still consumes velocity. Continue its per-camera pose history.
  private rasterContext?: { original: Context; version: number; node: Context };
  raster(scene: THREE.Scene, camera: THREE.Camera) {
    const { renderer } = this;
    const view = this.meshes.meshlets();
    if (!view && !this.velocity) return renderer.render(scene,camera);
    const velocity = this.velocity ??= new MeshletVelocity();
    const poses = velocity.raster(scene,camera,renderer.info.frame,!!view);
    if (!poses || poses.array.byteLength > this.device.limits.maxStorageBufferBindingSize) return renderer.render(scene,camera);
    const { contextNode: original } = renderer;
    const previous = this.rasterContext;
    if (!previous || previous.original !== original || previous.version !== original.version) {
      const hooks = flow(original);
      const overrideNodes = new Map(hooks.overrideNodes);
      velocity.install(overrideNodes, object => this.meshes.batch(object));
      this.rasterContext = {original, version:original.version, node:context({...hooks,overrideNodes})};
    }
    try {
      renderer.contextNode = this.rasterContext!.node;
      this.meshes.raster(scene, camera, velocity);
    } finally {
      renderer.contextNode = original;
    }
  }

  dispose() {
    this.lighting.dispose();
    this.velocity?.dispose();
    this.pipelines.dispose();
    this.current = undefined;
    this.probe?.buffer.destroy();
    this.features.dispose();
    this.queue?.dispose();
    this.cutouts?.dispose();
    this.emitters?.feedback?.dispose();
    this.reflections?.dispose();
    this.graph.dispose();
    this.reconstruction?.dispose();
    this.temporal?.dispose();
    this.outputTextures.length = 0;
    this.mask.dispose();
    this.deformations.dispose();
    this.effects.dispose();
    this.particles.dispose();
    this.draws.dispose();
    this.meshes.dispose();
    this.chunks?.dispose();
    this.rays.destroy();
    this.gbuffer.dispose();
    this.seed.dispose();
    this.normals.dispose();
    for (const t of [...this.outputs, this.gloss]) t.dispose();
    this.loops?.dispose();
    this.uniform.destroy();
    this.hits.dispose();
    this.lights.length = 0;
  }
}
