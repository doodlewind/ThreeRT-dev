/** The light of a probe from every side, on a square of directions and as a few numbers. The middle of the square looks
 * along z, or up. Where the directions are few, those on the horizon matter most for what stands in the air. */
export const directionsWGSL = (up = false) => /* wgsl */ `
fn probeLuminance(v: vec3f) -> f32 { return dot(v, vec3f(0.2126, 0.7152, 0.0722)); }
// Equal areas of the unit square are equal solid angles.
fn probeDirection(uv: vec2f) -> vec3f {
  let e = 2.0 * uv - 1.0;
  let d = 1.0 - (abs(e.x) + abs(e.y));
  let r = 1.0 - abs(d);
  let phi = select((PI / 4.0) * ((abs(e.y) - abs(e.x)) / max(r, 1e-20) + 1.0), 0.0, r == 0.0);
  let f = r * sqrt(max(0.0, 2.0 - r * r));
  return vec3f(f * sign(e.x) * abs(cos(phi)), f * sign(e.y) * abs(sin(phi)), sign(d) * (1.0 - r * r))${up ? ".xzy" : ""};
}
fn probeCoordinate(${up ? "towards" : "d"}: vec3f) -> vec2f {
${up ? "  let d = towards.xzy;\n" : ""}  let r = sqrt(max(0.0, 1.0 - abs(d.z)));
  let phi = select(atan2(abs(d.y), abs(d.x)), 0.0, all(d.xy == vec2f(0))) * (2.0 / PI);
  let y = phi * r;
  let x = r - y;
  let p = select(vec2f(x, y), vec2f(1.0 - y, 1.0 - x), d.z < 0.0);
  return p * select(vec2f(1), vec2f(-1), d.xy < vec2f(0)) * 0.5 + 0.5;
}
// The texel beyond an edge of the square is one on the same edge.
fn probeWrap(at: vec2i, size: i32) -> u32 {
  var p = at;
  if (p.x < 0) { p = vec2i(-1 - p.x, size - 1 - p.y); }
  if (p.x >= size) { p = vec2i(2 * size - 1 - p.x, size - 1 - p.y); }
  if (p.y < 0) { p = vec2i(size - 1 - p.x, -1 - p.y); }
  if (p.y >= size) { p = vec2i(size - 1 - p.x, 2 * size - 1 - p.y); }
  return u32(p.y * size + p.x);
}

fn probeBasis(d: vec3f) -> array<f32, 9> {
  return array<f32, 9>(0.282095, 0.488603 * d.y, 0.488603 * d.z, 0.488603 * d.x, 1.092548 * d.x * d.y,
    1.092548 * d.y * d.z, 0.315392 * (3.0 * d.z * d.z - 1.0), 1.092548 * d.x * d.z, 0.546274 * (d.x * d.x - d.y * d.y));
}
`;
