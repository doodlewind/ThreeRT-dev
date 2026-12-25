import * as THREE from "three/webgpu";
import { vec4 } from "three/tsl";
import { normalTarget } from "./hybrid-gbuffer.ts";
import type { Resources } from "./hybrid-graph.ts";
import { mutePrepassCallbacks, NormalMaterials, paneMRT } from "./hybrid-prepass.ts";
import { reflectionResponse } from "./hybrid-receiver.ts";
import type { ViewRecording } from "./hybrid-recording.ts";
import { resolveThinRadiance } from "./hybrid-thin-reflections.ts";
import type { Draw } from "./three-compat.ts";

/** Reflections in thin glass. The nearest pane has a depth buffer and normals of its own, and a ray for its gloss. */
export class PaneReflections {
  private readonly radiance = new THREE.StorageTexture();
  private readonly normals = new NormalMaterials(true);
  private guide?: ReturnType<typeof normalTarget>;
  /** Whether a draw is a pane. */
  readonly accepts: (object: THREE.Object3D, material: THREE.Material) => boolean;

  constructor(accepts: PaneReflections["accepts"]) {
    this.accepts = accepts;
    this.radiance.type = THREE.HalfFloatType;
    this.radiance.generateMipmaps = false;
  }

  /** Changes the target and the outputs of the renderer, which the caller puts back. */
  draw(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera, width: number, height: number, discards: ReadonlySet<THREE.Material>) {
    const guide = this.guide ??= normalTarget();
    guide.setSize(width, height);
    renderer.setMRT(paneMRT);
    renderer.setRenderTarget(guide);
    this.normals.begin(guide.layout, undefined, true);
    const draw: Draw = (object, scene, camera, geometry, material, group, lights, clipping, id) => {
      if (!this.accepts(object, material)) return;
      const normal = this.normals.get(material, geometry, Array.isArray((object as THREE.Mesh).material),
        undefined, discards.has(material), undefined, object);
      const restore = mutePrepassCallbacks(object);
      try {
        renderer.renderObject(object, scene, camera, geometry, normal, group, lights, clipping, id ?? "threeRT:pane");
      } finally {
        restore?.();
      }
    };
    renderer.setRenderObjectFunction(draw);
    try {
      renderer.render(scene, camera);
    } finally {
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

  /** Adds them to the color of a pane in the camera pass. */
  composite(color: THREE.Node<"vec4">, material: THREE.Material, half: boolean, ortho: boolean, visible: THREE.Node<"float">) {
    const hit = resolveThinRadiance(this.radiance, half, ortho, visible);
    return vec4(color.rgb.add(hit.rgb.mul(hit.a, reflectionResponse(material as THREE.MeshStandardMaterial))).max(0), color.a);
  }

  dispose() {
    this.radiance.dispose();
    this.guide?.dispose();
    this.normals.dispose();
  }
}
