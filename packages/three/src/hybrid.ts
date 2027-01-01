/// <reference types="@webgpu/types" />
// Three.js r188 still owns the render loop, lighting, TSL and presentation.
// This pass supplies visibility to its lighting context from a GPU ray query.
import * as THREE from "three/webgpu";
import { listingPipeline, compilesDraws, nativeBackend, type Draw } from "./three-compat.ts";
import { HybridViews, hasBeautyOutput, isRayTracingView } from "./hybrid/views.ts";
import { readableBuffers } from "./hybrid/view/draws/covered.ts";
import { meshletPipeline } from "./hybrid/view/draws/meshlet.ts";
import { drawLamps } from "./hybrid/passes/camera/lamps.ts";
import { retainShadowSources } from "./hybrid/shared/source.ts";
import type { ReflectionDebugView, ReflectionDebugImage } from "./hybrid/passes/reflections/reflection-debug.ts";
import { HybridInspector } from "./hybrid/tables/diagnostics.ts";
import type { ReflectionCounters, SamplingCounters } from "./hybrid/shared/counters.ts";
import { VisibilityPass, type Compile } from "./hybrid/pass.ts";
import {
  rayTracingOptions,
  checkHybridOptions,
  emptyStats,
  type RasterReason,
  type HybridOptions,
  type HybridStats,
  type RayTracingOptions,
} from "./hybrid/settings/options.ts";

export { HybridViews, isRayTracingView } from "./hybrid/views.ts";
export { renderScales } from "./hybrid/settings/quality.ts";
export { createExposureMeter, createWhiteBalance, type ExposureOptions, type LocalExposureOptions, type WhiteBalanceOptions } from "./hybrid/scene/exposure.ts";
export { createMotionResolve, type ResolveOptions, type MotionResolve } from "./hybrid/passes/upscale/resolve.ts";
export type { HybridEffect } from "./hybrid/scene/effects.ts";
export type { HybridVolume } from "./hybrid/tables/materials/media.ts";
export type { HybridDecal } from "./hybrid/scene/decals.ts";
export type { HitModel } from "./hybrid/tables/materials/models.ts";
export {
  coverageColors,
  type Coverage,
  type HybridReport,
  type HybridDraw,
  type HybridIssue,
} from "./hybrid/tables/diagnostics.ts";
export { retainShadowSources } from "./hybrid/shared/source.ts";
export { drawLamps } from "./hybrid/passes/camera/lamps.ts";
export { reflectionDebugViews, type ReflectionDebugView, type ReflectionDebugImage } from "./hybrid/passes/reflections/reflection-debug.ts";
export type { ReflectionInput } from "./hybrid/shared/receiver.ts";
export type { ReflectionCounters, SamplingCounters } from "./hybrid/shared/counters.ts";
export {
  rayTracingOptions,
  type RayTracingQuality,
  type HybridOptions,
  type HybridStats,
  type RasterReason,
  type RaySampling,
  type RayTracingOptions,
  type ReflectionMode,
} from "./hybrid/settings/options.ts";

type CompileArgs = Parameters<THREE.WebGPURenderer["compileAsync"]>;
// Keep the two required parameters visible to libraries that inspect renderer.compile.length.
export type HybridCompileOptions = CompileArgs extends [unknown, unknown, ...infer Options] ? Options : never;
type Prepare = {
  /** Compiles the view, and its draws too if it gets Three's own compile for them. Nothing for a view without rays. */
  compile(scene: THREE.Scene, camera: THREE.Camera, draws?: Compile): Promise<unknown> | undefined;
};

/** One report on several compiles that begin together. */
function shareProgress(report: NonNullable<CompileArgs[3]>) {
  const parts: { loaded: number; total: number }[] = [];
  return () => {
    const i = parts.push({ loaded: 0, total: 0 }) - 1;
    return (event: ProgressEvent) => {
      parts[i] = event;
      const sum = (of: "loaded" | "total") => parts.reduce((n, part) => n + part[of], 0);
      report(new ProgressEvent("progress", { lengthComputable: true, loaded: sum("loaded"), total: sum("total") }));
    };
  };
}

// PassNode.compileAsync binds its output target even before any presentation.
export async function compileHybridView(
  renderer: THREE.WebGPURenderer,
  args: CompileArgs,
  compile: (...args: CompileArgs) => Promise<void>,
  active: () => Prepare | undefined,
  explicit = false
): Promise<void> {
  const [scene,camera,targetScene,report] = args, plain = () => compile(...args);
  const target = renderer.getRenderTarget?.();
  if (!(scene instanceof THREE.Scene) || (targetScene && targetScene !== scene)) return plain();
  if (target && !explicit && (target.texture.userData.threeRTMainView === false ||
      (!isRayTracingView(target) && !target.textures.some(t => t.name === "output")))) return plain();
  if (renderer.initialized === false) {
    // PassNode puts the renderer back before the promise is awaited.
    const mrt = renderer.getMRT(), { contextNode } = renderer;
    await renderer.init();
    const now = { target: renderer.getRenderTarget(), mrt: renderer.getMRT(), contextNode: renderer.contextNode };
    const bind = (state: typeof now) => {
      renderer.setRenderTarget(state.target);
      renderer.setMRT(state.mrt);
      renderer.contextNode = state.contextNode;
    };
    bind({ target, mrt, contextNode });
    let compiled;
    try {
      compiled = compileHybridView(renderer, args, compile, active, explicit);
    } finally {
      bind(now);
    }
    return compiled;
  }
  const standard = standardDraws(renderer), draws = standard && compilesDraws(renderer), part = report && shareProgress(report);
  const pending = hybridDraws(renderer) ? active()?.compile(scene, camera, draws ? (s, c) => compile(s, c, null, part?.()) : undefined) : undefined;
  if (pending && draws) await pending;
  // Without rays the frame has its own lighting for many lamps. Three collects what to build, with the lighting it is
  // built for, before it first waits.
  else await Promise.all([pending, standard && !pending ? drawLamps(renderer, scene, plain) : plain()]);
}

// A custom drawing pipeline owns projection, draw lists and submission.
// Do not install a render-object hook or infer its off-screen triangle set.
// Check each view because applications can switch pipelines between draws.
function standardDraws(renderer: THREE.WebGPURenderer) {
  const pipeline = renderer.drawingPipeline;
  return !pipeline || pipeline.constructor === THREE.StandardDrawingPipeline;
}

// Other custom pipelines may draw content the scene traversal never sees.
function hybridDraws(renderer: THREE.WebGPURenderer) {
  return standardDraws(renderer) || listingPipeline(renderer.drawingPipeline) || meshletPipeline(renderer.drawingPipeline);
}

const installed = new WeakMap<THREE.WebGPURenderer, { dispose(): void }>();

/** A tagged HDR view shares its attachment format with many auxiliary
 * views. Use a distinct draw key in raster mode as well, including hardware
 * fallback. Leave the canvas and any application-owned hook untouched. */
export function renderRasterView(renderer: THREE.WebGPURenderer, scene: THREE.Scene, submitScene: () => void) {
  const draw = standardDraws(renderer) ? () => drawLamps(renderer, scene, submitScene) : submitScene;
  if (
    !renderer.getRenderTarget?.() ||
    !standardDraws(renderer) ||
    !renderer.setRenderObjectFunction ||
    !renderer.getRenderObjectFunction ||
    renderer.getMRT?.() ||
    renderer.getRenderObjectFunction()
  )
    return draw();
  const submit: Draw = (object, s, c, geometry, material, group, lights, clipping, id) => {
    renderer.renderObject(
      object,
      s,
      c,
      geometry,
      material,
      group,
      lights,
      clipping,
      id == null ? "threeRT:raster" : "threeRT:raster:" + id
    );
  };
  renderer.setRenderObjectFunction(submit);
  try {
    draw();
  } finally {
    renderer.setRenderObjectFunction(null);
  }
}

/** Install on one renderer, leaving auxiliary targets, nested renders, and
 * its prototype untouched. Can be installed before init(). Reinstall to replace
 * settings. Dispose the handle to restore the original methods. */
export function enableHybridRayTracing(renderer: THREE.WebGPURenderer, options: RayTracingOptions = {}) {
  if (renderer instanceof HybridRenderer) throw new Error("HybridRenderer already manages its main view");
  const settings = rayTracingOptions(options);
  installed.get(renderer)?.dispose();
  if (settings.visibleTriangles === "covered") readableBuffers(renderer);
  const releaseSources = retainShadowSources(renderer);
  const original = renderer.render;
  const compile = renderer.compileAsync;
  const ownCompile = Object.hasOwn(renderer, "compileAsync");
  const release = renderer.dispose;
  const ownRender = Object.hasOwn(renderer, "render");
  const ownDispose = Object.hasOwn(renderer, "dispose");
  const idle = emptyStats();
  const views = new HybridViews();
  let pass: ReturnType<typeof createHybridPass> | undefined;
  let diffuseVisible = true, specularVisible = true, directVisible = true;
  let viewScale: number | null = null, rayShare = 1;
  let enabled = true,
    drawing = false,
    disposed = false;
  function ensurePass() {
    if (!disposed && !pass && renderer.initialized !== false) {
      pass = createHybridPass(renderer, settings);
      pass.setIndirectDiffuseVisible(diffuseVisible);
      pass.setIndirectSpecularVisible(specularVisible);
      if (viewScale !== null) pass.setViewScale(viewScale);
      pass.setRayShare(rayShare);
      pass.setDirectSpecularVisible(directVisible);
    }
    return pass;
  }
  function render(scene: THREE.Object3D, camera: THREE.Camera) {
    if (disposed || drawing) return original.call(renderer, scene, camera);
    if (scene instanceof THREE.QuadMesh)
      return views.present(renderer, scene, () => original.call(renderer, scene, camera));
    if (!(scene instanceof THREE.Scene)) return original.call(renderer, scene, camera);
    return views.draw(renderer, scene, camera, main => drawScene(scene, camera, main));
  }
  function drawScene(scene: THREE.Scene, camera: THREE.Camera, main: boolean) {
    if (!main) return original.call(renderer, scene, camera);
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
    const args: CompileArgs = [scene, camera, ...options];
    return compileHybridView(
      renderer,
      args,
      (...args) => compile.apply(renderer, args),
      () => (enabled && !disposed && !drawing ? ensurePass() : undefined)
    );
  }
  function disposeRenderer() {
    handle.dispose();
    return release.call(renderer);
  }
  const handle = {
    get available() {
      return !!ensurePass()?.available;
    },
    get stats() {
      return pass?.stats ?? idle;
    },
    get diagnostics() {
      return pass?.diagnostics ?? null;
    },
    get viewFailure() {
      return views.viewFailure;
    },
    setDiagnostics(mode: "off" | "report" | "coverage") {
      settings.diagnostics = mode !== "off";
      settings.debugView = mode === "coverage" ? "coverage" : undefined;
      pass?.setDiagnostics(mode);
    },
    get enabled() {
      return enabled && !disposed;
    },
    set enabled(value: boolean) {
      if (value !== enabled) pass?.resetHistory();
      enabled = value;
      if (pass) pass.enabled = value;
    },
    /** How many milliseconds the page's own passes take from the GPU in each frame, such as the effects of a game. With
     * targetFps the traced view adapts its resolution to the rest. */
    reserveGpuTime(milliseconds: number) {
      settings.reservedGpuMs = gpuTime(milliseconds);
      pass?.reserveGpuTime(milliseconds);
    },
    /** Draws the view at a share of its finest scale (1 is `renderScale`), whatever targetFps would do. Null gives it back. */
    setViewScale(share: number | null) {
      viewScale = share;
      pass?.setViewScale(share);
    },
    /** Traces a share of the shadow, diffuse and reflection rays the options ask for, at least one of each. The light
     * stays complete and gets noisier. */
    setRayShare(share: number) {
      rayShare = part(share);
      pass?.setRayShare(share);
    },
    // Preserve the requested composite through lazy initialization.
    setDirectSpecularVisible(visible: boolean) {
      if (disposed) throw new Error("Ray tracing has been disposed");
      directVisible = visible;
      pass?.setDirectSpecularVisible(visible);
    },
    setIndirectDiffuseVisible(visible: boolean) {
      if (disposed) throw new Error("Ray tracing has been disposed");
      diffuseVisible = visible;
      pass?.setIndirectDiffuseVisible(visible);
    },
    setIndirectSpecularVisible(visible: boolean) {
      if (disposed) throw new Error("Ray tracing has been disposed");
      specularVisible = visible;
      pass?.setIndirectSpecularVisible(visible);
    },
    resetHistory() {
      pass?.resetHistory();
    },
    async compileAsync(...args: CompileArgs) {
      if (disposed) throw new Error("Ray tracing has been disposed");
      await renderer.compileAsync(...args);
    },
    async readReflectionDebug(view: ReflectionDebugView) {
      return pass?.readReflectionDebug(view) ?? null;
    },
    async readSamplingCounters() {
      return pass?.readSamplingCounters() ?? null;
    },
    async readReflectionCounters() {
      return pass?.readReflectionCounters() ?? null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (renderer.render === render) {
        if (ownRender) renderer.render = original;
        else Reflect.deleteProperty(renderer, "render");
      }
      if (renderer.compileAsync === compileAsync) {
        if (ownCompile) renderer.compileAsync = compile;
        else Reflect.deleteProperty(renderer, "compileAsync");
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

export type HybridRendererParameters = NonNullable<ConstructorParameters<typeof THREE.WebGPURenderer>[0]> & {
  hybrid?: RayTracingOptions;
};

function part(share: number) {
  if (!(share > 0 && share <= 1)) throw new RangeError("Expected a share above 0 and up to 1");
  return share;
}

function gpuTime(milliseconds: number) {
  if (!(milliseconds >= 0 && milliseconds < Infinity)) throw new RangeError("Expected a nonnegative number of milliseconds");
  return milliseconds;
}

/** WebGPURenderer with a lazily allocated main-view pass. Three owns the device. */
export class HybridRenderer extends THREE.WebGPURenderer {
  private fallback?: HybridStats;
  protected readonly views = new HybridViews();
  private readonly releaseSources = retainShadowSources(this);
  protected readonly settings: HybridOptions;
  protected pass?: ReturnType<typeof createHybridPass>;
  protected drawing = false;
  protected released = false;

  constructor({ hybrid, ...parameters }: HybridRendererParameters = {}) {
    const settings = rayTracingOptions(hybrid);
    super(parameters);
    this.settings = settings;
    if (settings.visibleTriangles === "covered") readableBuffers(this);
  }

  /** What the traced view is drawn with: the options it was given, resolved. */
  get hybridSettings(): Readonly<HybridOptions> { return this.settings; }

  /** Last main-view result. Inspect active separately from hardware support. */
  get hybridStats() { return this.pass?.stats ?? this.fallback ?? null; }

  protected ensurePass() {
    return this.pass ??= createHybridPass(this,this.settings);
  }

  /** How many milliseconds the page's own passes take from the GPU in each frame. With targetFps the traced view adapts
   * its resolution to the rest. */
  reserveGpuTime(milliseconds: number) {
    this.settings.reservedGpuMs = gpuTime(milliseconds);
    this.pass?.reserveGpuTime(milliseconds);
  }

  /** Draws the view at a share of its finest scale (1 is `renderScale`), whatever targetFps would do. Null gives it back. */
  setViewScale(share: number | null) {
    this.ensurePass()?.setViewScale(share);
  }

  /** Traces a share of the shadow, occlusion, diffuse and reflection rays the options ask for, at least one of each. With
   * `reflectionRoughness` a share too small for one of reflection takes the rest from the roughest surfaces. */
  setRayShare(share: number) {
    this.ensurePass()?.setRayShare(part(share));
  }

  protected preparePass(): Prepare | undefined { return this.ensurePass(); }

  override compileAsync(scene: THREE.Object3D, camera: THREE.Camera, ...options: HybridCompileOptions) {
    const args: CompileArgs = [scene,camera,...options];
    return compileHybridView(this,args,(...args)=>super.compileAsync(...args),()=>
      !this.drawing && !this.released ? this.preparePass() : undefined);
  }

  protected renderBase(scene: THREE.Object3D, camera: THREE.Camera) {
    return super.render(scene, camera);
  }

  protected drawMain(scene: THREE.Scene, camera: THREE.Camera) {
    this.ensurePass().render(scene,camera);
  }

  override render(scene: THREE.Object3D, camera: THREE.Camera) {
    if (this.drawing || this.released || !this.initialized) return super.render(scene,camera);
    if (scene instanceof THREE.QuadMesh) return this.views.present(this,scene,()=>super.render(scene,camera));
    if (!(scene instanceof THREE.Scene)) return super.render(scene,camera);
    return this.views.draw(this, scene, camera, main => {
      if (!main) return super.render(scene, camera);
      this.drawing = true;
      try {
        if (!this.pass && !hybridDraws(this)) {
          this.fallback ??= { ...emptyStats(), rasterReason: "drawing-pipeline" };
          return super.render(scene, camera);
        }
        this.drawMain(scene, camera);
      } finally {
        this.drawing = false;
      }
    });
  }

  override dispose() {
    this.released = true;
    this.fallback = undefined;
    this.releaseSources();
    this.pass?.dispose();
    this.pass = undefined;
    return super.dispose();
  }
}

/** Create after await renderer.init(). Call pass.render(scene, camera) in
 * place of renderer.render for the main view. The original renderer remains
 * available for compute, UI, offscreen passes and plain raster rendering. */
export function createHybridPass(renderer: THREE.WebGPURenderer, options: HybridOptions = {}) {
  checkHybridOptions(options);
  const backend = nativeBackend(renderer);
  const device = backend.device;
  const rays = device?.createRayScene?.();
  // A --js-only update may be running in a host with the old shared BRDF
  // library. Never submit a compute module with missing functions.
  const bounces = (options.diffuseSamples ?? 0) >= 1 || (options.reflectionSamples ?? 0) >= 1;
  const stale = !!(rays && bounces && !rays.library.includes("fn clearcoat_ggx("));
  if (stale) rays!.destroy();
  const stats = emptyStats();
  let disposed = false;
  let inspector =
    options.diagnostics || options.debugView ? new HybridInspector(options.debugView === "coverage") : undefined;
  let pass: VisibilityPass | null = null;
  if (device && rays && !stale) {
    try {
      pass = new VisibilityPass(renderer, options, backend, device, rays, inspector);
    } catch (error) {
      rays.destroy();
      inspector?.dispose();
      throw error;
    }
  }
  const releaseSources = retainShadowSources(renderer);
  // Use one eligibility check for explicit compilation and presentation.
  function rasterReason(enabled: boolean, scene: THREE.Scene, camera: THREE.Camera): RasterReason | null {
    if (!enabled) return "disabled";
    if (!hybridDraws(renderer)) return "drawing-pipeline";
    if (!pass) return stale ? "native-library" : "ray-query-unavailable";
    if (!hasBeautyOutput(renderer)) return "multiple-render-targets";
    if (renderer.logarithmicDepthBuffer || renderer.reversedDepthBuffer) return "depth-mode";
    if (scene.overrideMaterial) return "override-material";
    if (renderer.getScissorTest()) return "scissor";
    if (renderer.getRenderObjectFunction()) return "render-hook";
    return pass.viewIssue(camera);
  }
  return {
    available: pass !== null,
    // Standard camera lighting only. Switching this diagnostic rebuilds
    // the light graph and clears display history.
    setDirectSpecularVisible(visible: boolean) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      pass?.setDirectSpecularVisible(visible);
    },
    setIndirectDiffuseVisible(visible: boolean) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      if (pass) pass.diffuseVisibility.value = visible ? 1 : 0;
    },
    setIndirectSpecularVisible(visible: boolean) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      if (pass) pass.specularVisibility.value = visible ? 1 : 0;
    },
    bounceAvailable: pass !== null,
    /** The time of a frame that is not for this pass, see reservedGpuMs. */
    reserveGpuTime(milliseconds: number) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      gpuTime(milliseconds);
      pass?.reserveGpuTime(milliseconds);
    },
    /** The view at a share of its finest scale instead of what targetFps finds, or null for that again. */
    setViewScale(share: number | null) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      pass?.setViewScale(share === null ? null : part(share));
    },
    /** A share of the rays the options ask for, at least one of each kind. */
    setRayShare(share: number) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      pass?.setRayShare(part(share));
    },
    get diagnostics() {
      return inspector?.report ?? null;
    },
    setDiagnostics(mode: "off" | "report" | "coverage") {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      if ((mode === "off" && !inspector) || (inspector && mode !== "off" && inspector.visual === (mode === "coverage")))
        return;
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
      await compileHybridView(
        renderer,
        args,
        (...args) => renderer.compileAsync(...args),
        () => this,
        true
      );
    },
    compile(scene: THREE.Scene, camera: THREE.Camera, draws?: Compile) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      return pass && !rasterReason(this.enabled, scene, camera) ? pass.compile(scene, camera, draws) : undefined;
    },
    render(scene: THREE.Scene, camera: THREE.Camera) {
      if (disposed) throw new Error("Hybrid pass has been disposed");
      inspector?.begin();
      Object.assign(stats, emptyStats());
      stats.rasterReason = rasterReason(this.enabled, scene, camera);
      if (!stats.rasterReason && pass) {
        try {
          stats.rasterReason = pass.render(scene, camera, stats);
        } catch (e) {
          pass.resetHistory();
          throw e;
        }
      }
      inspector?.finish(scene, camera, stats);
      if (stats.rasterReason === null) return;
      pass?.resetHistory();
      const debug = inspector;
      if (
        debug?.visual &&
        standardDraws(renderer) &&
        !renderer.getRenderObjectFunction() &&
        !renderer.getMRT() &&
        !scene.overrideMaterial
      ) {
        renderer.setRenderObjectFunction((o, s, c, g, m, group, lights, clipping) => {
          renderer.renderObject(o, s, c, g, debug.color(o, m), group, lights, clipping, "threeRT:coverage");
        });
        try {
          renderer.render(scene, camera);
        } finally {
          renderer.setRenderObjectFunction(null);
        }
      } else if (pass && hybridDraws(renderer) && !scene.overrideMaterial && !(camera instanceof THREE.ArrayCamera) &&
          stats.rasterReason !== "storage-limit" &&
          renderer.getMRT()?.has("velocity")) pass.raster(scene,camera);
      else renderRasterView(renderer, scene, () => renderer.render(scene, camera));
    },
    resetHistory() {
      pass?.resetHistory();
    },
    /** Read the last temporal reflection diagnostic as tightly packed RGBA8. */
    async readReflectionDebug(view: ReflectionDebugView): Promise<ReflectionDebugImage | null> {
      return !disposed && stats.active ? pass?.readReflectionDebug(view, stats.raySampling) ?? null : null;
    },
    async readSamplingCounters(): Promise<SamplingCounters | null> {
      return !disposed && stats.active ? (pass?.probe?.readSamples() ?? null) : null;
    },
    async readReflectionCounters(): Promise<ReflectionCounters | null> {
      return !disposed && stats.active ? (pass?.probe?.readReflections() ?? null) : null;
    },
    dispose() {
      if (!disposed) {
        releaseSources();
        pass?.dispose();
        inspector?.dispose();
      }
      pass = null;
      disposed = true;
    },
  };
}

/** @deprecated The former name of `enableHybridRayTracing`, kept so that code written for it still runs. */
export const enableRayTracing = enableHybridRayTracing;
