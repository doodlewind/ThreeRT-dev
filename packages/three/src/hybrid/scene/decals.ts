import * as THREE from "three/webgpu";

/** Set on Mesh.userData.threeRTDecal or Material.userData.threeRTDecal.
 * Projection depth is measured on each side of a world-space receiver. */
export interface HybridDecal {
  depth?: number;
  minNormalDot?: number;
  order?: number;
}
export type Decal = Required<HybridDecal>;

export function decalSettings(object: THREE.Mesh, material: THREE.Material): Decal | undefined {
  const value = object.userData.threeRTDecal ?? material.userData.threeRTDecal;
  if (!value) return;
  const d: HybridDecal = value === true ? {} : value;
  const depth = d.depth ?? 0.02;
  const order = d.order ?? object.renderOrder;
  const minNormalDot = d.minNormalDot ?? 0.5;
  if (!(Number.isFinite(depth) && depth > 0 && Number.isFinite(order) &&
      minNormalDot >= 0 && minNormalDot <= 1)) throw new RangeError("Invalid threeRTDecal depth, order or minNormalDot");
  return { depth, order, minNormalDot };
}
