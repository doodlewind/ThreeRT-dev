import { depthWGSL } from "./depth.ts";
import { decodeNormal, reflectionGuide, shownWGSL } from "./guide.ts";
import { lightWGSL } from "./light.ts";
import { decodeMotion } from "./motion.ts";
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
@group(0) var depth: texture_depth_2d;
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
