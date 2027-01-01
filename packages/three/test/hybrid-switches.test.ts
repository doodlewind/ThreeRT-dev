/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import * as T from "three/webgpu";
import { context, uv, vec3 } from "three/tsl";
import { createHybridPass, type HybridOptions, type RasterReason } from "../src/hybrid.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { type Context, flow, type RayScene } from "../src/three-compat.ts";
import { rayScene, settled } from "./run-passes.ts";

// A view that switches something while it runs has to arrive where a new view with these settings begins: the same shaders
// and passes, and in every pass the same resources, last written by the same pass at the same time. On the way only what is
// made in another way may lose its past. No GPU is needed: the device writes down what it is asked to do.

Object.assign(globalThis, {
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  GPUBufferUsage: { COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 },
});

/** What the test switches. The provider upscales and denoises, only upscales, or has given up. */
interface Settings {
  provider: "dlss-rr" | "dlss" | "temporal";
  lamps: number;
  glass: boolean;
  fog: boolean;
  smoke: boolean;
  width: number;
  /** Of the finest scale. */
  share: number;
  /** A jump of the camera. */
  place: number;
}
const start: Settings = { provider: "dlss-rr", lamps: 2, glass: false, fog: false, smoke: false, width: 640, share: 1, place: 0 };
const height = 480;

interface Resource { kind: string; written?: { by: string; frame: number } }

/** A renderer without a GPU. It follows the `settings` as they change. */
function host(options: HybridOptions, settings: Settings, loop: (() => void) | null = null) {
  /** `masks`: which rays meet the instances that a frame sets. */
  const commands: string[] = [], params = ViewParams.create(), masks: number[] = [];
  let frame = 0, slot = 0, target: T.RenderTarget | null = null;
  const from = ({ kind, written }: Resource) =>
    `${kind} from ${written ? written.by + ["", ", last frame"][frame - written.frame] || "before" : "nobody"}`;
  const write = (resource: Resource, by: string) => { resource.written = { by, frame }; };
  const copy = (a: Resource, b: Resource) => { commands.push("copy " + from(a)); write(b, "copy"); };
  const createTexture = ({ size: [width, height = 1, layers = 1], format, dimension = "2d", mipLevelCount = 1 }: any): Resource => {
    const texture = { kind: `${width}x${height}x${layers} ${format}`, width, height, depthOrArrayLayers: layers, format, dimension, mipLevelCount,
      sampleCount: 1, usage: 31, createView: () => ({ texture }), destroy() {} };
    return texture;
  };
  const encoder = {
    beginComputePass({ label } = { label: "resize" }) {
      let program: { name: string; bindings: Map<number, string>; layout: GPUBindGroupLayoutEntry[] }, entries: any[];
      const run = (threads: string) => {
        const lines: string[] = [], outputs: Resource[] = [];
        for (const { binding, resource } of entries) {
          const { storageTexture, buffer } = program.layout.find(entry => entry.binding === binding)!;
          for (const one of [resource].flat()) {
            const bound: Resource | undefined = one.texture ?? one.buffer;
            if (!bound) continue;
            lines.push(`  ${program.bindings.get(binding)}: ${storageTexture ? bound.kind : from(bound)}`);
            if (storageTexture || buffer?.type === "storage") outputs.push(bound);
          }
        }
        commands.push(`${label}: ${program.name} ${threads}`, ...lines);
        for (const output of outputs) write(output, label);
      };
      return {
        setPipeline(next: typeof program) { program = next; },
        setBindGroup(_: number, group: typeof entries) { entries = group; },
        dispatchWorkgroups: (...threads: number[]) => run(threads.join()),
        dispatchWorkgroupsIndirect: (buffer: Resource, at: number) => run(`${from(buffer)} at ${at}`),
        end() {},
      };
    },
    beginRenderPass({ label, colorAttachments }: any) {
      const { dispatchWorkgroups, ...pass } = this.beginComputePass({ label });
      return { ...pass, draw(corners: number) { dispatchWorkgroups(corners); for (const { view } of colorAttachments) write(view.texture, label); } };
    },
    copyTextureToTexture: (a: { texture: Resource }, b: { texture: Resource }) => copy(a.texture, b.texture),
    copyBufferToBuffer: (a: Resource, _: number, b: Resource) => copy(a, b),
    clearBuffer(buffer: Resource, at = 0, size?: number) { commands.push(`clear ${buffer.kind}: ${at}, ${size ?? "all"}`); write(buffer, "clear"); },
    finish: () => ({}),
  };
  const createPipeline = (layout: unknown, { module: { code }, entryPoint }: any) => ({
    name: `${entryPoint} in ${createHash("sha1").update(code).digest("hex").slice(0, 8)}`, layout, getBindGroupLayout: () => ({}),
    bindings: new Map(Array.from<string[]>(code.matchAll(/@binding\((\d+)\) var(?:<[^>]*>)? (\w+)/g)).map(([, number, name]) => [Number(number), name])),
  });
  const device = {
    features: new Set(["float32-filterable"]),
    limits: {
      maxStorageBuffersPerShaderStage: 24, maxStorageBufferBindingSize: 2 ** 30, maxBufferSize: 2 ** 30, maxBindGroups: 4, maxUniformBuffersPerShaderStage: 12,
      maxDynamicUniformBuffersPerPipelineLayout: 8, maxComputeWorkgroupsPerDimension: 65535, maxBindingsPerBindGroup: 1000, maxComputeWorkgroupSizeX: 256,
      maxComputeInvocationsPerWorkgroup: 256, minUniformBufferOffsetAlignment: 256, maxColorAttachments: 8, maxColorAttachmentBytesPerSample: 64,
      maxSampledTexturesPerShaderStage: 48, maxStorageTexturesPerShaderStage: 8, maxSamplersPerShaderStage: 16, maxTextureArrayLayers: 256,
    },
    queue: {
      submit() {}, writeTexture() {},
      writeBuffer(buffer: Resource, _: number, data: Uint8Array) {
        write(buffer, "upload");
        if (buffer.kind === "view") ViewParams.bytes(params).set(data);
      },
    },
    createTexture, createComputePipeline: ({ layout, compute }: any) => createPipeline(layout, compute),
    createComputePipelineAsync: async ({ layout, compute }: any) => createPipeline(layout, compute),
    createRenderPipeline: ({ layout, fragment }: any) => createPipeline(layout, fragment), createCommandEncoder: () => encoder, createSampler: () => ({}), createShaderModule: (module: object) => module,
    createBuffer: ({ label = "buffer", size }: GPUBufferDescriptor) => ({ kind: size === ViewParams.size ? "view" : label, size, destroy() {} }),
    createBindGroupLayout: ({ entries }: any) => entries, createPipelineLayout: ({ bindGroupLayouts }: any) => bindGroupLayouts.flat(), createBindGroup: ({ entries }: any) => entries,
    createRayScene: () => ({
      ...rayScene(device), library: "fn clearcoat_ggx(", radianceLibrary: "",
      begin() { slot = masks.length = 0; }, update() {}, trace() {},
      add(...instance: Parameters<RayScene["add"]>) { masks.push(instance[8] & 255); return slot++; },
      prepareReconstruction: (_: string, width: number, height: number) => ({ method: settings.provider, reason: null, input: [width, height] }),
      reconstruct(color: Resource & GPUTexture, ...inputs: (Resource | undefined)[]) {
        commands.push("reconstruct", ...[color, ...inputs].map(one => "  " + (one?.kind ? from(one) : typeof one)));
        return { method: settings.provider, reason: null, input: [color.width, color.height] };
      },
    }),
  };
  // What three.js has on the device. A texture that changes its size becomes a new one.
  const memory = new WeakMap<object, any>();
  const get = (key: any) => {
    const { width = 1, height = 1, depth = 1 } = key.image ?? {}, size = [width, height, depth], known = memory.get(key);
    if (known?.size.join() === size.join()) return known;
    const made = key.isTexture ? { size, texture: createTexture({ size, format: `${key.format}/${key.type === T.UnsignedIntType ? "uint" : key.type}` }) } : { size, buffer: { kind: "attribute" } };
    memory.set(key, made);
    return made;
  };
  const size = (v: T.Vector2) => v.set(settings.width, height), nothing = () => {};
  const renderer = {
    backend: { device, get }, _attributes: { get, update: nothing, delete: nothing }, contextNode: context(), info: { frame: 0 }, samples: 0, toneMappingExposure: 1,
    shadowMap: {}, autoClear: true, autoClearColor: true, autoClearDepth: true, coordinateSystem: T.WebGPUCoordinateSystem,
    getScissorTest: () => false, getRenderObjectFunction: () => null, setRenderObjectFunction: nothing, getMRT: () => null, setMRT: nothing, initTexture: nothing, initRenderTarget: nothing,
    getDrawingBufferSize: size, getSize: size, getPixelRatio: () => 1, getViewport: (v: T.Vector4) => v.set(0, 0, settings.width, height),
    getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0, getAnimationLoop: () => loop, getClearAlpha: () => 1, getClearColor: (c: T.Color) => c.set(0), hasFeature: () => false,
    getRenderTarget: () => target, setRenderTarget(next: typeof target) { target = next; },
    render() {
      commands.push("draw with " + Object.keys(flow(renderer.contextNode as Context)).sort());
      for (const texture of [...target?.textures ?? [], target?.depthTexture]) if (texture) write(get(texture).texture, "draw");
    },
  };
  const pass = createHybridPass(renderer as unknown as T.WebGPURenderer, { denoiser: "dlss-rr", ...options });
  return {
    params, commands, masks, stats: pass.stats,
    draw({ scene, camera }: Pick<ReturnType<typeof world>, "scene" | "camera">, raster: RasterReason | null = null) {
      renderer.info.frame = ++frame;
      commands.length = 0;
      pass.setViewScale(settings.share);
      pass.render(scene, camera);
      assert.equal(pass.stats.rasterReason, raster);
    },
    dispose: () => pass.dispose(),
  };
}

function world() {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), shape = new T.PlaneGeometry();
  const add = (material: T.Material) => {
    const mesh = new T.Mesh(shape, material);
    scene.add(mesh);
    return mesh;
  };
  scene.environment = new T.DataTexture(new Uint8Array(4), 1, 1);
  scene.environment.mapping = T.EquirectangularReflectionMapping;
  add(new T.MeshStandardNodeMaterial({ roughness: 0.4 })).castShadow = true;
  const glass = add(new T.MeshPhysicalNodeMaterial({ transparent: true, opacity: 0.3, roughness: 0 }));
  const smoke = add(new T.MeshStandardNodeMaterial({ transparent: true, opacity: 0.3, roughness: 1 }));
  const fog = new T.FogExp2(0x888888, 0.05), lamps = Array.from({ length: 6 }, (_, i) => {
    const lamp = i ? new T.PointLight() : new T.DirectionalLight();
    lamp.position.set(i, 3, 1);
    lamp.castShadow = true;
    return lamp;
  });
  return {
    scene, camera,
    show(settings: Settings) {
      glass.visible = settings.glass;
      smoke.visible = settings.smoke;
      scene.fog = settings.fog ? fog : null;
      scene.remove(...lamps);
      scene.add(...lamps.slice(0, settings.lamps));
      camera.position.z = 3 + settings.place;
    },
  };
}

/** Everything in the view uniform that does not count frames or follow them. */
function values(params: ViewParams) {
  const { frame, clock, phase, time, jitter, previousJitter, worldFromClip, clipFromWorld, previousWorldFromClip, previousClipFromWorld,
    shadowHistory, occlusionHistory, diffuseAge, reflectionAge, lightChanged, sun, lights, ...rest } = params;
  return JSON.stringify(rest);
}

const near = { aoSamples: 2, aoRadius: 1, targetFps: 60 };
const profiles: Record<string, HybridOptions> = {
  "light from probes": { ...near, diffuseSamples: 1, reflectionSamples: 1, volumetricFog: true },
  "rays on half of the grid": { ...near, diffuseSamples: 1, reflectionSamples: 2, screenProbes: false, rayScale: 0.5, materialBinning: true },
  "sparse rays": { ...near, interleavedAO: true, interleavedGI: true },
  // Only the denoiser sets the two ways of this one apart.
  "shadows alone": { ...near, raySampling: "sobol" },
};

for (const [name, options] of Object.entries(profiles)) test("a view arrives where a new one begins, and keeps its past: " + name, () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return Math.floor(seed / 2 ** 31 * n); };
  const settings = { ...start }, place = world(), view = host(options, settings);
  const bounce = !!options.diffuseSamples, probes = bounce && options.screenProbes !== false, sparse = !!options.interleavedGI;
  // Some things stay once a view has needed them, so that they can come and go: the shaders for glass and smoke, and slots
  // for the shadows of many lamps.
  const seen = { ...start };
  let last: Settings | undefined, answer = settings.provider, slotted = false, steps = "";

  function draw() {
    place.show(settings);
    seen.lamps = Math.max(seen.lamps, settings.lamps);
    for (const key of ["glass", "fog", "smoke"] as const) seen[key] ||= settings[key];
    // The provider says with each frame what it will do in the next one. After it has given up it is only asked for a new size.
    const asked = !last || last.width !== settings.width || last.share !== settings.share;
    const now = { ...settings, provider: asked ? settings.provider : answer };
    view.draw(place);
    check(now);
    answer = now.provider === "temporal" ? "temporal" : settings.provider;
    last = now;
  }

  // Which signals have a past in this frame, and which of them start over.
  function check(now: Settings) {
    const { params: p, commands } = view, ours = now.provider !== "dlss-rr", changed = (key: keyof Settings) => last![key] !== now[key];
    const cut = !last || changed("place") || changed("width"), handed = cut || ours !== (last!.provider !== "dlss-rr");
    const slots = handed || (last!.lamps < 4 && now.lamps > 3 && !slotted);
    slotted ||= now.lamps > 3;
    assert.deepEqual([p.hasPreviousView, p.hasHistory], [Number(!cut), Number(!cut)], steps);
    assert.equal(!!p.environment, bounce || (sparse && ours), steps);
    const ages = [["diffuse history", p.diffuseAge, probes || ((bounce || sparse) && ours), probes ? cut : handed], ["reflection history", p.reflectionAge, bounce && ours, handed]] as const;
    for (const [pass, age, there, restarts] of ages) assert.equal(Math.min(age, 2), there ? restarts ? 1 : 2 : 0, `${pass} after ${steps}`);
    if (ours) {
      const shadows = Array.from({ length: now.lamps }, (_, i) => !slots && i < last!.lamps);
      assert.deepEqual([p.occlusionHistory, ...p.shadowHistory.subarray(0, now.lamps)].map(Boolean), [!slots, ...shadows], `shadows after ${steps}`);
    }
    // What goes on has something to go on from.
    const lost = (pass: string) => {
      const at = commands.findIndex(line => line.startsWith(`ThreeRT ${pass}:`));
      const end = commands.findIndex((line, i) => i > at && !line.startsWith("  "));
      return at < 0 ? [] : commands.slice(at, end).filter(line => /^  (signalBefore|previousSpecular|oldState|lastLightSlots): .*nobody/.test(line));
    };
    if (!slots) assert.deepEqual(lost("shadow history"), [], steps);
    if (!handed) assert.deepEqual(lost("reflection history"), [], steps);
    if (probes ? !cut : !handed) assert.deepEqual([...lost("diffuse history"), ...lost("gloss history")], [], steps);
    if (last) assert.ok(!commands.includes("clear ThreeRT radiance cache: 0, all"), `the radiance cache is cleared after ${steps}`);
  }

  // After so many frames everything comes from this one, from the last one, or from before.
  const settle = () => { for (let i = 0; i < 4; i++) draw(); };
  settle();
  for (let step = 0; step < 150; step++) {
    const kind = (["provider", "provider", "lamps", "glass", "fog", "smoke", "width", "share", "place"] as const)[random(9)];
    if (kind === "provider") {
      // One that has given up comes back with another size.
      if (settings.provider === "temporal") settings.width = 1440 - settings.width;
      settings.provider = (["dlss-rr", "dlss", "temporal"] as const).filter(other => other !== settings.provider)[random(2)];
    } else if (kind === "lamps") settings.lamps = 1 + random(6);
    else if (kind === "width") settings.width = 1440 - settings.width;
    else if (kind === "share") settings.share = [1, 0.75, 0.5].filter(other => other !== settings.share)[random(2)];
    else if (kind === "place") settings.place = 20 - settings.place;
    else settings[kind] = !settings[kind];
    steps = `${steps} ${kind}=${settings[kind]}`.split(" ").slice(-6).join(" ");
    for (let i = random(3); i >= 0; i--) draw();
    if (step % 5) continue;
    settle();
    const fresh = host(options, settings);
    place.show({ ...settings, ...seen, place: settings.place });
    fresh.draw(place);
    place.show(settings);
    for (let i = 0; i < 4; i++) fresh.draw(place);
    const only = (a: string[], b: string[]) => a.filter(line => !b.includes(line)).join("\n");
    if (view.commands.join() !== fresh.commands.join())
      assert.fail(`after ${steps}\n--- not in a new view\n${only(view.commands, fresh.commands)}\n--- only there\n${only(fresh.commands, view.commands)}`);
    assert.equal(values(view.params), values(fresh.params), steps);
    fresh.dispose();
  }
  view.dispose();
});

/** A floor and a lamp, and what comes into the view later. */
function stage(options: HybridOptions, loop: (() => void) | null = null) {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), shape = new T.PlaneGeometry(), lamp = new T.DirectionalLight();
  lamp.castShadow = true;
  camera.position.z = 3;
  const place = { scene, camera }, view = host({ denoiser: "temporal", diffuseSamples: 1, reflectionSamples: 1, ...options }, { ...start, provider: "temporal" }, loop);
  const add = (material: T.Material) => {
    const mesh = new T.Mesh(shape, material);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  };
  scene.add(lamp);
  // Another texture would be another binding here, and the first map of the roughness another target of the camera. Both have
  // to fit exactly.
  const image = new T.DataTexture(new Uint8Array(4), 1, 1);
  add(new T.MeshStandardNodeMaterial({ map: image, roughnessMap: image }));
  /** Where the shaders of a frame come from, how many meshes and programs wait for others, and which rays meet the last mesh if it is set. */
  const draw = () => {
    view.draw(place);
    const { pipelineSource, pendingMeshes, pendingPrograms } = view.stats;
    return [pipelineSource, pendingMeshes, pendingPrograms, view.masks.at(-1)] as const;
  };
  /** Draws until other shaders are there. A few more requests could come right after the first one, so it waits for them. */
  const change = async (most = 5) => {
    for (let frames = 1; frames <= most; frames++) {
      await settled();
      const drawn = draw();
      if (drawn[0] !== "cache") return { frames, drawn };
    }
    assert.fail("the shaders stay as they are");
  };
  return { view, place, image, add, draw, change };
}
const painted = () => new T.MeshStandardNodeMaterial({ colorNode: vec3(uv(), 0) });
/** The rays of shadows and occlusion. */
const solid = 1 | 2;

test("the shaders that are there go on while those for something new are made", async () => {
  let again = true;
  const { view, image, add, draw, change } = stage({ backgroundCompile: () => again });
  // Nothing is there for the first frame.
  const [, , , every] = draw();
  assert.equal(view.stats.pipelineSource, "render");
  assert.equal(every! & solid, solid);
  const cases: [string, T.Material, number, number?][] = [
    ["a program", painted(), 1, solid],
    ["an extension of the common material", new T.MeshPhysicalMaterial({ iridescence: 1 }), 0, solid],
    ["a map", new T.MeshStandardMaterial({ emissiveMap: image }), 0, solid],
    // A ray cannot tell yet where the holes are.
    ["a cut-out", new T.MeshStandardNodeMaterial({ alphaTest: 0.5, opacityNode: uv().x }), 1, undefined],
  ];
  for (const [name, material, programs, mask] of cases) {
    const mesh = add(material);
    assert.deepEqual(draw(), ["cache", 1, programs, mask], name);
    assert.deepEqual((await change()).drawn, ["compileAsync", 0, 0, every], name);
    // It goes and comes back without another shader.
    mesh.visible = false;
    assert.deepEqual(draw().slice(0, 3), ["cache", 0, 0], name);
    mesh.visible = true;
    assert.deepEqual(draw(), ["cache", 0, 0, every], name);
  }
  // Nobody would see the picture after this one.
  again = false;
  const last = add(new T.MeshStandardNodeMaterial({ emissiveNode: vec3(uv().yx, 1) }));
  assert.deepEqual(draw(), ["render", 0, 0, every]);
  last.visible = false;
  assert.deepEqual(draw().slice(0, 3), ["cache", 0, 0]);
  view.dispose();
});

test("a new effect comes once its shaders are there", async () => {
  const { view, add, draw, change } = stage({ backgroundCompile: () => true });
  const glass = () => view.commands.some(line => line.includes("thin") || line.includes("glass"));
  draw();
  add(new T.MeshPhysicalNodeMaterial({ transparent: true, opacity: 0.3, roughness: 0 }));
  assert.equal(draw()[0], "cache");
  assert.equal(glass(), false);
  assert.equal((await change()).drawn[0], "compileAsync");
  assert.equal(glass(), true);
  view.dispose();
});

test("the loop of Three.js shows its first frames without rays, and goes on with them from then on", async () => {
  const { view, place, add, draw, change } = stage({ backgroundCompile: true }, () => {});
  view.draw(place, "pipeline-compiling");
  await settled();
  assert.equal(draw()[0], "compileAsync");
  add(painted());
  assert.deepEqual(draw(), ["cache", 1, 1, solid]);
  assert.deepEqual((await change()).drawn.slice(0, 3), ["compileAsync", 0, 0]);
  view.dispose();
});

test("what has been gone for long leaves the shaders", async () => {
  const { view, add, draw, change } = stage({ backgroundCompile: () => true });
  const mesh = add(new T.MeshStandardMaterial({ alphaTest: 0.5 }));
  assert.equal(draw()[0], "render");
  mesh.visible = false;
  const { frames, drawn } = await change(1300);
  assert.ok(frames > 600, `after ${frames} frames`);
  assert.deepEqual(drawn.slice(0, 3), ["compileAsync", 0, 0]);
  mesh.visible = true;
  // The recent shaders still have it.
  assert.deepEqual(draw().slice(0, 3), ["cache", 0, 0]);
  view.dispose();
});
