// A light is the same block of memory for every pass: the lights with a shadow at the camera are in the parameters of
// the view, and all of the scene's lights are in a table for the rays (tables/lights/light-table.ts). What a light gives at a
// distance and in its cone is also here once.
import { f32, struct, u32, vec3f, type View } from "../graph/struct.ts";

export const lightKind = {
  distant: 0,
  /** A point or a spot light. */
  local: 1,
  /** A rectangle that shines to one side. */
  area: 2,
  /** Lights with nodes of their own. A program gives the irradiance everywhere, or the light and where it comes from. */
  irradiance: 3,
  radiance: 4,
} as const;

export const Light = struct("Light", {
  /** A distant light has the direction towards it. For the last two kinds: the program and the row of its properties. */
  position: vec3f,
  /** One of the kinds. The next eight bits are the ray mask of what casts its shadow. The one after them says that only
   * the nodes of the light know how far it reaches. The rest is the row with what it projects, or zero. */
  kind: u32,
  color: vec3f,
  /** How much of the light its shadow takes away. */
  shadow: f32,
  /** Zero has no end. A rectangle has half of its width in this and the next two, and half of its height in the direction. */
  range: f32,
  decay: f32,
  /** The cosines of the cone, -1 for every direction. */
  outerCone: f32,
  innerCone: f32,
  /** From what the light aims at towards it. */
  direction: vec3f,
  radius: f32,
});
export interface Light extends View<typeof Light> {}

/** The bit in `kind` of a light that only its nodes know the reach of. */
export const nodesKnowReach = 65536;
/** The first bit of the row with the picture. */
export const pictureShift = 17;

export const lightWGSL = /* wgsl */ `
${Object.entries(lightKind).map(([name, kind]) => `const ${name.toUpperCase()}_LIGHT = ${kind}u;`).join("\n")}
fn lightKind(light: Light) -> u32 { return light.kind & 255u; }
fn lightCasters(light: Light) -> u32 { return (light.kind >> 8u) & 255u; }
fn unknownReach(light: Light) -> bool { return (light.kind & ${nodesKnowReach}u) != 0u; }
fn towardsLight(light: Light, p: vec3f) -> vec3f {
  return light.position - select(p, vec3f(0), lightKind(light) == DISTANT_LIGHT);
}

fn rangeWindow(light: Light, distance: f32) -> f32 {
  if (light.range <= 0.0) { return 1.0; }
  let part = distance * distance / (light.range * light.range);
  let cutoff = saturate(1.0 - part * part);
  return cutoff * cutoff;
}
// Of the angle between the direction of the light and the way to it.
fn coneWindow(light: Light, cosine: f32) -> f32 {
  if (light.outerCone <= -1.0) { return 1.0; }
  return smoothstep(light.outerCone, max(light.outerCone + 0.00001, light.innerCone), cosine);
}
// What a point or a spot light has left at a distance, as in Three.js.
fn lightFalloff(light: Light, distance: f32, cosine: f32) -> f32 {
  return 1.0 / max(pow(distance, light.decay), 0.01) * rangeWindow(light, distance) * coneWindow(light, cosine);
}
`;
