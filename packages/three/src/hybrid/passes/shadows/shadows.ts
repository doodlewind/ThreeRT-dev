import { raysWGSL, shadowQuery } from "../hits/alpha.ts";
import { counterWGSL } from "../../shared/counters.ts";
import { cutoutCellsWGSL, cutoutStartWGSL, findCutoutsWGSL, requestCutoutsWGSL } from "../hits/cutouts.ts";
import { historyCoordinates } from "../history/history.ts";
import { neighbourhoodWGSL, separateBlendWGSL } from "../history/history-filter.ts";
import { cellTraces, cellWGSL, pixelsWGSL } from "../../shared/pixels.ts";
import { lightUse } from "../../shared/receiver.ts";
import { tally, tallyReceiver } from "../../shared/sampling.ts";
import { slotsWGSL } from "../../shared/shadow-channels.ts";
import { ANY_SURFACE, RAY_START } from "../../scene/sections.ts";
import type { ViewProgram } from "../../shared/program.ts";

// The shadows of the traced lights. This is a visibility, not a second lighting model: Three.js still evaluates the
// material. At every pixel each light that reaches it has a channel of the mask (shared/shadow-channels.ts), and so has the
// occlusion of the indirect light, so that the resolve and the history filter four of them at once.

/** Whether a light can reach a point, with a guard band around the boundaries of its range and cone. */
export const shadowRegionWGSL = /* wgsl */ `
const SHADOW_GUARD = 1.5;
fn shadowRegion(lamp: Light, distance: f32, dir: vec3f) -> bool {
  if (unknownReach(lamp)) { return true; }
  if (lamp.shadow == 0.0 || all(lamp.color == vec3f(0))) { return false; }
  if (lightKind(lamp) == LOCAL_LIGHT) {
    let cone = lamp.outerCone;
    if (lamp.range > 0.0 && distance >= SHADOW_GUARD * lamp.range) { return false; }
    if (cone > 0.0 && dot(dir,lamp.direction) < 2.0*cone*cone - 1.0) { return false; }
  }
  return true;
}
`;

/** Rays of the receivers leave a coarse stand-in for the surface that is drawn: shadow and occlusion rays wherever it can be
 * simplified, all others where hits are the coarser ones. */
export const leavesProxy = ({ proxyTolerance = 0, closedProxies, origins }: ViewProgram) => proxyTolerance > 0 && (!closedProxies || origins);
/** Closed ones are left without looking for the way out: the ray passes the backs. */
const passesBacks = ({ proxyTolerance = 0, closedProxies, origins }: ViewProgram) => proxyTolerance > 0 && !!closedProxies && !origins;
/** Then some pixels may also say how far their rays pass everything, in `rayStart`. */
export const startsLate = (view: ViewProgram) => view.origins && leavesProxy(view);
/** Stand-ins that lie over each other, such as a lid and its frame, are left one by one. */
const LAYERS_LEFT = 3;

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
` : tolerance > 0 ? /* wgsl */ `
// No pixel says what it is of. But whoever meets a back first when he leaves a surface is inside of something, and as
// close to the outside as this that is the stand-in for the surface.
fn outside(from_: vec3f, normal: vec3f, bias: f32) -> vec3f {
  var origin = from_;
  var left = ${tolerance.toFixed(6)};
  for (var i = 0u; i < ${LAYERS_LEFT}u && left > 0.0; i++) {
    var q: ray_query;
    rayQueryInitialize(&q, scene, RayDesc(1u,195u,0.0,left,origin,normal));
    rayQueryProceed(&q);
    let hit = rayQueryGetCommittedIntersection(&q);
    if (hit.kind == 0u || hit.front_face) { break; }
    origin += normal * (hit.t + bias);
    left -= hit.t + bias;
  }
  return origin;
}
fn rayOrigin(pixel: vec2i, size: vec2u, z: f32, pos: vec3f, normal: vec3f, bias: f32) -> vec3f { return outside(pos + normal * bias, normal, bias); }
` : /* wgsl */ `
fn rayOrigin(pixel: vec2i, size: vec2u, z: f32, pos: vec3f, normal: vec3f, bias: f32) -> vec3f { return pos + normal * bias; }
`;

/** With a pass for cut-outs, the first one finds the cells behind them and the second one tests those again. */
export function shadowsWGSL(view: ViewProgram, cutouts?: "find" | "test") {
  const { colored, lightSlots, origins, occlusion, counters, shadowTint } = view;
  const adaptive = view.sampling === "adaptive", counted = !!counters?.sampling;
  // The way out is looked for once in a pixel, and only if there is a light that it faces.
  const tries = !origins && leavesProxy(view), sides = passesBacks(view) ? "DRAWN_SIDES" : undefined;
  const coverage = cutouts === "find" ? "" : view.coverage;
  return /* wgsl */ `
${raysWGSL(coverage, cutouts === "find" ? findCutoutsWGSL(sides) : shadowQuery(!!coverage, shadowTint, sides))}
${pixelsWGSL(view)}
${counters ? counterWGSL : ""}
${cutouts === "test" ? cutoutCellsWGSL : ""}
${rayOriginWGSL(origins, leavesProxy(view) ? view.proxyTolerance : 0)}
${shadowRegionWGSL}
@group(0) var visibility: texture_storage_2d_array<rgba8unorm, write>;
${slotsWGSL(lightSlots, view.stillOcclusion)}
${colored ? "@group(0) var chroma: texture_storage_2d_array<rgba8unorm,write>;" : ""}
${occlusion ? "@group(0) var occlusionIn: texture_2d<f32>;" : ""}

${tries ? `// The same for all lights of a pixel.
struct WayOut { known: bool, origin: vec3f }
var<private> wayOut: WayOut;` : ""}
fn shadow(pos: vec3f, front: vec3f, normal: vec3f, bias: f32, lightUse: u32, lamp: Light,
    cell: vec2u, flags: u32, slot: u32, stream: u32) -> vec3f {
  let behind = dot(normal, towardsLight(lamp, pos)) <= 0.0;
  if (behind && lightUse == ${lightUse.front}u) { return vec3f(0); }
  // The rays leave on the side of the surface that the light is on. Measure
  // from there, since the bias of a distant receiver can exceed the lamp.
  ${tries ? "var" : "let"} origin = select(front, pos - normal * bias, behind);
  let toLight = towardsLight(lamp, origin);
  let lengthToLight = max(length(toLight), 1e-5);
  let dir = toLight / lengthToLight;
  if (lightUse != ${lightUse.raw}u && !shadowRegion(lamp, lengthToLight, dir)) { return vec3f(1); }
  ${tries ? `if (!behind) {
    if (!wayOut.known) { wayOut = WayOut(true, outside(origin, normal, bias)); }
    origin = wayOut.origin;
  }` : ""}
  let radius = lamp.radius;
  let ceiling = select(params.shadowSamples, 1u, radius == 0.0);
  let count = ${adaptive ? "shadowCount(ceiling, flags, slot)" : "ceiling"};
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
      offset = disk(i, count, cell, stream) * radius;
      d = normalize(frame * vec3f(offset, lengthToLight));
    }
    let limit = select(params.shadowDistance, lampDistance(lengthToLight, radius, offset), lightKind(lamp) == LOCAL_LIGHT);
    lit += lightVisibility(${startsLate(view) ? "origin + d * rayStart,d,max(1e-4, limit - rayStart)" : "origin,d,limit"},lightCasters(lamp));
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
    let origin = ${tries ? "pos + normal * bias" : "rayOrigin(pixel, size, z, pos, normal, bias)"};
    ${origins ? `// A material can take its shadow at another point.
    let moved = textureLoad(shadowDelta,pixel,0);
    let delta = select(moved.xyz,vec3f(0),moved.w != 0.0);` : ""}
    // A slot beyond the eighth has no bit, and always all of its rays.
    let flags = ${!adaptive ? "0u" : lightSlots ? "(textureLoad(lightSlots,pixel,0).x >> 24u) | 0xffffff00u" : "u32(textureLoad(velocity,pixel,0).w)"};
    ${tallyReceiver(counted && view.grid.shadow === view.grid.dispatch, adaptive)}
    let shadowCell = id.xy / u32(shadowStride / stride);
    let lightUse = receiverUse(pixel);
    let lights = lightsNow(pixel);
    for (var slot = 0u; slot < SLOTS; slot++) {
      let i = lightIn(lights, slotChannel(slot));
      if (i >= params.lightCount) { break; }
      let lamp = shadowLight(i);
      let lit = shadow(${origins ? "pos + delta, origin + delta" : "pos, origin"}, normal, bias, lightUse, lamp, shadowCell, flags, slot, i);
      let rgb = mix(vec3f(1), lit, lamp.shadow);
      let energy = max(max(rgb.r,rgb.g),rgb.b);
      result[slotChannel(slot)] = energy;
      ${colored ? "textureStore(chroma, id.xy, slot, vec4f(rgb,energy));" : ""}
    }
    ${occlusion ? `let open = textureLoad(occlusionIn, id.xy, 0);
    result[3] = open.r;${view.stillOcclusion ? "\n    result[2] = open.g;" : ""}` : ""}
  }
  ${colored ? `if (!receives) {
    for (var slot = 0u; slot < SLOTS; slot++) { textureStore(chroma,id.xy,slot,vec4f(1)); }
  }` : ""}
  for (var i = 0u; i < LAYERS; i++) {
    textureStore(visibility, id.xy, i, vec4f(result[4u * i], result[4u * i + 1u], result[4u * i + 2u], result[4u * i + 3u]));
  }
  ${cutouts === "find" ? requestCutoutsWGSL : ""}
}
`;
}

/** The history of all shadows, and of the occlusion with them. Each belongs to a light, whatever channel it has had. */
export function shadowHistoryWGSL(view: ViewProgram) {
  const half = view.grid.shadow === 2;
  return /* wgsl */ `
${pixelsWGSL(view)}
${historyCoordinates}
${neighbourhoodWGSL}
${separateBlendWGSL(view.grid.shadow)}
${slotsWGSL(view.lightSlots, view.stillOcclusion)}
@group(0) var signalIn: texture_2d_array<f32>;
@group(0) var signalBefore: texture_2d_array<f32>;
@group(0) var signalOut: texture_storage_2d_array<rgba8unorm, write>;
@group(0) var signalKept: texture_storage_2d_array<rgba8unorm, write>;

// How much of the last frame each channel may have. A light that is new or has moved starts over.
fn keptShare(lights: u32, layer: u32) -> vec4f {
  var share = vec4f(0);
  for (var i = 0u; i < 4u; i++) {
    let light = (lights >> (8u * i)) & 255u;
    if (light < params.lightCount) { share[i] = params.shadowHistory[light >> 2u][light & 3u]; }
  }
  if (layer == 0u) { share.w = params.occlusionHistory;${view.stillOcclusion ? " share.z = share.w;" : ""} }
  return share;
}

@compute @workgroup_size(8, 8)
fn accumulateShadows(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(velocity);
  if (any(id.xy >= size)) { return; }
  let p = vec2i(id.xy);
  let motion = textureLoad(velocity, p, 0);
  let q = historyPixel(p, size, motion.xy);
  let lights = lightsNow(p);
  let lastLights = lightsBefore(q);
  let weight = historyWeight(motion.z, 0.94);
  let limit = vec2i(size) - 1;
  // A history takes small steps to the light of each frame. The last ones are less than one of 8 bits, and would all
  // round to nothing. So the rounding is at random, which is right on average.
  let random = progressivePoint(0u, 1u, id.xy, 53u).x;
  for (var i = 0u; i < LAYERS; i++) {
    let now = textureLoad(signalIn, p, i, 0);
    let last = shadowsOf(lights[i], i, lastLights, signalBefore, q);
    var value = now;
    ${half ? `if (staysAsItWas(motion.z)) {
      value = select(now, last.value, last.known * keptShare(lights[i], i) > vec4f(0));
    } else ` : ""}// Most lights reach a small part of the picture. Outside there is nothing to blend.
    if (weight > 0.0 && !(all(now == vec4f(1)) && all(last.value == vec4f(1)))) {
      let difference = now - last.value;
      let reactive = lightMoves() && (dot(difference.rgb, difference.rgb) > 1e-5 || difference.a != 0.0);
      var near: Neighbourhood;
      near.lo = now;
      near.hi = now;
      for (var side = 0; side < 4; side++) {
        let a = clamp(p + CROSS[side], vec2i(0), limit);
        let here = shadowsOf(lights[i], i, lightsNow(a), signalIn, a);
        // A neighbour without the light says nothing about it.
        let beside = mix(now, here.value, here.known);
        near.lo = min(near.lo, beside);
        near.hi = max(near.hi, beside);
        if (reactive) {
          let b = clamp(q + CROSS[side], vec2i(0), limit);
          let before = shadowsOf(lights[i], i, lightsBefore(b), signalBefore, b);
          near.change[side] = (here.value - before.value) * here.known * before.known;
        }
      }
      let kept = min(vec4f(weight), last.known * keptShare(lights[i], i));
      // A frame has occlusion samples in a quarter of the cells. Their spread is noise, not the bounds of the signal.
      let slack = ${view.interleavedAO ? "select(vec4f(0), vec4f(0, 0, 0, 0.35), i == 0u)" : "vec4f(0)"};
      value = blendSeparately(now, last.value, near, kept, slack, reactive);
    }
    value = floor(value * 255.0 + random) / 255.0;
    textureStore(signalOut, p, i, value);
    textureStore(signalKept, p, i, value);
  }
}
`;
}
