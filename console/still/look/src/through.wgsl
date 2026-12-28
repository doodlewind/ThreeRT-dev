// `at` is the middle of the picture. `size`: how many rays are in all rows before it and beside it, pixels up, rays in a row, and how
// many places there are for what is found.
struct Rays { at: vec4f, right: vec4f, up: vec4f, forward: vec4f, size: vec4u }
struct Found { count: atomic<u32>, all: array<u32> }
@group(0) @binding(0) var<storage, read> positions: array<f32>;
@group(0) @binding(1) var<storage, read> corners: array<u32>;
@group(1) @binding(0) var<uniform> rays: Rays;
@group(2) @binding(0) var<storage, read_write> found: Found;

struct Out { @builtin(position) clip: vec4f, @location(0) @interpolate(flat, either) item: u32, @location(1) far: f32 }

@vertex fn vs(@builtin(vertex_index) n: u32) -> Out {
  let v = corners[n] * 3u;
  let p = vec3f(positions[v], positions[v + 1u], positions[v + 2u]);
  return Out(vec4f(dot(p, rays.right.xyz) - rays.at.x, dot(p, rays.up.xyz) - rays.at.y, 0.5, 1.0), n / 3u, dot(p, rays.forward.xyz));
}
// Everything on the way of each ray, in no order: which ray, how far along it, and what.
@fragment fn fs(in: Out) {
  let n = atomicAdd(&found.count, 1u);
  if n >= rays.size.w { return; }
  let ray = rays.size.x + u32(in.clip.x) + (rays.size.y - 1u - u32(in.clip.y)) * rays.size.z;
  found.all[n * 3u] = ray;
  found.all[n * 3u + 1u] = bitcast<u32>(in.far);
  found.all[n * 3u + 2u] = in.item;
}
