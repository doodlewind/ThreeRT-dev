/// <reference types="@webgpu/types" />
import type { Resources } from "../graph/graph.ts";
import { SkyMap } from "../lights/environment.ts";
import type { ViewRecording } from "../view/recording.ts";

/** Pixels along the side of a square that share a ray. */
const SPACING = 4;

/** Ambient occlusion on a grid of its own, and with the interleaved light also that and its wide averages. */
export class InterleavedRays {
  private readonly device: GPUDevice;
  /** Only for interleaved light. */
  readonly sky?: SkyMap;
  /** One pixel in place of the last picture. */
  private unseen?: GPUTexture;

  constructor(device: GPUDevice, light: boolean) {
    this.device = device;
    if (light) this.sky = new SkyMap(device);
  }

  /** The passes, and what the resolve reads of them. */
  record(view: ViewRecording, resources: Resources): Resources {
    const { graph, batch, scene } = view;
    const width = Math.ceil(view.width / SPACING), height = Math.ceil(view.height / SPACING);
    const coarse = (name: string, format: GPUTextureFormat = "rgba16float") => graph.createTexture({ name, width, height, format });
    const occlusion = coarse("occlusion", "rgba32float");
    if (!view.variant.interleavedGI) {
      view.dispatch(batch.occlude!, { ...resources, occlusionOut: occlusion }, width, height);
      return { occlusionIn: occlusion };
    }
    // Still the last frame's: the camera pass comes after the rays.
    const seen = view.lastPicture ??
      (this.unseen ??= this.device.createTexture({ size: [1, 1], format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING }));
    const environment = scene.environment!;
    const skyMap = this.sky!.record(graph, environment, view.import("environment", environment));
    const light = coarse("sparse light"), rows = coarse("sparse light by row"), wide = coarse("wide light");
    view.dispatch(batch.occlude!, { ...resources, occlusionOut: occlusion, bounceOut: light, skyMap, previousColor: graph.import("last picture", seen) }, width, height);
    view.dispatch(batch.widenRows!, { ...resources, occlusionIn: occlusion, diffuseIn: light, bounceOut: rows }, width, height);
    view.dispatch(batch.widenColumns!, { ...resources, occlusionIn: occlusion, diffuseIn: rows, bounceOut: wide }, width, height);
    return { occlusionIn: occlusion, diffuseIn: light, skyMap, wideIn: wide };
  }

  dispose() {
    this.unseen?.destroy();
    this.sky?.dispose();
  }
}
