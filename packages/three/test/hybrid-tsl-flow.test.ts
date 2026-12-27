import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import {
  Fn,
  cameraPosition,
  expression,
  float,
  fwidth,
  instanceIndex,
  ivec2,
  mx_noise_float,
  normalGeometry,
  normalLocal,
  positionGeometry,
  positionLocal,
  screenUV,
  texture,
  textureLoad,
  time,
  uniform,
  uv,
  varyingProperty,
  vec3,
  vertexIndex,
  wgslFn,
} from "three/tsl";
import { compileNodeMaterial, withPositionVaryings } from "../src/tsl.ts";
import { resolver } from "../src/hybrid/scene/attributes.ts";

const frame = { camera: new T.PerspectiveCamera(), scene: null, renderer: null, material: null, object: null, time: 0 };

test("dropping a derivative slot preserves live resources and shares the remaining hybrid outputs", () => {
  const m = new T.MeshStandardNodeMaterial();
  const amount = uniform(0.35);
  const weight = normalLocal.y.mul(amount).toVar("weight");
  const field = mx_noise_float(positionGeometry.mul(5)).mul(weight).toVar();
  m.colorNode = vec3(field.mul(fwidth(uv().x.add(time))));
  m.roughnessNode = field;
  m.metalnessNode = weight;
  for (const context of [{ hybrid: {} }, {}]) {
    const fn = compileNodeMaterial(m, context);
    assert.deepEqual(fn.used, ["roughnessNode", "metalnessNode"]);
    assert.deepEqual(
      fn.dropped.map(d => d.slot),
      ["colorNode"]
    );
    assert.match(fn.dropped[0]!.needs.join(" "), /fwidth/);
    assert.equal(fn.inputs.normal, true);
    assert.equal(fn.inputs.time, false);
    assert.equal(fn.inputs.uv, false);
    assert.doesNotMatch(fn.code, /o\.animated/);
    const copies = context.hybrid ? 1 : 2;
    assert.equal(fn.code.match(/var normalLocal\s*:/g)?.length, copies);
    assert.equal(fn.code.match(/weight = .*m\.mp\[0\]\.x/g)?.length, copies);
    assert.match(fn.code, /o\.metal\w* = weight/);
    assert.match(fn.code, /var nodeVar\d+\s*:\s*f32/);
    const helpers = Array.from(fn.helpers.matchAll(/\bfn (\w+)/g), x => x[1]);
    assert.ok(helpers.length > 1);
    assert.equal(new Set(helpers).size, helpers.length);
    assert.deepEqual(fn.params(frame).slice(0, 2), [amount.value, 0]);
    amount.value += 0.1;
    assert.equal(fn.params(frame)[0], amount.value);
  }
});

test("explicit varyings preserve the vertex writer and resolve consumers at a secondary hit", () => {
  const m = new T.MeshStandardNodeMaterial();
  const point = varyingProperty("vec3", "customPoint");
  const writer = Fn(() => {
    point.assign(positionGeometry);
    return positionGeometry.add(1);
  })();
  m.positionNode = writer;
  m.colorNode = point;
  m.roughnessNode = point.y;
  const geometry = new T.BoxGeometry();
  const fn = compileNodeMaterial(m, { hybrid: { attribute: resolver(geometry, 1, []) } });
  assert.deepEqual(fn.dropped, []);
  assert.deepEqual(fn.used, ["colorNode", "roughnessNode", "positionNode"]);
  assert.deepEqual(
    fn.attributes?.map(a => a.name),
    ["position"]
  );
  assert.match(fn.code, /hitAttribute\(hit, 0u\)\.xyz/);
  assert.equal(fn.vertex?.writesVaryings, true);
  assert.match(fn.vertex!.code, /= vert\.restP;/);
  assert.doesNotMatch(fn.code + fn.vertex!.code, /customPoint/);
  assert.match(fn.approximations.join(" "), /varyingProperty/);
  assert.equal(m.positionNode, writer);
  // The camera executes the original writer but returns the shared
  // computed position for the visible and cutout passes.
  const view = new T.MeshStandardNodeMaterial();
  view.positionNode = withPositionVaryings(writer, vec3(4, 5, 6));
  const camera = compileNodeMaterial(view, { hybrid: {} }).vertex!;
  assert.equal(camera.writesVaryings, true);
  assert.match(camera.code, /p = vec3<f32>\( 4\.0, 5\.0, 6\.0 \)/);
  geometry.dispose();
});

test("camera-facing placement can write multiple varying types for animated cutouts", () => {
  const m = new T.MeshBasicNodeMaterial();
  const center = varyingProperty("vec3");
  const power = varyingProperty("float", "power");
  m.positionNode = Fn(() => {
    const seed = instanceIndex.toFloat().mul(0.15).toVar();
    const p = cameraPosition.add(vec3(seed)).toVar();
    center.assign(p);
    power.assign(time.add(seed).sin());
    return p.add(positionGeometry.mul(0.1));
  })();
  m.colorNode = vec3(1, 0.7, 0.1);
  m.opacityNode = center.length().mul(power).mul(positionGeometry.x);
  const fn = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(fn.dropped, []);
  assert.match(fn.code, /hit\.inst/);
  assert.match(fn.code, /hit\.time/);
  assert.match(fn.code, /o\.opacity = o\.opacity/);
  assert.match(fn.vertex!.code, /vert\.copy/);
  assert.doesNotMatch(fn.code + fn.vertex!.code, /nodeVarying|\bpower\b/);
  assert.ok(fn.params(frame).every(Number.isFinite));
});

test("unavailable vertex inputs drop only their own varying consumers", () => {
  const m = new T.MeshStandardNodeMaterial();
  const point = varyingProperty("vec3", "unavailableValue");
  m.colorNode = point;
  m.roughnessNode = float(0.35);
  const missing = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(missing.used, ["roughnessNode"]);
  assert.match(missing.dropped[0]!.needs.join(" "), /varyingProperty unavailableValue/);
  m.positionNode = Fn(() => {
    point.assign(vec3(vertexIndex.toFloat()));
    return positionGeometry;
  })();
  const indexed = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(indexed.used, ["roughnessNode", "positionNode"]);
  assert.match(indexed.dropped[0]!.needs.join(" "), /vertexIndex/);
  assert.doesNotMatch(indexed.code + indexed.vertex!.code, /unavailableValue/);
  m.positionNode = Fn(() => {
    point.assign(vec3(screenUV, 1));
    return positionGeometry;
  })();
  const screen = compileNodeMaterial(m, { hybrid: {} });
  assert.equal(screen.vertex, null);
  assert.deepEqual(
    screen.dropped.map(d => d.slot),
    ["colorNode", "positionNode"]
  );
});

test("the clearcoat fallback reads the normal in both standalone and combined surface flows", () => {
  const m = new T.MeshPhysicalNodeMaterial();
  m.clearcoatNormalNode = vec3(0, 0, 1);
  const compile = () => compileNodeMaterial(m, { hybrid: {} });
  assert.equal(compile().inputs.normal, true);
  m.roughnessNode = float(0.5);
  const combined = compile();
  assert.deepEqual(combined.used, ["roughnessNode", "clearcoatNormalNode"]);
  assert.equal(combined.inputs.normal, true);
  m.clearcoatNormalNode = null;
  assert.equal(compile().inputs.normal, false);
});

test("surface, position and shadow inputs belong to their own generated functions", () => {
  const m = new T.MeshStandardNodeMaterial();
  m.colorNode = vec3(uv(), 1);
  m.positionNode = positionLocal.add(normalLocal.mul(0.25));
  m.castShadowPositionNode = positionGeometry.add(normalGeometry.mul(time));
  const fn = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(fn.dropped, []);
  assert.equal(fn.inputs.uv, true);
  assert.equal(fn.inputs.time, false);
  assert.equal(fn.inputs.normal, false);
  assert.deepEqual(fn.vertex?.inputs, {
    uv: false,
    normal: true,
    restPosition: false,
    restNormal: false,
    time: false,
  });
  assert.deepEqual(fn.shadowVertex?.inputs, {
    uv: false,
    normal: true,
    restPosition: true,
    restNormal: true,
    time: true,
  });
  m.castShadowPositionNode = m.positionNode;
  const shared = compileNodeMaterial(m, { hybrid: {} });
  assert.equal(shared.vertex, shared.shadowVertex);
});

test("vertex texture reads distinguish texel loads, filtered reads and built-in displacement", () => {
  const a = new T.Texture(),
    b = new T.Texture();
  const m = new T.MeshStandardNodeMaterial();
  const texel = textureLoad(a, ivec2(0), 0).rgb;
  const compile = () => {
    const fn = compileNodeMaterial(m, { hybrid: {} });
    assert.deepEqual(fn.dropped, []);
    assert.ok(fn.vertex);
    return fn.vertex;
  };
  m.positionNode = positionLocal.add(texel);
  const load = compile();
  assert.deepEqual(load.resources!.map(r => r.node.value), [a, a]);
  assert.doesNotMatch(load.code, /vertexSampler/);
  assert.equal(load.inputs.uv, false);
  m.positionNode = positionLocal.add(texel).add(texture(b, uv()).rgb);
  const mixed = compile();
  assert.deepEqual(mixed.resources!.map(r => r.node.value), [a, a, b, b]);
  assert.match(mixed.code, /vertexSampler1/);
  assert.doesNotMatch(mixed.code, /vertexSampler0/);
  assert.equal(mixed.inputs.uv, true);
  m.displacementMap = a;
  m.positionNode = positionLocal;
  const displaced = compile();
  assert.match(displaced.code, /vertexSampler0/);
  assert.equal(displaced.inputs.normal, true);
  assert.equal(displaced.inputs.uv, true);
  assert.equal(displaced.inputs.restNormal, false);
});

test("incidental shader text cannot request vertex data or animate a static material", () => {
  const m = new T.MeshStandardNodeMaterial();
  m.roughnessNode = expression("0.25 /* hit.time hit.uv hit.t */", "float");
  m.positionNode = expression("vec3f(0.0) /* vert.uv vert.n vert.time vert.restP */", "vec3");
  const fn = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(fn.dropped, []);
  assert.match(fn.code, /hit\.time/);
  assert.doesNotMatch(fn.code, /o\.animated/);
  assert.equal(fn.inputs.uv || fn.inputs.tangentFrame || fn.inputs.time, false);
  assert.ok(fn.vertex);
  assert.equal(Object.values(fn.vertex.inputs).some(Boolean), false);
});

test("custom WGSL receives typed arguments and the hybrid interface still rejects unbound symbols", () => {
  const m = new T.MeshStandardNodeMaterial();
  const wave = wgslFn("fn wave(p: vec2f, t: f32) -> f32 { return sin(p.x + t); }");
  m.roughnessNode = wave({ p: uv(), t: time });
  const valid = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(valid.dropped, []);
  assert.equal(valid.hybridSurface, true);
  assert.equal(valid.inputs.uv, true);
  assert.equal(valid.inputs.time, true);

  m.roughnessNode = expression("hit.unknownField", "float");
  const invalid = compileNodeMaterial(m, { hybrid: {} });
  assert.equal(invalid.hybridSurface, false);
});
