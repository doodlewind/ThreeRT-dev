// Which clusters of each instance rays meet: those the camera draws. The same numbers go through the same formula as in
// three.js r188's MeshletDrawingPipeline, so that a ray which starts on the picture starts on its own surface.
//
// Once more clusters are wanted than there is room for, all of them get coarser by the same factor.

const LEVELS = 4u;
struct View {
  eye: vec3f, lod_scale: f32,
  threshold: f32, orthographic: u32, instances: u32, threads: u32,
  references: vec2u, room: u32, width: u32,
}
struct Instance { slot: u32, base: u32, count: u32, first: u32, finest: f32, mask: u32, cutout: u32, pad: u32 }
// What the error of a cluster is seen from: its own sphere, and that of the group which replaces it.
struct Detail { sphere: vec4f, parent: vec4f, error: f32, parent_error: f32, pad: vec2f }
struct Mesh { count: u32, stride: u32, references: vec2u }
struct Plan { level: u32, clusters: u32, wanted: u32, meshes: u32 }

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<storage, read> list: array<Instance>;
@group(0) @binding(2) var<storage, read> details: array<Detail>;
@group(0) @binding(3) var<storage, read_write> instances: array<u32>;
@group(0) @binding(4) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> meshes: array<Mesh>;
@group(0) @binding(6) var<storage, read_write> references: array<vec2u>;
@group(0) @binding(7) var<storage, read> places: array<vec2u>;
@group(0) @binding(8) var<storage, read_write> plan: Plan;
@group(0) @binding(9) var<storage, read> built: array<vec2u>;

fn transform(slot: u32) -> mat3x4f {
  let at = slot * 16u;
  var m: mat3x4f;
  for (var r = 0u; r < 3u; r++) { for (var c = 0u; c < 4u; c++) { m[r][c] = bitcast<f32>(instances[at + r * 4u + c]); } }
  return m;
}
fn size_of(m: mat3x4f) -> f32 {
  let x = vec3f(m[0].x, m[1].x, m[2].x); let y = vec3f(m[0].y, m[1].y, m[2].y); let z = vec3f(m[0].z, m[1].z, m[2].z);
  return max(length(x), max(length(y), length(z)));
}
fn seen(error: f32, sphere: vec4f, m: mat3x4f, size: f32) -> f32 {
  let center = vec4f(sphere.xyz, 1.0) * m;
  let away = select(distance(view.eye, center) - sphere.w * size, 1.0, view.orthographic != 0u);
  return error * size * view.lod_scale / max(0.01, away);
}
fn instance_at(thread: u32) -> u32 {
  var lo = 0u;
  var hi = view.instances;
  while (hi - lo > 1u) { let mid = (lo + hi) / 2u; if (list[mid].first <= thread) { lo = mid; } else { hi = mid; } }
  return lo;
}
struct Seen { instance: u32, cluster: u32, own: f32, parent: f32 }
fn look(id: vec3u) -> Seen {
  let thread = id.y * view.width + id.x;
  if (thread >= view.threads) { return Seen(~0u, 0u, 0.0, 0.0); }
  let i = instance_at(thread);
  let row = list[i];
  let cluster = row.base + thread - row.first;
  let d = details[cluster];
  let m = transform(row.slot);
  let size = size_of(m);
  return Seen(i, cluster, select(seen(d.error, d.sphere, m, size), 0.0, d.error <= row.finest), seen(d.parent_error, d.parent, m, size));
}
fn threshold(level: u32) -> f32 { return view.threshold * f32(1u << level); }

@compute @workgroup_size(64) fn count(@builtin(global_invocation_id) id: vec3u) {
  let s = look(id);
  if (s.instance == ~0u) { return; }
  for (var k = 0u; k < LEVELS; k++) {
    if (s.own <= threshold(k) && s.parent > threshold(k)) { atomicAdd(&counts[s.instance * LEVELS + k], 1u); }
  }
}

@compute @workgroup_size(1) fn prepare() {
  var sums: array<u32, LEVELS>;
  for (var i = 0u; i < view.instances; i++) {
    for (var k = 0u; k < LEVELS; k++) { sums[k] += max(1u, atomicLoad(&counts[i * LEVELS + k])); }
  }
  var level = 0u;
  while (level < LEVELS - 1u && sums[level] > view.room) { level++; }
  var next = 0u;
  var some = 0u;
  for (var i = 0u; i < view.instances; i++) {
    var n = atomicLoad(&counts[i * LEVELS + level]);
    // Nothing fits any more: the instance goes without, as one that has nothing to show.
    if (next + max(1u, n) + (view.instances - i - 1u) > view.room) { n = 0u; }
    // A mesh has one cluster at least. Rays pass through that of an empty one.
    if (n == 0u) { references[next] = places[list[i].base]; } else { some++; }
    let low = view.references.x + next * 8u;
    meshes[i] = Mesh(max(1u, n), 8u, vec2u(low, view.references.y + select(0u, 1u, low < view.references.x)));
    atomicStore(&counts[i * LEVELS], next);
    atomicStore(&counts[i * LEVELS + 1u], n);
    next += max(1u, n);
  }
  plan = Plan(level, next, sums[0], some);
}

@compute @workgroup_size(64) fn collect(@builtin(global_invocation_id) id: vec3u) {
  let s = look(id);
  if (s.instance == ~0u) { return; }
  let t = threshold(plan.level);
  if (s.own > t || s.parent <= t || atomicLoad(&counts[s.instance * LEVELS + 1u]) == 0u) { return; }
  references[atomicAdd(&counts[s.instance * LEVELS], 1u)] = places[s.cluster];
}

// Makes the instances of the scene refer to the meshes. Their other words are as the host has them: VkAccelerationStructureInstanceKHR.
@compute @workgroup_size(64) fn refer(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= view.instances) { return; }
  let row = list[i];
  let at = row.slot * 16u;
  let mask = select(0u, row.mask, atomicLoad(&counts[i * LEVELS + 1u]) != 0u);
  instances[at + 12u] = (instances[at + 12u] & 0xffffffu) | (mask << 24u);
  if (row.cutout != 0u) { instances[at + 13u] |= 8u << 24u; } else { instances[at + 13u] &= ~(8u << 24u); }
  instances[at + 14u] = built[i].x;
  instances[at + 15u] = built[i].y;
}
