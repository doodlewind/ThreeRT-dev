import { record as count, type SamplingCounters } from "./hybrid-counters.ts";

// Both modes share one sequence. Adaptive treats the configured sample
// counts as per-effect ceilings.
export type RaySampling = "sobol" | "adaptive";

// A 2×2 group of ray cells covers all four rows and columns of its 4×4
// footprint on every frame. Each individual cell still visits all four
// of its pixels over a cycle. No random texture or extra rays are needed.
export const interleavedPhaseWGSL = /* wgsl */ `
fn interleavedPhase(cell: vec2i, phase: i32) -> i32 {
  return phase ^ ((cell.x & 1) * 2 + (cell.y & 1));
}
`;

// Group the four phases of a 16×16 tile into separate 8×8 workgroups.
// Only the first group traces the coarse signals. XOR permutes each 2×2
// block around its selected pixel, preserving the exact ray coordinates.
// Leave partial tiles in raster order so padding never displaces a pixel.
export const groupedPhasesWGSL = /* wgsl */ `
fn groupRayPhases(thread: vec3u, size: vec2u) -> vec3u {
  let base = thread.xy / 16u * 16u;
  if (any(base + 16u > size)) { return thread; }
  let cell = vec2i(base / 2u + thread.xy % 8u);
  let selected = vec2u(gridPixel(cell, size, 2));
  let phase = thread.xy / 8u % 2u;
  return vec3u(selected ^ phase, 0u);
}
`;

// A rough lobe changes slowly across the picture, and the diffuse rays sample
// it too. With accumulated history it needs a quarter of the rays, as many as
// a grid at half the size has. Smooth lobes keep all of theirs.
export const reflectionLimitWGSL = (probes = false) => /* wgsl */ `
fn reflectionLimit(count: u32, width: f32) -> u32 {
${probes ? "  if (width >= 0.4) { return 0u; }" : "  if (params.bounce.x == 0.0 || params.history.z <= 0.0) { return count; }"}
  return u32(ceil(f32(count) * mix(1.0, 0.25, saturate((width - 0.3) * 10.0))));
}
`;

// Keep probe atomics out of all production shaders, including adaptive.
// `width` is the reflection lobe's, in the entry that traces reflections.
export function samplingWGSL(mode: RaySampling, probe: boolean, mixed = false, width = "") {
  const adaptive = mode === "adaptive";
  const record = (name: keyof SamplingCounters, value: string) =>
    probe ? count(name, value) : "";
  return {
    adaptive,
    declarations: progressiveSequence + (adaptive ? adaptiveWGSL : ""),
    // The emitter draw must not reuse the GGX pair.
    emitter: /* wgsl */ `
fn emitterPoint(cell: vec2u) -> vec2f {
  return progressivePoint(0u, 1u, cell, 31u);
}
`,
    budgets: `
    let ceilings = vec3u(u32(params.sampling.z), u32(params.bounce.x), u32(params.bounce.y));
    ${width ? "var" : "let"} limits = ${mixed ? "select(vec3u(0), ceilings, vec3<bool>(traceShadow, traceDiffuse, traceReflection))" : "ceilings"};
    let allowed = limits.z;
    ${width ? `limits.z = reflectionLimit(limits.z, ${width});` : ""}
    ${adaptive ? `let motion = textureLoad(velocity,pixel,0);
    let flags = u32(motion.w);
    var counts = sampleCountsFor(limits, flags);` : "var counts = limits;"}
    ${record("receivers","1u")}
    ${adaptive ? record("cold","select(0u,1u,motion.z < 2.0)") : ""}
    ${record("aoRays","counts.x")}
    ${record("aoLimit","limits.x")}`,
    indirect: `
    ${record("diffuseRays","counts.y")}
    ${record("diffuseLimit","limits.y")}
    ${adaptive ? record("reflectionBypasses", "u32(allowed > 0u && counts.z == 0u)") : ""}
    ${record("reflectionSamples","counts.z")}
    ${record("reflectionLimit","limits.z")}
    ${record("singleReflection","select(0u,1u,counts.z == 1u)")}
    ${record("fullReflection","select(0u,1u,counts.z > 0u && counts.z == limits.z)")}`,
    shadow: `let ceiling = select(u32(params.sampling.y), 1u, radius == 0.0);
  let count = ${adaptive ? "shadowCount(ceiling, flags, lightIndex)" : "ceiling"};
  ${record("shadowRays","count")}
  ${record("shadowLimit","ceiling")}`,
  };
}

// Two-dimensional temporal jitter of a stratified disk. Adding spatial
// rotations spreads the sample phases within the reconstruction footprint.
// The sequence advances even when the per-cell sample count changes.
const progressiveSequence = /* wgsl */ `
fn progressivePoint(i: u32, count: u32, cell: vec2u, stream: u32) -> vec2f {
  let shift = sobol_pair(u32(params.radii.w), hash_hp(stream * 0x9e3779b9u));
  let p = vec2f(cell);
  let offsets = fract(52.982 * fract(vec2f(dot(p,vec2f(0.00583715,-0.06711056)), dot(p,vec2f(0.06711056,0.00583715)))));
  let sample = fract(shift + offsets);
  return vec2f((f32(i) + sample.x) / f32(count), sample.y + f32(i)*0.381966);
}
fn disk(i: u32, count: u32, cell: vec2u, stream: u32) -> vec2f {
  let pair = progressivePoint(i, count, cell, stream);
  let angle = pair.y * (-2.0 * PI);
  return sqrt(pair.x) * vec2f(cos(angle), sin(angle));
}
fn specularPoint(i: u32, count: u32, cell: vec2u) -> vec2f {
  return progressivePoint(i,count,cell,5u);
}
`;

export const adaptiveWGSL = /* wgsl */ `
// velocity.w stores a 9-bit mask exactly in binary16. The low three bits
// select shadow lights. A missing history restores every contributing lobe.
const FULL_AO = 1u << 3u;
const FULL_DIFFUSE = 1u << 4u;
const SECOND_REFLECTION = 1u << 5u;
const FULL_REFLECTION = 1u << 6u;
const SECOND_DIFFUSE = 1u << 7u;
const SKIP_REFLECTION = 1u << 8u;
const FULL_BUDGET = 7u | FULL_AO | FULL_DIFFUSE | SECOND_DIFFUSE | FULL_REFLECTION | SECOND_REFLECTION;
fn shadowCount(limit: u32, flags: u32, light: u32) -> u32 {
  return select(min(limit, 1u), limit, (flags & (1u << light)) != 0u);
}
fn sampleCountsFor(limit: vec3u, flags: u32) -> vec3u {
  let ao = select(min(limit.x, 2u), limit.x, (flags & FULL_AO) != 0u);
  let base = select(1u, 2u, (flags & SECOND_DIFFUSE) != 0u);
  let diffuse = select(min(limit.y, base), limit.y, (flags & FULL_DIFFUSE) != 0u);
  let spec = select(select(min(limit.z, 1u), min(limit.z, 2u), (flags & SECOND_REFLECTION) != 0u),
    limit.z, (flags & FULL_REFLECTION) != 0u);
  return vec3u(ao, diffuse, select(spec, 0u, (flags & SKIP_REFLECTION) != 0u));
}
`;
