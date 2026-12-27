struct Eye { at: vec4f, right: vec4f, up: vec4f, forward: vec4f, above: vec4f }
@group(0) @binding(0) var<storage, read> positions: array<f32>;
@group(0) @binding(1) var<storage, read> corners: array<u32>;
@group(1) @binding(0) var<uniform> eye: Eye;

struct Out { @builtin(position) clip: vec4f, @location(0) @interpolate(flat, either) item: u32, @location(1) height: f32 }

@vertex fn vs(@builtin(vertex_index) n: u32) -> Out {
  let v = corners[n] * 3u;
  let p = vec3f(positions[v], positions[v + 1u], positions[v + 2u]) - eye.at.xyz;
  // Depth is near / distance along the axis: nothing is too far.
  return Out(vec4f(dot(p, eye.right.xyz), dot(p, eye.up.xyz), 0.1, dot(p, eye.forward.xyz)), n / 3u, dot(p, eye.above.xyz) + eye.above.w);
}
@fragment fn all(in: Out) -> @location(0) u32 { return in.item + 1u; }
// A mirror shows what is above it.
@fragment fn above(in: Out) -> @location(0) u32 {
  if in.height < 0.0 { discard; }
  return in.item + 1u;
}
