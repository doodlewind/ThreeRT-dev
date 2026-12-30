import assert from "node:assert/strict";
import test from "node:test";
import * as d from "typegpu/data";
import { array, f32, mat3x3f, mat4x4f, struct, Struct, u32, vec2f, vec2u, vec3f, vec4f, vec4u, type Type } from "../src/hybrid/graph/struct.ts";
import * as table from "../src/hybrid/tables/lights/light-table.ts";
import * as light from "../src/hybrid/shared/light.ts";
import * as view from "../src/hybrid/shared/view.ts";
import { tablesWGSL } from "../src/hybrid/passes/hits/paths.ts";
import * as layout from "../src/hybrid/tables/materials/layout.ts";

// Another implementation of the layout rules, made from the same fields.
function twin(type: Type): d.AnyWgslData {
  if (type instanceof Struct) return d.struct(Object.fromEntries(Object.entries<Type>(type.fields).map(([key, field]) => [key, twin(field)])));
  const [, element, count] = /^array<(\w+), (\d+)>$/.exec(type.name) ?? [];
  if (count) return d.arrayOf((type as { element?: Struct }).element ? twin((type as { element?: Struct }).element!) : d[element as "vec4f"], Number(count));
  return d[type.name as "f32"];
}

function agrees(type: Struct) {
  const other = twin(type) as d.WgslStruct;
  assert.equal(type.size, d.sizeOf(other), type.name);
  for (const key of Object.keys(type.fields))
    assert.equal(type.offset(key), d.memoryLayoutOf(other, at => at[key]).offset, `${type.name}.${key}`);
}

test("fields are where the shading language puts them", () => {
  const Inner = struct("Inner", { a: vec3f, b: f32, c: vec2f });
  agrees(Inner);
  agrees(struct("Outer", {
    flag: u32, corner: vec2u, axis: vec3f, near: f32, far: f32, turn: mat3x3f, after: f32, project: mat4x4f, one: f32,
    ids: vec4u, rows: array(vec4f, 3), last: u32, inner: array(Inner, 2), end: vec3f,
  }));
  for (const type of Object.values({ ...view, ...light, ...table, ...layout })) if (type instanceof Struct) agrees(type as unknown as Struct);
});

test("the shaders have the rows of materials as vectors, each of which begins with a field", () => {
  const wgsl = tablesWGSL("", 0, false, 0, [], false, false, false, false, false, false);
  const agree = (struct: string, type: Struct, first: Record<string, number>) => {
    let at = 0;
    const found: Record<string, number> = {};
    for (const [, name, count = "1"] of new RegExp(`struct ${struct} \\{([^}]*)\\}`).exec(wgsl)![1]!.matchAll(/(\w+): (?:array<vec4f,(\d+)>|vec4f)/g)) {
      found[name!] = at;
      at += 4 * Number(count);
    }
    assert.deepEqual(found, first);
    assert.equal(type.size, 4 * at);
  };
  const { hitAt: hit, materialAt: material, volumeAt: volume, environmentAt: environment, moreAt: more } = layout;
  agree("MaterialRow", layout.HitRow, { albedo: hit.color, emission: hit.emissive, geometry: hit.normals, maps: hit.map, optics: hit.corners, inputs: hit.attributes });
  agree("Material", layout.MaterialProperties, {
    mp: material.parameters, mt: material.textures, detail: material.normalScale, attenuation: material.attenuationColor, coverage: material.opacity,
    coat: material.clearcoat, spec: material.specularColor, specMaps: material.specularIntensityMap, sheen: material.sheenColor, grain: material.anisotropy,
    film: material.iridescence, filmMaps: material.iridescenceMap, relief: material.clearcoatNormalScale, baked: material.aoMap,
    glass: material.transmissionMap, bump: material.unused, model: material.model, spill: material.moreParameters,
  });
  // The other rows of that table are read through its vectors.
  assert.deepEqual([volume.world, volume.inverse, volume.lights], [material.normalScale, material.specularColor, material.iridescence]);
  assert.deepEqual([environment.map, environment.turnX, environment.turnY, environment.turnZ, more.textures, more.buffers], [0, 4, 8, 12, 0, 8]);
  for (const type of [layout.VolumeProperties, layout.EnvironmentProperties, layout.MoreParameters, layout.MoreResources])
    assert.ok(type.size <= layout.MaterialProperties.size, type.name);
});

test("a loader reads a block of a uniform buffer field by field, never as a whole", () => {
  const Lamp = struct("Lamp", { place: vec3f, kind: u32, power: f32 });
  assert.equal(Lamp.loader("lampAt", "params.lamps[i]", "i: u32").trim(),
    "fn lampAt(i: u32) -> Lamp { return Lamp(params.lamps[i].place, params.lamps[i].kind, params.lamps[i].power); }");
});

test("names read and write the memory that is uploaded", () => {
  const Lamp = struct("Lamp", { place: vec3f, power: f32 });
  const Fog = struct("Fog", { density: f32, layers: u32, color: vec3f, lamps: array(Lamp, 2), masks: vec4u });
  const fog = Fog.create();
  fog.density = 0.5;
  fog.layers = 3;
  fog.color.set([1, 2, 3]);
  fog.lamps[1].place.set([4, 5, 6]);
  fog.lamps[1].power = 7;
  fog.masks[1] = 0xffffffff;
  const memory = Fog.bytes(fog), floats = new Float32Array(memory.buffer), integers = new Uint32Array(memory.buffer);
  assert.deepEqual([floats[0], integers[1], ...floats.slice(4, 7), ...floats.slice(12, 16), integers[17]], [0.5, 3, 1, 2, 3, 4, 5, 6, 7, 0xffffffff]);
  assert.equal(Fog.bytes(fog, Fog.offset("lamps")).length, 32);

  const copy = Fog.copy(fog);
  fog.density = 1;
  assert.deepEqual([copy.density, copy.layers, copy.lamps[1].power], [0.5, 3, 7]);

  assert.equal(Fog.set(copy, fog), true);
  assert.equal(copy.density, 1);
  assert.equal(Fog.set(copy, fog), false);

  // A row of a larger table.
  const table = new Float32Array(8), second = Lamp.view(table.buffer, 16);
  second.power = 2;
  second.place[0] = 1;
  assert.deepEqual([...table], [0, 0, 0, 0, 1, 0, 0, 2]);
  assert.equal(Lamp.bytes(second).byteOffset, 16);
});

test("a wrong name is an error, and so is a vector in place of the one there", () => {
  const Fog = struct("Fog", { density: f32, color: vec3f });
  const fog = Fog.create();
  // @ts-expect-error There is no such field.
  assert.equal(fog.densty, undefined);
  // @ts-expect-error The memory would keep the old one.
  assert.throws(() => { fog.color = new Float32Array(3); }, TypeError);
  assert.throws(() => array(vec3f as unknown as typeof vec4f, 2), /gaps/);
});

test("the shader gets the same struct, after those inside", () => {
  const Lamp = struct("Lamp", { place: vec3f, power: f32 });
  const Fog = struct("Fog", { density: f32, lamps: array(Lamp, 2), others: array(Lamp, 1) });
  assert.equal(Fog.wgsl, `struct Lamp {
  place: vec3f,
  power: f32,
}
struct Fog {
  density: f32,
  lamps: array<Lamp, 2>,
  others: array<Lamp, 1>,
}
`);
});
