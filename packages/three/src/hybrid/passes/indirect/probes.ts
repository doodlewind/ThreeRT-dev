/// <reference types="@webgpu/types" />
import { raysWGSL, shadowQuery } from "../hits/alpha.ts";
import { counterWGSL } from "../../shared/counters.ts";
import type { Resources } from "../../graph/graph.ts";
import type { HybridStats } from "../../settings/options.ts";
import { lightPastWGSL, previousPoseWGSL } from "../history/history.ts";
import { historyWGSL } from "../history/history-filter.ts";
import { pixelsWGSL } from "../../shared/pixels.ts";
import { RadianceCache, radianceWGSL } from "./radiance.ts";
import { directionsWGSL } from "../../shared/directions.ts";
import type { Feature, FeatureSetup, FeatureView } from "../../view/feature.ts";
import type { EffectShader, FeatureSwitches, ViewProgram } from "../../shared/program.ts";
import type { ViewRecording } from "../../shared/recording.ts";
import type { QueueFrame, RayCells } from "../hits/hit-queue.ts";
import { hitQueueWGSL } from "../hits/hit-queue-wgsl.ts";
import { leavesProxy, rayOriginWGSL } from "../shadows/shadows.ts";
import { coarseWorld, surfaceWorld, worldBytes, worldPasses, WorldProbes, worldTraceWGSL, worldWGSL } from "./world-probes.ts";

// Diffuse light from probes on the visible surfaces. A probe stands on one
// pixel of every 16×16, or of every 32×32 with diffuse rays at half resolution.
// It sends 64 rays over the sphere, more of them where light came from in the
// last frame. Probes share their light with those beside them direction by
// direction, and a pixel takes the light that falls on its own normal from the
// four around it.
const closest = 16;
/** Pixels from one probe to the next, the same in every frame of a renderer. */
export const probeSpacing = ({ rays }: FeatureSetup["plan"]) => closest * rays.own.grid.diffuse;
/** Where the probes of the view stand farther apart, those in the world send fewer rays. */
const worldOf = (spacing: number) => spacing > closest ? coarseWorld : surfaceWorld;
const resolution = 8;
const texels = resolution * resolution;
const extraSamples = 8;
// In this order. The world probes come between the places of the probes and
// their rays, which end where the light of the world probes takes over.
const steps = [
  ["placeProbes", "tiles", "probe places"], ["markProbes", "samples", "probe gaps"], ["spawnProbes", "samples", "added probes"],
  ["settleProbes", 1, "probe count"], ["surveyProbes", "probes", "probe lobes"], ["traceProbes", "probes", "probe rays"],
  ["filterProbes0", "probes", "probe filter 1"], ["filterProbes1", "probes", "probe filter 2"], ["filterProbes2", "probes", "probe filter 3"],
  ["sumProbes", "probes", "probe irradiance"],
] as const;
const passes = Object.fromEntries(steps.map(([name, , label]) => [name, label])) as Record<typeof steps[number][0], string>;
/** With a queue, the hits of the rays are shaded in the order of their materials. */
const queuedPasses = { shadeProbes: "shade probe hits", gatherProbes: "probe light" };
const headBytes = 48;
const slotBytes = 2 * 32 + 7 * 16 + 4 * texels * 8 + 4 * (2 + extraSamples + 9 + 2 + 3);
// A pixel lies between the probes of four tiles, so there are two each way at least.
const tilesOf = (width: number, height: number, spacing: number) => Math.max(Math.ceil(width / spacing), 2) * Math.max(Math.ceil(height / spacing), 2);

// Half as many again can be added where the even ones miss a surface.
const mostOf = (width: number, height: number, spacing: number) => Math.ceil(tilesOf(width, height, spacing) * 1.5);
const bytesOf = (width: number, height: number, spacing: number) => headBytes + mostOf(width, height, spacing) * slotBytes;
/** The probes as cells of the queue. */
export const probeCells = (width: number, height: number, spacing: number): RayCells => ({ width: mostOf(width, height, spacing), height: 1, samples: texels });

export class ScreenProbes implements Feature {
  /** This table and the one of the world probes, and the movement of what a ray hits. */
  static readonly tables = 3;

  static create({ device, options, plan, diffuse }: FeatureSetup) {
    return diffuse && options.screenProbes !== false ? new ScreenProbes(device, probeSpacing(plan)) : undefined;
  }

  static shaders(view: ViewProgram): EffectShader[] {
    return [{ label: "probes", code: probeRaysWGSL(view),
      passes: { ...passes, ...(view.materialBinning && queuedPasses), ...worldPasses(worldOf(view.probeSpacing)) } }];
  }

  private readonly device: GPUDevice;
  private readonly spacing: number;
  private readonly world: WorldProbes;
  private buffer?: GPUBuffer;
  private indirect?: GPUBuffer;

  constructor(device: GPUDevice, spacing: number) {
    this.device = device;
    this.spacing = spacing;
    this.world = new WorldProbes(device, worldOf(spacing));
  }

  wanted() { return true; }

  allowed({ buffers, limits, width, height, stats }: FeatureView, { radianceCache }: FeatureSwitches) {
    const fits = buffers + RadianceCache.tables + ScreenProbes.tables <= limits.maxStorageBuffersPerShaderStage &&
      Math.max(worldBytes, bytesOf(width, height, this.spacing)) <= Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
    stats.screenProbesReason = !radianceCache ? "radiance-cache" : fits ? null : "storage-limit";
    return !stats.screenProbesReason;
  }

  /** The tables, with what the last frame left in them. */
  begin({ graph, width, height }: ViewRecording) {
    const size = bytesOf(width, height, this.spacing);
    if (this.buffer?.size !== size) {
      this.buffer?.destroy();
      this.buffer = this.device.createBuffer({ label: "ThreeRT screen probes", size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    }
    this.indirect ??= this.device.createBuffer({ size: 12, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    return { probeTable: graph.import("screen probes", this.buffer), worldTable: this.world.table(graph) };
  }

  record(view: ViewRecording, resources: Resources & ReturnType<ScreenProbes["begin"]>, queue?: QueueFrame) {
    const { graph } = view, kernels = view.kernels<typeof passes & typeof queuedPasses>(), tiles = tilesOf(view.width, view.height, this.spacing), { probeTable } = resources;
    const count = graph.import("probe count", this.indirect!);
    graph.addClear(probeTable, 0, 16);
    for (const [name, size] of steps) {
      const kernel = kernels[name];
      // Indirect arguments must not alias a writable storage binding.
      if (name === "surveyProbes") graph.addBufferCopy(probeTable, 0, count, 12);
      if (name === "traceProbes") this.world.record(view, resources, visit => graph.addDispatchIndirect(visit, resources, count));
      if (queue && name === "traceProbes") {
        // The second grid of the queue.
        queue.run(1, { trace: kernel, shade: kernels.shadeProbes, light: kernels.gatherProbes }, resources, (pass, inputs, w, _, whole) => {
          if (whole) graph.addDispatchIndirect(pass, inputs, count);
          else graph.addDispatch(pass, inputs, w);
        });
      } else if (size === "probes") graph.addDispatchIndirect(kernel, resources, count);
      else graph.addDispatch(kernel, resources, size === "tiles" ? Math.ceil(tiles / 64) : size === "samples" ? Math.ceil(tiles * extraSamples / 64) : size);
    }
  }

  // The probes on the surfaces keep their light with the pixels.
  rest() { this.world.invalidate(); }
  invalidate() { this.world.invalidate(); }
  lightJumped() { this.world.invalidate(); }

  report(stats: HybridStats) { stats.screenProbeBytes = (this.buffer?.size ?? 0) + this.world.bytes; }

  dispose() {
    this.buffer?.destroy();
    this.indirect?.destroy();
    this.world.dispose();
  }
}

export const probeShareWGSL = /* wgsl */ `
// A rough reflection has the light of the probes. Rays take over from here to a smoother surface.
fn probeShare(rough: f32) -> f32 { return 1.0 - saturate((0.4 - rough) * 10.0); }
`;

/** The light of the probes at a pixel, for whoever takes it. */
export const probeLookupWGSL = (view: ViewProgram) => /* wgsl */ `
${directionsWGSL()}
struct Probe {
  // A negative depth means that nothing here takes light.
  position: vec3f, depth: f32,
  normal: vec3f, pixel: u32,
}
struct ProbeView { size: vec2u, stamp: u32, count: u32 }
// The probe of a tile, or one that was added.
struct ProbeSlot {
  // This frame and the last one take turns.
  probes: array<Probe, 2>,
  sums: array<vec4f, 7>,
  // Radiance with the hit distance, which is negative without a ray.
  traced: array<vec2u, ${texels}>,
  scratch: array<vec2u, ${texels}>,
  kept: array<array<vec2u, ${texels}>, 2>,
  // Samples of a tile that no probe around it covers, then the probes added there.
  mask: atomic<u32>, added: atomic<u32>,
  list: array<u32, ${extraSamples}>,
  // How much each direction matters to the pixels around, whether most of them are new, and the share of the rays that
  // hit something in motion.
  lobe: array<f32, 9>, fresh: u32, moving: f32,
}
struct ProbeTable {
  groups: array<atomic<u32>, 3>, extra: atomic<u32>,
  views: array<ProbeView, 2>,
  slots: array<ProbeSlot>,
}
@group(0) var<storage, read_write> probeTable: ProbeTable;
const PROBE_SPACING = ${view.probeSpacing}u;
const PROBE_FAR = 65504.0;
const PROBE_LEAST = 0.01;
const PROBE_DEPTH_WEIGHT = -10000.0;

fn probeNow() -> u32 { return params.frame & 1u; }
fn probeGrid() -> vec2u { return max((textureDimensions(depth) + PROBE_SPACING - 1u) / PROBE_SPACING, vec2u(2u)); }
fn probeNoise(v: vec3u) -> vec2u {
  var p = v * 1664525u + 1013904223u;
  p.x += p.y * p.z; p.y += p.z * p.x; p.z += p.x * p.y;
  p.x += p.y * p.z; p.y += p.z * p.x; p.z += p.x * p.y;
  return p.xy >> vec2u(16u);
}
fn probeSequence(i: u32, count: u32, seed: vec2u) -> vec2f {
  return vec2f(fract(f32(i) / f32(count) + f32(seed.x) / 65536.0), f32((reverseBits(i) >> 16u) ^ seed.y) / 65536.0);
}
fn probeJitter(frame: u32) -> vec2u { return vec2u(probeSequence(frame % 8u, 8u, vec2u(0)) * f32(PROBE_SPACING)); }

// The cosine lobe around a normal.
fn probeLobe(n: vec3f) -> array<f32, 9> {
  var b = probeBasis(n);
  for (var i = 0u; i < 9u; i++) { b[i] *= select(select(PI / 4.0, 2.0 * PI / 3.0, i < 4u), PI, i == 0u); }
  return b;
}

fn probeOnPixel(p: vec2i, size: vec2u) -> Probe {
  let z = textureLoad(depth, p, 0);
  let material = receiver(p);
  if (z >= 1.0 || material.w < 0.0) { return Probe(vec3f(0), -1.0, vec3f(0, 1, 0), u32(p.x) | (u32(p.y) << 16u)); }
  let world = unproject(p, size, z);
  return Probe(world.xyz, abs(world.w), normalize(material.xyz), u32(p.x) | (u32(p.y) << 16u));
}
// The tile of a probe. One on the border can stand outside of its own.
fn probeTile(index: u32, probe: Probe) -> vec2u {
  let grid = probeGridNow();
  if (index < grid.x * grid.y) { return vec2u(index % grid.x, index / grid.x); }
  return (probePixel(probe) - probeJitter(params.frame)) / PROBE_SPACING;
}
fn probeGridNow() -> vec2u { return probeTable.views[probeNow()].size; }
fn probePixel(probe: Probe) -> vec2u { return vec2u(probe.pixel & 0xffffu, probe.pixel >> 16u); }

struct ProbeCorners { tile: vec2u, weights: vec4f, fallback: vec4f }
fn probeCorners(p: vec2f, offset: vec2f, at: Probe, size: vec2u) -> ProbeCorners {
  let grid = probeGrid();
  let coordinate = vec2u(clamp(p - vec2f(probeJitter(params.frame)) + offset, vec2f(0), vec2f(size) - 1.0));
  let tile = min(coordinate / PROBE_SPACING, grid - 2u);
  // Nothing stands beyond the last probe: what lies there has its light.
  let t = min((vec2f(coordinate) - vec2f(tile * PROBE_SPACING) + 1.0) / f32(PROBE_SPACING + 2u), vec2f(1));
  let area = vec4f((1.0 - t.y) * (1.0 - t.x), (1.0 - t.y) * t.x, t.y * (1.0 - t.x), t.y * t.x);
  var close = vec4f(0);
  var loosely = vec4f(0);
  for (var i = 0u; i < 4u; i++) {
    let corner = tile + vec2u(i & 1u, i >> 1u);
    let index = corner.y * grid.x + corner.x;
    let far = probeTable.slots[index].probes[probeNow()].depth;
    if (far <= 0.0) { continue; }
    let gap = dot(probeTable.slots[index].probes[probeNow()].position - at.position, at.normal) / at.depth;
    close[i] = exp2(PROBE_DEPTH_WEIGHT * gap * gap);
    loosely[i] = exp2(0.1 * PROBE_DEPTH_WEIGHT * gap * gap);
  }
  return ProbeCorners(tile, area * close, area * loosely);
}
// The weight of an added probe, then the one to fall back on.
fn probeAddedWeight(p: vec2f, at: Probe, other: Probe) -> vec2f {
  let gap = dot(other.position - at.position, at.normal) / at.depth;
  let away = abs(vec2f(probePixel(other)) - p);
  let corner = 1.0 - saturate(min(away.x, away.y) / f32(PROBE_SPACING));
  return exp2(vec2f(1.0, 0.1) * PROBE_DEPTH_WEIGHT * gap * gap) * corner;
}

struct ProbeSet { index: vec4u, weights: vec4f }
fn probesAround(p: vec2i, at: Probe, size: vec2u) -> ProbeSet {
  // Move the lookup by up to a probe, on the same plane. The history averages the grid away.
  let width = mix(1.0, 0.5, saturate((at.depth - 5.0) / 5.0));
  let shift = (progressivePoint(0u, 1u, vec2u(p), 45u) * 2.0 - 1.0) * f32(PROBE_SPACING) * width;
  let moved = vec2i(clamp(vec2f(p) + shift, vec2f(0), vec2f(size) - 1.0));
  var offset = vec2f(0);
  let z = textureLoad(depth, moved, 0);
  if (z < 1.0) {
    let gap = dot(unproject(moved, size, z).xyz - at.position, at.normal) / at.depth;
    if (exp2(-1e6 * gap * gap) > 0.01) { offset = shift; }
  }
  let corners = probeCorners(vec2f(p), offset, at, size);
  let grid = probeGrid();
  var weights = corners.weights;
  var fallback = corners.fallback;
  var index: vec4u;
  for (var i = 0u; i < 4u; i++) {
    let corner = corners.tile + vec2u(i & 1u, i >> 1u);
    let tile = corner.y * grid.x + corner.x;
    index[i] = tile;
    if (weights[i] >= PROBE_LEAST) { continue; }
    for (var k = 0u; k < atomicLoad(&probeTable.slots[tile].added); k++) {
      let other = probeTable.slots[tile].list[k];
      let w = probeAddedWeight(vec2f(p), at, probeTable.slots[other].probes[probeNow()]);
      if (w.x > weights[i]) { weights[i] = w.x; fallback[i] = w.y; index[i] = other; }
    }
  }
  if (dot(weights, vec4f(1)) < PROBE_LEAST) { weights = fallback; }
  let total = dot(weights, vec4f(1));
  return ProbeSet(index, select(vec4f(0), weights / max(total, PROBE_LEAST), total >= PROBE_LEAST));
}
fn probeIrradiance(probes: ProbeSet, n: vec3f) -> vec3f {
  let lobe = probeLobe(n);
  let a = vec4f(lobe[0], lobe[1], lobe[2], lobe[3]);
  let b = vec4f(lobe[4], lobe[5], lobe[6], lobe[7]);
  var light = vec3f(0);
  for (var i = 0u; i < 4u; i++) {
    if (probes.weights[i] <= 0.0) { continue; }
    let at = probes.index[i];
    var sum = probeTable.slots[at].sums[6].rgb * lobe[8];
    for (var c = 0u; c < 3u; c++) { sum[c] += dot(probeTable.slots[at].sums[2u * c], a) + dot(probeTable.slots[at].sums[2u * c + 1u], b); }
    light += sum * probes.weights[i];
  }
  return max(vec3f(0), 4.0 * PI * light);
}
fn probeLight(probes: ProbeSet, d: vec3f) -> vec3f {
  let at = probeCoordinate(d) * ${resolution}.0 - 0.5;
  let base = vec2i(floor(at));
  let t = at - floor(at);
  var light = vec3f(0);
  for (var k = 0u; k < 4u; k++) {
    let corner = vec2u(k & 1u, k >> 1u);
    let area = select(1.0 - t.x, t.x, corner.x == 1u) * select(1.0 - t.y, t.y, corner.y == 1u);
    let texel = probeWrap(base + vec2i(corner), ${resolution});
    for (var i = 0u; i < 4u; i++) {
      if (probes.weights[i] <= 0.0) { continue; }
      light += halves(probeTable.slots[probes.index[i]].kept[probeNow()][texel]).rgb * area * probes.weights[i];
    }
  }
  return light;
}
${probeShareWGSL}
// How much of the gloss belongs into the traced reflection. With a history the two add up apart from each other and
// meet in the picture, so there the probes only stand in for rays that a pixel has none of.
fn glossHere(rough: f32, traced: bool) -> f32 {
  let share = probeShare(rough);
  if (params.probesAccumulate != 0u) { return select(1.0, 0.0, traced || share >= 1.0); }
  return select(1.0, share, traced);
}
fn probeGloss(p: vec2i, probes: ProbeSet, at: Probe, lobe: vec4f, irradiance: vec3f) -> vec3f {
  let even = saturate((lobe.w - 0.7) * 10.0);
  if (even >= 1.0) { return irradiance / PI; }
  let rough = max(lobe.w, 0.2);
  let a = rough * rough;
  let view = normalize(params.eye - at.position * params.perspective);
  let n = select(at.normal, lobe.xyz, dot(view, lobe.xyz) > 0.0);
  let frame = basis(n);
  let nv = clamp(dot(n, view), 1e-4, 1.0);
  let seed = probeNoise(vec3u(vec2u(p), params.frame % 8u));
  let white = onScreen(1.0);
  var sum = vec4f(0);
  for (var i = 0u; i < 4u; i++) {
    let u = probeSequence(i, 4u, seed);
    let h = sample_vndf(view, frame, a, u.x, (u.y - 0.5) * 0.9 + 0.5);
    let d = reflect(-view, h);
    let nl = dot(n, d);
    if (nl <= 0.0) { continue; }
    let w = 2.0 * (nv + sqrt(mix(nv * nv, 1.0, a * a))) * nl * vis_smith_joint_approx(a * a, nv, nl);
    let light = probeLight(probes, d);
    sum += vec4f(light / (white + probeLuminance(light)), 1.0) * w;
  }
  let light = sum.rgb / max(sum.w, 1e-6);
  return mix(light * white / max(1e-3, 1.0 - probeLuminance(light)), irradiance / PI, even);
}
`;

/** For how many frames the light at a pixel has added up. The alpha of the gloss keeps it. */
const probeCountWGSL = /* wgsl */ `
const PROBE_FRAMES = 10.0;
// Light that comes from something in motion is soon out of date, so the haste takes a share of the frames away.
struct ProbeCount { frames: f32, haste: f32 }
fn probeCountPack(count: ProbeCount) -> f32 { return ceil(count.haste * 15.0) * 16.0 + count.frames; }
fn probeCountUnpack(v: f32) -> ProbeCount { return ProbeCount(v - floor(v / 16.0) * 16.0, floor(v / 16.0) / 15.0); }
// What the last frame left at the four pixels, with this frame counted.
fn probeCountBefore(image: texture_2d<f32>, p: vec2i, motion: vec2f) -> ProbeCount {
  let past = pastOf(p, motion);
  if (all(past.weights <= vec4f(0)) || params.diffuseAge < 2.0) { return ProbeCount(0.0, 0.0); }
  var count = ProbeCount(1.0, 0.0);
  for (var i = 0u; i < 4u; i++) {
    if (past.weights[i] <= 0.0) { continue; }
    let one = probeCountUnpack(textureLoad(image, pastPixel(past, i), 0).a);
    count.frames += one.frames * past.weights[i];
    count.haste += one.haste * past.weights[i];
  }
  count.frames = min(count.frames, PROBE_FRAMES);
  return count;
}
`;

const passesWGSL = /* wgsl */ `
@compute @workgroup_size(64)
fn placeProbes(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth);
  let grid = probeGrid();
  if (id.x >= grid.x * grid.y) { return; }
  let tile = vec2u(id.x % grid.x, id.x / grid.x);
  let p = min(tile * PROBE_SPACING + probeJitter(params.frame), size - 1u);
  probeTable.slots[id.x].probes[probeNow()] = probeOnPixel(vec2i(p), size);
  atomicStore(&probeTable.slots[id.x].mask, 0u);
  atomicStore(&probeTable.slots[id.x].added, 0u);
}

// Eight more pixels of every tile. Those that no probe covers may get their own.
fn probeSample(tile: vec2u, i: u32) -> vec2u {
  let frame = params.frame % 8u;
  let offset = vec2u(probeSequence(i, ${extraSamples}u, probeNoise(vec3u(tile, frame))) * f32(PROBE_SPACING));
  return tile * PROBE_SPACING + probeJitter(frame) + min(offset, vec2u(PROBE_SPACING - 1u));
}
@compute @workgroup_size(64)
fn markProbes(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth);
  let grid = probeGrid();
  let index = id.x / ${extraSamples}u;
  if (index >= grid.x * grid.y) { return; }
  let p = probeSample(vec2u(index % grid.x, index / grid.x), id.x % ${extraSamples}u);
  if (any(p >= size)) { return; }
  let at = probeOnPixel(vec2i(p), size);
  if (at.depth <= 0.0) { return; }
  if (dot(probeCorners(vec2f(p), vec2f(0), at, size).weights, vec4f(1)) < PROBE_LEAST) {
    atomicOr(&probeTable.slots[index].mask, 1u << (id.x % ${extraSamples}u));
  }
}
@compute @workgroup_size(64)
fn spawnProbes(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth);
  let grid = probeGrid();
  let index = id.x / ${extraSamples}u;
  let own = id.x % ${extraSamples}u;
  if (index >= grid.x * grid.y || (atomicLoad(&probeTable.slots[index].mask) & (1u << own)) == 0u) { return; }
  let p = probeSample(vec2u(index % grid.x, index / grid.x), own);
  let at = probeOnPixel(vec2i(p), size);
  let coordinate = vec2u(clamp(vec2f(p) - vec2f(probeJitter(params.frame)), vec2f(0), vec2f(size) - 1.0));
  let first = min(coordinate / PROBE_SPACING, grid - 2u);
  // An earlier sample may cover this one already.
  var weights = vec4f(0);
  for (var i = 0u; i < 4u; i++) {
    let corner = first + vec2u(i & 1u, i >> 1u);
    var mask = atomicLoad(&probeTable.slots[corner.y * grid.x + corner.x].mask);
    while (mask != 0u) {
      let other = firstTrailingBit(mask);
      mask ^= 1u << other;
      if (other >= own) { break; }
      weights[i] = max(weights[i], probeAddedWeight(vec2f(p), at, probeOnPixel(vec2i(probeSample(corner, other)), size)).x);
      if (dot(weights, vec4f(1)) >= PROBE_LEAST) { return; }
    }
  }
  let place = atomicAdd(&probeTable.extra, 1u);
  let tiles = grid.x * grid.y;
  if (place >= tiles / 2u) { return; }
  probeTable.slots[tiles + place].probes[probeNow()] = at;
  probeTable.slots[index].list[atomicAdd(&probeTable.slots[index].added, 1u)] = tiles + place;
}
@compute @workgroup_size(1)
fn settleProbes() {
  let grid = probeGrid();
  let tiles = grid.x * grid.y;
  let count = tiles + min(atomicLoad(&probeTable.extra), tiles / 2u);
  probeTable.views[probeNow()] = ProbeView(grid, params.frame + 1u, count);
  atomicStore(&probeTable.groups[0], count);
  atomicStore(&probeTable.groups[1], 1u);
  atomicStore(&probeTable.groups[2], 1u);
}

var<workgroup> surveyed: array<array<f32, 9>, 64>;
var<workgroup> surveyedPixels: array<vec2u, 64>; // counted, and new to the picture
// The normals of the pixels around that share the surface of the probe.
@compute @workgroup_size(64)
fn surveyProbes(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let size = textureDimensions(depth);
  let probe = probeTable.slots[group.x].probes[probeNow()];
  let cell = vec2u(lane % 8u, lane / 8u);
  let center = all(cell == vec2u(4u));
  var offset = ((vec2f(cell) + 0.5) / 8.0 * 2.0 - 1.0) * f32(PROBE_SPACING);
  if (center) { offset = vec2f(0); }
  let p = vec2i(clamp(vec2f(probePixel(probe)) + 0.5 + offset, vec2f(0), vec2f(size) - 1.0));
  surveyedPixels[lane] = vec2u(0);
  if (probe.depth > 0.0) {
    let at = probeOnPixel(p, size);
    if (at.depth > 0.0) {
      let gap = dot(probe.position - at.position, at.normal) / probe.depth;
      if (center || exp2(PROBE_DEPTH_WEIGHT * gap * gap) > 0.01) {
        surveyed[lane] = probeLobe(at.normal);
        var frames = lightAge(p) - 1.0;
        if (params.probesAccumulate != 0u) { frames = probeCountBefore(lastGloss, p, textureLoad(velocity, p, 0).xy).frames; }
        surveyedPixels[lane] = vec2u(1u, select(0u, 1u, frames < 4.0));
      }
    }
  }
  workgroupBarrier();
  if (lane > 9u) { return; }
  var sum = 0.0;
  var pixels = vec2u(0);
  for (var i = 0u; i < 64u; i++) {
    if (surveyedPixels[i].x != 0u && lane < 9u) { sum += surveyed[i][lane]; }
    pixels += surveyedPixels[i];
  }
  if (lane < 9u) { probeTable.slots[group.x].lobe[lane] = sum / f32(max(1u, pixels.x)); }
  else { probeTable.slots[group.x].fresh = select(0u, 1u, f32(pixels.y) >= 0.4 * f32(pixels.x)); }
}

// Each asks for the world probes around it.
@compute @workgroup_size(8)
fn markWorld(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let probe = probeTable.slots[group.x].probes[probeNow()];
  if (probe.depth > 0.0) { worldMark(probe.position, lane); }
}
@compute @workgroup_size(8)
fn spreadWorld(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let probe = probeTable.slots[group.x].probes[probeNow()];
  if (probe.depth > 0.0) { worldSpread(probe.position, lane, probeTable.slots[group.x].lobe); }
}

const PROBES_AROUND = array<vec2i, 12>(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1),
  vec2i(-2, 0), vec2i(2, 0), vec2i(0, -2), vec2i(0, 2), vec2i(-1, 1), vec2i(1, 1), vec2i(-1, -1), vec2i(1, -1));
// A direction of every probe averages with the same one of the four probes
// beside it, where that light comes from nearly the same place.
fn probeNeighbours(index: u32, texel: u32, own: vec4f, pass_: u32) -> vec3f {
  let now = probeNow();
  let grid = probeTable.views[now].size;
  let probe = probeTable.slots[index].probes[now];
  let tile = probeTile(index, probe);
  let d = probeDirection((vec2f(vec2u(texel % ${resolution}u, texel / ${resolution}u)) + progressivePoint(0u, 1u, tile, 41u)) / ${resolution}.0);
  // Where the history gets shorter, more of the probes around stand in for it.
  let moving = probeTable.slots[index].moving > 0.01;
  let relaxed = moving || probeTable.slots[index].fresh != 0u;
  var sum = select(vec4f(0), vec4f(own.rgb, 1.0), own.w >= 0.0);
  for (var i = 0u; i < select(4u, 12u, moving); i++) {
    let at = vec2i(tile) + PROBES_AROUND[i];
    if (any(at < vec2i(0)) || any(at >= vec2i(grid))) { continue; }
    let next = u32(at.y) * grid.x + u32(at.x);
    let far = probeTable.slots[next].probes[now].depth;
    if (far < 0.0) { continue; }
    let gap = (far - probe.depth) / probe.depth;
    var w = exp2(-1000.0 * gap * gap);
    if (w <= 0.0) { continue; }
    var light: vec4f;
    if (pass_ == 1u) { light = halves(probeTable.slots[next].scratch[texel]); }
    else { light = halves(probeTable.slots[next].traced[texel]); }
    if (light.w < 0.0) { continue; }
    if (!relaxed) {
      // Its hit is no further than ours, or distant light would fill a contact shadow.
      let reach = select(light.w, min(light.w, own.w), own.w >= 0.0);
      let toHit = probeTable.slots[next].probes[now].position + d * reach - probe.position;
      let angle = acos(clamp(dot(toHit, d) / max(length(toHit), 1e-6), -1.0, 1.0));
      w *= 1.0 - saturate(angle / (10.0 * PI / 180.0));
    }
    sum += vec4f(light.rgb, 1.0) * w;
  }
  return sum.rgb / max(sum.w, 1e-6);
}
${[["traced", "scratch"], ["scratch", "traced"], ["traced", "kept[probeNow()]"]].map(([from, to], i) => `
@compute @workgroup_size(64)
fn filterProbes${i}(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let own = halves(probeTable.slots[group.x].${from}[lane]);
  var light = vec3f(0);
  if (probeTable.slots[group.x].probes[probeNow()].depth > 0.0) { light = probeNeighbours(group.x, lane, own, ${i}u); }
  probeTable.slots[group.x].${to}[lane] = pack(vec4f(light, own.w));
}`).join("\n")}

var<workgroup> probeRadiance: array<vec3f, 64>;
var<workgroup> probeSums: array<vec3f, 9>;
@compute @workgroup_size(64)
fn sumProbes(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  probeRadiance[lane] = halves(probeTable.slots[group.x].kept[probeNow()][lane]).rgb;
  workgroupBarrier();
  if (lane < 9u) {
    var sum = vec3f(0);
    for (var i = 0u; i < 64u; i++) {
      let d = probeDirection((vec2f(vec2u(i % ${resolution}u, i / ${resolution}u)) + 0.5) / ${resolution}.0);
      var along = probeBasis(d);
      sum += probeRadiance[i] * along[lane];
    }
    probeSums[lane] = sum / 64.0;
  }
  workgroupBarrier();
  if (lane != 0u) { return; }
  for (var c = 0u; c < 3u; c++) {
    probeTable.slots[group.x].sums[2u * c] = vec4f(probeSums[0][c], probeSums[1][c], probeSums[2][c], probeSums[3][c]);
    probeTable.slots[group.x].sums[2u * c + 1u] = vec4f(probeSums[4][c], probeSums[5][c], probeSums[6][c], probeSums[7][c]);
  }
  probeTable.slots[group.x].sums[6] = vec4f(probeSums[8], 0.0);
}

`;

const traceWGSL = (leaves: boolean) => /* wgsl */ `
// The brightest light of one ray, as bright as ten on the screen.
fn probeCeiling() -> f32 { return onScreen(10.0); }
var<workgroup> probeChance: array<f32, 64>;
var<workgroup> probeOrder: array<u32, 64>;
// Fixed point: three colours, the number of rays and the nearest hit.
var<workgroup> probeGathered: array<array<atomic<u32>, 5>, 64>;
const PROBE_LEAST_CHANCE = 0.1;

// The rays that meet something in motion. One that covers a quarter of a texel counts one, the others four.
var<workgroup> probeMoving: atomic<u32>;
// How far a point came since the last frame.
fn stepLength(x: vec4f, y: vec4f, z: vec4f, p: vec3f, pose: vec4f) -> f32 { return distance(p, vec3f(dot(x, pose), dot(y, pose), dot(z, pose))); }
fn hitSpeed(p: vec3f, slot: u32) -> f32 {
  if (slot >= arrayLength(&movers)) { return 0.0; }
  let row = u32(movers[slot]);
  if (row == 0u) { return 0.0; }
  let moved = movement[row - 1u];
  return stepLength(moved.x, moved.y, moved.z, p, vec4f(p, 1));
}

// The light from a direction in the last frame.
fn probeBefore(probe: Probe, texel: u32) -> f32 {
  let now = probeNow();
  let size = vec2f(textureDimensions(depth));
  let old = probeTable.views[1u - now];
  let at = vec2f(probePixel(probe)) + 0.5 + textureLoad(velocity, vec2i(probePixel(probe)), 0).xy;
  let frame = params.frame;
  var sum = vec4f(0);
  if (params.hasPreviousView != 0u && old.stamp == frame && all(old.size == probeGrid()) && all(at >= vec2f(-0.5)) && all(at <= size + 0.5)) {
    let first = (at - vec2f(probeJitter(frame + 7u)) - 0.5) / f32(PROBE_SPACING);
    for (var i = 0u; i < 4u; i++) {
      let tile = vec2u(clamp(first + vec2f(vec2u(i & 1u, i >> 1u)), vec2f(0), vec2f(old.size) - 1.0));
      let index = tile.y * old.size.x + tile.x;
      if (probeTable.slots[index].probes[1u - now].depth < 0.0) { continue; }
      let gap = dot(probeTable.slots[index].probes[1u - now].position - probe.position, probe.normal) / probe.depth;
      if (exp2(-10000.0 * gap * gap) > 0.1) { sum += vec4f(halves(probeTable.slots[index].kept[1u - now][texel]).rgb, 1.0); }
    }
  }
  var light = sum.rgb / max(sum.w, 1.0);
  if (sum.w < 4.0) {
    // The world probes fill in what no probe of that frame knows.
    let level = worldLevel(probe.position);
    if (level >= ${surfaceWorld.levels}u) { return 1.0; }
    let inside = progressivePoint(0u, 1u, vec2u(probePixel(probe) / PROBE_SPACING), 41u);
    let d = probeDirection((vec2f(vec2u(texel % ${resolution}u, texel / ${resolution}u)) + inside) / ${resolution}.0);
    light += worldLight(probe.position, d, level).rgb * (1.0 - sum.w / 4.0);
  }
  return probeLuminance(light);
}

// Where a ray goes: to a texel, and to which quarter of it, or with four to anywhere in it.
struct ProbeAim { texel: u32, part: u32 }
fn aimProbe(index: u32, probe: Probe, lit: bool, lane: u32) -> ProbeAim {
  if (lit) { probeChance[lane] = probeBefore(probe, lane); }
  workgroupBarrier();
  var total = 0.0;
  for (var i = 0u; i < 64u; i++) { total += probeChance[i]; }
  let before = probeChance[lane] / max(total, 1e-4);
  workgroupBarrier();
  if (lit) {
    var along = probeBasis(probeDirection((vec2f(vec2u(lane % ${resolution}u, lane / ${resolution}u)) + 0.5) / ${resolution}.0));
    var chance = 0.0;
    for (var i = 0u; i < 9u; i++) { chance += probeTable.slots[index].lobe[i] * along[i]; }
    chance = max(chance, 0.0);
    // Darkness alone never removes a ray.
    probeChance[lane] = max(chance * before * 64.0, select(0.0, PROBE_LEAST_CHANCE, chance >= PROBE_LEAST_CHANCE));
  }
  workgroupBarrier();
  var smaller = 0u;
  for (var i = 0u; i < 64u; i++) {
    if (probeChance[i] < probeChance[lane] || (probeChance[i] == probeChance[lane] && i > lane)) { smaller++; }
  }
  probeOrder[smaller] = lane;
  workgroupBarrier();
  // Three directions that do not matter give their rays to the one that matters most.
  let merge = lane / 3u;
  let split = 63u - lane;
  if (merge * 3u + 2u < 63u - merge && probeChance[probeOrder[merge * 3u + 2u]] < PROBE_LEAST_CHANCE) {
    return ProbeAim(probeOrder[63u - merge], lane % 3u + 1u);
  }
  if (split * 3u + 2u < 63u - split && probeChance[probeOrder[min(split * 3u + 2u, 63u)]] < PROBE_LEAST_CHANCE) { return ProbeAim(probeOrder[lane], 0u); }
  return ProbeAim(probeOrder[lane], 4u);
}
// In texels.
fn probeSpot(aim: ProbeAim, tile: vec2u) -> vec2f {
  let inside = progressivePoint(0u, 1u, tile, 41u);
  let cell = vec2u(aim.texel % ${resolution}u, aim.texel / ${resolution}u);
  return select((vec2f(cell * 2u + vec2u(aim.part & 1u, aim.part >> 1u)) + inside) / 2.0, vec2f(cell) + inside, aim.part == 4u);
}
fn probeOrigin(probe: Probe) -> vec3f {
  let pixel = vec2i(probePixel(probe));
  let size = textureDimensions(depth);
  let z = textureLoad(depth, pixel, 0);
  let bias = receiverBias(unproject(pixel, size, z), probe.normal, size);
  return ${leaves ? "rayOrigin(pixel, size, z, probe.position, probe.normal, bias)" : "probe.position + probe.normal * bias"};
}
fn beginProbe(probe: Probe, ray: u32) {
  beginPath(probePixel(probe) / u32(stride), ray, false, 1.0, true);
  pathStart = probe.position;
  pathLevel = worldLevel(probe.position);
  pathReach = select(0.0, worldReach(pathLevel), pathLevel < ${surfaceWorld.levels}u);
  pathSides = DRAWN_SIDES;
}
// How far a ray went that met nothing.
fn probeEnd() -> f32 { return select(pathBeyond, PROBE_FAR, pathBeyond <= 0.0); }
// Whether a hit moves against the probe.
fn probeMoves(probe: Probe, p: vec3f, slot: u32) -> bool {
  let pixel = vec2i(probePixel(probe));
  let own = movementAt(textureLoad(normals, pixel, 0));
  let speed = stepLength(own.x, own.y, own.z, probe.position, previousPose(pixel, probe.position));
  return abs(hitSpeed(p, slot) - speed) > 0.005 * max(probe.depth, 1.0);
}
// Spreads a ray over the texels around its exact direction.
fn gatherProbe(aim: ProbeAim, at: vec2f, tile: vec2u, hit: vec4f, moves: bool) {
  let whole = aim.part == 4u;
  if (moves) { atomicAdd(&probeMoving, select(1u, 4u, whole)); }
  let ceiling = probeCeiling();
  let light = limitLight(select(vec3f(0), hit.rgb, all(hit.rgb >= vec3f(0))) * select(0.25, 1.0, whole), ceiling);
  let coordinate = at - 0.5;
  let chance = progressivePoint(0u, 1u, tile, 43u);
  let near = vec2i(floor(coordinate)) + select(vec2i(1), vec2i(0), fract(coordinate) < chance);
  let target_ = probeWrap(near, ${resolution});
  let fixed = vec3u(light * (67108000.0 / ceiling));
  atomicAdd(&probeGathered[target_][0], fixed.r);
  atomicAdd(&probeGathered[target_][1], fixed.g);
  atomicAdd(&probeGathered[target_][2], fixed.b);
  atomicAdd(&probeGathered[target_][3], 1u);
  // Zero is no ray yet, so store how close the hit is.
  atomicMax(&probeGathered[target_][4], 0xffffffffu - bitcast<u32>(min(hit.w, PROBE_FAR)));
}
fn keepProbe(index: u32, lane: u32) {
  workgroupBarrier();
  var result = vec4f(0, 0, 0, -1);
  if (atomicLoad(&probeGathered[lane][3]) > 0u) {
    let sum = vec3f(vec3u(atomicLoad(&probeGathered[lane][0]), atomicLoad(&probeGathered[lane][1]), atomicLoad(&probeGathered[lane][2])));
    result = vec4f(sum * (probeCeiling() / 67108000.0), bitcast<f32>(0xffffffffu - atomicLoad(&probeGathered[lane][4])));
  }
  probeTable.slots[index].traced[lane] = pack(result);
  if (lane == 0u) { probeTable.slots[index].moving = f32(atomicLoad(&probeMoving)) / 256.0; }
}
`;

const inlineWGSL = /* wgsl */ `
@compute @workgroup_size(64)
fn traceProbes(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let probe = probeTable.slots[group.x].probes[probeNow()];
  let lit = probe.depth > 0.0;
  let aim = aimProbe(group.x, probe, lit, lane);
  if (lit) {
    let tile = probeTile(group.x, probe);
    let at = probeSpot(aim, tile);
    let d = probeDirection(at / ${resolution}.0);
    let origin = probeOrigin(probe);
    beginProbe(probe, lane);
    let hit = incoming(origin, d, 1u, false, false);
    let found = hit.w > 0.0;
    gatherProbe(aim, at, tile, vec4f(hit.rgb, select(probeEnd(), hit.w, found)), found && probeMoves(probe, origin + d * hit.w, pathSlot));
  }
  keepProbe(group.x, lane);
}
`;

// The same in three passes. Every probe is a cell of the queue. What the first pass knows of a ray waits for the last
// one in place of its light.
const queuedWGSL = (view: ViewProgram) => /* wgsl */ `
${hitQueueWGSL("shadeProbes", !!view.coverage, true)}
fn startPath(address: u32, mirror: bool, spread: f32, leads: bool) {
  beginProbe(probeTable.slots[cellOf(address).x].probes[probeNow()], sampleOf(address));
}
fn missLight(d: vec3f) -> vec4f {
  let light = farLight(d, 0u, pathEnd() < params.secondaryDistance);
  return vec4f(light, probeEnd());
}
fn pathSegments(mirror: bool) -> u32 { return 1u; }
fn finishPath(address: u32, origin: vec3f, light: vec3f, spread: f32, vote: f32) {}
fn probeLit(index: u32, probe: Probe) -> bool { return index < probeTable.views[probeNow()].count && probe.depth > 0.0; }

@compute @workgroup_size(64)
fn traceProbes(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  // The last tile can be narrower than the others.
  if (group.x >= rayTile.size.x) { return; }
  let index = rayTile.corner.x + group.x;
  let probe = probeTable.slots[index].probes[probeNow()];
  let lit = probeLit(index, probe);
  let aim = aimProbe(index, probe, lit, lane);
  if (!lit) { return; }
  let d = probeDirection(probeSpot(aim, probeTile(index, probe)) / ${resolution}.0);
  let origin = probeOrigin(probe);
  let cell = vec2u(index, 0u);
  if (lane == 0u) { keepOrigin(cell, origin); }
  let first = traceHit(origin, d, sampleAddress(cell, lane), false, 1.0, true, 0.0);
  let moves = first.t > 0.0 && probeMoves(probe, origin + d * first.t, first.slot);
  probeTable.slots[index].traced[lane] = vec2u(aim.texel | (aim.part << 8u), select(0u, 1u, moves));
}
@compute @workgroup_size(64)
fn gatherProbes(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (group.x >= rayTile.size.x) { return; }
  let index = rayTile.corner.x + group.x;
  let probe = probeTable.slots[index].probes[probeNow()];
  if (probeLit(index, probe)) {
    let note = probeTable.slots[index].traced[lane];
    let aim = ProbeAim(note.x & 0xffu, note.x >> 8u);
    let tile = probeTile(index, probe);
    gatherProbe(aim, probeSpot(aim, tile), tile, rayLight(sampleAddress(vec2u(index, 0u), lane)), note.y != 0u);
  }
  keepProbe(index, lane);
}
`;

/** The probes on the screen and in the world: where they stand, their rays, and what they share of their light. */
const probeRaysWGSL = (view: ViewProgram) => /* wgsl */ `
${raysWGSL(view.paths!("probes", view.materialBinning), shadowQuery(!!view.coverage, view.shadowTint))}
${pixelsWGSL(view)}
${lightPastWGSL}
${previousPoseWGSL(view.deformed)}
${probeCountWGSL}
@group(0) var<storage, read> movers: array<f32>;
@group(0) var lastGloss: texture_2d<f32>;
${view.counters ? counterWGSL : ""}
${radianceWGSL(view)}
${probeLookupWGSL(view)}
${worldWGSL(worldOf(view.probeSpacing))}
${worldTraceWGSL(worldOf(view.probeSpacing))}
${passesWGSL}
${leavesProxy(view) ? rayOriginWGSL(view.origins, view.proxyTolerance) : ""}
${traceWGSL(leavesProxy(view))}
${view.materialBinning ? queuedWGSL(view) : inlineWGSL}
`;

/** How much this frame counts in the light of the probes. */
const probeBlendWGSL = /* wgsl */ `
${probeCountWGSL}
// Light from the probes is a plain average of ten frames, or fewer. Without any, the history counts for more.
fn probeBlend(light: vec4f, frames: f32) -> f32 {
  return 1.0/(1.0+frames*select(1.0,4.0,light.r < 0.0 && frames >= 1.0));
}
`;

/** The history of the diffuse light from the probes. */
export const probeHistoryWGSL = (view: ViewProgram) => historyWGSL(view, {
  entry: "accumulateDiffuse",
  light: true,
  age: "params.diffuseAge",
  format: "rgba16float",
  blend: /* wgsl */ `
${probeBlendWGSL}
@group(0) var glossIn: texture_2d<f32>;
fn blend(p: vec2i, q: vec2i, size: vec2u, motion: vec4f, last: vec4f) -> vec4f {
  let light = textureLoad(signalIn,p,0);
  let frames = probeCountUnpack(textureLoad(glossIn,p,0).a).frames;
  return vec4f(mix(last.rgb,max(light.rgb,vec3f(0)),probeBlend(light,frames)),light.a);
}
`,
  errors: view.sampling === "adaptive",
});

/** The history of what the probes give to the reflections. Every pixel has one, as its roughness can change with the
 * jitter. The new diffuse light comes in with the roughness in alpha. This also counts the frames, for both. */
export const glossHistoryWGSL = (view: ViewProgram) => historyWGSL(view, {
  entry: "accumulateGloss",
  light: true,
  age: "params.diffuseAge",
  format: "rgba16float",
  blend: /* wgsl */ `
${probeLookupWGSL(view)}
${probeBlendWGSL}
fn blend(p: vec2i, q: vec2i, size: vec2u, motion: vec4f, last: vec4f) -> vec4f {
  let light = textureLoad(signalIn,p,0);
  let at = probeOnPixel(p,size);
  if (at.depth <= 0.0) { return vec4f(0); }
  var gloss = vec3f(0);
  var moving = 0.0;
  if (light.r >= 0.0) {
    let probes = probesAround(p,at,size);
    gloss = probeGloss(p,probes,at,glossAt(p,receiver(p)),light.rgb);
    for (var i = 0u; i < 4u; i++) { moving += probeTable.slots[probes.index[i]].moving * probes.weights[i]; }
  }
  // It begins with two rays in a hundred and is complete with ten. Light is also out of date where the thing was a frame ago.
  let haste = clamp((moving/0.1-0.2)/0.8,0.0,0.9);
  let before = probeCountBefore(signalBefore,p,motion.xy);
  let frames = select(0.0,min(before.frames,(1.0-max(haste,min(before.haste,0.9)))*PROBE_FRAMES),params.probesAccumulate != 0u);
  return vec4f(mix(last.rgb,gloss,probeBlend(light,frames)),probeCountPack(ProbeCount(frames,haste)));
}
`,
});
