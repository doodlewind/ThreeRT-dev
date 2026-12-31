// The shadow mask has four channels in each layer. The first layer holds three lights and the occlusion of the indirect
// light, and every further one holds four lights.
//
// Up to three lights have a channel each, the same one in the whole picture. With more of them every pixel has slots for
// the lights that reach it, and a second texture says which ones: a byte for each channel of the mask, with the place of
// the light in the parameters of the view, in ascending order. So a light has its shadow wherever it shines, whatever
// else there is in the picture. In the place of the occlusion there is a bit for each of the first eight slots, for those
// that need all of their rays.

/** So many lights have a channel of their own. */
export const fixedLights = 3;

/** The most slots that a pixel can have. */
export const slotLimit = 11;

/** The layers for so many lights at a pixel. */
export const maskLayers = (slots: number) => Math.ceil((slots + 1) / 4);

/** The layers of the mask in a view with so many slots, or none. */
export const viewLayers = (slots: number) => maskLayers(slots || fixedLights);

/** Of the texture that says which lights are in the slots, with a word for each layer of the mask. */
export const slotFormat = (slots: number) => (["r32uint", "rg32uint", "rgba32uint"] as const)[maskLayers(slots) - 1];

/** With `stillOcclusion` the third channel is no light's: this stands in its place, and two lights are the most. */
const LAMPS_HIDDEN = 254;
const lightsAt = (name: string, texture: string, still: boolean) => /* wgsl */ `
@group(0) var ${texture}: texture_2d<u32>;
fn ${name}(p: vec2i) -> vec4u { return ${still ? `vec4u((textureLoad(${texture}, p, 0).x & 0xffffu) | ${0xff000000 + LAMPS_HIDDEN * 0x10000}u, 0u, 0u, 0u)` : `textureLoad(${texture}, p, 0) | vec4u(0xff000000u, 0u, 0u, 0u)`}; }`;
const fixed = (name: string) => `fn ${name}(p: vec2i) -> vec4u { return vec4u(0xff020100u, 0u, 0u, 0u); }`;

/** For the passes on the mask: `lightsNow` and `lightsBefore` have the lights in the channels of a pixel, in this frame
 * and in the last one. Without slots these are the first three, everywhere. */
export const slotsWGSL = (slots: number, still = false) => /* wgsl */ `
const SLOTS = ${slots || fixedLights}u;
const LAYERS = ${viewLayers(slots)}u;
// Also in the place of the occlusion.
const NO_LIGHT = 255u;
${slots ? lightsAt("lightsNow", "lightSlots", still) + lightsAt("lightsBefore", "lastLightSlots", still) : `${fixed("lightsNow")}\n${fixed("lightsBefore")}`}
fn slotChannel(slot: u32) -> u32 { return select(slot + 1u, slot, slot < ${fixedLights}u); }
fn lightIn(lights: vec4u, channel: u32) -> u32 { return (lights[channel >> 2u] >> (8u * (channel & 3u))) & 255u; }

// What a pixel has of four lights, and whether it has them at all.
struct Shadows { value: vec4f, known: vec4f }
// 255 in each of the four bytes that are equal.
fn equalBytes(a: u32, b: u32) -> u32 {
  let rest = a ^ b;
  return (~(((rest & 0x7f7f7f7fu) + 0x7f7f7f7fu) | rest | 0x7f7f7f7fu) >> 7u) * 255u;
}
// Those of the \`lights\` in a layer at the pixel p of a mask, which has the lights \`there\`. Nearly all pixels have the
// same ones as their neighbours. Else it can have them in any channel.
fn shadowsOf(lights: u32, layer: u32, there: vec4u, mask: texture_2d_array<f32>, p: vec2i) -> Shadows {
  if (lights == there[layer]) {
    if (layer > 0u && lights == 0xffffffffu) { return Shadows(vec4f(1), vec4f(1)); }
    return Shadows(textureLoad(mask, p, layer, 0), vec4f(1));
  }
  let none = equalBytes(lights, 0xffffffffu);
  var value = 0u;
  var known = 0u;
  var occlusion = 0xff000000u;
  for (var i = 0u; i < LAYERS; i++) {
    var light = there[i];
    // A pixel without lights still has its occlusion.
    if (light == 0xffffffffu && layer + i > 0u) { continue; }
    var shadow = pack4x8unorm(textureLoad(mask, p, i, 0));
    if (i == 0u && layer == 0u) { occlusion = shadow & 0xff000000u; }
    for (var turn = 0u; turn < 4u; turn++) {
      let same = equalBytes(lights, light);
      value |= shadow & same;
      known |= same;
      light = (light >> 8u) | (light << 24u);
      shadow = (shadow >> 8u) | (shadow << 24u);
    }
  }
  value |= none;
  if (layer == 0u) { value = (value & 0x00ffffffu) | occlusion; }
  return Shadows(unpack4x8unorm(value), unpack4x8unorm(known | none));
}
`;

/** For the materials: `pack` puts the layers of the mask into words, `find` says which slot of the pixel a light has, or -1
 * without any, and `read` has the shadow in a slot. */
export function slotLookupWGSL(slots: number) {
  const layers = [0, 1, 2].slice(0, maskLayers(slots));
  return { pack: /* wgsl */ `
fn packShadows(${layers.map(i => `layer${i}: vec4f`).join(", ")}) -> vec4u { return vec4u(${[0, 1, 2, 3].map(i => layers.includes(i) ? `pack4x8unorm(layer${i})` : "0u").join(", ")}); }
`, find: /* wgsl */ `
fn lightSlot(lights: vec4u, light: i32) -> i32 {
  let pattern = (u32(light) & 255u) * 0x01010101u;
  // The lowest bit that is left is in the first byte that is equal. The occlusion has a channel, but no slot.
  var slot = -1;${layers.toReversed().map(i => `
  let rest${i} = lights[${i}] ^ pattern;
  let equal${i} = (rest${i} - 0x01010101u) & ~rest${i} & ${i ? "0x80808080u" : "0x00808080u"};
  slot = select(slot, ${i ? `${4 * i - 1} + ` : ""}i32(countTrailingZeros(equal${i}) >> 3u), equal${i} != 0u);`).join("")}
  return slot;
}
`, read: /* wgsl */ `
fn slotShadow(shadows: vec4u, slot: i32) -> f32 {
  let channel = u32(slot + i32(slot >= ${fixedLights}));
  return f32((shadows[channel >> 2u] >> (8u * (channel & 3u))) & 255u) / 255.0;
}
` };
}
