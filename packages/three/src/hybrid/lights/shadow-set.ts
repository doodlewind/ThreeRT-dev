// Decide which *primary* shadow maps to replace with ray queries. Every
// analytic light remains in Three's material graph and the secondary list.
// A lamp outside the image can still illuminate a visible receiver.
import * as T from "three/webgpu";
import type { DirectLight } from "./lights.ts";

const local = (l: DirectLight): l is T.PointLight | T.SpotLight =>
  l instanceof T.PointLight || l instanceof T.SpotLight;

// The mask's RGB channels accumulate over time. Further lamps only have the
// spatial filter, so these channels belong to the lamps that matter most.
export const temporalShadows = 3;

// A different traversal of the same scene must produce the same binding.
function canonical(a: DirectLight, b: DirectLight) {
  return Number(local(a)) - Number(local(b)) || a.id - b.id;
}

export class ShadowSet {
  private readonly previous = new Set<number>();
  private readonly scores = new Map<number, number>();
  private channels: number[] = [];
  private readonly eye = new T.Vector3();
  private readonly sphere = new T.Sphere();
  private readonly aim = new T.Vector3();
  private readonly frustum = new T.Frustum();
  private readonly clip = new T.Matrix4();

  private score(light: DirectLight) {
    const c = light.color;
    const power = Math.max(0, light.intensity * Math.max(c.r, c.g, c.b) * light.shadow.intensity);
    if (!power) return 0;
    if (!local(light)) return power;
    const sphere = this.sphere;
    light.getWorldPosition(sphere.center);
    const distance = sphere.center.distanceTo(this.eye);
    const range = light.distance;
    if (range > 0) {
      sphere.radius = range;
      // Bound a finite spotlight by a sphere containing its full spherical
      // sector. Test the volume, never just the projected position of a bulb.
      if (light instanceof T.SpotLight && light.angle < Math.PI * 0.5) {
        const cos = Math.cos(light.angle);
        const offset = light.angle <= Math.PI / 4 ? range / (2 * cos) : range * cos;
        const direction = light.target.getWorldPosition(this.aim).sub(sphere.center);
        if (direction.lengthSq() > 0) {
          sphere.center.addScaledVector(direction.normalize(), offset);
          sphere.radius = light.angle <= Math.PI / 4 ? offset : range * Math.sin(light.angle);
        }
      }
      if (!this.frustum.intersectsSphere(sphere)) return 0;
    }
    // Estimate energy near the viewer. A finite light can't cover more
    // than its solid angle, even when its authored intensity is enormous.
    const reach = range > 0 ? Math.min(1, range / Math.max(0.01, distance)) : 1;
    return power * reach * reach / Math.max(1, Math.pow(distance * 0.5, light.decay));
  }

  // Sort by importance where the count exceeds the temporal channels. The
  // caller clears `ranked` when a new order would rebuild materials.
  select(lights: DirectLight[], camera: T.Camera, budget: number, preview = false, ranked = false) {
    ranked &&= Math.min(lights.length, budget) > temporalShadows;
    if (ranked || lights.length > budget) {
      camera.getWorldPosition(this.eye);
      this.clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this.frustum.setFromProjectionMatrix(this.clip, camera.coordinateSystem, camera.reversedDepth);
      const scores = this.scores;
      scores.clear();
      for (const light of lights) {
        // A small hysteresis band prevents swapping similarly important lamps
        // at every subpixel camera jitter. A zero score never keeps a slot.
        scores.set(light.id, this.score(light) * (this.previous.has(light.id) ? 1.16 : 1));
      }
      if (lights.length > budget) {
        lights.sort((a,b) => scores.get(b.id)! - scores.get(a.id)! || canonical(a,b));
        lights.length = budget;
      }
    }
    if (lights.length > 1) lights.sort(canonical);
    if (ranked) this.assignChannels(lights);
    if (!preview) {
      this.channels = lights.slice(0, temporalShadows).map(light => light.id);
      this.previous.clear();
      for (const light of lights) this.previous.add(light.id);
    }
  }

  // A lamp that stays important keeps its channel and its history. Changing
  // hands costs a few noisy frames, so a challenger must be clearly stronger.
  private assignChannels(lights: DirectLight[]) {
    const { channels, scores } = this;
    const held = (light: DirectLight) => channels.includes(light.id);
    const weight = (light: DirectLight) => scores.get(light.id)! * (held(light) ? 1.5 : 1);
    const best = lights.slice()
      .sort((a,b) => weight(b) - weight(a) || Number(held(b)) - Number(held(a)) || canonical(a,b))
      .slice(0, temporalShadows);
    const fresh = lights.filter(light => best.includes(light) && !held(light));
    const first = Array.from({ length: temporalShadows }, (_,i) =>
      best.find(light => light.id === channels[i]) ?? fresh.shift()!);
    lights.splice(0, lights.length, ...first, ...lights.filter(light => !best.includes(light)));
  }
}
