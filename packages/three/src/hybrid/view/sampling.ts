import { record, type SamplingCounters } from "./counters.ts";
import type { RaySampling } from "../settings/options.ts";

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
${probes ? "  if (width >= 0.4) { return 0u; }" : "  if (params.diffuseRays == 0u || params.accumulates == 0u) { return count; }"}
  // (A little less, as 0.4 - 0.3 is rounded to just below a tenth.)
  return u32(ceil(f32(count) * mix(1.0, 0.25, saturate((width - 0.3) * 10.0)) - 1e-3));
}
`;

/** Counts samples, only where the application asks for it. */
export const tally = (counted: boolean, name: keyof SamplingCounters, value = "1u") => counted ? record(name, value) : "";
/** Counts the receiver of a cell, in the one pass that visits all the cells. */
export const tallyReceiver = (counted: boolean, adaptive: boolean) => tally(counted, "receivers") +
  (adaptive ? tally(counted, "cold", "u32(textureLoad(velocity,pixel,0).z < 2.0)") : "");

/** The sequence of every ray, and what the flags of a receiver say about its number of rays. */
export const samplingWGSL = (mode: RaySampling) => progressiveSequence + (mode === "adaptive" ? adaptiveWGSL : "");

/** The rays of an effect at a receiver that may have up to `limit` of them. */
export const rayBudget = (mode: RaySampling, effect: "occlusion" | "diffuse" | "reflection", limit: string) =>
  mode === "adaptive" ? `${effect}Count(${limit}, flags)` : limit;

// Two-dimensional temporal jitter of a stratified disk. Adding spatial
// rotations spreads the sample phases within the reconstruction footprint.
// The sequence advances even when the per-cell sample count changes.
const progressiveSequence = /* wgsl */ `
fn progressivePoint(i: u32, count: u32, cell: vec2u, stream: u32) -> vec2f {
  let shift = sobol_pair(params.frame, hash_hp(stream * 0x9e3779b9u));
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
// select shadow lights where each has a channel of its own. A missing
// history restores every contributing lobe.
const FULL_AO = 1u << 3u;
const FULL_DIFFUSE = 1u << 4u;
const SECOND_REFLECTION = 1u << 5u;
const FULL_REFLECTION = 1u << 6u;
const SECOND_DIFFUSE = 1u << 7u;
const SKIP_REFLECTION = 1u << 8u;
const FULL_BUDGET = 7u | FULL_AO | FULL_DIFFUSE | SECOND_DIFFUSE | FULL_REFLECTION | SECOND_REFLECTION;
fn shadowCount(limit: u32, flags: u32, slot: u32) -> u32 {
  return select(min(limit, 1u), limit, (flags & (1u << slot)) != 0u);
}
fn occlusionCount(limit: u32, flags: u32) -> u32 {
  return select(min(limit, 2u), limit, (flags & FULL_AO) != 0u);
}
fn diffuseCount(limit: u32, flags: u32) -> u32 {
  let base = select(1u, 2u, (flags & SECOND_DIFFUSE) != 0u);
  return select(min(limit, base), limit, (flags & FULL_DIFFUSE) != 0u);
}
fn reflectionCount(limit: u32, flags: u32) -> u32 {
  let base = select(1u, 2u, (flags & SECOND_REFLECTION) != 0u);
  let count = select(min(limit, base), limit, (flags & FULL_REFLECTION) != 0u);
  return select(count, 0u, (flags & SKIP_REFLECTION) != 0u);
}
`;
