/// <reference types="@webgpu/types" />
import type { Handle, RenderGraph, Resources } from "../../graph/graph.ts";
import type { Kernel } from "../../graph/shader.ts";
import type { ViewRecording } from "../../shared/recording.ts";

// Distant light from probes on grids in the world. Each grid is twice as wide
// as the one inside it, and they surround the camera. Only the probes that
// somebody asks for exist. A part of them sends rays every frame, and shorter
// rays end where the light of the nearest eight takes over.
export interface WorldPlan {
  /** Ends the names of its passes. */
  name: "World" | "Air";
  levels: number;
  /** Probes along each side of a grid. */
  grid: number;
  /** In metres, half the width of the smallest grid. */
  extent: number;
  /** Directions along each side of the square that holds them. */
  resolution: number;
  capacity: number;
  /** One that sends a quarter of its rays counts for a quarter. */
  probesPerFrame: number;
  /** Probes in a frame at the most, when many are new. */
  maxTraces: number;
  /** How far away the light is taken to be, in lengths of a short ray. */
  sphere: number;
  /** Whoever asks for a probe also tells which directions matter, and the others get fewer rays. */
  guided: boolean;
  /** A guided probe sends all of its rays within this many metres, and a quarter of them farther away. */
  near: number;
}

/** For the probes on the visible surfaces. */
export const surfaceWorld: WorldPlan = {
  name: "World", levels: 4, grid: 48, extent: 25, resolution: 32, capacity: 1 << 14, probesPerFrame: 150, maxTraces: 2752,
  sphere: 1.5, guided: true, near: 40,
};
/** As many of them in a frame, so that their light comes no later, and each with a quarter of the rays. */
export const coarseWorld: WorldPlan = { ...surfaceWorld, probesPerFrame: surfaceWorld.probesPerFrame / 4, near: 0 };

const idleFrames = 8;
const buckets = 16;
/** In this order. Their labels have the name of the plan. */
const passes = {
  mark: "# probe places", keep: "kept # probes", seat: "new # probes", rank: "# probe budget", pick: "# probe turns", spread: "# probe lobes",
  split: "# probe tiles", trace: "# probe rays", filter: "# probe filter",
};
type Pass = keyof typeof passes;
const order = Object.keys(passes) as Pass[];

function sizesOf({ levels, grid, resolution, capacity, maxTraces, guided }: WorldPlan) {
  const cells = grid ** 3 * levels, texels = resolution * resolution, headBytes = 64 + buckets * 4 + cells * 4;
  const bytes = headBytes + 16 + capacity * (32 + 4 + (guided ? 40 : 0)) + maxTraces * (guided ? 17 : 1) * 4 + capacity * texels * 10;
  return { cells, texels, headBytes, bytes: Math.ceil(bytes / 16) * 16 };
}
export const worldBytes = sizesOf(surfaceWorld).bytes;

export type WorldPass = `${Pass}${WorldPlan["name"]}`;
export function worldPasses({ name, guided }: WorldPlan) {
  const used = order.filter(pass => guided || (pass !== "spread" && pass !== "split"));
  return Object.fromEntries(used.map(pass => [pass + name, passes[pass].replace("#", name.toLowerCase())])) as Record<WorldPass, string>;
}

export class WorldProbes {
  private readonly device: GPUDevice;
  private readonly plan: WorldPlan;
  private buffer?: GPUBuffer;
  private indirect?: GPUBuffer;
  // The scene whose light the probes hold.
  private world?: object;

  constructor(device: GPUDevice, plan: WorldPlan) {
    this.device = device;
    this.plan = plan;
  }

  table(graph: RenderGraph) {
    this.buffer ??= this.device.createBuffer({ label: "ThreeRT world probes", size: sizesOf(this.plan).bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    return graph.import("world probes", this.buffer);
  }

  /** `visit` runs a pass for everyone who asks for probes. */
  record(view: ViewRecording, resources: Resources & { worldTable: Handle<GPUBuffer> }, visit: (kernel: Kernel) => void) {
    const { graph, scene } = view, kernels: Partial<Record<WorldPass, Kernel>> = view.batch as object;
    const { plan } = this, { name, capacity, maxTraces, guided } = plan, { cells, headBytes } = sizesOf(plan), { worldTable } = resources;
    this.indirect ??= this.device.createBuffer({ size: 32, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    // The groups of rays where some directions matter more, and after it those of all directions.
    const counts = graph.import("world probe rays", this.indirect);
    if (this.world === scene) graph.addClear(worldTable, 0, headBytes);
    else graph.addClear(worldTable);
    this.world = scene;
    const groups = { keep: capacity / 64, seat: cells / 64, rank: 1, pick: capacity / 64, split: maxTraces / 64 };
    for (const pass of order) {
      const kernel = kernels[`${pass}${name}`];
      if (!kernel) continue;
      // Indirect arguments must not alias a writable storage binding.
      if (pass === "trace") graph.addBufferCopy(worldTable, 0, counts, 32);
      if (pass === "mark" || pass === "spread") visit(kernel);
      else if (pass === "trace" || pass === "filter") graph.addDispatchIndirect(kernel, resources, counts, pass === "trace" && guided ? 0 : 16);
      else graph.addDispatch(kernel, resources, Math.ceil(groups[pass]));
    }
  }

  invalidate() {
    this.world = undefined;
  }

  get bytes() {
    return this.buffer?.size ?? 0;
  }

  dispose() {
    this.buffer?.destroy();
    this.indirect?.destroy();
  }
}

export function worldWGSL(plan: WorldPlan) {
  const { name, levels, grid, extent, resolution, capacity, probesPerFrame, maxTraces, sphere, guided, near } = plan;
  const { cells, texels } = sizesOf(plan);
  return /* wgsl */ `
struct WorldProbe {
  // Counted in cells from the origin of the world, so it stays as the grid moves.
  place: vec3i, level: u32, // the level plus one, zero when nobody has it
  used: u32, traced: u32, // frames
  bucket: u32, cost: u32,
}
struct WorldTable {
  rays: array<atomic<u32>, 4>, texels: array<atomic<u32>, 4>,
  chosen: atomic<u32>, spent: atomic<u32>, fresh: atomic<u32>, last: u32, rest: u32, spare: array<u32, 3>,
  buckets: array<atomic<u32>, ${buckets}>,
  // Zero for no probe, one for a wanted one, or its index plus two.
  grid: array<atomic<u32>, ${cells}>,
  // The rest stays from frame to frame.
  taken: atomic<u32>, free: atomic<i32>, unused: vec2u,
  probes: array<WorldProbe, ${capacity}>,
  freed: array<u32, ${capacity}>,
${guided ? `  lobes: array<array<atomic<i32>, 10>, ${capacity}>,
` : ""}  queue: array<u32, ${maxTraces}>,
${guided ? `  tiles: array<u32, ${maxTraces * 16}>,
` : ""}  traced: array<array<u32, ${texels}>, ${capacity}>,
  light: array<array<u32, ${texels}>, ${capacity}>,
  // Two hit distances each, with a sign on those that saw a front.
  hits: array<array<u32, ${texels / 2}>, ${capacity}>,
}
@group(0) var<storage, read_write> worldTable: WorldTable;
const WORLD_FORCED = 0x80000000u;
const WORLD_BUDGET = ${probesPerFrame * (guided ? 4 : 1)}u;
const WORLD_LOBE = 42949.67;
const WORLD_FAR = 65503.0;

fn worldCell(level: u32) -> f32 { return ${2 * extent / grid} * exp2(f32(level)); }
// Nearer hits belong to the rays of the screen probes.
fn worldStart(level: u32) -> f32 { return worldCell(level) * sqrt(3.0); }
fn worldReach(level: u32) -> f32 { return worldStart(level) + worldCell(level) * sqrt(3.0); }
fn worldEye() -> vec3f {
  let middle = params.worldFromClip * vec4f(0, 0, 0.5, 1);
  return select(middle.xyz / middle.w, params.eye, params.perspective != 0.0);
}
// The first place of a grid.
fn worldBase(level: u32) -> vec3i { return vec3i(floor(worldEye() / worldCell(level))) - ${grid / 2}; }
fn worldPosition(place: vec3i, level: u32) -> vec3f { return vec3f(place) * worldCell(level); }
fn worldLevel(p: vec3f) -> u32 {
  for (var level = 0u; level < ${levels}u; level++) {
    let at = p / worldCell(level) - vec3f(worldBase(level));
    if (all(at > vec3f(0)) && all(at < vec3f(${grid - 1}))) { return level; }
  }
  return ${levels}u;
}
fn worldSlot(place: vec3i, level: u32) -> u32 {
  let at = place - worldBase(level);
  if (any(at < vec3i(0)) || any(at >= vec3i(${grid}))) { return ${cells}u; }
  let p = vec3u(at);
  return ((level * ${grid}u + p.z) * ${grid}u + p.y) * ${grid}u + p.x;
}
// Its index, or less than zero without one. A new probe that has to wait for its first turn still holds the light of
// the place it was at before.
fn worldProbeAt(place: vec3i, level: u32) -> i32 {
  let slot = worldSlot(place, level);
  if (slot >= ${cells}u) { return -1; }
  let i = i32(atomicLoad(&worldTable.grid[slot])) - 2;
  return select(-1, i, i >= 0 && worldTable.probes[max(i, 0)].traced != 0u);
}
fn worldCorner(k: u32) -> vec3i { return vec3i(vec3u(k & 1u, (k >> 1u) & 1u, k >> 2u)); }

fn worldPack(v: vec3f) -> u32 {
  let c = clamp(v, vec3f(0), vec3f(65408.0));
  let peak = max(c.r, max(c.g, c.b));
  var e = max(-16.0, floor(log2(max(peak, 1e-20)))) + 1.0;
  if (floor(peak / exp2(e - 9.0) + 0.5) >= 512.0) { e += 1.0; }
  let m = vec3u(floor(c / exp2(e - 9.0) + 0.5));
  return m.r | (m.g << 9u) | (m.b << 18u) | (u32(e + 15.0) << 27u);
}
fn worldUnpack(v: u32) -> vec3f {
  return vec3f(vec3u(v, v >> 9u, v >> 18u) & vec3u(511u)) * exp2(f32(v >> 27u) - 24.0);
}
struct WorldHit { distance: f32, hit: bool, front: bool }
fn worldHitPack(distance: f32, front: bool) -> u32 {
  if (distance <= 0.0) { return 0xffffu; }
  return (pack2x16float(vec2f(min(distance, WORLD_FAR), 0.0)) & 0x7fffu) | select(0u, 0x8000u, front);
}
fn worldHit(probe: u32, texel: u32) -> WorldHit {
  let v = (worldTable.hits[probe][texel >> 1u] >> (16u * (texel & 1u))) & 0xffffu;
  let missed = v == 0xffffu;
  return WorldHit(select(unpack2x16float(v & 0x7fffu).x, WORLD_FAR, missed), !missed, (v & 0x8000u) != 0u);
}
fn worldTexel(d: vec3f) -> u32 {
  let at = min(vec2u(probeCoordinate(d) * ${resolution}.0), vec2u(${resolution - 1}u));
  return at.y * ${resolution}u + at.x;
}

// The probes around a point.
fn worldMark(p: vec3f, corner: u32) {
  let level = worldLevel(p);
  if (level >= ${levels}u) { return; }
  let slot = worldSlot(vec3i(floor(p / worldCell(level))) + worldCorner(corner), level);
  if (slot < ${cells}u) { atomicStore(&worldTable.grid[slot], 1u); }
}

// A probe keeps its place while somebody wants it, and for a while after. Then its light is too old, also for those
// who come back later.
@compute @workgroup_size(64)
fn keep${name}(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= atomicLoad(&worldTable.taken) || worldTable.probes[i].level == 0u) { return; }
  let slot = worldSlot(worldTable.probes[i].place, worldTable.probes[i].level - 1u);
  if (slot < ${cells}u) {
    if (params.clock - worldTable.probes[i].used < ${idleFrames}u) {
      if (atomicLoad(&worldTable.grid[slot]) == 1u) { worldTable.probes[i].used = params.clock; }
      atomicStore(&worldTable.grid[slot], i + 2u);
      return;
    }
  }
  worldTable.probes[i].level = 0u;
  worldTable.freed[atomicAdd(&worldTable.free, 1)] = i;
}

// Those without light come first, then those that waited longest for their size.
@compute @workgroup_size(64)
fn seat${name}(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x;
  let owner = atomicLoad(&worldTable.grid[slot]);
  if (owner == 0u) { return; }
  let level = slot / ${grid ** 3}u;
  let place = vec3i(vec3u(slot, slot / ${grid}u, slot / ${grid * grid}u) % ${grid}u) + worldBase(level);
  var i = owner - 2u;
  if (owner == 1u) {
    let left = atomicSub(&worldTable.free, 1);
    if (left > 0) { i = worldTable.freed[left - 1]; } else { i = atomicAdd(&worldTable.taken, 1u); }
    if (i >= ${capacity}u) {
      atomicStore(&worldTable.grid[slot], 0u);
      return;
    }
    worldTable.probes[i] = WorldProbe(place, level + 1u, params.clock, 0u, 0u, 0u);
    atomicStore(&worldTable.grid[slot], i + 2u);
  }
  let cost = ${guided ? `select(1u, 4u, distance(worldPosition(place, level), worldEye()) < ${near}.0)` : "1u"};
  var bucket = 0u;
  let traced = worldTable.probes[i].traced;
  if (traced == 0u) { atomicAdd(&worldTable.fresh, 1u); }
  else {
    let used = worldTable.probes[i].used;
    let waited = select(1.0, f32(used - traced), used > traced);
    bucket = ${buckets - 1}u - u32(clamp(log2(waited / f32(level + 1u)), 0.0, ${buckets - 2}.0));
  }
  worldTable.probes[i].bucket = bucket;
  worldTable.probes[i].cost = cost;
  atomicAdd(&worldTable.buckets[bucket], cost);
}

@compute @workgroup_size(1)
fn rank${name}() {
  atomicStore(&worldTable.free, max(atomicLoad(&worldTable.free), 0));
  atomicStore(&worldTable.taken, min(atomicLoad(&worldTable.taken), ${capacity}u));
  var sum = 0u;
  var bucket = 0u;
  worldTable.rest = WORLD_BUDGET;
  for (; bucket < ${buckets}u; bucket++) {
    let own = atomicLoad(&worldTable.buckets[bucket]);
    if (sum + own >= WORLD_BUDGET) {
      worldTable.rest = WORLD_BUDGET - sum;
      break;
    }
    sum += own;
  }
  worldTable.last = bucket;
  for (var i = 1u; i < 3u; i++) {
    atomicStore(&worldTable.rays[i], 1u);
    atomicStore(&worldTable.texels[i], 1u);
  }
}

@compute @workgroup_size(64)
fn pick${name}(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= atomicLoad(&worldTable.taken) || worldTable.probes[i].level == 0u) { return; }
  let bucket = worldTable.probes[i].bucket;
  let cost = worldTable.probes[i].cost;
  if (bucket > worldTable.last) { return; }
  var flags = 0u;
  if (bucket == worldTable.last && bucket > 0u) {
    if (atomicAdd(&worldTable.spent, cost) + cost > worldTable.rest) { return; }
  } else if (bucket == 0u) {
    // All of the new ones trace, with fewer rays where there are too many.
    if (atomicAdd(&worldTable.fresh, cost - 1u) + cost - 1u > WORLD_BUDGET) { flags = WORLD_FORCED; }
  }
  let at = atomicAdd(&worldTable.chosen, 1u);
  if (at >= ${maxTraces}u) { return; }
  worldTable.queue[at] = i | flags;
  worldTable.probes[i].traced = params.clock;
  atomicAdd(&worldTable.texels[0], ${texels / 64}u);
${guided ? "  for (var k = 0u; k < 10u; k++) { atomicStore(&worldTable.lobes[i][k], 0); }\n" : ""}}

${guided ? `// The directions that matter around a point.
fn worldSpread(p: vec3f, corner: u32, lobe: array<f32, 9>) {
  let level = worldLevel(p);
  if (level >= ${levels}u) { return; }
  let i = worldProbeAt(vec3i(floor(p / worldCell(level))) + worldCorner(corner), level);
  if (i < 0) { return; }
  for (var k = 0u; k < 9u; k++) { atomicAdd(&worldTable.lobes[i][k], i32(lobe[k] * WORLD_LOBE)); }
  atomicAdd(&worldTable.lobes[i][9], 1);
}

// Eight by eight rays each. A quarter of them is enough in directions that do not matter.
@compute @workgroup_size(64)
fn split${name}(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= min(atomicLoad(&worldTable.chosen), ${maxTraces}u)) { return; }
  let i = worldTable.queue[id.x] & 0xffffu;
  let close = (worldTable.queue[id.x] & WORLD_FORCED) == 0u && worldTable.probes[i].cost > 1u;
  let count = f32(max(1, atomicLoad(&worldTable.lobes[i][9])));
  for (var t = 0u; t < 4u; t++) {
    let tile = vec2u(t & 1u, t >> 1u);
    var along = probeBasis(probeDirection((vec2f(tile) + 0.5) / 2.0));
    var chance = 0.0;
    for (var k = 0u; k < 9u; k++) { chance += f32(atomicLoad(&worldTable.lobes[i][k])) / (WORLD_LOBE * count) * along[k]; }
    if (close && chance > 0.0) {
      let at = atomicAdd(&worldTable.rays[0], 4u);
      for (var k = 0u; k < 4u; k++) {
        let part = tile * 2u + vec2u(k & 1u, k >> 1u);
        worldTable.tiles[at + k] = part.x | (part.y << 2u) | 16u | (id.x << 8u);
      }
    } else { worldTable.tiles[atomicAdd(&worldTable.rays[0], 1u)] = tile.x | (tile.y << 2u) | (id.x << 8u); }
  }
}
` : ""}
// A probe averages with the six beside it where they see the same distant light. Its own past takes no part. The rays
// leave in the same directions every time, so there is little noise to remove, and the light would only be late.
@compute @workgroup_size(64)
fn filter${name}(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let i = worldTable.queue[group.x / ${texels / 64}u] & 0xffffu;
  let texel = (group.x % ${texels / 64}u) * 64u + lane;
  let place = worldTable.probes[i].place;
  let level = worldTable.probes[i].level - 1u;
  let position = worldPosition(place, level);
  let d = probeDirection((vec2f(vec2u(texel % ${resolution}u, texel / ${resolution}u)) + 0.5) / ${resolution}.0);
  let own = worldHit(i, texel);
  var sum = vec4f(worldUnpack(worldTable.traced[i][texel]), 1.0);
  for (var k = 0u; k < 6u; k++) {
    var offset = vec3i(0);
    offset[k / 2u] = i32(k & 1u) * 2 - 1;
    let next = worldProbeAt(place + offset, level);
    if (next < 0) { continue; }
    var other = worldHit(u32(next), texel);
    if (!other.front) { continue; }
    let start = worldPosition(place + offset, level);
    // Each has to see where the ray of the other one starts.
    let ahead = 2.0 * worldStart(level) * d;
    let there = start + ahead - position;
    let here = position + ahead - start;
    if (worldHit(i, worldTexel(there)).distance < length(there) || worldHit(u32(next), worldTexel(here)).distance < length(here)) { continue; }
    // Its hit is no further than ours, nor is a ray that met nothing. It started
    // further on, perhaps behind a wall that stops ours.
    other.distance = min(other.distance, own.distance);
    let toHit = start + d * other.distance - position;
    let angle = acos(clamp(dot(toHit, d) / length(toHit), -1.0, 1.0));
    sum += vec4f(worldUnpack(worldTable.traced[next][texel]), 1.0) * (1.0 - saturate(angle / 0.2));
  }
  worldTable.light[i][texel] = worldPack(sum.rgb / sum.w);
}

// Distant light towards a point, and how far away it is.
fn worldLight(p: vec3f, d: vec3f, level: u32) -> vec4f {
  let cell = worldCell(level);
  let first = vec3i(floor(p / cell));
  let t = p / cell - floor(p / cell);
  let radius = ${sphere.toFixed(1)} * worldStart(level);
  var sum = vec4f(0);
  var known = 0.0;
  for (var k = 0u; k < 8u; k++) {
    let corner = worldCorner(k);
    let i = worldProbeAt(first + corner, level);
    if (i < 0) { continue; }
    let share = select(1.0 - t, t, corner == vec3i(1));
    // Where the ray leaves a sphere around the probe.
    let toPoint = p - worldPosition(first + corner, level);
    let b = dot(toPoint, d);
    let far = sqrt(max(0.0, b * b - dot(toPoint, toPoint) + radius * radius)) - b;
    let seen = toPoint + d * far;
    let nearer = far * far / (radius * dot(seen, d));
    let uv = probeCoordinate(normalize(seen)) * ${resolution}.0;
    let at = floor(uv - 0.5);
    let f = uv - 0.5 - at;
    let weight = share.x * share.y * share.z;
    sum.w += worldHit(u32(i), worldTexel(seen)).distance * weight;
    for (var j = 0u; j < 4u; j++) {
      let side = vec2u(j & 1u, j >> 1u);
      let area = select(1.0 - f, f, side == vec2u(1u));
      let texel = probeWrap(vec2i(at) + vec2i(side), ${resolution});
      // What sees the back of a wall started inside of it. That is not darkness: it knows nothing of this light.
      if (!worldHit(u32(i), texel).front) { continue; }
      let part = area.x * area.y * weight;
      sum += vec4f(worldUnpack(worldTable.light[i][texel]) * (nearer * part), 0);
      known += part;
    }
  }
  // The others stand in for those that know nothing.
  return vec4f(sum.rgb / max(known, 1e-3), sum.w);
}
`;
}

export function worldTraceWGSL({ name, resolution, guided, near }: WorldPlan) {
  return /* wgsl */ `
// What a short ray finds beyond its end.
var<private> pathStart: vec3f;
var<private> pathLevel: u32;
var<private> pathBeyond: f32;
// The instance that it hits first.
var<private> pathSlot: u32;
fn farLight(d: vec3f, list: u32, short: bool) -> vec3f {
  pathBeyond = 0.0;
  if (!short) { return distantRadiance(d, list); }
  let light = worldLight(pathStart, d, pathLevel);
  pathBeyond = light.w;
  return light.rgb;
}

var<workgroup> worldFound: array<vec2u, 64>;
@compute @workgroup_size(64)
fn trace${name}(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
${guided ? `  let tile = worldTable.tiles[group.x];
  let i = worldTable.queue[tile >> 8u] & 0xffffu;
  let whole = (tile & 16u) != 0u;
` : `  let tile = group.x % ${resolution * resolution / 64}u;
  let i = worldTable.queue[group.x / ${resolution * resolution / 64}u] & 0xffffu;
  let whole = true;
`}  let place = worldTable.probes[i].place;
  let level = worldTable.probes[i].level - 1u;
  let texel = ${guided ? "vec2u(tile & 3u, (tile >> 2u) & 3u)" : `vec2u(tile % ${resolution / 8}u, tile / ${resolution / 8}u)`} * 8u + vec2u(lane & 7u, lane >> 3u);
  // Each stands for four texels, and aims at the middle of them. If a later turn can send all four, it aims at the
  // centre of one, so that this turn finds the same light.
  let uv = select((vec2f(texel) + ${near ? 0.25 : 0.5}) / ${resolution / 2}.0, (vec2f(texel) + 0.5) / ${resolution}.0, whole);
  beginPath(vec2u(i, texel.y * ${resolution}u + texel.x), 0u, false, 1.0, true);
  pathFrom = worldStart(level);
  pathStops = true;
  let hit = incoming(worldPosition(place, level), probeDirection(uv), 1u, false, false);
  let light = select(vec3f(0), hit.rgb, all(hit.rgb >= vec3f(0)));
  worldFound[lane] = vec2u(worldPack(light), worldHitPack(hit.w, !pathBehind));
  workgroupBarrier();
  if (whole) {
    let at = texel.y * ${resolution}u + texel.x;
    worldTable.traced[i][at] = worldFound[lane].x;
    if ((lane & 1u) == 0u) { worldTable.hits[i][at >> 1u] = worldFound[lane].y | (worldFound[lane + 1u].y << 16u); }
    return;
  }
  for (var y = 0u; y < 2u; y++) {
    let at = (texel.y * 2u + y) * ${resolution}u + texel.x * 2u;
    worldTable.traced[i][at] = worldFound[lane].x;
    worldTable.traced[i][at + 1u] = worldFound[lane].x;
    worldTable.hits[i][at >> 1u] = worldFound[lane].y * 0x10001u;
  }
}
`;
}
