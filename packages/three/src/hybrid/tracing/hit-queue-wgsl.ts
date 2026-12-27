// Rays and light in separate dispatches. The first one traces, and most hits get their light from the radiance cache
// there and then. The others wait and are shaded in the order of their materials, with the full path behind them. A
// material program selects a bin, never a shader or a resource address. Collisions affect coherence only, including
// slots beyond the fixed histogram.
import { traceQuery } from "../materials/alpha.ts";

const bins = 256;
export const headerBytes = 16 + bins * 8;
// The low byte of a bin rank selects the bucket. Keep the remaining 24
// bits available even when every sample lands in the same bucket.
export const maxBinHits = 0x100000000 / bins;
export const rayBytes = 32;
export const frameBytes = 112;
export const shadeWidth = 64;

const queueWGSL = /* wgsl */ `
struct RayEntry {
  bary: vec2f, t: f32, address: u32,
  slot: u32, primitive: u32, geometry: u32, binRank: u32,
}
struct RayBin { count: atomic<u32>, first: u32 }
struct HitQueue {
  dispatch: vec3u, size: atomic<u32>,
  bins: array<RayBin,${bins}>,
  entries: array<RayEntry>,
}
@group(0) var<storage,read_write> hitQueue: HitQueue;
@group(0) var<storage,read_write> hitOrder: array<u32>;
`;

/** Puts the hits in order. The same for everyone who has a queue. */
export const hitSortWGSL = /* wgsl */ `
${queueWGSL}
// A small exclusive scan gives each material a contiguous range. The
// indirect dispatch covers committed hits only. No CPU readback.
var<workgroup> binStarts: array<u32,${bins}>;
@compute @workgroup_size(64)
fn hitOffsets(@builtin(local_invocation_index) thread: u32) {
  for (var i=thread; i<${bins}u; i+=64u) { binStarts[i] = atomicLoad(&hitQueue.bins[i].count); }
  workgroupBarrier();
  if (thread == 0u) {
    var total = 0u;
    for (var i=0u; i<${bins}u; i++) {
      let count = binStarts[i];
      binStarts[i] = total;
      total += count;
    }
    hitQueue.dispatch = vec3u((total+${shadeWidth - 1}u)/${shadeWidth}u,1u,1u);
  }
  workgroupBarrier();
  for (var i=thread; i<${bins}u; i+=64u) { hitQueue.bins[i].first = binStarts[i]; }
}

@compute @workgroup_size(${shadeWidth})
fn groupHits(@builtin(global_invocation_id) id: vec3u) {
  let k = id.x;
  if (k >= atomicLoad(&hitQueue.size)) { return; }
  let binRank = hitQueue.entries[k].binRank;
  let key = binRank % ${bins}u;
  hitOrder[hitQueue.bins[key].first + binRank / ${bins}u] = k;
}
`;

/** For a shader that traces rays and shades their hits in a pass named `shade`. It brings these functions along:
 * - `cellStride()`: the slots of a cell, one for its origin and one for each ray
 * - `startPath(address, mirror, spread, leads)`: puts a ray in the state that its path begins with
 * - `missLight(d)`: the light and the distance of a ray that meets nothing
 * - `pathSegments(mirror)`: how far its path goes
 * - `finishPath(address, origin, light, spread, vote)`: hears of the light that it brought */
export function hitQueueWGSL(shade: string, candidates: boolean, sharesRadiance: boolean) {
  return /* wgsl */ `
${queueWGSL}
struct ObjectFrame {
  model: mat3x4f, inverse: mat3x4f, present: atomic<u32>,
}
struct SurfaceIntersection {
  kind: u32, t: f32, instance_custom_data: u32,
  geometry_index: u32, primitive_index: u32,
  barycentrics: vec2f, front_face: bool,
  object_to_world: mat4x3f, world_to_object: mat4x3f,
}
@group(0) var<storage,read_write> hitFrames: array<ObjectFrame>;
@group(0) var<storage,read_write> rayValues: array<vec4u>;
@group(0) var<uniform> rayTile: vec4u;
// A path that resumes has met its first surface in an earlier pass.
var<private> resumes: bool;
var<private> firstIntersection: SurfaceIntersection;

// Each cell owns one origin followed by its sample slots in sequence order.
// A ray leaves its light in its own slot, or its direction if the hit waits.
// No origin is overwritten, even when workgroups shade neighboring samples.
fn cellAddress(cell: vec2u) -> u32 {
  let local = cell - rayTile.xy;
  return (local.y * rayTile.z + local.x) * cellStride();
}
fn cellOf(address: u32) -> vec2u {
  let index = address / cellStride();
  return rayTile.xy + vec2u(index % rayTile.z, index / rayTile.z);
}
fn sampleAddress(cell: vec2u, ray: u32) -> u32 { return cellAddress(cell) + 1u + ray; }
fn rayLight(address: u32) -> vec4f { return bitcast<vec4f>(rayValues[address]); }
fn keepLight(address: u32, light: vec4f) { rayValues[address] = bitcast<vec4u>(light); }

// How far away the first surface is, or zero, and the instance it belongs to.
struct FirstHit { t: f32, slot: u32 }
// The vote is for whoever finishes the path, from zero to one.
fn traceHit(origin: vec3f, d: vec3f, address: u32, mirror: bool, spread: f32, leads: bool, vote: f32) -> FirstHit {
  startPath(address, mirror, spread, leads);
  // A new path has its complete crossing and layer budgets. Candidate
  // coverage is identical to the inline query, including alpha discards.
  var q: ray_query;
  ${traceQuery("q", "4u", sharesRadiance ? "pathEnd()" : "params.secondaryDistance", "d", candidates, false, false, "4u", "rayStart", "pixelFrom(origin,d) * pixelGrowth(distance(params.eye,origin) + c.t)", "DRAWN_SIDES")}
  let hit = rayQueryGetCommittedIntersection(&q);
  if (hit.kind == 0u) {
    // A path includes the distant light even without a surface to queue.
    keepLight(address, missLight(d));
    return FirstHit(0.0,0u);
  }
  let slot = hit.instance_custom_data;
  let prim = hit.primitive_index;
  let geo = hit.geometry_index;
  let first = FirstHit(min(hit.t,65504.0),slot);
  let resolved = resolveHit(slot,geo,prim);
  ${sharesRadiance ? `rayFront = hit.front_face;
  rayModel = hit.object_to_world;
  rayInverse = hit.world_to_object;
  let known = sharedAtHit(resolved, hit.barycentrics, hit.t, origin, d);
  if (known.w > 0.0) {
    keepLight(address, vec4f(known.rgb, first.t));
    return first;
  }` : ""}
  // One writer per TLAS slot. Matrices stay in full precision and are
  // consumed only by a subsequent dispatch. Transpose avoids vec3 padding.
  if (atomicExchange(&hitFrames[slot].present,1u) == 0u) {
    hitFrames[slot].model = transpose(hit.object_to_world);
    hitFrames[slot].inverse = transpose(hit.world_to_object);
  }
  let flags = u32(hit.front_face) | (u32(mirror) << 1u) | (u32(leads) << 2u) | (u32(round(vote * 8191.0)) << 3u);
  rayValues[address] = vec4u(bitcast<vec3u>(d), pack2x16float(vec2f(spread, 0.0)) | (flags << 16u));
  let key = u32(resolved.row.emission.w) % ${bins}u;
  let rank = atomicAdd(&hitQueue.bins[key].count,1u);
  let k = atomicAdd(&hitQueue.size,1u);
  hitQueue.entries[k] = RayEntry(hit.barycentrics,hit.t,address,slot,prim,geo,rank * ${bins}u + key);
  return first;
}

@compute @workgroup_size(${shadeWidth})
fn ${shade}(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&hitQueue.size)) { return; }
  let r = hitQueue.entries[hitOrder[id.x]];
  let ray = rayValues[r.address];
  let origin = rayLight(r.address - r.address % cellStride()).xyz;
  let flags = ray.w >> 16u;
  resumes = true;
  firstIntersection = SurfaceIntersection(1u,r.t,r.slot,r.geometry,r.primitive,r.bary,(flags & 1u) != 0u,
    transpose(hitFrames[r.slot].model),transpose(hitFrames[r.slot].inverse));
  let mirror = (flags & 2u) != 0u;
  let spread = unpack2x16float(ray.w).x;
  startPath(r.address, mirror, spread, (flags & 4u) != 0u);
  let light = incoming(origin,bitcast<vec3f>(ray.xyz),pathSegments(mirror),mirror);
  keepLight(r.address, light);
  finishPath(r.address, origin, light.rgb, spread, f32(flags >> 3u) / 8191.0);
}
`;
}
