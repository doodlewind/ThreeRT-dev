/// <reference types="@webgpu/types" />
import type { Resources } from "../../graph/graph.ts";
import { SkyMap } from "../../tables/lights/environment.ts";
import type { Feature, FeatureSetup, FeatureView } from "../../view/feature.ts";
import type { EffectShader, ViewProgram } from "../../shared/program.ts";
import type { ViewRecording } from "../../shared/recording.ts";
import { sparseOcclusionWGSL } from "./occlusion.ts";

/** Pixels along the side of a square that share a ray. */
const SPACING = 4;
const passes = { occlude: "ambient occlusion", widenRows: "light rows", widenColumns: "light columns" };

/** Ambient occlusion on a grid of its own, and with the interleaved light also that and its wide averages. */
export class InterleavedRays implements Feature {
  /** They are worth a dispatch where only the shadows are traced besides. */
  static create({ device, plan, bounce, occlusion }: FeatureSetup) {
    const alone = plan.interleavedAO && occlusion;
    return !bounce && (plan.interleavedGI || alone) ? new InterleavedRays(device, plan.interleavedGI, alone) : undefined;
  }

  static shaders(view: ViewProgram): EffectShader[] {
    return [{ label: "sparse occlusion", code: sparseOcclusionWGSL(view), passes: view.interleavedGI ? passes : { occlude: passes.occlude } }];
  }

  private readonly device: GPUDevice;
  /** There is occlusion also without the light. */
  private readonly alone: boolean;
  /** Only for interleaved light. */
  readonly sky?: SkyMap;
  /** One pixel in place of the last picture. */
  private unseen?: GPUTexture;

  constructor(device: GPUDevice, light: boolean, alone: boolean) {
    this.device = device;
    this.alone = alone;
    if (light) this.sky = new SkyMap(device);
  }

  wanted() { return true; }
  /** Every frame needs the other pixels from the history. */
  allowed({ denoiser, sky }: FeatureView) { return denoiser === "temporal" && (this.alone || (!!this.sky && sky)); }

  /** The passes, and what the resolve reads of them. */
  record(view: ViewRecording, resources: Resources): Resources {
    const { graph, scene } = view, { occlude, widenRows, widenColumns } = view.kernels<typeof passes>();
    const width = Math.ceil(view.width / SPACING), height = Math.ceil(view.height / SPACING);
    const coarse = (name: string, format: GPUTextureFormat = "rgba16float") => graph.createTexture({ name, width, height, format });
    const occlusion = coarse("occlusion", "rgba32float");
    if (!view.variant.interleavedGI) {
      view.dispatch(occlude, { ...resources, occlusionOut: occlusion }, width, height);
      return { occlusionIn: occlusion };
    }
    // Still the last frame's: the camera pass comes after the rays.
    const seen = view.lastPicture ??
      (this.unseen ??= this.device.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING }));
    const environment = scene.environment!;
    const skyMap = this.sky!.record(graph, environment, view.import("environment", environment));
    const light = coarse("sparse light"), rows = coarse("sparse light by row"), wide = coarse("wide light");
    view.dispatch(occlude, { ...resources, occlusionOut: occlusion, bounceOut: light, skyMap, previousColor: graph.import("last picture", seen) }, width, height);
    view.dispatch(widenRows, { ...resources, occlusionIn: occlusion, diffuseIn: light, bounceOut: rows }, width, height);
    view.dispatch(widenColumns, { ...resources, occlusionIn: occlusion, diffuseIn: rows, bounceOut: wide }, width, height);
    return { occlusionIn: occlusion, diffuseIn: light, skyMap, wideIn: wide };
  }

  // Nothing of it outlives a frame. Its history is that of the shadows and of the diffuse light.
  rest() {}
  invalidate() {}
  lightJumped() {}
  report() {}

  dispose() {
    this.unseen?.destroy();
    this.sky?.dispose();
  }
}
