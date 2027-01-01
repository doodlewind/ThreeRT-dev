import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { turnProjection } from "../src/hybrid/tables/lights/lights.ts";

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
  light.shadow.needsUpdate = true;
  assert.deepEqual(place(light, 30, 0, 0), [.5, .5]);
});
test("a plain light is left alone", () => {
  const light = lamp();
  place(light, 0, 0, 0);
  assert.ok(light.shadow.matrix.equals(new T.Matrix4()));
});
