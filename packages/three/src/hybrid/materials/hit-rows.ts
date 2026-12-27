// Shared by committed hits, candidate coverage and projected decals.
export const hitRowsWGSL = (groups: boolean, fades = false) => /* wgsl */ `
struct MaterialRow { albedo: vec4f, emission: vec4f, geometry: vec4f, maps: vec4f, optics: vec4f, inputs: vec4f }
${fades ? `// optics.w is the index of refraction. Below zero it also has the opacity of the instance (HitRecords.add):
// for an unlit one, which does not refract, that alone.
fn instanceOpacity(row: MaterialRow) -> f32 {
  let w = row.optics.w;
  return select(1.0, select(floor(-0.25*w)/1023.0, -1.0-w, row.geometry.w > 0.5), w < 0.0);
}
fn refraction(row: MaterialRow) -> f32 {
  let w = row.optics.w;
  return max(1.0, select(w, -w - 4.0*floor(-0.25*w), w < 0.0 && row.geometry.w <= 0.5));
}` : ""}
@group(0) var<storage, read> materials: array<MaterialRow>;
${groups ? "@group(0) var<storage,read> groupMaterials: array<MaterialRow>;" : ""}
// Keep both addresses in integers. Attributes use the original triangle;
// normals, UVs and coverage also need the offset into the deformed stream.
// A shared batch can span more triangles than f32 can index exactly.
struct ResolvedHit { row: MaterialRow, group: u32, triangle: u32, copyOffset: u32, instance: u32 }
fn resolveHit(slot: u32, part: u32, primitive: u32) -> ResolvedHit {
  let row = materials[slot];
  ${groups ? `if (row.geometry.x < 0.0) {
    let base = u32(-1.0 - row.geometry.x);
    let stride = u32(abs(row.geometry.y));
    var group = part;
    var triangle = primitive;
    if (stride != 0u) {
      group = primitive / stride;
      triangle = primitive - group * stride;
    }
    let single = row.geometry.y < 0.0;
    let surface = groupMaterials[base + select(group, 0u, single)];
    let offset = select(0u, primitive - triangle, single);
    let instance = select(u32(surface.inputs.z), group, single);
    return ResolvedHit(surface, group, triangle, offset, instance);
  }` : ""}
  return ResolvedHit(row, part, primitive, 0u, u32(row.inputs.z));
}
`;
