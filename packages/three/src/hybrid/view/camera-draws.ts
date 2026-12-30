import * as THREE from "three/webgpu";
import { type DrawSection, transmits } from "../scene/sections.ts";
import { reflectivePane, sharpPane, type Sky, takesAirLight } from "../shared/receiver.ts";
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
  private readonly frustum = new THREE.Frustum();
  private readonly clip = new THREE.Matrix4();

  /** A mesh has light from the rays, at least on its solid parts. `whole`: these are all of its parts. */
  receive(object: THREE.Object3D, parts: readonly (DrawSection & { traced: THREE.Material })[], whole: boolean) {
    if (whole && parts.length === 1) {
      this.receivers.set(object, parts[0].material);
      return;
    }
    const previous = this.receivers.get(object);
    const receivers = previous instanceof Set ? previous : new Set<THREE.Material>();
    for (const part of parts)
      if (!part.layer && !part.decal && !transmits(part.traced)) receivers.add(part.material);
    this.receivers.set(object, receivers);
  }

  /** It cannot have it with this material after all. */
  refuse(object: THREE.Object3D, material: THREE.Material) {
    const receivers = this.receivers.get(object);
    if (receivers instanceof Set) receivers.delete(material);
    else this.receivers.delete(object);
  }

  /** Whether the camera sees something see-through here that takes light. */
  inAir(o: THREE.Mesh, camera: THREE.Camera, sky: Sky) {
    const lit = (m: THREE.Material) => m.visible && m.opacity > 0 && takesAirLight(m, sky);
    if (Array.isArray(o.material) ? !o.material.some(lit) : !lit(o.material)) return false;
    return !o.frustumCulled || this.frustum.setFromProjectionMatrix(this.clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem, camera.reversedDepth).intersectsObject(o);
  }

  /** False: none of the parts has sharp spots. */
  addPanes(o: THREE.Mesh, parts: readonly { material: THREE.Material }[], sky: Sky) {
    const { draws, mapped } = this.panes;
    let found = false;
    for (const { material } of parts) {
      const sharp = reflectivePane(material, sky) && sharpPane(material, o);
      if (!sharp) continue;
      found = true;
      const selected = draws.get(o);
      if (selected) selected.add(material);
      else draws.set(o, new Set([material]));
      if (sharp === "some") mapped.add(material);
    }
    return found;
  }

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
