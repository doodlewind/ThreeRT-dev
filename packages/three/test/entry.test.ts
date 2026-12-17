import assert from "node:assert/strict";
import test from "node:test";
import * as root from "../src/index.ts";
import * as path from "../src/path.ts";
import * as tsl from "../src/tsl.ts";
import * as hybrid from "../src/hybrid.ts";

test("@threert/three/path is the path tracer, and @threert/three exports the same", () => {
  assert.equal(typeof path.PathTracedRenderer, "function");
  assert.deepEqual(Object.keys(root).sort(), Object.keys(path).sort());
  assert.equal(root.PathTracedRenderer, path.PathTracedRenderer);
});

test("the former names are the same classes, so code written for them still runs", () => {
  assert.equal(path.ThreeRTRenderer, path.PathTracedRenderer);
  assert.equal(path.PathTracingRenderer, path.PathTracedRenderer);
  assert.equal(tsl.ThreeRTRenderer, tsl.PathTracedRenderer);
  assert.ok(tsl.PathTracedRenderer.prototype instanceof path.PathTracedRenderer);
  assert.equal(hybrid.enableRayTracing, hybrid.enableHybridRayTracing);
});
