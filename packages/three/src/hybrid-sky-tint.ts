// The environment tint of the traced sky (hybrid-environment.ts) for the camera
// pass, where Three's own image-based light still gives the gloss.
import * as THREE from "three/webgpu";
import { mix, uniform, vec3 } from "three/tsl";
import type { ViewParams } from "./hybrid-view.ts";

export class SkyTint {
  private readonly base = uniform(new THREE.Vector3(1, 1, 1)).setGroup(THREE.TSL.renderGroup);
  private readonly horizon = uniform(new THREE.Vector4()).setGroup(THREE.TSL.renderGroup);
  private readonly forward = uniform(new THREE.Vector4(0, 0, 0, 1)).setGroup(THREE.TSL.renderGroup);
  private readonly direction = uniform(new THREE.Vector3(0, 1, 0)).setGroup(THREE.TSL.renderGroup);

  /** From the parameters the rays use. */
  update(params: ViewParams) {
    const { environmentTint, horizonTint: [r, g, b], glowTint, glowExponent } = params;
    this.base.value.fromArray(environmentTint);
    this.horizon.value.set(r, g, b, params.horizonFalloff);
    // No glow: any exponent of a black tint.
    if (glowExponent > 0) this.forward.value.set(glowTint[0], glowTint[1], glowTint[2], glowExponent);
    else this.forward.value.set(0, 0, 0, 1);
    this.direction.value.fromArray(params.glowDirection);
  }

  at(d: THREE.Node<"vec3">) {
    const { base, horizon, forward, direction } = this;
    const sky = horizon.w.greaterThan(0).select(mix(base, horizon.xyz, d.y.abs().mul(horizon.w).negate().exp()), base);
    return vec3(sky.add(forward.xyz.mul(d.dot(direction).saturate().pow(forward.w))));
  }
}
