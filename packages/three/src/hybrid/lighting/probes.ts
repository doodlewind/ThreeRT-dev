/// <reference types="@webgpu/types" />
import { raysWGSL, shadowQuery } from "../materials/alpha.ts";
import { counterWGSL } from "../view/counters.ts";
import type { RenderGraph, Resources } from "../graph/graph.ts";
import type { HybridStats } from "../settings/options.ts";
import { lightPastWGSL } from "./history.ts";
import { historyWGSL } from "./history-filter.ts";
import { pixelsWGSL } from "../view/pixels.ts";
import { radianceWGSL } from "./radiance.ts";
import type { Kernel } from "../graph/shader.ts";
import type { ViewProgram } from "../view/program.ts";
import { WorldProbes, worldBytes, worldLevels, worldSteps, worldTraceWGSL, worldWGSL } from "./world-probes.ts";

// Diffuse light from probes on the visible surfaces. A probe stands on one
// pixel of every 16×16 and sends 64 rays over the sphere, more of them where
// light came from in the last frame. Probes share their light with those
// beside them direction by direction, and a pixel takes the light that falls on
// its own normal from the four around it.
// This table and the one of the world probes.
export const probeBuffers = 2;
const spacing = 16;
const resolution = 8;
const texels = resolution * resolution;
const extraSamples = 8;
// In this order. The world probes come between the places of the probes and
// their rays, which end where the light of the world probes takes over.
const steps = [
  ["placeProbes", "tiles"], ["markProbes", "samples"], ["spawnProbes", "samples"], ["settleProbes", 1],
  ["surveyProbes", "probes"], ...worldSteps, ["traceProbes", "probes"],
  ["filterProbes0", "probes"], ["filterProbes1", "probes"], ["filterProbes2", "probes"], ["sumProbes", "probes"],
] as const;
export type ProbeEntry = typeof steps[number][0];
export const probeEntries: ProbeEntry[] = steps.map(step => step[0]);
const headBytes = 48;
const slotBytes = 2 * 32 + 7 * 16 + 4 * texels * 8 + 4 * (2 + extraSamples + 9 + 1);
// A pixel lies between the probes of four tiles, so there are two each way at least.
const tilesOf = (width: number, height: number) => Math.max(Math.ceil(width / spacing), 2) * Math.max(Math.ceil(height / spacing), 2);

const bytesOf = (width: number, height: number) => headBytes + Math.ceil(tilesOf(width, height) * 1.5) * slotBytes;

export class ScreenProbes {
  private readonly device: GPUDevice;
  private readonly world: WorldProbes;
  private buffer?: GPUBuffer;
  private indirect?: GPUBuffer;

  constructor(device: GPUDevice) {
    this.device = device;
    this.world = new WorldProbes(device);
  }

  blocker(buffers: number, limits: GPUSupportedLimits, width: number, height: number): HybridStats["screenProbesReason"] {
    const bytes = Math.max(worldBytes, bytesOf(width, height));
    return buffers + probeBuffers > limits.maxStorageBuffersPerShaderStage ||
      bytes > limits.maxStorageBufferBindingSize || bytes > limits.maxBufferSize ? "storage-limit" : null;
  }

  /** The tables, with what the last frame left in them. */
  tables(graph: RenderGraph, width: number, height: number) {
    // Half as many again can be added where the even ones miss a surface.
    const size = bytesOf(width, height);
    if (this.buffer?.size !== size) {
      this.buffer?.destroy();
      this.buffer = this.device.createBuffer({ label: "ThreeRT screen probes", size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    }
    this.indirect ??= this.device.createBuffer({ size: 12, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    return { probeTable: graph.import("screen probes", this.buffer), worldTable: this.world.table(graph) };
  }

  record(graph: RenderGraph, scene: object, kernels: Partial<Record<ProbeEntry, Kernel>>, resources: Resources & ReturnType<ScreenProbes["tables"]>,
    width: number, height: number) {
    const tiles = tilesOf(width, height), { probeTable, worldTable } = resources;
    const count = graph.import("probe count", this.indirect!), rays = this.world.rays(graph);
    graph.addClear(probeTable, 0, 16);
    this.world.begin(graph, worldTable, scene);
    for (const [name, size] of steps) {
      const kernel = kernels[name]!;
      // Indirect arguments must not alias a writable storage binding.
      if (name === "surveyProbes") graph.addBufferCopy(probeTable, 0, count, 12);
      if (name === "traceWorld") graph.addBufferCopy(worldTable, 0, rays, 32);
      if (size === "probes") graph.addDispatchIndirect(kernel, resources, count);
      else if (size === "rays") graph.addDispatchIndirect(kernel, resources, rays);
      else if (size === "texels") graph.addDispatchIndirect(kernel, resources, rays, 16);
      else graph.addDispatch(kernel, resources, size === "tiles" ? Math.ceil(tiles / 64) : size === "samples" ? Math.ceil(tiles * extraSamples / 64) : size);
    }
  }

  invalidate() {
    this.world.invalidate();
  }

  get bytes() {
    return (this.buffer?.size ?? 0) + this.world.bytes;
  }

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
export const probeLookupWGSL = /* wgsl */ `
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
  // How much each direction matters to the pixels around, and whether most of them are new.
  lobe: array<f32, 9>, fresh: u32,
}
struct ProbeTable {
  groups: array<atomic<u32>, 3>, extra: atomic<u32>,
  views: array<ProbeView, 2>,
  slots: array<ProbeSlot>,
}
@group(0) var<storage, read_write> probeTable: ProbeTable;
const PROBE_FAR = 65504.0;
const PROBE_LEAST = 0.01;
const PROBE_DEPTH_WEIGHT = -10000.0;

fn probeNow() -> u32 { return params.frame & 1u; }
fn probeGrid() -> vec2u { return max((textureDimensions(depth) + ${spacing - 1}u) / ${spacing}u, vec2u(2u)); }
fn probeNoise(v: vec3u) -> vec2u {
  var p = v * 1664525u + 1013904223u;
  p.x += p.y * p.z; p.y += p.z * p.x; p.z += p.x * p.y;
  p.x += p.y * p.z; p.y += p.z * p.x; p.z += p.x * p.y;
  return p.xy >> vec2u(16u);
}
fn probeSequence(i: u32, count: u32, seed: vec2u) -> vec2f {
  return vec2f(fract(f32(i) / f32(count) + f32(seed.x) / 65536.0), f32((reverseBits(i) >> 16u) ^ seed.y) / 65536.0);
}
fn probeJitter(frame: u32) -> vec2u { return vec2u(probeSequence(frame % 8u, 8u, vec2u(0)) * ${spacing}.0); }
fn probeLuminance(v: vec3f) -> f32 { return dot(v, vec3f(0.2126, 0.7152, 0.0722)); }

// Equal areas of the unit square are equal solid angles.
fn probeDirection(uv: vec2f) -> vec3f {
  let e = 2.0 * uv - 1.0;
  let d = 1.0 - (abs(e.x) + abs(e.y));
  let r = 1.0 - abs(d);
  let phi = select((PI / 4.0) * ((abs(e.y) - abs(e.x)) / max(r, 1e-20) + 1.0), 0.0, r == 0.0);
  let f = r * sqrt(max(0.0, 2.0 - r * r));
  return vec3f(f * sign(e.x) * abs(cos(phi)), f * sign(e.y) * abs(sin(phi)), sign(d) * (1.0 - r * r));
}
fn probeCoordinate(d: vec3f) -> vec2f {
  let r = sqrt(max(0.0, 1.0 - abs(d.z)));
  let phi = select(atan2(abs(d.y), abs(d.x)), 0.0, all(d.xy == vec2f(0))) * (2.0 / PI);
  let y = phi * r;
  let x = r - y;
  let p = select(vec2f(x, y), vec2f(1.0 - y, 1.0 - x), d.z < 0.0);
  return p * select(vec2f(1), vec2f(-1), d.xy < vec2f(0)) * 0.5 + 0.5;
}
// The texel beyond an edge of the square is one on the same edge.
fn probeWrap(at: vec2i, size: i32) -> u32 {
  var p = at;
  if (p.x < 0) { p = vec2i(-1 - p.x, size - 1 - p.y); }
  if (p.x >= size) { p = vec2i(2 * size - 1 - p.x, size - 1 - p.y); }
  if (p.y < 0) { p = vec2i(size - 1 - p.x, -1 - p.y); }
  if (p.y >= size) { p = vec2i(size - 1 - p.x, 2 * size - 1 - p.y); }
  return u32(p.y * size + p.x);
}

fn probeBasis(d: vec3f) -> array<f32, 9> {
  return array<f32, 9>(0.282095, 0.488603 * d.y, 0.488603 * d.z, 0.488603 * d.x, 1.092548 * d.x * d.y,
    1.092548 * d.y * d.z, 0.315392 * (3.0 * d.z * d.z - 1.0), 1.092548 * d.x * d.z, 0.546274 * (d.x * d.x - d.y * d.y));
}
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
  return (probePixel(probe) - probeJitter(params.frame)) / ${spacing}u;
}
fn probeGridNow() -> vec2u { return probeTable.views[probeNow()].size; }
fn probePixel(probe: Probe) -> vec2u { return vec2u(probe.pixel & 0xffffu, probe.pixel >> 16u); }

struct ProbeCorners { tile: vec2u, weights: vec4f, fallback: vec4f }
fn probeCorners(p: vec2f, offset: vec2f, at: Probe, size: vec2u) -> ProbeCorners {
  let grid = probeGrid();
  let coordinate = vec2u(clamp(p - vec2f(probeJitter(params.frame)) + offset, vec2f(0), vec2f(size) - 1.0));
  let tile = min(coordinate / ${spacing}u, grid - 2u);
  let t = (vec2f(coordinate) - vec2f(tile * ${spacing}u) + 1.0) / ${spacing + 2}.0;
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
  let corner = 1.0 - saturate(min(away.x, away.y) / ${spacing}.0);
  return exp2(vec2f(1.0, 0.1) * PROBE_DEPTH_WEIGHT * gap * gap) * corner;
}

struct ProbeSet { index: vec4u, weights: vec4f }
fn probesAround(p: vec2i, at: Probe, size: vec2u) -> ProbeSet {
  // Move the lookup by up to a probe, on the same plane. The history averages the grid away.
  let width = mix(1.0, 0.5, saturate((at.depth - 5.0) / 5.0));
  let shift = (progressivePoint(0u, 1u, vec2u(p), 45u) * 2.0 - 1.0) * ${spacing}.0 * width;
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
  if (params.accumulates != 0u) { return select(1.0, 0.0, traced || share >= 1.0); }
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
  var sum = vec4f(0);
  for (var i = 0u; i < 4u; i++) {
    let u = probeSequence(i, 4u, seed);
    let h = sample_vndf(view, frame, a, u.x, (u.y - 0.5) * 0.9 + 0.5);
    let d = reflect(-view, h);
    let nl = dot(n, d);
    if (nl <= 0.0) { continue; }
    let w = 2.0 * (nv + sqrt(mix(nv * nv, 1.0, a * a))) * nl * vis_smith_joint_approx(a * a, nv, nl);
    let light = probeLight(probes, d);
    sum += vec4f(light / (1.0 + probeLuminance(light)), 1.0) * w;
  }
  let light = sum.rgb / max(sum.w, 1e-6);
  return mix(light / max(1e-3, 1.0 - probeLuminance(light)), irradiance / PI, even);
}
`;

const passesWGSL = /* wgsl */ `
@compute @workgroup_size(64)
fn placeProbes(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth);
  let grid = probeGrid();
  if (id.x >= grid.x * grid.y) { return; }
  let tile = vec2u(id.x % grid.x, id.x / grid.x);
  let p = min(tile * ${spacing}u + probeJitter(params.frame), size - 1u);
  probeTable.slots[id.x].probes[probeNow()] = probeOnPixel(vec2i(p), size);
  atomicStore(&probeTable.slots[id.x].mask, 0u);
  atomicStore(&probeTable.slots[id.x].added, 0u);
}

// Eight more pixels of every tile. Those that no probe covers may get their own.
fn probeSample(tile: vec2u, i: u32) -> vec2u {
  let frame = params.frame % 8u;
  let offset = vec2u(probeSequence(i, ${extraSamples}u, probeNoise(vec3u(tile, frame))) * ${spacing}.0);
  return tile * ${spacing}u + probeJitter(frame) + min(offset, vec2u(${spacing - 1}u));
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
  let first = min(coordinate / ${spacing}u, grid - 2u);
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
  var offset = ((vec2f(cell) + 0.5) / 8.0 * 2.0 - 1.0) * ${spacing}.0;
  if (center) { offset = vec2f(0); }
  let p = vec2i(clamp(vec2f(probePixel(probe)) + 0.5 + offset, vec2f(0), vec2f(size) - 1.0));
  surveyedPixels[lane] = vec2u(0);
  if (probe.depth > 0.0) {
    let at = probeOnPixel(p, size);
    if (at.depth > 0.0) {
      let gap = dot(probe.position - at.position, at.normal) / probe.depth;
      if (center || exp2(PROBE_DEPTH_WEIGHT * gap * gap) > 0.01) {
        surveyed[lane] = probeLobe(at.normal);
        surveyedPixels[lane] = vec2u(1u, select(0u, 1u, lightAge(p) - 1.0 < 4.0));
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

// A direction of every probe averages with the same one of the four probes
// beside it, where that light comes from nearly the same place.
fn probeNeighbours(index: u32, texel: u32, own: vec4f, pass_: u32) -> vec3f {
  let now = probeNow();
  let grid = probeTable.views[now].size;
  let probe = probeTable.slots[index].probes[now];
  let tile = probeTile(index, probe);
  let d = probeDirection((vec2f(vec2u(texel % ${resolution}u, texel / ${resolution}u)) + progressivePoint(0u, 1u, tile, 41u)) / ${resolution}.0);
  let relaxed = probeTable.slots[index].fresh != 0u;
  var sum = select(vec4f(0), vec4f(own.rgb, 1.0), own.w >= 0.0);
  for (var i = 0u; i < 4u; i++) {
    let at = vec2i(tile) + array<vec2i, 4>(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1))[i];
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

const traceWGSL = /* wgsl */ `
// The brightest light of one ray, as bright as ten on the screen.
fn probeCeiling() -> f32 {
  let gain = unpack2x16float(params.meteredExposure.x).x;
  return 10.0 / (params.exposure * select(1.0, gain, gain > 0.0));
}
var<workgroup> probeChance: array<f32, 64>;
var<workgroup> probeOrder: array<u32, 64>;
// Fixed point: three colours, the number of rays and the nearest hit.
var<workgroup> probeGathered: array<array<atomic<u32>, 5>, 64>;
const PROBE_LEAST_CHANCE = 0.1;

// The light from a direction in the last frame.
fn probeBefore(probe: Probe, texel: u32) -> f32 {
  let now = probeNow();
  let size = vec2f(textureDimensions(depth));
  let old = probeTable.views[1u - now];
  let at = vec2f(probePixel(probe)) + 0.5 + textureLoad(velocity, vec2i(probePixel(probe)), 0).xy;
  let frame = params.frame;
  var sum = vec4f(0);
  if (params.hasPreviousView != 0u && old.stamp == frame && all(old.size == probeGrid()) && all(at >= vec2f(-0.5)) && all(at <= size + 0.5)) {
    let first = (at - vec2f(probeJitter(frame + 7u)) - 0.5) / ${spacing}.0;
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
    if (level >= ${worldLevels}u) { return 1.0; }
    let inside = progressivePoint(0u, 1u, vec2u(probePixel(probe) / ${spacing}u), 41u);
    let d = probeDirection((vec2f(vec2u(texel % ${resolution}u, texel / ${resolution}u)) + inside) / ${resolution}.0);
    light += worldLight(probe.position, d, level).rgb * (1.0 - sum.w / 4.0);
  }
  return probeLuminance(light);
}

@compute @workgroup_size(64)
fn traceProbes(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let probe = probeTable.slots[group.x].probes[probeNow()];
  let lit = probe.depth > 0.0;
  if (lit) { probeChance[lane] = probeBefore(probe, lane); }
  workgroupBarrier();
  var total = 0.0;
  for (var i = 0u; i < 64u; i++) { total += probeChance[i]; }
  let before = probeChance[lane] / max(total, 1e-4);
  workgroupBarrier();
  if (lit) {
    var along = probeBasis(probeDirection((vec2f(vec2u(lane % ${resolution}u, lane / ${resolution}u)) + 0.5) / ${resolution}.0));
    var chance = 0.0;
    for (var i = 0u; i < 9u; i++) { chance += probeTable.slots[group.x].lobe[i] * along[i]; }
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
  if (lit) {
    // Three directions that do not matter give their rays to the one that matters most.
    var texel = probeOrder[lane];
    var part = 4u;
    let merge = lane / 3u;
    let split = 63u - lane;
    if (merge * 3u + 2u < 63u - merge && probeChance[probeOrder[merge * 3u + 2u]] < PROBE_LEAST_CHANCE) {
      texel = probeOrder[63u - merge];
      part = lane % 3u + 1u;
    } else if (split * 3u + 2u < 63u - split && probeChance[probeOrder[min(split * 3u + 2u, 63u)]] < PROBE_LEAST_CHANCE) { part = 0u; }
    let pixel = probePixel(probe);
    let tile = probeTile(group.x, probe);
    let inside = progressivePoint(0u, 1u, tile, 41u);
    let cell = vec2u(texel % ${resolution}u, texel / ${resolution}u);
    let whole = part == 4u;
    let at = select((vec2f(cell * 2u + vec2u(part & 1u, part >> 1u)) + inside) / 2.0, vec2f(cell) + inside, whole);
    let d = probeDirection(at / ${resolution}.0);
    let size = textureDimensions(depth);
    let world = unproject(vec2i(pixel), size, textureLoad(depth, vec2i(pixel), 0));
    beginPath(pixel / u32(stride), lane, false, 1.0, true);
    pathStart = probe.position;
    pathLevel = worldLevel(probe.position);
    pathReach = select(0.0, worldReach(pathLevel), pathLevel < ${worldLevels}u);
    let hit = incoming(probe.position + probe.normal * receiverBias(world, probe.normal, size), d, 1u, false);
    let far = select(hit.w, select(pathBeyond, PROBE_FAR, pathBeyond <= 0.0), hit.w <= 0.0);
    var light = select(vec3f(0), hit.rgb, all(hit.rgb >= vec3f(0))) * select(0.25, 1.0, whole);
    let ceiling = probeCeiling();
    let peak = max(light.r, max(light.g, light.b));
    if (peak > ceiling) { light *= ceiling / peak; }
    // Spread the ray over the texels around its exact direction.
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
    atomicMax(&probeGathered[target_][4], 0xffffffffu - bitcast<u32>(min(far, PROBE_FAR)));
  }
  workgroupBarrier();
  var result = vec4f(0, 0, 0, -1);
  if (atomicLoad(&probeGathered[lane][3]) > 0u) {
    let sum = vec3f(vec3u(atomicLoad(&probeGathered[lane][0]), atomicLoad(&probeGathered[lane][1]), atomicLoad(&probeGathered[lane][2])));
    result = vec4f(sum * (probeCeiling() / 67108000.0), bitcast<f32>(0xffffffffu - atomicLoad(&probeGathered[lane][4])));
  }
  probeTable.slots[group.x].traced[lane] = pack(result);
}
`;

/** The probes on the screen and in the world: where they stand, their rays, and what they share of their light. */
export const probeRaysWGSL = (view: ViewProgram) => /* wgsl */ `
${raysWGSL(view.paths!("probes"), shadowQuery(!!view.coverage, view.tinted))}
${pixelsWGSL(view)}
${lightPastWGSL}
${view.counters ? counterWGSL : ""}
${radianceWGSL(view)}
${probeLookupWGSL}
${worldWGSL}
${worldTraceWGSL}
${passesWGSL}
${traceWGSL}
`;

/** How much this frame counts in the light of the probes. */
const probeBlendWGSL = /* wgsl */ `
// Light from the probes is a plain average of ten frames. Without any, the history counts for more.
fn probeBlend(light: vec4f, age: f32) -> f32 {
  let frames = select(0.0, min(max(age,1.0)-1.0,10.0), params.accumulates != 0u);
  return 1.0/(1.0+frames*select(1.0,4.0,light.r < 0.0));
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
fn blend(p: vec2i, q: vec2i, size: vec2u, motion: vec4f, last: vec4f) -> vec4f {
  let light = textureLoad(signalIn,p,0);
  return vec4f(mix(last.rgb,max(light.rgb,vec3f(0)),probeBlend(light,motion.z)),light.a);
}
`,
  errors: view.sampling === "adaptive",
});

/** The history of what the probes give to the reflections. Every pixel has one, as its roughness can change with the
 * jitter. The new diffuse light comes in with the roughness in alpha. */
export const glossHistoryWGSL = (view: ViewProgram) => historyWGSL(view, {
  entry: "accumulateGloss",
  light: true,
  age: "params.diffuseAge",
  format: "rgba16float",
  blend: /* wgsl */ `
${probeLookupWGSL}
${probeBlendWGSL}
fn blend(p: vec2i, q: vec2i, size: vec2u, motion: vec4f, last: vec4f) -> vec4f {
  let light = textureLoad(signalIn,p,0);
  let at = probeOnPixel(p,size);
  if (at.depth <= 0.0) { return vec4f(0); }
  var gloss = vec3f(0);
  if (light.r >= 0.0) { gloss = probeGloss(p,probesAround(p,at,size),at,lobeAt(p,receiver(p)),light.rgb); }
  return vec4f(mix(last.rgb,gloss,probeBlend(light,motion.z)),0.0);
}
`,
});
