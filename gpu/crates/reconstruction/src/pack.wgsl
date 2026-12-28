// Convert Three's WebGPU projection to the same reverse infinite depth
// and current-to-previous, unjittered pixel motion as the live renderer.
struct Params {
  depth: vec4f, // standard projection z coefficients, has shading guide, has reflection hits
}
struct Movement { x: vec4f, y: vec4f, z: vec4f, info: vec4f }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var hdr: texture_2d<f32>;
@group(0) @binding(2) var depth: texture_depth_2d;
@group(0) @binding(3) var velocity: texture_2d<f32>;
@group(0) @binding(4) var normalId: texture_2d<f32>;
@group(0) @binding(5) var<storage,read> movements: array<Movement>;
@group(0) @binding(6) var mirror: texture_2d<f32>;
@group(0) @binding(7) var reflectionSurface: texture_2d<f32>;
@group(0) @binding(8) var materialAlbedo: texture_2d<u32>;

@vertex fn triangle(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}

struct Signals {
  @location(0) color: vec4f,
  @location(1) depth: f32,
  @location(2) motion: vec2f,
  @location(3) reactive: f32,
}

fn signals(q: vec2u) -> Signals {
  let c = clamp(textureLoad(hdr,q,0).rgb,vec3f(0),vec3f(65504));
  let z = textureLoad(depth,q,0);
  let reversed = select(0.0, saturate(0.01 * (z + params.depth.x) / params.depth.y), z < 1.0);
  // The subpixel coverage of static edges changes all the time. Let the
  // provider test visibility with depth and motion, and mark nothing.
  return Signals(vec4f(c,1), reversed, textureLoad(velocity,q,0).xy, 0.0);
}

@fragment fn upscale(@builtin(position) p: vec4f) -> Signals {
  return signals(vec2u(p.xy));
}

fn info(q: vec2u) -> vec4f {
  let packed = textureLoad(normalId,q,0);
  var info = movements[u32(packed.z) + 2048u * u32(packed.w)].info;
  // Whole steps of two above the roughness say how the material uses light.
  info.y -= 2.0 * floor(0.5 * max(info.y,0.0));
  return info;
}

struct Joint {
  @location(0) color: vec4f,
  @location(1) depth: f32,
  @location(2) motion: vec2f,
  @location(3) reactive: f32,
  @location(4) overlay: vec4f,
  @location(5) bypass: f32,
}

@fragment fn joint(@builtin(position) p: vec4f) -> Joint {
  let q = vec2u(p.xy);
  let s = signals(q);
  // The colour stays under the overlay too. The provider enlarges each by itself, so that at an outline a little of what
  // lies below shows through: black there was a black line round everything that stands against the sky.
  let overlay = select(0.0,1.0,s.depth == 0.0 || info(q).y < 0.0);
  return Joint(s.color, s.depth, s.motion, s.reactive, s.color * overlay, overlay);
}

struct Guides {
  @location(0) diffuse: vec4f,
  @location(1) specular: vec4f,
  @location(2) normal: vec4f,
  @location(3) roughness: f32,
  @location(4) hit: f32,
}

fn packGuides(q: vec2u, albedo: vec2u) -> Guides {
  let m = info(q);
  var diffuse: vec3f;
  var spec: vec3f;
  if ((albedo.y >> 24u) == 255u && m.y >= 0.0) {
    // The material already removed the metallic contribution from diffuse.
    diffuse = unpack4x8unorm(albedo.x).rgb;
    spec = unpack4x8unorm(albedo.y).rgb;
  } else {
    // Motion rows tag materials that cannot reuse camera color as -1 - rgb.
    // Their albedo is still valid for the denoiser.
    let color = select(m.z, -1.0 - m.z, m.z < 0.0);
    let rgb = unpack4x8unorm(u32(color)).rgb;
    diffuse = rgb * (1.0 - m.w);
    spec = mix(vec3f(0.04), rgb, saturate(m.w));
  }
  // The material lobe refines shading only. Identity and overlay selection
  // always come from the geometry and its movement row.
  var lobe = vec3f(textureLoad(normalId,q,0).xy, m.y);
  if (params.depth.z > 0.0 && m.y >= 0.0) {
    let surface = textureLoad(reflectionSurface,q,0).xyz;
    if (surface.z >= 0.0) { lobe = surface; }
  }
  let xy = lobe.xy;
  let z = 1.0 - abs(xy.x) - abs(xy.y);
  let n = normalize(vec3f(xy + select(vec2f(-1),vec2f(1),xy >= vec2f(0))*min(z,0.0), z));
  let hit = clamp(textureLoad(mirror,q,0).a * params.depth.w,0.0,65504.0);
  return Guides(vec4f(diffuse,1),vec4f(spec,1),vec4f(n,1),saturate(lobe.z),hit);
}

@fragment fn guides(@builtin(position) p: vec4f) -> Guides {
  return packGuides(vec2u(p.xy), vec2u(0));
}

@fragment fn guidesWithMaterial(@builtin(position) p: vec4f) -> Guides {
  let q = vec2u(p.xy);
  return packGuides(q, textureLoad(materialAlbedo,q,0).xy);
}
