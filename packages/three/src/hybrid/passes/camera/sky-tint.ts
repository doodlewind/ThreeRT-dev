// The environment tint of the traced sky (tables/lights/environment.ts) for the camera
// pass, where Three's own image-based light still gives the gloss.
import * as THREE from "three/webgpu";
import { mix, reflectVector, uniform, vec3 } from "three/tsl";
import { gatheredRadiance } from "../../shared/receiver.ts";
import type { ViewParams } from "../../shared/view.ts";
import type { Builder } from "../../../three-compat.ts";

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

  /** Gives the environment map a material reflects this color. It adds up with ambient and hemisphere lights, which
   * have colors of their own, so this happens as the map comes in. Three makes its node anew for each material. */
  apply(builder: Builder, where?: THREE.Node<"bool"> | null) {
    for (const source of builder.context.materialLightings ?? []) {
      if (!(source instanceof THREE.EnvironmentNode)) continue;
      const { setup } = source;
      source.setup = b => {
        const lobes = gatheredRadiance(b), before = lobes.map(lobe => lobe.toVar());
        const result = setup.call(source, b);
        const sky = this.at(reflectVector), tint = (where ? where.select(sky, vec3(1)) : sky).toVar();
        lobes.forEach((lobe, i) => lobe.assign(mix(before[i]!, lobe, tint)));
        return result;
      };
    }
  }

  private at(d: THREE.Node<"vec3">) {
    const { base, horizon, forward, direction } = this;
    const sky = horizon.w.greaterThan(0).select(mix(base, horizon.xyz, d.y.abs().mul(horizon.w).negate().exp()), base);
    return vec3(sky.add(forward.xyz.mul(d.dot(direction).saturate().pow(forward.w))));
  }
}
