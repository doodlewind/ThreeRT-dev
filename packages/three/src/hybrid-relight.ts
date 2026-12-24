import * as T from "three/webgpu";
import { LightWriter } from "./hybrid-lights.ts";

// The previous frame's region matters as much as the new one when a lamp
// moves away. Overflow is conservative: a full cut, never a dropped lamp.
export const regionStart = 152;
export const regionCapacity = 16;
export const historyControl = regionStart + 4 + 4 * regionCapacity;
export const gainStart = historyControl + 4;
export const regionFloats = gainStart + 4 - regionStart;
export const regionFields = /* wgsl */ `
  relight: vec4f, // regions, any light moved, display exposure, moving regions
  regions: array<vec4f,${regionCapacity}>,
  historyValid: vec4f, // xyz = history weight limit per shadow channel, w = previous view transform
  gain: vec4u, // the texel of an exposure meter, in half floats
`;

type Finite = T.PointLight | T.SpotLight;
const finite = (l: T.Light): l is Finite =>
  (l instanceof T.PointLight || l instanceof T.SpotLight) && l.distance > 0 && Number.isFinite(l.distance);

export const regionWGSL = /* wgsl */ `
// Hard events (signalled by a positive radius) invalidate the local
// history. For continuous motion keep a short tail instead of resampling
// the whole headlight cone from scratch every frame.
fn localAge(pos: vec3f, age: u32) -> u32 {
  var result = age;
  for (var i = 0u; i < u32(params.relight.x); i++) {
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

  append(params: Float32Array, offset: number) {
    let size = offset;
    for (let i=0; i<this.count; i++) {
      if (size === regionCapacity) { this.incomplete = true; break; }
      const at = regionStart + 4 + 4*size++;
      const sphere = this.items[i];
      sphere.center.toArray(params,at);
      params[at+3] = -sphere.radius;
    }
    params[regionStart] = size;
    params[regionStart+3] = size-offset;
    if (this.incomplete) params[regionStart+1] = 1;
  }
}

type State = { frame: number; row: Float32Array };
function visible(row: Float32Array) {
  return Math.max(row[4],row[5],row[6]) > 0.005;
}
function length(a: Float32Array, b: Float32Array, i: number) {
  return Math.hypot(a[i]-b[i], a[i+1]-b[i+1], a[i+2]-b[i+2]);
}

export class LightRegions {
  private readonly lights = new Map<number,State>();
  private readonly scratch = new Float32Array(16);
  private readonly writer = new LightWriter();
  private frame = 0;
  private count = 0;
  overflow = false;
  // A snapshot of the finite, pose-dependent part of scene lighting.
  // Leave unbounded sources and environment changes to LightHistory.
  handles = finite;

  private add(params: Float32Array, row: Float32Array, hard: boolean, margin = 0) {
    if (!visible(row)) return;
    const radius = row[8] + margin;
    if (this.count >= regionCapacity || !Number.isFinite(radius)) {
      this.overflow = true;
      return;
    }
    const i = regionStart + 4 + 4 * this.count++;
    params[i] = row[0]; params[i+1] = row[1]; params[i+2] = row[2];
    params[i+3] = hard ? radius : -radius;
  }

  update(params: Float32Array, lights: readonly T.Light[], writer = this.writer, emission = false) {
    this.count = 0;
    this.overflow = false;
    this.frame++;
    const row = this.scratch;
    for (const lamp of lights) {
      if (!finite(lamp)) continue;
      row.fill(0);
      row[15] = writer.write(lamp,row,0,4,8,12);
      const state = this.lights.get(lamp.id);
      if (!state) {
        this.lights.set(lamp.id,{ frame:this.frame, row:row.slice() });
        this.add(params,row,true);
        continue;
      }
      const old = state.row;
      state.frame = this.frame;
      const move = length(row,old,0);
      const size = Math.max(row[8],old[8]);
      const aim = length(row,old,12);
      const power = length(row,old,4);
      const peak = Math.max(row[4],row[5],row[6],old[4],old[5],old[6]);
      const hard = visible(row) !== visible(old) || power > 0.03 + 0.25*peak ||
        move > 0.12*size || aim > 0.15 ||
        Math.abs(row[8]-old[8]) > 0.15*size || Math.abs(row[9]-old[9]) > 0.2 ||
        Math.abs(row[10]-old[10]) > 0.03 || Math.abs(row[11]-old[11]) > 0.03 ||
        Math.abs(row[7]-old[7]) > 0.12 || Math.abs(row[15]-old[15]) > 0.002 + 0.25*Math.max(row[15],old[15]);
      if (hard || move > 0.001*size || aim > 0.003 || power > 0.02 + 0.065*peak) {
        if (!visible(row)) this.add(params,old,true);
        else if (move > size * 0.25) {
          this.add(params,old,true);
          this.add(params,row,true);
        } else this.add(params,row,hard,move + size - row[8]);
      }
      old.set(row);
    }
    for (const [id, state] of this.lights) {
      if (state.frame === this.frame) continue;
      this.add(params,state.row,true);
      this.lights.delete(id);
    }
    params[regionStart] = this.count;
    // Emission can affect a distant mirror. Reject old radiance where
    // coherent image-space changes are observed, not at every pixel.
    params[regionStart+1] = emission ? 1 : 0;
    return this.overflow;
  }
}
