import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import {
  attribute,
  color,
  Fn,
  mrt,
  positionLocal,
  positionWorld,
  sin,
  tangentView,
  texture,
  time,
  uniform,
  uv,
  vec3,
  vec4,
} from "three/tsl";
import { BounceMaterials } from "../src/hybrid/tracing/bounce.ts";
import { ViewParams } from "../src/hybrid/view/view.ts";

function table(previous?: BounceMaterials) {
  const device = { limits: { maxTextureArrayLayers: 256 } } as GPUDevice;
  return new BounceMaterials(
    {} as T.WebGPURenderer,
    device,
    () => assert.fail("unexpected upload"),
    "hardware",
    false,
    false,
    previous
  );
}

test("revisions revalidate a declarative surface once and keep the live uniform binding", () => {
  const hits = table();
  const m = new T.MeshPhysicalNodeMaterial();
  const geometry = new T.PlaneGeometry();
  const frame = { object: null, material: m, renderer: null, time: 0, camera: null, scene: null };
  const width = uniform(0.25);
  m.roughnessNode = width;
  m.colorNode = vec3(uv().mul(2), 0);
  const first = hits.compileMaterial(m, geometry, 1);
  assert.ok(first.fn);
  assert.ok(first.fn.params(frame).includes(0.25));
  width.value = 0.75;
  m.needsUpdate = true;
  const preview = table(hits);
  assert.equal(preview.compileMaterial(m, geometry, 1), first);
  assert.equal(hits.compileMaterial(m, geometry, 1), first);
  assert.ok(first.fn.params(frame).includes(0.75));
  // Identical WGSL, different uniform owner.
  m.roughnessNode = uniform(0.125);
  m.needsUpdate = true;
  const changed = hits.compileMaterial(m, geometry, 1);
  assert.notEqual(changed, first);
  assert.equal(changed.fn?.code, first.fn.code);
  assert.ok(changed.fn?.params(frame).includes(0.125));
});

test("in-place TSL edits, texture bindings and coverage changes invalidate hit programs", () => {
  const hits = table();
  const m = new T.MeshPhysicalNodeMaterial();
  const g = new T.PlaneGeometry();
  const image = texture(new T.DataTexture());
  const tint = color(0xff0000);
  m.colorNode = image.rgb.mul(tint);
  const compile = () => {
    m.needsUpdate = true;
    const entry = hits.compileMaterial(m, g, 1);
    assert.ok(entry.fn);
    return entry.fn;
  };
  const first = compile();
  assert.equal(compile(), first);
  tint.value.setHex(0x00ff00);
  const green = compile();
  assert.notEqual(green.code, first.code);
  const next = new T.DataTexture();
  image.value = next;
  const swapped = compile();
  assert.equal(swapped.code, green.code);
  assert.equal(swapped.textures[0], next);
  next.colorSpace = T.SRGBColorSpace;
  const srgb = compile();
  assert.notEqual(srgb.code, swapped.code);
  m.transparent = true;
  const alpha = compile();
  assert.notEqual(alpha, srgb);
  m.maskNode = uv().x.greaterThan(0.5);
  assert.ok(compile().used.includes("maskNode"));
});

test("program reuse still checks every requested geometry layout", () => {
  const hits = table();
  const m = new T.MeshPhysicalNodeMaterial();
  const g = new T.PlaneGeometry();
  const paint = attribute("paint", "vec3");
  m.colorNode = paint;
  const draw = (width: number) => {
    g.setAttribute("paint", new T.BufferAttribute(new Float32Array(width * 4), width));
    return hits.compileMaterial(m, g, 1);
  };
  const rgb = draw(3);
  const rgba = draw(4);
  assert.notEqual(rgb.fn?.code, rgba.fn?.code);
  m.needsUpdate = true;
  assert.equal(draw(4), rgba);
  assert.equal(draw(3), rgb);
  paint.setAttributeName("newPaint");
  m.needsUpdate = true;
  assert.equal(draw(3).fn, undefined);
  g.setAttribute("newPaint", g.getAttribute("paint"));
  assert.ok(draw(3).fn);
});

test("section selection follows shared attributes and rechecks converted input layouts", () => {
  const hits = table();
  const m = new T.MeshPhysicalNodeMaterial();
  const g = new T.PlaneGeometry();
  const mesh = new T.Mesh(g, m);
  g.setAttribute("paint", g.getAttribute("normal").clone());
  m.colorNode = attribute("paint", "vec3");
  hits.begin(new T.Scene(), new T.PerspectiveCamera(), ViewParams.create(), 0);
  const program = hits.compileMaterial(m, g, 1);
  assert.ok(program.fn);
  const view = g.clone();
  view.attributes = g.attributes;
  assert.equal(hits.reserve(m, view, mesh, { program }).info.entry, program);
  const converted = g.clone();
  converted.setAttribute("paint", new T.BufferAttribute(new Float32Array(16), 4));
  const other = hits.reserve(m, converted, mesh, { program }).info.entry;
  assert.notEqual(other, program);
  assert.equal(other, hits.compileMaterial(m, converted, 1));
  assert.notEqual(other.fn?.code, program.fn.code);
  // Changing an attribute does not replace the attributes dictionary.
  g.setAttribute("paint", converted.getAttribute("paint"));
  assert.equal(hits.reserve(m, view, mesh, { program }).info.entry, other);
  m.colorNode = vec3(0.5);
  m.needsUpdate = true;
  const edited = hits.reserve(m, view, mesh, { program }).info.entry;
  assert.notEqual(edited, program);
  assert.equal(edited, hits.compileMaterial(m, g, 1));
});

test("ray inputs stay live across camera-only changes and node revisions are honored", () => {
  const hits = table();
  const m = new T.MeshPhysicalNodeMaterial();
  const g = new T.PlaneGeometry();
  const wave = sin(positionWorld.y.add(time));
  m.roughnessNode = wave;
  const first = hits.compileMaterial(m, g, 1);
  assert.match(first.fn!.code, /hit\.time/);
  m.receivedShadowNode = Fn(() => vec3(1));
  m.mrtNode = mrt({ velocity: vec4(0) });
  m.needsUpdate = true;
  assert.equal(hits.compileMaterial(m, g, 1), first);
  wave.needsUpdate = true;
  m.needsUpdate = true;
  const revised = hits.compileMaterial(m, g, 1);
  assert.notEqual(revised, first);
  m.mrtNode = mrt({ output: vec4(1) });
  m.needsUpdate = true;
  assert.ok(hits.compileMaterial(m, g, 1).result?.dropped.some(d => d.slot === "mrtNode"));
});

test("Fn closures and custom material classes still recompile on needsUpdate", () => {
  const hits = table();
  const m = new T.MeshPhysicalNodeMaterial();
  const g = new T.PlaneGeometry();
  let red = true;
  m.colorNode = Fn(() => (red ? vec3(1, 0, 0) : vec3(0, 1, 0)))();
  const first = hits.compileMaterial(m, g, 1);
  red = false;
  m.needsUpdate = true;
  const second = hits.compileMaterial(m, g, 1);
  assert.ok(first.fn && second.fn);
  assert.notEqual(first.fn.code, second.fn.code);
  class Custom extends T.MeshPhysicalNodeMaterial {}
  const custom = new Custom();
  custom.colorNode = vec3(1);
  const before = hits.compileMaterial(custom, g, 1);
  custom.needsUpdate = true;
  assert.notEqual(hits.compileMaterial(custom, g, 1), before);
});

test("secondary bindings read the last material uniform without invoking frame or render callbacks", () => {
  const hits = table();
  const m = new T.MeshPhysicalNodeMaterial();
  const g = new T.PlaneGeometry();
  const frame = { object: null, material: m, renderer: null, time: 0, camera: null, scene: null };
  let updates = 0;
  const update = () => ++updates;
  const render = uniform(0.25).onRenderUpdate(update);
  const tick = uniform(0.375).onFrameUpdate(update);
  m.roughnessNode = render.add(tick);
  const { fn } = hits.compileMaterial(m, g, 1);
  assert.ok(fn && fn.approximations.some(note => note.includes("camera-updated uniform")));
  assert.ok(fn.params(frame).includes(0.25));
  render.value = 0.625;
  assert.ok(fn.params(frame).includes(0.625));
  assert.equal(updates, 0);
  g.dispose();
  m.dispose();
});

test("per-object callbacks and vertex placement retain the full revision path", () => {
  const hits = table();
  const m = new T.MeshPhysicalNodeMaterial();
  const g = new T.PlaneGeometry();
  m.roughnessNode = uniform(0).onObjectUpdate(({ object }) => object!.position.y);
  const callback = hits.compileMaterial(m, g, 1);
  assert.ok(callback.fn?.perObject);
  m.needsUpdate = true;
  assert.notEqual(hits.compileMaterial(m, g, 1), callback);
  m.roughnessNode = uniform(0.25);
  m.positionNode = positionLocal.mul(2);
  m.needsUpdate = true;
  const placed = hits.compileMaterial(m, g, 1);
  assert.ok(placed.result?.vertex);
  m.needsUpdate = true;
  assert.notEqual(hits.compileMaterial(m, g, 1), placed);
});

test("a texture's own UV matrix is shared within a view and refreshed on the next draw", () => {
  const hits = table();
  const image = new T.Texture();
  const sample = texture(image);
  const m = new T.MeshPhysicalNodeMaterial();
  const g = new T.PlaneGeometry();
  const mesh = new T.Mesh(g, m);
  const frame = { object: mesh, material: m, renderer: null, time: 0, camera: null, scene: null };
  m.colorNode = sample;
  const shared = hits.compileMaterial(m, g, 1);
  assert.ok(shared.fn);
  assert.equal(shared.fn.perObject, false);
  assert.equal(shared.objectKeys, undefined);
  const original = shared.fn.params(frame);
  image.offset.set(0.375, 0.625);
  const changed = shared.fn.params(frame);
  assert.notDeepEqual(changed, original);
  assert.ok(changed.includes(0.375) && changed.includes(0.625));

  // The same Matrix3 as an initial value does not confer texture ownership.
  const calls: number[] = [];
  const local = uniform(image.matrix).onObjectUpdate(({ object }) => {
    const x = object!.position.x;
    calls.push(x);
    return new T.Matrix3().setUvTransform(x, 0, 1, 1, 0, 0, 0);
  });
  m.colorNode = sample.rgb.mul(local.mul(vec3(1)));
  m.needsUpdate = true;
  const separate = hits.compileMaterial(m, g, 1);
  assert.ok(separate.fn?.perObject && separate.objectKeys);
  assert.deepEqual(calls, []);
  mesh.position.x = 3;
  assert.ok(separate.fn.params(frame).includes(3));
  const other = new T.Mesh(g, m);
  other.position.x = 7;
  assert.ok(separate.fn.params({ ...frame, object: other }).includes(7));
  assert.deepEqual(calls, [3, 7]);

  const dynamic = texture(image);
  dynamic.onObjectUpdate(() => image);
  m.colorNode = dynamic;
  m.needsUpdate = true;
  assert.ok(hits.compileMaterial(m, g, 1).fn?.perObject);
});

test("shader UV requirements follow program changes and live texture bindings", () => {
  const hits = table();
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const m = new T.MeshStandardNodeMaterial();
  const geometry = new T.PlaneGeometry();
  const mesh = new T.Mesh(geometry, m);
  const map = new T.Texture();
  let slot = 0;
  hits.textures.add = t => (t === map ? slot : 0);
  function draw() {
    hits.begin(scene, camera, ViewParams.create(), 0);
    return hits.reserve(m, geometry, mesh);
  }

  m.roughnessNode = uv().x;
  // The next view uses its records again.
  const first = draw(), program = first.info.fn;
  assert.ok(program);
  assert.ok(first.attr);
  assert.equal(draw().info.fn, program);

  m.roughnessNode = uniform(0.4);
  m.needsUpdate = true;
  const constant = draw(), changed = constant.info.fn;
  assert.ok(changed);
  assert.notEqual(changed, program);
  assert.equal(constant.attr, undefined);

  m.map = map;
  slot = 2;
  const textured = draw();
  assert.equal(textured.info.fn, changed);
  assert.ok(textured.attr);
  assert.equal(textured.values[12], 2);
  map.channel = 1;
  slot = 0;
  const missing = draw();
  assert.equal(missing.info.fn, changed);
  assert.equal(missing.info.uvMask, 2);
  assert.equal(missing.attr, undefined);
  slot = 3;
  const rebound = draw();
  assert.ok(rebound.attr);
  assert.equal(rebound.values[12], 3);
});

test("UV streams follow the selected shader when a texture becomes unavailable", () => {
  const hits = table();
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const image = new T.Texture();
  const m = new T.MeshStandardNodeMaterial();
  m.roughnessNode = uniform(0.3);
  m.colorNode = texture(image);
  const geometry = new T.PlaneGeometry();
  const mesh = new T.Mesh(geometry, m);
  let available = true;
  hits.textures.add = t => (t === image && available ? 1 : 0);
  function draw() {
    hits.begin(scene, camera, ViewParams.create(), 0);
    return hits.reserve(m, geometry, mesh);
  }

  const full = draw();
  assert.equal(full.info.fn?.inputs.uv, true);
  assert.ok(full.attr);
  available = false;
  const reduced = draw();
  assert.deepEqual(reduced.info.fn?.used, ["roughnessNode"]);
  assert.equal(reduced.info.fn?.inputs.uv, false);
  assert.equal(reduced.attr, undefined);
  available = true;
  const restored = draw();
  assert.equal(restored.info.fn, full.info.fn);
  assert.ok(restored.attr);

  m.colorNode = tangentView;
  m.needsUpdate = true;
  const tangent = draw();
  assert.equal(tangent.info.fn?.inputs.uv, false);
  assert.equal(tangent.info.fn?.inputs.tangentFrame, true);
  assert.ok(tangent.attr, "tangent reconstruction needs corner UVs without a direct uv() read");
});
