import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { depthTransform } from "../src/hybrid/shared/depth.ts";

// Reproduce storage rounding, including rounding each matrix to the
// precision of the uniform buffer. The CPU reference inverts the very
// same quantized projection in double precision at the stored depth.
function uniform(m: T.Matrix4) {
  return new T.Matrix4().fromArray(Float32Array.from(m.elements));
}
function check(camera: T.PerspectiveCamera | T.OrthographicCamera, near: number, far: number) {
  camera.coordinateSystem = T.WebGPUCoordinateSystem;
  camera.near = near;
  camera.far = far;
  camera.setViewOffset(3200, 1800, 1001, 788, 1888, 912);
  camera.position.set(-342.715, 21.087, -127.119);
  camera.lookAt(4, -62, 76);
  camera.updateMatrixWorld();
  const projection = uniform(camera.projectionMatrix);
  const inverse = camera.matrixWorld.clone().multiply(projection.clone().invert());
  const original = camera.projectionMatrix.clone();
  const m = uniform(depthTransform(camera, new T.Matrix4()));
  assert.deepEqual(camera.projectionMatrix, original);
  assert.equal(m.elements[11] === 0, camera instanceof T.OrthographicCamera);
  for (const z of [0, 0.01, 0.8, 0.97, 0.9995, 0.99993, 1 - 2 ** -24]) {
    const stored = Math.fround(z);
    const clip = new T.Vector4(0.376, -0.831, stored, 1);
    const reference = clip.clone().applyMatrix4(inverse);
    reference.divideScalar(reference.w);
    if (m.elements[11] !== 0) clip.z -= 1;
    const result = clip.applyMatrix4(m);
    result.divideScalar(result.w);
    const error = result.sub(reference).length();
    assert.ok(error < 2e-4, "World-space drift at " + stored + " was " + error);
  }
}

test("inverse depth stays stable across a translated asymmetric frustum", () => {
  check(new T.PerspectiveCamera(55, 16 / 9), 0.062, 1320);
  check(new T.PerspectiveCamera(76, 16 / 9), 0.311, 580);
});
test("orthographic depth keeps its ordinary linear origin", () => {
  check(new T.OrthographicCamera(-5, 5, 4, -4), 0.086, 1500);
});
