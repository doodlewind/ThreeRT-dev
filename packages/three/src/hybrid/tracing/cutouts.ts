// Shadow rays that can meet a cut-out surface have to run its material for each
// candidate hit. The code for that makes the whole dispatch slow on a mobile
// GPU, five times on an Adreno 740, even for rays that never meet one. Trace the
// solid surfaces with the fixed-function test alone and note the ray cells where
// a cut-out is in the way of the light. A second, indirect dispatch with the full
// test then writes those again.
import { lampDistanceWGSL } from "../materials/alpha.ts";
import { coverageWGSL } from "./coverage.ts";

/** An instance with cut-out casters, in a scene traced without indirect light: there the bit is free. */
export const cutoutMask = 16;

export const findCutoutsWGSL = /* wgsl */ `
${lampDistanceWGSL}
${coverageWGSL}
var<private> cutoutMet: bool;
fn lightVisibility(origin: vec3f, direction: vec3f, distance: f32, casterMask: u32) -> vec3f {
  var query: ray_query;
  // Terminate on the first hit, skip what is not opaque.
  rayQueryInitialize(&query, scene, RayDesc(0x84u, casterMask, 0.0, distance, origin, direction));
  rayQueryProceed(&query);
  if (rayQueryGetCommittedIntersection(&query).kind != 0u) { return vec3f(0); }
  // Any triangle of a cut-out, whether there is something of it at the hit or not.
  var other: ray_query;
  rayQueryInitialize(&other, scene, RayDesc(5u, ${cutoutMask}u, 0.0, distance, origin, direction));
  rayQueryProceed(&other);
  cutoutMet = cutoutMet || rayQueryGetCommittedIntersection(&other).kind != 0u;
  return vec3f(1);
}
`;

export const requestCutoutsWGSL = "if (cutoutMet) { requestCoverage(vec2i(id.xy), textureDimensions(visibility)); }";

export const cutoutStartWGSL = /* wgsl */ `
  let index = coverageIndex(thread);
  if (index >= min(atomicLoad(&coverageList.count), arrayLength(&coverageList.pixels))) { return; }
  let cell = coverageList.pixels[index];
  let width = textureDimensions(visibility).x;
  let id = vec3u(cell % width, cell / width, 0u);
  let pixel = sourcePixel(vec2i(id.xy), size);`;
