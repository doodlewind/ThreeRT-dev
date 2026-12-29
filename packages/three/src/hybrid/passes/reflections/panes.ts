import * as THREE from "three/webgpu";
import { mix } from "three/tsl";
import { normalTarget } from "../surfaces/gbuffer.ts";
import type { Resources } from "../../graph/graph.ts";
import { mutePrepassCallbacks, NormalMaterials, paneMRT } from "../surfaces/prepass.ts";
import { mapRadiance } from "../../shared/receiver.ts";
import type { DeformationPass } from "../prepare/deform.ts";
import type { CameraDraws } from "../../view/camera-draws.ts";
import type { Feature, FeatureScene, FeatureSetup } from "../../view/feature.ts";
import type { EffectShader, ViewProgram } from "../../shared/program.ts";
import type { ViewRecording } from "../../shared/recording.ts";
import { resolveThinRadiance, thinFilterWGSL } from "./thin-reflections.ts";
import type { Builder, Draw } from "../../../three-compat.ts";

/** The see-through materials of a draw that have sharp spots. */
export interface Panes {
  draws: Map<THREE.Object3D, Set<THREE.Material>>;
  /** Those where only the pixels can tell which. */
  mapped: Set<THREE.Material>;
}

const passes = {
  thinHalf: "thin reflection cells", thinHorizontal: "thin reflection horizontal",
  thinVertical: "thin reflection vertical", thinFull: "thin reflection pixels",
};

/** Reflections in glass and water. The nearest sharp surface has a depth buffer and normals of its own, and a ray. */
export class PaneReflections implements Feature {
  static readonly stays = "running";

  /** The reflections of the last picture know only the solid surfaces. */
  static create({ plan, reflections }: FeatureSetup) {
    return reflections && !plan.reuseMode ? new PaneReflections() : undefined;
  }

  // The filter makes the roughness of the glass, also without a denoiser.
  static shaders(view: ViewProgram): EffectShader[] {
    return [{ label: "pane filter", code: thinFilterWGSL(view), passes }];
  }

  private readonly radiance = new THREE.StorageTexture();
  private readonly normals = new NormalMaterials(true);
  /** Has nothing but the panes, so that a large scene is not gone through again for a few of them. */
  private readonly stage = new THREE.Scene();
  private readonly guide = normalTarget();

  constructor() {
    this.stage.matrixWorldAutoUpdate = false;
    this.radiance.type = THREE.HalfFloatType;
    this.radiance.generateMipmaps = false;
  }

  wanted({ glass }: FeatureScene) { return glass; }
  allowed() { return true; }

  /** The two textures are those that the materials always leave free. */
  reserve({ limits, outputs, textures, guides }: FeatureScene) {
    return limits.maxStorageTexturesPerShaderStage > outputs && textures.reserveGuides(guides);
  }

  resize(renderer: THREE.WebGPURenderer, width: number, height: number) {
    this.guide.setSize(width, height);
    renderer.initRenderTarget(this.guide);
  }

  /** Changes the target and the outputs of the renderer, which the caller puts back. */
  draw(renderer: THREE.WebGPURenderer, { panes: { draws, mapped }, discards }: CameraDraws, deformations: DeformationPass,
    render: (stage: THREE.Scene, draw: Draw) => void) {
    const { guide } = this;
    renderer.setMRT(paneMRT);
    renderer.setRenderTarget(guide);
    this.normals.begin(guide.layout, { reflectionSurfaces: mapped }, true);
    const draw: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
      if (!draws.get(object)?.has(material)) return;
      const position = deformations.prepass(object, material)?.position;
      const normal = this.normals.get(material, geometry, Array.isArray((object as THREE.Mesh).material),
        undefined, discards.has(material), position && { position }, object);
      const restore = mutePrepassCallbacks(object);
      try {
        const output = deformations.has(object) ? deformations.material(object, material, normal) : normal;
        renderer.renderObject(object, scene, camera, geometry, output, group, lights, clipping, id ?? "threeRT:pane");
      } finally {
        restore?.();
      }
    };
    this.stage.children = [...draws.keys()];
    try {
      render(this.stage, draw);
    } finally {
      this.stage.children = [];
      this.normals.end(() => new Set([...draws.values()].flatMap(materials => [...materials])));
    }
  }

  /** What the rays read and write. */
  record(view: ViewRecording): Resources {
    const { guide } = this, { width, height } = view;
    return {
      thinDepth: view.attachment("pane depth", guide.depthTexture!), thinGuide: view.attachment("pane normals", guide.texture),
      thinOutput: view.graph.createTexture({ name: "pane rays", width, height, format: "rgba16float" }),
    };
  }

  /** The blur goes across, then down. */
  filter(view: ViewRecording, resources: Resources) {
    const { thinHalf, thinHorizontal, thinVertical, thinFull } = view.kernels<typeof passes>();
    const { thinOutput: rays } = resources, width = Math.ceil(view.width / 2), height = Math.ceil(view.height / 2);
    const [cells, rows] = ["pane cells", "pane rows"].map(name => view.graph.createTexture({ name, width, height, format: "rgba16float" }));
    view.dispatch(thinHalf, { ...resources, thinInput: rays, thinOutput: cells }, width, height);
    view.dispatch(thinHorizontal, { ...resources, thinInput: cells, thinOutput: rows }, width, height);
    view.dispatch(thinVertical, { ...resources, thinInput: rows, thinOutput: cells }, width, height);
    this.radiance.setSize(view.width, view.height, 1);
    view.dispatch(thinFull, { ...resources, thinInput: rays, thinCells: cells, thinOutput: view.import("pane reflections", this.radiance) }, view.width, view.height);
  }

  /** Without rays there is nothing to reflect. */
  rest() {
    this.radiance.setSize(1, 1, 1);
  }

  // It has no history.
  invalidate() {}
  lightJumped() {}
  report() {}

  /** Lets a pane reflect them in the camera pass, with its own BRDF. Where there are none it keeps the environment.
   * Three skips the light in a context for transparent materials, so this exchanges what the lights and the
   * environment have gathered, before the lighting model turns it into indirect light. */
  light(builder: Builder, visible: THREE.Node<"float">) {
    const { lightingModel: model } = builder.context;
    if (!model) return;
    const { radiance } = this, { indirect } = model, ortho = builder.camera instanceof THREE.OrthographicCamera;
    model.indirect = function (b) {
      const hit = resolveThinRadiance(radiance, ortho).toVar();
      mapRadiance(b, incoming => mix(incoming, hit.rgb, hit.a).mul(visible));
      indirect.call(this, b);
    };
  }

  dispose() {
    this.radiance.dispose();
    this.guide.dispose();
    this.normals.dispose();
  }
}
