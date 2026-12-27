import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import {
  Fn,
  attribute,
  dFdx,
  fwidth,
  instanceIndex,
  positionLocal,
  positionWorld,
  screenSize,
  storage,
  texture,
  uniform,
  uniformArray,
  uv,
  vec3,
} from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { resolver } from "../src/hybrid/scene/attributes.ts";

const frame = {
  object: null,
  material: null,
  renderer: null,
  time: 0,
  camera: new T.PerspectiveCamera(),
  scene: new T.Scene(),
};
const options = { hybrid: { extraParameters: true, surfaceFootprint: true } };

test("uniformArray elements stay live across dynamic and literal reads, including a row boundary", () => {
  const m = new T.MeshStandardNodeMaterial();
  const palette = Array.from({ length: 16 }, (_, i) => new T.Vector4(i, 0.5, 1, 0));
  const a = uniformArray<"vec4">(palette, "vec4"),
    base = uniformArray<"color">([new T.Color(0xff0000)], "color");
  m.positionNode = positionLocal.add(a.element(instanceIndex).xyz.mul(uniform(0.5)));
  m.colorNode = a.element(uniform(8, "uint")).xyz.add(base.element(0) as unknown as T.Node<"vec3">);
  m.roughnessNode = a.element(instanceIndex).y;
  const f = compileNodeMaterial(m, options);
  assert.deepEqual(f.dropped, []);
  assert.match(f.vertex!.code, /motion\.params\[.*vert\.copy/);
  assert.match(f.code, /rtArrayElement\(m,/);
  assert.equal(f.vertex!.parameterSlots, 17);
  assert.equal(f.vertex!.params(frame)[64], 0.5);
  assert.equal(f.params(frame).length, 72);
  assert.deepEqual(f.params(frame).slice(64, 67), [1, 0, 0]);
  palette[8]!.x = 29;
  assert.equal(f.params(frame)[32], 29);
  assert.equal(f.vertex!.params(frame)[32], 29);
  palette.pop();
  assert.throws(() => f.params(frame), /size changed/);
});

test("literal reads take one value and over-budget dynamic reads preserve independent slots", () => {
  const m = new T.MeshStandardNodeMaterial();
  const palette = Array.from({ length: 1024 }, (_, i) => new T.Vector3(i, 1, 0)),
    a = uniformArray<"vec3">(palette, "vec3");
  m.colorNode = a.element(100);
  const one = compileNodeMaterial(m, options);
  assert.equal(one.params(frame).length, 32);
  palette[100] = new T.Vector3(1, 2, 3);
  assert.deepEqual(one.params(frame).slice(0, 3), [1, 2, 3]);
  m.colorNode = a.element(instanceIndex);
  m.positionNode = positionLocal.add(a.element(instanceIndex));
  m.metalnessNode = uniform(0.2);
  const many = compileNodeMaterial(m, options);
  assert.deepEqual(many.vertex!.resources!.map(({ name, space }) => [name, space]), [["vertexBuffer0", "uniform"]]);
  assert.equal(many.dropped.filter(d => d.needs.join().includes("uniformArray")).length, 1);
  assert.equal(many.params(frame)[0], 0.2);
});

test("surface derivatives are opt-in and never replay a texture read or an arbitrary graph", () => {
  const m = new T.MeshStandardNodeMaterial();
  m.roughnessNode = fwidth(positionWorld.x.mul(uniform(2)).sin());
  m.metalnessNode = dFdx(positionLocal.y);
  const f = compileNodeMaterial(m, options);
  assert.deepEqual(f.dropped, []);
  assert.match(f.code, /rtPixelDelta\(hit,1u\)/);
  assert.doesNotMatch(f.code, /\b(fwidth|dpdx|dpdy)\(/);
  assert.ok(f.approximations.some(a => a.includes("footprint")));
  assert.equal(compileNodeMaterial(m, { hybrid: {} }).dropped.length, 2);
  m.metalnessNode = dFdx(texture(new T.Texture(), uv()).r);
  assert.deepEqual(
    compileNodeMaterial(m, options).dropped.map(d => d.slot),
    ["metalnessNode"]
  );
});

test("variadic min and max retain their arity in a differentiated vector", () => {
  const m = new T.MeshStandardNodeMaterial();
  m.colorNode = Fn(() => {
    const edge = positionWorld.x.max(0).min(positionWorld.y).abs();
    return fwidth(vec3(edge, positionWorld.z, 0).toVar());
  })();
  const f = compileNodeMaterial(m, options);
  assert.deepEqual(f.dropped, []);
  assert.match(f.code, /rtPixelDelta/);
  assert.match(f.code, /max\(/);
});

test("attribute footprints use a per-triangle basis, a constant instance has zero gradient", () => {
  const g = new T.PlaneGeometry();
  g.setAttribute("unit", new T.BufferAttribute(new Float32Array(16), 4));
  g.setAttribute("gain", new T.InstancedBufferAttribute(new Float32Array([1, 2]), 1));
  const m = new T.MeshStandardNodeMaterial();
  const span = attribute("unit", "vec4").y;
  m.colorNode = vec3(fwidth(uv().x.sub(0.5).mul(span)), dFdx(span), screenSize.x);
  m.roughnessNode = dFdx(attribute("gain", "float"));
  const f = compileNodeMaterial(m, { hybrid: { ...options.hybrid, attribute: resolver(g, 2, []) } });
  assert.deepEqual(f.dropped, []);
  assert.deepEqual(
    f.attributes?.map(a => a.name),
    ["uv", "position", "unit", "gain"]
  );
  assert.match(f.code, /rtAttributeDelta\(hit,1u,0u,0u\)/);
  assert.match(f.code, /rtAttributeDelta\(hit,1u,2u,1u\)/);
  assert.doesNotMatch(f.code, /rtAttributeDelta\(hit,1u,3u/);
  assert.match(f.code, /textureDimensions\(depth\)/);
});

test("nested read-only storage lookups stay on the GPU and writable bindings are rejected", () => {
  const colors = new T.StorageBufferAttribute(new Float32Array(12), 3);
  const indices = new T.StorageBufferAttribute(new Uint32Array([2, 1, 0]), 1);
  const data = storage(colors, "vec3").toReadOnly();
  const index = storage(indices, "uint").toReadOnly();
  const m = new T.MeshStandardNodeMaterial();
  m.colorNode = data.element(index.element(instanceIndex));
  m.roughnessNode = storage(colors, "vec3").element(0).x;
  const f = compileNodeMaterial(m, { hybrid: { extraResources: true } });
  assert.deepEqual(f.storage, [colors, indices]);
  assert.match(f.code, /rtStorage\(m,0u,rtStorage\(m,1u,hit.inst,1u\).x,3u\)/);
  assert.deepEqual(
    f.dropped.map(d => d.slot),
    ["roughnessNode"]
  );
  assert.match(f.dropped[0]!.needs.join(" "), /read-only/);
});

test("extended array rows preserve uint bits, ordinary uniforms and a ninth texture", () => {
  const words = Array(40).fill(0);
  words[39] = 0xfedcba98;
  const a = uniformArray<"uint">(words, "uint");
  const maps = Array.from({ length: 9 }, () => new T.Texture());
  const m = new T.MeshStandardNodeMaterial();
  m.colorNode = maps.reduce<T.Node<"vec3">>((v, t) => v.add(texture(t, uv()).xyz), vec3(a.element(instanceIndex)));
  m.metalnessNode = uniform(0.375);
  const f = compileNodeMaterial(m, { hybrid: { extraParameters: true, extraResources: true } });
  assert.deepEqual(f.dropped, []);
  assert.ok(f.code.includes("rtArrayElement"));
  assert.deepEqual(f.params(frame).slice(156, 161), [0xba98, 0xfedc, 0, 0, 0.375]);
  assert.deepEqual(f.textures, maps);
});

test("derivatives may follow an unmodified local, assignment keeps a raster-only diagnostic", () => {
  for (const edited of [false, true]) {
    const m = new T.MeshStandardNodeMaterial();
    m.roughnessNode = Fn(() => {
      const v = positionWorld.x.toVar();
      if (edited) v.mulAssign(3);
      return fwidth(v);
    })();
    const f = compileNodeMaterial(m, options);
    assert.equal(f.dropped.length, Number(edited));
    if (edited) assert.match(f.dropped[0]!.needs.join(" "), /modified local/);
  }
});
