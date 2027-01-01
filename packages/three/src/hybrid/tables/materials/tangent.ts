/** What a hit needs of the texture coordinates of a triangle, in one word, as `encodeUV` (textures/surface.ts) has it. `b` and
 * `c` are the sides of the triangle from its first corner, and `ab` and `ac` how far the coordinates go along them. */
export const tangentWGSL = /* wgsl */ `
fn octaves(q: f32) -> i32 { return i32(bitcast<u32>(q * 1.41421356) >> 23u) - 63; }
fn densityCode(q: vec2f) -> u32 {
  let peak = max(q.x,q.y);
  if (!(peak > 0.0 && peak < 3e38)) { return 0u; }
  let k = clamp(octaves(min(peak,1e19)*min(peak,1e19)),1,127);
  // (Along u it can be zero.)
  let ratio = clamp(q.y / max(q.x,1e-4*q.y), 0.000690533966, 1448.15469);
  let cube = ratio*ratio*ratio;
  return u32(k) | (u32(octaves(cube*cube)) << 7u);
}
fn tangentWord(ab: vec2f, ac: vec2f, b: vec3f, c: vec3f) -> u32 {
  let det = ab.x*ac.y - ab.y*ac.x;
  let t = (b*ac.y-c*ab.y)*sign(det);
  var oct = t.xy / max(abs(t.x)+abs(t.y)+abs(t.z),1e-30);
  if (t.z < 0.0) { oct = (1.0-abs(oct.yx)) * select(vec2f(-1),vec2f(1),oct >= vec2f(0)); }
  let axis = vec2u(round(127.0*(oct+1.0)));
  let n = cross(b,c);
  let q = (dot(c,c)*ab*ab - 2.0*dot(b,c)*ab*ac + dot(b,b)*ac*ac) / dot(n,n);
  return axis.x | (axis.y << 8u) | (densityCode(q) << 16u) | select(0u,0x40000000u,det<0.0);
}`;
