/// <reference types="@webgpu/types" />
// Owns the resources and execution order of one hybrid view. Both explicit
// compilation and a draw use the same scene selection and shader variants.
import * as THREE from "three/webgpu";
import { attributeBuffer, flow, prepareNodeState, type Context, type Draw, type NativeBackend, type RayScene } from "../three-compat.ts";
import { MeshletTables, MeshletVelocity, MeshletView, meshletPipeline } from "./raster/meshlet.ts";
import { context, mrt, uniform } from "three/tsl";
import type { ReflectionDebugView } from "./lighting/reflection-debug.ts";
import { viewShaders } from "./view-shaders.ts";
import { Light as SceneLight } from "./view/light.ts";
import { ViewParams, writeCamera, writeSettings } from "./view/view.ts";
import { HitQueue, type QueueFrame, type RayCells } from "./tracing/hit-queue.ts";
import { probeCells } from "./lighting/probes.ts";
import { CutoutCells } from "./tracing/cutouts.ts";
import { directPlan, type FramePlan } from "./view/frame-plan.ts";
import { Reconstruction } from "./upscaling/reconstruction.ts";
import { LightLoops } from "./lights/light-loop.ts";
import { SkyTint } from "./raster/sky-tint.ts";
import { CameraLighting, routesShadows, separateShadows } from "./raster/camera-lighting.ts";
import { Features, featureTables } from "./features.ts";
import { ShadowMask } from "./lighting/shadow-mask.ts";
import { ViewRecording } from "./view/recording.ts";
import { hasCoat } from "./view/receiver.ts";
import { fixedLights, slotLimit } from "./view/shadow-channels.ts";
import { reportBuilds, reportMaterials, reportSizes } from "./report.ts";
import { SpecularAA } from "./raster/specular-aa.ts";
import { TextureBias } from "./raster/texture-bias.ts";
import { VisibilityPipelines } from "./pipelines.ts";
import { reportVariant, variantKey, visibilityVariant, type VariantSetup } from "./variant.ts";
import type { FeatureSwitches, VisibilityVariant } from "./view/program.ts";
import { planSignals, type SignalPlan } from "./view/signals.ts";
import { TemporalFilter } from "./lighting/temporal.ts";
import { directionalSky, skyOccluder } from "./lighting/sky-motion.ts";
import { meteredGain } from "./exposure.ts";
import { EmissionHistory, writeEnvironmentTint } from "./lights/light-history.ts";
import { ParticlePass } from "./scene/particles.ts";
import { RayEffects } from "./scene/effects.ts";
import { DeformationPass } from "./scene/deform.ts";
import { ReflectionEmitters } from "./lights/emitter-sampling.ts";
import { EmitterFeedback, supportsEmitterFeedback } from "./lights/emitter-feedback.ts";
import { MaterialWarmup } from "./warmup.ts";
import { DeformationWarmup } from "./deformation-warmup.ts";
import type { HybridInspector } from "./materials/diagnostics.ts";
import { displaySurface, fitsSurface, normalTarget, surfaceLayout } from "./view/gbuffer.ts";
import { GuidePipeline, mutePrepassCallbacks, NormalMaterials, SurfaceContext } from "./raster/prepass.ts";
import { steadyVelocity } from "./raster/steady.ts";
import { RetainedPrepass, rigidReceiver } from "./raster/retained-prepass.ts";
import { RayChunks } from "./scene/chunks.ts";
import { DepthSeed } from "./raster/depth-seed.ts";
import { VisibleTriangles } from "./raster/visible.ts";
import { RenderGraph, type Handle, type Resources } from "./graph/graph.ts";
import type { Kernel, Shader } from "./graph/shader.ts";
import { ReflectionPass } from "./tracing/reflections.ts";
import { RayProbe } from "./view/counters.ts";
import type { DirectLight as Light } from "./lights/lights.ts";
import { BounceMaterials } from "./tracing/bounce.ts";
import type { SurfaceDispatch } from "./materials/programs.ts";
import { clamp, emptyStats, planSampling, type RasterReason, type RayGrid, type HybridOptions, type HybridStats } from "./settings/options.ts";
import { SceneDraws, type Preview, type TraceEstimate } from "./gather.ts";

/** A part of the rays that the options ask for, but at least one if they ask for any. */
const raysOf = (most: number, part: number) => most && Math.max(1, Math.round(most * part));

export class VisibilityPass {
  // Isolate the diffuse contribution after reconstruction without changing
  // the ray distribution, exposure, individual light state or specular paths.
  readonly diffuseVisibility = uniform(1);
  readonly specularVisibility = uniform(1);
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
  private readonly retainedPrepass?: RetainedPrepass;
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
  readonly warmup?: MaterialWarmup;
  private readonly staged?: DeformationWarmup;
  private readonly backgroundCompile: boolean;
  private readonly materialBinning?: boolean;
  private readonly queue?: HitQueue;
  private readonly queueSize = new THREE.Vector2();
  private readonly draws: SceneDraws;
  private readonly emitters?: ReflectionEmitters;
  private readonly lights: Light[] = [];
  private readonly pipelines: VisibilityPipelines;
  private current?: { switches: string; variant: VisibilityVariant; signals: SignalPlan; dispatch?: SurfaceDispatch };
  private readonly cutouts?: CutoutCells;
  private readonly temporal?: TemporalFilter;
  private sky?: THREE.Texture;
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
  private readonly visible?: VisibleTriangles;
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
    if (rays.prepassBundles && options.retainedPrepass !== false) this.retainedPrepass = new RetainedPrepass(renderer);
    this.warmup = options.prewarm ? new MaterialWarmup() : undefined;
    const budget = options.materialWarmupMs ?? (options.prewarm ? 2 : 0);
    if (budget > 0) this.staged = new DeformationWarmup(budget);
    this.backgroundCompile = !!options.backgroundCompile;
    this.materialBinning = options.materialBinning;
    this.renderer = renderer;
    this.device = device;
    this.rays = rays;
    const errorOf = rays.errorOf?.bind(rays);
    this.particles = new ParticlePass(renderer, device, a => attributeBuffer(renderer, a, 3), errorOf);
    this.deformations = new DeformationPass(
      device,
      renderer,
      a => attributeBuffer(renderer, a, 3),
      t => backend.get(t).texture,
      errorOf
    );
    steadyVelocity(renderer);
    rays.profileHybrid?.(this);
    this.backend = backend;
    this.shadows = options.shadows ?? true;
    this.proxyTolerance = options.proxyTolerance ?? 0;
    const { maxShadowLights = 7 } = options;
    if (!Number.isInteger(maxShadowLights) || maxShadowLights < 1 || maxShadowLights > slotLimit)
      throw new RangeError("maxShadowLights must be an integer from 1 to " + slotLimit);
    this.mask = new ShadowMask(maxShadowLights);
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
    this.pipelines = new VisibilityPipelines(device, rays.prepareShader?.bind(rays), errorOf);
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
    if (parts.interleavedAO?.sky) this.outputs.push(new THREE.StorageTexture());
    for (const texture of [...this.outputs, this.gloss]) {
      texture.type = THREE.HalfFloatType;
      texture.generateMipmaps = false;
    }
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
      const feedback = plan.accumulate && supportsEmitterFeedback(device.limits, this.traceBuffers(this.hits, false))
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
      reflectionDenoising: plan.accumulate && options.reflectionDenoising !== false && samples >= 1,
      emitterFeedback: !!this.emitters?.feedback,
      cutouts: !!this.cutouts,
    };
    const { lightWriter } = this.hits;
    if (options.nearLights) this.loops = new LightLoops(renderer, this.graph, lightWriter);
    if (options.rayChunks && RayChunks.supported(rays) && !this.bounce) this.chunks = new RayChunks(device, rays);
    if (options.visibleTriangles) {
      const visible = new VisibleTriangles(renderer, device, rays, this.chunks);
      if (visible.supported) this.visible = visible;
    }
    const { effects = "reflections" } = options;
    this.draws = new SceneDraws({
      visible: this.visible,
      chunks: this.chunks,
      renderer,
      device,
      rays,
      deformations: this.deformations,
      motion: this.temporal?.motion,
      shadows: this.shadows,
      fixedLights: Math.min(fixedLights, maxShadowLights),
      effects: effects === "reflections" && !params.reflectionRays ? "marked" : effects,
      bounce: !!this.bounce,
      occlusion: params.occlusionSamples > 0 || plan.interleavedGI,
      tintedShadows: options.tintedShadows,
      distantRefits: options.distantRefits,
      reflections: this.reflections,
      emitters: this.emitters,
      traceReflections: params.reflectionRays > 0 && options.reflectionGuide !== false,
      materialGuides: this.reconstruction?.wantsMaterial,
    });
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
      diffuse: !!this.diffuseRays,
      specular: params.reflectionRays > 0,
      lean: !!this.visible,
      diffuseVisibility: this.diffuseVisibility,
      specularVisibility: this.specularVisibility,
      receives: (object, material) => this.receives(object, material),
      seesCoat: (object, material) => this.draws.reflectionSurfaces.has(this.projected?.batch(object)?.source ?? this.deformations.source(material)),
      batch: object => this.projected?.batch(object),
    });
    this.uniform = device.createBuffer({
      size: ViewParams.size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  private prepare(stats: HybridStats, plan: FramePlan, reusePipeline: boolean) {
    const { device, hits } = this;
    const motion = this.temporal?.motion;
    if (motion) {
      stats.motionUploadBytes = motion.rows.upload(device);
      if (this.features.parts.screenProbes) stats.motionUploadBytes += motion.movers.upload(device);
      stats.movingInstances = motion.moving;
    }
    stats.denoiser = this.samplingPlan.rays.own.denoiser;
    stats.normalUploadBytes = hits.upload(device);
    reportMaterials(stats, hits);
    const { key, code, switches, variant, signals } = this.variant(hits, stats, plan, this.on);
    const { batch, source } = reusePipeline ? this.pipelines.reuse() : this.pipelines.use(key, code);
    // A view that waits for a program differs from the current one by its materials alone.
    if (!reusePipeline) this.current = { switches, variant, signals, dispatch: hits.dispatch };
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

  /** The program of a view, and the switches it is built with. */
  private variant(hits: BounceMaterials, stats: HybridStats, plan: FramePlan, features: FeatureSwitches, surface: { origins: boolean; vertexMotion: boolean } = this.surface, groups?: boolean) {
    const variant = visibilityVariant(this.setup, {
      hits,
      features,
      buffers: this.traceBuffers(hits, groups),
      rays: plan.rays,
      sky: this.params.environment !== 0,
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
      oneSided: !!this.rays.supportsSides,
      radianceLibrary: this.rays.radianceLibrary,
      grid: plan.rays.grid,
      signals,
      bounces: Math.max(1, this.samplingPlan.bounces),
      motion: !!this.temporal,
      proxyTolerance: this.proxyTolerance,
      coverage: hits.coverage,
      paths: hits.paths,
      counters: this.probe,
    });
    return { key: switches + "|" + hits.shaderKey, switches, variant, signals, code };
  }

  // The optional cache gets a spare binding only after accounting for
  // the full trace group. It must never push a working view to raster.
  private traceBuffers(hits: BounceMaterials, groups?: boolean) {
    return (
      hits.storageBuffers(groups) +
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

  /** Who puts hits into the queue: the receivers, then the probes if they bring the diffuse light. */
  private queuedCells({ rays: { spread, grid } }: FramePlan, width: number, height: number, probes: boolean): RayCells[] {
    const samples = (probes ? 0 : raysOf(this.diffuseRays, spread.diffuse)) + raysOf(this.most.reflectionRays, spread.reflection);
    const receivers = { width: Math.ceil(width / grid.dispatch), height: Math.ceil(height / grid.dispatch), samples: Math.max(samples, 1) };
    return probes ? [receivers, probeCells(width, height)] : [receivers];
  }

  /** The features that the view gets, or nothing if it has no room for the rays. */
  private prepareVisibility(hits: BounceMaterials, stats: HybridStats, plan: FramePlan, wanted: FeatureSwitches, estimate?: TraceEstimate) {
    const groups = estimate?.groups;
    const limits = this.device.limits;
    const buffers = this.traceBuffers(hits, groups);
    if (buffers > limits.maxStorageBuffersPerShaderStage || hits.maxBytes > limits.maxStorageBufferBindingSize)
      return;
    const { width, height } = this.renderer.getRenderTarget() ?? this.renderer.getDrawingBufferSize(this.queueSize);
    const features = this.features.allowed(wanted, {
      limits, buffers, denoiser: plan.rays.denoiser, sky: this.params.environment !== 0, width, height, stats,
    });
    stats.materialBinningReason = this.materialBinning && !this.queue ? "inline" : null;
    hits.sharesRadiance = features.radianceCache;
    hits.assemble(groups, Math.max(1, this.samplingPlan.bounces), this.params.reflectionBounces, recommended => {
      if (!this.queue || !(this.materialBinning ?? recommended)) return false;
      const used = buffers + featureTables(features);
      // The feedback of the emitters comes first where there is no room for both.
      const feedback = this.materialBinning === undefined && this.setup.emitterFeedback &&
        plan.rays.denoiser === "temporal" && supportsEmitterFeedback(limits, used);
      stats.materialBinningReason = this.queueIssue(hits, used + Number(feedback), estimate?.slots ?? hits.slots,
        this.queuedCells(plan, width, height, features.screenProbes));
      return !stats.materialBinningReason;
    });
    return features;
  }

  // Share the material decisions with render(), without advancing motion,
  // touching live geometry or recording a hidden render into the app target.
  async compileAsync(scene: THREE.Scene, camera: THREE.Camera) {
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
      groups: false,
      slots: 0,
      vertices: new Map<string, () => Shader>(),
    };
    const stats = emptyStats();
    try {
      const plan = this.reconstruction?.plan(camera) ?? this.directPlan;
      const attachments = this.gather(scene, camera, stats, plan, preview);
      if (hits.shadowLayers.overflow || !preview.slots || (!stats.lights && !this.params.occlusionSamples && !this.bounce))
        return;
      const features = this.prepareVisibility(hits, stats, plan, attachments.wanted, preview);
      if (!features) return;
      const compile = async () => {
        for (;;) {
          const { key, code } = this.variant(hits, stats, plan, features, attachments, preview.groups);
          try { return await this.pipelines.compileAsync(key, code); }
          catch (error) { if (!this.leaveOut(hits)) throw error; }
        }
      };
      await Promise.all([
        compile(),
        this.particles.compileAsync(preview.particles),
        this.deformations.compileAsync(preview.vertices),
      ]);
    } finally {
      preview.effects.dispose();
      preview.particles.dispose();
      hits.dispose();
    }
  }

  private gather(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, plan: FramePlan, preview?: Preview) {
    const projection = this.projection();
    if (!preview) {
      const { renderer } = this;
      this.viewVelocity = (projection || this.velocity || !this.temporal?.motion) && renderer.getMRT()?.has("velocity")
        ? (this.velocity ??= new MeshletVelocity()) : undefined;
      this.viewVelocity?.begin(camera, renderer.info.frame, !!projection);
      // Sparse rays bring the light of the sky, and they need a history here.
      this.hits.sky = !!this.features.parts.interleavedAO?.sky && plan.rays.denoiser === "temporal";
    }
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
    if (!preview) {
      // Adding a display-only guide, a motion attachment or meshlet IDs
      // leaves the visibility and lighting of existing receivers unchanged.
      const { surface } = this;
      if ((surface.origins && !surface.scalar) !== !!view.customOrigin || surface.guide !== guide) this.resetAccumulation();
      this.surface = surfaceLayout({ origins, vertexMotion, guide, scalar: origins && !view.customOrigin });
    }
    view.hits.layout(this.device.limits.maxStorageBufferBindingSize);
    const background = !preview && this.backgroundCompile && !!this.renderer.getAnimationLoop?.();
    const pending = background ? this.pendingSurfaces(stats, plan, wanted) : undefined;
    if (!preview) {
      view.pending = pending?.slots;
      this.draws.submit(camera, view);
    }
    return { origins, vertexMotion, wanted, background, pending };
  }

  // Only the surface switch may change. Check the rest of the shader and
  // all its resource bindings before leaving pending instances out of the
  // TLAS. A cached or completed request can use the full scene immediately.
  private pendingSurfaces(stats: HybridStats, plan: FramePlan, wanted: FeatureSwitches) {
    const { current, hits } = this;
    if (!current?.dispatch || hits.shadowLayers.overflow) return;
    const slots = hits.pendingSurfaces(current.dispatch);
    if (!slots) return;
    const estimate = this.draws.pendingLayout(hits);
    const features = this.prepareVisibility(hits, stats, plan, wanted, estimate);
    if (!features || hits.dispatch?.layout !== current.dispatch.layout) return;
    const next = this.variant(hits, stats, plan, features, this.surface, estimate.groups);
    if (next.switches !== current.switches) return;
    if (this.pipelines.defer(next.key, next.code, this.draws.frame) === "pipeline-compiling") {
      return { key: next.key, slots };
    }
  }

  private receives(object: THREE.Object3D, material: THREE.Material) {
    if (this.projected?.batch(object)) return true;
    if (this.warmup?.receives(object, material)) return true;
    if ((material as THREE.NodeMaterial).positionNode) material = this.deformations.source(material);
    return this.draws.receives(object, material);
  }

  private normalFor(object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material, deformed?: boolean) {
    const discards = this.hits.discards.size > 0 && this.hits.discards.has(material);
    return this.normals.get(
      material,
      geometry,
      Array.isArray((object as THREE.Mesh).material),
      this.temporal?.motion,
      discards,
      deformed === false ? undefined : this.deformations.prepass(object, material),
      object,
      this.projected?.batch(object)
    );
  }

  private readonly singleOutput = mrt({});
  private readonly tables = new MeshletTables();
  private velocity?: MeshletVelocity;
  private viewVelocity?: MeshletVelocity;
  private readonly projections = new WeakMap<THREE.StandardDrawingPipeline, MeshletView>();
  private projected?: MeshletView;
  private previousProjection?: MeshletView;
  private projection() {
    const pipeline = this.renderer.drawingPipeline;
    if (!meshletPipeline(pipeline) || this.inspector?.visual) return;
    let view = this.projections.get(pipeline);
    if (!view) {
      view = new MeshletView(pipeline, this.guides, (object, material) => {
        if (!this.receives(object, material)) return;
        if (this.deformations.has(object)) return this.deformations.material(object, material, material);
        // An opaque color or opacity graph can discard without alphaTest.
        if (!this.hits.discards.has(material)) return material;
      }, this.tables);
      this.projections.set(pipeline, view);
    }
    return view;
  }
  private readonly guides = new GuidePipeline((object, geometry, material) => {
    const receives = this.receives(object, material);
    this.checkSky(object, this.projected?.batch(object)?.source ?? material, receives);
    if (!receives) return;
    const normal = this.normalFor(object, geometry, material);
    return this.deformations.has(object) ? this.deformations.material(object, material, normal) : normal;
  });

  // Background motion needs known depth coverage. Ordinary draws and the
  // meshlet pipeline submit the same view through different paths.
  private checkSky(object: THREE.Object3D, material: THREE.Material, receives: boolean) {
    if (this.sky && (!receives || !skyOccluder(object, material))) this.sky = undefined;
  }

  private drawNormals: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    const receives = this.receives(object, material);
    this.checkSky(object, material, receives);
    if (!receives) return;
    const deformed = this.deformations.has(object);
    const normal = this.normalFor(object, geometry, material, deformed);
    this.staged?.drawn(object, normal);
    const retained = this.retainedPrepass;
    if (retained?.active) {
      if (!deformed && !group && !this.hits.discards.has(material) && rigidReceiver(object, geometry, material)) {
        retained.draw(object as THREE.Mesh, scene, camera, geometry, normal, lights, clipping, id, this.temporal?.motion);
        return;
      }
      retained.flush();
    }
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

  private stage(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, draw: Draw, lit: boolean) {
    const { renderer, deformations, staged } = this;
    if (!staged || this.inspector?.visual) return draw;
    return staged.wrap(scene, camera, draw, lit, stats, (mesh, source, lights) => {
      const output = lit ? source : this.normalFor(mesh, mesh.geometry, source);
      const material = deformations.material(mesh, source, output);
      const previous = renderer.contextNode;
      try {
        if (lit && separateShadows(mesh, source, true)) renderer.contextNode = this.lighting.raster;
        if (prepareNodeState(renderer, mesh, material, scene, camera, lights, lit ? "threeRT:lit" : "threeRT:normal"))
          return output;
      } finally {
        renderer.contextNode = previous;
      }
    });
  }

  private selectSurface(stats: HybridStats, { rays }: FramePlan) {
    const materials = this.draws.albedoSurfaces.size > 0, provided = rays.denoiser === "provider";
    const layout = displaySurface(this.surface, this.device.limits, provided, materials);
    if (provided && !layout.albedo) stats.materialGuideReason = materials ? "attachment-limit" : "no-material";
    const old = this.gbuffer;
    if (old.layout === layout) return;
    this.gbuffer = normalTarget(layout);
    this.gbuffer.setSize(old.width, old.height);
    old.dispose();
  }

  /** Only a picture that will be enlarged has highlights finer than its pixels. */
  private activeSpecularAA(stats: HybridStats, { rays }: FramePlan) {
    const { specularAA: aa, size } = this;
    return aa && rays.denoiser !== "provider" && stats.outputWidth && stats.outputHeight &&
      aa.begin(size.x, size.y, stats.outputWidth, stats.outputHeight) ? aa : undefined;
  }

  /** With probes, a clear coat and the surface under it have light of their own. */
  private coatsApart(stats: HybridStats) {
    return this.on.screenProbes && !stats.reflectionGuideReason;
  }

  private prepass(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, plan: FramePlan) {
    const { renderer, gbuffer, size } = this;
    const previous = renderer.getRenderTarget();
    const mrt = renderer.getMRT();
    if (previous) size.set(previous.width, previous.height);
    else renderer.getDrawingBufferSize(size);
    stats.materialGuideBytes = gbuffer.layout.materialBytesPerSample * size.x * size.y;
    if (size.x !== gbuffer.width || size.y !== gbuffer.height) {
      gbuffer.setSize(size.x, size.y);
      for (const output of this.outputs) output.setSize(size.x, size.y, 1);
      this.temporal?.resize(size.x,size.y,plan.resize);
    }
    stats.visibleTriangles = !this.projected && !this.inspector?.visual && !!this.visible?.run(this.graph, camera, size.x, size.y);
    const { background, backgroundNode, matrixWorldAutoUpdate } = scene;
    const { autoClear, autoClearColor, autoClearDepth, contextNode, drawingPipeline } = renderer;
    this.textureBias?.begin(plan.textureBias);
    const specularAA = this.activeSpecularAA(stats, plan);
    stats.specularAA = !!specularAA;
    const surfaces = this.surfaceContext.update(contextNode, specularAA);
    const restore = mutePrepassCallbacks(scene);
    try {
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
      this.normals.begin(gbuffer.layout, this.draws, true, renderer.info.frame, this.coatsApart(stats));
      this.guides.mixed = false;
      const draw = this.stage(scene, camera, stats, this.drawNormals, false);
      if (this.projected) renderer.drawingPipeline = this.projected;
      else renderer.setRenderObjectFunction(draw);
      if (!this.projected && this.retainedPrepass && this.surfaceContext.standard && !this.inspector?.visual && !scene.overrideMaterial &&
          !(camera as THREE.ArrayCamera).isArrayCamera) {
        this.retainedPrepass.render(draw, stats, () => renderer.render(scene, camera), this.visible);
      } else {
        this.retainedPrepass?.clear();
        renderer.render(scene, camera);
      }
      if (this.on.thinReflections) {
        if (this.projected) renderer.drawingPipeline = drawingPipeline;
        this.features.parts.thinReflections!.draw(renderer, camera, size.x, size.y, this.draws.panes, this.hits.discards, this.deformations);
      }
    } finally {
      restore?.();
      scene.matrixWorldAutoUpdate = matrixWorldAutoUpdate;
      renderer.setRenderObjectFunction(null);
      if (renderer.drawingPipeline !== drawingPipeline) renderer.drawingPipeline = drawingPipeline;
      this.normals.end(this.staged?.retained);
      renderer.setRenderTarget(previous);
      renderer.setMRT(mrt);
      renderer.autoClear = autoClear;
      renderer.autoClearColor = autoClearColor;
      renderer.autoClearDepth = autoClearDepth;
      renderer.contextNode = contextNode;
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
    // Keep the shadow budget independent from a large world-space camera.
    const far = (camera as THREE.PerspectiveCamera).far;
    params.secondaryDistance = this.secondaryDistance ?? (Number.isFinite(far) ? clamp(far, 1000, 1e8) : 1000);
    writeEnvironmentTint(params, scene, stats.tracedSky);
    const { shadow, diffuse, reflection } = plan.rays.spread;
    params.diffuseRays = variant.screenProbes ? 0 : raysOf(this.diffuseRays, rayShare * diffuse);
    params.reflectionRays = raysOf(most.reflectionRays, rayShare * reflection);
    params.shadowSamples = raysOf(most.shadowSamples, rayShare * shadow);
    params.occlusionSamples = raysOf(most.occlusionSamples, shadow);
    params.exposure = Math.max(renderer.toneMappingExposure, 1e-5);
    // Shadows-only views have no list for the rays. Include all candidates
    // even when the view budget selects a different subset this frame.
    const { shadowCandidates, sun } = this.draws;
    let sources: readonly Light[] = shadowCandidates.length ? shadowCandidates : lights;
    // Their interleaved light is that of the sun, with or without a shadow.
    if (variant.interleavedGI && sun && !sources.includes(sun)) sources = [...sources, sun];
    this.mask.setSize(this.size.x, this.size.y, variant.lightSlots);
    // Materials can glow, and they can have lights that the scene does not.
    const changed = hits.emissions?.finish() ?? false;
    stats.historyFrames = this.temporal?.prepare(
      params, scene, camera, renderer.getRenderTarget(), signals, lights,
      this.bounce ? hits.sceneLights : sources,
      changed || hits.materialLightsChanged, this.surfaceContext.standard ? this.sky : undefined, plan.jitter
    ) ?? 0;
    if (this.temporal?.lighting.jumped) this.features.lightJumped();
    stats.localMotionRegions = params.regionCount;
  }

  private trace(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, plan: FramePlan, reusePipeline: boolean, color?: GPUTexture) {
    const { device, renderer, backend, uniform, lights, params, size, reflections } = this;
    const batch = this.prepare(stats, plan, reusePipeline);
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
    const encoder = device.createCommandEncoder();
    // The meter of the last frame. Without one this stays zero.
    const gain = meteredGain(renderer);
    const metered = gain && backend.get(gain)?.texture;
    if (metered) encoder.copyTextureToBuffer({ texture: metered }, { buffer: uniform, offset: ViewParams.offset("meteredExposure") }, [1, 1]);
    stats.deformationUploadBytes += this.deformations.updateFaces(encoder, this.hits);
    this.graph.beginRecording(renderer.info.frame);
    this.record(new ViewRecording(this.graph, renderer, scene, stats, { batch, variant: this.current!.variant }), plan, this.current!.signals, feedback);
    this.graph.endRecordingAndExecute(encoder);
    device.queue.submit([encoder.finish()]);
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

  // The passes from the surfaces of the picture to the light on them, in order.
  private record(view: ViewRecording, plan: FramePlan, signals: SignalPlan, feedback?: EmitterFeedback) {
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
      ...stats.raySampling === "adaptive" && temporal?.previousShadows(graph, outputs[0], lightSlots),
    }, width, height);
    if (reflections?.reuse) Object.assign(surfaces, reflections.record(graph, surfaces.depth as Handle<GPUTexture>, motion!.velocity, stats.reflectionHistory));
    this.bounce?.updateLights(graph);

    // The rays write their own grid. The resolve expands it, and the history adds the last frames.
    const targets = temporal?.targets(graph, outputs, signals, !!batch.filterReflections) ?? outputs;
    const traced = targets.map((target, i) => resolve ? graph.createTexture({
      name: "traced " + outputs[i].name, width: rayWidth, height: rayHeight, layers: target.shape.layers, format: i ? "rgba16float" : "rgba8unorm",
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
    const open = batch.traceOcclusion && graph.createTexture({ name: "traced occlusion", width: rayWidth, height: rayHeight, format: "r32float" });
    const direct = { ...rays, occlusionOut: open, occlusionIn: open };
    if (batch.traceOcclusion) view.dispatch(batch.traceOcclusion, direct, rayWidth, rayHeight);
    view.dispatch(batch.traceShadows, direct, rayWidth, rayHeight);
    cutouts?.trace(graph, cutoutCells!, direct, batch.testCutouts!);
    Object.assign(expansion, interleavedAO?.record(view, rays));
    let queue: QueueFrame | undefined;
    if (batch.traceHits) {
      const { traceHits, shadeHits, indirectLight, tracePanes, lightPanes } = batch;
      const cells = (kernel: Kernel, resources: Resources, w: number, h: number) => view.dispatch(kernel, resources, w, h);
      queue = this.queue!.begin(graph, batch, this.hits.slots, this.queuedCells(plan, width, height, variant.screenProbes), stats);
      queue.run(0, { trace: traceHits, shade: shadeHits, light: indirectLight }, rays, cells);
      // Glass has an origin of its own in the same cells, so it takes a second run.
      if (tracePanes) queue.run(0, { trace: tracePanes, shade: shadeHits, light: lightPanes! }, rays, cells);
    } else {
      this.queue?.dispose();
      if (batch.indirectLight) view.dispatch(batch.indirectLight, rays, rayWidth, rayHeight);
    }
    if (probes) screenProbes!.record(view, { ...rays, ...probes }, queue);
    const air = lightVolume?.record(view, rays);
    volumetricFog?.record(view, { ...rays, ...air }, this.params);
    if (cache) radianceCache!.resolve(view, cache, rays);
    thinReflections?.filter(view, rays);
    if (resolve) view.dispatch(resolve, { raw: traced[0], diffuseIn: traced[1], specularIn: traced[2], ...rays, ...expansion }, width, height);
    if (targets !== outputs) {
      for (const material of this.draws.reflectionSurfaces) this.coats ||= hasCoat(material);
      this.gloss.setSize(this.coats ? width : 1, this.coats ? height : 1, 1);
      temporal!.accumulate(graph, batch, { ...surfaces, wideIn: expansion.wideIn, lightSlots, ...probes }, motion!, targets, outputs,
        this.coats ? view.import("gloss", this.gloss) : undefined);
    }
    stats.reflectionDenoisingBytes = temporal?.reflectionBytes ?? 0;
    this.features.report(stats);
  }

  private context(original: Context, rasterShadows: boolean, glass: boolean, coatsApart: boolean, grid: RayGrid) {
    return this.lighting.update({
      original,
      lights: this.lights,
      candidates: this.draws.shadowCandidates,
      variant: this.current!.variant,
      grid,
      coatsApart,
      environment: this.params.environment !== 0,
      glass,
      air: !!this.features.parts.lightVolume,
      mixed: this.guides.mixed,
      meshlets: !!this.projected,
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
    } finally {
      this.draws.abort();
    }
  }

  // One program that does not compile must not cost the view all of its light.
  private leaveOut(hits: BounceMaterials) {
    return this.pipelines.recover(errorOf => hits.leaveOut(errorOf));
  }

  private renderFrame(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats): RasterReason | null {
    const display = this.reconstruction?.plan(camera, stats);
    const plan = display ?? this.directPlan;
    const { wanted, background, pending } = this.gather(scene, camera, stats, plan);
    if (this.hits.shadowLayers.overflow) return "shadow-layers";
    if (!stats.instances) {
      if (!pending) {
        this.queue?.dispose();
        this.staged?.clear();
      }
      this.draws.build(); // release slots when the last eligible object disappears
      stats.instanceUpdates = this.rays.changes;
      return pending ? "pipeline-compiling" : "no-geometry";
    }
    if (!stats.lights && !this.params.occlusionSamples && !this.bounce) return "no-effects";
    if (
      this.temporal &&
      (!this.temporal.motion.fits || this.temporal.motion.rows.bytes > this.device.limits.maxStorageBufferBindingSize)
    )
      return "storage-limit";
    const features = this.prepareVisibility(this.hits, stats, plan, wanted);
    if (!features) return "storage-limit";
    this.on = features;
    let reusePipeline = !!pending;
    // A loader can add materials between compileAsync and the first draw.
    // Only defer when a subsequent frame can actually consume the result.
    if (background) {
      const variant = this.variant(this.hits, stats, plan, features);
      if (pending) {
        // A singular transform or a filtered shadow proxy can remove the
        // final group binding during submission. Never reuse a stale layout.
        if (variant.key !== pending.key) return "pipeline-compiling";
        stats.pendingPrograms = pending.slots.size;
      } else {
        const reason = this.pipelines.defer(variant.key, variant.code, this.draws.frame);
        if (reason) {
          // A pending surface may leave before the new switch is ready.
          // Keep the current dispatch without reporting any skipped meshes.
          if (
            reason !== "pipeline-compiling" ||
            !this.current?.dispatch || this.current.switches !== variant.switches ||
            !this.hits.canReuseForSubset(this.current.dispatch)
          ) return reason;
          reusePipeline = true;
        }
      }
    } else if (this.hits.dispatch !== this.current?.dispatch) {
      const { key, code } = this.variant(this.hits, stats, plan, features);
      if (!this.pipelines.make(key, code)) return "pipeline-error";
    }
    stats.bounce = !!this.bounce;
    stats.diffuseBounces = this.samplingPlan.bounces;
    stats.tracedSky = (!!this.bounce || !!this.features.parts.interleavedAO?.sky) && this.params.environment !== 0;
    if (this.particles.active) {
      this.particles.dispatch(this.hits.prepareParticles(this.device));
      stats.computedParticles = this.particles.dispatched;
      stats.particleUploadBytes = this.particles.bytes;
    }
    this.deformations.dispatch();
    stats.deformedVertices = this.deformations.dispatched;
    stats.deformationUploadBytes = this.deformations.bytes;
    reportBuilds(stats, this.rays, this.draws.build());
    const lit = this.warmup && !this.inspector?.visual ? this.warmup.wrap(scene, camera, this.drawLit, true) : this.drawLit;
    if (lit === this.drawLit) this.projected = this.projection()?.start(scene, camera, this.temporal?.motion, this.viewVelocity);
    if (this.projected !== this.previousProjection) this.resetAccumulation();
    this.previousProjection = this.projected;
    try {
      const draw = (color?: GPUTexture) => {
        this.selectSurface(stats, plan);
        this.draw(scene, camera, stats, plan, reusePipeline, lit, color);
        return this.gbuffer;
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
    } finally {
      this.projected?.end();
      this.projected = undefined;
    }
    return null;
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

  private seed?: { depth: THREE.DepthTexture; draw: DepthSeed };
  // Every pixel of the G-buffer has to be a sample of the target.
  private depthSeed(scene: THREE.Scene, target: THREE.RenderTarget | null) {
    const { renderer, gbuffer, size } = this, depth = gbuffer.depthTexture!;
    if (scene.overrideMaterial || this.inspector?.visual || (target ? target.samples : renderer.samples) > 1 ||
        (target && (!target.depthBuffer || target.width !== size.x || target.height !== size.y || target.scissorTest))) return;
    if (this.seed?.depth !== depth) {
      this.seed?.draw.dispose();
      this.seed = { depth, draw: new DepthSeed(depth, renderer.reversedDepthBuffer) };
    }
    return this.seed.draw.mesh;
  }

  private draw(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, plan: FramePlan, reusePipeline: boolean, lit: Draw, color?: GPUTexture) {
    const { renderer } = this;
    const { contextNode: original, drawingPipeline } = renderer;
    const target = renderer.getRenderTarget();
    const isolate = this.projected && target && !renderer.getMRT();
    const enabled = renderer.shadowMap.enabled, { backgroundNode } = scene;
    try {
      // The same cutout and vertex graphs run in both camera passes. They
      // must see the same effective shadow state. Three's analytic lights
      // only allocate shadow nodes when shadows are enabled.
      if (stats.lights) renderer.shadowMap.enabled = true;
      const staged = this.staged;
      if (this.inspector?.visual || this.projected) staged?.clear();
      else if (staged) {
        let key = `${original.id}/${original.version}/${this.gbuffer.texture.id}/${renderer.getMRT()?.id ?? ""}/${renderer.getRenderTarget()?.texture.id ?? ""}/${enabled}`;
        for (let i = 0; i < this.lights.length; i++) key += "/" + this.lights[i].id;
        staged.begin(scene, camera, key);
        this.deformations.forEachDraw((o, buffer) => {
          if (!Array.isArray(o.material) && this.draws.receives(o, o.material)) staged.consider(scene, o, buffer);
        });
      }
      this.sky = this.temporal && this.reconstruction && !this.inspector?.visual
        ? directionalSky(scene, camera) : undefined;
      this.prepass(scene, camera, stats, plan);
      this.trace(scene, camera, stats, plan, reusePipeline, color);
      if (isolate) {
        this.singleOutput.setBlendMode(target.texture.name, this.singleOutput.getBlendMode("output"));
        renderer.setMRT(this.singleOutput);
      }
      this.loops?.update(camera, this.lights, this.gbuffer);
      const { thinReflections, volumetricFog } = this.features.parts, glass = !!thinReflections;
      if (this.current!.variant.interleavedGI || glass) this.skyTint.update(this.params);
      renderer.contextNode = this.context(original, enabled, glass, this.coatsApart(stats), plan.rays.grid);
      const before = this.warmup?.prepared ?? 0;
      if (this.projected) {
        renderer.drawingPipeline = this.projected;
        this.projected.seed = this.depthSeed(scene, target);
      } else renderer.setRenderObjectFunction(this.stage(scene, camera, stats, lit, true));
      this.lighting.drawing = true;
      if (this.on.volumetricFog) scene.backgroundNode = volumetricFog!.plain(scene, renderer) ?? backgroundNode;
      renderer.render(scene, camera);
      stats.prewarmedDraws = (this.warmup?.prepared ?? 0) - before;
      stats.active = true;
    } finally {
      this.lighting.drawing = false;
      scene.backgroundNode = backgroundNode;
      this.visible?.end();
      if (isolate) renderer.setMRT(null);
      if (renderer.drawingPipeline !== drawingPipeline) renderer.drawingPipeline = drawingPipeline;
      this.staged?.end();
      renderer.setRenderObjectFunction(null);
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
    this.retainedPrepass?.clear();
    this.draws.invalidateHistory();
    this.resetAccumulation();
  }

  // A scissor or application draw hook can temporarily bypass RT while a
  // PassNode still consumes velocity. Continue its per-camera pose history.
  private rasterContext?: { original: Context; version: number; id: number; node: Context };
  raster(scene: THREE.Scene, camera: THREE.Camera) {
    const { renderer } = this;
    const view = this.projection();
    if (!view && !this.velocity) return renderer.render(scene,camera);
    const velocity = this.velocity ??= new MeshletVelocity();
    const poses = velocity.raster(scene,camera,renderer.info.frame,!!view);
    if (!poses || poses.array.byteLength > this.device.limits.maxStorageBufferBindingSize) return renderer.render(scene,camera);
    const { contextNode: original, drawingPipeline } = renderer;
    const previous = this.rasterContext;
    if (!previous || previous.original !== original || previous.version !== original.version || previous.id !== poses.id) {
      const hooks = flow(original);
      const overrideNodes = new Map(hooks.overrideNodes);
      velocity.install(overrideNodes, object => this.projected?.batch(object));
      this.rasterContext = {original, version:original.version, id:poses.id, node:context({...hooks,overrideNodes})};
    }
    try {
      renderer.contextNode = this.rasterContext!.node;
      if (view && !renderer.getRenderObjectFunction()) {
        renderer.drawingPipeline = this.projected = view.start(scene,camera,undefined,velocity,true);
      }
      renderer.render(scene,camera);
    } finally {
      if (this.projected) {
        this.projected.end();
        this.projected = undefined;
        renderer.drawingPipeline = drawingPipeline;
      }
      renderer.contextNode = original;
    }
  }

  fallback() {
    this.resetHistory();
    this.previousProjection = undefined;
  }

  dispose() {
    this.lighting.dispose();
    this.tables.dispose();
    this.velocity?.dispose();
    this.previousProjection = undefined;
    this.pipelines.dispose();
    this.staged?.clear();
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
    this.visible?.dispose();
    this.chunks?.dispose();
    this.rays.destroy();
    this.gbuffer.dispose();
    this.seed?.draw.dispose();
    this.retainedPrepass?.clear();
    this.normals.dispose();
    for (const t of [...this.outputs, this.gloss]) t.dispose();
    this.loops?.dispose();
    this.uniform.destroy();
    this.hits.dispose();
    this.lights.length = 0;
  }
}
