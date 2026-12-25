/// <reference types="@webgpu/types" />
import type { Handle, RenderGraph } from "../graph/graph.ts";

// Distant light from probes on a grid in the world. Four grids, each twice as
// wide as the one inside it, surround the camera. Only the probes beside a
// visible surface exist. A part of them sends rays every frame, and the rays
// of the screen probes end where the light of the nearest eight takes over.
export const worldLevels = 4;
const levels = worldLevels;
const grid = 48;
const cells = grid ** 3 * levels;
// In metres, half the width of the smallest grid.
const extent = 25;
const resolution = 32;
const texels = resolution * resolution;
const capacity = 1 << 14;
const probesPerFrame = 150;
const maxTraces = 2752;
const idleFrames = 8;
const memory = 4; // turns
const nearby = 40; // full resolution within this many metres
const buckets = 16;
const headBytes = 64 + buckets * 4 + cells * 4;
export const worldBytes = Math.ceil((headBytes + 16 + capacity * (32 + 4 + 40) + maxTraces * 17 * 4 + capacity * texels * 10) / 16) * 16;

export const worldSteps = [
  ["markWorld", "probes"],
  ["keepWorld", capacity / 64],
  ["seatWorld", cells / 64],
  ["rankWorld", 1],
  ["pickWorld", capacity / 64],
  ["spreadWorld", "probes"],
  ["splitWorld", maxTraces / 64],
  ["traceWorld", "rays"],
  ["filterWorld", "texels"],
] as const;

export class WorldProbes {
  private readonly device: GPUDevice;
  private buffer?: GPUBuffer;
  private indirect?: GPUBuffer;
  // The scene whose light the probes hold.
  private world?: object;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  table(graph: RenderGraph) {
    this.buffer ??= this.device.createBuffer({ label: "ThreeRT world probes", size: worldBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    return graph.import("world probes", this.buffer);
  }

  begin(graph: RenderGraph, table: Handle<GPUBuffer>, scene: object) {
    if (this.world === scene) graph.addClear(table, 0, headBytes);
    else graph.addClear(table);
    this.world = scene;
  }

  invalidate() {
    this.world = undefined;
  }

  /** For the number of rays, and that of texels after it. */
  rays(graph: RenderGraph) {
    this.indirect ??= this.device.createBuffer({ size: 32, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
    return graph.import("world probe rays", this.indirect);
  }

  get bytes() {
    return this.buffer?.size ?? 0;
  }

  dispose() {
    this.buffer?.destroy();
    this.indirect?.destroy();
  }
}

export const worldWGSL = /* wgsl */ `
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
  lobes: array<array<atomic<i32>, 10>, ${capacity}>,
  queue: array<u32, ${maxTraces}>,
  tiles: array<u32, ${maxTraces * 16}>,
  traced: array<array<u32, ${texels}>, ${capacity}>,
  light: array<array<u32, ${texels}>, ${capacity}>,
  // Two hit distances each, with a sign on those that saw a front.
  hits: array<array<u32, ${texels / 2}>, ${capacity}>,
}
@group(0) var<storage, read_write> worldTable: WorldTable;
const WORLD_FORCED = 0x80000000u;
const WORLD_FIRST = 0x40000000u;
const WORLD_BUDGET = ${probesPerFrame * 4}u;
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
fn worldProbeAt(place: vec3i, level: u32) -> i32 {
  let slot = worldSlot(place, level);
  if (slot >= ${cells}u) { return -1; }
  return i32(atomicLoad(&worldTable.grid[slot])) - 2;
}
fn worldCorner(k: u32) -> vec3i { return vec3i(vec3u(k & 1u, (k >> 1u) & 1u, k >> 2u)); }
fn worldFrame() -> u32 { return params.frame + 1u; }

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

@compute @workgroup_size(8)
fn markWorld(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let probe = probeTable.slots[group.x].probes[probeNow()];
  if (probe.depth <= 0.0) { return; }
  let level = worldLevel(probe.position);
  if (level >= ${levels}u) { return; }
  let place = vec3i(floor(probe.position / worldCell(level))) + worldCorner(lane);
  let slot = worldSlot(place, level);
  if (slot < ${cells}u) { atomicStore(&worldTable.grid[slot], 1u); }
}

// A probe keeps its place while somebody wants it, and for a while after.
@compute @workgroup_size(64)
fn keepWorld(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= atomicLoad(&worldTable.taken) || worldTable.probes[i].level == 0u) { return; }
  let slot = worldSlot(worldTable.probes[i].place, worldTable.probes[i].level - 1u);
  if (slot < ${cells}u) {
    let wanted = atomicLoad(&worldTable.grid[slot]) == 1u;
    if (wanted || worldFrame() - worldTable.probes[i].used < ${idleFrames}u) {
      if (wanted) { worldTable.probes[i].used = worldFrame(); }
      atomicStore(&worldTable.grid[slot], i + 2u);
      return;
    }
  }
  worldTable.probes[i].level = 0u;
  worldTable.freed[atomicAdd(&worldTable.free, 1)] = i;
}

// Those without light come first, then those that waited longest for their size.
@compute @workgroup_size(64)
fn seatWorld(@builtin(global_invocation_id) id: vec3u) {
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
    worldTable.probes[i] = WorldProbe(place, level + 1u, worldFrame(), 0u, 0u, 0u);
    atomicStore(&worldTable.grid[slot], i + 2u);
  }
  let cost = select(1u, 4u, distance(worldPosition(place, level), worldEye()) < ${nearby}.0);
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
fn rankWorld() {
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
fn pickWorld(@builtin(global_invocation_id) id: vec3u) {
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
  if (bucket == 0u) { flags |= WORLD_FIRST; }
  let at = atomicAdd(&worldTable.chosen, 1u);
  if (at >= ${maxTraces}u) { return; }
  worldTable.queue[at] = i | flags;
  worldTable.probes[i].traced = worldFrame();
  atomicAdd(&worldTable.texels[0], ${texels / 64}u);
  for (var k = 0u; k < 10u; k++) { atomicStore(&worldTable.lobes[i][k], 0); }
}

// The directions that matter to the screen probes around a probe.
@compute @workgroup_size(8)
fn spreadWorld(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let probe = probeTable.slots[group.x].probes[probeNow()];
  if (probe.depth <= 0.0) { return; }
  let level = worldLevel(probe.position);
  if (level >= ${levels}u) { return; }
  let place = vec3i(floor(probe.position / worldCell(level))) + worldCorner(lane);
  let i = worldProbeAt(place, level);
  if (i < 0) { return; }
  for (var k = 0u; k < 9u; k++) { atomicAdd(&worldTable.lobes[i][k], i32(probeTable.slots[group.x].lobe[k] * WORLD_LOBE)); }
  atomicAdd(&worldTable.lobes[i][9], 1);
}

// Eight by eight rays each. A quarter of them is enough in directions that do not matter.
@compute @workgroup_size(64)
fn splitWorld(@builtin(global_invocation_id) id: vec3u) {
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

// A probe averages with the six beside it where they see the same distant light.
@compute @workgroup_size(64)
fn filterWorld(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let entry = worldTable.queue[group.x / ${texels / 64}u];
  let i = entry & 0xffffu;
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
  let light = sum.rgb / sum.w;
  worldTable.light[i][texel] = worldPack(mix(worldUnpack(worldTable.light[i][texel]), light, select(${1 / memory}, 1.0, (entry & WORLD_FIRST) != 0u)));
}

// Distant light towards a point, and how far away it is.
fn worldLight(p: vec3f, d: vec3f, level: u32) -> vec4f {
  let cell = worldCell(level);
  let first = vec3i(floor(p / cell));
  let t = p / cell - floor(p / cell);
  let radius = 1.5 * worldStart(level);
  var sum = vec4f(0);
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
    var light = vec3f(0);
    for (var j = 0u; j < 4u; j++) {
      let side = vec2u(j & 1u, j >> 1u);
      let area = select(1.0 - f, f, side == vec2u(1u));
      light += worldUnpack(worldTable.light[i][probeWrap(vec2i(at) + vec2i(side), ${resolution})]) * area.x * area.y;
    }
    sum += vec4f(light * nearer, worldHit(u32(i), worldTexel(seen)).distance) * share.x * share.y * share.z;
  }
  return sum;
}
`;

export const worldTraceWGSL = /* wgsl */ `
// What a short ray finds beyond its end.
var<private> pathStart: vec3f;
var<private> pathLevel: u32;
var<private> pathBeyond: f32;
fn farLight(d: vec3f, list: u32, short: bool) -> vec3f {
  pathBeyond = 0.0;
  if (!short) { return distantRadiance(d, list); }
  let light = worldLight(pathStart, d, pathLevel);
  pathBeyond = light.w;
  return light.rgb;
}

var<workgroup> worldFound: array<vec2u, 64>;
@compute @workgroup_size(64)
fn traceWorld(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let tile = worldTable.tiles[group.x];
  let i = worldTable.queue[tile >> 8u] & 0xffffu;
  let whole = (tile & 16u) != 0u;
  let place = worldTable.probes[i].place;
  let level = worldTable.probes[i].level - 1u;
  let texel = vec2u(tile & 3u, (tile >> 2u) & 3u) * 8u + vec2u(lane & 7u, lane >> 3u);
  // At half resolution a ray still aims at the centre of a full texel, so a later turn finds the same light.
  let uv = select((vec2f(texel) + 0.25) / ${resolution / 2}.0, (vec2f(texel) + 0.5) / ${resolution}.0, whole);
  beginPath(vec2u(i, texel.y * ${resolution}u + texel.x), 0u, false, 1.0, true);
  pathFrom = worldStart(level);
  pathStops = true;
  let hit = incoming(worldPosition(place, level), probeDirection(uv), 1u, false);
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
