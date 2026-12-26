import { raysWGSL, shadowQuery } from "../materials/alpha.ts";
import { counterWGSL } from "../view/counters.ts";
import { cellTraces, cellWGSL, coverageWGSL } from "../tracing/coverage.ts";
import { cutoutStartWGSL, findCutoutsWGSL, requestCutoutsWGSL } from "../tracing/cutouts.ts";
import { scatterWGSL } from "../materials/fog-scattering.ts";
import { historyWGSL, separateBlendWGSL } from "./history-filter.ts";
import { pixelsWGSL } from "../view/pixels.ts";
import { lightUse } from "../view/receiver.ts";
import { tally, tallyReceiver } from "../view/sampling.ts";
import { maskChannelWGSL } from "../view/shadow-channels.ts";
import { ANY_SURFACE, RAY_START } from "../scene/sections.ts";
import { shadowMaskLayers } from "../view/view.ts";
import type { ViewProgram } from "../view/program.ts";

// The shadows of the traced lights. This is a visibility, not a second lighting model: Three.js still evaluates the
// material. Every light has a channel of the mask, and so has the occlusion of the indirect light, so that the resolve and
// the history filter four of them at once.

/** Whether a light can reach a point, with a guard band around the boundaries of its range and cone. */
export const shadowRegionWGSL = /* wgsl */ `
fn shadowRegion(lamp: Light, lightIndex: u32, distance: f32, dir: vec3f) -> bool {
  if (((params.unknownReach >> lightIndex) & 1u) != 0u) { return true; }
  if (lamp.shadow == 0.0 || all(lamp.color == vec3f(0))) { return false; }
  if (lightKind(lamp) == LOCAL_LIGHT) {
    let cone = lamp.outerCone;
    if (lamp.range > 0.0 && distance >= 1.5 * lamp.range) { return false; }
    if (cone > 0.0 && dot(dir,lamp.direction) < 2.0*cone*cone - 1.0) { return false; }
  }
  return true;
}
`;

/** Rays of the receivers leave a coarse stand-in for the surface that is drawn: shadow and occlusion rays wherever it can be
 * simplified, all others where hits are the coarser ones. */
export const leavesProxy = ({ origins, proxyTolerance = 0 }: ViewProgram) => origins && proxyTolerance > 0;

/** Where the shadow and occlusion rays of a receiver start. With a tolerance also how far they pass everything, in
 * `rayStart`. */
export const rayOriginWGSL = (moved: boolean, tolerance = 0) => moved ? /* wgsl */ `
@group(0) var shadowDelta: texture_2d<f32>;
fn rayOrigin(pixel: vec2i, size: vec2u, z: f32, pos: vec3f, normal: vec3f, bias: f32) -> vec3f {
  let origin = pos + normal * bias;
  let hidden = textureLoad(shadowDelta,pixel,0);
  if (hidden.w == 0.0 || all(hidden.xyz == vec3f(0))) { return origin; }
  // Simplification may leave a raster triangle inside its BLAS. Cross
  // only the same instance (or, for a mesh that no ray meets, whatever
  // stands for it), within one pixel footprint. An application that says
  // how far its traced geometry can be off draws clusters that are
  // themselves off by a pixel or two: both add up.
  let surface = u32(dot(abs(hidden.xyz),vec3f(1,2048,4194304)));
  let reversed = any(hidden.xyz < vec3f(0));
  ${tolerance > 0 ? `if (surface >= ${ANY_SURFACE - RAY_START.steps}u && surface < ${ANY_SURFACE}u) {
    rayStart = f32(${ANY_SURFACE}u - surface) * ${RAY_START.metres};
    return origin;
  }` : ""}
  let span = ${tolerance > 0 ? `${tolerance.toFixed(6)} + 2.0 * ` : ""}length(unproject(pixel+vec2i(0,1), size, z).xyz-pos);
  if (span <= bias) { return origin; }
  var q: ray_query;
  // Include all three shadow camera masks (1,64,128) and AO (2).
  rayQueryInitialize(&q, scene, RayDesc(1u,195u,0.0,span,origin,normal));
  rayQueryProceed(&q);
  let hit = rayQueryGetCommittedIntersection(&q);
  if (hit.kind == 0u || hit.front_face != reversed ||
    (surface != ${ANY_SURFACE}u && hit.instance_custom_data + 1u != surface)) { return origin; }
  return origin + normal * (hit.t + bias);
}
` : /* wgsl */ `
fn rayOrigin(pixel: vec2i, size: vec2u, z: f32, pos: vec3f, normal: vec3f, bias: f32) -> vec3f { return pos + normal * bias; }
`;

/** With a pass for cut-outs, the first one finds the cells behind them and the second one tests those again. */
export function shadowsWGSL(view: ViewProgram, cutouts?: "find" | "test") {
  const { colored, extraShadows, scattering, origins, occlusion, coverageRepair, counters, tinted } = view;
  const adaptive = view.sampling === "adaptive", counted = !!counters?.sampling;
  const coverage = cutouts === "find" ? "" : view.coverage;
  return /* wgsl */ `
${raysWGSL(coverage, cutouts === "find" ? findCutoutsWGSL : shadowQuery(!!coverage, tinted))}
${pixelsWGSL(view)}
${counters ? counterWGSL : ""}
${cutouts === "test" || coverageRepair ? coverageWGSL : ""}
${rayOriginWGSL(origins, view.proxyTolerance)}
${shadowRegionWGSL}
${scattering ? scatterWGSL : ""}
@group(0) var visibility: texture_storage_2d_array<rgba8unorm, write>;
const LAYERS = ${extraShadows ? shadowMaskLayers : 1}u;
${maskChannelWGSL}
${colored ? "@group(0) var chroma: texture_storage_2d_array<rgba8unorm,write>;" : ""}
${occlusion ? "@group(0) var occlusionIn: texture_2d<f32>;" : ""}

fn shadow(pos: vec3f, front: vec3f, normal: vec3f, bias: f32, lightUse: u32, lamp: Light,
    cell: vec2u, flags: u32, lightIndex: u32) -> vec3f {
  let behind = dot(normal, towardsLight(lamp, pos)) <= 0.0;
  if (behind && lightUse == ${lightUse.front}u) { return vec3f(0); }
  // The rays leave on the side of the surface that the light is on. Measure
  // from there, since the bias of a distant receiver can exceed the lamp.
  let origin = select(front, pos - normal * bias, behind);
  let toLight = towardsLight(lamp, origin);
  let lengthToLight = max(length(toLight), 1e-5);
  let dir = toLight / lengthToLight;
  if (lightUse != ${lightUse.raw}u && !shadowRegion(lamp, lightIndex, lengthToLight, dir)) { return vec3f(1); }
  let radius = lamp.radius;
  let ceiling = select(params.shadowSamples, 1u, radius == 0.0);
  let count = ${adaptive ? "shadowCount(ceiling, flags, lightIndex)" : "ceiling"};
  ${tally(counted, "shadowRays", "count")}
  ${tally(counted, "shadowLimit", "ceiling")}
  // A point light already has count == 1. Keep one call site so drivers
  // inline the candidate material program only once.
  var frame: mat3x3f;
  if (radius != 0.0) { frame = basis(dir); }
  var lit = vec3f(0);
  for (var i = 0u; i < count; i++) {
    var d = dir;
    var offset = vec2f(0);
    if (radius != 0.0) {
      offset = disk(i, count, cell, lightIndex) * radius;
      d = normalize(frame * vec3f(offset, lengthToLight));
    }
    let limit = select(params.shadowDistance, lampDistance(lengthToLight, radius, offset), lightKind(lamp) == LOCAL_LIGHT);
    lit += lightVisibility(${leavesProxy(view) ? "origin + d * rayStart,d,max(1e-4, limit - rayStart)" : "origin,d,limit"},lightCasters(lamp));
  }
  return lit / f32(count);
}

@compute @workgroup_size(8, 8)
fn ${cutouts === "test" ? "testCutouts" : "traceShadows"}(@builtin(global_invocation_id) thread: vec3u) {
  let size = textureDimensions(depth);
  ${cutouts === "test" ? cutoutStartWGSL : `${cellWGSL("visibility", view)}
  if (!${cellTraces(view, view.grid.shadow)}) { return; }`}
  let z = textureLoad(depth, pixel, 0);
  let material = receiver(pixel);
  let receives = z < 1.0 && material.w >= 0.0;
  var result: array<f32, 4u * LAYERS>;
  for (var i = 0u; i < 4u * LAYERS; i++) { result[i] = 1.0; }
  if (receives) {
    let world = unproject(pixel, size, z);
    let pos = world.xyz;
    let normal = normalize(material.xyz);
    let bias = receiverBias(world, normal, size);
    let origin = rayOrigin(pixel, size, z, pos, normal, bias);
    ${origins ? `// A material can take its shadow at another point.
    let moved = textureLoad(shadowDelta,pixel,0);
    let delta = select(moved.xyz,vec3f(0),moved.w != 0.0);` : ""}
    let flags = ${adaptive ? "u32(textureLoad(velocity,pixel,0).w)" : "0u"};
    ${tallyReceiver(counted && view.grid.shadow === view.grid.dispatch, adaptive)}
    let shadowCell = id.xy / u32(shadowStride / stride);
    let lightUse = receiverUse(pixel);
    for (var i = 0u; i < params.lightCount; i++) {
      let lamp = params.lights[i];
      let lit = shadow(${origins ? "pos + delta, origin + delta" : "pos, origin"}, normal, bias, lightUse, lamp, shadowCell,
        ${adaptive && extraShadows ? "select(flags, 0xffffffffu, i >= 3u)" : "flags"}, i);
      let rgb = mix(vec3f(1), lit, lamp.shadow);
      let energy = max(max(rgb.r,rgb.g),rgb.b);
      result[maskChannel(i)] = energy;
      ${colored ? "textureStore(chroma, id.xy, i, vec4f(rgb,energy));" : ""}
    }
    ${occlusion ? "result[3] = textureLoad(occlusionIn, id.xy, 0).r;" : ""}
  }
  ${colored ? `if (!receives) {
    for (var i = 0u; i < params.lightCount; i++) { textureStore(chroma,id.xy,i,vec4f(1)); }
  }` : ""}
  ${scattering ? `${coverageRepair ? "if (!repair) { " : ""}textureStore(scattered,pixel / shadowStride,cameraScattering(pixel,size,z));${coverageRepair ? " }" : ""}` : ""}
  for (var i = 0u; i < min(LAYERS, textureNumLayers(visibility)); i++) {
    textureStore(visibility, id.xy, i, vec4f(result[4u * i], result[4u * i + 1u], result[4u * i + 2u], result[4u * i + 3u]));
  }
  ${cutouts === "find" ? requestCutoutsWGSL : ""}
}
`;
}

/** The history of all shadows and of the occlusion with them. A channel that has gone to another lamp starts anew. */
export const shadowHistoryWGSL = (view: ViewProgram) => historyWGSL(view, {
  entry: "accumulateShadows",
  format: "rgba8unorm",
  layered: true,
  // A frame has occlusion samples in a quarter of the cells. Their spread is noise, not the bounds of the signal.
  blend: separateBlendWGSL(view.grid.shadow, "params.shadowHistory[layer]", view.interleavedAO ? "select(vec4f(0),vec4f(0,0,0,0.35),layer == 0u)" : undefined),
});
