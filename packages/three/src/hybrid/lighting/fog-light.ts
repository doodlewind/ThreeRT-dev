import * as THREE from "three/webgpu";
import { compositeFog, fogResolve } from "../materials/fog-scattering.ts";
import type { Resources } from "../graph/graph.ts";
import type { ViewRecording } from "../view/recording.ts";

/** The light that fog turns towards the camera, on the grid of the shadow rays. */
export class FogLight {
  private readonly texture = new THREE.StorageTexture();

  constructor() {
    this.texture.type = THREE.HalfFloatType;
    this.texture.generateMipmaps = false;
  }

  /** What the rays write. */
  record(view: ViewRecording): Resources {
    this.texture.setSize(view.stats.shadowRayWidth, view.stats.shadowRayHeight, 1);
    return { scattered: view.import("fog light", this.texture) };
  }

  /** Adds it to a color of the camera pass. */
  composite(color: THREE.Node<"vec4">, material: THREE.Material, half: boolean, ortho: boolean) {
    return compositeFog(color, fogResolve(this.texture, half, ortho), material);
  }

  dispose() {
    this.texture.dispose();
  }
}
