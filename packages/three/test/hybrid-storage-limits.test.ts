/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as T from "three/webgpu";
import { attribute, context, instanceIndex, lights, positionLocal, storage, texture, uv, vec3 } from "three/tsl";
import { createHybridPass, type HybridOptions } from "../src/hybrid.ts";
import { Shader } from "../src/hybrid/graph/shader.ts";
import { worldBytes } from "../src/hybrid/passes/indirect/world-probes.ts";
import { rayScene } from "./run-passes.ts";
import { shadersOf } from "./view-program.ts";

// Exercise the real preview and draw gathers, stopping at the first
// background request. No GPU or native host is needed.
function fixture(limit: number, options: HybridOptions = {}, cutout = false,
    storageTextures = 4, sampledTextures = 16) {
  // The shaders of the view by effect, in the order they were made.
  const modules: { effect: string; code: string }[] = [];
  const layouts = new Map<string, Map<string, GPUBindGroupLayoutEntry>>();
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
      if (descriptor.code.includes(" params: ViewParams;")) {
        const effect = descriptor.label!.replace("ThreeRT ", "");
        assert.ok(!modules.some(made => made.code === descriptor.code), effect);
        modules.push({ effect, code: descriptor.code });
      }
      return descriptor;
    },
    createBindGroupLayout: ({ entries }: GPUBindGroupLayoutDescriptor) => [...entries],
    createPipelineLayout: ({ bindGroupLayouts: [entries] }: GPUPipelineLayoutDescriptor) => entries,
    async createComputePipelineAsync(descriptor: GPUComputePipelineDescriptor) {
      pipelines.push(descriptor);
      if (descriptor.layout === "auto") return {};
      // By the names in the shader.
      const { code } = descriptor.compute.module as unknown as GPUShaderModuleDescriptor;
      const names = new Map(Array.from(code.matchAll(/@binding\((\d+)\) var(?:<[^>]*>)? (\w+)/g), ([, number, name]) => [Number(number), name]));
      layouts.set(descriptor.compute.entryPoint!, new Map((descriptor.layout as unknown as GPUBindGroupLayoutEntry[]).map(entry => [names.get(entry.binding)!, entry])));
      return {};
    },
    createComputePipeline(descriptor: GPUComputePipelineDescriptor) {
      // Screen-first depth and vertex deformation can run before the
      // background visibility job. Visibility itself must stay asynchronous.
      assert.match(descriptor.label ?? "", /^(ThreeRT reflection depth$|tslv_)/);
      return { getBindGroupLayout: () => ({}) };
    },
    createRayScene: () => ({
      ...rayScene(device),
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
      prepareReconstruction: (method: string, ...[width, height]: number[]) => ({ method, reason: null, input: [width, height] }),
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
    _attributes: { has: () => true, get: () => ({}), update() {}, delete() {} },
    initTexture() {},
    contextNode: context(),
    shadowMap: { transmitted: false },
    autoClear: true,
    autoClearColor: true,
    autoClearDepth: true,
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
    /** Nothing for an effect that the view does not have. */
    shader: (effect: string) => modules.find(made => made.effect === effect)?.code ?? "",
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
  // The history is the same without the filter.
  const cases: [HybridOptions, boolean, boolean][] = [
    [{}, true, true],
    [{ reflectionDenoising: false }, true, false],
    [{ reflectionSamples: 0 }, false, false],
    [{ denoiser: "spatial" }, false, false],
  ];
  for (const [options, history, filter] of cases) {
    const view = fixture(16, options);
    try {
      await view.compile();
      assert.ok(view.modules.length);
      assert.equal(view.shader("reflection history").includes("var newState:"), history);
      assert.equal(view.pipelines.some(p => p.compute.entryPoint === "filterReflections"), filter);
    } finally {
      view.dispose();
    }
  }
});

test("the largest history of the reflections needs no more textures than every device has", () => {
  const code = shadersOf({
    motion: true, sampling: "adaptive", reflectionDenoising: true, guide: true, deformed: true, paths: () => "",
  })["reflection history"];
  const { bindings } = new Shader("history", code).kernel("accumulateReflections");
  assert.ok(bindings.filter(({ layout }) => layout.storageTexture).length <= 4);
  assert.ok(bindings.filter(({ layout }) => layout.texture).length <= 16);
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
    [11, { rayScale: 0.5 }, true],
  ];
  for (const [limit, options, active] of cases) {
    const view = fixture(limit, { reflectionSamples: 4, ...options });
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      await view.compile();
      assert.ok(view.modules.length);
      const wgsl = view.shader("receiver rays");
      assert.equal(wgsl.includes("var<storage, read_write> sources: EmitterTable"), active);
      assert.equal(wgsl.includes("emitterPosition = (vec2f(pixel)"), active);
      assert.equal([...view.layouts.values()].some(entries => entries.has("sources")), active);
      assert.match(wgsl, /fn reflectionPdfRatio/);
    } finally {
      view.dispose();
    }
  }
});

test("reflection feedback leaves the material storage binding range open", async t => {
  installUsageFlags(t);
  const view = fixture(16, { reflectionSamples: 4 });
  try {
    const colors = new T.StorageBufferAttribute(new Float32Array(12), 3);
    const indices = new T.StorageBufferAttribute(new Uint32Array([2, 1, 0]), 1);
    const color = storage(colors, "vec3").toReadOnly();
    const index = storage(indices, "uint").toReadOnly();
    view.material.colorNode = color.element(index.element(instanceIndex));
    assert.equal(view.draw(), "pipeline-compiling");
    await view.compile();
    assert.match(view.shader("receiver rays"), /var<storage,read> rtWords1/);
    // The hits teach which lamps matter. Both the rays and their sum draw from that.
    for (const [pass, words] of [["shadeHits", true], ["traceHits", false], ["indirectLight", false]] as const) {
      const layout = view.layouts.get(pass)!;
      assert.deepEqual([layout.has("sources"), layout.has("rtWords1")], [true, words], pass);
      assert.equal(new Set([...layout.values()].map(e => e.binding)).size, layout.size);
    }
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
    assert.ok(view.modules.length);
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
    [{ reflectionMode: "screen-first", samplingCounters: true }, 11, true],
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
          assert.ok(view.modules.length);
          const storage = [...view.layouts.values()].map(entries => [...entries.values()].filter(entry => entry.buffer?.type?.endsWith("storage")).length);
          assert.equal(Math.max(...storage), required);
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
    // Without a texture there is no table for its transform, which puts the same view back in budget.
    view.material.map = null;
    view.material.needsUpdate = true;
    assert.equal(view.draw(), "pipeline-compiling");
    await view.compile();
    assert.ok(view.modules.length);
  } finally {
    view.dispose();
  }
});

test("some devices count the uniform buffers and the scene of a pass with the storage buffers", async t => {
  installUsageFlags(t);
  for (const [together, reason] of [[9 + 3, "pipeline-compiling"], [9 + 2, "storage-limit"]] as const) {
    const view = fixture(29);
    Object.assign(view.limits, { maxBuffersAndAccelerationStructuresPerShaderStage: together });
    try {
      assert.equal(view.draw(), reason);
      await view.compile();
      const buffers = [...view.layouts.values()].map(entries => [...entries.values()].filter(({ buffer, ...entry }) => buffer || "accelerationStructure" in entry).length);
      assert.ok(Math.max(0, ...buffers) <= together);
    } finally {
      view.dispose();
    }
  }
});

test("the first compile and the first frame know that the display provider denoises", async t => {
  installUsageFlags(t);
  // Whatever the options say, it gets a ray for every pixel, and the light of the probes with its history.
  for (const rayScale of [1, 0.5] as const) {
    const options = { denoiser: "dlss-rr", raySampling: "adaptive", diffuseSamples: 1, reflectionSamples: 1, rayScale } as const;
    const view = fixture(16, options, false, 8, 32);
    const preview = fixture(16, options, false, 8, 32);
    for (const { limits } of [view, preview]) limits.maxStorageBufferBindingSize = limits.maxBufferSize = worldBytes;
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      assert.partialDeepStrictEqual(view.stats, { raySampling: "sobol", radianceCache: true,
        screenProbes: true, screenProbesReason: null });
      await view.compile();
      await preview.compile();
      assert.ok(view.modules.length);
      assert.deepEqual(preview.modules, view.modules);
      assert.deepEqual(preview.layouts, view.layouts);
      assert.match(view.shader("resolve"), /let around = probesAround\(/);
      assert.match(view.shader("resolve"), /const radius1 = 0i;/);
      assert.doesNotMatch(view.shader("resolve"), /const radius2/);
    } finally {
      view.dispose();
      preview.dispose();
    }
  }
});

test("every pass binds what its own entry point uses, and shadows alone have no rays for light", async t => {
  installUsageFlags(t);
  const mixed = fixture(
    11,
    {
      reflectionMode: "screen-first",
      samplingCounters: true,
      raySampling: "adaptive",
    },
    true
  );
  const shadows = fixture(8, { reflectionSamples: 0 }, true);
  try {
    await mixed.compile();
    const { layouts, pipelines } = mixed;
    assert.deepEqual(
      pipelines.map(p => p.compute.entryPoint),
      ["traceOcclusion", "traceShadows", "resolve", "reproject", "accumulateShadows", "accumulateDiffuse", "accumulateReflections", "filterReflections", "indirectLight"]
    );
    const [shadow, occlusion, resolve, indirect] = ["traceShadows", "traceOcclusion", "resolve", "indirectLight"].map(name => layouts.get(name)!);
    assert.equal(indirect.get("lightRows")?.buffer?.type, "read-only-storage");
    assert.equal(indirect.get("rayCounts")?.buffer?.type, "storage");
    assert.ok(indirect.get("specularOut")?.storageTexture && shadow.get("visibility")?.storageTexture);
    assert.ok(occlusion.get("occlusionOut")?.storageTexture && shadow.get("occlusionIn")?.texture);
    // An entry point has nothing that only another one needs.
    assert.ok(!shadow.has("specularOut") && !shadow.has("lightRows") && !occlusion.has("visibility") && !indirect.has("visibility"));
    assert.ok(!resolve.has("scene") && !resolve.has("lightRows"));
    assert.equal(mixed.calls.begin, 0);
    await shadows.compile();
    assert.ok(!shadows.layouts.has("indirectLight"));
    assert.equal(shadows.shader("receiver rays"), "");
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
    [11, { rayScale: 0.5 }, null],
    [16, { diffuseSamples: 0, reflectionSamples: 1 }, null],
    [16, { denoiser: "spatial" }, "temporal-required"],
  ] as const) {
    const options = { denoiser: "temporal", diffuseSamples: 2, samplingCounters: true, ...extra } as const;
    const view = fixture(limit, options, true);
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.radianceCacheReason, reason);
      await view.compile();
      assert.ok(view.modules.length);
      assert.equal(view.layouts.get("indirectLight")!.get("radiance")?.buffer?.type, reason ? undefined : "storage");
      assert.equal(view.pipelines.some(p => p.compute.entryPoint === "resolveRadiance"), !reason);
      assert.equal(view.shader("receiver rays").includes("struct RadianceCell"), !reason);
      assert.equal(view.shader("radiance cache").includes("// shared cell helpers"), !reason);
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
      assert.ok(view.modules.length);
      assert.equal(view.stats.reflectionGuide, limit === null);
      const reason = limit === "texture" ? "texture-limit" : limit?.startsWith("attachment") ? "attachment-limit" : null;
      assert.equal(view.stats.reflectionGuideReason, reason);
      if (limit !== "off") assert.equal(view.layouts.get("indirectLight")!.has("reflectionSurface"), limit === null);
      assert.equal(view.shader("receiver rays").includes("var reflectionSurface:"), limit === null);
    } finally {
      view.dispose();
    }
  }
});

test("probes trace the diffuse light where three more tables fit, and otherwise each receiver does", async t => {
  installUsageFlags(t);
  for (const [limit, extra, reason] of [
    [14, {}, null],
    [13, {}, "storage-limit"],
    [16, { bufferBytes: worldBytes - 1 }, "storage-limit"],
    [16, { radianceCache: false }, "radiance-cache"],
    [16, { denoiser: "spatial" }, "radiance-cache"],
  ] as const) {
    const { bufferBytes, ...options } = { bufferBytes: worldBytes, ...extra };
    const view = fixture(limit, { denoiser: "temporal", diffuseSamples: 2, samplingCounters: true,
      screenProbes: true, ...options }, true);
    view.limits.maxStorageBufferBindingSize = bufferBytes;
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.screenProbesReason, reason);
      await view.compile();
      assert.equal(view.stats.screenProbes, !reason);
      const bindings = new Set([...view.layouts.values()].flatMap(entries => [...entries.keys()]));
      for (const name of ["probeTable", "worldTable", "movers"]) assert.equal(bindings.has(name), !reason);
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
    const view = fixture(16, { denoiser: "temporal", reflectionSamples: 0 }, cutout);
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      await view.compile();
      assert.equal(view.stats.radianceCache, false);
      assert.equal(view.stats.radianceCacheReason, null);
      for (const { code } of view.modules) assert.doesNotMatch(code, /RadianceCell|resolveRadiance|shared cell helpers/);
    } finally {
      view.dispose();
    }
  }
});

test("hit sorting is optional at the exact trace binding limit", async t => {
  installUsageFlags(t);
  for (const [options, limit, blocker] of [
    [{}, 14, null],
    [{}, 13, "limits"],
    [{ materialBinBudgetMiB: 0 }, 16, "budget"],
    [{ reflectionMode: "screen-first" }, 16, "reflection-mode"],
    [{ reflectionMode: "hit-reuse" }, 16, "reflection-mode"],
    [{ reflectionCounters: true }, 16, "counters"],
    [{ samplingCounters: true }, 16, "counters"],
    [{ rayScale: 0.5 }, 14, null],
    [{ reflectionSamples: 0 }, 16, "inline"],
  ] as const) {
    const view = fixture(limit, { ...options, materialBinning: true }, true);
    try {
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.materialBinningReason, blocker);
      assert.equal(view.stats.materialBinning, !blocker);
      await view.compile();
      assert.ok(view.modules.length);
      assert.equal(view.shader("receiver rays").includes("fn traceHits("), !blocker);
      if (blocker) {
        assert.ok(!view.pipelines.some(p => p.compute.entryPoint === "shadeHits"));
        continue;
      }
      assert.deepEqual(view.pipelines.slice(-5).map(p => p.compute.entryPoint),
        ["hitOffsets", "groupHits", "traceHits", "shadeHits", "indirectLight"]);
      for (const entries of view.layouts.values())
        assert.ok([...entries.values()].filter(e => e.buffer?.type?.endsWith("storage")).length <= limit);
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
      assert.ok(view.modules.length, mode);
      assert.equal(view.shader("receiver rays").includes("fn traceHits("), slots <= 2048, mode);
    } finally {
      mesh.dispose();
      mesh.geometry.dispose();
      surface.dispose();
      view.dispose();
    }
  }
});

test("the radiance cache and material programs separate shading from the rays, in preview and render alike", async t => {
  installUsageFlags(t);
  for (const [options, programs, sorted, blocker] of [
    [{}, 0, true, null],
    [{ radianceCache: false }, 0, false, null],
    [{ radianceCache: false }, 1, true, null],
    [{ radianceCache: false, materialBinning: true }, 0, true, null],
    [{ materialBinning: false }, 1, false, null],
    [{ materialBinBudgetMiB: 4 }, 1, false, "budget"],
    [{ materialBinning: true, materialBinBudgetMiB: 4 }, 1, true, null],
  ] as const) {
    const view = fixture(16, options, true);
    const geometry = new T.PlaneGeometry(), surface = new T.MeshStandardNodeMaterial();
    try {
      // The material of the fixture has a program.
      if (!programs) view.scene.clear();
      view.scene.add(new T.Mesh(geometry, surface));
      assert.equal(view.draw(), "pipeline-compiling");
      assert.equal(view.stats.materialBinning, sorted);
      assert.equal(view.stats.materialBinningReason, blocker);
      await view.compile();
      assert.ok(view.modules.length);
      assert.equal(view.shader("receiver rays").includes("fn shadeHits("), sorted);
    } finally {
      geometry.dispose();
      surface.dispose();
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
      assert.ok(view.modules.length);
      assert.doesNotMatch(view.shader("receiver rays"), /fn traceHits\(/);
    } finally {
      geometry.dispose();
      glass.dispose();
      view.dispose();
    }
  }
});
