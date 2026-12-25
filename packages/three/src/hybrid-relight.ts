import * as T from "three/webgpu";
import { LightWriter } from "./hybrid-lights.ts";
import { Light, regionCapacity, type ViewParams } from "./hybrid-view.ts";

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

// Tight world bounds for rigid motion. Fold nearby parts of a rigid
// assembly together before using a slot. Unbounded geometry only raises
// the residual test, it must not restart the whole temporal filter.
export class MotionRegions {
  private readonly items: T.Sphere[] = [];
  private readonly first = new T.Sphere();
  private readonly second = new T.Sphere();
  count = 0;
  incomplete = false;

  begin() { this.count = 0; this.incomplete = false; }

  private include(s: T.Sphere) {
    if (!(s.radius > 0) || !Number.isFinite(s.radius + s.center.length())) {
      this.incomplete = true;
      return;
    }
    for (let i=0; i<this.count; i++) {
      const other = this.items[i];
      if (other.center.distanceToSquared(s.center) < Math.max(other.radius,s.radius)**2) {
        other.union(s);
        return;
      }
    }
    if (this.count >= regionCapacity) { this.incomplete = true; return; }
    (this.items[this.count++] ??= new T.Sphere()).copy(s);
  }

  moved(g: T.BufferGeometry, from: T.Matrix4, to: T.Matrix4) {
    if (!g.boundingSphere) g.computeBoundingSphere();
    const bounds = g.boundingSphere;
    if (!bounds) { this.incomplete = true; return; }
    const old = this.first.copy(bounds).applyMatrix4(from);
    const next = this.second.copy(bounds).applyMatrix4(to);
    // Include the receiving surfaces right outside the blocker. Distant
    // cast shadows are handled by the coherent radiance test.
    old.radius *= 1.5;
    next.radius *= 1.5;
    if (old.intersectsSphere(next)) this.include(old.union(next));
    else { this.include(old); this.include(next); }
  }

  /** Transform bounding sphere directly by affine row-major 3×4 matrices. */
  moved3x4(g: T.BufferGeometry, from: Float32Array, fromOff: number, to: Float32Array, toOff: number) {
    if (!g.boundingSphere) g.computeBoundingSphere();
    const bounds = g.boundingSphere;
    if (!bounds) { this.incomplete = true; return; }
    const cx = bounds.center.x, cy = bounds.center.y, cz = bounds.center.z, r = bounds.radius * 1.5;
    const apply = (dst: T.Sphere, m: Float32Array, o: number) => {
      const m0 = m[o], m1 = m[o + 1], m2 = m[o + 2], m3 = m[o + 3];
      const m4 = m[o + 4], m5 = m[o + 5], m6 = m[o + 6], m7 = m[o + 7];
      const m8 = m[o + 8], m9 = m[o + 9], m10 = m[o + 10], m11 = m[o + 11];
      dst.center.set(m0 * cx + m1 * cy + m2 * cz + m3, m4 * cx + m5 * cy + m6 * cz + m7, m8 * cx + m9 * cy + m10 * cz + m11);
      const s0 = m0 * m0 + m4 * m4 + m8 * m8;
      const s1 = m1 * m1 + m5 * m5 + m9 * m9;
      const s2 = m2 * m2 + m6 * m6 + m10 * m10;
      dst.radius = r * Math.sqrt(Math.max(s0, s1, s2));
    };
    const old = this.first, next = this.second;
    apply(old, from, fromOff);
    apply(next, to, toOff);
    if (old.intersectsSphere(next)) this.include(old.union(next));
    else { this.include(old); this.include(next); }
  }

  /** Adds them after the regions of the lights. The number of those that had room. */
  append(params: ViewParams) {
    const first = params.regionCount;
    for (let i=0; i<this.count; i++) {
      if (params.regionCount === regionCapacity) { this.incomplete = true; break; }
      const sphere = this.items[i], at = 4*params.regionCount++;
      sphere.center.toArray(params.regions,at);
      params.regions[at+3] = -sphere.radius;
    }
    if (this.incomplete) params.lightChanged = 1;
    return params.regionCount-first;
  }
}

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
  overflow = false;
  // A snapshot of the finite, pose-dependent part of scene lighting.
  // Leave unbounded sources and environment changes to LightHistory.
  handles = finite;

  private add(params: ViewParams, light: Light, hard: boolean, margin = 0) {
    if (!visible(light)) return;
    const radius = light.range + margin;
    if (params.regionCount >= regionCapacity || !Number.isFinite(radius)) {
      this.overflow = true;
      return;
    }
    const at = 4 * params.regionCount++;
    params.regions.set(light.position, at);
    params.regions[at+3] = hard ? radius : -radius;
  }

  update(params: ViewParams, lights: readonly T.Light[], writer = this.writer, emission = false) {
    params.regionCount = 0;
    this.overflow = false;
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
      const hard = visible(now) !== visible(old) || power > 0.03 + 0.25*most ||
        move > 0.12*size || aim > 0.15 ||
        Math.abs(now.range-old.range) > 0.15*size || Math.abs(now.decay-old.decay) > 0.2 ||
        Math.abs(now.outerCone-old.outerCone) > 0.03 || Math.abs(now.innerCone-old.innerCone) > 0.03 ||
        Math.abs(now.shadow-old.shadow) > 0.12 || Math.abs(now.radius-old.radius) > 0.002 + 0.25*Math.max(now.radius,old.radius);
      if (hard || move > 0.001*size || aim > 0.003 || power > 0.02 + 0.065*most) {
        if (!visible(now)) this.add(params,old,true);
        else if (move > size * 0.25) {
          this.add(params,old,true);
          this.add(params,now,true);
        } else this.add(params,now,hard,move + size - now.range);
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
    params.lightChanged = Number(emission);
    return this.overflow;
  }
}
