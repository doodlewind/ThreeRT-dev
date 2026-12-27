struct Eye { at: vec4f, right: vec4f, up: vec4f, forward: vec4f, above: vec4f }
@group(0) @binding(0) var<storage, read> positions: array<f32>;
@group(0) @binding(1) var<storage, read> corners: array<u32>;
@group(0) @binding(2) var<storage, read> kept: array<u32>;
@group(1) @binding(0) var<uniform> eye: Eye;

struct Out { @builtin(position) clip: vec4f, @location(0) @interpolate(flat, either) item: u32, @location(1) height: f32 }

@vertex fn vs(@builtin(vertex_index) n: u32, @builtin(instance_index) some: u32) -> Out {
  let v = corners[n] * 3u;
  let p = vec3f(positions[v], positions[v + 1u], positions[v + 2u]) - eye.at.xyz;
  let item = n / 3u;
  // The second picture leaves out what is not kept.
  if some == 1u && (kept[item / 32u] >> (item % 32u) & 1u) == 0u { return Out(vec4f(0.0, 0.0, 0.0, 1.0), 0u, 0.0); }
  // Depth is near / distance along the axis: nothing is too far.
  return Out(vec4f(dot(p, eye.right.xyz), dot(p, eye.up.xyz), 0.1, dot(p, eye.forward.xyz)), item, dot(p, eye.above.xyz) + eye.above.w);
}
@fragment fn all(in: Out) -> @location(0) u32 { return in.item + 1u; }
// A mirror shows what is above it.
@fragment fn above(in: Out) -> @location(0) u32 {
  if in.height < 0.0 { discard; }
  return in.item + 1u;
}
