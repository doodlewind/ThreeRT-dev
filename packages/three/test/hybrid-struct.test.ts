import assert from "node:assert/strict";
import test from "node:test";
import * as d from "typegpu/data";
import { array, f32, mat3x3f, mat4x4f, struct, Struct, u32, vec2f, vec2u, vec3f, vec4f, vec4u, Vectors, type Type } from "../src/hybrid/graph/struct.ts";
import * as table from "../src/hybrid/tables/lights/light-table.ts";
import * as light from "../src/hybrid/shared/light.ts";
import * as view from "../src/hybrid/shared/view.ts";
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

test("a row of vectors gives each field its own numbers", () => {
  const Row = struct("Row", { rows: array(vec4f, 2), axis: vec3f, near: f32, corner: vec2f, kind: f32, far: f32, turn: mat4x4f });
  const vectors = new Vectors("Vectors", Row, ["rows", "a", "b", "c", "d", "e", "f"]);
  assert.equal(vectors.wgsl, "struct Vectors { rows: array<vec4f,2>, a: vec4f, b: vec4f, c: vec4f, d: vec4f, e: vec4f, f: vec4f }");
  assert.deepEqual(vectors.fields("hit.row"), {
    rows: "hit.row.rows", axis: "hit.row.a.xyz", near: "hit.row.a.w", corner: "hit.row.b.xy", kind: "hit.row.b.z", far: "hit.row.b.w",
    turn: ["hit.row.c", "hit.row.d", "hit.row.e", "hit.row.f"],
  });
  // Another struct in the same memory.
  assert.deepEqual(vectors.fields("row", struct("Other", { size: vec2f, count: f32, flags: f32, color: vec3f, place: vec4f, end: vec3f, last: f32 })), {
    size: "row.rows[0].xy", count: "row.rows[0].z", flags: "row.rows[0].w", color: "row.rows[1].xyz", place: "row.a", end: "row.b.xyz", last: "row.b.w",
  });
  const some = vectors.part("corner", "far"), all = vectors.part("axis", "near");
  assert.deepEqual([some.of("row"), some.fields("v"), all.of("row")], ["row.b.xyw", { corner: "v.xy", far: "v.w" }, "row.a"]);
  assert.throws(() => vectors.part("near", "far"), /not in one vector/);
  assert.throws(() => new Vectors("Vectors", Row, ["rows", "a"]), /has 8 vectors/);
  assert.throws(() => new Vectors("Vectors", Row, ["a", "rows", "b", "c", "d", "e", "f"]), /elsewhere/);
});

test("all rows of the table of materials fit into one", () => {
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
