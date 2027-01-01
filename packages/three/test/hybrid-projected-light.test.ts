import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { lights } from "three/tsl";
import { Light, pictureShift } from "../src/hybrid/shared/light.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { BounceMaterials } from "../src/hybrid/tables/bounce.ts";
import { LightHistory } from "../src/hybrid/tables/lights/light-history.ts";
import { LightLists } from "../src/hybrid/tables/lights/light-lists.ts";
import { LampPicture } from "../src/hybrid/tables/lights/light-table.ts";
import { turnProjection } from "../src/hybrid/tables/lights/lights.ts";
import { traits } from "../src/hybrid/tables/materials/programs.ts";
import { shadersOf } from "./view-program.ts";

const camera = new T.PerspectiveCamera();
camera.coordinateSystem = T.WebGPUCoordinateSystem;
function lamp(light = new T.SpotLight(0xffffff, 1, 20, 0.5)) {
  light.castShadow = true;
  light.position.set(0, 5, 0);
  return light;
}
/** Where in its picture a light has a point of the world. */
function place(light: T.SpotLight, x: number, y: number, z: number) {
  light.updateMatrixWorld();
  light.target.updateMatrixWorld();
  turnProjection(light, camera);
  return new T.Vector3(x, y, z).applyMatrix4(light.shadow.matrix).toArray().slice(0, 2).map(v => Math.round(v * 1000) / 1000);
}
test("what a light projects follows it, without a shadow map", () => {
  const patterned = lamp(), framed = lamp(new T.ProjectorLight(0xffffff, 1, 20, 0.5)), coded = lamp();
  patterned.map = new T.Texture();
  (coded as { colorNode?: unknown }).colorNode = () => null;
  for (const light of [patterned, framed, coded]) {
    assert.deepEqual(place(light, 0, 0, 0), [.5, .5]);
    light.target.position.x = light.position.x = 30;
    assert.deepEqual(place(light, 30, 0, 0), [.5, .5]);
    assert.equal(light.shadow.camera.coordinateSystem, T.WebGPUCoordinateSystem);
  }
});
test("a shadow map that is not drawn anew keeps its matrix", () => {
  const light = lamp();
  light.map = new T.Texture();
  place(light, 0, 0, 0);
  light.shadow.map = {} as T.RenderTarget;
  light.shadow.autoUpdate = false;
  light.target.position.x = light.position.x = 30;
  const before = light.shadow.matrix.clone();
  place(light, 0, 0, 0);
  assert.ok(light.shadow.matrix.equals(before));
  // Nobody draws the map of a light that has lost its shadow.
  light.castShadow = false;
  assert.deepEqual(place(light, 30, 0, 0), [.5, .5]);
  light.castShadow = true;
  light.shadow.needsUpdate = true;
  assert.deepEqual(place(light, 30, 0, 0), [.5, .5]);
});
test("a plain light is left alone", () => {
  const light = lamp();
  place(light, 0, 0, 0);
  assert.ok(light.shadow.matrix.equals(new T.Matrix4()));
});

Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 128, COPY_DST: 8 }, GPUTextureUsage: { TEXTURE_BINDING: 4 } });
/** The table of the lights as a GPU has it. */
function table(lists: LightLists) {
  let rows = new ArrayBuffer(0);
  lists.rows.buffer = undefined;
  lists.rows.upload({
    limits: { maxStorageBufferBindingSize: 2 ** 27 }, createBuffer: ({ size }: { size: number }) => ({ size, destroy() {} }),
    queue: { writeBuffer: (_: unknown, __: number, data: Float32Array<ArrayBuffer>) => { rows = data.slice().buffer; } },
  } as unknown as GPUDevice);
  return { light: (row: number) => Light.view(rows, 64 * row), picture: (row: number) => LampPicture.view(rows, 64 * row) };
}

test("the rays find what a light projects in a row before the lights, once for all lists", () => {
  const patterned = lamp(new T.SpotLight(0xffffff, 1, 20, 0.5)), framed = lamp(new T.ProjectorLight(0xffffff, 1, 20, 0.5, 0.25)), plain = lamp();
  patterned.map = new T.Texture();
  for (const light of [patterned, framed]) light.updateMatrixWorld();
  const lists = new LightLists(undefined, undefined, undefined, light => { turnProjection(light, camera); return light.map ? 7 : 0; });
  lists.begin();
  assert.deepEqual(lists.add(lights([patterned])), { offset: 1, missing: [] });
  lists.scene.push(patterned, framed, plain);
  lists.finishScene(camera);
  assert.deepEqual([lists.sceneMissing, lists.projected], [[], true]);
  // The head, the picture and the light of the material, and then the frame and the three lights of the scene.
  const { light, picture } = table(lists), rowOf = (row: number) => light(row).kind >>> pictureShift;
  assert.deepEqual([3, 5, 6, 7].map(rowOf), [2, 2, 4, 0]);
  const shown = picture(2), at = [0.5, 0, 0.25, 1], along = (row: Float32Array) => at.reduce((sum, v, i) => sum + v * row[i]!, 0);
  const expected = new T.Vector4(...at).applyMatrix4(patterned.shadow.matrix);
  for (const [found, wanted] of [[along(shown.x), expected.x], [along(shown.y), expected.y], [along(shown.away), 5]]) assert.ok(Math.abs(found! - wanted!) < 1e-3);
  assert.deepEqual([shown.map, shown.near, shown.far, shown.frame], [7, 0.5, 20, 0]);
  assert.deepEqual([picture(4).map, picture(4).frame], [0, Math.fround(2 / 0.375)]);
  // Nothing of that is left without such a light.
  lists.begin();
  lists.scene.push(plain);
  lists.finishScene(camera);
  assert.deepEqual([lists.projected, lists.rows.bytes, table(lists).light(1).kind >>> pictureShift], [false, 2 * 64, 0]);
});

test("only a view with such a light has a shader for it, and a picture without room is reported", () => {
  const image = { format: "rgba8unorm", dimension: "2d", depthOrArrayLayers: 1, sampleCount: 1, usage: 4, mipLevelCount: 1, createView: () => ({}) };
  const renderer = { shadowMap: { transmitted: false }, getRenderTarget: () => null, initTexture() {} } as unknown as T.WebGPURenderer;
  const device = { limits: { maxSampledTexturesPerShaderStage: 16, maxTextureArrayLayers: 256 }, createSampler: () => ({}) } as unknown as GPUDevice;
  const hits = new BounceMaterials(renderer, device, () => image as unknown as GPUTexture);
  const view = (light: T.SpotLight) => {
    hits.begin(new T.Scene(), camera, ViewParams.create(), 0);
    hits.sceneLight(light);
    hits.finishLights(camera);
    hits.aim();
    hits.assemble();
    const fog = shadersOf({ paths: hits.paths, pictures: hits.pictures, coverage: hits.coverage, motion: true, radianceCache: true, screenProbes: true, lightVolume: true, volumetricFog: true }).fog!;
    return { asked: hits.needs.has(traits.lampPictures), read: [hits.paths!("receivers"), fog].map(code => code.includes("throughPicture(lightAt(")), key: hits.shaderKey };
  };
  const map = new T.DataTexture(new Uint8Array(4), 1, 1), own = { asked: false, read: [false, false] };
  const { key, ...plain } = view(lamp());
  assert.deepEqual(plain, own);
  assert.partialDeepStrictEqual(view(Object.assign(lamp(), { map })), { asked: true, read: [true, true] });
  assert.partialDeepStrictEqual(view(lamp(new T.ProjectorLight(0xffffff, 1, 20, 0.5))), { asked: true, read: [true, true] });
  assert.deepEqual(view(Object.assign(lamp(), { map: new T.FramebufferTexture(1, 1) })), { ...own, key });
  assert.deepEqual((hits as unknown as { lightLists: LightLists }).lightLists.sceneMissing, ["SpotLight.map"]);
});

test("another picture is a change of the light", () => {
  const history = new LightHistory(), light = lamp(), params = ViewParams.create(), scene = new T.Scene();
  const frame = () => { history.update(params, scene, [light]); return [history.changed, history.moved(light)]; };
  frame();
  assert.deepEqual(frame(), [false, false]);
  light.map = new T.Texture();
  assert.deepEqual(frame(), [true, false]);
  assert.deepEqual(frame(), [false, false]);
});
