import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { float, vec4 } from "three/tsl";
import { RadianceCache, radianceBytes } from "../src/hybrid-radiance.ts";
import { MotionTable, TemporalFilter } from "../src/hybrid-temporal.ts";
import { visibilityWGSL } from "../src/hybrid-visibility.ts";

test("the cache needs a history, a free binding and space for the whole table", () => {
  const cache = new RadianceCache();
  const limits = {
    maxStorageBuffersPerShaderStage: 8,
    maxBufferSize: radianceBytes,
    maxStorageBufferBindingSize: radianceBytes,
  } as GPUSupportedLimits;
  assert.equal(cache.blocker(true, 7, limits), null);
  assert.equal(cache.blocker(true, 8, limits), "storage-limit");
  for (const key of ["maxStorageBufferBindingSize", "maxBufferSize"] as const) {
    assert.equal(cache.blocker(true, 7, { ...limits, [key]: radianceBytes - 1 }), "storage-limit");
  }
  assert.equal(cache.blocker(false, 7, limits), "temporal-required");
});

test("cells are cleared once after each reset", () => {
  const cache = new RadianceCache();
  let clears = 0;
  const encoder = { clearBuffer: () => { clears++; } } as unknown as GPUCommandEncoder;
  for (let i = 0; i < 3; i++) cache.begin(encoder);
  assert.equal(clears, 1);
  cache.invalidate();
  for (let i = 0; i < 3; i++) cache.begin(encoder);
  assert.equal(clears, 2);
});

test("a camera cut keeps world-space light, a lighting cut does not", () => {
  const filter = new TemporalFilter(12);
  const scene = new T.Scene();
  const params = new Float32Array(152);
  const draw = (camera: T.Camera, lights: T.Light[] = []) => {
    const frames = filter.prepare(params, scene, camera, null, lights);
    return [frames, filter.takeRelit()];
  };
  const camera = new T.PerspectiveCamera(), other = new T.PerspectiveCamera();
  assert.deepEqual(draw(camera), [1, true]);
  assert.deepEqual(draw(camera), [2, false]);
  assert.deepEqual(draw(other), [1, false]);
  other.position.x = 100;
  other.updateMatrixWorld();
  assert.deepEqual(draw(other), [1, false]);
  const sun = new T.DirectionalLight();
  assert.deepEqual(draw(other, [sun]), [1, true]);
  assert.deepEqual(draw(other, [sun]), [2, false]);
  // The two can happen in one frame.
  assert.deepEqual(draw(camera), [1, true]);
  sun.dispose();
  filter.dispose();
});

test("animated lighting rejects stale history while all four subpixels keep rotating", () => {
  const filter = new TemporalFilter(12);
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera();
  const params = new Float32Array(152);
  const prepare = (lights: T.Light[] = []) => filter.prepare(params, scene, camera, null, lights);
  const phases = new Set<number>();
  for (let i = 0; i < 4; i++) {
    filter.invalidateLighting();
    assert.equal(prepare(), 1);
    assert.equal(params[145], 0);
    assert.equal(params[31], i);
    phases.add(params[147]!);
  }
  assert.equal(phases.size, 4);
  assert.equal(prepare(), 2);
  assert.equal(params[145], 1);
  const sun = new T.DirectionalLight();
  assert.equal(prepare([sun]), 1);
  assert.equal(params[145], 0);
  assert.equal(params[31], 5);
  assert.equal(prepare(), 1);
  assert.equal(params[31], 6);
  sun.dispose();
  filter.reset();
  assert.equal(prepare(), 1);
  assert.equal(params[31], 0);
  assert.equal(params[147], 0);
  filter.dispose();
});

test("only a known zero camera response bypasses reflection samples", () => {
  const table = new MotionTable(true);
  const material = new T.MeshStandardNodeMaterial();
  const mesh = new T.Mesh(new T.PlaneGeometry(), material);
  function check(skip: boolean, roughness = 1, m: T.Material = material) {
    table.begin();
    const batch = table.register(mesh, 1, m);
    assert.equal(batch.receiver % 2, roughness);
    assert.equal(batch.skipReflection, skip);
  }
  check(false);
  table.classifyReflections = true;
  check(true);
  // r187 assigns roughness before applying a custom output color.
  material.outputNode = vec4(1);
  check(true);
  material.outputNode = null;
  material.fragmentNode = vec4(1);
  check(false);
  material.fragmentNode = null;
  material.roughnessMap = new T.Texture();
  check(false);
  material.roughnessMap.dispose();
  material.roughnessMap = null;
  material.roughnessNode = float(0.15);
  check(false);
  material.roughnessNode = null;
  material.roughness = 0.06;
  check(false, 0.06);
  material.envMap = new T.Texture();
  check(false, 0.06);
  material.roughness = 2;
  check(false);
  const coat = new T.MeshPhysicalNodeMaterial();
  coat.clearcoatNode = float(0.5);
  check(false, 1, coat);
  coat.clearcoatNode = null;
  coat.clearcoat = 1;
  check(false, 1, coat);
  const basic = new T.MeshBasicMaterial();
  check(false, -1, basic);
  basic.dispose();
  table.dispose();
  mesh.geometry.dispose();
  material.envMap.dispose();
  material.dispose();
  coat.dispose();
});

test("each lookup and update is counted once in either trace layout", () => {
  const options = {
    bounce: "// full lighting",
    temporal: true,
    sampling: "adaptive" as const,
    counters: { sampling: true },
  };
  const ordinary = visibilityWGSL("", options);
  assert.doesNotMatch(ordinary, /RadianceCell|resolveRadiance/);
  const cached = { ...options, radianceLibrary: "// shared cell helpers" };
  const combined = visibilityWGSL("", cached);
  const split = visibilityWGSL("", { ...cached, split: true });
  for (const code of [combined, split]) {
    assert.equal(code.match(/fn resolveRadiance\(/g)?.length, 1);
  }
  const diagnostics = (s: string) => s.match(/atomicAdd\(&rayCounts\[.*\);/g)?.sort();
  assert.deepEqual(diagnostics(combined), diagnostics(split));
  assert.equal(diagnostics(visibilityWGSL("", { ...cached, counters: undefined })), undefined);
});
