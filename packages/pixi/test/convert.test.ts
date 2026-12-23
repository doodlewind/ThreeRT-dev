import assert from "node:assert/strict";
import { test } from "node:test";
import { cubeFace, equirect } from "../src/environment.ts";
import { triangles, vertexNormals } from "../src/geometry.ts";
import { absorption } from "../src/materials.ts";
import { billboard } from "../src/scene.ts";
import { packPixels, placement } from "../src/textures.ts";

const near = (a: ArrayLike<number>, b: ArrayLike<number>, by = 1e-5) => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i]! - b[i]!) <= by, `${i}: ${a[i]} is not ${b[i]}`);
};

test("a texture's frame is a repeat and an offset with v up", () => {
  assert.deepEqual(placement({ x: 0, y: 0, width: 64, height: 32 }, 64, 32, { scale: [1, 1], offset: [0, 0] }), { repeat: [1, 1], offset: [0, 0] });
  // The top left quarter: v from 1/2 to 1.
  assert.deepEqual(placement({ x: 0, y: 0, width: 32, height: 16 }, 64, 32, { scale: [1, 1], offset: [0, 0] }), { repeat: [0.5, 0.5], offset: [0, 0.5] });
  // A tiling of two, moved down by a quarter: the picture's top edge is at v = 1 - 1/4.
  assert.deepEqual(placement({ x: 0, y: 0, width: 64, height: 32 }, 64, 32, { scale: [2, 2], offset: [0, 0.25] }), { repeat: [2, 2], offset: [0, -1.25] });
});

test("buffers of pixels become RGBA", () => {
  assert.deepEqual([...packPixels(new Uint8Array([1, 2, 3, 4]), 1, 1, "bgra8unorm")!.bytes], [3, 2, 1, 4]);
  assert.deepEqual([...packPixels(new Uint8Array([9]), 1, 1, "r8unorm")!.bytes], [9, 0, 0, 255]);
  assert.equal(packPixels(new Float32Array(4), 1, 1, "rgba32float")!.format, "rgba32f");
  assert.equal(packPixels(new Uint8Array(3), 1, 1, "rgba8unorm"), null, "too short");
  assert.equal(packPixels(new Uint8Array(64), 4, 4, "bc7-rgba-unorm"), null);
});

test("strips become separate triangles, wound alike", () => {
  assert.deepEqual([...triangles(null, 4, "triangle-strip")!], [0, 1, 2, 2, 1, 3]);
  assert.deepEqual([...triangles([5, 6, 7, 8], 4, "triangle-list")!], [5, 6, 7]);
  assert.equal(triangles(null, 2, "line-list"), null);
});

test("normals of a geometry without its own", () => {
  near(vertexNormals(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), new Uint32Array([0, 1, 2])), [0, 0, 1, 0, 0, 1, 0, 0, 1]);
});

test("directions meet a cube map's faces", () => {
  assert.deepEqual(cubeFace(1, 0, 0), ["right", 0.5, 0.5]);
  assert.deepEqual(cubeFace(0, 1, 0), ["top", 0.5, 0.5]);
  assert.deepEqual(cubeFace(0, 0, -1), ["back", 0.5, 0.5]);
  // Up is the picture's top.
  assert.ok(cubeFace(1, 0.5, 0)[2] < 0.5);
  const face = (v: number) => ({ width: 1, height: 1, texels: new Float32Array([v, v, v, 1]) });
  const map = equirect({ right: face(1), left: face(2), top: face(3), bottom: face(4), front: face(5), back: face(6) }, 16);
  assert.equal(map.height, 8);
  assert.equal(map.texels[0], 3, "the first row looks up");
  assert.equal(map.texels[(7 * 16 + 8) * 4], 4);
  assert.equal(map.texels[(4 * 16 + 8) * 4], 1, "the middle looks along +x");
});

test("what a medium leaves of white light", () => {
  near(absorption([0.5, 1, 0.25], 2, 2), [0.5, 1, 0.25]);
  near(absorption([0.5, 1, 0.25], 2, 4), [0.25, 1, 0.0625]);
  assert.deepEqual(absorption([0.5, 0.5, 0.5], Infinity, 1), [1, 1, 1]);
});

test("a billboard faces the camera, where it is and as large as it is", () => {
  const world = [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1];
  // A camera turned a quarter about y, looking along -x.
  const camera = [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 20, 6, 7, 1];
  near(billboard(world, camera, "spherical"), [0, 0, -2, 0, 0, 3, 0, 0, 1, 0, 0, 0, 5, 6, 7, 1]);
  near(billboard(world, camera, "cylindrical"), [0, 0, -2, 0, 0, 3, 0, 0, 1, 0, 0, 0, 5, 6, 7, 1]);
});
