import { depthWGSL } from "./depth.ts";
import { decodeNormal, reflectionGuide, shownWGSL } from "./guide.ts";
import { Light, lightWGSL } from "./light.ts";
import { decodeMotion } from "../tables/motion.ts";
import { unpackReceiver } from "./receiver.ts";
import { groupedPhasesWGSL, interleavedPhaseWGSL, samplingWGSL } from "./sampling.ts";
import type { ViewProgram } from "./program.ts";
import { ViewParams } from "./view.ts";

// The temporal path decodes a unit vector from the motion attachment.
// Raw normals also need normalization after the half-float round trip.
// Cleared pixels may contain zero before the caller tests depth.
const rawReceiver = /* wgsl */ `
${unpackReceiver}
fn receiver(p: vec2i) -> vec4f {
  let m = textureLoad(normals, p, 0);
  let n = m.xyz * inverseSqrt(max(dot(m.xyz, m.xyz), 1e-8));
  return vec4f(n, lobeWidth(m.w));
}
fn receiverUse(p: vec2i) -> u32 { return lightUse(textureLoad(normals, p, 0).w); }
fn receiverKnown(p: vec2i) -> bool { return lightKnown(textureLoad(normals, p, 0).w); }
`;

/** What every pass of a view starts from: the pixels of the picture, the surfaces on them, and the grids on which the
 * rays leave them. */
export function pixelsWGSL({ library, oneSided, grid, motion, guide, sampling, paths }: ViewProgram) {
  const interleave = grid.hasHalf && motion && !!paths;
  return /* wgsl */ `
const PI: f32 = 3.14159265358979;
// Three's minimum width is 0.045. Include its nearest binary16 value.
const MIRROR_WIDTH = 0.0451;
${ViewParams.wgsl}${lightWGSL}@group(0) var<uniform> params: ViewParams;
${Light.loader("shadowLight", "params.lights[i]", "i: u32")}${Light.loader("sunNow", "params.sun")}@group(0) var depth: texture_depth_2d;
@group(0) var normals: texture_2d<f32>;
${library}
// The ray flag that culls the triangles facing away. The instances say which side is which (facesOf in gather.ts), and
// those with both sides are never culled. Light is blocked from both sides of any surface: shadow rays go without it.
const DRAWN_SIDES = ${oneSided ? "0x10u" : "0u"};
// Metres that the first ray of a path passes before it meets anything, see threeRTRayStart.
var<private> rayStart: f32;
${samplingWGSL(sampling)}
fn halves(v: vec2u) -> vec4f { return vec4f(unpack2x16float(v.x), unpack2x16float(v.y)); }
fn pack(v: vec4f) -> vec2u { return vec2u(pack2x16float(v.xy), pack2x16float(v.zw)); }

// The light of a ray that finds a small lamp by chance is far above that of its neighbours, and shows as a spark. The
// limits on it are multiples of white on the screen, so that they do not depend on the unit of the lamps.
const BRIGHTEST_RAY = 40.0;
// The gain is that of the last metered frame. Half floats hold up to 65504, also for a hemisphere of such light.
fn onScreen(bright: f32) -> f32 {
  let gain = unpack2x16float(params.meteredExposure.x).x;
  return min(bright / (params.exposure * select(1.0, gain, gain > 0.0)), 65504.0 / PI);
}
fn limitLight(light: vec3f, ceiling: f32) -> vec3f {
  let peak = max(light.r, max(light.g, light.b));
  return light * select(1.0, ceiling / peak, peak > ceiling);
}

${decodeNormal}
${shownWGSL}${motion ? "@group(0) var velocity: texture_2d<f32>;\n" + decodeMotion : rawReceiver}
${guide ? reflectionGuide : ""}
// The lobe of the reflections at a pixel, of its own material where the picture has it.
fn lobeAt(p: vec2i, geometry: vec4f) -> vec4f { return ${guide ? "reflectionLobe(p, geometry)" : "geometry"}; }
// The lobe that takes its light from the probes. Under a clear coat that is another one.
fn glossAt(p: vec2i, geometry: vec4f) -> vec4f { return ${guide ? "glossLobe(p, geometry)" : "geometry"}; }

${depthWGSL}
fn unproject(pixel: vec2i, size: vec2u, z: f32) -> vec4f {
  let uv = (vec2f(pixel) + 0.5) / vec2f(size);
  let world = worldFromDepth(params.worldFromClip, uv, z);
  return vec4f(world.xyz, 1.0) / world.w;
}

// Differentiate the homogeneous divide with respect to stored D32 depth.
// Only the error normal to this plane needs clearance. Cap it at half a
// pixel to keep distant contact shadows attached. Secondary intersections
// have no raster depth error, so their bias is unchanged.
fn receiverBias(world: vec4f, n: vec3f, size: vec2u) -> f32 {
  let dz = params.worldFromClip[2];
  let slope = abs(dot(n, dz.xyz - world.xyz * dz.w) * world.w);
  let halfPixel = abs(world.w) * length(params.worldFromClip[1].xyz) / f32(size.y);
  // Two float32 depth steps immediately below 1.0.
  let clearance = min(slope * 1.1920929e-7, halfPixel);
  return select(0.0, max(params.normalBias, clearance), params.normalBias > 0.0);
}

// The same mapping is used when generating and when filtering the rays.
const stride = ${grid.dispatch}i;
const receiverStride = ${grid.receivers}i;
const shadowStride = ${grid.shadow}i;
const diffuseStride = ${grid.diffuse}i;
const reflectionStride = ${grid.reflection}i;
${interleave ? interleavedPhaseWGSL : ""}
fn gridPixel(cell: vec2i, size: vec2u, spacing: i32) -> vec2i {
  ${interleave ? `let base = i32(params.phase);
  let phase = select(base, interleavedPhase(cell, base), params.accumulates != 0u);` : "let phase = i32(params.phase);"}
  let offset = vec2i(phase & 1, phase >> 1u) * (spacing - 1);
  return min(cell * spacing + offset, vec2i(size) - 1);
}
${grid.mixed ? groupedPhasesWGSL : ""}
fn sourcePixel(cell: vec2i, size: vec2u) -> vec2i {
  return gridPixel(cell,size,stride);
}
`;
}

/** The start of a pass with rays: `id`, the cell of the invocation `thread` in the texture `output`, and its `pixel`.
 * Without an output the pass keeps to a tile by itself. */
export const cellWGSL = (output: string | undefined, { grid }: Pick<ViewProgram, "grid">) => /* wgsl */ `
  ${output ? `if (any(thread.xy >= textureDimensions(${output}))) { return; }` : ""}
  let id = ${grid.mixed && output ? "groupRayPhases(thread, size)" : "thread"};
  let pixel = sourcePixel(vec2i(id.xy), size);${grid.mixed ? `
  let selected = all(pixel == gridPixel(pixel / 2, size, 2));` : ""}`;

/** Whether a cell has rays of an effect with this spacing. */
export const cellTraces = ({ grid }: Pick<ViewProgram, "grid">, spacing: 1 | 2) => grid.mixed && spacing === 2 ? "selected" : "true";

/** How much a ray on another pixel says about this one, and whether there is any that says something. */
export const sameSurfaceWGSL = /* wgsl */ `
// Test the distance to the local tangent plane rather than raw depth, so that a grazing floor can take rays from several
// pixels away without the shadows behind a silhouette. \`plane\` is that distance in pixels.
fn sameSurface(plane: f32, facing: f32) -> f32 { return exp2(-4.0 * plane * plane) * pow(max(facing, 0.0), 32.0); }
// The rays on other surfaces count for so little that they only matter where there is none on this one.
const OTHER_SURFACE = 0.0025;

// Whether this frame has a ray on the surface of a pixel. Something narrower than a cell has none in some frames.
fn rayHere(p: vec2i, size: vec2u) -> bool {
  let here = unproject(p, size, textureLoad(depth, p, 0));
  let n = receiver(p).xyz;
  let slope = f32(size.y) / max(0.001, here.w);
  for (var i = 0; i < 9; i++) {
    // Begin with the cell of the pixel, which nearly always has one.
    let side = (i + 4) % 9;
    let q = gridPixel(clamp(p / 2 + vec2i(side % 3, side / 3) - 1, vec2i(0), (vec2i(size) - 1) / 2), size, 2);
    let z = textureLoad(depth, q, 0);
    let other = receiver(q);
    if (z < 1.0 && other.w >= 0.0 &&
        sameSurface(dot(unproject(q, size, z).xyz - here.xyz, n) * slope, dot(n, other.xyz)) > OTHER_SURFACE) { return true; }
  }
  return false;
}
`;
