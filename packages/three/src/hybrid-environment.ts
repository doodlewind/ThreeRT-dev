import type * as T from "three/webgpu";
import type { ViewParams } from "./hybrid-view.ts";

/** Optional world-space colour profile of a single HDR environment. The
 * environment map itself can rotate without rotating this atmospheric
 * profile. All colour values are linear. No clocks or ephemerides here. */
export interface EnvironmentGradient {
  horizon: T.Color;
  falloff: number;
  forward?: T.Color;
  direction?: T.Vector3;
  exponent?: number;
}

function validColor(c?: T.Color) {
  return c?.isColor && Math.min(c.r,c.g,c.b)>=0 &&
    Number.isFinite(Math.fround(Math.max(c.r,c.g,c.b)));
}

export function writeGradient(params: ViewParams, scene: T.Scene, traced: boolean) {
  params.horizonFalloff = params.glowExponent = 0;
  const g=scene.userData.threeRTEnvironmentGradient as EnvironmentGradient | undefined;
  if (!traced || !g || !validColor(g.horizon) || !Number.isFinite(Math.fround(g.falloff)) || !(g.falloff>0)) return;
  g.horizon.toArray(params.horizonTint);
  params.horizonFalloff=g.falloff;
  const d=g.direction;
  const e=g.exponent ?? 8;
  if (!g.forward || !validColor(g.forward) || !d?.isVector3 || !(e>0) || !Number.isFinite(Math.fround(e))) return;
  const len=d.length();
  if (!Number.isFinite(len) || len<1e-9) return;
  g.forward.toArray(params.glowTint);
  params.glowExponent=e;
  params.glowDirection.set([d.x/len,d.y/len,d.z/len]);
}

export const gradientWGSL = /* wgsl */ `
fn skyMultiplier(d:vec3f) -> vec3f {
  let base = params.environmentTint;
  if (params.horizonFalloff<=0.0) { return base; }
  let sky = mix(base,params.horizonTint,exp(-abs(d.y)*params.horizonFalloff));
  if (params.glowExponent<=0.0) { return sky; }
  let angle=saturate(dot(d,params.glowDirection));
  return sky+params.glowTint*pow(angle,params.glowExponent);
}
`;
