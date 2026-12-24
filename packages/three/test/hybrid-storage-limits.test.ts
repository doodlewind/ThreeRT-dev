/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as T from "three/webgpu";
import { attribute, context, instanceIndex, lights, positionLocal, storage, texture, uv, vec3 } from "three/tsl";
import { createHybridPass, type HybridOptions } from "../src/hybrid.ts";
import { emitterBinding } from "../src/hybrid-emitter-feedback.ts";
import { probeBinding } from "../src/hybrid-probes.ts";
import { worldBinding, worldBytes } from "../src/hybrid-world-probes.ts";

// Exercise the real preview and draw gathers, stopping at the first
// background request. No GPU or native host is needed.
function fixture(limit: number, options: HybridOptions = {}, cutout = false,
    storageTextures = 3, sampledTextures = 16) {
  const modules: string[] = [];
  const layouts: GPUBindGroupLayoutEntry[][] = [];
  const pipelines: GPUComputePipelineDescriptor[] = [];
  let raster = 0;
  let nextSlot = 0;
  const viewport = new T.Vector4(0, 0, 640, 480);
  const calls = { begin: 0, add: 0, destroy: 0 };
  const device = {
    limits: {
      maxStorageBuffersPerShaderStage: limit,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
      maxBufferSize: 256 * 1024 * 1024,
      maxBindGroups: 4,
      maxUniformBuffersPerShaderStage: 12,
      maxDynamicUniformBuffersPerPipelineLayout: 8,
      maxComputeWorkgroupsPerDimension: 65535,
      maxBindingsPerBindGroup: 1000,
      maxComputeWorkgroupSizeX: 256,
      maxComputeInvocationsPerWorkgroup: 256,
      minUniformBufferOffsetAlignment: 256,
      maxColorAttachments: 4,
      maxColorAttachmentBytesPerSample: 32,
      maxSampledTexturesPerShaderStage: sampledTextures,
      maxStorageTexturesPerShaderStage: storageTextures,
      maxSamplersPerShaderStage: 16,
      maxTextureArrayLayers: 256,
    },
    queue: { writeBuffer() {} },
    createBindGroup: () => ({}),
    createBuffer: ({ size }: GPUBufferDescriptor) => ({ size, destroy() {} }),
    createShaderModule(descriptor: GPUShaderModuleDescriptor) {
      if (descriptor.label === "ThreeRT visibility") modules.push(descriptor.code);
      return descriptor;
    },
    createBindGroupLayout({ entries }: GPUBindGroupLayoutDescriptor) {
      layouts.push(Array.from(entries));
      return {};
    },
    createPipelineLayout({ bindGroupLayouts }: GPUPipelineLayoutDescriptor) {
      return { bindGroupLayouts };
    },
    async createComputePipelineAsync(descriptor: GPUComputePipelineDescriptor) {
      pipelines.push(descriptor);
      return {};
    },
    createComputePipeline(descriptor: GPUComputePipelineDescriptor) {
      // Screen-first depth and vertex deformation can run before the
      // background visibility job. Visibility itself must stay asynchronous.
      assert.match(descriptor.label ?? "", /^(ThreeRT reflection depth$|tslv_)/);
      return { getBindGroupLayout: () => ({}) };
    },
    createRayScene: () => ({
      supportsSections: true,
      library: "fn clearcoat_ggx( // fn radiance_history( is not a capability",
      radianceLibrary: "// shared cell helpers",
      begin() {
        calls.begin++;
        nextSlot = 0;
      },
      add() {
        calls.add++;
        return nextSlot++;
      },
      destroy() {
        calls.destroy++;
      },
    }),
  };
  const texture = {
    sampleCount: 1,
    dimension: "2d",
    usage: GPUTextureUsage.TEXTURE_BINDING,
    depthOrArrayLayers: 1,
    format: "rgba8unorm",
  };
  const size = (v: T.Vector2) => v.set(640, 480);
  const renderer = {
    backend: { device, get: () => ({ texture, buffer: {} }) },
    _attributes: { update() {}, delete() {} },
    initTexture() {},
    contextNode: context(),
    shadowMap: { transmitted: false },
    getScissorTest: () => false,
    getRenderObjectFunction: () => null,
    getRenderTarget: () => null,
    getMRT: () => null,
    getDrawingBufferSize: size,
    getSize: size,
    getViewport: (v: T.Vector4) => v.copy(viewport),
    getAnimationLoop: () => () => {},
    render() {
      raster++;
    },
    async compileAsync() {},
  } as unknown as T.WebGPURenderer;
  const material = new T.MeshStandardNodeMaterial();
  material.map = new T.DataTexture(new Uint8Array(4), 1, 1);
  material.roughnessNode = attribute("custom", "float");
  material.lightsNode = lights([new T.PointLight()]);
  if (cutout) {
    material.alphaTest = 0.5;
    material.opacityNode = attribute("custom", "float");
  }
  const geometry = new T.PlaneGeometry();
  geometry.setAttribute("custom", new T.BufferAttribute(new Float32Array(4), 1));
  geometry.addGroup(0, 3, 0);
  geometry.addGroup(3, 3, 1);
  const scene = new T.Scene().add(new T.Mesh(geometry, [material, material]));
  const camera = new T.PerspectiveCamera();
  camera.position.z = 3;
  camera.updateMatrixWorld();
  const pass = createHybridPass(renderer, {
    reflectionSamples: 1,
    denoiser: "temporal",
    backgroundCompile: true,
    ...options,
  });
  return {
    modules,
    scene,
    stats: pass.stats,
    limits: device.limits,
    layouts,
    pipelines,
    material,
    calls,
    viewport,
    compile: () => pass.compileAsync(scene, camera),
    draw() {
      const before = raster;
      pass.render(scene, camera);
      assert.equal(raster, before + 1);
      return pass.stats.rasterReason;
    },
    dispose() {
      pass.dispose();
      geometry.dispose();
      material.map?.dispose();
      material.dispose();
    },
  };
}

function installUsageFlags(t: TestContext) {
  for (const [key, value] of Object.entries({
    GPUTextureUsage: { TEXTURE_BINDING: 4 },
    GPUShaderStage: { COMPUTE: 4 },
    GPUBufferUsage: { STORAGE: 128, UNIFORM: 64, COPY_DST: 8, COPY_SRC: 4 },
  })) {
    if (!(key in globalThis)) {
      Reflect.set(globalThis, key, value);
      t.after(() => {
        Reflect.deleteProperty(globalThis, key);
      });
    }
  }
}

test("compileAsync includes reflection filtering only for eligible temporal views", async t => {
  installUsageFlags(t);
  const cases: [HybridOptions, number, number, boolean][] = [
    [{}, 4, 13, true],
    [{}, 4, 12, false],
    [{}, 3, 16, false],
    [{ reflectionDenoising: false }, 4, 16, false],
    [{ reflectionSamples: 0 }, 4, 16, false],
    [{ denoiser: "spatial" }, 4, 16, false],
  ];
  for (const [options, storage, sampled, active] of cases) {
    const view = fixture(16, options, false, storage, sampled);
    try {
      await view.compile();
      assert.equal(view.modules.length, 1);
      assert.equal(view.modules[0].includes("var newMoments:"), active);
      assert.equal(view.pipelines.some(p => p.compute.entryPoint === "filterReflections"), active);
    } finally {
      view.dispose();
    }
  }
});

test("emitter proposals require a spare storage binding without changing the ray path", async t => {
  installUsageFlags(t);
  const cases: [number, HybridOptions, boolean][] = [
    [10, {}, false],
    [11, {}, true],
    [11, { reflectionSamples: 1 }, true],
    [10, { reflectionSamples: 1, denoiser: "spatial" }, false],
    [11, { reflectionSamples: 1, reflectionRayScale: 0.5 }, true],
    [10, { reflectionSamples: 1, reflectionRayScale: 0.5, denoiser: "spatial" }, false],
    [10, { denoiser: "spatial" }, false],
    [11, { coverageRepair: true, rayScale: 0.5 }, false],
    [12, { coverageRepair: true, rayScale: 0.5 }, true],
  ];
  for (const [limit, options, active] of cases) {
    const view = fixture(limit, { splitVisibility: true, reflectionSamples: 4, ...options });
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      await view.compile();
      assert.equal(view.modules.length, 1);
      const wgsl = view.modules[0];
      assert.equal(wgsl.includes("var<storage, read_write> sources: EmitterTable"), active);
      // Sparse repairs dispatch full-resolution pixel IDs on a coarse grid.
      assert.equal(wgsl.includes("emitterPosition = (vec2f(pixel)"), active);
      assert.equal(view.layouts.some(entries => entries.some(e => e.binding === emitterBinding)), active);
      assert.match(wgsl, /fn reflectionPdfRatio/);
    } finally {
      view.dispose();
    }
  }
});

test("reflection feedback leaves the material storage binding range open", async t => {
  installUsageFlags(t);
  const view = fixture(16, { splitVisibility: true, reflectionSamples: 4 });
  try {
    const colors = new T.StorageBufferAttribute(new Float32Array(12), 3);
    const indices = new T.StorageBufferAttribute(new Uint32Array([2, 1, 0]), 1);
    const color = storage(colors, "vec3").toReadOnly();
    const index = storage(indices, "uint").toReadOnly();
    view.material.colorNode = color.element(index.element(instanceIndex));
    assert.equal(view.draw(), "pipeline-compiling");
    await view.compile();
    assert.match(view.modules[0], /var<storage,read> rtWords1/);
    const layout = view.layouts.find(entries => entries.some(e => e.binding === emitterBinding))!;
    assert.ok(layout);
    assert.equal(new Set(layout.map(e => e.binding)).size, layout.length);
  } finally {
    view.dispose();
  }
});

test("previews skip partial views and never advance the live ray scene", async t => {
  installUsageFlags(t);
  const view = fixture(9);
  try {
    view.viewport.z = 320;
    await view.compile();
    assert.equal(view.modules.length, 0);
    assert.equal(view.draw(), "viewport");
    view.viewport.z = 640;
    await Promise.all([view.compile(), view.compile()]);
    assert.equal(view.modules.length, 1);
    assert.deepEqual(view.calls, { begin: 0, add: 0, destroy: 0 });
    view.viewport.z = 320;
    assert.equal(view.draw(), "viewport");
  } finally {
    view.dispose();
  }
  assert.equal(view.calls.destroy, 1);
  await assert.rejects(view.compile(), /disposed/);
});

test("the draw and compile preview enforce the same per-stage storage binding budget", async t => {
  installUsageFlags(t);
  const variants: [HybridOptions, number, boolean?][] = [
    [{}, 9],
    [{ denoiser: "off" }, 8],
    [{ reflectionMode: "screen-first", reflectionCounters: true, samplingCounters: true }, 11],
    [{ splitVisibility: true, reflectionMode: "screen-first", samplingCounters: true }, 11, true],
    [{ reflectionSamples: 0 }, 8, true],
    [{ reflectionSamples: 0 }, 1],
  ];
  for (const [options, required, cutout] of variants) {
    for (const limit of [required - 1, required]) {
      const view = fixture(limit, options, cutout);
      try {
        if (limit < required) {
          await view.compile();
          assert.equal(view.draw(), "storage-limit");
          assert.equal(view.modules.length, 0);
        } else {
          assert.equal(view.draw(), "pipeline-compiling");
          await view.compile();
          assert.equal(view.modules.length, 1);
          assert.equal(view.modules[0]!.match(/@binding\(\d+\) var<storage,/g)?.length, required);
          const preview = fixture(limit, options, cutout);
          try {
            await preview.compile();
            assert.deepEqual(preview.modules, view.modules);
            assert.deepEqual(preview.layouts, view.layouts);
          } finally {
            preview.dispose();
          }
        }
      } finally {
        view.dispose();
      }
    }
  }
  const view = fixture(8);
  try {
    assert.equal(view.draw(), "storage-limit");
    // Dropping the material light list puts the same view back in budget.
    view.material.lightsNode = null;
    assert.equal(view.draw(), "pipeline-compiling");
    await view.compile();
    assert.equal(view.modules.length, 1);
  } finally {
    view.dispose();
  }
});

test("split visibility shares a trace layout, retains preview-only groups and never splits a shadow-only view", async t => {
  installUsageFlags(t);
  const mixed = fixture(
    11,
    {
      splitVisibility: true,
      reflectionMode: "screen-first",
      samplingCounters: true,
      raySampling: "adaptive",
    },
    true
  );
  const shadows = fixture(8, { reflectionSamples: 0, splitVisibility: true }, true);
  try {
    await mixed.compile();
    const { layouts, pipelines } = mixed;
    assert.equal(layouts.length, 1);
    const bindings = new Map(layouts[0]!.map(entry => [entry.binding, entry]));
    assert.equal(bindings.size, layouts[0]!.length);
    for (const id of [6, 11, 12, 13, 14, 28, 37, 39, 50, 52]) {
      assert.equal(bindings.get(id)?.buffer?.type, "read-only-storage", "buffer " + id);
    }
    assert.equal(bindings.get(38)?.buffer?.type, "storage");
    assert.ok(bindings.get(32)?.texture && bindings.get(36)?.texture && bindings.get(70)?.texture);
    assert.ok(bindings.get(16)?.texture && bindings.get(73)?.sampler);
    assert.deepEqual(
      pipelines.map(p => p.compute.entryPoint),
      ["main", "resolve", "reproject", "accumulate", "indirectLight"]
    );
    assert.notEqual(pipelines[0]!.layout, "auto");
    assert.equal(pipelines[0]!.layout, pipelines.at(-1)!.layout);
    assert.ok(pipelines.slice(1, -1).every(p => p.layout === "auto"));
    assert.equal(mixed.calls.begin, 0);
    await shadows.compile();
    assert.equal(shadows.layouts.length, 0);
    assert.doesNotMatch(shadows.modules[0]!, /fn indirectLight\(/);
  } finally {
    mixed.dispose();
    shadows.dispose();
  }
});

test("world-space cache uses a spare trace binding or keeps the entire uncached pass", async t => {
  installUsageFlags(t);
  for (const [limit, extra, reason] of [
    [11, {}, null],
    [10, {}, "storage-limit"],
    [11, { coverageRepair: true, rayScale: 0.5 }, "storage-limit"],
    [12, { coverageRepair: true, rayScale: 0.5 }, null],
    [16, { diffuseSamples: 0, reflectionSamples: 1 }, null],
    [16, { denoiser: "spatial" }, "temporal-required"],
  ] as const) {
    const options = { denoiser: "temporal", diffuseSamples: 2, splitVisibility: true, samplingCounters: true, ...extra } as const;
    const view = fixture(limit, options, true);
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.radianceCacheReason, reason);
      await view.compile();
      assert.equal(view.modules.length, 1);
      const bindings = new Map(view.layouts[0]!.map(entry => [entry.binding, entry]));
      assert.equal(bindings.get(71)?.buffer?.type, reason ? undefined : "storage");
      assert.equal(view.pipelines.some(p => p.compute.entryPoint === "resolveRadiance"), !reason);
      assert.equal(view.modules[0]!.includes("struct RadianceCell"), !reason);
      assert.equal(view.modules[0]!.includes("// shared cell helpers"), !reason);
      assert.ok(view.pipelines.some(p => p.compute.entryPoint === "indirectLight"));
    } finally {
      view.dispose();
    }
  }
});

test("camera guides use the same layout at compile and draw, with a scalar fallback on small devices", async t => {
  installUsageFlags(t);
  for (const limit of [null, "attachment-count", "attachment-size", "texture", "off", "scalar"] as const) {
    const view = fixture(16, {
      splitVisibility: true,
      reflectionSamples: limit === "off" ? 0 : 2,
      reflectionGuide: limit !== "scalar",
      reflectionMode: limit === "texture" ? "hit-reuse" : "hardware",
      diffuseSamples: 1,
    });
    try {
      if (limit === "attachment-count") view.limits.maxColorAttachments = 1;
      if (limit === "attachment-size") view.limits.maxColorAttachmentBytesPerSample = 8;
      if (limit === "texture") view.limits.maxSampledTexturesPerShaderStage = 5;
      assert.equal(view.draw(), "pipeline-compiling");
      await view.compile();
      assert.equal(view.modules.length, 1);
      assert.equal(view.stats.reflectionGuide, limit === null);
      const reason = limit === "texture" ? "texture-limit" : limit?.startsWith("attachment") ? "attachment-limit" : null;
      assert.equal(view.stats.reflectionGuideReason, reason);
      assert.equal(view.layouts[0]!.some(b => b.binding === 70), limit === null);
      assert.equal(view.modules[0]!.includes("var reflectionSurface:"), limit === null);
    } finally {
      view.dispose();
    }
  }
});

test("probes trace the diffuse light where two more tables fit, and otherwise each receiver does", async t => {
  installUsageFlags(t);
  for (const [limit, extra, reason] of [
    [13, {}, null],
    [12, {}, "storage-limit"],
    [16, { bufferBytes: worldBytes - 1 }, "storage-limit"],
    [16, { radianceCache: false }, "radiance-cache"],
    [16, { denoiser: "spatial" }, "radiance-cache"],
  ] as const) {
    const { bufferBytes, ...options } = { bufferBytes: worldBytes, ...extra };
    const view = fixture(limit, { denoiser: "temporal", diffuseSamples: 2, splitVisibility: true, samplingCounters: true,
      screenProbes: true, ...options }, true);
    view.limits.maxStorageBufferBindingSize = bufferBytes;
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.screenProbesReason, reason);
      await view.compile();
      assert.equal(view.stats.screenProbes, !reason);
      const bindings = new Set(view.layouts[0]!.map(entry => entry.binding));
      for (const binding of [probeBinding, worldBinding]) assert.equal(bindings.has(binding), !reason);
      assert.equal(view.pipelines.some(p => p.compute.entryPoint === "traceProbes"), !reason);
      assert.ok(view.pipelines.some(p => p.compute.entryPoint === "indirectLight"));
    } finally {
      view.dispose();
    }
  }
});

test("a view with shadows alone has no radiance cache", async t => {
  installUsageFlags(t);
  for (const cutout of [false, true]) {
    const view = fixture(16, { denoiser: "temporal", splitVisibility: true, reflectionSamples: 0 }, cutout);
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      await view.compile();
      assert.equal(view.stats.radianceCache, false);
      assert.equal(view.stats.radianceCacheReason, null);
      assert.doesNotMatch(view.modules[0]!, /RadianceCell|resolveRadiance|shared cell helpers/);
    } finally {
      view.dispose();
    }
  }
});

test("hit sorting is optional at the exact trace binding limit and shares one scene layout", async t => {
  installUsageFlags(t);
  for (const [options, limit, blocker] of [
    [{}, 14, null],
    [{}, 13, "limits"],
    [{ materialBinBudgetMiB: 0 }, 16, "budget"],
    [{ splitVisibility: false }, 16, "inline"],
    [{ reflectionMode: "screen-first" }, 16, "reflection-mode"],
    [{ reflectionMode: "hit-reuse" }, 16, "reflection-mode"],
    [{ reflectionCounters: true }, 16, "counters"],
    [{ samplingCounters: true }, 16, "counters"],
    [{ coverageRepair: true, rayScale: 0.5 }, 16, "coverage-repair"],
    [{ reflectionSamples: 0 }, 16, "inline"],
  ] as const) {
    const view = fixture(limit, { ...options, materialBinning: true }, true);
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.materialBinningReason, blocker);
      assert.equal(view.stats.materialBinning, !blocker);
      await view.compile();
      assert.equal(view.modules.length, 1);
      assert.equal(view.modules[0].includes("fn traceHits("), !blocker);
      if (blocker) {
        assert.ok(!view.pipelines.some(p => p.compute.entryPoint === "shadeHits"));
        continue;
      }
      const [scene, hits] = view.layouts;
      assert.equal(scene.filter(e => e.buffer?.type?.endsWith("storage")).length, 10);
      assert.equal(hits.filter(e => e.buffer?.type === "storage").length, 4);
      assert.equal(hits.at(-1)?.buffer?.hasDynamicOffset, true);
      const queued = view.pipelines.slice(-5);
      assert.deepEqual(queued.map(p => p.compute.entryPoint),
        ["traceHits", "hitOffsets", "groupHits", "shadeHits", "indirectLight"]);
      assert.ok(queued.every(p => p.layout === queued[0].layout));
      assert.notEqual(queued[0].layout, view.pipelines[0].layout);
      const layouts = (p: GPUComputePipelineDescriptor) =>
        (p.layout as unknown as { bindGroupLayouts: GPUBindGroupLayout[] }).bindGroupLayouts;
      assert.equal(layouts(queued[0])[0], layouts(view.pipelines[0])[0]);
      assert.equal(layouts(queued[0]).length, 2);
    } finally {
      view.dispose();
    }
  }
});

test("preview budgets one transform per ray instance before native slots exist", async t => {
  installUsageFlags(t);
  // The fixture already has one mesh. The next transform tier at 2049
  // slots exceeds this budget even before allocating a single hit.
  for (const [mode, copies, slots] of [
    ["rigid", 2047, 2048],
    ["rigid", 2048, 2049],
    ["placed", 2048, 2],
    ["projected", 2047, 2049],
    ["unlit", 2047, 2048],
  ] as const) {
    const view = fixture(16, { materialBinning: true, materialBinBudgetMiB: 0.4 });
    const surface = new T.MeshBasicNodeMaterial();
    const mesh = new T.InstancedMesh(new T.PlaneGeometry(), surface, copies);
    if (mode === "placed") surface.positionNode = positionLocal.add(vec3(0.02));
    if (mode === "projected" || mode === "unlit") {
      mesh.castShadow = true;
      surface.castShadowPositionNode = positionLocal.add(vec3(0.03));
    }
    if (mode === "projected") {
      const light = new T.DirectionalLight();
      light.castShadow = true;
      view.scene.add(light);
    }
    view.scene.add(mesh);
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.calls.add, slots, mode);
      assert.equal(view.stats.materialBinningReason, slots <= 2048 ? null : "budget", mode);
      await view.compile();
      assert.equal(view.modules.length, 1, mode);
      assert.equal(view.modules[0].includes("fn traceHits("), slots <= 2048, mode);
    } finally {
      mesh.dispose();
      mesh.geometry.dispose();
      surface.dispose();
      view.dispose();
    }
  }
});

test("a mixed, texture-heavy view selects the same strategy in preview and render", async t => {
  installUsageFlags(t);
  for (const [options, sorted, blocker] of [
    [{}, true, null],
    [{ materialBinning: false }, false, null],
    [{ materialBinBudgetMiB: 4 }, false, "budget"],
    [{ materialBinning: true, materialBinBudgetMiB: 4 }, true, null],
  ] as const) {
    const view = fixture(16, options, true);
    const geometry = new T.PlaneGeometry();
    const materials: T.MeshBasicNodeMaterial[] = [];
    try {
      for (let i = 0; i < 24; i++) {
        const surface = new T.MeshBasicNodeMaterial();
        const image = view.material.map!;
        const st = uv().mul(1 + 0.01 * i);
        surface.colorNode = texture(image, st).rgb
          .add(texture(image, st.mul(2)).rgb)
          .add(texture(image, st.mul(3)).rgb)
          .add(texture(image, st.mul(4)).rgb);
        materials.push(surface);
        view.scene.add(new T.Mesh(geometry, surface));
      }
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.materialBinning, sorted);
      assert.equal(view.stats.materialBinningReason, blocker);
      await view.compile();
      assert.equal(view.modules.length, 1);
      assert.equal(view.modules[0].includes("fn shadeHits("), sorted);
    } finally {
      geometry.dispose();
      for (const m of materials) m.dispose();
      view.dispose();
    }
  }
});

test("local media and spectral paths retain inline shading even when sorting was requested", async t => {
  installUsageFlags(t);
  for (const reason of ["media", "dispersion"] as const) {
    const view = fixture(16, { materialBinning: true }, true);
    const geometry = new T.PlaneGeometry();
    const glass = new T.MeshPhysicalMaterial({ transmission: 1, dispersion: 0.1 });
    try {
      if (reason === "media") {
        const region = new T.Object3D();
        region.userData.threeRTVolume = { shape: "sphere", color: 0x112233, density: 0.3 };
        view.scene.add(region);
      } else view.scene.add(new T.Mesh(geometry, glass));
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.materialBinning, false);
      assert.equal(view.stats.materialBinningReason, reason);
      await view.compile();
      assert.equal(view.modules.length, 1);
      assert.doesNotMatch(view.modules[0], /fn traceHits\(/);
    } finally {
      geometry.dispose();
      glass.dispose();
      view.dispose();
    }
  }
});
