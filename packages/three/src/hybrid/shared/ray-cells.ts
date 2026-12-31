import { unrolled } from "./unrolled.ts";
import { viewLayers } from "./shadow-channels.ts";

/** The signals that have a ray in every cell of a grid. */
export interface CellSignals { shadows: boolean; indirect: boolean; reflections: boolean }

/** The threads of the resolve in each direction, one for every pixel. */
export const cellGroup = 8;

/** What a pixel looks at in the ray cells around it: the surface that a cell has its rays on, and what they found. For a
 * grid of so many pixels a cell, `readCell` gets it from the textures. The workgroup reads each cell once and shares it: its
 * pixels lie in four by four cells at half the size and in eight by eight at full size, and need `radius` more on every
 * side. So a pixel reads one or two cells, and not all of the 25 that it looks at. Packed as the textures are, the cells of
 * both grids fit into the 16 KB that every device has for a workgroup. */
export function rayCellsWGSL(step: 1 | 2, { shadows, indirect, reflections }: CellSignals, lightSlots: number, radius: number) {
  const side = cellGroup / step + 2 * radius;
  return /* wgsl */ `
struct Cell${step} {
  position: vec3f,
  // Of the lobe, and negative without a surface.
  width: f32,
  normal: vec3f,${reflections ? `
  // What its rays for the reflections count for together.
  sent: f32,
  lobe: vec4f, specular: vec2u,` : ""}${indirect ? `
  diffuse: vec2u,` : ""}${shadows ? `
  shadows: array<u32, LAYERS>,${lightSlots ? " lights: array<u32, LAYERS>," : ""}` : ""}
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
${shadows ? `
  ${lightSlots ? `let lights = lightsNow(q);
  ` : ""}${unrolled("i", viewLayers(lightSlots), `cell.shadows[i] = pack4x8unorm(textureLoad(raw, q / stride, i, 0));${lightSlots ? " cell.lights[i] = lights[i];" : ""}`)}` : ""}${indirect || reflections ? `
  let diffuse = textureLoad(diffuseIn, q / receiverStride, 0);` : ""}${indirect ? `
  cell.diffuse = pack(diffuse);` : ""}${reflections ? `
  cell.sent = diffuse.a;
  cell.specular = pack(textureLoad(specularIn, q / receiverStride, 0));
  cell.lobe = lobeAt(q, surface);` : ""}
  return cell;
}
const SIDE${step} = ${side};
var<workgroup> cells${step}: array<Cell${step}, ${side ** 2}>;
`;
}
