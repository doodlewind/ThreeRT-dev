/** The signals that have a ray in every cell of a grid. */
export interface CellSignals { shadows: boolean; indirect: boolean; reflections: boolean }

/** What a pixel looks at in the ray cells around it: the surface that a cell has its rays on, and what they found. For a
 * grid of so many pixels a cell, `readCell` gets it from the textures. At half the size the workgroup reads each cell
 * once and shares it: eight by eight pixels need four by four cells and two more on every side, one for each thread. */
export function rayCellsWGSL(step: 1 | 2, { shadows, indirect, reflections }: CellSignals, lightSlots: number) {
  return /* wgsl */ `
struct Cell${step} {
  position: vec3f,
  // Of the lobe, and negative without a surface.
  width: f32,
  normal: vec3f,${shadows ? `
  shadows: array<vec4f, LAYERS>,${lightSlots ? " lights: vec4u," : ""}` : ""}${indirect || reflections ? `
  diffuse: vec4f,` : ""}${reflections ? `
  specular: vec4f, lobe: vec4f,` : ""}
}
fn readCell${step}(logical: vec2i, size: vec2u) -> Cell${step} {
  var cell: Cell${step};
  let q = gridPixel(clamp(logical, vec2i(0), (vec2i(size) - 1) / ${step}i), size, ${step}i);
  let d = textureLoad(depth, q, 0);
  let surface = receiver(q);
  if (d >= 1.0 || surface.w < 0.0) {
    cell.width = -1.0;
    return cell;
  }
  cell.position = unproject(q, size, d).xyz;
  cell.width = surface.w;
  cell.normal = surface.xyz;
  let ray = q / stride;${shadows ? `
  for (var i = 0u; i < LAYERS; i++) { cell.shadows[i] = textureLoad(raw, ray, i, 0); }${lightSlots ? `
  cell.lights = lightsNow(q);` : ""}` : ""}${indirect || reflections ? `
  cell.diffuse = textureLoad(diffuseIn, ray, 0);` : ""}${reflections ? `
  cell.specular = textureLoad(specularIn, ray, 0);
  cell.lobe = lobeAt(q, surface);` : ""}
  return cell;
}
${step === 2 ? "var<workgroup> cells: array<Cell2, 64>;" : ""}
`;
}
