import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { float, vec4 } from "three/tsl";
import type { RenderGraph } from "../src/hybrid/graph/graph.ts";
import { RadianceCache, radianceBytes } from "../src/hybrid/passes/indirect/radiance.ts";
import { TemporalFilter } from "../src/hybrid/passes/history/temporal.ts";
import { emptyStats, planRayGrid } from "../src/hybrid/settings/options.ts";
import type { FeatureView } from "../src/hybrid/view/feature.ts";
import { MotionTable } from "../src/hybrid/tables/motion.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { shadersOf, signalsOf } from "./view-program.ts";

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
    const on = cache.allowed({ denoiser: "temporal", buffers: 7, limits, stats, ...view } as FeatureView);
    assert.equal(on, !stats.radianceCacheReason);
    return stats.radianceCacheReason;
  };
  assert.equal(reason({}), null);
  assert.equal(reason({ buffers: 8 }), "storage-limit");
  for (const key of ["maxStorageBufferBindingSize", "maxBufferSize"] as const) {
    assert.equal(reason({ limits: { ...limits, [key]: radianceBytes - 1 } }), "storage-limit");
  }
  assert.equal(reason({ denoiser: "provider" }), null);
  for (const denoiser of ["spatial", "off"] as const) assert.equal(reason({ denoiser }), "temporal-required");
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

test("a light that flickers keeps the history while all four subpixels keep rotating", () => {
  const filter = new TemporalFilter({} as GPUDevice, 12);
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), lamp = new T.PointLight();
  const params = ViewParams.create();
  const prepare = () => filter.prepare(params, scene, camera, null, signalsOf(), [lamp]);
  const phases = new Set<number>();
  for (let i = 0; i < 4; i++) {
    lamp.intensity = i % 2 ? 0 : 50;
    assert.equal(prepare(), i + 1);
    assert.equal(params.hasHistory, Number(i > 0));
    assert.equal(params.frame, i);
    phases.add(params.phase);
  }
  assert.equal(phases.size, 4);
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

test("fewer cells send half as many rays where the picture does", () => {
  for (const [diffuseRayScale, rays, inMirrors, places] of [[0.5, 8, 2, 3840], [1, 16, 1, 5120]] as const) {
    const cells = shadersOf({ paths: () => "// secondary lighting", motion: true, radianceCache: true,
      grid: planRayGrid({ diffuseSamples: 1, diffuseRayScale }) })["radiance cache"]!;
    assert.ok(cells.includes(`k < ${rays}u; k++`));
    assert.ok(cells.includes(`queueCell(i, 0u, ages.w, ${places}u, ${64 / rays}u)`));
    // A mirror shows the noise of a cell, so there it has 16 rays with either grid.
    assert.ok(cells.includes(`select(1u, ${inMirrors}u, gathers && (marks & KEEPS_MIRROR) != 0u)`));
    // A workgroup traces for as many cells as fit into it.
    assert.ok(cells.includes(`group.x * ${64 / rays}u + lane / ${rays}u`));
  }
});
