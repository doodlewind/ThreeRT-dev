import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { vec3, vec4 } from "three/tsl";
import { sphereOf } from "../src/hybrid/scene/geometry-content.ts";
import { leavesVertices } from "../src/hybrid/view/draws/copies.ts";

test("only a material that leaves the vertices in their place lets copies be left out", () => {
  const node = (values: object) => Object.assign(new T.MeshStandardNodeMaterial(), values);
  assert.ok(leavesVertices(new T.MeshStandardMaterial({ map: new T.Texture(), alphaTest: 0.5, transparent: true })));
  assert.ok(leavesVertices(node({ colorNode: vec3(1), normalNode: vec3(0, 0, 1) })));
  assert.ok(!leavesVertices(node({ positionNode: vec3(1) })));
  assert.ok(!leavesVertices(node({ vertexNode: vec4(1) })));
  assert.ok(!leavesVertices(new T.MeshStandardMaterial({ displacementMap: new T.Texture() })));
  class Waving extends T.MeshStandardNodeMaterial {
    override setupPosition(builder: T.NodeBuilder) { return super.setupPosition(builder); }
  }
  assert.ok(!leavesVertices(new Waving()));
});

test("the sphere around a geometry is that of its vertices as they are now", () => {
  const g = new T.BoxGeometry(2, 2, 2), position = g.getAttribute("position");
  g.boundingSphere = new T.Sphere(new T.Vector3(), 0.1);
  const { radius } = sphereOf(g)!;
  assert.ok(Math.abs(radius - Math.sqrt(3)) < 1e-6);
  assert.equal(sphereOf(g), sphereOf(g));
  position.array.forEach((x, i, all) => { all[i] = 3 * x; });
  position.needsUpdate = true;
  assert.ok(Math.abs(sphereOf(g)!.radius - 3 * radius) < 1e-5);
  // Rows with other values between them.
  const rows = new T.InterleavedBuffer(new Float32Array([1, 0, 0, 90, -1, 0, 0, 90]), 4);
  assert.equal(sphereOf(new T.BufferGeometry().setAttribute("position", new T.InterleavedBufferAttribute(rows, 3, 0)))!.radius, 1);
});

test("positions that change or are only on the GPU have no sphere", () => {
  const moving = new T.BoxGeometry(), empty = new T.BufferGeometry();
  (moving.getAttribute("position") as T.BufferAttribute).setUsage(T.DynamicDrawUsage);
  assert.equal(sphereOf(moving), undefined);
  assert.equal(sphereOf(empty), undefined);
  empty.setAttribute("position", new T.StorageBufferAttribute(new Float32Array(9), 3));
  assert.equal(sphereOf(empty), undefined);
});
