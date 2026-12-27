// Build-time replacement for the named WebGPURenderer export in an --entry
// bundle. The normal Three.js build, the app's files and the renderer
// prototype are untouched. Only presentation sources and explicit opt-ins enter the RT pass.
import { installDrawingPipeline } from "../js/admission.ts";
import { StandardDrawingPipeline, Scene, type Object3D, type Camera } from "three/webgpu";
import { type ReflectionDebugView, createExposureMeter, createMotionResolve, createWhiteBalance, HybridRenderer, type HybridRendererParameters, createHybridPass, drawLamps, renderRasterView } from "@threert/three/hybrid";
import { lightingOptions, prewarm } from "./lighting.ts";
import { bindWindow, unbindWindow, sys } from "./platform.ts";
import { CoverageTimeline } from "./timeline.ts";
export * from "three/webgpu";

let timeline: CoverageTimeline | undefined;

export class WebGPURenderer extends HybridRenderer {
  readonly createExposureMeter = createExposureMeter;
  readonly createWhiteBalance = createWhiteBalance;
  readonly createMotionResolve = createMotionResolve;
  // Expose the user's mode before the first draw, including after a live
  // switch. getHybridStats() reports what the last draw actually used.
  get rayTracingEnabled() {
    return !this.released && sys.mode !== "raster" && sys.mode !== "maps";
  }
  private auxScenes?: WeakSet<Scene>;
  private readonly explicit: boolean;
  private rayScale?: number;
  private raySampling?: string;
  private reflectionMode?: string;
  private skipped = false;
  private analyzing: "off" | "report" | "coverage" = "off";
  private reasons = new Set<string | null>();

  constructor(parameters: HybridRendererParameters = {}) {
    if (parameters.forceWebGL) throw new Error("The native entry requires WebGPURenderer with WebGPU");
    super({ ...parameters, hybrid: parameters.hybrid ?? {prewarm}, canvas: bindWindow(parameters.canvas) });
    this.explicit = parameters.hybrid !== undefined;
    sys.profileRenderer?.(this);
  }

  override init() {
    if (!this.initialized) installDrawingPipeline(this, StandardDrawingPipeline);
    return super.init();
  }

  override get hybridStats() { return this.skipped ? null : super.hybridStats; }

  private indirectDiffuseVisible = true;
  setIndirectDiffuseVisible(visible: boolean) {
    this.indirectDiffuseVisible = visible;
    this.pass?.setIndirectDiffuseVisible(visible);
  }

  private directSpecularVisible = true;
  setDirectSpecularVisible(visible: boolean) {
    this.directSpecularVisible = visible;
    this.pass?.setDirectSpecularVisible(visible);
  }

  private indirectSpecularVisible = true;
  setIndirectSpecularVisible(visible: boolean) {
    this.indirectSpecularVisible = visible;
    this.pass?.setIndirectSpecularVisible(visible);
  }

  async readReflectionDebug(view: ReflectionDebugView) {
    return this.rayTracingEnabled && !this.skipped ? this.pass?.readReflectionDebug(view) ?? null : null;
  }

  getHybridStats() {
    return this.pass && !this.released && !this.skipped ? { ...this.pass.stats } : null;
  }

  private changed() {
    return !this.explicit && (this.rayScale !== sys.rayScale || this.raySampling !== sys.raySampling || this.reflectionMode !== sys.reflectionMode);
  }

  protected override ensurePass() {
    const changed = this.changed();
    if (!this.pass || changed) {
      this.pass?.dispose();
      this.rayScale = sys.rayScale;
      this.raySampling = sys.raySampling;
      this.reflectionMode = sys.reflectionMode;
      this.pass = this.explicit ? super.ensurePass() : createHybridPass(this, {
        ...lightingOptions(), backgroundCompile: !!sys.backgroundCompile, reservedGpuMs: this.settings.reservedGpuMs,
      });
      this.pass.setIndirectDiffuseVisible(this.indirectDiffuseVisible);
      this.pass.setIndirectSpecularVisible(this.indirectSpecularVisible);
      this.pass.setDirectSpecularVisible(this.directSpecularVisible);
      this.analyzing = "off";
    }
    return this.pass;
  }

  protected override preparePass() {
    if (!this.rayTracingEnabled) return;
    // Prewarming explicitly waits for the full view. Running loaders can
    // still compile a partial scene before all its materials are present.
    if (sys.backgroundCompile && !this.warmup && this.getAnimationLoop() && this.pass?.stats.rasterReason !== "pipeline-error") return;
    return this.ensurePass();
  }

  override render(scene: Object3D, camera: Camera) {
    if (this.drawing || this.released || !this.initialized) return super.render(scene,camera);
    if (sys.mode === "raster" && !this.warmup) {
      this.skipped = true;
      if (!(scene instanceof Scene)) return this.renderBase(scene, camera);
      const target = this.getRenderTarget();
      this.drawing = true;
      try {
        if (target) {
          if (target.texture?.userData?.threeRTMainView === true) {
            if (this.auxScenes?.has(scene)) {
              return renderRasterView(this, () => this.renderBase(scene, camera), undefined, scene, camera, true);
            }
          } else {
            (this.auxScenes ??= new WeakSet()).add(scene);
          }
        }
        return drawLamps(this, scene, () => this.renderBase(scene, camera));
      } finally {
        this.drawing = false;
      }
    }
    super.render(scene, camera);
    if (sys.analyze && sys.frameIndex === sys.frames - 1 && this.views.viewFailure) {
      console.warn("ThreeRT", this.views.viewFailure);
    }
  }

  protected override drawMain(scene: Scene, camera: Camera) {
    const maps = this.shadowMap.enabled;
    try {
      const { mode } = sys;
      if (mode === "raster" || mode === "maps") {
        // The game keeps moving with tracing disabled. The old guides and
        // the reconstruction provider no longer describe the previous frame.
        this.skipped = true;
        if (mode === "maps") this.shadowMap.enabled = true;
        renderRasterView(this, () => this.renderBase(scene, camera),this.warmup,scene,camera,true);
      } else {
        const analyze = !!sys.analyze && (sys.frameIndex ?? 0) === sys.frames - 1;
        const changed = this.changed();
        const pass = this.ensurePass();
        if (this.skipped) pass.resetHistory();
        const watch = !!sys.analyze && !!sys.analyzeAll;
        const diagnostic = analyze ? "coverage" : watch ? "report" : "off";
        if (this.analyzing !== diagnostic) {
          pass.setDiagnostics(diagnostic);
          this.analyzing = diagnostic;
        }
        pass.render(scene, camera);
        if (watch && pass.diagnostics) {
          timeline ??= new CoverageTimeline();
          timeline.add((sys.frameIndex ?? 0)+1, scene.id, camera.id, pass.diagnostics);
          if (analyze) console.log("threeRT-timeline", JSON.stringify(timeline.result()));
        }
        if (analyze) console.log("threeRT-coverage", JSON.stringify(pass.diagnostics));
        if (this.skipped || changed || sys.frameIndex === sys.frames - 1 || !this.reasons.has(pass.stats.rasterReason)) {
          this.reasons.add(pass.stats.rasterReason);
          console.log("entry", JSON.stringify(pass.stats));
        }
        this.skipped = false;
      }
    } finally {
      this.shadowMap.enabled = maps;
    }
  }

  override dispose() {
    this.auxScenes = undefined;
    unbindWindow(this.domElement);
    return super.dispose();
  }
}
