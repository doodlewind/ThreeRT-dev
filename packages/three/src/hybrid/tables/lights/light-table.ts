// The table with the lights that the rays read. All of its rows have the size of a light. A list is a head, somewhere
// in the table, and its lights in a row after each other. The bits of the light grid follow after all rows.
import { f32, struct, u32, vec3f, type View } from "../../graph/struct.ts";
import { Light } from "../../shared/light.ts";

export const rowSize = 64;

/** The head of a list. */
export const LightList = struct("LightList", {
  /** The ambient lights together. */
  ambient: vec3f,
  count: u32,
  /** The center of the grid (light-grid.ts), and the width of its widest cells. */
  center: vec3f,
  width: f32,
  /** The first vector of the grid, and how many vectors a cell has. There is no grid with none. */
  cells: u32,
  stride: u32,
  /** The row of the first light. */
  first: u32,
  /** How many hemisphere lights are in the rows before that one. */
  skies: u32,
  /** How many of the lights have no range. */
  endless: u32,
});

/** The light of a hemisphere light from above and from below. */
export const SkyLight = struct("SkyLight", {
  direction: vec3f,
  sky: vec3f,
  ground: vec3f,
});
export interface SkyLight extends View<typeof SkyLight> {}

/** The structs of the table, with the functions that read them from it by the row. */
export const lightTableWGSL = (table: string) => LightList.wgsl + SkyLight.wgsl +
  LightList.reader("lightList", table, rowSize) + SkyLight.reader("skyLight", table, rowSize) + Light.reader("lightAt", table, rowSize);

/** What a surface or a ray gets from the lights of a list. */
export const lightListsWGSL = /* wgsl */ `
@group(0) var<storage,read> lightRows: array<vec4u>;
${lightTableWGSL("lightRows")}

// The ambient and hemisphere lights on an open surface.
fn ambientIrradiance(n: vec3f, list: LightList) -> vec3f {
  var light = list.ambient;
  for (var i = 1u; i <= list.skies; i++) {
    let hemisphere = skyLight(list.first - i);
    light += mix(hemisphere.ground, hemisphere.sky, 0.5 + 0.5 * dot(n, hemisphere.direction));
  }
  return light;
}
// The same as radiance. Integrated over the cosine lobe it gives Three's
// irradiance, and since r188 it also lights gloss.
fn ambientRadiance(d: vec3f, list: LightList) -> vec3f {
  var light = list.ambient;
  for (var i = 1u; i <= list.skies; i++) {
    let hemisphere = skyLight(list.first - i);
    light += select(hemisphere.ground, hemisphere.sky, dot(d, hemisphere.direction) > 0.0);
  }
  return light / PI;
}

// Vector irradiance of a one-sided spherical polygon. Its length accounts
// for the aperture and its axis is a representative direction for the BRDF.
// This needs no extra texture units for the camera's LTC lookup tables.
fn sphericalEdge(a: vec3f, b: vec3f) -> vec3f {
  let n = cross(a,b);
  let sine = length(n);
  return n * (atan2(sine,dot(a,b))/max(1e-7,sine));
}
fn rectangleIrradiance(light: Light, p: vec3f) -> vec3f {
  let center = light.position - p;
  let w = vec3f(light.range, light.decay, light.outerCone);
  let h = light.direction;
  if (dot(center,cross(w,h)) <= 0.0) { return vec3f(0); }
  let a = normalize(center-w-h);
  let b = normalize(center+w-h);
  let c = normalize(center+w+h);
  let d = normalize(center-w+h);
  return .5*(sphericalEdge(a,b)+sphericalEdge(b,c)+sphericalEdge(c,d)+sphericalEdge(d,a));
}
`;
