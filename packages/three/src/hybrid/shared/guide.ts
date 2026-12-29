// Geometry still owns visibility, motion and ray offsets. The optional
// reflection attachment describes the lobe of the visible material only.

export const decodeNormal = /* wgsl */ `
fn decodeOct(xy: vec2f) -> vec3f {
  let z = 1.0 - abs(xy.x) - abs(xy.y);
  let signXY = select(vec2f(-1), vec2f(1), xy >= vec2f(0));
  return normalize(vec3f(xy + signXY * min(z, 0.0), z));
}
`;

/** What a pixel showed: its depth, its normal, the object with the age of its light above, and the age of the surface
 * with the lobe of its reflections above. */
export const shownWGSL = /* wgsl */ `
fn shownId(guide: vec4u) -> u32 { return guide.z & 0xffffffu; }
`;

export const reflectionGuide = /* wgsl */ `
@group(0) var reflectionSurface: texture_2d<f32>;

fn resolvedLobe(g: vec4f, geometry: vec4f) -> vec4f {
  if (g.z < 0.0 || geometry.w < 0.0) { return geometry; }
  return vec4f(decodeOct(g.xy),g.z);
}

fn reflectionLobe(p: vec2i, geometry: vec4f) -> vec4f {
  return resolvedLobe(textureLoad(reflectionSurface,p,0),geometry);
}

// Above two, the last channel also has the roughness that lies under a clear coat, in steps of two (see packUnderCoat).
fn lobeStrength(g: vec4f) -> f32 { return g.w - 2.0*floor(0.5*max(g.w,0.0)); }

// The lobe that the light of the probes is for. Under a clear coat it is that of the base, around the normal of the coat.
fn glossLobe(p: vec2i, geometry: vec4f) -> vec4f {
  let g = textureLoad(reflectionSurface,p,0);
  let lobe = resolvedLobe(g,geometry);
  return vec4f(lobe.xyz,select(lobe.w,(floor(0.5*g.w)-1.0)/62.0,g.w >= 2.0));
}

// The existing age needs at most six bits. Keep the low byte intact and
// store two normal components plus width above it. A width code of zero
// means no guide. Only a proven-zero response gets the reserved code 255.
fn reflectionTag(g: vec4f) -> u32 {
  if (g.z < 0.0) { return 0u; }
  let width = select(1u + u32(round(saturate(g.z) * 253.0)), 255u, g.w < 0.0);
  return (pack4x8snorm(vec4f(g.xy,0,0)) << 16u) | (width << 8u);
}

fn sameReflection(a:u32, b:u32) -> bool {
  if ((a >> 8u) == (b >> 8u)) { return true; }
  let x = (a >> 8u) & 255u;
  let y = (b >> 8u) & 255u;
  if (min(x,y) == 0u || max(x,y) == 255u || abs(i32(x)-i32(y)) > 10) { return false; }
  let n = decodeOct(unpack4x8snorm(a >> 16u).xy);
  let m = decodeOct(unpack4x8snorm(b >> 16u).xy);
  return dot(n,m) > 0.995;
}
`;
