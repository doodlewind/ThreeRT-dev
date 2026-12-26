import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { float, vec4 } from "three/tsl";
import type { RenderGraph } from "../src/hybrid/graph/graph.ts";
import { RadianceCache, radianceBytes } from "../src/hybrid/lighting/radiance.ts";
import { TemporalFilter } from "../src/hybrid/lighting/temporal.ts";
import { emptyStats } from "../src/hybrid/settings/options.ts";
import type { FeatureView } from "../src/hybrid/view/feature.ts";
import { MotionTable } from "../src/hybrid/view/motion.ts";
import { ViewParams } from "../src/hybrid/view/view.ts";
import { shadersOf } from "./view-program.ts";

Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 128, INDIRECT: 256, COPY_DST: 8, COPY_SRC: 4 } });

test("the cache needs a history, a free binding and space for the whole table", () => {
  const cache = new RadianceCache({ createBuffer: () => ({}) } as unknown as GPUDevice);
  const limits = {
    maxStorageBuffersPerShaderStage: 8,
    maxBufferSize: radianceBytes,
    maxStorageBufferBindingSize: radianceBytes,
  } as GPUSupportedLimits;
  const reason = (view: Partial<FeatureView>) => {
    const stats = emptyStats();
    const on = cache.allowed({ temporal: true, buffers: 7, repair: false, limits, stats, ...view } as FeatureView);
    assert.equal(on, !stats.radianceCacheReason);
    return stats.radianceCacheReason;
  };
  assert.equal(reason({}), null);
  assert.equal(reason({ buffers: 8 }), "storage-limit");
  assert.equal(reason({ repair: true }), "storage-limit");
  for (const key of ["maxStorageBufferBindingSize", "maxBufferSize"] as const) {
    assert.equal(reason({ limits: { ...limits, [key]: radianceBytes - 1 } }), "storage-limit");
  }
  assert.equal(reason({ temporal: false }), "temporal-required");
});

test("cells are cleared for a new scene and once after each reset", () => {
  const cache = new RadianceCache({ createBuffer: () => ({}) } as unknown as GPUDevice);
  let clears = 0;
  const graph = { import: () => ({}), addClear: () => { clears++; } } as unknown as RenderGraph;
  const scene = new T.Scene(), other = new T.Scene();
  for (let i = 0; i < 3; i++) cache.begin({ graph, scene });
  assert.equal(clears, 1);
  cache.invalidate();
  for (let i = 0; i < 3; i++) cache.begin({ graph, scene });
  assert.equal(clears, 2);
  for (let i = 0; i < 3; i++) cache.begin({ graph, scene: other });
  assert.equal(clears, 3);
});

test("animated lighting rejects stale history while all four subpixels keep rotating", () => {
  const filter = new TemporalFilter({} as GPUDevice, 12);
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera();
  const params = ViewParams.create();
  const prepare = (lights: T.Light[] = []) => filter.prepare(params, scene, camera, null, lights);
  const phases = new Set<number>();
  for (let i = 0; i < 4; i++) {
    filter.invalidateLighting();
    assert.equal(prepare(), 1);
    assert.equal(params.hasHistory, 0);
    assert.equal(params.frame, i);
    phases.add(params.phase);
  }
  assert.equal(phases.size, 4);
  assert.equal(prepare(), 2);
  assert.equal(params.hasHistory, 1);
  const lamp = new T.PointLight(0xffffff, 5);
  assert.equal(prepare([lamp]), 1);
  assert.equal(params.hasHistory, 0);
  assert.equal(params.frame, 5);
  assert.equal(prepare(), 1);
  assert.equal(params.frame, 6);
  filter.reset();
  assert.equal(prepare(), 1);
  assert.equal(params.frame, 0);
  assert.equal(params.phase, 0);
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

test("the cache traces for itself, and only the rays that read it have its table", () => {
  const options = { paths: () => "// secondary lighting", motion: true, counters: { sampling: true }, library: "// shared functions" };
  for (const code of Object.values(shadersOf(options))) assert.doesNotMatch(code, /RadianceCell|resolveRadiance/);
  const cached = { ...options, radianceCache: true, radianceLibrary: "// shared cell helpers" };
  const { "radiance cache": cells, "receiver rays": rays, ...others } = shadersOf(cached);
  for (const code of [cells, rays]) assert.equal(code.match(/struct RadianceCell|shared cell helpers/g)?.length, 2);
  assert.ok(cells.includes("fn resolveRadiance(") && !rays.includes("fn resolveRadiance("));
  for (const code of Object.values(others)) assert.doesNotMatch(code, /RadianceCell/);
  // Diagnostics cost nothing unless somebody asks for them.
  assert.match(cells, /atomicAdd\(&rayCounts/);
  for (const code of Object.values(shadersOf({ ...cached, counters: undefined }))) assert.doesNotMatch(code, /rayCounts/);
});
