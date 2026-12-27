@group(0) @binding(0) var item: texture_2d<u32>;
@group(0) @binding(1) var<storage, read_write> counts: array<atomic<u32>>;
@compute @workgroup_size(16, 16) fn main(@builtin(global_invocation_id) at: vec3u) {
  let id = textureLoad(item, at.xy, 0).x;
  if id > 0u { atomicAdd(&counts[id - 1u], 1u); }
}
