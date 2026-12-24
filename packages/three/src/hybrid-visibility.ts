// WGSL for ThreeRT's native WebGPU ray-query extension. This is a visibility
// pass, not a second lighting model. RGB holds one shadow factor per light;
// alpha attenuates indirect light. Three.js still evaluates the material.
import { emitterFields } from "./hybrid-emitter-sampling.ts";
import { emitterFeedbackWGSL } from "./hybrid-emitter-feedback.ts";
import { resolveWGSL, extraShadowCapacity } from "./hybrid-ray-resolve.ts";
import { lightUse, unpackReceiver } from "./hybrid-receiver.ts";
import { decodeNormal, reflectionGuide } from "./hybrid-guide.ts";
import { depthWGSL } from "./hybrid-depth.ts";
import { mediaFields } from "./hybrid-media.ts";
import { shadowQuery, traceQuery } from "./hybrid-alpha.ts";
import { probeWGSL, probeTraceWGSL } from "./hybrid-probes.ts";
import { radianceWGSL } from "./hybrid-radiance.ts";
import { scatterWGSL } from "./hybrid-fog-scattering.ts";
import { thinDeclarations, thinTrace } from "./hybrid-thin-reflections.ts";
import { gradientFields, gradientWGSL } from "./hybrid-environment.ts";
import { regionFields } from "./hybrid-relight.ts";
import { coverageWGSL, coverageStart } from "./hybrid-coverage.ts";
import { counterWGSL, type RayProbe } from "./hybrid-counters.ts";
import { planRayGrid, type RayGrid } from "./hybrid-options.ts";
import { cutoutStartWGSL, findCutoutsWGSL, requestCutoutsWGSL } from "./hybrid-cutouts.ts";
import { occlusionWGSL } from "./hybrid-occlusion.ts";
import { groupedPhasesWGSL, interleavedPhaseWGSL, reflectionLimitWGSL, samplingWGSL, type RaySampling } from "./hybrid-sampling.ts";
import { decodeMotion, temporalWGSL } from "./hybrid-temporal.ts";
import type { ReflectionMode } from "./hybrid-reflections.ts";

// Additional lights each take five uniform vectors and one RGB layer.
export { extraShadowCapacity };
export const extraShadowStride = 20;

export interface VisibilityOptions {
  bounce?: string;
  emitterFeedback?: boolean;
  coverage?: string;
  temporal?: boolean;
  reflectionDenoising?: boolean;
  filterIrradiance?: boolean;
  grid?: RayGrid;
  filterFull?: boolean;
  reflection?: ReflectionMode;
  sampling?: RaySampling;
  radianceLibrary?: string;
  counters?: Pick<RayProbe, "sampling">;
  colored?: boolean;
  tinted?: boolean;
  origins?: boolean;
  deformed?: boolean;
  guide?: boolean;
  probes?: boolean;
  split?: boolean;
  materialBinning?: boolean;
  extraShadows?: boolean;
  scattering?: boolean;
  thinReflections?: boolean;
  coverageRepair?: boolean;
  interleavedAO?: boolean;
  /** The interleaved ray also brings light back. */
  interleavedGI?: boolean;
  /** The two halves of a view whose cut-outs are tested in a pass of their own. */
  cutouts?: "find" | "test";
}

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

export function visibilityWGSL(library: string, options: VisibilityOptions = {}) {
  const {
    bounce = "", cutouts, grid = planRayGrid({}), temporal, sampling = "sobol",
    counters, colored = false, tinted = colored, origins, deformed, split, extraShadows = false, scattering = false,
  } = options;
  const coverage = cutouts === "find" ? "" : options.coverage ?? "";
  const guide = !!options.guide && !!bounce;
  const recovery = !!(options.coverageRepair && grid.hasHalf && bounce);
  const filterIrradiance = !!(bounce && temporal && options.filterIrradiance);
  const filterReflections = !!(bounce && temporal && options.reflectionDenoising);
  const sampler = samplingWGSL(sampling, !!counters?.sampling, grid.mixed);
  const cache = !!(options.radianceLibrary && bounce && temporal);
  const interleave = grid.hasHalf && temporal && !!bounce;
  const metalness = temporal ? "movementAt(textureLoad(normals,pixel,0)).info.w" : "0.0";
  // Sparse repair only replaces unsupported half-rate signals. Keep the
  // full-rate samples and their filtered values intact.
  const enabled = (step: number) => step === 2 ? "selected" : recovery ? "!repair" : "true";
  const trace = (entry: "main" | "indirectLight" | "traceHits" | "testCutouts") => {
    const direct = entry === "main" || entry === "testCutouts";
    const enqueue = entry === "traceHits";
    const tiled = options.materialBinning && !direct;
    const indirect = !!bounce && (!split || !direct);
    const thin = indirect && options.thinReflections;
    const deferred = thin;
    const call = enqueue ? "traceDirections(" : deferred ? "query = EyeRay(" : "radiance = indirect(false, ";
    // Repair writes resolved RGB and roughness, discarding tap support.
    const support = deferred ? "" : recovery ? ", !repair" : ", true";
    const target = direct ? "visibility" : "diffuseOut";
    return /* wgsl */ `@compute @workgroup_size(8, 8)
fn ${entry}(@builtin(global_invocation_id) ${tiled ? "local" : "thread"}: vec3u) {
  let size = textureDimensions(depth);
  ${tiled ? `if (any(local.xy >= rayTile.zw)) { return; }
  let thread = local + vec3u(rayTile.xy,0u);` : ""}
  ${entry === "testCutouts" ? cutoutStartWGSL : recovery ? coverageStart(target, grid.mixed) : `if (any(thread.xy >= textureDimensions(${target}))) { return; }
  let id = ${grid.mixed && !tiled ? "groupRayPhases(thread, size)" : "thread"};
  let pixel = sourcePixel(vec2i(id.xy), size);`}
  ${grid.mixed ? `let selected = ${recovery ? "repair || " : ""}all(pixel == gridPixel(pixel / 2, size, 2));
  let traceShadow = ${enabled(grid.shadow)};
  let traceDiffuse = ${enabled(grid.diffuse)};
  let traceReflection = ${enabled(grid.reflection)};` : `const traceShadow = true;
  const traceDiffuse = true;
  const traceReflection = true;`}
  ${indirect && options.emitterFeedback ? "emitterPosition = (vec2f(pixel) + 0.5) * vec2f(emitterTiles) / vec2f(size);" : ""}
  ${thin ? "let reflectionCell = vec2u(pixel / reflectionStride);" : ""}
  ${indirect && cache && recovery ? "gridRays = !repair;" : ""}
  let z = textureLoad(depth, pixel, 0);
  let material = receiver(pixel);
  ${direct ? "var result = vec4f(1.0);" : ""}
  ${indirect ? "var radiance: mat2x4f;" : ""}
  ${thin ? "var query: EyeRay;" : ""}
  if (z < 1.0 && material.w >= 0.0) {
    let world = unproject(pixel, size, z);
    let pos = world.xyz;
    let normal = normalize(material.xyz);
    let bias = receiverBias(world, normal, size);
    ${direct ? "var origin = pos + normal * bias;" : ""}
    ${direct && origins ? `let shadowOrigin = textureLoad(shadowDelta,pixel,0);
    let delta = select(shadowOrigin.xyz,vec3f(0),shadowOrigin.w != 0.0);
    if (traceShadow && shadowOrigin.w != 0.0 && any(shadowOrigin.xyz != vec3f(0))) {
      // Simplification may leave a raster triangle inside its full-detail
      // BLAS. Cross only the same instance, within one pixel footprint.
      let surface = u32(dot(abs(shadowOrigin.xyz),vec3f(1,2048,4194304)));
      let reversed = any(shadowOrigin.xyz < vec3f(0));
      let span = length(unproject(pixel+vec2i(0,1), size, z).xyz-pos);
      if (span > bias) {
        var q: ray_query;
        // Include all three shadow camera masks (1,64,128) and AO (2).
        rayQueryInitialize(&q, scene, RayDesc(1u,195u,0.0,span,origin,normal));
        rayQueryProceed(&q);
        let hit = rayQueryGetCommittedIntersection(&q);
        if (hit.kind != 0u && hit.front_face == reversed && hit.instance_custom_data + 1u == surface) {
          origin += normal * (hit.t + bias);
        }
      }
    }` : ""}
    ${indirect ? `let lobe = ${guide ? "reflectionLobe(pixel, material)" : "vec4f(normal,material.w)"};` : ""}
    ${samplingWGSL(sampling, direct && !!counters?.sampling, grid.mixed, indirect ? "lobe.w" : "").budgets}${
      (bounce && split ? entry === "indirectLight" : direct) ? sampler.indirect : ""}
${direct ? `    if (traceShadow) {
      let shadowCell = id.xy / u32(shadowStride / stride);
      let lightUse = receiverUse(pixel);
      for (var i = 0u; i < u32(params.sampling.x); i++) {
        let lamp = shadowLamp(i);
        let lit = shadow(${origins ? "pos + delta, origin + delta" : "pos, origin"}, normal, bias, lightUse, lamp, shadowCell,
          ${sampler.adaptive ? extraShadows ? "select(flags, 0xffffffffu, i >= 3u)" : "flags" : "0u"}, i);
        let rgb = mix(vec3f(1), lit, lamp.energy.w);
        let energy = max(max(rgb.r,rgb.g),rgb.b);
        ${extraShadows ? "if (i < 3u) { result[i] = energy; }" : "result[i] = energy;"}
        ${colored ? "textureStore(chroma, id.xy, i, vec4f(rgb,energy));" : ""}
      }
      ${options.interleavedAO ? "" : "result.a = ambient(origin, normal, shadowCell, counts.x);"}
    }` : ""}
    ${indirect ? `
    ${call}pos, bias, normal, lobe.xyz, lobe.w, ${metalness}, ${deferred ? "" : "id.xy, "}counts.y, counts.z${support});` : ""}
  }
  ${thin ? thinTrace(recovery) : ""}
  ${direct && colored ? `if (traceShadow && (z >= 1.0 || material.w < 0.0)) {
    for (var i = 0u; i < u32(params.sampling.x); i++) { textureStore(chroma,id.xy,i,vec4f(1)); }
  }` : ""}
  ${direct && scattering ? `if (traceShadow${recovery ? " && !repair" : ""}) { textureStore(scattered,pixel / shadowStride,cameraScattering(pixel,size,z)); }` : ""}
  ${direct ? "if (traceShadow) { textureStore(visibility, id.xy, result); }" : ""}
  ${cutouts === "find" ? requestCutoutsWGSL : ""}
  ${indirect && !enqueue ? `
  ${recovery ? `if (repair) {
    // Store resolved irradiance and roughness rather than raw tap support.
    let value = ${filterIrradiance ? "limitRadiance(radiance[0].rgb,6.0*PI)" : "radiance[0].rgb"};
    radiance[0] = vec4f(value,${guide ? "reflectionLobe(pixel,material).w" : "material.w"});
    ${options.probes ? `let at = probeOnPixel(pixel, size);
    if (at.depth > 0.0) {
      let around = probesAround(pixel, at, size);
      let irradiance = probeIrradiance(around, at.normal);
      radiance[0] = vec4f(select(vec3f(-1), irradiance, any(around.weights > vec4f(0))), radiance[0].w);
      let share = probeShare(radiance[0].w);
      if (share > 0.0) { radiance[1] = vec4f(mix(radiance[1].rgb, probeGloss(pixel, around, at, ${guide ? "reflectionLobe(pixel,material)" : "material"}, irradiance), share), select(radiance[1].w, -1.0, share >= 1.0)); }
    }` : ""}
  }` : ""}
  // The unfiltered diffuse alpha also carries the reflection sample weight.
  if (traceDiffuse || (traceReflection${recovery ? " && !repair" : ""})) {
    textureStore(diffuseOut, id.xy, radiance[0]);
  }
  if (traceReflection) { textureStore(specularOut, id.xy, radiance[1]); }` : ""}
}`;
  };
  return /* wgsl */ `
enable wgpu_ray_query;
// Three's minimum width is 0.045. Include its nearest binary16 value.
const MIRROR_WIDTH = 0.0451;
struct LocalMedium { worldToLocal: mat4x4f, scattering: vec4f }
struct ShadowLamp {
  light: vec4f, energy: vec4f, falloff: vec4f, direction: vec4f,
  shape: vec4f, // radius, caster mask
}
struct Params {
  worldFromClip: mat4x4f,
  // xyz = direction towards a distant light, or the position of a local one.
  // w = 0 for a distant light, 1 for a local one.
  lights: array<vec4f, 3>,
  radii: vec4f, // xyz = light radii, w = progressive sample frame
  // light count, shadow samples, AO samples, AO radius
  sampling: vec4f,
  // normal bias, AO strength, shadow distance, secondary light count
  settings: vec4f,
  intensities: array<vec4f, 3>,
  // ground.w has a bit for each light whose reach only its own nodes know.
  // up.xyz is the hemisphere axis, up.w is the secondary segment limit.
  sky: vec4f, ground: vec4f, up: vec4f, eye: vec4f,
  bounce: vec4f,
  // distance cutoff, decay exponent, outer and inner spot cone cosines
  falloff: array<vec4f, 3>,
  // w holds the layer budget, refraction budget and packed shadow masks.
  spotDirections: array<vec4f, 3>,
  // Rotation in xyz, linear sky tint in the three column padding words.
  env: vec4f, envBasis: mat3x4f,
  prevClipFromWorld: mat4x4f, prevWorldFromClip: mat4x4f,
  history: vec4f, jitter: vec4f,
  ${regionFields}
  ${gradientFields}
  ${mediaFields}
  ${emitterFields}
  clipFromWorld: mat4x4f,${extraShadows ? `
  extra: array<ShadowLamp, ${extraShadowCapacity}>,` : ""}
};
@group(0) @binding(0) var scene: acceleration_structure;
@group(0) @binding(1) var depth: texture_depth_2d;
@group(0) @binding(2) var normals: texture_2d<f32>;
@group(0) @binding(3) var visibility: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(4) var<uniform> params: Params;
@group(0) @binding(5) var raw: texture_2d<f32>;
${origins ? "@group(0) @binding(51) var shadowDelta: texture_2d<f32>;" : ""}

${coverage}
// Mask bits 1/64/128 select shadow cameras, 2 AO and 4 secondary shading.
${cutouts === "find" ? findCutoutsWGSL : shadowQuery(!!coverage,tinted)}
${cutouts === "test" ? coverageWGSL : ""}
${colored ? `
@group(0) @binding(48) var chroma: texture_storage_2d_array<rgba8unorm,write>;
@group(0) @binding(49) var chromaIn: texture_2d_array<f32>;` : ""}

const PI: f32 = 3.14159265358979;
const filterIrradiance = ${filterIrradiance};
${library}

${counters ? counterWGSL : ""}
${sampler.declarations}
${bounce ? sampler.emitter + reflectionLimitWGSL(options.probes) : ""}
${cache ? options.radianceLibrary + radianceWGSL(!!counters?.sampling) : ""}

fn shadowLamp(i: u32) -> ShadowLamp {${extraShadows ? `
  if (i >= 3u) { return params.extra[i-3u]; }` : ""}
  return ShadowLamp(params.lights[i], params.intensities[i], params.falloff[i], params.spotDirections[i],
    vec4f(params.radii[i],f32(shadowMask(i)),0.0,0.0));
}

// Whether a light can reach a point, with a guard band around the boundaries
// of its range and cone.
fn shadowRegion(lamp: ShadowLamp, lightIndex: u32, distance: f32, dir: vec3f) -> bool {
  if (((u32(params.ground.w) >> lightIndex) & 1u) != 0u) { return true; }
  if (lamp.energy.w == 0.0 || all(lamp.energy.rgb == vec3f(0))) { return false; }
  if (lamp.light.w > 0.5) {
    let f = lamp.falloff;
    if (f.x > 0.0 && distance >= 1.5 * f.x) { return false; }
    if (f.z > 0.0 && dot(dir,lamp.direction.xyz) < 2.0*f.z*f.z - 1.0) { return false; }
  }
  return true;
}

fn shadow(pos: vec3f, front: vec3f, normal: vec3f, bias: f32, lightUse: u32, lamp: ShadowLamp,
    cell: vec2u, flags: u32, lightIndex: u32) -> vec3f {
  let behind = dot(normal, lamp.light.xyz - pos * lamp.light.w) <= 0.0;
  if (behind && lightUse == ${lightUse.front}u) { return vec3f(0); }
  // The rays leave on the side of the surface that the light is on. Measure
  // from there, since the bias of a distant receiver can exceed the lamp.
  let origin = select(front, pos - normal * bias, behind);
  let toLight = lamp.light.xyz - origin * lamp.light.w;
  let lengthToLight = max(length(toLight), 1e-5);
  let dir = toLight / lengthToLight;
  if (lightUse != ${lightUse.raw}u && !shadowRegion(lamp, lightIndex, lengthToLight, dir)) { return vec3f(1); }
  let radius = lamp.shape.x;
  ${sampler.shadow}
  let casterMask = u32(lamp.shape.y);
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
    let limit = select(params.settings.z, lampDistance(lengthToLight, radius, offset), lamp.light.w > 0.5);
    lit += lightVisibility(origin,d,limit,casterMask);
  }
  return lit / f32(count);
}

fn ambient(origin: vec3f, normal: vec3f, cell: vec2u, count: u32) -> f32 {
  if (count == 0u) { return 1.0; }
  let frame = basis(normal);
  var hits = 0.0;
  for (var i = 0u; i < count; i++) {
    let xy = disk(i, count, cell, 3u);
    let d = frame * vec3f(xy, sqrt(max(0.0, 1.0 - dot(xy, xy))));
    var query: ray_query;
    ${cutouts ? `// Cut-outs are left out: their share of the occlusion is not worth their test.
    rayQueryInitialize(&query, scene, RayDesc(0x80u, 2u, 0.0, params.sampling.w, origin, d));
    rayQueryProceed(&query);` : traceQuery("query", "2u", "params.sampling.w", "d", !!coverage)}
    let hit = rayQueryGetCommittedIntersection(&query);
    if (hit.kind != 0u) {
      hits += 1.0 - smoothstep(0.0, params.sampling.w, hit.t);
    }
  }
  return 1.0 - params.settings.y * hits / f32(count);
}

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
  return select(0.0, max(params.settings.x, clearance), params.settings.x > 0.0);
}

${scattering ? scatterWGSL : ""}
${options.thinReflections ? thinDeclarations : ""}
${recovery ? coverageWGSL : ""}
${bounce ? emitterFeedbackWGSL(!!options.emitterFeedback) : ""}
${bounce}
${temporal || guide || options.thinReflections ? decodeNormal : ""}
${guide ? reflectionGuide : ""}
${temporal ? decodeMotion + temporalWGSL({
  bounce: !!bounce, adaptive: sampler.adaptive, deformed, guide, filterIrradiance,
  probes: !!options.probes, independent: filterReflections, interleavedAO: !!options.interleavedAO, interleavedGI: !!options.interleavedGI,
}) : rawReceiver}

// The same mapping is used when generating and when filtering the rays.
const stride = ${grid.dispatch}i;
const shadowStride = ${grid.shadow}i;
const diffuseStride = ${grid.diffuse}i;
const reflectionStride = ${grid.reflection}i;
${interleave ? interleavedPhaseWGSL : ""}
fn gridPixel(cell: vec2i, size: vec2u, spacing: i32) -> vec2i {
  ${interleave ? `let base = i32(params.history.w);
  let phase = select(base, interleavedPhase(cell, base), params.history.z > 0.0);` : "let phase = i32(params.history.w);"}
  let offset = vec2i(phase & 1, phase >> 1u) * (spacing - 1);
  return min(cell * spacing + offset, vec2i(size) - 1);
}

${grid.mixed ? groupedPhasesWGSL : ""}
fn sourcePixel(cell: vec2i, size: vec2u) -> vec2i {
  return gridPixel(cell,size,stride);
}

${options.probes ? probeWGSL + probeTraceWGSL : cache ? "fn farLight(d: vec3f, list: u32, short: bool) -> vec3f { return distantRadiance(d, list); }" : ""}
${trace(cutouts === "test" ? "testCutouts" : "main")}${options.materialBinning ? "\n\n" + trace("traceHits") : ""}${split && bounce ? "\n\n" + trace("indirectLight") : ""}

${options.interleavedGI ? gradientWGSL : ""}
${options.interleavedAO ? occlusionWGSL(!!options.interleavedGI) : ""}
${resolveWGSL(grid, { bounce: !!bounce, colored, extraShadows, filterIrradiance, filterReflections,
  filterFull: options.filterFull ?? true, guide, recovery, interleavedAO: !!options.interleavedAO, interleavedGI: !!options.interleavedGI, probes: !!options.probes })}
`;
}
