import type * as THREE from "three/webgpu";
import type { DirectLight } from "../tables/lights/lights.ts";

/** The see-through materials of a draw that have sharp spots. */
interface Panes {
  draws: Map<THREE.Object3D, Set<THREE.Material>>;
  /** Those where only the pixels can tell which. */
  mapped: Set<THREE.Material>;
}

/** What the passes of the camera look up about the draws of a view: in every frame those of the picture, and in a
 * compile those of the scene that is being prepared. */
export class CameraDraws {
  /** The materials with light from the rays. */
  readonly receivers = new Map<THREE.Object3D, THREE.Material | Set<THREE.Material>>();
  readonly reflectionSurfaces = new Set<THREE.Material>();
  readonly albedoSurfaces = new Set<THREE.Material>();
  readonly panes: Panes = { draws: new Map(), mapped: new Set() };
  /** Materials whose graph can leave out a pixel. */
  discards: ReadonlySet<THREE.Material> = new Set();
  // Preserve the candidate list only for oversubscribed views. The material
  // graph sees the candidates, while the ray passes keep the selected list.
  readonly shadowCandidates: DirectLight[] = [];

  receives(object: THREE.Object3D, material: THREE.Material) {
    const selection = this.receivers.get(object);
    return selection instanceof Set ? selection.has(material) : selection === material;
  }

  /** Of everything that has light from the rays, in the picture or not. */
  materials() {
    const all = new Set<THREE.Material>();
    for (const selection of this.receivers.values()) {
      if (selection instanceof Set) selection.forEach(material => all.add(material));
      else all.add(selection);
    }
    return all;
  }

  clear() {
    this.receivers.clear();
    this.reflectionSurfaces.clear();
    this.albedoSurfaces.clear();
    this.panes.draws.clear();
    this.panes.mapped.clear();
    this.shadowCandidates.length = 0;
  }
}
