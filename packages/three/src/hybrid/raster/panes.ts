import * as THREE from "three/webgpu";
import { mix } from "three/tsl";
import { normalTarget } from "../view/gbuffer.ts";
import type { Resources } from "../graph/graph.ts";
import { mutePrepassCallbacks, NormalMaterials, paneMRT } from "./prepass.ts";
import { mapRadiance } from "../view/receiver.ts";
import type { DeformationPass } from "../scene/deform.ts";
import type { ViewRecording } from "../view/recording.ts";
import { resolveThinRadiance } from "../lighting/thin-reflections.ts";
import type { Builder, Draw } from "../../three-compat.ts";

/** The see-through materials of a draw that have sharp spots. */
export interface Panes {
  draws: Map<THREE.Object3D, Set<THREE.Material>>;
  /** Those where only the pixels can tell which. */
  mapped: Set<THREE.Material>;
}

/** Reflections in glass and water. The nearest sharp surface has a depth buffer and normals of its own, and a ray. */
export class PaneReflections {
  private readonly radiance = new THREE.StorageTexture();
  private readonly normals = new NormalMaterials(true);
  /** Has nothing but the panes, so that a large scene is not gone through again for a few of them. */
  private readonly stage = new THREE.Scene();
  private guide?: ReturnType<typeof normalTarget>;
  /** There was glass before. Its programs stay, and it can come and go without compiling again. */
  used = false;

  constructor() {
    this.stage.matrixWorldAutoUpdate = false;
    this.radiance.type = THREE.HalfFloatType;
    this.radiance.generateMipmaps = false;
  }

  /** Changes the target and the outputs of the renderer, which the caller puts back. */
  draw(renderer: THREE.WebGPURenderer, camera: THREE.Camera, width: number, height: number, { draws, mapped }: Panes,
    discards: ReadonlySet<THREE.Material>, deformations: DeformationPass) {
    const guide = this.guide ??= normalTarget();
    guide.setSize(width, height);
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
    renderer.setRenderObjectFunction(draw);
    this.stage.children = [...draws.keys()];
    try {
      renderer.render(this.stage, camera);
    } finally {
      this.stage.children = [];
      this.normals.end();
    }
  }

  /** What the rays read and write. */
  record(view: ViewRecording): Resources {
    const { reflectionRayWidth, reflectionRayHeight } = view.stats, guide = this.guide!;
    this.radiance.setSize(reflectionRayWidth, reflectionRayHeight, 1);
    return {
      thinDepth: view.attachment("pane depth", guide.depthTexture!), thinGuide: view.attachment("pane normals", guide.texture),
      thinOutput: view.import("pane reflections", this.radiance),
    };
  }

  /** Across, then down. */
  filter(view: ViewRecording, resources: Resources) {
    const { thinHorizontal, thinVertical } = view.batch;
    if (!thinHorizontal || !thinVertical) return;
    const { reflectionRayWidth: width, reflectionRayHeight: height } = view.stats, { thinOutput } = resources;
    const rows = view.graph.createTexture({ name: "pane reflections by row", width, height, format: "rgba16float" });
    view.dispatch(thinHorizontal, { ...resources, thinInput: thinOutput, thinOutput: rows }, width, height);
    view.dispatch(thinVertical, { ...resources, thinInput: rows }, width, height);
  }

  /** Without rays there is nothing to reflect. */
  clear() {
    this.radiance.setSize(1, 1, 1);
  }

  /** Lets a pane reflect them in the camera pass, with its own BRDF. Where there are none it keeps the environment.
   * Three skips the light in a context for transparent materials, so this exchanges what the lights and the
   * environment have gathered, before the lighting model turns it into indirect light. */
  light(builder: Builder, half: boolean, visible: THREE.Node<"float">) {
    const { lightingModel: model } = builder.context;
    if (!model) return;
    const { radiance } = this, { indirect } = model, ortho = builder.camera instanceof THREE.OrthographicCamera;
    model.indirect = function (b) {
      const hit = resolveThinRadiance(radiance, half, ortho).toVar();
      mapRadiance(b, incoming => mix(incoming, hit.rgb, hit.a).mul(visible));
      indirect.call(this, b);
    };
  }

  dispose() {
    this.radiance.dispose();
    this.guide?.dispose();
    this.normals.dispose();
  }
}
