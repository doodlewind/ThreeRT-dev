/// <reference types="@webgpu/types" />
// Three.js r187 still owns the render loop, lighting, TSL and presentation.
// This pass supplies visibility to its lighting context from a GPU ray query.
import * as THREE from "three/webgpu";
import { HybridViews, hasBeautyOutput, isRayTracingView } from "./hybrid-views.ts";
export { HybridViews, isRayTracingView } from "./hybrid-views.ts";
import { clearcoat, clearcoatNormalView, clearcoatRoughness, context, ivec2, normalView, output, positionViewDirection, roughness, screenCoordinate,
  specularColorBlended, textureLoad, int, vec3, vec4 } from "three/tsl";
import { visibilityWGSL } from "./hybrid-visibility.ts";
import { Reconstruction, type ReconstructionAPI, type Upscaler } from "./hybrid-reconstruction.ts";
import { VisibilityPipelines, type PipelineSource } from "./hybrid-pipelines.ts";
import { TemporalFilter, motionBinding } from "./hybrid-temporal.ts";
import { ParticlePass, particleDraw, type ParticleBatch } from "./hybrid-particles.ts";
import { effectSettings, RayEffects } from "./hybrid-effects.ts";
export type { HybridEffect } from "./hybrid-effects.ts";
import { compileMorphViews, needsMorphView } from "./hybrid-morph-view.ts";
import { meshPose } from "./hybrid-pose.ts";
import { DeformationPass, deformationIssue } from "./hybrid-deform.ts";
import { mediaFloats } from "./hybrid-media.ts";
export type { HybridVolume } from "./hybrid-media.ts";
import { MaterialWarmup } from "./hybrid-warmup.ts";
export { MaterialWarmup } from "./hybrid-warmup.ts";
import { decalSettings } from "./hybrid-decals.ts";
export type { HybridDecal } from "./hybrid-decals.ts";
import { blendLayer, rayCutout, drawSections, geometryIssue, materialIssue, needsSections, sectionPacket, transmits,
  PositionGroups, type PositionGroup, type DrawSection, type Surface } from "./hybrid-sections.ts";
import { compositeOnly, problem, HybridInspector, type HybridDraw } from "./hybrid-diagnostics.ts";
export type { HitModel } from "./hybrid-models.ts";
export { coverageColors, type Coverage, type HybridReport, type HybridDraw, type HybridIssue } from "./hybrid-diagnostics.ts";
import { retainShadowSources } from "./hybrid-source.ts";
export { retainShadowSources } from "./hybrid-source.ts";
import { NormalMaterials, normalTarget, normalMRT } from "./hybrid-prepass.ts";
import { RayGeometry } from "./hybrid-geometry.ts";
import { CHANGED, InstanceTracker } from "./hybrid-instances.ts";
import { checkReflectionMode, ReflectionPass, type ReflectionMode } from "./hybrid-reflections.ts";
export type { ReflectionMode } from "./hybrid-reflections.ts";
import { counterBinding, RayProbe, type ReflectionCounters, type SamplingCounters } from "./hybrid-counters.ts";
export type { ReflectionCounters, SamplingCounters } from "./hybrid-counters.ts";
import { checkRaySampling, type RaySampling } from "./hybrid-sampling.ts";
export type { RaySampling } from "./hybrid-sampling.ts";
import { LightWriter, type DirectLight as Light } from "./hybrid-lights.ts";
import { BounceMaterials } from "./hybrid-bounce.ts";

export interface HybridOptions {
  /** Opt in to preparing hidden and offscreen node materials on first use of a view. */
  prewarm?: boolean;
  /** Include depth-tested world effects or only those marked with threeRTEffect. */
  effects?: "marked" | "world";
  /** Collect a JSON-compatible report for the last main view. Off by default. */
  diagnostics?: boolean;
  /** Replace main-view surface colors with the coverage legend. Implies diagnostics. */
  debugView?: "coverage";
  /** Up to three castShadow directional, point or spot lights. */
  shadows?: boolean;
  /** Disk radius in world units for local lights, tangent of the angular radius for distant lights. */
  lightRadius?: number;
  shadowSamples?: number;
  /** Fixed preserves existing output. Sobol uses both sequence dimensions.
   * Adaptive uses temporal feedback within each configured sample ceiling. */
  raySampling?: RaySampling;
  /** Diagnostic atomics, read explicitly using readSamplingCounters(). */
  samplingCounters?: boolean;
  /** World-space occlusion radius. Zero disables AO. */
  aoRadius?: number;
  aoSamples?: number;
  aoStrength?: number;
  /** Depth- and normal-aware spatial filtering, enabled by default. */
  denoise?: boolean;
  /** Temporal adds per-instance motion, disocclusion rejection and history clamping. */
  denoiser?: "off" | "spatial" | "temporal" | "auto" | "oidn" | "dlss-rr" | "metalfx-denoised";
  /** Reconstruct the HDR frame before post processing. Explicit OIDN is offline only. */
  upscaler?: Upscaler;
  /** Render resolution relative to display when using a reconstruction method. */
  renderScale?: number;
  /** Cap for temporal accumulation, 2 to 32 frames. */
  historyLength?: number;
  /** Trace at full or half width and height. The primary view stays full size.
   * Half resolution always uses the depth/normal-aware resolve. */
  rayScale?: 1 | 0.5;
  /** Optional one-bounce samples. Defaults to zero. */
  diffuseSamples?: number;
  reflectionSamples?: number;
  /** First specular segment. Both reuse paths fall back to hardware. */
  reflectionMode?: ReflectionMode;
  /** Enable diagnostic GPU atomics. Call readReflectionCounters() explicitly. */
  reflectionCounters?: boolean;
  /** Specular segments on smooth surfaces. Independent of clear sheets and glass. */
  reflectionBounces?: 1 | 2 | 3 | 4;
  /** Ordered transparent surfaces per path, 1 to 16. Defaults to four in a standalone pass. */
  maxTransparentLayers?: number;
  /** Refraction or internal reflection events per path, 1 to 16. */
  maxTransmissionCrossings?: number;
  /** Surface offset in world units. */
  normalBias?: number;
  /** Directional light visibility range. Also sets the legacy bounce limit unless overridden. */
  shadowDistance?: number;
  /** Maximum length of one reflected or indirect ray. With no explicit
   * distance, cover at least the finite far plane of the active camera. */
  secondaryDistance?: number;
}

export type RasterReason =
  | "disabled" | "ray-query-unavailable" | "native-library" | "multiple-render-targets" | "depth-mode"
  | "override-material" | "drawing-pipeline" | "scissor" | "render-hook" | "target" | "viewport"
  | "camera" | "no-geometry" | "no-effects" | "storage-limit";

export interface HybridStats {
  /** How the visibility compute pipelines for this draw were obtained. */
  pipelineSource: PipelineSource | null;
  active: boolean;
  /** Why the whole view used the regular draw. Partial material or mesh
   * coverage and reconstruction provider fallback have separate counters. */
  rasterReason: RasterReason | null;
  bounce: boolean;
  raySampling: RaySampling | null;
  reflectionMode: ReflectionMode | null;
  /** A validated previous color view is available. Per-hit validation still applies. */
  reflectionHistory: boolean;
  /** Only populated for a requested color shortcut. The hardware path remains available. */
  reflectionHistoryReason: "medium" | "previous-medium" | "history-reset" | "missing-color" | null;
  lights: number;
  instances: number;
  skippedMeshes: number;
  /** All BLAS commands this frame, including refits. */
  blasBuilds: number;
  /** Full builds, including new geometries and changes to topology. */
  blasRebuilds: number;
  /** In-place updates of existing hierarchies. */
  blasRefits: number;
  /** Live geometries with no BLAS command, when reported by the runtime. */
  blasReused: number;
  /** Stable TLAS slots sent to the native backend this frame, including removals. */
  instanceUpdates: number;
  /** Live instances carried forward without rebuilding their world transforms. */
  reusedInstances: number;
  tlasBuilt: boolean;
  /** True for an in-place TLAS update, false for a full build or no work. */
  tlasRefit: boolean;
  triangles: number;
  materialGroups: number;
  maskedGroups: number;
  decalGroups: number;
  transparentGroups: number;
  coloredShadows: boolean;
  effectInstances: number;
  /** Number of billboard batches, particles placed on GPU and host bytes for placement this frame. */
  particleBatches: number;
  computedParticles: number;
  particleUploadBytes: number;
  /** Bytes of packed position data prepared for CPU-readable nonstandard geometry. */
  preparedVertexBytes: number;
  /** Vertices actually computed this frame. Unchanged inputs reuse the buffer. */
  deformedVertices: number;
  deformationUploadBytes: number;
  normalUploadBytes: number;
  materialUploadBytes: number;
  sampledTextures: number;
  cubeTextures: number;
  /** Direct 3D density or color fields, including GPU storage textures. */
  volumeTextures: number;
  packedTextures: number;
  textureCopies: number;
  skippedTextures: number;
  fallbackMaterials: number;
  partialMaterials: number;
  /** Number of distinct active secondary TSL programs and the records using them. */
  materialPrograms: number;
  programmedMaterials: number;
  /** Zero-vertex warmup submissions in the main color view this frame. */
  prewarmedDraws: number;
  volumes: number;
  skippedVolumes: number;
  denoiser: Exclude<NonNullable<HybridOptions["denoiser"]>, "auto">;
  upscaler: Exclude<Upscaler, "auto"> | "dlss-rr" | "metalfx-denoised";
  reconstructionFallback: string | null;
  renderWidth: number;
  renderHeight: number;
  historyFrames: number;
  movingInstances: number;
  motionUploadBytes: number;
  rayWidth: number;
  rayHeight: number;
}

interface RayScene extends ReconstructionAPI {
  readonly library: string;
  readonly version: number;
  begin(): void;
  readonly changes: number;
  readonly blasCount?: number;
  readonly blasRefits?: number;
  readonly tlasRefit?: boolean;
  readonly supportsSections?: boolean;
  profileHybrid?(pass: object): void;
  retain?(slot: number): void;
  add(key: number, position: GPUBuffer, vertices: number, positionVersion: number,
    index: GPUBuffer | null, indices: number, indexSize: number, indexVersion: number,
    mask: number, world: ArrayLike<number>, sections?: Uint32Array, deforming?: boolean): number;
  build(): number;
  destroy(): void;
}

type Context = THREE.WebGPURenderer["contextNode"];
type Shadow = { light: Light; baseColorNode: THREE.Node<"vec3">; shadowColorNode: THREE.Node<"vec3"> };
type Builder = { renderer: THREE.WebGPURenderer; material: THREE.Material; object: THREE.Object3D; scene: THREE.Scene; camera: THREE.Camera };
type LightingHooks = {
  getShadow?(light: Shadow, builder: Builder): THREE.Node<"vec3">;
  getGI?(input: THREE.Node<"vec3"> | null, builder: Builder): THREE.Node<"vec3"> | null;
  getAO?(input: THREE.Node<"float"> | null, builder: Builder): THREE.Node<"float"> | null;
  getOutput?(input: THREE.Node<"vec4">, builder: Builder): THREE.Node<"vec4">;
};
// ContextNode.getFlowContextData is part of r187, missing in its declarations.
function flow(node: Context) {
  return (node as Context & { getFlowContextData(): LightingHooks }).getFlowContextData();
}
type Draw = NonNullable<ReturnType<THREE.WebGPURenderer["getRenderObjectFunction"]>>;

// Keep r187 internals at the boundary. The attribute manager also uploads
// off-camera casters: they can cast a visible shadow without a raster draw.
interface NativeBackend {
  device?: GPUDevice & { createRayScene?(): RayScene };
  get(a: THREE.BufferAttribute): { buffer: GPUBuffer };
  get(t: THREE.Texture): { texture: GPUTexture };
}

function attribute(renderer: THREE.WebGPURenderer, backend: NativeBackend, a: THREE.BufferAttribute, type: 1 | 2 | 3) {
  // three/src/renderers/common/Constants.js AttributeType.VERTEX / INDEX / STORAGE
  const r = renderer as unknown as { _attributes: { update(a: THREE.BufferAttribute, type: number): void } };
  r._attributes.update(a, type);
  return backend.get(a).buffer;
}

type Part = DrawSection & {
  side: THREE.Side;
  diagnostic?: HybridDraw;
  hit?: ReturnType<BounceMaterials["reserve"]>;
  vertex?: NonNullable<ReturnType<DeformationPass["displacement"]>>;
  history?: ReturnType<TemporalFilter["motion"]["register"]>;
};

function clamp(v: number, lo: number, hi: number) {
  if (!Number.isFinite(v)) throw new RangeError("Hybrid rendering requires finite settings");
  return Math.max(lo, Math.min(hi, v));
}

const emptyStats = (): HybridStats => ({ pipelineSource: null, active: false, bounce: false, raySampling: null, reflectionMode: null, reflectionHistory: false, reflectionHistoryReason: null, lights: 0, instances: 0, skippedMeshes: 0,
  upscaler: "off", rasterReason: null, reconstructionFallback: null, renderWidth: 0, renderHeight: 0,
  denoiser: "off", historyFrames: 0, movingInstances: 0, motionUploadBytes: 0,
  materialUploadBytes: 0, sampledTextures: 0, cubeTextures: 0, volumeTextures: 0, packedTextures: 0, textureCopies: 0, skippedTextures: 0, fallbackMaterials: 0, partialMaterials: 0, materialPrograms: 0, programmedMaterials: 0, prewarmedDraws: 0, volumes: 0, skippedVolumes: 0,
  blasBuilds: 0, blasRebuilds: 0, blasRefits: 0, blasReused: 0, instanceUpdates: 0, reusedInstances: 0, tlasBuilt: false, tlasRefit: false, triangles: 0, materialGroups: 0, maskedGroups: 0, decalGroups: 0, transparentGroups: 0, coloredShadows: false, effectInstances: 0, particleBatches: 0, computedParticles: 0, particleUploadBytes: 0,
  preparedVertexBytes: 0, deformedVertices: 0, deformationUploadBytes: 0, normalUploadBytes: 0, rayWidth: 0, rayHeight: 0 });

export type RayTracingQuality = "performance" | "balanced" | "quality" | "ultra";

export interface RayTracingOptions extends HybridOptions {
  quality?: RayTracingQuality;
  ambientOcclusion?: boolean;
  reflections?: boolean;
  globalIllumination?: boolean;
}

function checkPathBudgets(options: HybridOptions) {
  for (const [name,max] of [["reflectionBounces",4],["maxTransparentLayers",16],["maxTransmissionCrossings",16]] as const) {
    const n=options[name];
    if (n!==undefined && (!Number.isInteger(n) || n<1 || n>max)) throw new RangeError(name+" must be an integer from 1 to "+max);
  }
}

const profiles = {
  performance: [4, 4, 1, 2, 1, 0.5, 0.5],
  balanced: [6, 8, 3, 4, 1, 0.5, 2/3],
  quality: [10, 12, 6, 8, 2, 1, 0.75],
  ultra: [16, 24, 12, 12, 2, 1, 1],
} as const;

/** Resolve the same controls for an installed renderer, a standalone pass
 * or a bundled application. Explicit effect switches override sample counts. */
export function rayTracingOptions(options: RayTracingOptions = {}): HybridOptions {
  const { quality = "balanced", ambientOcclusion, reflections, globalIllumination, ...settings } = options;
  if (options.effects !== undefined && options.effects !== "marked" && options.effects !== "world") throw new RangeError("Unknown effect selection " + options.effects);
  checkReflectionMode(options.reflectionMode);
  checkRaySampling(options.raySampling);
  checkPathBudgets(options);
  if (!Object.hasOwn(profiles, quality)) throw new RangeError("Unknown ray tracing quality " + quality);
  const [shadowSamples, aoSamples, diffuseSamples, reflectionSamples, reflectionBounces, rayScale, renderScale] = profiles[quality];
  return {
    shadows: true, shadowSamples, rayScale, renderScale, reflectionBounces,
    maxTransparentLayers: quality === "ultra" ? 12 : quality === "quality" ? 8 : 4,
    maxTransmissionCrossings: quality === "quality" || quality === "ultra" ? 8 : 4,
    denoiser: options.denoise === false ? "off" : "auto",
    ...settings,
    aoSamples: ambientOcclusion === false ? 0 : options.aoSamples ?? aoSamples,
    diffuseSamples: globalIllumination === false ? 0 : options.diffuseSamples ?? diffuseSamples,
    reflectionSamples: reflections === false ? 0 : options.reflectionSamples ?? reflectionSamples,
  };
}

type CompileArgs = Parameters<THREE.WebGPURenderer["compileAsync"]>;
// Keep the two required parameters visible to libraries that inspect renderer.compile.length.
export type HybridCompileOptions = CompileArgs extends [unknown, unknown, ...infer Options] ? Options : never;
type Prepare = { prepareAsync(scene: THREE.Scene,camera: THREE.Camera): Promise<void> };

// Always delegate the exact overload first. This retains Three's init,
// progress reporting, targetScene, compile alias and application callbacks.
// PassNode.compileAsync binds its output target even before any presentation.
export async function compileHybridView(renderer: THREE.WebGPURenderer, args: CompileArgs,
    compile: () => Promise<void>, active: () => Prepare | undefined, explicit = false) {
  const [scene,camera,targetScene] = args;
  const target = renderer.getRenderTarget?.();
  if (scene instanceof THREE.Scene && standardDraws(renderer) && renderer instanceof THREE.WebGPURenderer &&
      needsMorphView(scene)) {
    if (!renderer.initialized) await renderer.init();
    await compileMorphViews(renderer,compile);
  } else await compile();
  if (!(scene instanceof THREE.Scene) || (targetScene && targetScene !== scene) ||
      renderer.getRenderTarget?.() !== target || renderer.initialized === false) return;
  // An explicit pass already selected its target, just like pass.render().
  if (target && !explicit && (target.texture.userData.threeRTMainView === false ||
      (!isRayTracingView(target) && target.texture.name !== "output"))) return;
  if (standardDraws(renderer)) await active()?.prepareAsync(scene,camera);
}

// A custom drawing pipeline owns projection, draw lists and submission.
// Do not install a render-object hook or infer its off-screen triangle set.
// Check each view because applications can switch pipelines between draws.
function standardDraws(renderer: THREE.WebGPURenderer) {
  const pipeline = renderer.drawingPipeline;
  return !pipeline || pipeline.constructor === THREE.StandardDrawingPipeline;
}

const installed = new WeakMap<THREE.WebGPURenderer, { dispose(): void }>();

/** A tagged HDR view shares its attachment format with many auxiliary
 * views. Use a distinct draw key in raster mode as well, including hardware
 * fallback. Leave the canvas and any application-owned hook untouched. */
export function renderRasterView(renderer: THREE.WebGPURenderer, draw: () => void,
    warmup?: MaterialWarmup, scene?: THREE.Scene, camera?: THREE.Camera, main = false) {
  const target = renderer.getRenderTarget?.();
  const tag = !!target && (main || isRayTracingView(target));
  if (!standardDraws(renderer) || !renderer.setRenderObjectFunction || !renderer.getRenderObjectFunction || renderer.getMRT?.()) return draw();
  const hook = renderer.getRenderObjectFunction();
  if (hook && !warmup) return draw();
  const submit: Draw = (object, s, c, geometry, material, group, lights, clipping, id) => {
    renderer.renderObject(object, s, c, geometry, material, group, lights, clipping,
      tag ? (id == null ? "threeRT:raster" : "threeRT:raster:" + id) : id);
  };
  // The application hook still receives exactly its original draws. Route
  // zero-count submissions through a separate draw key in the same context.
  const actual: Draw = hook ? (...args) => hook.call(renderer,...args) : submit;
  const prepare: Draw = hook ? (o,s,c,g,m,group,lights,clip) =>
    renderer.renderObject(o,s,c,g,m,group,lights,clip,"threeRT:warm") : submit;
  const prepared = warmup && scene && camera ? warmup.wrap(scene,camera,actual,false,prepare) : actual;
  if ((!tag || hook) && prepared === actual) return draw();
  renderer.setRenderObjectFunction(prepared);
  try { draw(); }
  finally { renderer.setRenderObjectFunction(hook); }
}

/** Install on one renderer, leaving auxiliary targets, nested renders, and
 * its prototype untouched. Can be installed before init(). Reinstall to replace
 * settings. Dispose the handle to restore the original methods. */
export function enableHybridRayTracing(renderer: THREE.WebGPURenderer, options: RayTracingOptions = {}) {
  const settings = rayTracingOptions(options);
  installed.get(renderer)?.dispose();
  const releaseSources = retainShadowSources(renderer);
  const original = renderer.render;
  const compile = renderer.compileAsync;
  const ownCompile = Object.hasOwn(renderer,"compileAsync");
  const release = renderer.dispose;
  const ownRender = Object.hasOwn(renderer, "render");
  const ownDispose = Object.hasOwn(renderer, "dispose");
  const idle = emptyStats();
  const views = new HybridViews();
  const warmup = settings.prewarm ? new MaterialWarmup() : undefined;
  let pass: ReturnType<typeof createHybridPass> | undefined;
  let enabled = true, drawing = false, disposed = false;
  function ensurePass() {
    if (!disposed && !pass && renderer.initialized !== false) pass = createHybridPass(renderer, settings);
    return pass;
  }
  function render(scene: THREE.Object3D, camera: THREE.Camera) {
    if (disposed || drawing) return original.call(renderer,scene,camera);
    if (scene instanceof THREE.QuadMesh) return views.present(renderer,scene,()=>original.call(renderer,scene,camera));
    if (!(scene instanceof THREE.Scene)) return original.call(renderer,scene,camera);
    if (!views.scene(renderer.getRenderTarget(),scene,camera)) {
      if (warmup) {
        drawing = true;
        try { return renderRasterView(renderer, () => original.call(renderer,scene,camera),warmup,scene,camera); }
        finally { drawing = false; }
      }
      return original.call(renderer, scene, camera);
    }
    const active = ensurePass();
    if (!active) return original.call(renderer, scene, camera);
    drawing = true;
    try {
      active.enabled = enabled;
      active.render(scene, camera);
    } finally {
      drawing = false;
    }
  }
  function compileAsync(scene: THREE.Object3D, camera: THREE.Camera, ...options: HybridCompileOptions) {
    const args: CompileArgs = [scene,camera,...options];
    return compileHybridView(renderer,args,()=>compile.apply(renderer,args),
      ()=>enabled && !disposed && !drawing ? ensurePass() : undefined);
  }
  function disposeRenderer() {
    handle.dispose();
    return release.call(renderer);
  }
  const handle = {
    get available() { return !!ensurePass()?.available; },
    get stats() { return pass?.stats ?? idle; },
    get diagnostics() { return pass?.diagnostics ?? null; },
    setDiagnostics(mode: "off" | "report" | "coverage") {
      settings.diagnostics = mode !== "off";
      settings.debugView = mode === "coverage" ? "coverage" : undefined;
      pass?.setDiagnostics(mode);
    },
    get enabled() { return enabled && !disposed; },
    set enabled(value: boolean) {
      if (value !== enabled) pass?.resetHistory();
      enabled = value;
      if (pass) pass.enabled = value;
    },
    resetHistory() { pass?.resetHistory(); },
    async compileAsync(...args: CompileArgs) {
      if (disposed) throw new Error("Ray tracing has been disposed");
      await renderer.compileAsync(...args);
    },
    async readSamplingCounters() { return pass?.readSamplingCounters() ?? null; },
    async readReflectionCounters() { return pass?.readReflectionCounters() ?? null; },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (renderer.render === render) {
        if (ownRender) renderer.render = original;
        else Reflect.deleteProperty(renderer, "render");
      }
      if (renderer.compileAsync === compileAsync) {
        if (ownCompile) renderer.compileAsync = compile;
        else Reflect.deleteProperty(renderer,"compileAsync");
      }
      if (renderer.dispose === disposeRenderer) {
        if (ownDispose) renderer.dispose = release;
        else Reflect.deleteProperty(renderer, "dispose");
      }
      installed.delete(renderer);
      releaseSources();
      pass?.dispose();
      pass = undefined;
    },
  };
  renderer.render = render;
  if (typeof compile === "function") renderer.compileAsync = compileAsync;
  renderer.dispose = disposeRenderer;
  installed.set(renderer, handle);
  return handle;
}

/** Create after await renderer.init(). Call pass.render(scene, camera) in
 * place of renderer.render for the main view. The original renderer remains
 * available for compute, UI, offscreen passes and plain raster rendering. */
export function createHybridPass(renderer: THREE.WebGPURenderer, options: HybridOptions = {}) {
  if (options.effects !== undefined && options.effects !== "marked" && options.effects !== "world") throw new RangeError("Unknown effect selection " + options.effects);
  checkReflectionMode(options.reflectionMode);
  checkRaySampling(options.raySampling);
  checkPathBudgets(options);
  const backend = renderer.backend as unknown as NativeBackend;
  const device = backend.device;
  const rays = device?.createRayScene?.();
  // A --js-only update may be running in a host with the old shared BRDF
  // library. Never submit a compute module with missing functions.
  const bounces = (options.diffuseSamples ?? 0) >= 1 || (options.reflectionSamples ?? 0) >= 1;
  const stale = !!(rays && bounces && !rays.library.includes("fn clearcoat_ggx("));
  if (stale) rays!.destroy();
  const stats = emptyStats();
  let disposed = false;
  let inspector = options.diagnostics || options.debugView ? new HybridInspector(options.debugView === "coverage") : undefined;
  const pass = device && rays && !stale ? new VisibilityPass(renderer, options, backend, device, rays, inspector) : null;
  const releaseSources = retainShadowSources(renderer);
  return {
    available: pass !== null,
    bounceAvailable: pass !== null,
    get diagnostics() { return inspector?.report ?? null; },
    setDiagnostics(mode: "off" | "report" | "coverage") {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      if ((mode === "off" && !inspector) || (inspector && mode !== "off" && inspector.visual === (mode === "coverage"))) return;
      const wasVisual = inspector?.visual;
      inspector?.dispose();
      inspector = mode === "off" ? undefined : new HybridInspector(mode === "coverage");
      if (pass) {
        pass.inspector = inspector;
        // Never reuse a diagnostic color as scene radiance.
        if (wasVisual) pass.resetHistory();
      }
    },
    enabled: true,
    stats,
    async compileAsync(...args: CompileArgs) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      await compileHybridView(renderer,args,()=>renderer.compileAsync(...args),()=>this,true);
    },
    /** RT-only supplement for adapters which already called Three's compileAsync. */
    async prepareAsync(scene: THREE.Scene, camera: THREE.Camera) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      if (!pass || !this.enabled || !standardDraws(renderer) || scene.overrideMaterial || camera instanceof THREE.ArrayCamera ||
          !hasBeautyOutput(renderer) || renderer.logarithmicDepthBuffer || renderer.reversedDepthBuffer ||
          renderer.getScissorTest() || renderer.getRenderObjectFunction()) return;
      await pass.compileAsync(scene,camera);
    },
    render(scene: THREE.Scene, camera: THREE.Camera) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      inspector?.begin();
      Object.assign(stats, emptyStats());
      if (!this.enabled) stats.rasterReason = "disabled";
      else if (!standardDraws(renderer)) stats.rasterReason = "drawing-pipeline";
      else if (!pass) stats.rasterReason = stale ? "native-library" : "ray-query-unavailable";
      else if (!hasBeautyOutput(renderer)) stats.rasterReason = "multiple-render-targets";
      else if (renderer.logarithmicDepthBuffer || renderer.reversedDepthBuffer) stats.rasterReason = "depth-mode";
      else if (scene.overrideMaterial) stats.rasterReason = "override-material";
      else if (renderer.getScissorTest()) stats.rasterReason = "scissor";
      else if (renderer.getRenderObjectFunction()) stats.rasterReason = "render-hook";
      else {
        try { stats.rasterReason = pass.render(scene, camera, stats); }
        catch (e) { pass.resetHistory(); throw e; }
      }
      inspector?.finish(scene, camera, stats);
      if (stats.rasterReason === null) return;
      pass?.resetHistory();
      const debug = inspector;
      if (debug?.visual && standardDraws(renderer) && !renderer.getRenderObjectFunction() && !renderer.getMRT() && !scene.overrideMaterial) {
        renderer.setRenderObjectFunction((o, s, c, g, m, group, lights, clipping) => {
          renderer.renderObject(o, s, c, g, debug.color(o, m), group, lights, clipping, "threeRT:coverage");
        });
        try { renderer.render(scene, camera); }
        finally { renderer.setRenderObjectFunction(null); }
      } else renderRasterView(renderer, () => renderer.render(scene, camera), undefined, scene, camera, true);
    },
    resetHistory() { pass?.resetHistory(); },
    async readSamplingCounters(): Promise<SamplingCounters | null> {
      return !disposed && stats.active ? pass?.probe?.readSamples() ?? null : null;
    },
    async readReflectionCounters(): Promise<ReflectionCounters | null> {
      return !disposed && stats.active ? pass?.probe?.readReflections() ?? null : null;
    },
    dispose() {
      if (!disposed) { releaseSources(); pass?.dispose(); inspector?.dispose(); }
      disposed = true;
    },
  };
}

class VisibilityPass {
  private gbuffer = normalTarget();
  private origins = false;
  private vertexMotion = false;
  private readonly normals = new NormalMaterials();
  private readonly deformations: DeformationPass;
  private readonly effects = new RayEffects();
  private readonly worldEffects: boolean;
  private readonly particles: ParticlePass;
  private readonly outputs = [new THREE.StorageTexture()];
  // Float offsets of the aligned vec4s in hybrid-visibility.ts::Params.
  private readonly params: Float32Array<ArrayBuffer>;
  private readonly sampling: Float32Array;
  private readonly settings: Float32Array;
  private readonly bounceSamples: Float32Array;
  private readonly secondaryDistance?: number;
  readonly reflections?: ReflectionPass;
  readonly probe?: RayProbe;
  private readonly raySampling: RaySampling;
  private readonly size = new THREE.Vector2();
  private readonly viewport = new THREE.Vector4();
  private readonly matrix = new THREE.Matrix4();
  private readonly local = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly lightWriter = new LightWriter();
  readonly warmup?: MaterialWarmup;
  private readonly meshes = new Map<THREE.Object3D, THREE.Material | Set<THREE.Material>>();
  private readonly positionGroups = new PositionGroups();
  private readonly visible: {
    o: THREE.Mesh; geometry: THREE.BufferGeometry; mask: number; parts: Part[];
    sections?: Uint32Array; triangles: number; shadowOnly?: boolean; owner: {id:number};
    deformed?: ReturnType<DeformationPass["add"]>;
    batch?: ParticleBatch;
  }[] = [];
  private readonly lights: Light[] = [];
  private readonly pipelines: VisibilityPipelines;
  private resolve?: GPUComputePipeline;
  private readonly denoise: boolean;
  private readonly half: boolean;
  private readonly temporal?: TemporalFilter;
  private readonly filter: 'off' | 'spatial' | 'temporal';
  private readonly geometry = new RayGeometry();
  private readonly instances = new InstanceTracker();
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
  private group?: GPUBindGroup;
  private filterGroup?: GPUBindGroup;
  private joint = false;
  private readonly raw: GPUTexture[] = [];
  // Present only for direct shadows through thin colored sheets.
  private readonly chroma = new THREE.StorageArrayTexture(1,1,3);
  private chromaRaw?: GPUTexture;
  private colored = false;
  private sceneVersion = -1;
  private textureVersion = -1;
  private lighting?: Context;
  private dataContext?: Context;
  private dataSource?: Context;
  private dataVersion = -1;
  private previousContext?: Context;
  private lightKey = "";
  private frame = 0;

  constructor(renderer: THREE.WebGPURenderer, options: HybridOptions, backend: NativeBackend, device: GPUDevice, rays: RayScene, inspector?: HybridInspector) {
    this.inspector = inspector;
    this.warmup = options.prewarm ? new MaterialWarmup() : undefined;
    this.renderer = renderer;
    this.device = device;
    this.rays = rays;
    this.worldEffects = options.effects === "world";
    this.particles = new ParticlePass(renderer,device,a => attribute(renderer,backend,a,3));
    this.deformations = new DeformationPass(device,renderer,a => attribute(renderer,backend,a,3),t => backend.get(t).texture);
    rays.profileHybrid?.(this);
    this.backend = backend;
    this.shadows = options.shadows ?? true;
    this.half = options.rayScale === 0.5;
    this.raySampling = checkRaySampling(options.raySampling);
    const countRays = (options.reflectionSamples ?? 0) >= 1 && !!options.reflectionCounters;
    if (options.samplingCounters || countRays) this.probe = new RayProbe(device, !!options.samplingCounters, countRays);
    const mode = options.reflectionMode ?? "hardware";
    if ((options.reflectionSamples ?? 0) >= 1 && mode !== "hardware") {
      this.reflections = new ReflectionPass(device, mode);
    }
    const reuse = this.reflections?.reuse;
    this.params = new Float32Array((reuse ? 168 : 152)+mediaFloats);
    this.sampling = this.params.subarray(32, 36);
    this.settings = this.params.subarray(36, 40);
    this.bounceSamples = this.params.subarray(68, 72);
    const denoiser = options.denoiser ?? (options.denoise === false ? "off" : this.raySampling === "adaptive" ? "temporal" : "spatial");
    this.denoise = this.half || denoiser !== "off";
    const joint = denoiser === "dlss-rr" || denoiser === "metalfx-denoised";
    const upscale = options.upscaler ?? "off";
    if (reuse || upscale !== "off" || denoiser === "oidn" || joint) {
      this.reconstruction = new Reconstruction(renderer, rays, t => backend.get(t).texture, options);
    }
    const accumulate = denoiser === "temporal" || denoiser === "auto" || joint;
    this.filter = accumulate ? "temporal" : denoiser === "off" ? "off" : "spatial";
    if (reuse || accumulate || (upscale !== "off" && upscale !== "fsr")) {
      this.temporal = new TemporalFilter(Math.floor(clamp(options.historyLength ?? 12, 2, 32)), accumulate, reuse || this.raySampling === "adaptive");
    }
    this.pipelines = new VisibilityPipelines(device,this.denoise,this.temporal);
    if ((options.diffuseSamples ?? 0) >= 1 || (options.reflectionSamples ?? 0) >= 1) {
      this.bounce = new BounceMaterials(renderer, device, t => backend.get(t).texture,
        this.reflections?.mode, countRays);
      this.bounceSamples[0] = Math.floor(clamp(options.diffuseSamples ?? 0, 0, 64));
      this.bounceSamples[1] = Math.floor(clamp(options.reflectionSamples ?? 0, 0, 64));
      this.bounceSamples[2] = options.reflectionBounces ?? 1;
      // Unused w channels in the direction vectors. LightWriter only
      // writes xyz. These runtime limits never change a pipeline layout.
      this.params[87] = options.maxTransparentLayers ?? 4;
      this.params[91] = options.maxTransmissionCrossings ?? 4;
      this.outputs.push(new THREE.StorageTexture(), new THREE.StorageTexture());
      this.outputs[1].type = this.outputs[2].type = THREE.HalfFloatType;
    }
    this.hits = this.bounce ?? new BounceMaterials(renderer, device, t => backend.get(t).texture,
      "hardware", false, true);
    for (const texture of this.outputs) texture.generateMipmaps = false;
    this.chroma.generateMipmaps = false;
    this.params.fill(clamp(options.lightRadius ?? 0.06, 0, 1000), 28, 31);
    this.sampling[1] = Math.floor(clamp(options.shadowSamples ?? 8, 1, 128));
    this.sampling[3] = clamp(options.aoRadius ?? 1, 0, 1e6);
    this.sampling[2] = this.sampling[3] ? Math.floor(clamp(options.aoSamples ?? 8, 0, 128)) : 0;
    this.settings[0] = clamp(options.normalBias ?? 0.002, 0, 1e3);
    this.settings[1] = clamp(options.aoStrength ?? 1, 0, 1);
    this.settings[2] = clamp(options.shadowDistance ?? 1000, 0.001, 1e8);
    const limit = options.secondaryDistance ?? options.shadowDistance;
    if (limit !== undefined) this.secondaryDistance = clamp(limit, 0.001, 1e8);
    this.uniform = device.createBuffer({ size: this.params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  }

  private prepare(stats: HybridStats) {
    const { device, hits: bounce } = this;
    const motion = this.temporal?.motion;
    if (motion) {
      const buffer = motion.rows.buffer;
      stats.motionUploadBytes = motion.rows.upload(device);
      if (buffer !== motion.rows.buffer) this.group = undefined;
      stats.movingInstances = motion.moving;
    }
    stats.denoiser = this.filter;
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
    const variant = this.variant(bounce,this.origins,stats);
    const {batch,source,switched} = this.pipelines.use(variant.key,variant.code);
    this.colored = stats.coloredShadows;
    stats.pipelineSource = source;
    if (switched) {
      this.group = this.filterGroup = undefined;
      this.resolve = batch.resolve;
      this.temporal?.usePipelines(batch.reproject!,batch.accumulate);
    }
    return batch.main;
  }

  private variant(bounce: BounceMaterials, origins: boolean, stats: HybridStats, vertexMotion = this.vertexMotion) {
    const colored = stats.coloredShadows = bounce.tintedShadows && stats.lights > 0;
    const sampling = stats.raySampling = this.raySampling === "adaptive" && (!this.temporal?.accumulateLighting || this.temporal.joint)
      ? "sobol" : this.raySampling;
    const key = sampling + bounce.code + bounce.coverage + Number(bounce.tintedShadows) + Number(colored) + Number(origins) + Number(vertexMotion);
    const code = () => visibilityWGSL(this.rays.library,bounce.code,this.half,!!this.temporal,
      this.reflections?.reuse,sampling,this.probe,bounce.coverage,colored,bounce.tintedShadows,origins,vertexMotion);
    return {key,code};
  }

  // Share the material decisions with render(), without advancing motion,
  // touching live geometry or recording a hidden render into the app target.
  async compileAsync(scene: THREE.Scene, camera: THREE.Camera) {
    const hits = new BounceMaterials(this.renderer,this.device,t=>this.backend.get(t).texture,
      "hardware",false,false,this.hits);
    const preview = {hits,effects:new RayEffects(),particles:new ParticlePass(),groups:false,vertices:new Map<string,()=>string>()};
    const stats = emptyStats();
    try {
      const attachments = this.gather(scene,camera,stats,preview)!;
      if (!stats.instances || (!stats.lights && !this.sampling[2] && !this.bounce)) return;
      hits.assemble(preview.groups);
      const variant = this.variant(hits,attachments.origins,stats,attachments.vertexMotion);
      await Promise.all([this.pipelines.compileAsync(variant.key,variant.code),this.particles.compileAsync(preview.particles),
        this.deformations.compileAsync(preview.vertices)]);
    } finally {
      preview.effects.dispose();
      preview.particles.dispose();
      hits.dispose();
    }
  }

  private gather(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats,
      preview?: { hits: BounceMaterials; effects: RayEffects; particles: ParticlePass; groups: boolean; vertices: Map<string,()=>string> }) {
    const { renderer, rays, backend, matrix, local, meshes, visible } = this;
    const hits = preview?.hits ?? this.hits;
    const effects = preview?.effects ?? this.effects;
    const particles = preview?.particles ?? this.particles;
    const lights = preview ? [] as Light[] : this.lights;
    const params = preview ? this.params.slice() : this.params;
    const inspector = preview ? undefined : this.inspector;
    const motion = this.temporal?.motion;
    let origins = false, vertexMotion = false;
    if (!preview) {
      lights.length = 0;
      meshes.clear();
      visible.length = 0;
      motion?.begin();
      this.geometry.begin();
      rays.begin();
      this.frame++;
    }
    const clock = (renderer as unknown as { _nodes?: {nodeFrame?: {time: number}} })._nodes?.nodeFrame?.time ??
      performance.now()/1000;
    const target = renderer.getRenderTarget();
    const size = target ?? renderer.getDrawingBufferSize(new THREE.Vector2());
    effects.begin(camera, size.height);
    particles.begin(scene,camera,clock,size.width,size.height);
    if (!preview) this.deformations.begin(scene,camera,clock);
    hits.begin(scene,camera,params,clock);
    params.fill(0, 52, 64);
    if (!preview && scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    const addGroup = (o: THREE.Mesh, effect?: THREE.Sprite | THREE.Points | THREE.Mesh | THREE.Line,
        batch?: ParticleBatch, split?: PositionGroup) => {
      const owner = split?.owner ?? o;
      const issue = geometryIssue(o);
      const instanceMorph = o instanceof THREE.InstancedMesh && !!o.morphTexture;
      const pose = !issue && !batch && meshPose(o,this.device.limits);
      const animated = instanceMorph || pose;
      const colorMorph = animated && !!o.geometry.morphAttributes.color?.length;
      const parts: Part[] = [];
      let glass = false, layers = false, tinted = false, opaque = false, masked = false, decals = false, triangles = 0;
      const visit: Parameters<typeof drawSections>[1] = (material, group, start, count) => {
        if (batch) count = batch.vertices;
        const decal = batch ? undefined : decalSettings(o, material);
        const m = material as Surface;
        const layer = decal ? undefined : blendLayer(o, m, !!effect, this.worldEffects);
        const copies = o instanceof THREE.InstancedMesh ? o.count : 1;
        // A TSL Fn can discard inside an otherwise opaque color. Compile
        // once per layout before choosing opaque versus candidate sections.
        const surface = !batch && !issue && (m.positionNode || m.colorNode || m.opacityNode || m.fragmentNode || m.alphaTestNode)
          ? hits.compileMaterial(m,o.geometry,copies) : undefined;
        const program = m.positionNode ? surface : undefined;
        const discards = !!surface?.fn?.discards;
        const vertex = program ? program.result?.vertex : !issue && (m.displacementMap || animated)
          ? this.deformations.displacement(m,animated) : undefined;
        const reason = compositeOnly(o, material) ? "overlay" : issue ??
          (vertex && o instanceof THREE.InstancedMesh && !rays.supportsSections ? "native-sections" : undefined) ??
          (program || m.displacementMap || animated ? deformationIssue(o,material,vertex) : undefined) ??
          materialIssue(material, !!this.bounce, decal, !!vertex || !!batch, layer, !!batch) ??
          (layer && !this.bounce && !(layer !== "additive" && o.castShadow && this.shadows) ? "transparent" : undefined) ??
          (layer && !rays.supportsSections ? "native-sections" : undefined) ??
          (!Number.isInteger(start) ? "draw-range" : undefined) ??
          (!rays.supportsSections && (discards || group >= 0 || needsSections(o.geometry, start, count, material))
            ? "native-sections" : undefined) ?? hits.alphaIssue(material, o.geometry, layer,copies,batch,discards,colorMorph);
        const diagnostic = inspector?.record(effect ?? o, material, group, start, count, reason);
        if (!reason && o.receiveShadow && this.shadows && !layer && !decal && !transmits(m)) {
          if (typeof m.receivedShadowNode === "function") diagnostic?.compiled.push("receivedShadowNode");
          if (m.receivedShadowPositionNode) {
            if (origins || !this.reflections?.reuse || hits.textures.reserveOrigin()) {
              origins = true;
              diagnostic?.compiled.push("receivedShadowPositionNode");
            } else if (diagnostic) {
              diagnostic.coverage = "partial";
              diagnostic.issues.push(problem("texture","receivedShadowPositionNode",["shadow origin texture budget"]));
            }
          }
        }
        if (diagnostic && !reason && o.castShadow && m.castShadowNode && !renderer.shadowMap.transmitted) {
          diagnostic.coverage = "partial";
          diagnostic.issues.push(problem("shadow-transmission","castShadowNode"));
        }
        if (diagnostic && effect) {
          diagnostic.instances = batch?.count ?? (o as THREE.InstancedMesh).count;
          if (batch && !reason) diagnostic.compiled.push(...batch.plan.program.used.filter(s =>
            ["positionNode","scaleNode","rotationNode","sizeNode","vertexNode"].includes(s)));
        }
        if (diagnostic && program && reason === "positionNode") {
          diagnostic.issues[0].slot = "positionNode";
          diagnostic.issues[0].needs = program.result?.dropped.find(d => d.slot === "positionNode")?.needs ??
            [program.failure ?? "unknown vertex input"];
        }
        if (reason) return;
        // Transmissive surfaces participate in secondary paths only.
        if (decal) {
          if (diagnostic) diagnostic.role = "decal";
          params[99] = Math.max(params[99], decal.depth);
          hits.decals = decals = true;
          stats.decalGroups++;
        } else if (layer) {
          layers = true;
          tinted ||= layer !== "additive" && o.castShadow;
          stats.transparentGroups++;
          if (diagnostic) {
            diagnostic.role = effect ? "effect" : "blend";
            diagnostic.coverage = "partial";
            diagnostic.issues.push(problem(effect ? "effect" : "blend"));
            if (effect && m.alphaToCoverage) diagnostic.issues.push(problem("effect-coverage","alphaToCoverage"));
          }
        } else if (transmits(m)) glass = true;
        else opaque = true;
        if (m.castShadowNode && o.castShadow && renderer.shadowMap.transmitted) tinted = true;
        if (diagnostic) {
          for (const slot of ["alphaHash","alphaToCoverage","wireframe"] as const) {
            if (!m[slot] || (effect && slot === "alphaToCoverage")) continue;
            diagnostic.coverage = "partial";
            diagnostic.issues.push(problem("ray-coverage",slot));
          }
          if (layer === "custom") diagnostic.issues.push(problem("blend-rgb","blending"));
        }
        if (discards) hits.discards.add(material);
        if (discards || rayCutout(material)) { masked = true; stats.maskedGroups++; }
        if (group >= 0) stats.materialGroups++;
        triangles += count / 3;
        // The screen-facing quad is generated geometry. An observer on the
        // opposite side of the camera still sees the front of a billboard.
        // Preserve the side of real meshes and explicit back-face draws.
        const side = effect && material.side === THREE.FrontSide ? THREE.DoubleSide : material.side;
        parts.push({ material, group, start, count, diagnostic, decal, layer, side, discards, vertex:vertex ?? undefined });
      };
      if (split) for (const d of split.draws) visit(d.material,d.group,d.start,d.count);
      else drawSections(o,visit);
      if (!parts.length) {
        stats.skippedMeshes++;
        return;
      }
      if (!preview && opaque) {
        if (!split && parts.length === 1) meshes.set(o, parts[0].material);
        else {
          const previous = meshes.get(o);
          const receivers = previous instanceof Set ? previous : new Set<THREE.Material>();
          for (const part of parts) if (!part.layer && !part.decal && !transmits(part.material)) receivers.add(part.material);
          meshes.set(o, receivers);
        }
      }
      // Bit 2 identifies solid occluders for both AO and a soft particle's
      // depth query. It must work with AO disabled and omit other emitters.
      let mask = (((opaque && o.castShadow) || tinted) && (this.shadows || this.bounce) ? 1 : 0) |
        (opaque && (this.sampling[2] > 0 || this.bounce) ? 2 : 0) | ((opaque || glass || layers) && this.bounce ? 4 : 0) | (decals ? 8 : 0);
      // Pre-filter whole instances after either path budget runs out.
      // Both exhausted selects the existing solid mask. Only mixed draws
      // still need to reject individual candidate sections.
      if (this.bounce && (opaque || layers)) mask |= 16;
      if (this.bounce && (opaque || glass)) mask |= 32;
      // A receiver-only mesh still needs its deformed positions in the prepass.
      if (!mask && !motion && !parts[0].vertex) return;
      const track = !!motion && opaque && !!parts[0].vertex;
      const source = preview || batch ? o.geometry : this.geometry.align(owner, animated ? o.geometry : this.geometry.get(o), parts);
      let geometry = source;
      let deformed: ReturnType<DeformationPass["add"]>;
      const first = parts[0].material as Surface;
      if (!preview && parts[0].vertex) {
        deformed = this.deformations.add(o,geometry,first,parts[0].vertex,false,parts.length,owner,pose,track);
        if (!deformed) {
          stats.skippedMeshes++;
          const receivers = meshes.get(o);
          if (receivers instanceof Set) receivers.delete(first);
          else meshes.delete(o);
          for (const part of parts) if (part.diagnostic) inspector?.reject(part.diagnostic, "position-data");
          return;
        }
        geometry = deformed.geometry;
        for (const part of parts) {
          if (first.displacementMap) part.diagnostic?.compiled.push("displacementMap");
          if (first.positionNode) part.diagnostic?.compiled.push("positionNode");
          if (instanceMorph) part.diagnostic?.compiled.push("morphTexture");
          if (pose && o instanceof THREE.SkinnedMesh) part.diagnostic?.compiled.push("skinning");
          if (pose && o.morphTargetInfluences?.length) part.diagnostic?.compiled.push("morphTargetInfluences");
          if (colorMorph && part.material.vertexColors) part.diagnostic?.compiled.push("morphColor");
        }
      }
      if (preview ? track : deformed?.track) vertexMotion = true;
      const participates = mask !== 0;
      const sections = preview ? undefined : sectionPacket(geometry, parts, glass && (opaque || layers || tinted));
      // A shadow projection replaces positionNode in local space. It must
      // neither move the camera mesh nor be intersected by AO and mirrors.
      if (!preview && (mask & 1) && parts.some(part => (part.material as Surface).castShadowPositionNode)) {
        const same = first.castShadowPositionNode && first.castShadowPositionNode === first.positionNode;
        const compiled = hits.compileMaterial(first,o.geometry,o instanceof THREE.InstancedMesh ? o.count : 1).result;
        const projection = compiled?.shadowVertex;
        const issue = deformationIssue(o,first,projection);
        const caster = !same && !issue && projection && (!(o instanceof THREE.InstancedMesh) || rays.supportsSections)
          ? this.deformations.add(o,source,first,projection,true,parts.length,owner,pose) : undefined;
        for (const part of parts) {
          const row = part.diagnostic;
          const slot = "castShadowPositionNode";
          if (!row || !(part.material as Surface)[slot]) continue;
          if ((same || caster) && part.material === first) row.compiled.push(slot);
          else {
            row.coverage = "partial";
            const needs = compiled?.dropped.find(d=>d.slot===slot)?.needs;
            row.issues.push(problem("node",slot,needs ?? [issue ?? "shadow position data"]));
          }
        }
        if (caster) {
          const projected = parts.map(part => {
            const hit = hits.reserve(part.material,caster.geometry,o,part.decal,undefined,part.layer,caster.instances?.count,colorMorph);
            caster.register(hit);
            return {...part,diagnostic:undefined,hit};
          });
          visible.push({o,owner,geometry:caster.geometry,mask:1,parts:projected,sections,triangles,
            deformed:caster,shadowOnly:true});
          mask &= ~1;
        }
      }
      if (layers) hits.layers = true;
      if (tinted) hits.tintedShadows = true;
      if (participates && (layers || masked || (glass && opaque) || (decals && (glass || opaque)))) hits.candidates = true;
      if (participates && opaque && (layers || masked || glass || decals)) hits.solidCandidates = true;
      if (participates && (this.bounce || masked || layers)) {
        for (const part of parts) {
          part.hit = hits.reserve(part.material, geometry, o, part.decal, batch, part.layer,deformed?.instances?.count,colorMorph,source);
          if (batch && batch.plan.program.surface && !part.hit.info.fn) {
            stats.skippedMeshes++;
            if (part.diagnostic) inspector?.reject(part.diagnostic,"effect-input");
            batch.block = undefined;
            return;
          }
          deformed?.register(part.hit);
        }
      }
      if (preview) {
        if (participates) stats.instances++;
        const projected = first.castShadowPositionNode && (mask & 1)
          ? hits.compileMaterial(first,o.geometry,o instanceof THREE.InstancedMesh ? o.count : 1).result?.shadowVertex : undefined;
        for (const vertex of [parts[0].vertex,projected]) {
          if (vertex) this.deformations.preview(preview.vertices,o,vertex,parts.map(part=>part.hit),pose,track && vertex===parts[0].vertex);
        }
        preview.groups ||= (parts.length > 1 || (!!parts[0].vertex && o instanceof THREE.InstancedMesh)) && !!parts[0].hit;
        return;
      }
      if (effect) stats.effectInstances += batch?.count ?? (o as THREE.InstancedMesh).count;
      if (batch) stats.particleBatches++;
      visible.push({ o, owner, geometry, mask, parts, sections, triangles, deformed, batch });
    };
    scene.traverseVisible((o) => {
      if (!o.layers.test(camera.layers)) {
        if (inspector && (o.userData.threeRTComposite === true || o instanceof THREE.Points ||
            o instanceof THREE.Sprite || o instanceof THREE.Line)) inspector.other(o, "camera-layers");
        return;
      }
      if (this.bounce && o.userData.threeRTVolume) hits.media.add(o,o.userData.threeRTVolume,params);
      if (this.bounce && o instanceof THREE.Light) hits.sceneLight(o);
      if ((this.shadows || this.bounce) && lights.length < 3 && o.castShadow &&
          (o instanceof THREE.DirectionalLight || o instanceof THREE.PointLight || o instanceof THREE.SpotLight) &&
          !o.shadow.shadowNode) {
        lights.push(o);
      }
      if (o instanceof THREE.Mesh && o.material instanceof THREE.VolumeNodeMaterial) {
        const m = o.material;
        if (!m.visible) return;
        if (!this.bounce || compositeOnly(o,m) || !effectSettings(o,m,this.worldEffects) || o.userData.threeRTVolume) {
          inspector?.other(o,!this.bounce ? "effect-visibility" : "overlay");
          return;
        }
        const count = o.geometry.index?.count ?? o.geometry.getAttribute("position")?.count ?? 0;
        hits.volume(o,m,params,inspector?.record(o,m,-1,0,count));
        return;
      }
      if (o instanceof THREE.Mesh && (Array.isArray(o.material) || !particleDraw(o,o.material))) {
        const groups = this.positionGroups.split(o);
        if (!groups) addGroup(o);
        else {
          const skipped = stats.skippedMeshes;
          for (const group of groups.values()) addGroup(o,undefined,undefined,group);
          stats.skippedMeshes = skipped + Number(stats.skippedMeshes-skipped === groups.size);
        }
      } else if (o instanceof THREE.Points || o instanceof THREE.Sprite || o instanceof THREE.Mesh || o instanceof THREE.Line) {
        const m = o.material;
        if (Array.isArray(m) || !m.visible || compositeOnly(o,m)) {
          inspector?.other(o);
          return;
        }
        const settings = effectSettings(o,m,this.worldEffects);
        if (!settings) { inspector?.other(o); return; }
        if (this.bounce && blendLayer(o,m,true) && (particleDraw(o,m) || (o instanceof THREE.Points && (settings.batch ?? this.worldEffects)))) {
          const batch = particles.add(o,m,settings);
          if ("reason" in batch) {
            const row = inspector?.record(o,m,-1,0,o.geometry.index?.count ?? o.geometry.getAttribute("position")?.count ?? 0,batch.reason);
            if (row) { row.issues[0].slot = batch.slot; row.issues[0].needs = batch.needs; }
            stats.skippedMeshes++;
          } else addGroup(batch.mesh,o,batch);
          return;
        }
        const effect = !this.bounce ? "effect-visibility" :
          !blendLayer(o,m,true) || o instanceof THREE.Mesh || o instanceof THREE.Line ? "effect-blend" : effects.add(o,m as THREE.SpriteMaterial | THREE.PointsMaterial,settings);
        if (typeof effect === "string") {
          inspector?.other(o,effect);
          stats.skippedMeshes++;
        } else addGroup(effect,o);
      } else inspector?.other(o);
    });

    if (this.bounce) hits.finishLights(lights,params);
    stats.lights = this.shadows ? lights.length : 0;
    if (preview) {
      hits.layout(this.device.limits.maxStorageBufferBindingSize);
      return {origins,vertexMotion};
    }
    if (this.origins !== origins || this.vertexMotion !== vertexMotion) {
      // Adding or removing a deforming mesh changes only a prepass
      // attachment. Preserve static receivers' independent guide textures.
      if (this.origins !== origins) this.resetHistory();
      this.vertexMotion = vertexMotion;
      this.origins = origins;
      const old = this.gbuffer;
      this.gbuffer = normalTarget(origins,vertexMotion);
      this.gbuffer.setSize(old.width,old.height);
      old.dispose();
      this.group = undefined;
    }
    this.hits.layout(this.device.limits.maxStorageBufferBindingSize);
    for (const { o, owner, geometry, mask, parts, sections, triangles, deformed, shadowOnly, batch:particle } of visible) {
      if (this.inspector) for (const part of parts) {
        if (part.diagnostic && part.hit) this.hits.describe(this.inspector, part.diagnostic, part.material, geometry,part.hit.info);
      }
      const p = geometry.getAttribute("position") as THREE.BufferAttribute;
      const placed = deformed?.instances;
      // Only a standard pose has a known, fixed triangle list. Custom vertex
      // programs may disable primitives. The native side also checks indices.
      const deforming = !!deformed && !shadowOnly && !particle &&
        (!!deformed.pose || !!(o instanceof THREE.InstancedMesh && o.morphTexture)) &&
        !parts.some(({material}) => (material as Surface).positionNode || (material as Surface).displacementMap);
      const idx = particle ? null : placed?.index ?? geometry.index;
      const positions = mask ? particle?.buffer ?? deformed?.buffer ?? attribute(renderer, backend, p, 1) : null;
      const indices = mask && idx ? attribute(renderer, backend, idx, 2) : null;
      const instances = o instanceof THREE.InstancedMesh ? o : null;
      const tint = instances?.instanceColor;
      const count = instances ? instances.count : 1;
      const array = Array.isArray(o.material);
      const first = parts[0];
      // A material used by several groups shares a single motion identity.
      const tracks = array && motion ? new Map<THREE.Material, NonNullable<Part["history"]>>() : undefined;
      if (motion && !shadowOnly) for (const part of parts) {
        if (part.decal || part.layer || transmits(part.material)) continue;
        part.history = tracks?.get(part.material) ?? motion.register(o, count, array ? part.material : undefined);
        tracks?.set(part.material, part.history);
      }
      const history = first.history;
      // DynamicDrawUsage re-uploads even if the attribute version did not change.
      const pv = particle?.revision ?? deformed?.revision ?? (p.usage === THREE.DynamicDrawUsage ? this.frame : p.version);
      const iv = idx?.usage === THREE.DynamicDrawUsage ? this.frame : idx?.version ?? 0;
      const batch = !placed && !array && !sections && instances && positions && rays.retain
        ? this.instances.begin(instances, this.frame, geometry, positions, indices, mask, history)
        : undefined;
      let surface: Float32Array | undefined;
      let sameSurface = false;
      const start = stats.instances;
      // Object3D.id is independent of traversal order. Reserve 20 bits for the instance.
      // A separate projection gets the last key in this object's range,
      // leaving the low keys available for ordinary instanced placement.
      const base = owner.id * 0x100000 + (shadowOnly ? 0xfffff : 0);
      if (placed) {
        // The compute pass already applied the instance matrices. A shared
        // BLAS has one section per (copy, draw), all in object space.
        const world = o.matrixWorld, det = world.determinant();
        if (!Number.isFinite(det) || det === 0) continue;
        const range = geometry.index?.count ?? p.count;
        const slot = positions ? rays.add(base,positions,deformed.total,pv,indices,idx?.count ?? 0,
          idx?.array.BYTES_PER_ELEMENT ?? 0,iv,mask,world.elements,placed.packet(range,sections),deforming) : -1;
        if (slot >= 0 && first.hit) this.hits.startGroup(slot);
        for (let i=0;i<count;i++) {
          if (tracks) {
            for (const [material,track] of tracks) motion!.add(o,track,i,world,geometry,material,deformed.historyRevision);
          } else if (history) motion!.add(o,history,i,world,geometry,undefined,deformed.historyRevision);
          if (slot<0 || !first.hit) continue;
          for (const part of parts) {
            const data=this.hits.surface(part.hit!,part.start/3,part.decal,part.side,part.layer,i*range/3);
            const id=this.reflections?.mode==="hit-reuse" ? part.history?.instances[i]?.id : undefined;
            this.hits.add(data,slot,part.hit!.attr?.morphed ? undefined : tint ?? undefined,i,id,true);
          }
        }
        if (slot>=0) {
          stats.instances++;
          stats.triangles += triangles * count;
        }
        continue;
      }
      for (let i = 0; i < count; i++) {
        let slot = batch ? batch.slots[i] : CHANGED;
        const retained = slot !== CHANGED;
        if (retained) {
          if (slot < 0) continue;
          rays.retain!(slot);
          if (history) motion!.retain(history, i);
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
            for (const [material, track] of tracks) motion!.add(o, track, i, world, geometry, material, deformed?.historyRevision);
          } else if (history) motion!.add(o, history, i, world, geometry, undefined, deformed?.historyRevision);
          if (!positions) continue;
          slot = rays.add(base + i, positions, particle ? particle.vertices : p.count, pv, indices, idx?.count ?? 0, idx?.array.BYTES_PER_ELEMENT ?? 0,
            iv, mask, world.elements, sections, deforming);
          if (batch) batch.slots[i] = slot;
        }
        if (first.hit) {
          const reuse = this.reflections?.mode === "hit-reuse";
          if (parts.length > 1) {
            this.hits.startGroup(slot);
            for (const part of parts) {
              const data = this.hits.surface(part.hit!, part.start / 3, part.decal, part.side, part.layer);
              this.hits.add(data, slot, tint ?? undefined, i, reuse ? part.history?.instances[i]?.id : undefined, true);
            }
          } else {
            if (!surface) {
              surface = this.hits.surface(first.hit, first.start / 3, first.decal, first.side, first.layer);
              sameSurface = batch?.sameSurface(surface) ?? false;
            }
            if (retained && sameSurface && !(history?.recolored && reuse)) this.hits.retain(slot);
            else this.hits.add(surface, slot, tint ?? undefined, i, reuse ? history?.instances[i]?.id : undefined);
          }
        }
        stats.instances++;
      }
      stats.triangles += triangles * (stats.instances - start);
    }
    visible.length = 0;
    this.deformations.end();
    particles.end();
    this.geometry.end();
    stats.preparedVertexBytes = this.geometry.preparedBytes;
  }

  private receives(object: THREE.Object3D, material: THREE.Material) {
    if (this.warmup?.receives(object,material)) return true;
    const selection = this.meshes.get(object);
    if ((material as Surface).positionNode) material = this.deformations.source(material);
    return selection instanceof Set ? selection.has(material) : selection === material;
  }

  private drawNormals: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    if (!this.receives(object, material)) return;
    const normal = this.normals.get(material, geometry, Array.isArray((object as THREE.Mesh).material),
      this.temporal?.motion,this.hits.discards.has(material),
      this.vertexMotion ? this.deformations.delta(object,material) : undefined);
    if (this.deformations.has(object)) {
      this.deformations.draw(this.renderer,[object,scene,camera,geometry,material,group,lights,clipping,id],normal,id ?? "threeRT:normal");
    } else this.renderer.renderObject(object, scene, camera, geometry, normal, group, lights, clipping, id);
  };

  private prepass(scene: THREE.Scene, camera: THREE.Camera) {
    const { renderer, gbuffer, size } = this;
    const previous = renderer.getRenderTarget();
    const mrt = renderer.getMRT();
    if (previous) size.set(previous.width, previous.height);
    else renderer.getDrawingBufferSize(size);
    if (size.x !== gbuffer.width || size.y !== gbuffer.height) {
      gbuffer.setSize(size.x, size.y);
      for (const output of this.outputs) output.setSize(size.x, size.y, 1);
      this.group = undefined;
      for (const t of this.raw) t.destroy();
      this.raw.length = 0;
      this.chromaRaw?.destroy();
      this.chromaRaw = undefined;
      this.temporal?.resize();
    }
    const background = scene.background;
    const { autoClear, autoClearDepth, contextNode } = renderer;
    if (this.dataSource !== contextNode || this.dataVersion !== contextNode.version) {
      const { getOutput, getShadow, getAO, getGI, ...coordinates } = flow(contextNode);
      this.dataContext = context(coordinates);
      this.dataSource = contextNode;
      this.dataVersion = contextNode.version;
    }
    try {
      // Do not run application lighting or color grading on packed data.
      renderer.contextNode = this.dataContext!;
      scene.background = null;
      renderer.autoClear = renderer.autoClearDepth = true;
      renderer.setMRT(normalMRT(this.origins,this.vertexMotion));
      renderer.setRenderTarget(gbuffer);
      this.normals.begin(this.origins,this.vertexMotion);
      renderer.setRenderObjectFunction(this.drawNormals);
      renderer.render(scene, camera);
    } finally {
      renderer.setRenderObjectFunction(null);
      this.normals.end();
      renderer.setRenderTarget(previous);
      renderer.setMRT(mrt);
      renderer.autoClear = autoClear;
      renderer.autoClearDepth = autoClearDepth;
      renderer.contextNode = contextNode;
      scene.background = background;
    }
  }

  private trace(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, color?: GPUTexture) {
    const { rays, device, renderer, backend, uniform, lights, params, position, gbuffer, size } = this;
    const pipeline = this.prepare(stats);
    const adaptive = stats.raySampling === "adaptive";
    const earlyMotion = adaptive || !!this.reflections?.reuse;
    stats.renderWidth = size.x;
    stats.renderHeight = size.y;
    stats.rayWidth = this.half ? Math.ceil(size.x / 2) : size.x;
    stats.rayHeight = this.half ? Math.ceil(size.y / 2) : size.y;
    this.matrix.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse).toArray(params);
    for (const [i, light] of lights.entries()) {
      this.lightWriter.write(light,params,16+4*i,40+4*i,72+4*i,84+4*i);
    }
    this.sampling[0] = stats.lights;
    this.settings[3] = lights.length;
    // Keep the shadow budget independent from a large world-space camera.
    const far = (camera as THREE.PerspectiveCamera).far;
    params[63] = this.secondaryDistance ?? (Number.isFinite(far) ? clamp(far,1000,1e8) : 1000);
    if (camera instanceof THREE.OrthographicCamera) {
      camera.getWorldDirection(position).negate().toArray(params, 64);
      params[67] = 0;
    } else {
      camera.getWorldPosition(position).toArray(params, 64);
      params[67] = 1;
    }
    stats.historyFrames = this.temporal?.prepare(params, scene, camera, renderer.getRenderTarget(), lights) ?? 0;
    const reflections = this.reflections;
    if (this.bounceSamples[1]) stats.reflectionMode = reflections?.mode ?? "hardware";
    if (reflections?.reuse) {
      if (color !== reflections.color) this.group = undefined;
      reflections.color = color;
      const medium = this.hits.media.fog || this.hits.media.count > 0;
      stats.reflectionHistoryReason = reflections.historyBlocker(color,stats.historyFrames,medium);
      stats.reflectionHistory = stats.reflectionHistoryReason === null;
      this.bounceSamples[3] = stats.reflectionHistory ? 1 : 0;
      this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).toArray(params, 152);
    }
    device.queue.writeBuffer(uniform, 0, params);
    // A joint provider receives noisy lighting and handles its own history.
    // Half-rate tracing still needs the edge-aware expansion to render size.
    const joint = !!this.temporal?.joint;
    const resolve = joint && !this.half ? undefined : this.resolve;
    if (!this.group || rays.version !== this.sceneVersion || joint !== this.joint) {
      this.joint = joint;
      const depth = backend.get(gbuffer.depthTexture!).texture;
      const shared: GPUBindGroupEntry[] = [
        { binding: 1, resource: depth.createView() },
        { binding: 2, resource: backend.get(gbuffer.texture).texture.createView() },
        { binding: 4, resource: { buffer: uniform } },
      ];
      if (this.temporal) shared.push({ binding: 28, resource: { buffer: this.temporal.motion.rows.buffer! } });
      const trace: GPUBindGroupEntry[] = [...shared, { binding: 0, resource: rays as unknown as GPUBindingResource }];
      const filter: GPUBindGroupEntry[] = [...shared];
      if (this.origins) trace.push({binding:51, resource:backend.get(gbuffer.textures[1]).texture.createView()});
      this.hits.bind(trace);
      for (const [i, t] of this.outputs.entries()) {
        renderer.initTexture(t);
        this.outputTextures[i] = backend.get(t).texture;
      }
      if (this.vertexMotion) shared.push({binding:motionBinding,
        resource:backend.get(gbuffer.textures[1+Number(this.origins)]).texture.createView()});
      const targets = this.temporal?.bind(device, shared, this.outputTextures, adaptive) ?? this.outputTextures;
      reflections?.bind(trace, depth, this.temporal?.velocity);
      if (adaptive && !reflections?.reuse) trace.push({ binding: 32, resource: this.temporal!.velocity!.createView() });
      if (this.probe) trace.push({ binding: counterBinding, resource: { buffer: this.probe.buffer } });
      for (const [i, texture] of targets.entries()) {
        const output = texture.createView();
        const binding = [3, 7, 8][i];
        if (resolve) {
          this.raw[i] ??= device.createTexture({
            size: [stats.rayWidth, stats.rayHeight], format: i === 0 ? "rgba8unorm" : "rgba16float",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          });
          filter.push({ binding, resource: output }, { binding: binding + 2, resource: this.raw[i].createView() });
        }
        trace.push({ binding, resource: resolve ? this.raw[i].createView() : output });
      }
      if (this.colored) {
        this.chroma.setSize(size.x,size.y,3);
        renderer.initTexture(this.chroma);
        let target = backend.get(this.chroma).texture;
        if (resolve) {
          this.chromaRaw ??= device.createTexture({
            size: [stats.rayWidth,stats.rayHeight,3], format: "rgba8unorm",
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
          });
          filter.push({ binding: 48, resource: target.createView({dimension:"2d-array"}) },
            { binding: 49, resource: this.chromaRaw.createView({dimension:"2d-array"}) });
          target = this.chromaRaw;
        }
        trace.push({ binding: 48, resource: target.createView({dimension:"2d-array"}) });
      }
      this.filterGroup = resolve ? device.createBindGroup({ layout: resolve.getBindGroupLayout(0), entries: filter }) : undefined;
      this.group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: trace,
      });
      this.sceneVersion = rays.version;
    }
    const encoder = device.createCommandEncoder();
    stats.deformationUploadBytes += this.deformations.updateFaces(encoder,this.hits);
    const dispatch = (p: GPUComputePipeline, group: GPUBindGroup, width: number, height: number) => {
      const compute = encoder.beginComputePass();
      compute.setPipeline(p);
      compute.setBindGroup(0, group);
      compute.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      compute.end();
    };
    reflections?.encode(encoder, stats.reflectionHistory);
    if (this.probe) encoder.clearBuffer(this.probe.buffer);
    if (earlyMotion) this.temporal!.reprojectFirst(encoder, size.x, size.y);
    dispatch(pipeline, this.group, stats.rayWidth, stats.rayHeight);
    if (resolve && this.filterGroup) dispatch(resolve, this.filterGroup, size.x, size.y);
    this.temporal?.encode(encoder, this.outputTextures, earlyMotion);
    device.queue.submit([encoder.finish()]);
  }

  private context(original: Context) {
    const hadShadows = this.renderer.shadowMap.enabled;
    const tracedEnvironment = this.params[96] !== 0;
    const media = this.hits.media;
    const key = [original.version, hadShadows, tracedEnvironment, media.cameraCount, this.colored, ...this.lights.map(l => l.id)].join(",");
    if (!this.lighting || original !== this.previousContext || this.lightKey !== key) {
      const [mask, diffuse, specular] = this.outputs.map(t => textureLoad(t, ivec2(screenCoordinate)));
      const lights = this.shadows ? this.lights.slice() : [];
      const channels = [mask.r,mask.g,mask.b].map((energy,i) => {
        if (!this.colored || i >= lights.length) return vec3(energy);
        // Keep existing temporal filtering for each light's energy. Apply
        // spatially filtered chromaticity only to the corresponding light.
        const rgb = textureLoad(this.chroma,ivec2(screenCoordinate)).depth(int(i));
        const ratio = rgb.rgb.div(rgb.a.max(1/255));
        return rgb.a.greaterThan(0).select(ratio,vec3(1)).mul(energy);
      });
      // r187 merges nested contexts by key, without chaining the callbacks.
      // Compose renderer hooks explicitly. Material-local hooks still win.
      const hooks = flow(original);
      const accepts = (b: Builder) => this.receives(b.object, b.material) && !b.material.transparent &&
        !(b.material as THREE.MeshBasicMaterial).isMeshBasicMaterial &&
        !(b.material as THREE.MeshBasicNodeMaterial).isMeshBasicNodeMaterial;
      this.lighting = context({
        ...hooks,
        ...(this.bounce && {
          getGI(input: THREE.Node<"vec3"> | null, builder: Builder) {
            if (hooks.getGI) input = hooks.getGI(input,builder);
            if (!accepts(builder)) return input;
            // Three multiplies all indirect diffuse by AO. The traced term
            // has already accounted for visibility at both ends.
            const gi = diffuse.rgb.div(mask.a.max(0.01));
            return input ? input.add(gi) : gi;
          },
          getOutput(input: THREE.Node<"vec4">, builder: Builder) {
            const mat = builder.material as THREE.MeshStandardMaterial & THREE.MeshStandardNodeMaterial;
            const finish = (color: THREE.Node<"vec4">) => {
              const lit = media.camera(color,builder.object,mat,builder.camera);
              const result = hooks.getOutput ? hooks.getOutput(lit,builder) : lit;
              // r187 resolves the shared output variable *before* getOutput.
              // With a custom outputNode, Three itself performs this write.
              if (builder.renderer.getMRT() && !mat.outputNode && result !== input) output.assign(result);
              return result;
            };
            if (!accepts(builder) || !mat.isMeshStandardMaterial || mat.envMap || mat.envNode ||
                (builder.scene?.environment && !tracedEnvironment)) return finish(input);
            const grazing = normalView.dot(positionViewDirection).saturate().oneMinus().pow(5);
            const f0 = specularColorBlended as unknown as THREE.Node<"vec3">;
            const fresnel = f0.add(f0.oneMinus().mul(grazing));
            let response = fresnel.mul(roughness.oneMinus());
            const physical = builder.material as Surface;
            if (physical.clearcoat > 0 || physical.clearcoatNode) {
              // Reuse the physical material's resolved coat, including its
              // maps and TSL. Three already evaluated its direct lighting.
              const edge = clearcoatNormalView.dot(positionViewDirection).saturate().oneMinus().pow(5);
              const weight = clearcoat.saturate().mul(edge.mul(0.96).add(0.04));
              response = response.mul(weight.oneMinus()).add(weight.mul(clearcoatRoughness.oneMinus()));
            }
            return finish(vec4(input.rgb.add(specular.rgb.mul(response)).max(0), input.a));
          },
        }),
        getShadow(source: Shadow, builder: Builder) {
          const {light,baseColorNode,shadowColorNode} = source;
          const i = lights.indexOf(light);
          // Replace only this light's visibility. Do not multiply the final
          // image, other lights, emissive surfaces or the sky by a shadow.
          if (i < 0 || !accepts(builder)) {
            if (!hadShadows) return baseColorNode;
            return hooks.getShadow ? hooks.getShadow(source,builder) : shadowColorNode;
          }
          // r187 invokes the receive hook after shadow intensity and
          // transmission. Keep its TSL in the camera graph (per light).
          const m = builder.material as THREE.Material & {
            receivedShadowNode?: (shadow: THREE.Node<"vec3">) => THREE.Node<"vec3">;
          };
          const lit = baseColorNode.mul(typeof m.receivedShadowNode === "function"
            ? vec3(m.receivedShadowNode(channels[i])) : channels[i]);
          // A built-in or application shadow context expects the analytic
          // light as input. Keep its cached raster shadow intact.
          if (!hooks.getShadow) return lit;
          const view = Object.create(source, { shadowColorNode: {value:lit} }) as Shadow;
          return hooks.getShadow(view,builder);
        },
        getAO(input: THREE.Node<"float"> | null, builder: Builder) {
          if (hooks.getAO) input = hooks.getAO(input,builder);
          return !accepts(builder) ? input : input ? input.mul(mask.a) : mask.a;
        },
      });
      this.lightKey = key;
      this.previousContext = original;
    }
    return this.lighting;
  }

  render(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats): RasterReason | null {
    const { renderer } = this;
    const target = renderer.getRenderTarget();
    // Validate the receiver target, including pass nodes with extra outputs.
    if (target && ((target.textures.length !== 1 && !renderer.getMRT()) || target.depth !== 1 || target.scissorTest ||
        (target.texture as THREE.CubeTexture).isCubeTexture || renderer.getActiveCubeFace() ||
        renderer.getActiveMipmapLevel())) return "target";
    const v = target ? target.viewport : renderer.getViewport(this.viewport);
    const size = target ? this.size.set(target.width, target.height) : renderer.getSize(this.size);
    if (v.x || v.y || v.z !== size.x || v.w !== size.y || !size.x || !size.y) return "viewport";
    if (camera instanceof THREE.ArrayCamera) return "camera";
    this.gather(scene, camera, stats);
    if (!stats.instances) {
      this.rays.build(); // release slots when the last eligible object disappears
      stats.instanceUpdates = this.rays.changes;
      return "no-geometry";
    }
    if (!stats.lights && !this.sampling[2] && !this.bounce) return "no-effects";
    if (this.hits.maxBytes > this.device.limits.maxStorageBufferBindingSize) return "storage-limit";
    if (this.temporal && (!this.temporal.motion.fits ||
      this.temporal.motion.rows.bytes > this.device.limits.maxStorageBufferBindingSize)) return "storage-limit";
    stats.bounce = !!this.bounce;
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
    const builds = this.rays.build();
    stats.blasBuilds = Math.max(0, builds);
    stats.blasRefits = this.rays.blasRefits ?? 0;
    stats.blasRebuilds = stats.blasBuilds - stats.blasRefits;
    stats.blasReused = (this.rays.blasCount ?? stats.blasBuilds) - stats.blasBuilds;
    stats.tlasRefit = this.rays.tlasRefit ?? false;
    stats.instanceUpdates = this.rays.changes;
    stats.tlasBuilt = builds >= 0 && this.rays.blasCount !== 0;
    const draw = (color?: GPUTexture) => this.draw(scene, camera, stats, color);
    if (this.reconstruction) {
      this.reconstruction.render(camera, this.gbuffer, this.temporal, this.outputTextures, stats, draw,
        this.hits.media.fog || this.hits.media.count > 0);
    } else {
      draw();
    }
    this.instances.commit(this.frame);
    return null;
  }

  // Auxiliary and primary cameras can use identical attachment formats and
  // lighting. Keep their render objects apart so switching the lighting
  // context does not tear down both sets of uniforms and shaders every frame.
  private drawLit: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
    if (this.deformations.has(object)) {
      const visual = this.inspector?.visual;
      const output = visual ? this.inspector!.color(object,material) : material;
      const pass = visual ? "threeRT:coverage" : "threeRT:lit";
      this.deformations.draw(this.renderer,[object,scene,camera,geometry,material,group,lights,clipping,id],
        output,id == null ? pass : pass+":"+id);
      return;
    }
    if (this.inspector?.visual) {
      this.renderer.renderObject(object, scene, camera, geometry, this.inspector.color(object, material),
        group, lights, clipping, "threeRT:coverage");
      return;
    }
    const pass = this.receives(object, material) ? "threeRT:lit" : "threeRT:raster";
    this.renderer.renderObject(object, scene, camera, geometry, material, group, lights, clipping,
      id == null ? pass : pass + ":" + id);
  };

  private draw(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats, color?: GPUTexture) {
    const { renderer } = this;
    this.prepass(scene, camera);
    this.trace(scene, camera, stats, color);
    const original = renderer.contextNode;
    const enabled = renderer.shadowMap.enabled;
    try {
      renderer.contextNode = this.context(original);
      const before = this.warmup?.prepared ?? 0;
      renderer.setRenderObjectFunction(this.warmup && !this.inspector?.visual
        ? this.warmup.wrap(scene,camera,this.drawLit,true) : this.drawLit);
      if (stats.lights) renderer.shadowMap.enabled = true;
      renderer.render(scene, camera);
      stats.prewarmedDraws = (this.warmup?.prepared ?? 0) - before;
      stats.active = true;
    } finally {
      renderer.setRenderObjectFunction(null);
      renderer.contextNode = original;
      renderer.shadowMap.enabled = enabled;
    }
  }

  resetHistory() { this.temporal?.reset(); this.reconstruction?.reset(); }

  dispose() {
    this.pipelines.dispose();
    this.probe?.buffer.destroy();
    this.reflections?.dispose();
    this.reconstruction?.dispose();
    this.temporal?.dispose();
    this.outputTextures.length = 0;
    this.chroma.dispose();
    this.chromaRaw?.destroy();
    this.rays.destroy();
    this.instances.clear();
    this.deformations.dispose();
    this.effects.dispose();
    this.particles.dispose();
    this.geometry.dispose();
    this.gbuffer.dispose();
    this.normals.dispose();
    for (const t of this.outputs) t.dispose();
    this.uniform.destroy();
    for (const t of this.raw) t.destroy();
    this.hits.dispose();
    this.meshes.clear();
    this.lights.length = 0;
    this.group = undefined;
    this.filterGroup = undefined;
  }
}

/** @deprecated The former name of `enableHybridRayTracing`, kept so that code written for it still runs. */
export const enableRayTracing = enableHybridRayTracing;
