// What stands where in the tables of the materials. Script writes and reads the rows by these names (`hitAt`), and so does the
// text of the shaders (`hitIn`).
import { array, f32, mat4x4f, struct, vec2f, vec3f, vec4f, Vectors } from "../../graph/struct.ts";

/** What a ray finds at the instance that it has hit, or at a section or a copy of it. A place in another table is written
 * by `placeOf`. */
export const HitRow = struct("HitRow", {
  color: vec3f,
  metalness: f32,
  /** The color of an unlit material. */
  emissive: vec3f,
  /** The number of its program, or 0. */
  program: f32,
  /** The place of its first triangle among the normals. With a mark this is a group (`groupAt`). */
  normals: f32,
  /** Above zero for a flat one. For hits that are used again it is the number of the instance, with this sign. */
  flatShading: f32,
  roughness: f32,
  /** 1 for an unlit one. 2, or -1 for a lit one, has the colors of the vertices only for its program. */
  unlit: f32,
  map: f32,
  emissiveMap: f32,
  roughnessMap: f32,
  metalnessMap: f32,
  /** The place of its corners. With a mark they have no texture coordinates. */
  corners: f32,
  /** The row of its material. Below zero it is -1 minus that, and the corners have colors. */
  material: f32,
  transmission: f32,
  /** Below zero with the opacity of the copy (`instanceOpacity`). */
  ior: f32,
  /** One more than the place of its attributes, or 0. */
  attributes: f32,
  /** Below zero its triangles are in the pool of virtual meshes (clusters.ts). */
  firstTriangle: f32,
  copy: f32,
  /** Bits of `hitFlags`, and above them the list of its lights. */
  flags: f32,
});
export const hitAt = HitRow.words;

/** The rows as the shaders have them. */
export const HitVectors = new Vectors("MaterialRow", HitRow, ["albedo", "emission", "geometry", "maps", "optics", "inputs"]);
/** What a shader writes for the fields of the hit that a variable has. */
export const hitIn = (variable: string) => HitVectors.fields(variable);

// No hit needs all of these fields. What only some have stands in a place that they have no other use for.
/** Other names for fields of a hit, for those that use them so. */
function meaning<const M extends Record<string, keyof typeof hitAt>>(names: M) {
  const all = <V>(values: { readonly [K in keyof typeof hitAt]: V }) =>
    Object.fromEntries(Object.entries(names).map(([name, field]) => [name, values[field]])) as { readonly [K in keyof M]: V };
  return { at: all(hitAt), of: (variable: string) => all(hitIn(variable)) };
}
/** Surfaces that blend. How they do, from 2 on: three numbers for each way (`blendModes`), for the sides that rays meet. */
export const { at: layerAt, of: layerIn } = meaning({ blend: "transmission" });
/** Decals. The depth is below zero, which tells them from all others. `facing` has the side as well. */
export const { at: decalAt, of: decalIn } = meaning({ order: "flatShading", depth: "transmission", facing: "ior" });
/** Particles. The place of their stride has a mark. `triangles` is 0 for one that faces the camera. */
export const { at: particleAt, of: particleIn } = meaning({ stride: "attributes", kind: "firstTriangle", triangles: "copy" });
/** An instance that has several rows. `triangles`: so many have a row each, or below zero only one for all. */
export const { at: groupAt, of: groupIn } = meaning({ first: "normals", triangles: "flatShading" });

/** Where each way to blend starts in `layerAt.blend`. A layer of the last one says itself how (scene/blend.ts). */
export const blendModes = { normal: 2, additive: 5, node: 8, multiply: 11, subtract: 14, custom: 17 };

export const hitFlags = {
  /** Its program decides what a ray passes. */
  coverage: 1,
  /** Glass that also blends. */
  blends: 2,
  /** Glass with a thickness. */
  thick: 4,
  maskShadowNode: 8,
  /** The shadow has a color. */
  tintsShadow: 16,
  castShadowNode: 32,
  alphaHash: 64,
  wireframe: 128,
  alphaToCoverage: 256,
  receivesShadow: 512,
};
/** The number of the list of lights stands above the flags. Its 14 bits are all that a float still counts exactly. */
export const lightListShift = 10;
/** A shadow ray asks the program. */
export const shadowPrograms = hitFlags.coverage | hitFlags.maskShadowNode | hitFlags.castShadowNode;
/** Some of the pixels are open, each time others. */
export const stochastic = hitFlags.alphaHash | hitFlags.alphaToCoverage;
/** Where it is open depends on the place and the pixel. */
export const spatialFlags = stochastic | hitFlags.wireframe;

/** What many shaders ask about the hit that a variable has. */
export const isLayer = (hit: string) => `${layerIn(hit).blend} >= ${blendModes.normal}.0`;
export const hasFlags = (hit: string, flags: number | string) => `(u32(${hitIn(hit).flags}) & ${flags}u) != 0u`;
export const lightsOf = (hit: string) => `u32(${hitIn(hit).flags}) >> ${lightListShift}u`;
/** The row of its material. */
export function materialOf(hit: string) {
  const { material } = hitIn(hit);
  return `properties[u32(select(${material}, -1.0-${material}, ${material} < 0.0))]`;
}

/** `particleAt.kind`. Those with triangles of a mesh have their stride above the first three. */
export const particleFlags = { points: 1, line: 2, soft: 4, object: 8 };
export const particleStrideShift = 3;

/** What a program has in the row itself: its parameters and its textures, by the names that compiled programs have for
 * them. More of it goes to rows of their own (`MoreParameters`, `MoreResources`). */
const program = { mp: array(vec4f, 8), mt: array(vec4f, 2) };

/** What does not depend on the mesh. Maps are numbers of textures, and 0 is none. */
export const MaterialProperties = struct("MaterialProperties", {
  ...program,
  normalScale: vec2f,
  normalMap: f32,
  specularIntensity: f32,
  attenuationColor: vec3f,
  attenuationDistance: f32,
  opacity: f32,
  alphaTest: f32,
  alphaMap: f32,
  /** The row of its own environment, or 0. */
  environment: f32,
  clearcoat: f32,
  clearcoatRoughness: f32,
  clearcoatMap: f32,
  clearcoatRoughnessMap: f32,
  specularColor: vec3f,
  diffuseRoughness: f32,
  specularIntensityMap: f32,
  specularColorMap: f32,
  diffuseRoughnessMap: f32,
  retroreflectivity: f32,
  /** Times how much there is. */
  sheenColor: vec3f,
  sheenRoughness: f32,
  /** Its direction, as long as it is strong. */
  anisotropy: vec2f,
  sheenColorMap: f32,
  sheenRoughnessMap: f32,
  iridescence: f32,
  iridescenceIOR: f32,
  iridescenceThicknessMinimum: f32,
  iridescenceThicknessMaximum: f32,
  iridescenceMap: f32,
  iridescenceThicknessMap: f32,
  anisotropyMap: f32,
  objectSpaceNormalMap: f32,
  clearcoatNormalScale: vec2f,
  clearcoatNormalMap: f32,
  bumpMap: f32,
  aoMap: f32,
  aoMapIntensity: f32,
  lightMap: f32,
  lightMapIntensity: f32,
  transmissionMap: f32,
  thicknessMap: f32,
  thickness: f32,
  dispersion: f32,
  unused: vec2f,
  bumpScale: f32,
  /** Bits of `materialFlags`. */
  flags: f32,
  /** Which light model it has (models.ts), and what only that one needs. */
  model: f32,
  modelMap: f32,
  shininess: f32,
  modelMapNearest: f32,
  /** The rows of the next parameters of its program, of which all that follow come right after the first, and in the last
   * number that of its other textures and buffers. */
  spill: vec4f,
});
export const materialAt = MaterialProperties.words;
export const MaterialVectors = new Vectors("Material", MaterialProperties, ["mp", "mt", "detail", "attenuation", "coverage", "coat", "spec",
  "specMaps", "sheen", "grain", "film", "filmMaps", "relief", "baked", "glass", "bump", "model", "spill"]);
export const materialIn = (variable: string) => MaterialVectors.fields(variable);
/** What decides where a surface is open. */
export const openings = MaterialVectors.part("opacity", "alphaTest", "alphaMap", "environment");
/** What the functions of a light model need (models.ts). */
export const lightModel = MaterialVectors.part("model", "modelMap", "shininess", "modelMapNearest");

export const materialFlags = { noFog: 1, hidesBack: 2, hidesFront: 4 };

// Other rows of the same table. Each is found by a number, and whoever has that number knows what it is.
/** A volume in front of the camera or beside it. */
export const VolumeProperties = struct("VolumeProperties", {
  ...program,
  world: mat4x4f,
  inverse: mat4x4f,
  /** The list of its lights, or 0. */
  lights: f32,
});
export const volumeAt = VolumeProperties.words;
export const volumeIn = (variable: string) => MaterialVectors.fields(variable, VolumeProperties);

/** The environment that a material brings of its own. */
export const EnvironmentProperties = struct("EnvironmentProperties", {
  map: f32,
  intensity: f32,
  /** The level of the map for the roughest surface. */
  roughest: f32,
  /** How it is combined with the color, for materials that reflect it like a mirror. */
  combine: f32,
  turnX: vec3f,
  reflectivity: f32,
  turnY: vec3f,
  /** Above zero it is refracted. */
  refractionRatio: f32,
  turnZ: vec3f,
  specularMap: f32,
});
export const environmentAt = EnvironmentProperties.words;
export const environmentIn = (variable: string) => MaterialVectors.fields(variable, EnvironmentProperties);

export const MoreParameters = struct("MoreParameters", { mp: program.mp });
/** Textures after those in the row of the material, and the buffers. */
export const MoreResources = struct("MoreResources", { textures: array(vec4f, 2), buffers: array(vec4f, 6) });
export const moreAt = MoreResources.words;

/** So many numbers and textures of a program are in the row of the material. */
export const inlineParameters = program.mp.size / 4, inlineTextures = program.mt.size / 4;
