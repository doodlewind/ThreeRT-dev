// Rays and light in separate dispatches. The first one traces, and most hits get their light from the radiance cache
// there and then. The others wait and are shaded in the order of their materials, with the full path behind them. A
// material program selects a bin, never a shader or a resource address. Collisions affect coherence only, including
// slots beyond the fixed histogram.
import { hitIn } from "../../tables/materials/layout.ts";
import { mirrorMask, traceQuery, type Candidates } from "./alpha.ts";

const bins = 256;
export const headerBytes = 16 + bins * 8;
// The low byte of a bin rank selects the bucket. Keep the remaining 24
// bits available even when every sample lands in the same bucket.
export const maxBinHits = 0x100000000 / bins;
export const rayBytes = 32;
export const valueBytes = 8;
/** Values that the origin of a cell takes. */
export const originValues = 2;
export const frameBytes = 112;
export const tileBytes = 32;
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

export const surfaceIntersection = /* wgsl */ `
struct SurfaceIntersection {
  kind: u32, t: f32, instance_custom_data: u32,
  geometry_index: u32, primitive_index: u32,
  barycentrics: vec2f, front_face: bool,
  object_to_world: mat4x3f, world_to_object: mat4x3f,
}
`;

/** For a shader that traces rays and shades their hits in a pass named `shade`. It brings these functions along:
 * - `startPath(address, mirror, spread, leads)`: puts a ray in the state that its path begins with
 * - `missLight(d)`: the light and the distance of a ray that meets nothing
 * - `pathSegments(mirror)`: how far its path goes
 * - `finishPath(address, origin, light, spread, vote)`: hears of the light that it brought
 * With `leaves` a ray may begin that many metres inside of the stand-in for a surface whose normal is `leaving`. */
export function hitQueueWGSL(shade: string, candidates: Candidates, sharesRadiance: boolean, leaves = 0) {
  return /* wgsl */ `
${queueWGSL}${leaves ? `
var<private> leaving: vec3f;` : ""}
struct ObjectFrame {
  model: mat3x4f, inverse: mat3x4f, present: atomic<u32>,
}
${surfaceIntersection}
@group(0) var<storage,read_write> hitFrames: array<ObjectFrame>;
@group(0) var<storage,read_write> rayValues: array<vec2u>;
// A part of the grid whose rays are on their way. Each of its cells has room for as many samples.
struct RayTile { corner: vec2u, size: vec2u, samples: u32 }
@group(0) var<uniform> rayTile: RayTile;
// A path that resumes has met its first surface in an earlier pass.
var<private> resumes: bool;
var<private> firstIntersection: SurfaceIntersection;

// Each cell owns one origin followed by its sample slots in sequence order.
// A ray leaves its light in its own slot, or its direction if the hit waits.
// No origin is overwritten, even when workgroups shade neighboring samples.
fn cellStride() -> u32 { return ${originValues}u + rayTile.samples; }
fn cellAddress(cell: vec2u) -> u32 {
  let local = cell - rayTile.corner;
  return (local.y * rayTile.size.x + local.x) * cellStride();
}
fn cellOf(address: u32) -> vec2u {
  let index = address / cellStride();
  return rayTile.corner + vec2u(index % rayTile.size.x, index / rayTile.size.x);
}
fn sampleAddress(cell: vec2u, ray: u32) -> u32 { return cellAddress(cell) + ${originValues}u + ray; }
fn sampleOf(address: u32) -> u32 { return address % cellStride() - ${originValues}u; }
fn originOf(address: u32) -> vec3f {
  let at = address - address % cellStride();
  return bitcast<vec3f>(vec3u(rayValues[at], rayValues[at + 1u].x));
}
fn keepOrigin(cell: vec2u, origin: vec3f) {
  let at = cellAddress(cell);
  let value = bitcast<vec3u>(origin);
  rayValues[at] = value.xy;
  rayValues[at + 1u] = vec2u(value.z, 0u);
}
// Half floats, as in the images that the light goes to.
fn rayLight(address: u32) -> vec4f {
  let value = rayValues[address];
  return vec4f(unpack2x16float(value.x), unpack2x16float(value.y));
}
fn keepLight(address: u32, light: vec4f) {
  let value = vec4f(limitLight(light.rgb, 65504.0), min(light.w, 65504.0));
  rayValues[address] = vec2u(pack2x16float(value.xy), pack2x16float(value.zw));
}
// What the second pass has to know of a ray. The hit lies on it, so that the direction gets 20 bits for each side of
// the octahedron: with 16 it would be off by millimetres at a hundred metres.
struct Ray { d: vec3f, spread: f32, vote: f32, front: bool, mirror: bool, leads: bool }
const DIRECTION_STEPS = 1048575.0;
fn packDirection(d: vec3f) -> vec2u {
  let flat = d.xy / (abs(d.x) + abs(d.y) + abs(d.z));
  let folded = (1.0 - abs(flat.yx)) * select(vec2f(-1), vec2f(1), flat >= vec2f(0));
  return vec2u(round((select(flat, folded, d.z < 0.0) * 0.5 + 0.5) * DIRECTION_STEPS));
}
fn unpackDirection(side: vec2u) -> vec3f { return decodeOct(vec2f(side) * (2.0 / DIRECTION_STEPS) - 1.0); }
fn rayAt(address: u32) -> Ray {
  let value = rayValues[address];
  let side = vec2u(value.x & 0xfffffu, (value.x >> 20u) | ((value.y & 0xffu) << 12u));
  let rough = f32((value.y >> 8u) & 0x3ffu) / 1023.0;
  return Ray(unpackDirection(side), rough * rough, f32((value.y >> 18u) & 0x7ffu) / 2047.0,
    (value.y & 0x20000000u) != 0u, (value.y & 0x40000000u) != 0u, (value.y & 0x80000000u) != 0u);
}
fn keepRay(address: u32, ray: Ray) {
  let side = packDirection(ray.d);
  let flags = u32(ray.front) | (u32(ray.mirror) << 1u) | (u32(ray.leads) << 2u);
  rayValues[address] = vec2u(side.x | (side.y << 20u), (side.y >> 12u) | (u32(round(sqrt(ray.spread) * 1023.0)) << 8u) |
    (u32(round(ray.vote * 2047.0)) << 18u) | (flags << 29u));
}

// How far away the first surface is, or zero, and the instance it belongs to.
struct FirstHit { t: f32, slot: u32 }
// The vote is for whoever finishes the path, from zero to one.
fn traceHit(origin: vec3f, direction: vec3f, address: u32, mirror: bool, spread: f32, leads: bool, vote: f32) -> FirstHit {
  startPath(address, mirror, spread, leads);
  // Both passes follow the ray that is kept: one a little beside it would meet the sheet that it has just passed again.
  // Packed again for the queue it stays what it is. To hold the packed one through the query takes longer.
  let d = unpackDirection(packDirection(direction));
  // A new path has its complete crossing and layer budgets. Candidate
  // coverage is identical to the inline query, including alpha discards.
  var q: ray_query;
  ${leaves ? `// A back so close to the surface is the inside of what stands for it. The ray goes on behind that.
  rayStart = 0.0;
  for (var layer = 0u; layer < 4u; layer++) {` : ""}
  ${traceQuery("q", candidates === true ? `select(4u,${4 | mirrorMask}u,isSharp(mirror,spread))` : "4u", sharesRadiance ? "pathEnd()" : "params.secondaryDistance", "d", candidates, false, false, "4u", "rayStart", "pixelFrom(origin,d) * pixelGrowth(distance(params.eye,origin) + c.t)", "DRAWN_SIDES")}
  ${leaves ? `let met = rayQueryGetCommittedIntersection(&q);
    if (met.kind == 0u || met.front_face || met.t * dot(d, leaving) > ${leaves.toFixed(6)}) { break; }
    rayStart = met.t + 1e-4;
  }` : ""}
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
  keepRay(address, Ray(d, spread, vote, hit.front_face, mirror, leads));
  let key = u32(${hitIn("resolved.row").program}) % ${bins}u;
  // Ranked here and not while sorting, so that rays traced together are shaded together.
  let rank = atomicAdd(&hitQueue.bins[key].count,1u);
  let k = atomicAdd(&hitQueue.size,1u);
  hitQueue.entries[k] = RayEntry(hit.barycentrics,hit.t,address,slot,prim,geo,rank * ${bins}u + key);
  return first;
}

@compute @workgroup_size(${shadeWidth})
fn ${shade}(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= atomicLoad(&hitQueue.size)) { return; }
  let r = hitQueue.entries[hitOrder[id.x]];
  let ray = rayAt(r.address);
  let origin = originOf(r.address);
  resumes = true;
  firstIntersection = SurfaceIntersection(1u,r.t,r.slot,r.geometry,r.primitive,r.bary,ray.front,
    transpose(hitFrames[r.slot].model),transpose(hitFrames[r.slot].inverse));
  startPath(r.address, ray.mirror, ray.spread, ray.leads);
  let light = incoming(origin,ray.d,pathSegments(ray.mirror),ray.mirror,isSharp(ray.mirror,ray.spread));
  keepLight(r.address, light);
  finishPath(r.address, origin, light.rgb, ray.spread, ray.vote);
}
`;
}
