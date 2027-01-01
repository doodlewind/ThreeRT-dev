// The lights of a scene as a frame finds them, and which of them have their shadows from rays.
import type * as THREE from "three/webgpu";
import { shadowLightCapacity, type ViewParams } from "../../shared/view.ts";
import type { BounceMaterials } from "../bounce.ts";
import { castsShadow, type DirectLight, isDirectLight, isDistant, sunOf, turnProjection } from "./lights.ts";
import { ShadowSet } from "./shadow-set.ts";

export interface LightInput {
  shadows: boolean;
  bounce: boolean;
  /** So many lights with a shadow need no slots at the pixels. */
  fixedLights: number;
}

export class SceneLights {
  /** What the parameters of the view have as their sun. */
  sun?: DirectLight;
  /** Those in the light of a prepared scene. */
  still: readonly THREE.PointLight[] = [];
  private brightest?: DirectLight;
  private readonly selection = new ShadowSet();
  private readonly input: Readonly<LightInput>;

  constructor(input: Readonly<LightInput>) {
    this.input = input;
  }

  begin() { this.brightest = undefined; }

  /** Puts a light whose shadows rays can find among `lights`. */
  see(o: THREE.Object3D, lights: DirectLight[]) {
    if ((o as { isStillAir?: boolean }).isStillAir) this.still = (o as unknown as { lamps: THREE.PointLight[] }).lamps;
    if (!isDirectLight(o)) return;
    if ((this.input.shadows || this.input.bounce) && castsShadow(o)) lights.push(o);
    if (isDistant(o)) this.brightest = sunOf(this.brightest, o);
  }

  /** Once all are known. `routed`: a uniform selects the layers of the shadows. */
  finish(lights: DirectLight[], candidates: DirectLight[], camera: THREE.Camera, hits: BounceMaterials, params: ViewParams, preview: boolean,
      routed?: boolean) {
    const { shadows, fixedLights } = this.input, { brightest: sun } = this;
    if (shadows && !preview) for (const light of lights) turnProjection(light, camera);
    // Lamps can trade places where a uniform selects them. With few lights each has a place of its own in the material.
    const free = !!(shadows && routed && lights.length > fixedLights);
    if (shadows && (free || lights.length > shadowLightCapacity)) {
      for (const light of lights) candidates.push(light);
      candidates.sort((a, b) => a.id - b.id);
    }
    this.selection.select(lights, camera, shadowLightCapacity, preview, free);
    // Defer registration until the selected set is stable. Geometry masks
    // are assigned later at submission, including off-camera proxies.
    for (const [i,light] of lights.entries()) hits.writeLight(light, params.lights[i]);
    if (sun) hits.writeLight(sun, params.sun);
    else params.sun.color.fill(0);
    if (!preview) this.sun = sun;
    if (this.input.bounce) hits.finishLights(camera);
  }
}
