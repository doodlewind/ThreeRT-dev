import * as THREE from "three/webgpu";
import { ivec2, screenCoordinate, textureLoad } from "three/tsl";
import type { NormalTarget } from "../surfaces/gbuffer.ts";
import type { TemporalFilter } from "../history/temporal.ts";
import { type planSampling, viewUpscaler, type HybridOptions, type HybridStats, type JointDenoiser, type Upscaler } from "../../settings/options.ts";
import { ViewBudget, ViewTimer } from "../../view/resolution.ts";
import type { RenderGraph } from "../../graph/graph.ts";
import { SuperResolution } from "./superres.ts";
import type { ReconstructionAPI, ReconstructionStatus } from "../../../three-compat.ts";
import { displayResolve } from "./resolve.ts";
import { AttachmentResolve, canResolveAttachments } from "./attachments.ts";
import { directPlan, type FramePlan } from "../../view/frame-plan.ts";
import { displayBias } from "../surfaces/texture-bias.ts";

function halton(i: number, b: number) {
  let f = 1, s = 0;
  while (i > 0) { f /= b; s += f * (i % b); i = Math.floor(i / b); }
  return s - 0.5;
}

// PassNode attaches a sampled depth texture by default. Reading the resolved
// beauty after Three has drawn is safe even when redirecting the draw would
// lose depth or a second color attachment. MRT order belongs to the caller.
export function historyAttachment(target: THREE.RenderTarget, mrt: boolean) {
  if (target.samples > 1 && !target.resolveColorBuffer) return;
  let color = target.texture;
  if (mrt) {
    const outputs = target.textures.filter(t => t.name === "output");
    if (outputs.length !== 1) return;
    color = outputs[0]!;
  }
  if (color.type === THREE.HalfFloatType && color.format === THREE.RGBAFormat &&
      !color.internalFormat && (!color.colorSpace || color.colorSpace === THREE.LinearSRGBColorSpace)) return color;
}

/** The frame's way through the reconstruction. Planning changes no history, so
 * a frame that is not drawn after all loses nothing. */
export interface DisplayPlan extends FramePlan {
  readonly target: THREE.RenderTarget | null;
  /** The view shares nothing with the last frame. */
  readonly restart: boolean;
  readonly fallback: string | null;
  /** Absent when the scene is drawn straight into the target. */
  readonly view?: {
    readonly key: string;
    readonly size: readonly [number, number];
    readonly desired: readonly [number, number];
    /** The images need a new size or provider. */
    readonly renew: boolean;
    readonly provider?: ReconstructionStatus;
    readonly preserve?: THREE.Texture;
    readonly redirect: boolean;
    readonly request?: ReturnType<typeof displayResolve>;
  };
}

const isJoint = (method?: string) => method === "dlss-rr" || method === "metalfx-denoised";

/** Reconstruct scene-linear HDR and resolve any auxiliary targets before bloom,
 * display transform and presentation. Real-time modes keep pixels on the GPU. */
export class Reconstruction {
  private readonly single = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType });
  private attachments?: AttachmentResolve;
  private superResolution?: SuperResolution;
  private readonly graph: RenderGraph;
  readonly budget: ViewBudget;
  private readonly timer?: ViewTimer;
  private readonly dynamic: boolean;
  private readonly output = new THREE.StorageTexture();
  private readonly size = new THREE.Vector2();
  private readonly projection = new THREE.Matrix4();
  private readonly inverse = new THREE.Matrix4();
  private readonly params = new Float32Array(35);
  private readonly renderer: THREE.WebGPURenderer;
  private readonly native: ReconstructionAPI;
  private readonly get: (t: THREE.Texture) => GPUTexture;
  private readonly rays: ReturnType<typeof planSampling>["rays"];
  private readonly directPlan: FramePlan;
  private readonly material = new THREE.MeshBasicNodeMaterial({ depthTest: false, depthWrite: false, fog: false });
  private readonly quad = new THREE.QuadMesh(this.material);
  private readonly mode: Upscaler | JointDenoiser;
  private readonly offline: boolean;
  private prepared?: ReconstructionStatus;
  private target?: THREE.RenderTarget | null;
  private key = "";
  private requested?: readonly [number, number];
  private frame = 0;

  constructor(renderer: THREE.WebGPURenderer, graph: RenderGraph, native: ReconstructionAPI, get: (t: THREE.Texture) => GPUTexture, options: HybridOptions,
      { rays }: Pick<ReturnType<typeof planSampling>, "rays">) {
    this.rays = rays;
    this.directPlan = directPlan(rays.own);
    this.renderer = renderer;
    this.native = native;
    this.get = get;
    this.offline = options.denoiser === "oidn";
    this.mode = options.denoiser === "dlss-rr" || options.denoiser === "metalfx-denoised" ?
      options.denoiser : viewUpscaler(options);
    this.graph = graph;
    const ceiling = this.mode === "off" ? 1 : options.renderScale ?? (options.targetFps || options.maxRenderPixels ? 1 : 2/3);
    this.budget = new ViewBudget(options, ceiling);
    this.dynamic = !!options.targetFps && this.mode !== "off";
    if (this.dynamic && native.viewTiming) this.timer = new ViewTimer(native.viewTiming);
    this.output.type = THREE.HalfFloatType;
    this.output.generateMipmaps = false;
    this.material.fragmentNode = textureLoad(this.mode === "off" ? this.single.texture : this.output, ivec2(screenCoordinate));
  }

  /** Whether the display can be larger than the picture. */
  get enlarges() {
    return this.mode !== "off";
  }

  get wantsMaterial() {
    return this.mode === "dlss-rr" || this.mode === "metalfx-denoised";
  }

  reset() { this.frame = 0; }

  /** `stats` is missing for a preview, which must leave the running view alone. */
  plan(camera: THREE.Camera, stats?: HybridStats): DisplayPlan {
    const { renderer, native } = this;
    const target = renderer.getRenderTarget();
    // Do not consume an application's depth attachment, viewport or prior draw.
    const moved = this.target !== target;
    if (stats && moved) this.budget.reset();
    const direct = (fallback: string) => ({ ...this.directPlan, target, restart: moved, fallback });
    const mrt = !!renderer.getMRT();
    const preserve = this.mode === "off" && !this.offline && target ? historyAttachment(target,mrt) : undefined;
    const redirect = this.mode !== "off" && !!target && (mrt || !!target.depthTexture)
      && canResolveAttachments(target, mrt) && camera instanceof THREE.PerspectiveCamera;
    if (mrt && !preserve && !redirect) return direct("multiple-render-targets");
    if ((target?.depthTexture && !preserve && !redirect) || (target && target.samples > 1 && !target.resolveColorBuffer) ||
        !renderer.autoClear || !renderer.autoClearColor || !renderer.autoClearDepth ||
        (!(camera instanceof THREE.PerspectiveCamera) && !(this.mode === "off" && camera instanceof THREE.OrthographicCamera)) ||
        camera.view?.enabled || renderer.xr?.isPresenting) {
      return direct(this.mode === "off" ? "HDR history needs a complete color view" :
        "Reconstruction needs a complete perspective color view");
    }
    const fallback = this.offline && !native.hasOidn ? "OIDN is unavailable in this build" : null;
    if (fallback && this.mode === "off") return direct(fallback);
    // Scale the final output once. An intermediate PassNode's resolution
    // controls its own attachments, not a second reconstruction budget.
    const request = redirect ? displayResolve(target,camera) : undefined;
    const display = request?.display ?? target;
    const { x: w, y: h } = display ? this.size.set(display.width, display.height) : renderer.getDrawingBufferSize(this.size);
    if (stats || !this.key) this.budget.resize(w,h);
    if (stats) {
      this.timer?.update(this.budget,stats);
      if (this.dynamic && !stats.dynamicResolution) stats.dynamicResolutionFallback = "gpu-timestamps-unavailable";
    }
    const desired: [number, number] = this.mode === "off" ? [w,h] : this.budget.size();
    const key = [w,h,target?.samples ?? renderer.samples,!!preserve,redirect,!!request].join(",");
    const same = key === this.key && (!redirect || !!this.attachments?.matches(target));
    const renew = !same || desired[0] !== this.requested?.[0] || desired[1] !== this.requested[1];
    let provider = this.prepared;
    if (renew && (stats || !provider)) {
      provider = this.mode === "off" ? undefined : this.mode === "temporal"
        ? {method:"temporal",reason:null,input:desired}
        : native.prepareReconstruction(this.mode,...desired,w,h);
    }
    const cut = moved || !!request?.reset;
    const last = cut ? 0 : this.frame;
    // Only a budget change within the same view may transfer lighting.
    // The resized primary target itself never contains a previous color.
    const resize = renew && same && this.dynamic && last > 0 && !!this.prepared && this.prepared.method === provider?.method;
    return {
      jitter: this.offset(provider,w,h,renew ? 0 : last,request?.jitter),
      rays: isJoint(provider?.method) ? this.rays.provided : this.rays.own,
      textureBias: provider ? displayBias(provider,w,h) : 0,
      resize, target, fallback,
      restart: cut || (renew && !resize),
      view: { key, size: [w,h], desired, renew, provider, preserve, redirect, request },
    };
  }

  private offset(provider: ReconstructionStatus | undefined, w: number, h: number, frame: number, own?: THREE.Vector2): [number, number] {
    if (!provider) return [0,0];
    const { method, input: [iw] } = provider;
    if (method === "temporal" && own) return [own.x,own.y];
    // Eight samples for every pixel of the display.
    const period = method === "fsr" || method === "temporal" ? Math.floor(8 * (w / iw) ** 2) : 32;
    const i = frame % period + 1;
    return [halton(i,2),halton(i,3)];
  }

  /** What the camera draws into with this plan. Its programs can be made without the images of the view. */
  preview({ target, view }: DisplayPlan) {
    if (!view || view.preserve) return { target, dispose() {} };
    if (view.redirect) {
      const attachments = new AttachmentResolve(target!, this.output);
      attachments.input.setSize(1, 1);
      return { target: attachments.input, dispose: () => attachments.dispose() };
    }
    const input = this.single.clone();
    input.samples = view.provider ? 0 : target?.samples ?? this.renderer.samples;
    return { target: input, dispose: () => input.dispose() };
  }

  /** `draw` records the passes of the picture, then those that `finish` adds to them, and runs all of them. */
  render(plan: DisplayPlan, camera: THREE.Camera, temporal: TemporalFilter | undefined, outputs: GPUTexture[], stats: HybridStats,
      draw: (previousColor?: GPUTexture, finish?: (surfaces: NormalTarget) => void) => void, medium: boolean) {
    const { renderer, output, params, get, native } = this;
    const { target, view, resize, jitter: [dx, dy] } = plan, joint = plan.rays.denoiser === "provider";
    this.target = target;
    if (plan.restart || !view || view.renew) this.reset();
    if (plan.restart) temporal?.reset();
    if (plan.fallback) stats.reconstructionFallback = plan.fallback;
    if (!view) {
      draw();
      return;
    }
    const { request, provider, preserve, size: [w, h] } = view;
    stats.outputWidth = w;
    stats.outputHeight = h;
    if (view.redirect && !this.attachments?.matches(target!)) {
      this.attachments?.dispose();
      this.attachments = new AttachmentResolve(target!, output);
    }
    const attachments = view.redirect ? this.attachments : undefined;
    const input = attachments?.input ?? this.single;
    const source = attachments?.color ?? input.texture;
    if (view.renew) {
      const [iw, ih] = provider?.input ?? view.desired;
      input.setSize(iw,ih);
      output.setSize(w,h,1);
      input.samples = provider ? 0 : target?.samples ?? renderer.samples;
      this.requested = view.desired;
      this.key = view.key;
      this.prepared = provider;
    }
    if (preserve) {
      // The view's fog or volume attenuation is specific to the camera ray.
      // It cannot be used now or on the first clear frame after the medium.
      if (medium) {
        this.reset();
        draw();
        return;
      }
      // A complete linear HDR view already exists. Preserve the resolved
      // color before the caller reuses it, without another MSAA color/depth
      // attachment or fullscreen draw. The copy stays on the GPU.
      draw(this.frame ? get(output) : undefined);
      renderer.copyTextureToTexture(preserve, output);
      this.frame++;
      return;
    }
    const iw = input.width, ih = input.height;
    this.projection.copy(camera.projectionMatrix);
    this.inverse.copy(camera.projectionMatrixInverse);
    const projection = request?.projection ?? this.projection;
    // The provider can give up. The next plan then has another method.
    const dispatched = !!provider && provider.method !== "temporal", exposure = Math.max(renderer.toneMappingExposure, 1e-5);
    let shown = provider, gbuffer: NormalTarget;
    const { graph } = this;
    const superResolve = () => {
      this.superResolution ??= new SuperResolution(graph.device);
      // The motion of the ray lighting is the way back to the last frame, in input pixels.
      this.superResolution.record(graph, { color: get(source), depth: get(gbuffer.depthTexture!), velocity: temporal!.velocity!,
        motionScale: [-1 / iw, -1 / ih], output: get(output), camera: camera as THREE.PerspectiveCamera, projection, dx, dy,
        exposure, reset: dispatched || params[34] !== 0 });
    };
    const upscale = (surfaces: NormalTarget) => {
      gbuffer = surfaces;
      const color = get(source);
      if (this.offline && native.hasOidn) graph.addExternalPass("Offline denoiser", () => {
        if (native.denoiseHdr(color, exposure)) stats.denoiser = "oidn";
        else stats.reconstructionFallback = "OIDN did not return an image";
      });
      if (!provider) return;
      camera.matrixWorldInverse.toArray(params);
      projection.toArray(params,16);
      params[32] = dx;
      params[33] = dy;
      // Reset the display history only at a view discontinuity. Light
      // edits invalidate radiance separately in the reprojection pass.
      params[34] = (this.frame === 0 && !resize) || !temporal?.hasPreviousView ? 1 : 0;
      if (!request || dispatched) renderer.initTexture(output);
      if (dispatched) graph.addExternalPass("Upscaler", () => {
        shown = this.prepared = native.reconstruct(color, get(output), get(gbuffer.depthTexture!), get(gbuffer.texture),
          temporal?.velocity, temporal?.motion.rows.buffer, outputs[2], params,
          joint && gbuffer.reflectionSurface ? get(gbuffer.reflectionSurface) : undefined,
          joint && gbuffer.materialAlbedo ? get(gbuffer.materialAlbedo) : undefined);
      });
      else if (!request) superResolve();
    };
    const measuring = this.timer?.begin(this.budget);
    let completed = false;
    try {
      try {
        if (provider) {
          camera.projectionMatrix.copy(projection);
          camera.projectionMatrix.elements[8] += 2 * dx / iw;
          camera.projectionMatrix.elements[9] -= 2 * dy / ih;
          camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        }
        renderer.setRenderTarget(input);
        renderer.initRenderTarget(input);
        // The G-buffer and ray dispatch complete before the main draw clears
        // this target. Its last linear HDR color can be sampled in place.
        draw(this.frame ? get(source) : undefined, upscale);
      } finally {
        camera.projectionMatrix.copy(this.projection);
        camera.projectionMatrixInverse.copy(this.inverse);
        renderer.setRenderTarget(target);
      }
      if (shown) {
        if (shown.method === "temporal") {
          // A matched motion pass has the application's original velocity and
          // depth even for surfaces which did not contribute to ray lighting.
          if (request) request.resolve(renderer,input,dx,dy,dispatched || params[34] !== 0);
          else if (dispatched) {
            graph.beginRecording(renderer.info.frame);
            superResolve();
            graph.endRecordingAndExecute();
          }
        }
        const { method, reason } = shown;
        stats.upscalerVersion = shown.version ?? null;
        if (method === "dlss-rr" || method === "metalfx-denoised") stats.denoiser = method;
        stats.upscaler = method;
        if (reason) stats.reconstructionFallback = reason;
      }
      completed = true;
    } finally {
      if (measuring) this.timer!.end(completed ? stats.raySampling === "adaptive" : undefined);
    }
    this.frame++;
    if (attachments) {
      if (request && this.prepared?.method === "temporal") {
        attachments.present(renderer,dx,dy,undefined,request.display.texture);
      } else attachments.present(renderer,dx,dy,request?.display);
      if (request) request.complete = this.prepared?.method === "temporal" ? "motion" : "provider";
    } else this.quad.render(renderer);
  }

  dispose() {
    this.single.dispose();
    this.attachments?.dispose();
    this.superResolution?.dispose();
    this.output.dispose();
    this.material.dispose();
  }
}
