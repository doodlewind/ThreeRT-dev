import assert from "node:assert/strict";
import test from "node:test";
import { type HybridOptions, planRayGrid } from "../src/hybrid/settings/options.ts";
import * as THREE from "three/webgpu";
import { unchecked } from "../src/hybrid/graph/shader.ts";
import { VisibilityPipelines } from "../src/hybrid/passes/pipelines.ts";
import type { EffectShader, Entry } from "../src/hybrid/shared/program.ts";
import { HitTextures } from "../src/hybrid/tables/textures/surface.ts";
import { BounceMaterials } from "../src/hybrid/tables/bounce.ts";
import { traits } from "../src/hybrid/tables/materials/programs.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import type { ShadowTint } from "../src/hybrid/passes/hits/alpha.ts";
import { shadersOf } from "./view-program.ts";
import { pipelinesOf, settled } from "./run-passes.ts";

Object.assign(globalThis, { GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 } });
/** A shader that has nothing but its name and its entry points. */
const program = (name: string, ...others: Entry[]) => {
  const entries: Entry[] = ["traceShadows", ...others];
  const code = `// ${name}\n` + entries.map(entry => `@compute @workgroup_size(1) fn ${entry}() {}`).join("\n");
  return [{ label: "test", code, passes: Object.fromEntries(entries.map(entry => [entry, entry])) }];
};
const nameOf = ({ code }: { code: string }) => /\/\/ (.*)/.exec(code)![1];
const layouts = { createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}) };

test("a view waits for all of its entries and restores them together when switching views", async () => {
  const jobs = new Map<string, () => void>();
  const device = {
    ...layouts,
    createShaderModule: () => ({}),
    createComputePipelineAsync: ({ compute }: GPUComputePipelineDescriptor) =>
      new Promise(resolve => jobs.set(compute.entryPoint!, () => resolve({ entryPoint: compute.entryPoint }))),
    createComputePipeline: () => ({}),
  } as unknown as GPUDevice;
  const cache = pipelinesOf(device);
  const split = () => program("split", "indirectLight");
  const unexpected = () => assert.fail("regenerated a pending or cached pipeline");
  assert.equal(cache.defer("split", split), "pipeline-compiling");
  const ready = cache.compileAsync("split", unexpected);
  await settled();
  jobs.get("traceShadows")!();
  await settled();
  assert.equal(cache.defer("split", unexpected), "pipeline-compiling");
  jobs.get("indirectLight")!();
  await ready;
  const first = cache.use("split", unexpected);
  assert.equal(first.source, "compileAsync");
  assert.deepEqual(first.batch.traceShadows.pipeline(device), { entryPoint: "traceShadows" });
  assert.deepEqual(first.batch.indirectLight?.pipeline(device), { entryPoint: "indirectLight" });
  assert.equal(cache.use("other", () => program("other")).batch.indirectLight, undefined);
  const restored = cache.use("split", unexpected);
  assert.equal(restored.source, "cache");
  assert.equal(restored.batch, first.batch);
  assert.ok(restored.switched);
  cache.dispose();
});

test("a view that changes one effect keeps the shaders and pipelines of the others", async () => {
  const modules: string[] = [], pipelines: string[] = [];
  const device = {
    ...layouts,
    createShaderModule: (shader: { code: string }) => { modules.push(nameOf(shader)); return {}; },
    createComputePipeline: ({ compute }: GPUComputePipelineDescriptor) => { pipelines.push(compute.entryPoint!); return {}; },
    createComputePipelineAsync: async ({ compute }: GPUComputePipelineDescriptor) => { pipelines.push(compute.entryPoint!); return {}; },
  } as unknown as GPUDevice;
  const effect = (name: string, entry: Entry): EffectShader =>
    ({ label: name, code: `// ${name}\nfn ${entry}() {}`, passes: { [entry]: entry } });
  const view = (...rays: string[]) => () => [effect("shadows", "traceShadows"), ...rays.map(name => effect(name, "indirectLight"))];
  const cache = pipelinesOf(device);
  const first = cache.use("first", view("soft")).batch;
  const second = cache.use("second", view("sharp")).batch;
  assert.equal(second.traceShadows, first.traceShadows);
  assert.notEqual(second.indirectLight, first.indirectLight);
  await cache.compileAsync("third", view());
  assert.equal(cache.use("third", view()).batch.traceShadows, first.traceShadows);
  assert.deepEqual(modules, ["shadows", "soft", "sharp"]);
  assert.deepEqual(pipelines, ["traceShadows", "indirectLight", "indirectLight"]);
  cache.dispose();
});

test("every effect has its own rays and targets, and counts its rays once", () => {
  const shaders = shadersOf({
    paths: () => "// secondary lighting",
    sampling: "adaptive",
    counters: { sampling: true },
    motion: true,
    occlusion: true,
    colored: true,
    origins: true,
    grid: planRayGrid({ rayScale: 0.5 }),
  });
  const { shadows, occlusion, "receiver rays": rays, ...others } = shaders;
  assert.match(shadows, /textureStore\(chroma/);
  assert.match(shadows, /textureLoad\(shadowDelta/);
  assert.doesNotMatch(shadows, /diffuseOut|specularOut|fn ambient\(/);
  assert.match(rays, /textureDimensions\(diffuseOut\)/);
  assert.match(rays, /textureStore\(specularOut/);
  assert.doesNotMatch(rays, /chroma|shadowDelta|fn ambient\(|textureStore\(visibility/);
  assert.match(occlusion, /fn ambient\(/);
  assert.doesNotMatch(occlusion, /chroma|diffuseOut|lightVisibility/);
  for (const [code, budget] of [[shadows, "shadowCount"], [occlusion, "occlusionCount"], [rays, "diffuseCount"], [rays, "reflectionCount"]])
    assert.match(code, new RegExp(`let \\w+ = ${budget}\\(\\w+(\\.\\w+)?, flags`));
  const counted = (code: string) => [...code.matchAll(/atomicAdd\(&rayCounts\[(\d+)/g)].map(match => match[1]);
  const all = [shadows, occlusion, rays].flatMap(counted);
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.length > 8);
  for (const code of Object.values(others)) assert.deepEqual(counted(code), []);
});

test("transparent surfaces dim the light, and color it where Three's shadows have a color", () => {
  const renderer = { shadowMap: { transmitted: false } } as THREE.WebGPURenderer;
  const hits = new BounceMaterials(renderer, { limits: { maxSampledTexturesPerShaderStage: 16, maxTextureArrayLayers: 256 } } as GPUDevice,
    () => { throw Error("unexpected texture"); }, "hardware", false, true);
  assert.equal(hits.shadowTint, "none");
  hits.ask(traits.tintedShadows);
  assert.equal(hits.shadowTint, "gray");
  renderer.shadowMap.transmitted = true;
  assert.equal(hits.shadowTint, "color");
  hits.dispose();
  const visibility = (shadowTint: ShadowTint) => shadersOf({ shadowTint, colored: shadowTint === "color" }).shadows;
  assert.doesNotMatch(visibility("none"), /through \*=|chroma/);
  assert.match(visibility("gray"), /vec3f\(dot\(through, /);
  assert.doesNotMatch(visibility("gray"), /chroma/);
  assert.match(visibility("color"), /select\(through, .*chroma/s);
});

test("the workgroup reads each ray cell once, and leaves out reflections where no ray is in its reach", () => {
  const resolve = (options: HybridOptions) => shadersOf({
    motion: true, paths: () => "", grid: planRayGrid({ diffuseSamples: 1, reflectionSamples: 1, ...options }), screenProbes: true, diffuseRays: false,
  }).resolve!;
  const half = resolve({ rayScale: 0.5 }), full = resolve({}), mixed = resolve({ rayScale: 0.5, shadowRayScale: 1 });
  assert.match(half, /var<workgroup> cells2: array<Cell2, 64>/);
  assert.match(full, /var<workgroup> cells1: array<Cell1, 144>/);
  assert.doesNotMatch(half, /readCell1/);
  assert.doesNotMatch(full, /readCell2/);
  // Only the grid of the reflections says whether there are any. The loop over the shadows goes on without them.
  assert.ok(mixed.includes("if (cells2[i].sent > 0.0)") && !mixed.includes("cells1[i].sent"));
  assert.match(mixed, /y <= radius1; y\+\+/);
  assert.match(mixed, /y <= radius2 && reflects; y\+\+/);
});

test("the pass that visits every cell counts the receivers, whichever effect has the finest grid", () => {
  for (let mask = 0; mask < 8; mask++) {
    const scale = (bit: number) => mask & bit ? 0.5 : 1;
    const grid = planRayGrid({ shadowRayScale: scale(1), diffuseRayScale: scale(2), reflectionRayScale: scale(4) });
    const { shadows, "receiver rays": rays } = shadersOf({
      paths: () => "// secondary lighting", sampling: "adaptive", counters: { sampling: true }, motion: true, grid,
    });
    const counts = (code: string) => Number(/&rayCounts\[10\]/.test(code)) + Number(/&rayCounts\[11\]/.test(code));
    const everywhere = grid.shadow === grid.dispatch;
    assert.deepEqual([counts(shadows), counts(rays)], everywhere ? [2, 0] : [0, 2], `grids ${mask}`);
  }
});

test("continuous rendering coalesces changed and pending variants and keeps the prepared scene", async () => {
  const jobs: ((p: GPUComputePipeline) => void)[] = [];
  const modules: string[] = [];
  const device = {
    ...layouts,
    createShaderModule: (shader: { code: string }) => {
      modules.push(nameOf(shader));
      return {};
    },
    createComputePipeline: () => assert.fail("render waited for the driver"),
    createComputePipelineAsync: () => new Promise<GPUComputePipeline>(resolve => jobs.push(resolve)),
  } as unknown as GPUDevice;
  const cache = pipelinesOf(device);
  const draw = (key: string) => cache.defer(key, () => program(key, "resolve")) ?? cache.use(key, () => program(key, "resolve")).source;
  const finish = () => jobs.splice(0).forEach(resolve => resolve({} as GPUComputePipeline));
  const warm = cache.compileAsync("preview", () => program("preview", "resolve"));
  assert.equal(draw("preview"), "pipeline-compiling");
  await settled();
  finish();
  await warm;
  assert.equal(draw("late"), "pipeline-compiling");
  assert.equal(draw("late"), "pipeline-compiling");
  assert.equal(draw("ephemeral"), "pipeline-compiling");
  assert.equal(draw("preview"), "cache");
  assert.deepEqual(modules, ["preview", "late"]);
  await settled();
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
    ...layouts,
    createShaderModule: (shader: { code: string }) => {
      modules.push(nameOf(shader));
      return {};
    },
    createComputePipelineAsync: async () => ({}),
    createComputePipeline: () => assert.fail("unexpected synchronous driver call"),
  } as unknown as GPUDevice;
  const cache = pipelinesOf(device);
  const draw = (key: string, n: number) => cache.defer(key, () => program(key + "-" + n), n);
  await cache.compileAsync("prepared", () => program("prepared"));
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
  await cache.compileAsync("e", () => program("explicit"));
  assert.equal(draw("e", 10), null);
  assert.deepEqual(modules, ["prepared", "c-4", "d-8", "explicit"]);
  cache.dispose();
});

test("a failed background job is reported once and an explicit retry can recover", async t => {
  const logged = t.mock.method(console, "error", () => {});
  let failed = true,
    attempts = 0;
  const device = {
    ...layouts,
    createShaderModule: () => ({}),
    async createComputePipelineAsync() {
      attempts++;
      if (failed) throw new Error("bad variant");
      return {};
    },
  } as unknown as GPUDevice;
  const cache = pipelinesOf(device);
  const draw = () => cache.defer("new", () => program("new"));
  assert.equal(draw(), "pipeline-compiling");
  await new Promise<void>(done => setImmediate(done));
  assert.equal(draw(), "pipeline-error");
  assert.equal(draw(), "pipeline-error");
  assert.equal(attempts, 1);
  // Nothing that could be left out is to blame.
  for (let i = 0; i < 2; i++) assert.equal(cache.recover(() => assert.fail("asked")), false);
  assert.equal(logged.mock.callCount(), 1);
  failed = false;
  await cache.compileAsync("new", () => program("fixed"));
  assert.equal(draw(), null);
  assert.equal(cache.use("new", () => program("")).source, "compileAsync");
  failed = true;
  cache.defer("cancel", () => program("cancel"));
  cache.dispose();
  await new Promise<void>(done => setImmediate(done));
  assert.equal(logged.mock.callCount(), 1);
});

test("a view that does not compile is written again without what is to blame", async () => {
  let error: string | null = null;
  const device = {
    ...layouts,
    createShaderModule(shader: { code: string }) {
      if (nameOf(shader).startsWith("bad")) error ??= nameOf(shader);
      return {};
    },
    createComputePipeline: () => ({}),
  } as unknown as GPUDevice;
  const errorOf = (make: () => void) => { error = null; make(); return error; };
  const prepareShader = async (shader: { code: string }) => {
    if (nameOf(shader).startsWith("bad")) throw new Error(nameOf(shader));
    return {} as GPUShaderModule;
  };
  // A frame needs it now, or it is prepared ahead.
  for (const ahead of [false, true]) {
    const cache = new VisibilityPipelines(device, prepareShader, errorOf);
    let names = ["good", "bad"];
    const view = () => names.map((name, i) => ({ ...program(name)[0], label: "effect " + i }));
    if (ahead) await assert.rejects(cache.compileAsync("view", view), /^Error: bad$/);
    else assert.equal(cache.make("view", view), false);
    assert.equal(cache.make("view", () => assert.fail("tried again")), false);
    assert.ok(cache.recover(errorOf => {
      assert.equal(errorOf(), "bad");
      names = ["good", "fine"];
      return errorOf() === null;
    }));
    assert.ok(cache.make("rest", view));
    assert.equal(cache.use("rest", () => assert.fail("written twice")).source, "render");
    cache.dispose();
  }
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
      hits.begin(new THREE.Scene(), new THREE.PerspectiveCamera(), ViewParams.create(), 0);
      assert.equal(textures.add(texture), 1);
      hits.assemble();
      textures.upload();
      const resources = textures.resources();
      assert.deepEqual(Object.keys(resources), ["transforms", "image0", "filter0"]);
      assert.equal(textures.copies, 0);
      return resources.filter0;
    };
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.NearestMipmapLinearFilter;
    const first = step(),
      code = hits.paths!("receivers"),
      version = textures.version;
    const clamped = { addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", maxAnisotropy: 1 };
    assert.deepEqual(first, { magFilter: "nearest", minFilter: "nearest", mipmapFilter: "linear", ...clamped });
    assert.equal(step(), first);
    assert.equal(textures.version, version);
    texture.minFilter = THREE.LinearMipmapNearestFilter;
    assert.deepEqual(step(), { magFilter: "nearest", minFilter: "linear", mipmapFilter: "nearest", ...clamped });
    assert.ok(textures.version > version);
    assert.equal(hits.paths!("receivers"), code);
    assert.equal(code.match(/ surface\(h\.input,/g)?.length, 1);
    assert.match(code, /textureSampleGrad\(image0, filter0/);
    const maps = Array.from({ length: 12 }, () => texture.clone());
    const variant = (n: number) => {
      hits.begin(new THREE.Scene(), new THREE.PerspectiveCamera(), ViewParams.create(), 0);
      for (const t of maps.slice(0, n)) textures.add(t);
      hits.assemble();
      textures.upload();
      const list = Object.values(textures.resources());
      assert.equal(textures.count, n);
      assert.equal(textures.packed, 0);
      assert.equal(textures.copies, 0);
      assert.equal(list.length, 1 + 2 * Number(textures.bindings));
      assert.ok(list.every(Boolean));
      return hits.paths!("receivers");
    };
    assert.equal(variant(12), variant(11));
    assert.equal(variant(9), variant(12));
    assert.notEqual(variant(8), variant(9));
    hits.dispose();
    // With a table all of them are as they are, and another one changes no shader.
    const able = { ...device, features: new Set(["threert-texture-tables"]) } as unknown as GPUDevice;
    const tabled = new BounceMaterials(renderer, able, () => image);
    const many = Array.from({ length: 1030 }, () => texture.clone());
    const views = many.map(() => ({ ...image }));
    const table = new HitTextures(renderer, able, t => views[many.indexOf(t as THREE.DataTexture)]);
    const fill = (n: number) => {
      table.begin();
      for (const t of many.slice(0, n)) table.add(t);
      table.upload();
      assert.equal(table.packed + table.copies, 0);
      const { transforms, ...rest } = table.resources();
      assert.ok(transforms);
      return rest as unknown as { images: GPUTexture[]; filters: GPUSampler[] };
    };
    const few = fill(2);
    assert.deepEqual([few.images, few.filters.length], [views.slice(0, 2), 1]);
    assert.equal(fill(2).images, few.images);
    many[1].wrapS = THREE.RepeatWrapping;
    const wrapped = fill(2);
    assert.notEqual(wrapped.images, few.images);
    assert.deepEqual(
      wrapped.filters.map(f => (f as GPUSamplerDescriptor).addressModeU),
      ["clamp-to-edge", "repeat"]
    );
    assert.equal(fill(40).images.length, 40);
    assert.equal(table.skipped, 0);
    assert.equal(fill(1030).images.length, 1024);
    assert.equal(table.skipped, 6);
    table.dispose();
    const shader = (n: number) => {
      tabled.begin(new THREE.Scene(), new THREE.PerspectiveCamera(), ViewParams.create(), 0);
      for (const t of many.slice(0, n)) tabled.textures.add(t);
      tabled.assemble();
      return tabled.paths!("receivers");
    };
    assert.equal(shader(1), shader(40));
    assert.match(shader(1), /textureSampleGrad\(images\[u32\(slot\)-1u\], filters\[/);
    assert.doesNotMatch(shader(0), /binding_array/);
    tabled.dispose();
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
    ...layouts,
    createShaderModule: () => assert.fail("synchronous shader validation"),
    async createComputePipelineAsync(desc: GPUComputePipelineDescriptor) {
      submissions.push(desc);
      return {};
    },
  } as unknown as GPUDevice;
  const cache = new VisibilityPipelines(device, shader =>
    new Promise<GPUShaderModule>(done => queued.push({ code: nameOf(shader), done })), unchecked);
  let code = "first";
  const pending = cache.compileAsync(code, () => program(code, "indirectLight"));
  const duplicate = cache.compileAsync(code, () => assert.fail("duplicated module"));
  code = "next";
  assert.equal(queued.length, 1);
  assert.equal(queued[0].code, "first");
  assert.equal(submissions.length, 0);
  const module = {} as GPUShaderModule;
  queued[0].done(module);
  await Promise.all([pending, duplicate]);
  assert.equal(cache.use("first", () => program("")).source, "compileAsync");
  assert.equal(submissions.length, 2);
  assert.ok(submissions.every(p => p.compute.module === module));
  const superseded = cache.compileAsync("superseded", () => program("discard"));
  const next = cache.compileAsync(code, () => program(code));
  queued[1].done(module);
  await superseded;
  assert.equal(submissions.length, 2);
  cache.dispose();
  queued[2].done(module);
  await next;
  assert.equal(submissions.length, 2);
});
