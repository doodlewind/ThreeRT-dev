// Takes clusters out of a pool of vertices and triangles, and writes them as the driver builds them: corners of 8 bits
// into a list of positions of their own.
const CORNERS = 192u;
const OPAQUE = 0x80000000u;

struct Job { positions: vec2u, corners: vec2u, count: u32 }
@group(0) @binding(0) var<uniform> job: Job;
// The clusters to take, by their number in the pool.
@group(0) @binding(1) var<storage, read> wanted: array<u32>;
// Two words of four for a vertex. The position is in the first three numbers.
@group(0) @binding(2) var<storage, read> vertices: array<vec4u>;
@group(0) @binding(3) var<storage, read> triangles: array<u32>;
@group(0) @binding(4) var<storage, read_write> positions: array<u32>;
@group(0) @binding(5) var<storage, read_write> corners: array<u32>;
// `TriangleCluster` of ffi.rs, 16 numbers each.
@group(0) @binding(6) var<storage, read_write> infos: array<u32>;

fn forward(address: vec2u, bytes: u32) -> vec2u {
  let low = address.x + bytes;
  return vec2u(low, address.y + select(0u, 1u, low < bytes));
}

@compute @workgroup_size(8) fn gather(@builtin(global_invocation_id) id: vec3u) {
  let k = id.x;
  if (k >= job.count) { return; }
  let cluster = wanted[k];
  let first = cluster * CORNERS;
  // What fills a cluster up has three corners that are one.
  var count = CORNERS / 3u;
  while (count > 1u) {
    let at = first + count * 3u;
    let last = triangles[at - 1u];
    if (triangles[at - 2u] != last || triangles[at - 3u] != last) { break; }
    count--;
  }
  var seen: array<u32, CORNERS>;
  var n = 0u;
  var word = 0u;
  for (var i = 0u; i < count * 3u; i++) {
    let v = triangles[first + i];
    // Neighbours follow each other.
    var j = n;
    while (j > 0u && seen[j - 1u] != v) { j--; }
    if (j == 0u) {
      let p = vertices[v * 2u];
      let to = (k * CORNERS + n) * 3u;
      positions[to] = p.x; positions[to + 1u] = p.y; positions[to + 2u] = p.z;
      seen[n] = v;
      n++;
      j = n;
    }
    word |= (j - 1u) << (8u * (i & 3u));
    if ((i & 3u) == 3u || i + 1u == count * 3u) { corners[(k * CORNERS + i) / 4u] = word; word = 0u; }
  }
  let at = k * 16u;
  infos[at] = cluster;
  infos[at + 1u] = 0u;
  infos[at + 2u] = count | (n << 9u) | (1u << 24u);
  infos[at + 3u] = cluster | OPAQUE;
  infos[at + 4u] = 1u | (12u << 16u);
  infos[at + 5u] = 0u;
  let c = forward(job.corners, k * CORNERS);
  let p = forward(job.positions, k * CORNERS * 12u);
  infos[at + 6u] = c.x; infos[at + 7u] = c.y;
  infos[at + 8u] = p.x; infos[at + 9u] = p.y;
  for (var i = 10u; i < 16u; i++) { infos[at + i] = 0u; }
}
