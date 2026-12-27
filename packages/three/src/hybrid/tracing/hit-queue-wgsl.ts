// Keep the full path after the first committed hit. A material program
// selects a bin, never a shader or a resource address. Collisions affect
// coherence only, including slots beyond the fixed histogram.
import { traceQuery } from "../materials/alpha.ts";

const bins = 256;
export const headerBytes = 16 + bins * 8;
// The low byte of a bin rank selects the bucket. Keep the remaining 24
// bits available even when every sample lands in the same bucket.
export const maxBinHits = 0x100000000 / bins;
export const rayBytes = 32;
export const frameBytes = 112;
export const shadeWidth = 64;

export function hitQueueWGSL(candidates: boolean, diffuseBounces = 1, sharesRadiance = false) {
  return /* wgsl */ `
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
struct ObjectFrame {
  model: mat3x4f, inverse: mat3x4f, present: atomic<u32>,
}
struct SurfaceIntersection {
  kind: u32, t: f32, instance_custom_data: u32,
  geometry_index: u32, primitive_index: u32,
  barycentrics: vec2f, front_face: bool,
  object_to_world: mat4x3f, world_to_object: mat4x3f,
}
@group(0) var<storage,read_write> hitQueue: HitQueue;
@group(0) var<storage,read_write> hitFrames: array<ObjectFrame>;
@group(0) var<storage,read_write> rayValues: array<vec4f>;
@group(0) var<storage,read_write> hitOrder: array<u32>;
@group(0) var<uniform> rayTile: vec4u;
var<private> firstIntersection: SurfaceIntersection;

// Each cell owns one origin followed by its sample slots in sequence order.
// Shading replaces the direction in its own slot with the resulting radiance.
// No origin is overwritten, even when workgroups shade neighboring samples.
fn cellStride() -> u32 { return 1u + params.diffuseRays + params.reflectionRays; }
fn cellAddress(cell: vec2u) -> u32 {
  let local = cell - rayTile.xy;
  return (local.y * rayTile.z + local.x) * cellStride();
}
fn sampleAddress(cell: vec2u, ray: u32) -> u32 { return cellAddress(cell) + 1u + ray; }

fn classifyHit(origin: vec3f, d: vec3f, address: u32, mirror: bool, spread: f32, leads: bool) {
  // A new path has its complete crossing and layer budgets. Candidate
  // coverage is identical to the inline query, including alpha discards.
  var q: ray_query;
  ${traceQuery("q", "4u", "params.secondaryDistance", "d", candidates, false, false, "4u", "rayStart", "pixelFrom(origin,d) * pixelGrowth(distance(params.eye,origin) + c.t)", "DRAWN_SIDES")}
  let hit = rayQueryGetCommittedIntersection(&q);
  if (hit.kind == 0u) {
    // A path includes the distant light even without a surface to queue.
    rayValues[address] = vec4f(distantRadiance(d,0u),0);
    return;
  }
  let slot = hit.instance_custom_data;
  let prim = hit.primitive_index;
  let geo = hit.geometry_index;
  // One writer per TLAS slot. Matrices stay in full precision and are
  // consumed only by a subsequent dispatch. Transpose avoids vec3 padding.
  if (atomicExchange(&hitFrames[slot].present,1u) == 0u) {
    hitFrames[slot].model = transpose(hit.object_to_world);
    hitFrames[slot].inverse = transpose(hit.world_to_object);
  }
  let flags = u32(hit.front_face) | (u32(mirror) << 1u) | (u32(leads) << 2u);
  rayValues[address] = vec4f(d,f32(flags) + 0.5 * spread);
  let key = u32(resolveHit(slot,geo,prim).row.emission.w) % ${bins}u;
  let rank = atomicAdd(&hitQueue.bins[key].count,1u);
  let k = atomicAdd(&hitQueue.size,1u);
  hitQueue.entries[k] = RayEntry(hit.barycentrics,hit.t,address,slot,prim,geo,rank * ${bins}u + key);
}

// A small exclusive scan gives each material a contiguous range. The
// indirect dispatch covers committed hits only. No CPU readback.
@compute @workgroup_size(1)
fn hitOffsets() {
  var total = 0u;
  for (var i=0u; i<${bins}u; i++) {
    hitQueue.bins[i].first = total;
    total += atomicLoad(&hitQueue.bins[i].count);
  }
  hitQueue.dispatch = vec3u((total+${shadeWidth - 1}u)/${shadeWidth}u,1u,1u);
}

@compute @workgroup_size(${shadeWidth})
fn groupHits(@builtin(global_invocation_id) id: vec3u) {
  let k = id.x;
  if (k >= atomicLoad(&hitQueue.size)) { return; }
  let binRank = hitQueue.entries[k].binRank;
  let key = binRank % ${bins}u;
  hitOrder[hitQueue.bins[key].first + binRank / ${bins}u] = k;
}

@compute @workgroup_size(${shadeWidth})
fn shadeHits(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&hitQueue.size)) { return; }
  let r = hitQueue.entries[hitOrder[id.x]];
  let ray = rayValues[r.address];
  let origin = rayValues[r.address - r.address % cellStride()].xyz;
  let flags = u32(ray.w);
  firstIntersection = SurfaceIntersection(1u,r.t,r.slot,r.geometry,r.primitive,r.bary,(flags & 1u) != 0u,
    transpose(hitFrames[r.slot].model),transpose(hitFrames[r.slot].inverse));
  let mirror = (flags & 2u) != 0u;
  ${sharesRadiance || diffuseBounces > 1 ? `// Sorting must not change the sample sequence. Recover its global
  // cell and sample index from the tile-local storage address.
  let index = r.address / cellStride();
  let cell = rayTile.xy + vec2u(index % rayTile.z, index / rayTile.z);
  let sampleIndex = r.address % cellStride() - 1u;
  diffuseSeed = pathSeed(cell, sampleIndex, mirror);
  ${sharesRadiance ? "beginPath(cell, sampleIndex, mirror, 2.0 * fract(ray.w), (flags & 4u) != 0u);" : ""}` : ""}
  rayValues[r.address] = incoming(origin,ray.xyz,select(${diffuseBounces}u,params.reflectionBounces,mirror),mirror);
}
`;
}
