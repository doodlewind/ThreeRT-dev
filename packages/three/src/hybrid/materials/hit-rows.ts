/** Whether instances have a record for each section or copy, and whether one also has sections with records of their own
 * (`HitRecords.addRuns`). */
export type Groups = boolean | "runs";
const PLACE = 0x4000_0000, MARK = 0x2000_0000;
const word = new Float32Array(1), bits = new Uint32Array(word.buffer);
/** Where a record is in its table, as one of the numbers of a row, and whether the place has a mark. A float counts exactly
 * only to 2^24, which is 256 MB of records, so the place stands in the bits. With `PLACE` they are always those of an
 * ordinary number: none that is no number, and none so small that a GPU may take it for zero. Zero is place zero too. */
export function placeOf(record: number, mark = false) {
  bits[0] = PLACE | (mark ? MARK : 0) | record;
  return word[0];
}
export function isMarked(place: number) {
  word[0] = place;
  return (bits[0] & MARK) !== 0;
}
const placesWGSL = /* wgsl */ `
fn placeOf(x: f32) -> u32 { return bitcast<u32>(x) & ${MARK - 1}u; }
fn isMarked(x: f32) -> bool { return (bitcast<u32>(x) & ${MARK}u) != 0u; }`;
// Shared by committed hits, candidate coverage and projected decals.
export const hitRowsWGSL = (groups: Groups, fades = false) => /* wgsl */ `
// geometry.x, optics.x and inputs.x are places in tables. The first has a mark where it is one in groupMaterials, the second
// where there are no texture coordinates, and the third where it is that of a particle or how many records one has.
struct MaterialRow { albedo: vec4f, emission: vec4f, geometry: vec4f, maps: vec4f, optics: vec4f, inputs: vec4f }${placesWGSL}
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
${groups ? `// Without a branch: with one, rays next to those that take it lost color channels on Apple GPUs, whole blocks at a time.
fn resolveHit(slot: u32, part: u32, primitive: u32) -> ResolvedHit {
  let own = materials[slot];
  let grouped = isMarked(own.geometry.x);
  let stride = select(0u, u32(abs(own.geometry.y)), grouped);
  let single = grouped && own.geometry.y < 0.0;
  let copy = primitive / max(stride, 1u);
  let group = select(part, copy, stride != 0u);
  let triangle = select(primitive, primitive - copy * stride, stride != 0u);
  ${groups === "runs" ? `let first = select(0u, placeOf(own.geometry.x) + select(group, 0u, single), grouped);
  let run = groupMaterials[first].geometry.xy;
  let runs = grouped && isMarked(run.x);
  let span = select(1u, u32(run.y), runs);
  let at = select(first, placeOf(run.x) + primitive / span, runs);
  let member = groupMaterials[at];` : "let member = groupMaterials[select(0u, placeOf(own.geometry.x) + select(group, 0u, single), grouped)];"}
  let row = MaterialRow(select(own.albedo, member.albedo, grouped), select(own.emission, member.emission, grouped),
    select(own.geometry, member.geometry, grouped), select(own.maps, member.maps, grouped),
    select(own.optics, member.optics, grouped), select(own.inputs, member.inputs, grouped));
  return ResolvedHit(row, ${groups === "runs" ? "select(group, at, runs), select(triangle, primitive % span, runs)" : "group, triangle"}, select(0u, primitive - triangle, single), select(u32(row.inputs.z), group, single));
}` : `fn resolveHit(slot: u32, part: u32, primitive: u32) -> ResolvedHit {
  let row = materials[slot];
  return ResolvedHit(row, part, primitive, 0u, u32(row.inputs.z));
}`}
`;
