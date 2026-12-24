import assert from "node:assert/strict";
import test from "node:test";
import { planRayGrid } from "../src/hybrid-options.ts";
import * as THREE from "three/webgpu";
import { VisibilityPipelines } from "../src/hybrid-pipelines.ts";
import { HitTextures, mapSamplerBinding } from "../src/hybrid-surface.ts";
import { BounceMaterials } from "../src/hybrid-bounce.ts";
import { visibilityWGSL } from "../src/hybrid-visibility.ts";

test("split visibility waits for both entries and restores them together when switching views", async () => {
  const jobs = new Map<string, () => void>();
  const device = {
    createShaderModule: () => ({}),
    createComputePipelineAsync: ({ compute }: GPUComputePipelineDescriptor) =>
      new Promise(resolve => jobs.set(compute.entryPoint!, () => resolve({ label: compute.entryPoint }))),
    createComputePipeline: () => ({ label: "single" }),
  } as unknown as GPUDevice;
  const cache = new VisibilityPipelines(device, false);
  const split = () => ({ code: "split", split: true, traceLayout: {} as GPUPipelineLayout });
  const unexpected = () => assert.fail("regenerated a pending or cached pipeline");
  assert.equal(cache.defer("split", split), "pipeline-compiling");
  const ready = cache.compileAsync("split", unexpected);
  jobs.get("main")!();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(cache.defer("split", unexpected), "pipeline-compiling");
  jobs.get("indirectLight")!();
  await ready;
  const first = cache.use("split", unexpected);
  assert.equal(first.source, "compileAsync");
  assert.equal(first.batch.main.label, "main");
  assert.equal(first.batch.indirectLight?.label, "indirectLight");
  assert.equal(cache.use("other", () => "other").batch.indirectLight, undefined);
  const restored = cache.use("split", unexpected);
  assert.equal(restored.source, "cache");
  assert.equal(restored.batch, first.batch);
  assert.ok(restored.switched);
  cache.dispose();
});

test("split rays use the same sampling budgets and record diagnostic atomics once", () => {
  const options = {
    bounce: "// secondary lighting",
    sampling: "adaptive" as const,
    counters: { sampling: true },
    temporal: true,
    colored: true,
    origins: true,
    grid: planRayGrid({ rayScale: 0.5 }),
  };
  const single = visibilityWGSL("", options);
  const split = visibilityWGSL("", { ...options, split: true });
  const direct = split.slice(split.indexOf("fn main("), split.indexOf("fn indirectLight("));
  const indirect = split.slice(split.indexOf("fn indirectLight("), split.indexOf("fn resolve("));
  assert.doesNotMatch(single, /fn indirectLight\(/);
  assert.match(direct, /textureStore\(chroma/);
  assert.match(direct, /textureLoad\(shadowDelta/);
  assert.doesNotMatch(direct, /radiance|diffuseOut|specularOut/);
  assert.match(indirect, /textureDimensions\(diffuseOut\)/);
  assert.match(indirect, /textureStore\(specularOut/);
  assert.doesNotMatch(indirect, /chroma|shadowDelta|ambient\(|textureStore\(visibility/);
  for (const code of [direct, indirect]) assert.match(code, /sampleCountsFor\(limits, flags\)/);
  // Only the pass that traces the reflections knows how wide they are, so it counts its own rays.
  assert.doesNotMatch(direct, /atomicAdd\(.*(counts|limits)\.[yz]/);
  assert.doesNotMatch(indirect, /atomicAdd\(.*(counts|limits)\.x/);
  assert.deepEqual(split.match(/atomicAdd\(.*\);/g), single.match(/atomicAdd\(.*\);/g));
});

test("continuous rendering coalesces changed and pending variants and keeps the prepared scene", async () => {
  const jobs: ((p: GPUComputePipeline) => void)[] = [];
  const modules: string[] = [];
  const device = {
    createShaderModule: ({ code }: { code: string }) => {
      modules.push(code);
      return {};
    },
    createComputePipeline: () => assert.fail("render waited for the driver"),
    createComputePipelineAsync: () => new Promise<GPUComputePipeline>(resolve => jobs.push(resolve)),
  } as unknown as GPUDevice;
  const cache = new VisibilityPipelines(device, true);
  const draw = (key: string) => cache.defer(key, () => key) ?? cache.use(key, () => key).source;
  const finish = () => jobs.splice(0).forEach(resolve => resolve({} as GPUComputePipeline));
  const warm = cache.compileAsync("preview", () => "preview");
  assert.equal(draw("preview"), "pipeline-compiling");
  finish();
  await warm;
  assert.equal(draw("late"), "pipeline-compiling");
  assert.equal(draw("late"), "pipeline-compiling");
  assert.equal(draw("ephemeral"), "pipeline-compiling");
  assert.equal(draw("preview"), "cache");
  assert.deepEqual(modules, ["preview", "late"]);
  assert.equal(jobs.length, 2);
  const ready = cache.compileAsync("late", () => assert.fail("duplicate pipeline"));
  finish();
  await ready;
  assert.equal(draw("late"), "compileAsync");
  assert.equal(draw("late"), "cache");
  assert.equal(draw("preview"), "cache");
  cache.dispose();
});

test("continuous draws combine a burst of streamed materials and bound the wait", async () => {
  const modules: string[] = [];
  const device = {
    createShaderModule: ({ code }: { code: string }) => {
      modules.push(code);
      return {};
    },
    createComputePipelineAsync: async () => ({}),
    createComputePipeline: () => assert.fail("unexpected synchronous driver call"),
  } as unknown as GPUDevice;
  const cache = new VisibilityPipelines(device, false);
  const draw = (key: string, n: number) => cache.defer(key, () => key + "-" + n, n);
  await cache.compileAsync("prepared", () => "prepared");
  for (const [i, key] of ["a", "a", "b", "c", "c"].entries()) {
    assert.equal(draw(key, i), "pipeline-compiling");
    assert.equal(draw("prepared", i), null);
  }
  assert.deepEqual(modules, ["prepared", "c-4"]);
  await cache.compileAsync("c", () => assert.fail("compiled twice"));
  assert.equal(draw("c", 5), null);
  cache.use("c", () => assert.fail("lost background result"));
  for (let i = 6; i <= 8; i++) assert.equal(draw("d", i), "pipeline-compiling");
  await cache.compileAsync("d", () => assert.fail("stable variant did not start"));
  assert.equal(draw("e", 9), "pipeline-compiling");
  await cache.compileAsync("e", () => "explicit");
  assert.equal(draw("e", 10), null);
  assert.deepEqual(modules, ["prepared", "c-4", "d-8", "explicit"]);
  cache.dispose();
});

test("a failed background job is reported once and an explicit retry can recover", async t => {
  const logged = t.mock.method(console, "error", () => {});
  let failed = true,
    attempts = 0;
  const device = {
    createShaderModule: () => ({}),
    async createComputePipelineAsync() {
      attempts++;
      if (failed) throw new Error("bad variant");
      return {};
    },
  } as unknown as GPUDevice;
  const cache = new VisibilityPipelines(device, false);
  const draw = () => cache.defer("new", () => "program");
  assert.equal(draw(), "pipeline-compiling");
  await new Promise<void>(done => setImmediate(done));
  assert.equal(draw(), "pipeline-error");
  assert.equal(draw(), "pipeline-error");
  assert.equal(attempts, 1);
  assert.equal(logged.mock.callCount(), 1);
  failed = false;
  await cache.compileAsync("new", () => "fixed");
  assert.equal(draw(), null);
  assert.equal(cache.use("new", () => "").source, "compileAsync");
  failed = true;
  cache.defer("cancel", () => "");
  cache.dispose();
  await new Promise<void>(done => setImmediate(done));
  assert.equal(logged.mock.callCount(), 1);
});

test("secondary filters change bindings without duplicating the material graph or copying direct maps", () => {
  const constants = { GPUTextureUsage: { TEXTURE_BINDING: 4 }, GPUBufferUsage: { STORAGE: 128, COPY_DST: 8 } };
  const added = Object.keys(constants).filter(k => !(k in globalThis));
  for (const key of added) Reflect.set(globalThis, key, Reflect.get(constants, key));
  try {
    const device = {
      limits: {
        maxStorageBufferBindingSize: 65536,
        maxSampledTexturesPerShaderStage: 16,
        maxTextureArrayLayers: 256,
        maxSamplersPerShaderStage: 16,
      },
      createSampler: (desc: GPUSamplerDescriptor) => desc,
      createBuffer: ({ size }: GPUBufferDescriptor) => ({ size, destroy() {} }),
      queue: { writeBuffer() {} },
    } as unknown as GPUDevice;
    const renderer = { initTexture() {}, shadowMap: { transmitted: false } } as unknown as THREE.WebGPURenderer;
    const image = {
      sampleCount: 1,
      dimension: "2d",
      depthOrArrayLayers: 1,
      mipLevelCount: 3,
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING,
      createView: () => ({}),
    } as unknown as GPUTexture;
    const hits = new BounceMaterials(renderer, device, () => image);
    const textures = hits.textures;
    const texture = new THREE.DataTexture(new Uint8Array([5, 6, 7, 255]), 1, 1);
    const step = () => {
      hits.begin(new THREE.Scene(), new THREE.PerspectiveCamera(), new Float32Array(1024), 0);
      assert.equal(textures.add(texture), 1);
      hits.assemble();
      textures.upload();
      const resources: GPUBindGroupEntry[] = [];
      textures.bind(resources);
      assert.deepEqual(
        resources.map(r => r.binding),
        [14, 16, mapSamplerBinding]
      );
      assert.equal(textures.copies, 0);
      return resources[2].resource;
    };
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.NearestMipmapLinearFilter;
    const first = step(),
      code = hits.code,
      version = textures.version;
    assert.deepEqual(first, { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "linear" });
    assert.equal(step(), first);
    assert.equal(textures.version, version);
    texture.minFilter = THREE.LinearMipmapNearestFilter;
    assert.deepEqual(step(), { magFilter: "nearest", minFilter: "linear", mipmapFilter: "nearest" });
    assert.ok(textures.version > version);
    assert.equal(hits.code, code);
    assert.equal(code.match(/incoming\(origin,/g)?.length, 1);
    assert.match(code, /textureSampleLevel\(image0, filter0/);
    const maps = Array.from({ length: 12 }, () => texture.clone());
    const variant = (n: number) => {
      hits.begin(new THREE.Scene(), new THREE.PerspectiveCamera(), new Float32Array(1024), 0);
      for (const t of maps.slice(0, n)) textures.add(t);
      hits.assemble();
      textures.upload();
      const list: GPUBindGroupEntry[] = [];
      textures.bind(list);
      assert.equal(textures.count, n);
      assert.equal(textures.packed, 0);
      assert.equal(textures.copies, 0);
      assert.equal(list.length, 1 + 2 * textures.bindings);
      assert.ok(list.every(e => e.resource));
      return hits.code;
    };
    assert.equal(variant(12), variant(11));
    assert.equal(variant(9), variant(12));
    assert.notEqual(variant(8), variant(9));
    hits.dispose();
    const narrow = { limits: { ...device.limits, maxSamplersPerShaderStage: 5 } } as GPUDevice;
    const capped = new HitTextures(renderer, narrow, () => image);
    capped.count = 7;
    assert.equal(capped.direct, 3);
    assert.equal(capped.bindings, 3);
    assert.equal(capped.packed, 4);
    capped.dispose();
    const dst = new THREE.RenderTarget(32, 32, { count: 2 });
    const cube = new THREE.CubeRenderTarget(32);
    let current: typeof dst | typeof cube | null = dst;
    const reader = new HitTextures(
      {
        getRenderTarget: () => current,
        initTexture() {
          throw Error("must not upload a target");
        },
      } as unknown as THREE.WebGPURenderer,
      device,
      t => (t === cube.texture ? ({ ...image, width: 32, height: 32, depthOrArrayLayers: 6 } as GPUTexture) : image)
    );
    reader.begin();
    for (const t of dst.textures) assert.equal(reader.add(t), 0);
    current = null;
    reader.begin();
    assert.equal(reader.add(dst.textures[1]), 1);
    assert.equal(reader.add(new THREE.FramebufferTexture(16, 16)), 0);
    assert.equal(reader.add(cube.texture), -1);
    current = cube;
    reader.begin();
    assert.equal(reader.add(cube.texture), 0);
    reader.dispose();
    dst.dispose();
    cube.dispose();
  } finally {
    for (const key of added) Reflect.deleteProperty(globalThis, key);
  }
});

test("background validation captures one view, and cancelled modules launch no pipelines", async () => {
  const queued: { code: string; done: (m: GPUShaderModule) => void }[] = [];
  const submissions: GPUComputePipelineDescriptor[] = [];
  const device = {
    createShaderModule: () => assert.fail("synchronous shader validation"),
    async createComputePipelineAsync(desc: GPUComputePipelineDescriptor) {
      submissions.push(desc);
      return {};
    },
  } as unknown as GPUDevice;
  const cache = new VisibilityPipelines(device, false, undefined, ({ code }) =>
    new Promise<GPUShaderModule>(done => queued.push({ code, done })));
  let code = "first";
  const layout = {} as GPUPipelineLayout;
  const pending = cache.compileAsync(code, () => ({ code, split: true, traceLayout: layout }));
  const duplicate = cache.compileAsync(code, () => assert.fail("duplicated module"));
  code = "next";
  assert.equal(queued.length, 1);
  assert.equal(queued[0].code, "first");
  assert.equal(submissions.length, 0);
  const module = {} as GPUShaderModule;
  queued[0].done(module);
  await Promise.all([pending, duplicate]);
  assert.equal(cache.use("first", () => "").source, "compileAsync");
  assert.equal(submissions.length, 2);
  assert.ok(submissions.every(p => p.compute.module === module && p.layout === layout));
  const superseded = cache.compileAsync("superseded", () => "discard");
  const next = cache.compileAsync(code, () => code);
  queued[1].done(module);
  await superseded;
  assert.equal(submissions.length, 2);
  cache.dispose();
  queued[2].done(module);
  await next;
  assert.equal(submissions.length, 2);
});
