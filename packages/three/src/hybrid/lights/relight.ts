import * as T from "three/webgpu";
import { LightWriter } from "./lights.ts";
import { Light } from "../view/light.ts";
import { regionCapacity, type ViewParams } from "../view/view.ts";

// The previous frame's region matters as much as the new one when a lamp
// moves away. Overflow is conservative: a full cut, never a dropped lamp.
type Finite = T.PointLight | T.SpotLight;
const finite = (l: T.Light): l is Finite =>
  (l instanceof T.PointLight || l instanceof T.SpotLight) && l.distance > 0 && Number.isFinite(l.distance);

export const regionWGSL = /* wgsl */ `
// Hard events (signalled by a positive radius) invalidate the local
// history. For continuous motion keep a short tail instead of resampling
// the whole headlight cone from scratch every frame.
fn localAge(pos: vec3f, age: u32) -> u32 {
  var result = age;
  for (var i = 0u; i < params.regionCount; i++) {
    let r = params.regions[i];
    let d = pos-r.xyz;
    if (dot(d,d) <= r.w*r.w) {
      if (r.w > 0.0) { return 1u; }
      result = min(result,4u);
    }
  }
  return result;
}
`;

type State = { frame: number; light: Light };
function peak({ color }: Light) {
  return Math.max(color[0],color[1],color[2]);
}
function visible(light: Light) {
  return peak(light) > 0.005;
}
function length(a: Float32Array, b: Float32Array) {
  return Math.hypot(a[0]-b[0], a[1]-b[1], a[2]-b[2]);
}

export class LightRegions {
  private readonly lights = new Map<number,State>();
  private readonly scratch = Light.create();
  private readonly writer = new LightWriter();
  private frame = 0;
  private crowded = false;
  overflow = false;
  // A snapshot of the finite, pose-dependent part of scene lighting.
  // Leave unbounded sources and environment changes to LightHistory.
  handles = finite;

  private add(params: ViewParams, light: Light, hard: boolean, reach = light.range, move = 0, aim = 0) {
    if (!visible(light)) return;
    // A narrow spotlight lights a cone. The sphere through its tip and its
    // rim is much smaller than the one round the lamp.
    const cone = light.outerCone > 0.5, half = cone ? reach / (2 * light.outerCone) : reach;
    const radius = half + move + (cone ? aim * reach : 0);
    if (!Number.isFinite(radius)) { this.overflow = true; return; }
    let slot = params.regionCount;
    if (slot >= regionCapacity) {
      // Many lamps that fade together, like those of a street at dusk, must
      // not restart the view in each frame. What changes softly gives way to
      // what changes at once, and is left to the test of the image itself.
      this.crowded = true;
      if (!hard) return;
      for (slot = 0; slot < regionCapacity; slot++) if (params.regions[4 * slot + 3] < 0) break;
      if (slot >= regionCapacity) { this.overflow = true; return; }
    } else params.regionCount++;
    for (let k = 0; k < 3; k++) params.regions[4 * slot + k] = light.position[k] - (cone ? light.direction[k] * half : 0);
    params.regions[4 * slot + 3] = hard ? radius : -radius;
  }

  update(params: ViewParams, lights: readonly T.Light[], writer = this.writer, emission = false) {
    params.regionCount = 0;
    this.overflow = this.crowded = false;
    this.frame++;
    const now = this.scratch;
    for (const lamp of lights) {
      if (!finite(lamp)) continue;
      writer.write(lamp,now);
      const state = this.lights.get(lamp.id);
      if (!state) {
        this.lights.set(lamp.id,{ frame:this.frame, light:Light.copy(now) });
        this.add(params,now,true);
        continue;
      }
      const old = state.light;
      state.frame = this.frame;
      const move = length(now.position,old.position);
      const size = Math.max(now.range,old.range);
      const aim = length(now.direction,old.direction);
      const power = length(now.color,old.color);
      const most = Math.max(peak(now),peak(old));
      // A lamp may come up out of the dark, and move there, without anybody noticing.
      const hard = most > 0.03 && (visible(now) !== visible(old) || power > 0.03 + 0.25*most ||
        move > 0.12*size || aim > 0.15 ||
        Math.abs(now.range-old.range) > 0.15*size || Math.abs(now.decay-old.decay) > 0.2 ||
        Math.abs(now.outerCone-old.outerCone) > 0.03 || Math.abs(now.innerCone-old.innerCone) > 0.03 ||
        Math.abs(now.shadow-old.shadow) > 0.12 || Math.abs(now.radius-old.radius) > 0.002 + 0.25*Math.max(now.radius,old.radius));
      if (hard || move > 0.001*size || aim > 0.003 || power > 0.02 + 0.065*most) {
        // One of many small lights: what it changes slowly is left to the filter's usual clamp.
        if (!hard && lamp.userData.threeRTGradual) { Light.set(old,now); continue; }
        if (!visible(now)) this.add(params,old,true);
        else if (move > size * 0.25) {
          this.add(params,old,true);
          this.add(params,now,true);
        } else this.add(params,now,hard,size,move,aim);
      }
      Light.set(old,now);
    }
    for (const [id, state] of this.lights) {
      if (state.frame === this.frame) continue;
      this.add(params,state.light,true);
      this.lights.delete(id);
    }
    // Emission can affect a distant mirror. Reject old radiance where
    // coherent image-space changes are observed, not at every pixel.
    params.lightChanged = Number(emission || this.crowded);
    return this.overflow;
  }
}
