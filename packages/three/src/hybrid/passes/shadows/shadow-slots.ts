import { historyCoordinates } from "../history/history.ts";
import { pixelsWGSL } from "../../shared/pixels.ts";
import { nodesKnowReach } from "../../shared/light.ts";
import { lightUse } from "../../shared/receiver.ts";
import { fixedLights, slotFormat, slotsWGSL } from "../../shared/shadow-channels.ts";
import type { ViewProgram } from "../../shared/program.ts";
import { shadowLightCapacity, type ViewParams } from "../../shared/view.ts";

/** The slots that all pixels share (`fewLights`), in the order of the lights, or zero with more lights than channels. One
 * that is off, or casts no shadow, needs none. */
export function sharedSlots({ lights, lightCount }: Pick<ViewParams, "lights" | "lightCount">) {
  let slots = 0x00ffffff, count = 0;
  for (let i = 0; i < lightCount; i++) {
    const { color, shadow, kind } = lights[i];
    if (!(kind & nodesKnowReach) && (!shadow || !(color[0] || color[1] || color[2]))) continue;
    if (count === fixedLights) return 0;
    slots ^= (0xff ^ i) << 8 * count++;
  }
  return slots;
}

/** Finds the lights that reach each pixel, for the slots that it has in the shadow mask. With more of them than slots, the
 * ones that give it the most light have a shadow there. */
export function lightSlotsWGSL(view: ViewProgram) {
  const adaptive = view.sampling === "adaptive";
  // The next frame asks which light the shadows of this one were of.
  const kept = view.signals.shadows?.denoiser === "temporal";
  return /* wgsl */ `
${pixelsWGSL(view)}
${slotsWGSL(view.lightSlots, view.stillOcclusion)}
@group(0) var lightSlotsOut: texture_storage_2d<${slotFormat(view.lightSlots)}, write>;
${kept ? `@group(0) var lightSlotsKept: texture_storage_2d<${slotFormat(view.lightSlots)}, write>;` : ""}
fn keepSlots(p: vec2i, slots: vec4u) {
  textureStore(lightSlotsOut, p, slots);
  ${kept ? "textureStore(lightSlotsKept, p, slots);" : ""}
}
${adaptive ? `${historyCoordinates}
@group(0) var previousMask: texture_2d_array<f32>;` : ""}

// Few of all the lights are near a square of pixels. They are found once for the square, from the box around its surfaces.
var<workgroup> nearest: atomic<u32>;
var<workgroup> farthest: atomic<u32>;
var<workgroup> everywhere: atomic<u32>;
var<workgroup> box: array<vec3f, 2>;
var<workgroup> lightsNear: array<atomic<u32>, ${Math.ceil(shadowLightCapacity / 32)}>;

fn boxAround(first: vec2i, size: vec2u) {
  // A depth from zero to one is in order as an integer too.
  let depths = vec2f(bitcast<f32>(~atomicLoad(&nearest)), bitcast<f32>(atomicLoad(&farthest)));
  var low = vec3f(1e30);
  var high = vec3f(-1e30);
  for (var i = 0u; i < 8u; i++) {
    let corner = unproject(first + 7 * vec2i(vec2u(i, i >> 1u) & vec2u(1u)), size, depths[i >> 2u]).xyz;
    low = min(low, corner);
    high = max(high, corner);
  }
  box = array<vec3f, 2>(low, high);
}
fn reachesBox(lamp: Light) -> bool {
  if (unknownReach(lamp) || atomicLoad(&everywhere) != 0u) { return true; }
  if (lamp.shadow == 0.0 || all(lamp.color == vec3f(0))) { return false; }
  if (lightKind(lamp) != LOCAL_LIGHT || lamp.range <= 0.0) { return true; }
  let away = lamp.position - clamp(lamp.position, box[0], box[1]);
  return dot(away, away) < lamp.range * lamp.range;
}

// The light that a shadow can take away. It is negative where a light does not reach, as only its own nodes can tell for one
// that has some.
fn shadowedLight(lamp: Light, pos: vec3f, normal: vec3f, usage: u32) -> f32 {
  let toLight = towardsLight(lamp, pos);
  let distance = max(length(toLight), 1e-5);
  let dir = toLight / distance;
  // Some materials take light from behind.
  let cosine = dot(normal, dir);
  let peak = max(lamp.color.r, max(lamp.color.g, lamp.color.b)) * lamp.shadow * select(abs(cosine), max(cosine, 0.0), usage == ${lightUse.front}u);
  if (unknownReach(lamp) || usage == ${lightUse.raw}u) { return peak; }
  let left = lamp.shadow * select(1.0, lightFalloff(lamp, distance, dot(dir, lamp.direction)), lightKind(lamp) == LOCAL_LIGHT);
  return select(-1.0, peak * left, left > 0.0);
}

@compute @workgroup_size(8, 8)
fn pickLights(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) index: u32) {
  let size = textureDimensions(depth);
  let p = vec2i(id.xy);
  let inside = all(id.xy < size);
${adaptive ? "" : `  // By day one light shines among many that are off. Then there is nothing to choose.
  if (params.fewLights != 0u) {
    if (inside) { keepSlots(p, vec4u(params.fewLights, vec3u(0xffffffffu))); }
    return;
  }
`}  var z = 1.0;
  var surface = vec4f(0);
  var usage = ${lightUse.front}u;
  if (inside) {
    z = textureLoad(depth, p, 0);
    surface = receiver(p);
    usage = receiverUse(p);
  }
  let receives = z < 1.0 && surface.w >= 0.0;
  if (receives) {
    atomicMax(&nearest, ~bitcast<u32>(z));
    atomicMax(&farthest, bitcast<u32>(z));
    if (usage == ${lightUse.raw}u) { atomicStore(&everywhere, 1u); }
  }
  workgroupBarrier();
  if (index == 0u && atomicLoad(&nearest) != 0u) { boxAround(p, size); }
  workgroupBarrier();
  if (atomicLoad(&nearest) != 0u) {
    for (var i = index; i < params.lightCount; i += 64u) {
      if (reachesBox(shadowLight(i))) { atomicOr(&lightsNear[i >> 5u], 1u << (i & 31u)); }
    }
  }
  workgroupBarrier();
  if (!inside) { return; }
  var slots = vec4u(0x00ffffffu, vec3u(0xffffffffu));
  if (receives) {
    let pos = unproject(p, size, z).xyz;
    let normal = normalize(surface.xyz);
    var lights: array<u32, SLOTS>;
    var gains: array<f32, SLOTS>;
    var count = 0u;
    var weakest = 0u;
    for (var word = 0u; 32u * word < params.lightCount; word++) {
      for (var bits = atomicLoad(&lightsNear[word]); bits != 0u; bits &= bits - 1u) {
        let i = 32u * word + firstTrailingBit(bits);
        let gain = shadowedLight(shadowLight(i), pos, normal, usage);
        if (gain < 0.0 || (count == SLOTS && gain <= gains[weakest])) { continue; }
        var at = count;
        if (count == SLOTS) {
          // The others stay in order.
          at = SLOTS - 1u;
          for (var j = weakest; j < at; j++) { lights[j] = lights[j + 1u]; gains[j] = gains[j + 1u]; }
        } else { count++; }
        lights[at] = i;
        gains[at] = gain;
        weakest = 0u;
        for (var j = 1u; j < count; j++) { if (gains[j] < gains[weakest]) { weakest = j; } }
      }
    }
    for (var slot = 0u; slot < count; slot++) {
      let channel = slotChannel(slot);
      slots[channel >> 2u] ^= (NO_LIGHT ^ lights[slot]) << (8u * (channel & 3u));
    }
    ${adaptive ? `slots.x |= needsAllRays(p, size, slots, count) << 24u;` : ""}
  }
  keepSlots(p, slots);
}
${adaptive ? /* wgsl */ `
// A bit for each slot whose light is new here, or was in between light and shadow in the last frame.
fn needsAllRays(p: vec2i, size: vec2u, slots: vec4u, count: u32) -> u32 {
  let motion = textureLoad(velocity, p, 0);
  if (params.hasHistory == 0u || motion.z < 2.0 || any(p != sourcePixel(p / stride, size))) { return 255u; }
  let q = historyPixel(p, size, motion.xy);
  let there = lightsBefore(q);
  let settled = params.rayBudgetLevel >= 2u && motion.z >= 3.0 && length(motion.xy) < 0.5;
  var flags = 0u;
  for (var slot = 0u; slot < min(count, 8u);) {
    let layer = slotChannel(slot) >> 2u;
    let lights = slots[layer] | select(0u, 0xff000000u, layer == 0u);
    let last = shadowsOf(lights, layer, there, previousMask, q);
    for (; slot < min(count, 8u) && slotChannel(slot) >> 2u == layer; slot++) {
      let place = slotChannel(slot) & 3u;
      let light = (lights >> (8u * place)) & 255u;
      let hidden = (1.0 - last.value[place]) / max(params.lights[light].shadow, 1e-4);
      let known = last.known[place] * params.shadowHistory[light >> 2u][light & 3u] > 0.0;
      if (!known || (!settled && hidden > 0.025 && hidden < 0.975)) { flags |= 1u << slot; }
    }
  }
  return flags;
}` : ""}
`;
}
