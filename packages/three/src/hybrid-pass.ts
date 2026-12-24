/// <reference types="@webgpu/types" />
// Owns the resources and execution order of one hybrid view. Both explicit
// compilation and a draw use the same scene selection and shader variants.
import * as THREE from "three/webgpu";
import {
  attributeBuffer,
  prepareNodeState,
  type NativeBackend,
  type RayScene,
  flow,
  type Context,
  type Builder,
  mapSkips,
  skippableMap,
  type SkipsMap,
} from "./three-compat.ts";
import { MeshletTables, MeshletVelocity, MeshletView, meshletPipeline } from "./hybrid-meshlet.ts";
import { Fn, float, mix, mrt, normalWorld, normalWorldGeometry, reflectVector, uniform, context, ivec2, output, screenCoordinate, textureLoad, int, vec3, vec4 } from "three/tsl";
import type { ReflectionDebugView } from "./hybrid-reflection-debug.ts";
import { reflectionBinding } from "./hybrid-guide.ts";
import { mapRadiance, ownsEnvironment, reflectionResponse, replaceRadiance, untracedEnvironment } from "./hybrid-receiver.ts";
import { visibilityWGSL, extraShadowCapacity, extraShadowStride } from "./hybrid-visibility.ts";
import { HitQueue } from "./hybrid-hit-queue.ts";
import { traceLayout } from "./hybrid-trace-layout.ts";
import { CoverageRepair, repairBinding } from "./hybrid-coverage.ts";
import { fieldBinding } from "./hybrid-fields.ts";
import { Reconstruction } from "./hybrid-reconstruction.ts";
import { directLights } from "./hybrid-highlights.ts";
import { LightLoop, loops } from "./hybrid-light-loop.ts";
import { leanVaryings } from "./hybrid-varyings.ts";
import { SkyTint } from "./hybrid-sky-tint.ts";
import { occlusionBinding, previousColorBinding, SkyMap, skyMapBinding, wideBinding } from "./hybrid-occlusion.ts";
import { KeepLookup } from "./hybrid-overrides.ts";
import { SpecularAA } from "./hybrid-specular-aa.ts";
import { VisibilityPipelines } from "./hybrid-pipelines.ts";
import { TemporalFilter, motionBinding } from "./hybrid-temporal.ts";
import { directionalSky, skyOccluder } from "./hybrid-sky-motion.ts";
import { gainStart, regionStart } from "./hybrid-relight.ts";
import { meteredGain } from "./hybrid-exposure.ts";
import { gradientStart, gradientFloats } from "./hybrid-environment.ts";
import { EmissionHistory, writeEnvironmentTint } from "./hybrid-light-history.ts";
import { ParticlePass } from "./hybrid-particles.ts";
import { RayEffects } from "./hybrid-effects.ts";
import { DeformationPass } from "./hybrid-deform.ts";
import { scatterBinding, fogResolve, compositeFog } from "./hybrid-fog-scattering.ts";
import { thinBinding, resolveThinRadiance } from "./hybrid-thin-reflections.ts";
import { mediaFloats } from "./hybrid-media.ts";
import { emitterFloats, ReflectionEmitters } from "./hybrid-emitter-sampling.ts";
import { EmitterFeedback, emitterBinding, supportsEmitterFeedback } from "./hybrid-emitter-feedback.ts";
import { MaterialWarmup } from "./hybrid-warmup.ts";
import { DeformationWarmup } from "./hybrid-deformation-warmup.ts";
import type { Surface } from "./hybrid-sections.ts";
import type { HybridInspector } from "./hybrid-diagnostics.ts";
import { displaySurface, fitsSurface, normalTarget, surfaceLayout } from "./hybrid-gbuffer.ts";
import { GuidePipeline, mutePrepassCallbacks, NormalMaterials, paneMRT } from "./hybrid-prepass.ts";
import { steadyVelocity } from "./hybrid-steady.ts";
import { RetainedPrepass, rigidReceiver } from "./hybrid-retained-prepass.ts";
import { RayChunks } from "./hybrid-chunks.ts";
import { VisibleTriangles } from "./hybrid-visible.ts";
import { depthTransform } from "./hybrid-depth.ts";
import { RadianceCache } from "./hybrid-radiance.ts";
import { probeBuffers, ScreenProbes } from "./hybrid-probes.ts";
import { ReflectionPass } from "./hybrid-reflections.ts";
import { counterBinding, RayProbe } from "./hybrid-counters.ts";
import type { DirectLight as Light } from "./hybrid-lights.ts";
import { BounceMaterials } from "./hybrid-bounce.ts";
import type { SurfaceDispatch } from "./hybrid-programs.ts";
import { clamp, effectiveSampling, emptyStats, occlusionSamples, planSampling, type RasterReason, type HybridOptions, type HybridStats } from "./hybrid-options.ts";
import { SceneDraws, type Preview, type TraceEstimate } from "./hybrid-gather.ts";

export type Draw = NonNullable<ReturnType<THREE.WebGPURenderer["getRenderObjectFunction"]>>;

function acceptsLighting(material: THREE.Material) {
  return (
    !material.transparent &&
    !(material as THREE.MeshBasicMaterial).isMeshBasicMaterial &&
    !(material as THREE.MeshBasicNodeMaterial).isMeshBasicNodeMaterial
  );
}

function separateShadows(object: THREE.Object3D, material: THREE.Material, receives: boolean) {
  return object.receiveShadow && (!receives || !acceptsLighting(material) || !!(material as Surface).lightsNode);
}

// Three resolves shadow overrides while building shaders. Cached draws skip it.
// Remember reads for the whole lifetime of the cached shaders, including
// frames when the affected mesh is hidden. Invalidate on either transition.
class ShadowContext {
  readonly node: Context;
  private enabled = false;
  private used = false;

  constructor(make: (rasterShadows: () => boolean) => Context) {
    this.node = make(() => {
      this.used = true;
      return this.enabled;
    });
  }

  update(enabled: boolean) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (this.used) {
      this.node.needsUpdate = true;
      this.used = false;
    }
  }
}

// Selection can change with the camera even when the receiver is static.
// r188 refreshes only shared uniforms on otherwise unchanged draws.
const shadowSlot = () => uniform(-1, "int").setGroup(THREE.TSL.renderGroup);

export class VisibilityPass {
  // Isolate the diffuse contribution after reconstruction without changing
  // the ray distribution, exposure, individual light state or specular paths.
  readonly diffuseVisibility = uniform(1);
  readonly specularVisibility = uniform(1);
  private directSpecular = true;
  private readonly nearLights: boolean;

  reserveGpuTime(milliseconds: number) {
    if (this.reconstruction) this.reconstruction.budget.reserved = milliseconds;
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
  private readonly paneNormals = new NormalMaterials(true);
  private paneGuide?: ReturnType<typeof normalTarget>;
  private readonly paneRadiance = new THREE.StorageTexture();
  private paneScratch?: GPUTexture;
  private paneHorizontal?: GPUBindGroup;
  private paneVertical?: GPUBindGroup;
  private thinReflections = false;
  private readonly deformations: DeformationPass;
  private readonly effects = new RayEffects();
  private readonly particles: ParticlePass;
  private readonly outputs = [new THREE.StorageTexture()];
  // Float offsets of the aligned vec4s in hybrid-visibility.ts::Params.
  // Keep the media view fixed. Emitters, projection and extra shadow
  // lights extend it in that order, all at vec4 boundaries.
  private readonly projectedParams = new Float32Array(gradientStart + gradientFloats + mediaFloats + emitterFloats + 16 + extraShadowCapacity * extraShadowStride);
  private readonly params = this.projectedParams.subarray(0, gradientStart + gradientFloats + mediaFloats);
  private readonly withEmitters = this.projectedParams.subarray(0, this.params.length + emitterFloats);
  private readonly withProjection = this.projectedParams.subarray(0, this.withEmitters.length + 16);
  private shadowLayers = 3;
  private readonly sampling: Float32Array;
  private readonly settings: Float32Array;
  private readonly bounceSamples: Float32Array;
  private readonly secondaryDistance?: number;
  readonly reflections?: ReflectionPass;
  readonly probe?: RayProbe;
  private readonly samplingPlan: ReturnType<typeof planSampling>;
  private readonly radiance?: RadianceCache;
  private readonly probes?: ScreenProbes;
  private diffuseRays = 0;
  private readonly size = new THREE.Vector2();
  private readonly viewport = new THREE.Vector4();
  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  readonly warmup?: MaterialWarmup;
  private readonly staged?: DeformationWarmup;
  private readonly backgroundCompile: boolean;
  private readonly splitVisibility?: boolean;
  private readonly materialBinning?: boolean;
  private readonly queue?: HitQueue;
  private readonly queueSize = new THREE.Vector2();
  private readonly draws: SceneDraws;
  private readonly emitters?: ReflectionEmitters;
  private readonly lights: Light[] = [];
  private shadowSlots?: ReturnType<typeof shadowSlot>[];
  private readonly pipelines: VisibilityPipelines;
  private current?: { features: string; dispatch: SurfaceDispatch };
  private resolve?: GPUComputePipeline;
  private readonly repair?: CoverageRepair;
  private readonly cutouts?: CoverageRepair;
  private repairBytes = 0;
  private readonly temporal?: TemporalFilter;
  private sky?: THREE.Texture;
  private readonly reflectionDenoising: boolean;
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
  private readonly visible?: VisibleTriangles;
  private readonly chunks?: RayChunks;
  private group?: GPUBindGroup;
  private filterGroup?: GPUBindGroup;
  private joint = false;
  private readonly raw: GPUTexture[] = [];
  // RGB visibility for thin colored sheets and additional direct lights.
  private readonly chroma = new THREE.StorageArrayTexture(1, 1, 3);
  private chromaRaw?: GPUTexture;
  private occlusion?: GPUTexture;
  private occlusionGroup?: GPUBindGroup;
  private readonly skyMap?: SkyMap;
  private readonly skyTint = new SkyTint();
  private bounceLight?: GPUTexture;
  /** Its average along the rows of the ray grid, and along the columns of that. */
  private wideLight?: GPUTexture[];
  private wideGroups: GPUBindGroup[] = [];
  private sparseLight = false;
  /** The camera's picture of the last frame, or one pixel in its place. */
  private seen?: GPUTexture;
  private unseen?: GPUTexture;
  private readonly scattered = new THREE.StorageTexture();
  private scattering = false;
  private colored = false;
  private sceneVersion = -1;
  private textureVersion = -1;
  private lighting?: { traced: ShadowContext; raster: ShadowContext };
  private dataContext?: Context;
  private dataSource?: Context;
  private dataVersion = -1;
  private readonly specularAA?: SpecularAA;
  private specularGradients?: SpecularAA["getTextureGradient"];
  private standardCoordinates = false;
  private previousContext?: Context;
  private lightKey = "";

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
    this.splitVisibility = options.splitVisibility;
    this.materialBinning = options.materialBinning;
    this.renderer = renderer;
    this.device = device;
    this.rays = rays;
    this.particles = new ParticlePass(renderer, device, a => attributeBuffer(renderer, a, 3));
    this.deformations = new DeformationPass(
      device,
      renderer,
      a => attributeBuffer(renderer, a, 3),
      t => backend.get(t).texture,
      rays.vertexInputLimit
    );
    steadyVelocity(renderer);
    rays.profileHybrid?.(this);
    this.backend = backend;
    this.shadows = options.shadows ?? true;
    const maxShadowLights = options.maxShadowLights ?? 3;
    if (!Number.isInteger(maxShadowLights) || maxShadowLights < 1 || maxShadowLights > 3 + extraShadowCapacity)
      throw new RangeError("maxShadowLights must be an integer from 1 to 11");
    const plan = planSampling(options);
    this.samplingPlan = plan;
    // Reserve for the largest accumulation variant, including both the
    // material guide and vertex motion. Never drop history as meshes change.
    this.reflectionDenoising = plan.accumulate && options.reflectionDenoising !== false &&
      (options.reflectionSamples ?? 0) >= 1 && device.limits.maxStorageTexturesPerShaderStage >= 4 &&
      device.limits.maxSampledTexturesPerShaderStage >= 13;
    if (plan.grid.hasHalf && options.coverageRepair) this.repair = new CoverageRepair();
    if (options.cutoutPass && !this.bounce) this.cutouts = new CoverageRepair();
    const countRays = (options.reflectionSamples ?? 0) >= 1 && !!options.reflectionCounters;
    if (options.samplingCounters || countRays) this.probe = new RayProbe(device, !!options.samplingCounters, countRays);
    if (plan.reuseMode) this.reflections = new ReflectionPass(device, plan.reuseMode);
    this.sampling = this.params.subarray(32, 36);
    this.settings = this.params.subarray(36, 40);
    this.bounceSamples = this.params.subarray(68, 72);
    if (plan.reconstruct) {
      if (options.specularAA && options.denoiser !== "oidn") this.specularAA = new SpecularAA();
      this.reconstruction = new Reconstruction(renderer, device, rays, t => backend.get(t).texture, options);
    }
    if (plan.motion) {
      this.temporal = new TemporalFilter(
        Math.floor(clamp(options.historyLength ?? 12, 2, 32)),
        plan.accumulate,
        plan.validateColor,
        // Native reconstruction guides also read the two unsigned digits.
        // Preserve their storage layout across existing host versions.
        !this.reconstruction
      );
      this.temporal.motion.classifyReflections = plan.classifyReflections;
    }
    this.pipelines = new VisibilityPipelines(device, plan.resolve, this.temporal, rays.prepareShader?.bind(rays));
    if ((options.diffuseSamples ?? 0) >= 1 || (options.reflectionSamples ?? 0) >= 1) {
      this.bounce = new BounceMaterials(
        renderer,
        device,
        t => backend.get(t).texture,
        this.reflections?.mode,
        countRays
      );
      this.diffuseRays = Math.floor(clamp(options.diffuseSamples ?? 0, 0, 64));
      if (options.screenProbes !== false && this.diffuseRays) this.probes = new ScreenProbes();
      if (this.temporal) this.bounce.emissions = new EmissionHistory();
      if (options.radianceCache !== false) this.radiance = new RadianceCache();
      this.bounceSamples[1] = Math.floor(clamp(options.reflectionSamples ?? 0, 0, 64));
      this.bounceSamples[2] = options.reflectionBounces ?? 1;
      if (options.materialBinning !== false && options.splitVisibility !== false)
        this.queue = new HitQueue(device, this.diffuseRays + this.bounceSamples[1], options.materialBinBudgetMiB);
      // Unused w channels in the direction vectors. LightWriter only
      // writes xyz. These runtime limits never change a pipeline layout.
      this.params[87] = options.maxTransparentLayers ?? 4;
      this.params[91] = options.maxTransmissionCrossings ?? 4;
      this.outputs.push(new THREE.StorageTexture(), new THREE.StorageTexture());
      this.outputs[1].type = this.outputs[2].type = THREE.HalfFloatType;
    }
    this.hits =
      this.bounce ?? new BounceMaterials(renderer, device, t => backend.get(t).texture, "hardware", false, true);
    if (plan.interleavedGI && !this.bounce) {
      this.hits.sky = true;
      this.skyMap = new SkyMap(device);
      this.outputs.push(new THREE.StorageTexture());
      this.outputs[1].type = THREE.HalfFloatType;
    }
    for (const texture of this.outputs) texture.generateMipmaps = false;
    this.chroma.generateMipmaps = false;
    this.scattered.type = THREE.HalfFloatType;
    this.scattered.generateMipmaps = false;
    this.paneRadiance.type = THREE.HalfFloatType;
    this.paneRadiance.generateMipmaps = false;
    this.hits.lightWriter.finiteLightSpecular = options.finiteLightSpecular === true;
    if (options.lightRadius !== undefined) this.hits.lightWriter.defaultRadius = clamp(options.lightRadius, 0, 1000);
    if (this.temporal) this.temporal.lighting.writer = this.hits.lightWriter;
    this.sampling[1] = Math.floor(clamp(options.shadowSamples ?? 8, 1, 128));
    this.sampling[3] = clamp(options.aoRadius ?? 1, 0, 1e6);
    this.sampling[2] = this.sampling[3] ? Math.floor(clamp(occlusionSamples(options), 0, 128)) : 0;
    this.settings[0] = clamp(options.normalBias ?? 0.002, 0, 1e3);
    this.settings[1] = clamp(options.aoStrength ?? 1, 0, 1);
    this.settings[2] = clamp(options.shadowDistance ?? 1000, 0.001, 1e8);
    const limit = options.secondaryDistance ?? options.shadowDistance;
    if (limit !== undefined) this.secondaryDistance = clamp(limit, 0.001, 1e8);
    // With lighting history, both full and half grids resolve the
    // reflection numerator and weight across nearby opaque receivers.
    const samples = this.bounceSamples[1];
    if (samples >= 2 || (samples === 1 && plan.accumulate)) {
      // Skip instance history on uniform-only views. The final shader
      // layout can still require the spare binding for other resources.
      const feedback = plan.accumulate && supportsEmitterFeedback(device.limits, this.traceBuffers(this.hits, false))
        ? new EmitterFeedback() : undefined;
      this.emitters = new ReflectionEmitters(this.withEmitters.subarray(this.params.length), feedback);
    }
    this.nearLights = !!options.nearLights;
    if (options.rayChunks && RayChunks.supported(rays) && !this.bounce) this.chunks = new RayChunks(device, rays);
    if (options.visibleTriangles) {
      const visible = new VisibleTriangles(renderer, device, rays, this.chunks);
      if (visible.supported) this.visible = visible;
    }
    this.draws = new SceneDraws({
      visible: this.visible,
      chunks: this.chunks,
      renderer,
      device,
      rays,
      deformations: this.deformations,
      motion: this.temporal?.motion,
      shadows: this.shadows,
      maxShadowLights: this.shadows ? maxShadowLights : 3,
      worldEffects: options.effects === "world",
      bounce: !!this.bounce,
      occlusion: this.sampling[2] > 0 || plan.interleavedGI,
      tintedShadows: options.tintedShadows,
      distantRefits: options.distantRefits,
      reflections: this.reflections,
      emitters: this.emitters,
      traceReflections: this.bounceSamples[1] > 0 && options.reflectionGuide !== false,
      materialGuides: this.reconstruction?.wantsMaterial,
    });
    this.uniform = device.createBuffer({
      size: this.projectedParams.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  private prepare(stats: HybridStats, reusePipeline: boolean) {
    const { device, hits: bounce } = this;
    const motion = this.temporal?.motion;
    if (motion) {
      const buffer = motion.rows.buffer;
      stats.motionUploadBytes = motion.rows.upload(device);
      if (buffer !== motion.rows.buffer) this.group = undefined;
      stats.movingInstances = motion.moving;
    }
    stats.denoiser = this.samplingPlan.filter;
    const prev = bounce?.version;
    stats.normalUploadBytes = bounce?.upload(device) ?? 0;
    if (bounce) {
      stats.materialUploadBytes = bounce.uploadBytes;
      stats.cubeTextures = bounce.textures.cubes;
      stats.volumeTextures = bounce.textures.volumes;
      stats.sampledTextures = bounce.textures.count + stats.cubeTextures + stats.volumeTextures;
      stats.packedTextures = bounce.textures.packed;
      stats.textureCopies = bounce.textures.copies;
      stats.skippedTextures = bounce.textures.skipped;
      stats.fallbackMaterials = bounce.dropped;
      stats.partialMaterials = bounce.partial;
      stats.materialPrograms = bounce.functions.count;
      stats.programmedMaterials = bounce.programmed;
      stats.volumes = bounce.media.count;
      stats.skippedVolumes = bounce.media.skipped;
      if (prev !== bounce.version || this.textureVersion !== bounce.textures.version) {
        this.group = undefined;
        this.textureVersion = bounce.textures.version;
      }
    }
    const variant = this.variant(bounce, this.surface.origins, stats);
    const { batch, source, switched } = reusePipeline
      ? this.pipelines.reuse()
      : this.pipelines.use(variant.key, variant.code);
    if (!reusePipeline && (switched || this.current?.dispatch !== bounce.dispatch)) {
      this.current = bounce.dispatch && { features: variant.features, dispatch: bounce.dispatch };
    }
    this.sparseLight = variant.interleavedGI;
    this.scattering = stats.fogScattering;
    this.colored = stats.coloredShadows || stats.lights > 3;
    const layers = Math.max(3, stats.lights);
    if (this.shadowLayers !== layers) {
      this.shadowLayers = layers;
      this.chromaRaw?.destroy();
      this.chromaRaw = undefined;
      this.group = this.filterGroup = undefined;
    }
    stats.pipelineSource = source;
    stats.visibilityPasses = batch.indirectLight ? 2 : 1;
    if (switched) {
      this.group = this.filterGroup = undefined;
      this.resolve = batch.resolve;
      this.temporal?.usePipelines(batch.reproject!, batch.accumulate, batch.filterReflections);
    }
    return { ...batch, coverageRepair: variant.coverageRepair, emitterFeedback: variant.emitterFeedback };
  }

  readReflectionDebug(view: ReflectionDebugView, sampling: HybridStats["raySampling"]) {
    if (!sampling) return null;
    return this.temporal?.readDebug(this.device, view, {
      phase: this.params[147],
      spacing: this.samplingPlan.grid.reflection,
      samples: this.bounceSamples[1],
      sampling,
    }) ?? null;
  }

  private get traceGloss() {
    return !!this.diffuseRays && !!this.bounceSamples[1];
  }

  private variant(
    bounce: BounceMaterials,
    origins: boolean,
    stats: HybridStats,
    vertexMotion = this.surface.vertexMotion,
    groups?: boolean
  ) {
    const { code: bounceCode, coverage } = bounce;
    const materialBinning = (stats.materialBinning = bounce.materialBinning);
    const split = materialBinning || (!!bounceCode && (this.splitVisibility ?? bounce.separateCoverage));
    const colored = (stats.coloredShadows = bounce.tintedShadows && stats.lights > 0);
    const history = !!this.temporal?.usesLightingHistory;
    const sampling = effectiveSampling(this.samplingPlan.requested, history);
    stats.raySampling = sampling;
    const radianceCache = (stats.radianceCache = bounce.sharesRadiance);
    const probes = (stats.screenProbes = bounce.usesProbes);
    const buffers = this.traceBuffers(bounce, groups) + Number(radianceCache) + probeBuffers * Number(probes);
    const scattering = stats.fogScattering = !!this.bounce && bounce.media.scattering &&
      this.device.limits.maxStorageTexturesPerShaderStage >= 4 + Number(colored || stats.lights>3);
    const reflectionDenoising = this.reflectionDenoising && !!bounceCode && history;
    const filterIrradiance = !!this.diffuseRays && !probes && history;
    const coverageRepair = !!this.repair && !!bounceCode &&
      buffers < this.device.limits.maxStorageBuffersPerShaderStage &&
      fieldBinding + 2 * bounce.textures.volumes <= repairBinding;
    // Observing a source needs the first hit and its sampler in the same invocation.
    const emitterFeedback = !!this.emitters?.feedback && !!bounceCode && history && !materialBinning &&
      supportsEmitterFeedback(this.device.limits, buffers + Number(coverageRepair));
    // Its own dispatch pays off where the shadows are all that is traced besides.
    const interleavedGI = !!this.skyMap && !bounceCode && history && this.params[96] !== 0;
    const interleavedAO = interleavedGI || (this.samplingPlan.interleavedAO && !bounceCode && history && this.sampling[2] > 0);
    // Occlusion rays skip cut-outs in the interleaved dispatch. Without it they would have to agree between the passes.
    const cutoutPass = !!this.cutouts && !!coverage && !bounceCode && !colored && !bounce.tintedShadows &&
      (interleavedAO || !this.sampling[2]);
    const features =
      sampling +
      Number(radianceCache) +
      Number(coverageRepair) +
      Number(emitterFeedback) +
      Number(probes) +
      Number(this.samplingPlan.grid.mixed && !!this.temporal?.joint) +
      Number(filterIrradiance) +
      Number(reflectionDenoising) +
      Number(scattering) +
      Number(stats.thinReflections) +
      Number(bounce.tintedShadows) +
      Number(colored) +
      Number(stats.reflectionGuide) +
      Number(origins) +
      Number(vertexMotion) +
      Number(split) +
      Number(interleavedAO) +
      Number(interleavedGI) +
      Number(cutoutPass) +
      Number(materialBinning) +
      Number(stats.lights > 3);
    const key = features + "|" + bounce.shaderKey;
    const code = () => {
      const options = {
        bounce: bounceCode,
        coverage,
        grid: this.samplingPlan.grid,
        filterFull: this.samplingPlan.filter !== "off" && !this.temporal?.joint,
        coverageRepair,
        emitterFeedback,
        temporal: !!this.temporal,
        filterIrradiance,
        reflectionDenoising,
        reflection: this.reflections?.mode,
        sampling,
        counters: this.probe,
        radianceLibrary: radianceCache ? this.rays.radianceLibrary : undefined,
        colored: colored || stats.lights > 3,
        tinted: bounce.tintedShadows,
        origins,
        guide: stats.reflectionGuide,
        deformed: vertexMotion,
        split,
        probes,
        materialBinning,
        extraShadows: stats.lights > 3,
        scattering,
        thinReflections: stats.thinReflections,
        interleavedAO,
        interleavedGI,
        cutouts: cutoutPass ? "find" as const : undefined,
      };
      const wgsl = visibilityWGSL(this.rays.library, options);
      return {
        code: wgsl,
        reflectionDenoising,
        split: split && !!bounceCode,
        ...((split || radianceCache) && traceLayout(this.device, bounce, options, groups)),
        radianceCache,
        probes,
        thin: stats.thinReflections && this.samplingPlan.resolve,
        occlusion: options.interleavedAO,
        sparseLight: options.interleavedGI,
        cutouts: cutoutPass ? visibilityWGSL(this.rays.library, { ...options, cutouts: "test" }) : undefined,
      };
    };
    return { key, code, features, coverageRepair, emitterFeedback, interleavedGI };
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
  private queueIssue(hits: BounceMaterials, buffers: number, slots: number): HybridStats["materialBinningReason"] {
    if (!this.queue) return "inline";
    if (this.reflections) return "reflection-mode";
    if (this.probe) return "counters";
    if (hits.media.count) return "media";
    if (hits.dispersive) return "dispersion";
    const target = this.renderer.getRenderTarget();
    const { width, height } = target ?? this.renderer.getDrawingBufferSize(this.queueSize);
    const stride = this.samplingPlan.grid.dispatch;
    return this.queue.blocker(
      buffers, slots, Math.ceil(width / stride), Math.ceil(height / stride), this.materialBinning === undefined
    );
  }

  private prepareVisibility(hits: BounceMaterials, stats: HybridStats, estimate?: TraceEstimate) {
    const groups = estimate?.groups;
    const limits = this.device.limits;
    const buffers = this.traceBuffers(hits, groups);
    if (buffers > limits.maxStorageBuffersPerShaderStage || hits.maxBytes > limits.maxStorageBufferBindingSize)
      return false;
    stats.materialBinningReason = this.materialBinning && !this.queue ? "inline" : null;
    // Repairing holes comes first when there is only one binding left.
    stats.radianceCacheReason = this.radiance?.blocker(
      !!this.temporal?.usesLightingHistory, buffers + Number(!!this.repair), limits
    ) ?? null;
    hits.sharesRadiance = !!this.radiance && !stats.radianceCacheReason;
    if (this.probes) {
      const { width, height } = this.renderer.getRenderTarget() ?? this.renderer.getDrawingBufferSize(this.queueSize);
      stats.screenProbesReason = hits.sharesRadiance ?
        this.probes.blocker(buffers + 1 + Number(!!this.repair), limits, width, height) : "radiance-cache";
      hits.usesProbes = !stats.screenProbesReason;
    }
    hits.assemble(groups, Math.max(1, this.samplingPlan.bounces), this.bounceSamples[2], recommended => {
      if (!this.queue || !(this.materialBinning ?? recommended)) return false;
      // A tile owns one origin and one set of ray slots per cell. Neither
      // the compact repair dispatch nor a second glass origin fits that
      // layout. Preserve both receiver types on the inline path.
      if (this.repair || stats.thinReflections) {
        stats.materialBinningReason = this.repair ? "coverage-repair" : "thin-reflections";
        return false;
      }
      stats.materialBinningReason = this.queueIssue(hits, buffers + Number(hits.sharesRadiance) + probeBuffers * Number(hits.usesProbes), estimate?.slots ?? hits.slots);
      return !stats.materialBinningReason;
    });
    return true;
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
      vertices: new Map<string, () => string>(),
    };
    const stats = emptyStats();
    try {
      const attachments = this.gather(scene, camera, stats, preview);
      if (hits.shadowLayers.overflow || !preview.slots || (!stats.lights && !this.sampling[2] && !this.bounce))
        return;
      if (!this.prepareVisibility(hits, stats, preview)) return;
      const variant = this.variant(hits, attachments.origins, stats, attachments.vertexMotion, preview.groups);
      await Promise.all([
        this.pipelines.compileAsync(variant.key, variant.code),
        this.particles.compileAsync(preview.particles),
        this.deformations.compileAsync(preview.vertices),
      ]);
    } finally {
      preview.effects.dispose();
      preview.particles.dispose();
      hits.dispose();
    }
  }

  private gather(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, preview?: Preview) {
    const projection = this.projection();
    if (!preview) {
      const { renderer } = this;
      this.viewVelocity = (projection || this.velocity || !this.temporal?.motion) && renderer.getMRT()?.has("velocity")
        ? (this.velocity ??= new MeshletVelocity()) : undefined;
      this.viewVelocity?.begin(camera, renderer.info.frame, !!projection);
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
      params: preview ? this.params.slice() : this.params,
      inspector: preview ? undefined : this.inspector,
      routed: this.routesShadows(this.renderer.contextNode),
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
    const extra = Number(stats.lights > 3 || (view.hits.tintedShadows && stats.lights > 0));
    // Only request both sampled bindings together. A device at its limit
    // keeps ordinary raster reflections without losing any scene maps.
    stats.thinReflections &&= this.traceGloss && !this.reflections && !this.temporal?.joint &&
      !scene.environmentNode &&
      this.device.limits.maxStorageTexturesPerShaderStage >= 4 + extra + Number(view.hits.media.scattering) &&
      view.hits.textures.reserveGuides(Number(origins) + Number(guide) + this.samplingPlan.historyTextures);
    if (!preview && this.thinReflections !== stats.thinReflections) {
      this.thinReflections = stats.thinReflections;
      this.group = undefined;
    }
    if (!preview) {
      // Adding a display-only guide, a motion attachment or meshlet IDs
      // leaves the visibility and lighting of existing receivers unchanged.
      const { surface } = this;
      if ((surface.origins && !surface.scalar) !== !!view.customOrigin || surface.guide !== guide) this.resetAccumulation();
      this.surface = surfaceLayout({ origins, vertexMotion, guide, scalar: origins && !view.customOrigin });
    }
    view.hits.layout(this.device.limits.maxStorageBufferBindingSize);
    const background = !preview && this.backgroundCompile && !!this.renderer.getAnimationLoop?.();
    const pending = background ? this.pendingSurfaces(stats) : undefined;
    if (!preview) {
      view.pending = pending?.slots;
      this.draws.submit(camera, view);
    }
    return { origins, vertexMotion, background, pending };
  }

  // Only the surface switch may change. Check the rest of the shader and
  // all its resource bindings before leaving pending instances out of the
  // TLAS. A cached or completed request can use the full scene immediately.
  private pendingSurfaces(stats: HybridStats) {
    const { current, hits } = this;
    if (!current || hits.shadowLayers.overflow) return;
    const slots = hits.pendingSurfaces(current.dispatch);
    if (!slots) return;
    const estimate = this.draws.pendingLayout(hits);
    if (!this.prepareVisibility(hits, stats, estimate) || hits.dispatch?.layout !== current.dispatch.layout) return;
    const next = this.variant(hits, this.surface.origins, stats, this.surface.vertexMotion, estimate.groups);
    if (next.features !== current.features) return;
    if (this.pipelines.defer(next.key, next.code, this.draws.frame) === "pipeline-compiling") {
      return { key: next.key, slots };
    }
  }

  private receives(object: THREE.Object3D, material: THREE.Material) {
    if (this.projected?.batch(object)) return true;
    if (this.warmup?.receives(object, material)) return true;
    if ((material as Surface).positionNode) material = this.deformations.source(material);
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

  private drawPanes: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    if (!this.draws.thinReceiver(object,material)) return;
    const discards = this.hits.discards.size > 0 && this.hits.discards.has(material);
    const guide = this.paneNormals.get(material,geometry,Array.isArray((object as THREE.Mesh).material),
      undefined,discards,undefined,object);
    const restore = mutePrepassCallbacks(object);
    try {
      this.renderer.renderObject(object,scene,camera,geometry,guide,group,lights,clipping,id ?? "threeRT:pane");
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
        if (lit && separateShadows(mesh, source, true)) renderer.contextNode = this.lighting!.raster.node;
        if (prepareNodeState(renderer, mesh, material, scene, camera, lights, lit ? "threeRT:lit" : "threeRT:normal"))
          return output;
      } finally {
        renderer.contextNode = previous;
      }
    });
  }

  private selectSurface(stats: HybridStats) {
    const joint = !!this.temporal?.joint;
    const materials = this.draws.albedoSurfaces.size > 0;
    const layout = displaySurface(this.surface, this.device.limits, joint, materials);
    if (joint && !layout.albedo) stats.materialGuideReason = materials ? "attachment-limit" : "no-material";
    const old = this.gbuffer;
    if (old.layout === layout) return;
    this.gbuffer = normalTarget(layout);
    this.gbuffer.setSize(old.width, old.height);
    old.dispose();
    this.group = undefined;
  }

  private prepass(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats) {
    const { renderer, gbuffer, size } = this;
    const previous = renderer.getRenderTarget();
    const mrt = renderer.getMRT();
    if (previous) size.set(previous.width, previous.height);
    else renderer.getDrawingBufferSize(size);
    stats.materialGuideBytes = gbuffer.layout.materialBytesPerSample * size.x * size.y;
    if (size.x !== gbuffer.width || size.y !== gbuffer.height) {
      gbuffer.setSize(size.x, size.y);
      for (const output of this.outputs) output.setSize(size.x, size.y, 1);
      this.group = undefined;
      for (const t of this.raw) t.destroy();
      this.raw.length = 0;
      this.chromaRaw?.destroy();
      this.chromaRaw = undefined;
      this.occlusion?.destroy();
      this.bounceLight?.destroy();
      for (const t of this.wideLight ?? []) t.destroy();
      this.occlusion = this.bounceLight = this.wideLight = undefined;
      this.temporal?.resize(this.device,size.x,size.y);
      this.paneScratch?.destroy();
      this.paneScratch = undefined;
    }
    stats.visibleTriangles = !this.projected && !this.inspector?.visual && !!this.visible?.run(camera, size.x, size.y);
    const { background, backgroundNode, matrixWorldAutoUpdate } = scene;
    const { autoClear, autoClearColor, autoClearDepth, contextNode, drawingPipeline } = renderer;
    const aa = this.specularAA;
    const hooks = aa && flow(contextNode);
    const gradients = aa && hooks && !this.temporal?.joint && stats.outputWidth && stats.outputHeight &&
      !("getUV" in hooks || "getTextureGradient" in hooks || "getTextureLevel" in hooks) &&
      aa.begin(size.x, size.y, stats.outputWidth, stats.outputHeight) ? aa.getTextureGradient : undefined;
    stats.specularAA = !!gradients;
    if (this.dataSource !== contextNode || this.dataVersion !== contextNode.version ||
        this.specularGradients !== gradients) {
      const { getOutput, shadow, shadowLight, ao, indirectDiffuse, indirectSpecular, ...coordinates } = hooks ?? flow(contextNode);
      // A custom coordinate context can move camera-dependent uniforms
      // into the object group, including high-precision model-view matrices.
      this.standardCoordinates = Object.keys(coordinates).length === 0;
      this.specularGradients = gradients;
      this.dataContext = context(gradients && aa ? {
        ...coordinates,
        getTextureGradient: gradients,
        // The unlit material writes its guide after getOutput.
        getOutput(input: THREE.Node<"vec4">, builder: Builder) {
          aa.filterMaterial(builder.material);
          return input;
        },
      } : coordinates);
      this.dataSource = contextNode;
      this.dataVersion = contextNode.version;
    }
    const restore = mutePrepassCallbacks(scene);
    try {
      // SceneDraws.collect() already updated world matrices and prepass mutes
      // callbacks, so skip redundant scene-graph walks in the G-buffer passes.
      scene.matrixWorldAutoUpdate = false;
      // Do not run application lighting or color grading on packed data.
      renderer.contextNode = this.dataContext!;
      scene.background = null;
      scene.backgroundNode = null;
      renderer.autoClear = renderer.autoClearColor = renderer.autoClearDepth = true;
      // r188's visibility buffer needs an explicit MRT to draw triangles
      // instead of a resolve box, which every layout supplies.
      renderer.setMRT(gbuffer.layout.mrt);
      renderer.setRenderTarget(gbuffer);
      this.normals.begin(gbuffer.layout, this.draws, true, renderer.info.frame);
      this.guides.mixed = false;
      const draw = this.stage(scene, camera, stats, this.drawNormals, false);
      if (this.projected) renderer.drawingPipeline = this.projected;
      else renderer.setRenderObjectFunction(draw);
      if (!this.projected && this.retainedPrepass && this.standardCoordinates && !this.inspector?.visual && !scene.overrideMaterial &&
          !(camera as THREE.ArrayCamera).isArrayCamera) {
        this.retainedPrepass.render(draw, stats, () => renderer.render(scene, camera), this.visible);
      } else {
        this.retainedPrepass?.clear();
        renderer.render(scene, camera);
      }
      if (this.thinReflections) {
        if (this.projected) renderer.drawingPipeline = drawingPipeline;
        const guide = this.paneGuide ??= normalTarget();
        guide.setSize(size.x,size.y);
        renderer.setMRT(paneMRT);
        renderer.setRenderTarget(guide);
        this.paneNormals.begin(guide.layout, undefined, true);
        renderer.setRenderObjectFunction(this.drawPanes);
        renderer.render(scene,camera);
      }
    } finally {
      restore?.();
      scene.matrixWorldAutoUpdate = matrixWorldAutoUpdate;
      renderer.setRenderObjectFunction(null);
      if (renderer.drawingPipeline !== drawingPipeline) renderer.drawingPipeline = drawingPipeline;
      this.normals.end(this.staged?.retained);
      this.paneNormals.end();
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

  private trace(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, reusePipeline: boolean, color?: GPUTexture) {
    const { rays, device, renderer, backend, uniform, lights, params, position, gbuffer, size } = this;
    const batch = this.prepare(stats, reusePipeline);
    const { main: pipeline, indirectLight, resolveRadiance, thinHorizontal, thinVertical, occlude, widenRows, widenColumns, testCutouts, coverageRepair } = batch;
    const repair = coverageRepair ? this.repair : undefined;
    const adaptive = stats.raySampling === "adaptive";
    if (!adaptive) stats.rayBudgetLevel = 0;
    // Mirrors take the indirect light of the last frame where they can.
    const reusesLight = !!resolveRadiance && !this.reflections?.reuse;
    const traceMotion = adaptive || reusesLight || !!this.reflections?.reuse;
    // The resolve of the sparse light asks how long a pixel has been in the picture.
    const motionFirst = traceMotion || this.sparseLight;
    if (!stats.outputWidth) {
      stats.outputWidth = size.x;
      stats.outputHeight = size.y;
    }
    stats.renderWidth = size.x;
    stats.renderHeight = size.y;
    const { grid } = this.samplingPlan;
    stats.rayWidth = Math.ceil(size.x / grid.dispatch);
    stats.rayHeight = Math.ceil(size.y / grid.dispatch);
    stats.shadowRayWidth = Math.ceil(size.x / grid.shadow);
    stats.shadowRayHeight = Math.ceil(size.y / grid.shadow);
    stats.diffuseRayWidth = Math.ceil(size.x / grid.diffuse);
    stats.diffuseRayHeight = Math.ceil(size.y / grid.diffuse);
    stats.reflectionRayWidth = Math.ceil(size.x / grid.reflection);
    stats.reflectionRayHeight = Math.ceil(size.y / grid.reflection);
    depthTransform(camera, this.matrix).toArray(params);
    for (const [i, light] of lights.entries()) {
      if (i >= 3) {
        const at = this.withProjection.length + extraShadowStride * (i - 3);
        const extended = this.projectedParams;
        extended.fill(0, at, at + extraShadowStride);
        extended[at + 16] = this.hits.lightWriter.write(light, extended, at, at + 4, at + 8, at + 12);
        extended[at + 17] = this.hits.shadowLayers.light(light);
        continue;
      }
      params[28 + i] = this.hits.lightWriter.write(light, params, 16 + 4 * i, 40 + 4 * i, 72 + 4 * i, 84 + 4 * i);
    }
    this.sampling[0] = stats.lights;
    this.settings[3] = Math.min(lights.length, 3);
    // Keep the shadow budget independent from a large world-space camera.
    const far = (camera as THREE.PerspectiveCamera).far;
    params[63] = this.secondaryDistance ?? (Number.isFinite(far) ? clamp(far, 1000, 1e8) : 1000);
    if (camera instanceof THREE.OrthographicCamera) {
      camera.getWorldDirection(position).negate().toArray(params, 64);
      params[67] = 0;
    } else {
      camera.getWorldPosition(position).toArray(params, 64);
      params[67] = 1;
    }
    writeEnvironmentTint(params, scene, stats.tracedSky);
    const emission = this.hits.emissions?.finish() ?? false;
    if (!resolveRadiance) this.radiance?.invalidate();
    if (!batch.traceProbes) this.probes?.invalidate();
    this.bounceSamples[0] = batch.traceProbes ? 0 : this.diffuseRays;
    // A material can reference lights outside the scene, with no bounds
    // in the scene's local light history.
    if (this.hits.materialLightsChanged) this.temporal?.invalidateLighting();
    // Shadows-only views have no secondary list. Include all candidates
    // even when the view budget selects a different subset this frame.
    const candidates = this.draws.shadowCandidates;
    stats.historyFrames = this.temporal?.prepare(
      params, scene, camera, renderer.getRenderTarget(),
      lights.length > 3 ? lights.slice(0, 3) : lights,
      this.bounce ? this.hits.sceneLights : candidates.length ? candidates : lights,
      emission, this.standardCoordinates ? this.sky : undefined
    ) ?? 0;
    params[regionStart+2] = Math.max(renderer.toneMappingExposure, 1e-5);
    stats.localLightRegions = params[regionStart]-params[regionStart+3];
    stats.localMotionRegions = params[regionStart+3];
    const reflections = this.reflections;
    if (this.bounceSamples[1]) stats.reflectionMode = reflections?.mode ?? "hardware";
    if (reflections?.reuse) {
      if (color !== reflections.color) this.group = undefined;
      reflections.color = color;
      const medium = this.hits.media.fog || this.hits.media.count > 0;
      stats.reflectionHistoryReason = reflections.historyBlocker(color, stats.historyFrames, medium);
      stats.reflectionHistory = stats.reflectionHistoryReason === null;
      this.bounceSamples[3] = stats.reflectionHistory ? 1 : 0;
    }
    const projected = reusesLight || reflections?.reuse || this.hits.projectedLighting;
    if (projected)
      this.matrix
        .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        .toArray(this.projectedParams, this.withEmitters.length);
    // history.y is zero after a reset. Positive values carry the current
    // quality level to the validated-history classifier only.
    if (adaptive && params[145] > 0) params[145] = 1 + stats.rayBudgetLevel;
    const feedback = batch.emitterFeedback ? this.emitters?.feedback : undefined;
    if (feedback) {
      const previous = feedback.buffer;
      stats.materialUploadBytes += feedback.prepare(device, this.withEmitters.subarray(params.length));
      if (previous !== feedback.buffer) this.group = undefined;
    }
    stats.reflectionEmitterBytes = this.emitters?.feedback?.buffer?.size ?? 0;
    device.queue.writeBuffer(uniform, 0, lights.length > 3 ? this.projectedParams : projected ? this.withProjection : this.withEmitters);
    // A joint provider receives noisy lighting and handles its own history.
    // Half-rate tracing still needs the edge-aware expansion to render size.
    const joint = !!this.temporal?.joint;
    const resolve = joint && !grid.hasHalf ? undefined : this.resolve;
    let seen: GPUTexture | undefined, sky: GPUTexture | undefined;
    if (this.sparseLight) {
      // Still the last frame's: the camera pass comes after the rays.
      const target = renderer.getRenderTarget();
      seen = target && !target.samples ? backend.get(target.texture)?.texture : undefined;
      if (!seen || !(seen.usage & GPUTextureUsage.TEXTURE_BINDING) || seen.width !== size.x || seen.height !== size.y)
        seen = this.unseen ??= device.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING });
      const env = scene.environment!;
      renderer.initTexture(env);
      sky = this.skyMap!.update(env, backend.get(env).texture);
      if (seen !== this.seen) this.group = undefined;
      this.seen = seen;
    }
    if (!this.group || rays.version !== this.sceneVersion || joint !== this.joint) {
      this.joint = joint;
      const depth = backend.get(gbuffer.depthTexture!).texture;
      const shared: GPUBindGroupEntry[] = [
        { binding: 1, resource: depth.createView() },
        { binding: 2, resource: backend.get(gbuffer.texture).texture.createView() },
        { binding: 4, resource: { buffer: uniform } },
      ];
      if (this.temporal) shared.push({ binding: 28, resource: { buffer: this.temporal.motion.rows.buffer! } });
      if (gbuffer.reflectionSurface)
        shared.push({ binding: reflectionBinding, resource: backend.get(gbuffer.reflectionSurface).texture.createView() });
      const trace: GPUBindGroupEntry[] = [...shared, { binding: 0, resource: rays as unknown as GPUBindingResource }];
      if (feedback) trace.push({ binding: emitterBinding, resource: { buffer: feedback.buffer! } });
      const filter: GPUBindGroupEntry[] = [...shared];
      if (gbuffer.shadowDelta) trace.push({ binding: 51, resource: backend.get(gbuffer.shadowDelta).texture.createView() });
      if (this.scattering) {
        this.scattered.setSize(stats.shadowRayWidth, stats.shadowRayHeight, 1);
        renderer.initTexture(this.scattered);
        trace.push({ binding: scatterBinding, resource: backend.get(this.scattered).texture.createView() });
      }
      if (this.thinReflections) {
        this.paneRadiance.setSize(stats.reflectionRayWidth, stats.reflectionRayHeight, 1);
        renderer.initTexture(this.paneRadiance);
        const guide = this.paneGuide!;
        const normal = backend.get(guide.texture).texture.createView();
        const output = backend.get(this.paneRadiance).texture.createView();
        trace.push(
          { binding: thinBinding.depth, resource: backend.get(guide.depthTexture!).texture.createView() },
          { binding: thinBinding.normal, resource: normal },
          { binding: thinBinding.output, resource: output }
        );
        if (thinHorizontal && thinVertical) {
          this.paneScratch ??= device.createTexture({
            size: [stats.reflectionRayWidth, stats.reflectionRayHeight], format: "rgba16float",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          });
          const tmp = this.paneScratch.createView();
          const bind = (pass: GPUComputePipeline, from: GPUTextureView, to: GPUTextureView) =>
            device.createBindGroup({layout:pass.getBindGroupLayout(0),entries:[
              {binding:4,resource:{buffer:uniform}},
              {binding:thinBinding.normal,resource:normal},
              {binding:thinBinding.input,resource:from},
              {binding:thinBinding.output,resource:to},
            ]});
          this.paneHorizontal = bind(thinHorizontal,output,tmp);
          this.paneVertical = bind(thinVertical,tmp,output);
        }
      }
      const own = trace.length;
      this.hits.bind(trace);
      // The first of the two shadow passes and the occlusion next to it read no materials.
      const materials = testCutouts ? trace.slice(own).map(entry => entry.binding) : [];
      this.outputTextures.length = 0;
      for (const [i, t] of this.outputs.entries()) {
        if (i === 1 && this.skyMap && !this.sparseLight) break;
        renderer.initTexture(t);
        this.outputTextures[i] = backend.get(t).texture;
      }
      if (gbuffer.vertexDelta)
        shared.push({ binding: motionBinding, resource: backend.get(gbuffer.vertexDelta).texture.createView() });
      const coarse = (format: GPUTextureFormat) => device.createTexture({
        size: [Math.ceil(size.x / 4), Math.ceil(size.y / 4)], format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      });
      if (this.sparseLight) this.wideLight ??= [coarse("rgba16float"), coarse("rgba16float")];
      const [rows, wide] = this.sparseLight ? this.wideLight!.map(texture => texture.createView()) : [];
      const targets = this.temporal?.bind(device, shared, this.outputTextures, adaptive,
        wide && { binding: wideBinding, resource: wide }) ?? this.outputTextures;
      reflections?.bind(trace, depth, this.temporal?.velocity);
      if (traceMotion && !reflections?.reuse)
        trace.push({ binding: 32, resource: this.temporal!.velocity!.createView() });
      // The shader does not read this without a lighting history.
      if (reusesLight) trace.push({ binding: 34, resource: (this.temporal!.previousDiffuse ?? this.temporal!.velocity!).createView() });
      if (resolveRadiance) this.radiance!.bind(device, trace, batch, uniform);
      if (batch.traceProbes) this.probes!.bind(device, trace, filter, batch, size.x, size.y);
      if (this.probe) trace.push({ binding: counterBinding, resource: { buffer: this.probe.buffer } });
      for (const [i, texture] of targets.entries()) {
        const output = texture.createView();
        const binding = [3, 7, 8][i];
        if (i === 1 && this.sparseLight) {
          filter.push({ binding, resource: output });
          continue;
        }
        if (resolve) {
          this.raw[i] ??= device.createTexture({
            size: [stats.rayWidth, stats.rayHeight],
            format: i === 0 ? "rgba8unorm" : "rgba16float",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          });
          filter.push({ binding, resource: output }, { binding: binding + 2, resource: this.raw[i].createView() });
        }
        trace.push({ binding, resource: resolve ? this.raw[i].createView() : output });
      }
      if (this.colored) {
        this.chroma.setSize(size.x, size.y, this.shadowLayers);
        renderer.initTexture(this.chroma);
        let target = backend.get(this.chroma).texture;
        if (resolve) {
          this.chromaRaw ??= device.createTexture({
            size: [stats.rayWidth, stats.rayHeight, this.shadowLayers],
            format: "rgba8unorm",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          });
          filter.push(
            { binding: 48, resource: target.createView({ dimension: "2d-array" }) },
            { binding: 49, resource: this.chromaRaw.createView({ dimension: "2d-array" }) }
          );
          target = this.chromaRaw;
        }
        trace.push({ binding: 48, resource: target.createView({ dimension: "2d-array" }) });
      }
      if (occlude) {
        this.occlusion ??= coarse("rgba32float");
        const target = { binding: occlusionBinding, resource: this.occlusion.createView() };
        const light: GPUBindGroupEntry[] = [];
        filter.push(target);
        if (this.sparseLight) {
          this.bounceLight ??= coarse("rgba16float");
          const view = this.bounceLight.createView(), map = { binding: skyMapBinding, resource: sky!.createView() };
          const widen = (pipeline: GPUComputePipeline, from: GPUTextureView, to: GPUTextureView) => device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [...shared.filter(entry => [1, 2, 4, 28].includes(entry.binding)), target,
              { binding: 9, resource: from }, { binding: 7, resource: to }],
          });
          this.wideGroups = [widen(widenRows!, view, rows!), widen(widenColumns!, rows!, wide!)];
          filter.push({ binding: 9, resource: view }, map, { binding: wideBinding, resource: wide! },
            { binding: 32, resource: this.temporal!.velocity!.createView() });
          light.push({ binding: 7, resource: view }, map, { binding: previousColorBinding, resource: seen!.createView() });
        }
        this.occlusionGroup = device.createBindGroup({
          layout: occlude.getBindGroupLayout(0),
          // The visibility's own bindings, except for its targets, its motion feedback and the origins of its shadow rays.
          entries: [...trace.filter(entry => ![3, 32, 34, 48, 51, ...materials].includes(entry.binding)), target, ...light],
        });
      }
      if (testCutouts) this.cutouts!.bind(device, testCutouts, stats.rayWidth, stats.rayHeight, trace, []);
      this.repairBytes = repair?.bind(device, pipeline, size.x, size.y, trace, filter) ?? 0;
      this.filterGroup = resolve
        ? device.createBindGroup({ layout: resolve.getBindGroupLayout(0), entries: filter })
        : undefined;
      this.group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: materials.length ? trace.filter(entry => !materials.includes(entry.binding)) : trace,
      });
      this.sceneVersion = rays.version;
    }
    const encoder = device.createCommandEncoder();
    // The meter of the last frame. Without one this stays zero.
    const gain = meteredGain(renderer);
    const metered = gain && backend.get(gain)?.texture;
    if (metered) encoder.copyTextureToBuffer({ texture: metered }, { buffer: uniform, offset: gainStart * 4 }, [1, 1]);
    stats.deformationUploadBytes += this.deformations.updateFaces(encoder, this.hits);
    const dispatch = (p: GPUComputePipeline, group: GPUBindGroup, width: number, height: number) => {
      const compute = encoder.beginComputePass();
      compute.setPipeline(p);
      compute.setBindGroup(0, group);
      compute.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      compute.end();
    };
    reflections?.encode(encoder, stats.reflectionHistory);
    stats.reflectionDenoisingBytes = this.temporal?.reflectionBytes ?? 0;
    stats.coverageRepairBytes = this.repairBytes;
    repair?.clear(encoder);
    if (testCutouts) this.cutouts!.clear(encoder);
    feedback?.encode(encoder, stats.historyFrames <= 1);
    if (this.probe) encoder.clearBuffer(this.probe.buffer);
    this.bounce?.updateLights(device, encoder);
    if (resolveRadiance) this.radiance!.begin(encoder, scene);
    if (motionFirst) this.temporal!.reprojectFirst(encoder, size.x, size.y);
    dispatch(pipeline, this.group, stats.rayWidth, stats.rayHeight);
    if (testCutouts) this.cutouts!.trace(encoder, testCutouts);
    if (occlude) dispatch(occlude, this.occlusionGroup!, this.occlusion!.width, this.occlusion!.height);
    if (widenRows && widenColumns) for (const [i, pipeline] of [widenRows, widenColumns].entries())
      dispatch(pipeline, this.wideGroups[i], this.occlusion!.width, this.occlusion!.height);
    if (batch.traceHits) this.queue!.encode(encoder, batch, this.group, this.hits.slots, stats);
    else {
      this.queue?.dispose();
      if (indirectLight) dispatch(indirectLight, this.group, stats.rayWidth, stats.rayHeight);
    }
    if (batch.traceProbes) this.probes!.encode(encoder, scene, this.group, size.x, size.y);
    if (resolveRadiance) this.radiance!.resolve(encoder, this.group);
    stats.radianceCacheBytes = this.radiance?.bytes ?? 0;
    stats.screenProbeBytes = this.probes?.bytes ?? 0;
    if (thinHorizontal && thinVertical) {
      dispatch(thinHorizontal,this.paneHorizontal!,stats.reflectionRayWidth,stats.reflectionRayHeight);
      dispatch(thinVertical,this.paneVertical!,stats.reflectionRayWidth,stats.reflectionRayHeight);
    }
    if (resolve && this.filterGroup) dispatch(resolve, this.filterGroup, size.x, size.y);
    repair?.trace(encoder, pipeline, indirectLight);
    this.temporal?.encode(encoder, this.outputTextures, motionFirst);
    device.queue.submit([encoder.finish()]);
  }

  // Raster shadow maps and application overrides bind each lamp in the graph.
  // Otherwise a uniform selects its layer, and lamps can trade places freely.
  private routesShadows(original: Context) {
    return !flow(original).overrideNodes;
  }

  // A light with a layer needs no shadow map for the surfaces that read the layer.
  private lit = false;
  private readonly skipsMap: SkipsMap = (light, { object, material }) =>
    this.lit && !this.guides.mixed && this.lights.includes(light as Light) && !!object && !!material &&
    acceptsLighting(material) && this.receives(object, material);

  private context(original: Context, enabled: boolean) {
    const tracedEnvironment = this.params[96] !== 0;
    const media = this.hits.media;
    // Moving a car or switching on a lamp can change the set every frame.
    // Route visibility by uniform: a light without a layer has its shadow
    // map, or its base colour if the application uses none.
    const pool = this.draws.shadowCandidates;
    const routed = pool.length > 0 && this.lights.length > 0 && this.routesShadows(original);
    const candidates = routed ? pool : this.lights;
    const poses = this.viewVelocity?.finish();
    let key = `${original.version},${tracedEnvironment},${media.cameraCount},${this.scattering},${this.thinReflections},${this.colored},${routed},${this.sparseLight}`;
    key += "," + [poses?.id, !!this.projected, this.guides.mixed, !!this.specularGradients, this.directSpecular].join(",");
    for (let i = 0; i < candidates.length; i++) key += "," + candidates[i].id;
    if (!this.lighting || original !== this.previousContext || this.lightKey !== key) {
      const [mask, diffuse, specular] = this.outputs.map(t => textureLoad(t, ivec2(screenCoordinate)));
      const lights = this.shadows ? candidates.slice() : [];
      const slots = routed ? lights.map(shadowSlot) : undefined;
      this.shadowSlots = slots;
      const channels = slots ? [] : [mask.r, mask.g, mask.b].map((energy, i) => {
        if (!this.colored || i >= lights.length) return vec3(energy);
        // Keep existing temporal filtering for each light's energy. Apply
        // spatially filtered chromaticity only to the corresponding light.
        const rgb = textureLoad(this.chroma, ivec2(screenCoordinate)).depth(int(i));
        const ratio = rgb.rgb.div(rgb.a.max(1 / 255));
        return rgb.a.greaterThan(0).select(ratio, vec3(1)).mul(energy);
      });
      // The RGB of each extra layer is already visibility, including
      // shadow intensity. Only the first three need temporal energy.
      for (let i = 3; !slots && i < lights.length; i++)
        channels.push(textureLoad(this.chroma, ivec2(screenCoordinate)).depth(int(i)).rgb);
      const layer = (slot: THREE.Node<"int">) => {
        // Even if a backend evaluates both branches, no texture or vector
        // load may use the unbound (-1) slot or read beyond the RGB mask.
        const index = slot.lessThan(int(0)).select(int(0), slot);
        const energy = vec3(slot.equal(int(0)).select(mask.r, slot.equal(int(1)).select(mask.g, mask.b)));
        if (!this.colored) return energy;
        const rgb = textureLoad(this.chroma, ivec2(screenCoordinate)).depth(index);
        const ratio = rgb.rgb.div(rgb.a.max(1 / 255));
        const primary = rgb.a.greaterThan(0).select(ratio, vec3(1)).mul(energy);
        return index.lessThan(int(3)).select(primary, rgb.rgb);
      };
      // Context sources in r188 supply incident light and its coverage.
      // Retain the material BRDF and any application-provided lighting.
      const hooks = flow(original);
      const fogLight = this.scattering ? this.scattered : undefined;
      const { grid } = this.samplingPlan;
      const pane = this.thinReflections ? this.paneRadiance : undefined;
      const specularVisibility = this.specularVisibility;
      const draws = this.draws;
      const receiver = this.guides.mixed ? uniform(0).onObjectUpdate(({object, material}) =>
        this.receives(object!, material!) ? 1 : 0).greaterThan(0) : null;
      const accepts = (b: Builder) => acceptsLighting(b.material) &&
        (!!receiver || this.receives(b.object, b.material));
      const ao = hooks.ao ?? float(1);
      const aoSource = Fn((builder) => accepts(builder as unknown as Builder)
        ? ao.mul(receiver ? receiver.select(mask.a, float(1)) : mask.a) : ao)();
      const incident = (source: THREE.Node<"vec4"> | undefined, rays: THREE.Node<"vec3">, glossy: boolean) =>
        Fn((builder) => {
          const b = builder as unknown as Builder;
          const base = source ?? vec4(0);
          // Each lobe has one source of indirect light. Rays include all of
          // it. Three keeps any receiver with an environment they can't see.
          if (!accepts(b) || ownsEnvironment(b.material, untracedEnvironment(b.scene, tracedEnvironment))) return base;
          if (glossy) {
            replaceRadiance(builder, rays, receiver?.select(float(1), float(0)));
            return base;
          }
          const value = vec4(base.rgb.add(rays), 1);
          return receiver ? receiver.select(value, base) : value;
        })();
      // The rays know the geometric normal. Outdoors the light comes from above: let a normal map lean into it.
      const relief = this.sparseLight ? normalWorld.y.sub(normalWorldGeometry.y).mul(0.6).add(1).clamp(0.4, 1.6) : float(1);
      // A gloss keeps the environment map where the interleaved rays saw the sky, in the sky's colour, and has the
      // light of the surroundings in place of the rest.
      const openGloss = this.sparseLight ? Fn(builder => {
        const b = builder as unknown as Builder;
        const base = hooks.indirectSpecular ?? vec4(0);
        if (accepts(b) && tracedEnvironment && !ownsEnvironment(b.material, untracedEnvironment(b.scene, true))) {
          const tint = this.skyTint.at(reflectVector), around = diffuse.rgb.div(Math.PI);
          mapRadiance(builder, incoming => {
            const lit = mix(around, incoming.mul(tint), mask.a);
            return receiver ? receiver.select(lit, incoming) : lit;
          });
        }
        return base;
      })() : undefined;
      const aa = this.specularGradients ? this.specularAA : undefined;
      const direct = {
        radius: this.hits.lightWriter.finiteLightSpecular ? this.hits.lightWriter.defaultRadius : undefined,
        visible: this.directSpecular,
        filter: aa,
      };
      const received = (b: Builder, factor: THREE.Node<"vec3">) => {
        const m = b.material as THREE.Material & {
          receivedShadowNode?: (v: THREE.Node<"vec3">) => THREE.Node<"vec3">;
        };
        return typeof m.receivedShadowNode === "function" ? vec3(m.receivedShadowNode(factor)) : factor;
      };
      // The same by a slot from the light loop's data.
      const traced = (b: Builder, slot: THREE.Node<"int">) => {
        if (!lights.length || !accepts(b)) return vec3(1);
        const energy = slot.lessThan(int(0)).select(vec3(1), received(b, layer(slot)));
        return receiver ? receiver.select(energy, vec3(1)) : energy;
      };
      const highlights = !!aa || !direct.visible || this.nearLights || direct.radius !== undefined;
      const loop = this.nearLights ? {
        of: (list: THREE.LightsNode) => this.lightLoop(list),
        shadow: (b: Builder, slot: THREE.Node<"int">) => traced(b, slot),
        solid: (b: Builder) => !receiver && accepts(b),
      } : undefined;
      const lean = this.visible && leanVaryings;
      const { skipsMap } = this;
      const make = (rasterShadows: () => boolean) => {
        // Shadow nodes are allocated lazily by Three. Resolve at build
        // time without mutating lights shared with other cameras.
        const Overrides = class extends Map<THREE.Node, (b: Builder) => THREE.Node> {
          override get(node: THREE.Node) {
            const known = super.get(node);
            const shadow = node as THREE.Node & { isShadowNode?: boolean; light: Light };
            if (known !== undefined) return known;
            const leaner = lean?.get(node);
            if (leaner) {
              this.set(node, leaner);
              return leaner;
            }
            if (highlights && node instanceof THREE.LightsNode) {
              // Comparing a shadow map needs uniform control flow.
              const resolve = (b: Builder): THREE.Node => new KeepLookup(
                directLights(b, node, { ...direct, loop: loop && !rasterShadows() ? loop : undefined }),
                entries => new Overrides(entries as Map<THREE.Node, (b: Builder) => THREE.Node>));
              this.set(node, resolve);
              return resolve;
            }
            if (!shadow.isShadowNode) return known;
            const i = lights.indexOf(shadow.light);
            const resolve = (b: Builder) => {
              // Asking makes the material depend on the application's switch.
              const fallback = () => rasterShadows() ? node as THREE.Node<"vec3"> : vec3(1);
              if (i < 0 || !accepts(b)) return fallback();
              const slot = slots?.[i];
              let energy = received(b, slot ? layer(slot) : channels[i]);
              if (!slot && !receiver) return energy;
              const map = fallback();
              if (slot) {
                if (map === node) {
                  mapSkips.add(skipsMap);
                  skippableMap(node);
                }
                energy = slot.lessThan(int(0)).select(map, energy);
              }
              return receiver ? receiver.select(energy, map) : energy;
            };
            this.set(node, resolve);
            return resolve;
          }
        };
        const overrides = new Overrides(hooks.overrideNodes);
        if (poses) this.viewVelocity!.install(overrides, object => this.projected?.batch(object));
        return context({
          ...hooks,
          ...((lights.length || poses || highlights || lean) && { overrideNodes: overrides }),
          ...(aa && { getTextureGradient: aa.getTextureGradient }),
          ...((this.sampling[2] || this.bounce) && !this.sparseLight && { ao: aoSource }),
          ...((this.diffuseRays || this.sparseLight) && {
            indirectDiffuse: incident(hooks.indirectDiffuse, diffuse.rgb.mul(this.diffuseVisibility, relief), false),
          }),
          ...(this.sparseLight && { indirectSpecular: openGloss }),
          ...(this.bounceSamples[1] && {
            indirectSpecular: incident(hooks.indirectSpecular, specular.rgb.mul(specularVisibility), true),
          }),
          getOutput(input: THREE.Node<"vec4">, builder: Builder) {
            // A nested material context copies the map and loses lazy lookup.
            const merged = builder.context.overrideNodes;
            if ((lights.length || highlights || lean) && merged && merged !== overrides) builder.context.overrideNodes = new Overrides(merged);
            const mat = builder.material as THREE.MeshStandardMaterial & THREE.MeshStandardNodeMaterial;
            const finish = (color: THREE.Node<"vec4">) => {
              const air = media.camera(color, builder.object, mat, builder.camera);
              const lit = fogLight && builder.object instanceof THREE.Mesh && !builder.object.userData.threeRTComposite
                ? compositeFog(air,fogResolve(fogLight, grid.shadow === 2, builder.camera instanceof THREE.OrthographicCamera),mat) : air;
              const result = hooks.getOutput ? hooks.getOutput(lit, builder) : lit;
              // Three resolves the shared output variable *before* getOutput.
              // With a custom outputNode, Three itself performs this write.
              if (builder.renderer.getMRT() && !mat.outputNode && result !== input) output.assign(result);
              return result;
            };
            if (pane && draws.thinReceiver(builder.object, mat)) {
              const hit = resolveThinRadiance(pane, grid.reflection === 2, builder.camera instanceof THREE.OrthographicCamera, specularVisibility);
              return finish(vec4(input.rgb.add(hit.rgb.mul(hit.a, reflectionResponse(mat))).max(0), input.a));
            }
            return finish(input);
          },
        });
      };
      this.lighting = { traced: new ShadowContext(make), raster: new ShadowContext(make) };
      this.lightKey = key;
      this.previousContext = original;
    }
    if (this.shadowSlots) {
      for (let i = 0; i < pool.length; i++) this.shadowSlots[i].value = this.lights.indexOf(pool[i]);
    }
    this.lighting.traced.update(enabled);
    this.lighting.raster.update(enabled);
    return this.lighting.traced.node;
  }

  // Batches of the point and spot lights that the camera pass loops over.
  private readonly lightLoops = new Map<THREE.LightsNode, LightLoop>();
  private lightCamera!: THREE.Camera;
  private lightLoop(list: THREE.LightsNode) {
    const lights = list.getLights().filter(loops) as (THREE.PointLight | THREE.SpotLight)[];
    let loop = this.lightLoops.get(list);
    if (!loop || loop.lights.length !== lights.length || lights.some((light, i) => light !== loop!.lights[i])) {
      loop?.dispose();
      this.lightLoops.set(list, loop = new LightLoop(lights, true));
      this.updateLoop(loop);
    }
    return loop;
  }
  private updateLoop(loop: LightLoop) {
    const { finiteLightSpecular, defaultRadius } = this.hits.lightWriter;
    loop.update(this.lightCamera, this.lights, finiteLightSpecular ? defaultRadius : undefined);
    const { renderer, gbuffer } = this;
    renderer.initTexture(gbuffer.depthTexture!);
    loop.tile(renderer, this.device, this.lightCamera, (renderer.backend as unknown as NativeBackend).get(gbuffer.depthTexture!).texture,
      gbuffer.width, gbuffer.height);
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
      return this.renderFrame(scene, camera, stats);
    } finally {
      this.draws.abort();
    }
  }

  private renderFrame(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats): RasterReason | null {
    const { background, pending } = this.gather(scene, camera, stats);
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
    if (!stats.lights && !this.sampling[2] && !this.bounce) return "no-effects";
    if (
      this.temporal &&
      (!this.temporal.motion.fits || this.temporal.motion.rows.bytes > this.device.limits.maxStorageBufferBindingSize)
    )
      return "storage-limit";
    if (!this.prepareVisibility(this.hits, stats)) return "storage-limit";
    let reusePipeline = !!pending;
    // A loader can add materials between compileAsync and the first draw.
    // Only defer when a subsequent frame can actually consume the result.
    if (background) {
      const variant = this.variant(this.hits, this.surface.origins, stats);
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
            this.current?.features !== variant.features ||
            !this.hits.canReuseForSubset(this.current.dispatch)
          ) return reason;
          reusePipeline = true;
        }
      }
    }
    stats.bounce = !!this.bounce;
    stats.diffuseBounces = this.samplingPlan.bounces;
    stats.tracedSky = (!!this.bounce || !!this.skyMap) && this.params[96] !== 0;
    if (this.particles.active) {
      const version = this.hits.version;
      this.particles.dispatch(this.hits.prepareParticles(this.device));
      if (version !== this.hits.version) this.group = undefined;
      stats.computedParticles = this.particles.dispatched;
      stats.particleUploadBytes = this.particles.bytes;
    }
    this.deformations.dispatch();
    stats.deformedVertices = this.deformations.dispatched;
    stats.deformationUploadBytes = this.deformations.bytes;
    const builds = this.draws.build();
    stats.blasBuilds = Math.max(0, builds);
    stats.blasRefits = this.rays.blasRefits ?? 0;
    stats.blasQualityRebuilds = this.rays.blasQualityRebuilds ?? 0;
    stats.blasSampled = this.rays.blasSampled ?? 0;
    stats.blasRebuilds = stats.blasBuilds - stats.blasRefits;
    stats.blasReused = (this.rays.blasCount ?? stats.blasBuilds) - stats.blasBuilds;
    stats.tlasRefit = this.rays.tlasRefit ?? false;
    stats.instanceUpdates = this.rays.changes;
    stats.tlasBuilt = builds >= 0 && this.rays.blasCount !== 0;
    const lit = this.warmup && !this.inspector?.visual ? this.warmup.wrap(scene, camera, this.drawLit, true) : this.drawLit;
    if (lit === this.drawLit) this.projected = this.projection()?.start(scene, camera, this.temporal?.motion, this.viewVelocity);
    if (this.projected !== this.previousProjection) this.resetAccumulation();
    this.previousProjection = this.projected;
    try {
      const draw = (color?: GPUTexture) => {
        this.selectSurface(stats);
        this.draw(scene, camera, stats, reusePipeline, lit, color);
        return this.gbuffer;
      };
      if (this.reconstruction) {
        this.reconstruction.render(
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
      if (separate) renderer.contextNode = this.lighting!.raster.node;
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

  private draw(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, reusePipeline: boolean, lit: Draw, color?: GPUTexture) {
    const { renderer } = this;
    const { contextNode: original, drawingPipeline } = renderer;
    const target = renderer.getRenderTarget();
    const isolate = this.projected && target && !renderer.getMRT();
    const enabled = renderer.shadowMap.enabled;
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
      this.prepass(scene, camera, stats);
      this.trace(scene, camera, stats, reusePipeline, color);
      if (isolate) {
        this.singleOutput.setBlendMode(target.texture.name, this.singleOutput.getBlendMode("output"));
        renderer.setMRT(this.singleOutput);
      }
      this.lightCamera = camera;
      for (const loop of this.lightLoops.values()) this.updateLoop(loop);
      if (this.sparseLight) this.skyTint.update(this.params);
      renderer.contextNode = this.context(original, enabled);
      const before = this.warmup?.prepared ?? 0;
      if (this.projected) renderer.drawingPipeline = this.projected;
      else renderer.setRenderObjectFunction(this.stage(scene, camera, stats, lit, true));
      this.lit = true;
      renderer.render(scene, camera);
      stats.prewarmedDraws = (this.warmup?.prepared ?? 0) - before;
      stats.active = true;
    } finally {
      this.lit = false;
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
    this.radiance?.invalidate();
    this.probes?.invalidate();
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
    mapSkips.delete(this.skipsMap);
    this.tables.dispose();
    this.velocity?.dispose();
    this.previousProjection = undefined;
    this.pipelines.dispose();
    this.staged?.clear();
    this.current = undefined;
    this.probe?.buffer.destroy();
    this.radiance?.dispose();
    this.probes?.dispose();
    this.queue?.dispose();
    this.repair?.dispose();
    this.cutouts?.dispose();
    this.emitters?.feedback?.dispose();
    this.reflections?.dispose();
    this.reconstruction?.dispose();
    this.temporal?.dispose();
    this.outputTextures.length = 0;
    this.scattered.dispose();
    this.paneRadiance.dispose();
    this.paneScratch?.destroy();
    this.paneGuide?.dispose();
    this.paneNormals.dispose();
    this.chroma.dispose();
    this.chromaRaw?.destroy();
    this.deformations.dispose();
    this.effects.dispose();
    this.particles.dispose();
    this.draws.dispose();
    this.visible?.dispose();
    this.chunks?.dispose();
    this.rays.destroy();
    this.gbuffer.dispose();
    this.retainedPrepass?.clear();
    this.normals.dispose();
    for (const t of this.outputs) t.dispose();
    for (const loop of this.lightLoops.values()) loop.dispose();
    this.lightLoops.clear();
    this.uniform.destroy();
    for (const t of this.raw) t.destroy();
    this.occlusion?.destroy();
    this.bounceLight?.destroy();
    for (const t of this.wideLight ?? []) t.destroy();
    this.unseen?.destroy();
    this.skyMap?.dispose();
    this.hits.dispose();
    this.lights.length = 0;
    this.shadowSlots = undefined;
    this.lighting = undefined;
    this.previousContext = undefined;
    this.group = undefined;
    this.filterGroup = undefined;
    this.occlusionGroup = undefined;
  }
}
