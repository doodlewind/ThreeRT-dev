@group(0) @binding(0) var item: texture_2d<u32>;
@group(0) @binding(1) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(2) var other: texture_2d<u32>;
@compute @workgroup_size(16, 16) fn count(@builtin(global_invocation_id) at: vec3u) {
  let id = textureLoad(item, at.xy, 0).x;
  if id > 0u { atomicAdd(&counts[id - 1u], 1u); }
}
// Where the sky shows in place of something.
@compute @workgroup_size(16, 16) fn holes(@builtin(global_invocation_id) at: vec3u) {
  let id = textureLoad(item, at.xy, 0).x;
  if id > 0u && textureLoad(other, at.xy, 0).x == 0u { atomicAdd(&counts[id - 1u], 1u); }
}
