import { surfaceLayout } from "../src/hybrid/passes/surfaces/gbuffer.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as T from "three/webgpu";
import { batchColor, batchIndirectIndex, float, positionLocal, uniform } from "three/tsl";
import { RayUpdates } from "../../../webgpu/js/ray-updates.ts";
import { BounceMaterials } from "../src/hybrid/tables/bounce.ts";
import { DeformationPass } from "../src/hybrid/passes/prepare/deform.ts";
import { runPasses } from "./run-passes.ts";
import { EmitterFeedback } from "../src/hybrid/passes/reflections/emitter-feedback.ts";
import { emitterCapacity, ReflectionEmitters } from "../src/hybrid/passes/reflections/emitter-sampling.ts";
import { RayEffects } from "../src/hybrid/scene/effects.ts";
import { SceneDraws } from "../src/hybrid/gather.ts";
import { emptyStats } from "../src/hybrid/settings/options.ts";
import { ParticlePass } from "../src/hybrid/passes/prepare/particles.ts";
import { NormalMaterials } from "../src/hybrid/passes/surfaces/prepass.ts";
import { mutePrepassCallbacks } from "../src/hybrid/scene/callbacks.ts";
import { updatesMaterial } from "../src/hybrid/shared/receiver.ts";
import { type HitShader, traits } from "../src/hybrid/tables/materials/programs.ts";
import { MotionTable } from "../src/hybrid/tables/motion.ts";
import type { InstanceReader, Placed } from "../src/hybrid/tables/rays/reader.ts";
import type { NativeWorld, RayScene } from "../src/three-compat.ts";
import {
  DIRTY_COLOR,
  DIRTY_MOVED,
  DIRTY_STOPPED,
  DIRTY_TRANSFORM,
  DIRTY_VALID,
  RAY_BATCH_MOVED,
  RAY_BATCH_READY,
  RAY_BATCH_PLACED,
  RAY_BATCH_STOPPED,
  SYNC_PLACE,
  SYNC_POSES,
  SYNC_RAY_BATCH,
  SYNC_FORCE_ALL,
  SYNC_HAS_COLORS,
  SYNC_RESET_HISTORY,
  SYNC_UNWRITTEN,
  SYNC_WORLD_UNCHANGED,
  WORLD_SYNC_STRIDE,
} from "../src/hybrid/scene/instances.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { StreamedGeometry } from "../src/streaming/geometry.ts";
import { RayGroup, type RayShape } from "../src/streaming/group.ts";

// Exercise collection, slot allocation, material rows and motion history.
// Only GPU buffers and the native build are stand-ins. `fixture` adds the
// native world.
/** What the host answers. */
const built = [0, 0, 0, 0, 0] as const;

function gatherer(gpu?: GPUDevice) {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const device = gpu ?? { limits: { maxSampledTexturesPerShaderStage: 16 } } as GPUDevice;
  const buffers = new WeakMap<object, GPUBuffer>();
  /** The version of an attribute that three.js has sent, and null while it has not drawn with it. */
  const uploads = new Map<object, number | null>();
  const renderer = {
    getDrawingBufferSize: (v: T.Vector2) => v.set(64, 64),
    getRenderTarget: () => null,
    initTexture() {},
    shadowMap: { transmitted: false },
    _attributes: { has: (a: object) => uploads.get(a) !== null, get: (a: object) => ({ version: uploads.get(a) ?? 0 }), update() {}, delete(a: object) { buffers.delete(a); } },
    backend: {
      device: { limits: { maxUniformBufferBindingSize: 65536 } },
      get(a: object) {
        if (!buffers.has(a)) buffers.set(a, {} as GPUBuffer);
        return { buffer: buffers.get(a) };
      },
    },
  } as unknown as T.WebGPURenderer;
  const unused = (): never => {
    throw Error("unexpected GPU allocation");
  };
  const hits = new BounceMaterials(renderer, device, unused);
  const motion = new MotionTable(true);
  const image = { format: "rgba8unorm", dimension: "2d", depthOrArrayLayers: 1, sampleCount: 1, usage: 4, createView: () => ({}) };
  const deformations = gpu
    ? new DeformationPass(device, renderer, () => ({}) as GPUBuffer, () => image as unknown as GPUTexture)
    : new DeformationPass(device, renderer, unused, unused);
  const effects = new RayEffects();
  const particles = new ParticlePass();
  const updates = new RayUpdates();
  const direct = { live: 0, changed: 0 };
  const submitted: Parameters<RayScene["add"]>[] = [];
  const retained: number[] = [];
  const ranges: number[][] = [];
  const rays = {
    build() { return updates.build(() => built); },
    abort() { updates.abort(); },
    begin() {
      updates.begin();
      direct.live = direct.changed = 0;
      submitted.length = retained.length = ranges.length = 0;
    },
    add(...args: Parameters<RayScene["add"]>) {
      submitted.push(args);
      const [key, , verts, pv, idx, ic, iw, iv, mask, world, sections, deforming] = args;
      return updates.add(key, 1, verts, pv, idx ? 2 : 0, ic, iw, iv, mask, world, sections, deforming);
    },
    retain(slot: number) {
      updates.retain(slot);
      retained.push(slot);
    },
    retainRange(ids: Int32Array, start: number, end: number) {
      const run = ids.subarray(start, end);
      ranges.push([start, end]);
      retained.push(...run);
      return updates.retainRange(ids, start, end);
    },
  } as Partial<RayScene> as RayScene;
  const input = {
    renderer,
    device,
    rays,
    motion,
    deformations,
    shadows: true,
    traceReflections: true,
    materialGuides: false,
    fixedLights: 3,
    effects: "world" as const,
    bounce: true,
    occlusion: true,
  };
  const draws = new SceneDraws(input);
  const params = ViewParams.create();
  function frame(commit = true, viewCamera: T.Camera = camera) {
    const stats = emptyStats();
    const view = draws.collect(scene, viewCamera, {
      stats,
      hits,
      effects,
      particles,
      lights: [],
      params,
      sky: null,
      glass: false,
      air: false,
      origins: false,
      vertexMotion: false,
    });
    hits.layout(1 << 20);
    draws.submit(viewCamera, view);
    if (commit) draws.build(viewCamera, 1, stats);
    assert.equal(stats.instances, submitted.length + retained.length + direct.live);
    assert.equal(stats.reusedInstances, retained.length + direct.live - direct.changed);
    return { ...stats, air: view.air };
  }
  return { uploads, scene, camera, frame, draws, params, hits, submitted, retained, ranges, motion, buffers, rays, input, updates, direct };
}

test("the light volume runs while the camera sees something that takes its light", () => {
  const { scene, camera, frame, draws } = fixture();
  const smoke = new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardMaterial({ transparent: true, opacity: 0.3 }));
  scene.add(new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardMaterial()));
  camera.updateMatrixWorld();
  assert.equal(frame().air, false, "solid");
  scene.add(smoke);
  for (const [z, seen] of [[-5, true], [5, false]] as const) {
    smoke.position.z = z;
    scene.updateMatrixWorld(true);
    assert.equal(frame().air, seen, "at " + z);
  }
  smoke.frustumCulled = false;
  assert.equal(frame().air, true);
  smoke.material.opacity = 0;
  assert.equal(frame().air, false, "clear");
  draws.dispose();
});

test("the parameters of a view have the sun with or without a shadow, and lose it with the light", () => {
  const { scene, frame, draws, params } = fixture();
  const lamp = new T.PointLight(0xffffff, 50), sun = new T.DirectionalLight(0xffffff, 2);
  lamp.castShadow = true;
  sun.position.set(0, 3, 4);
  scene.add(lamp, sun);
  frame();
  assert.equal(draws.lights.sun, sun);
  assert.deepEqual([...params.sun.position].map(x => +x.toFixed(6)), [0, 0.6, 0.8]);
  assert.deepEqual([...params.sun.color], [2, 2, 2]);
  assert.equal(params.sun.shadow, 0);
  sun.castShadow = true;
  frame();
  assert.equal(params.sun.shadow, 1);
  assert.notEqual(params.sun.kind >> 8, 0);
  sun.visible = false;
  frame();
  assert.equal(draws.lights.sun, undefined);
  assert.deepEqual([...params.sun.color], [0, 0, 0]);
});

test("retained scalar draws follow visibility, parents, layers, buffer replacement and failed frames", () => {
  const { scene, camera, frame, draws, submitted, motion, buffers } = fixture();
  const mesh = new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardMaterial());
  const parent = new T.Group();
  parent.add(mesh);
  scene.add(parent);
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  parent.position.x = 500; // still an off-screen reflection candidate
  assert.equal(frame().reusedInstances, 0);
  assert.equal(motion.moving, 1);
  assert.equal(frame().reusedInstances, 1);
  assert.equal(motion.moving, 0);
  mesh.layers.set(2);
  assert.equal(frame().instances, 0);
  assert.equal(draws.camera.receives(mesh, mesh.material), false);
  camera.layers.enable(2);
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  const p = mesh.geometry.getAttribute("position");
  buffers.delete(p);
  assert.equal(frame().reusedInstances, 0);
  assert.equal(submitted.length, 1);
  assert.equal(frame(false).reusedInstances, 1);
  assert.equal(frame().reusedInstances, 0);
  parent.visible = false;
  assert.equal(frame().instances, 0);
  parent.visible = true;
  assert.equal(frame().reusedInstances, 0);
  mesh.userData.threeRTComposite = true;
  assert.equal(frame().instances, 0);
  delete mesh.userData.threeRTComposite;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  parent.remove(mesh);
  assert.equal(frame().instances, 0);
});

test("continuous motion, a stop and a singular transform recover the right retained slot", () => {
  const { scene, frame, submitted, motion } = fixture();
  const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial());
  scene.add(mesh);
  frame();
  assert.equal(frame().reusedInstances, 1);
  for (const x of [1, 2, 3, 4]) {
    mesh.position.x = x;
    assert.equal(frame().reusedInstances, 0);
    assert.equal(motion.moving, 1);
    assert.equal(submitted[0][9][12], x);
  }
  assert.equal(frame().instances, 1);
  assert.equal(motion.moving, 0);
  assert.equal(frame().reusedInstances, 1);
  mesh.scale.x = 0;
  assert.equal(frame().instances, 0);
  assert.equal(frame().instances, 0);
  mesh.scale.x = -1;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(submitted[0][9][0], -1);
  assert.equal(motion.moving, 0);
  assert.equal(frame().reusedInstances, 1);
  mesh.geometry.getAttribute("position").needsUpdate = true;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  mesh.geometry.index!.setUsage(T.DynamicDrawUsage);
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 0);
});

test("a partial draw keeps its section packet until its range or coverage changes", () => {
  const { scene, frame, submitted } = fixture();
  const mesh = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshBasicMaterial(), 3);
  scene.add(mesh);
  mesh.geometry.setDrawRange(0, 6);
  assert.equal(frame().reusedInstances, 0);
  const first = submitted[0][10]!;
  assert.deepEqual([...first], [0, 6, 0]);
  assert.equal(frame().reusedInstances, 3);
  mesh.instanceMatrix.array[12] = 4;
  assert.equal(frame().reusedInstances, 2);
  assert.equal(submitted[0][10], first);
  mesh.geometry.drawRange.start = 3;
  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([...submitted[0][10]!], [3, 6, 0]);
  assert.deepEqual([...first], [0, 6, 0]);
  assert.equal(frame().reusedInstances, 3);
  mesh.material.alphaHash = true;
  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([...submitted[0][10]!], [3, 6, 1]);
  assert.equal(frame().reusedInstances, 3);
  mesh.geometry.setDrawRange(0, 0);
  assert.equal(frame().instances, 0);
});

test("retained runs split at edits and singular transforms, then recover across reordering", () => {
  const { scene, frame, submitted, ranges, motion } = fixture();
  const parent = new T.Mesh(new T.PlaneGeometry(), new T.MeshBasicMaterial());
  const mesh = new T.InstancedMesh(new T.PlaneGeometry(), new T.MeshStandardMaterial(), 64);
  mesh.setColorAt(0, new T.Color(0xffffff));
  scene.add(parent, mesh);
  frame();
  assert.equal(frame().reusedInstances, 65);
  assert.deepEqual(ranges, [[0, 64]]);
  mesh.instanceMatrix.array[16 * 8 + 12] = 1;
  mesh.instanceColor!.array[3 * 16] = 0.5;
  mesh.setMatrixAt(32, new T.Matrix4().makeScale(0, 0, 0));
  const result = frame();
  assert.equal(result.instances, 64);
  // A copy with another color stays where it is.
  assert.equal(result.reusedInstances, 63);
  assert.equal(submitted.length, 1);
  assert.equal(motion.moving, 1);
  assert.deepEqual(ranges, [[0, 8], [9, 16], [17, 32], [33, 64]]);
  assert.equal(frame().reusedInstances, 64);
  assert.equal(motion.moving, 0);
  // The one that has come to rest is said by the host.
  assert.deepEqual(ranges, [[0, 8], [9, 32], [33, 64]]);
  scene.children.reverse();
  mesh.setMatrixAt(32, new T.Matrix4());
  assert.equal(frame().reusedInstances, 64);
  assert.equal(motion.moving, 0);
  assert.equal(frame().reusedInstances, 65);
  assert.deepEqual(ranges, [[0, 64]]);
  mesh.material.color.g = 0.25;
  assert.equal(frame().reusedInstances, 65);
  // Another surface has other rows, and the ray scene still has the same copies.
  assert.deepEqual(ranges, [[0, 64]]);
  assert.equal(frame(false).reusedInstances, 65);
  assert.equal(frame().reusedInstances, 0);
});

test("group changes invalidate the slot and each material retains its own history", () => {
  const { scene, frame, draws, submitted } = fixture();
  const g = new T.PlaneGeometry();
  g.addGroup(0, 3, 0);
  g.addGroup(3, 3, 1);
  const a = new T.MeshStandardMaterial();
  const b = a.clone();
  const mesh = new T.Mesh(g, [a, b]);
  scene.add(mesh);
  assert.equal(frame().materialGroups, 2);
  assert.equal(frame().reusedInstances, 1);
  b.visible = false;
  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([...submitted[0][10]!], [0, 3, 0]);
  assert.equal(draws.camera.receives(mesh, b), false);
  b.visible = true;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  mesh.material[1] = a.clone();
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  g.groups[1].materialIndex = 0;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  g.groups[0].start = 3;
  assert.equal(frame().reusedInstances, 0);
});

/** Takes what a vertex pass asks of a device. */
function vertexDevice(t: TestContext) {
  const constants = { GPUBufferUsage: { STORAGE: 1, COPY_DST: 2, UNIFORM: 4 }, GPUShaderStage: { COMPUTE: 4 }, GPUTextureUsage: { TEXTURE_BINDING: 4 } };
  const missing = Object.entries(constants).filter(([name]) => !(name in globalThis));
  for (const [name, value] of missing) Object.defineProperty(globalThis, name, { value, configurable: true });
  const shaders: string[] = [];
  const uniforms = new Set<GPUBuffer>();
  const uploads: GPUBuffer[] = [];
  const state = { interrupt: false };
  const device = {
    features: new Set(),
    limits: { maxStorageBufferBindingSize: 1 << 20, maxBufferSize: 1 << 20 },
    queue: {
      writeBuffer(buffer: GPUBuffer) {
        if (!uniforms.has(buffer)) return;
        if (state.interrupt) throw Error("interrupted upload");
        uploads.push(buffer);
      },
      submit() {},
    },
    createCommandEncoder: () => ({
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
      finish: () => ({}),
    }),
    createBuffer: ({ size, usage }: GPUBufferDescriptor) => {
      const buffer = { size, destroy() { uniforms.delete(buffer); } } as GPUBuffer;
      if (usage & GPUBufferUsage.UNIFORM) uniforms.add(buffer);
      return buffer;
    },
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    createShaderModule: ({ code }: GPUShaderModuleDescriptor) => {
      shaders.push(code);
      return {};
    },
  } as unknown as GPUDevice;
  t.after(() => {
    for (const [name] of missing) Reflect.deleteProperty(globalThis, name);
  });
  return { device, shaders, uniforms, uploads, state };
}

function vertexFixture(t: TestContext) {
  const { device, ...rest } = vertexDevice(t);
  const pass = new DeformationPass(
    device,
    {} as T.WebGPURenderer,
    () => ({}) as GPUBuffer,
    () => {
      throw Error("no texture expected");
    }
  );
  t.after(() => pass.dispose());
  return { pass, compute: () => runPasses(device, graph => pass.record(graph)), ...rest };
}

test("vertex bindings refresh per view, retain object callbacks and rebind named inputs", t => {
  const { pass, compute, shaders, uniforms, uploads, state } = vertexFixture(t);
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera();
  const material = new T.MeshStandardNodeMaterial();
  const make = () => {
    const g = new T.PlaneGeometry();
    g.setAttribute("offset", g.getAttribute("normal").clone());
    return new T.Mesh(g, material);
  };
  const a = make(),
    b = make();
  const calls: unknown[] = [];
  type Vertex = Parameters<DeformationPass["add"]>[3];
  const vertex: Vertex = {
    name: "place",
    code: "return vert.p;",
    inputs: { uv: false, normal: false, restPosition: false, restNormal: false, time: false },
    helpers: "",
    perObject: false,
    attributes: [
      { name: "offset", size: 3, instanced: false },
      { name: "uv", size: 2, instanced: false },
    ],
    params(frame) {
      calls.push(frame.object);
      return new Array(32).fill(frame.time);
    },
  };
  const frame = (v: Vertex, t: number, stride = 16) => {
    calls.length = uploads.length = 0;
    pass.begin(scene, camera, t);
    const first = pass.add(a, a.geometry, material, v)!;
    const second = pass.add(b, b.geometry, material, v)!;
    pass.end();
    compute();
    assert.deepEqual([first.stride, second.stride], [stride, stride]);
    return [first.revision, second.revision];
  };
  assert.deepEqual(frame(vertex, 1), [1, 1]);
  assert.deepEqual(calls, [a]);
  assert.equal(uniforms.size, 3); // One shared input block and two sets of draw dimensions.
  assert.equal(uploads.length, 3);
  assert.deepEqual(frame(vertex, 1), [1, 1]);
  assert.deepEqual(calls, [a]);
  assert.equal(uploads.length, 0);
  state.interrupt = true;
  assert.throws(() => frame(vertex, 2), /interrupted upload/);
  state.interrupt = false;
  assert.deepEqual(frame(vertex, 2), [2, 2]);
  assert.equal(uploads.length, 1);
  const shared = uploads[0];
  a.geometry.setAttribute("offset", a.geometry.getAttribute("offset").clone());
  assert.deepEqual(frame(vertex, 2), [3, 2]);
  assert.equal(uploads.length, 0);
  const local = { ...vertex, perObject: true };
  frame(local, 2);
  assert.deepEqual(calls, [a, b]);
  assert.ok(!uniforms.has(shared));
  frame(local, 3);
  assert.deepEqual(calls, [a, b]);
  assert.equal(new Set(uploads).size, 2);
  // Shrink the same program in place, then remove all its named inputs.
  vertex.attributes!.pop();
  frame(vertex, 2, 12);
  assert.match(shaders.at(-1)!, /extra: array<vec4f,1>/);
  delete vertex.attributes;
  frame(vertex, 2, 8);
  assert.doesNotMatch(shaders.at(-1)!, /extra: array/);
  pass.begin(scene, camera, 4);
  pass.end();
  assert.equal(uniforms.size, 0);
});

test("growing placement buffers retains the material view and distinguishes explicit transforms", t => {
  const { pass, compute } = vertexFixture(t);
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const material = new T.MeshStandardNodeMaterial();
  material.positionNode = positionLocal;
  const geometry = new T.PlaneGeometry();
  const bare = new T.Mesh(geometry, material);
  const placed = new T.InstancedMesh(geometry, material, 4);
  const vertex: Parameters<DeformationPass["add"]>[3] = {
    name: "instanceIndex",
    code: "return vert.p;",
    inputs: { uv: false, normal: false, restPosition: false, restNormal: false, time: false },
    helpers: "",
    perObject: false,
    params: () => new Array(32).fill(0),
  };
  const draw = (count: number) => {
    bare.count = placed.count = count;
    pass.begin(scene, camera, 0);
    const a = pass.add(bare, geometry, material, vertex)!;
    const b = pass.add(placed, geometry, material, vertex)!;
    pass.end();
    compute();
    assert.equal(a.instances!.buffer, undefined);
    assert.ok(b.instances!.buffer);
    assert.notEqual(a.program, b.program);
    return { output: a.output, view: pass.material(bare, material, material) };
  };
  const first = draw(2);
  let disposed = 0;
  first.view.addEventListener("dispose", () => disposed++);
  const grown = draw(4);
  assert.notEqual(grown.output, first.output);
  assert.equal(grown.view, first.view);
  assert.equal(disposed, 0);
  pass.begin(scene, camera, 0);
  pass.end();
  assert.equal(disposed, 1);
});

test("single meshes reuse unchanged hit rows via retain() and rewrite on surface edits", () => {
  const { scene, frame, hits } = fixture();
  const material = new T.MeshStandardMaterial({ color: 0x336699, roughness: 0.4 });
  const mesh = new T.Mesh(new T.BoxGeometry(), material);
  scene.add(mesh);
  let adds = 0, retains = 0;
  const origAdd = hits.add.bind(hits);
  const origRetain = hits.retain.bind(hits);
  hits.add = (...args) => { adds++; return origAdd(...args); };
  hits.retain = slot => { retains++; return origRetain(slot); };

  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([adds, retains], [1, 0]);
  adds = retains = 0;
  assert.equal(frame().reusedInstances, 1);
  assert.deepEqual([adds, retains], [0, 1]);
  adds = retains = 0;
  // Unversioned material property change must invalidate sameSurface and write the hit row.
  material.roughness = 0.8;
  assert.equal(frame().reusedInstances, 1);
  assert.deepEqual([adds, retains], [1, 0]);
  adds = retains = 0;
  assert.equal(frame().reusedInstances, 1);
  assert.deepEqual([adds, retains], [0, 1]);
  adds = retains = 0;
  // Moving the mesh must not retain its row.
  mesh.position.x = 2;
  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([adds, retains], [1, 0]);
  adds = retains = 0;
  assert.equal(frame().reusedInstances, 1);
  assert.deepEqual([adds, retains], [0, 1]);
});

test("BounceMaterials.shaderKey is deterministic across instances and tracks coverage slot changes", () => {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const device = { limits: { maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16 } } as GPUDevice;
  const renderer = {
    getRenderTarget: () => null,
    shadowMap: { transmitted: false },
  } as unknown as T.WebGPURenderer;
  const unused = (): never => { throw Error("unexpected GPU allocation"); };
  const make = (visibilityOnly = false, prev?: BounceMaterials) =>
    new BounceMaterials(renderer, device, unused, "hardware", false, visibilityOnly, prev);

  const g = new T.PlaneGeometry();
  const a = new T.MeshStandardNodeMaterial({ alphaTest: 0.5 });
  a.opacityNode = uniform(0.8);
  const b = new T.MeshStandardNodeMaterial({ alphaTest: 0.5 });
  b.opacityNode = float(0.6).mul(uniform(0.5));
  const meshA = new T.Mesh(g, a);
  const meshB = new T.Mesh(g, b);

  const run = (hits: BounceMaterials, list: T.Mesh[], candidates: boolean, ready?: HitShader) => {
    const params = ViewParams.create();
    hits.begin(scene, camera, params, 0);
    if (candidates) hits.ask(traits.candidates);
    for (const m of list) hits.reserve(m.material as T.Material, g, m);
    hits.layout(1 << 20);
    if (ready && !ready.lack(hits.asked)) hits.aim(ready);
    hits.assemble(1, 1);
    return hits.shaderKey;
  };

  const main = make();
  const preview = make(false, main);
  const keyPreview = run(preview, [meshA, meshB], true);
  const keyMain = run(main, [meshA, meshB], true);
  assert.ok(keyMain.length > 0 && keyMain.length < 512);
  assert.equal(keyPreview, keyMain);

  // What is left of the view can keep the shader.
  const { shader } = main;
  assert.equal(run(main, [meshB], true, shader), keyMain);
  assert.equal(main.shader, shader);

  // Changing meshA from masked to opaque changes candidateSurface and must change shaderKey.
  a.alphaTest = 0;
  a.needsUpdate = true;
  const keyChanged = run(main, [meshA, meshB], true);
  assert.notEqual(keyChanged, keyMain);

  // Switching meshA back to masked produces the exact original deterministic key.
  a.alphaTest = 0.5;
  a.needsUpdate = true;
  assert.equal(run(main, [meshA, meshB], true), keyMain);

  // Reflection mode and reflection counters must produce distinct shaderKeys.
  const screenFirst = new BounceMaterials(renderer, device, unused, "screen-first", false, false);
  const counted = new BounceMaterials(renderer, device, unused, "hardware", true, false);
  const keyScreenFirst = run(screenFirst, [meshA, meshB], true);
  const keyCounted = run(counted, [meshA, meshB], true);
  assert.notEqual(keyScreenFirst, keyMain);
  assert.notEqual(keyCounted, keyMain);
  assert.notEqual(keyScreenFirst, keyCounted);

  // Visibility-only without candidates clears shaderKey to empty string.
  const vis = make(true);
  assert.equal(run(vis, [], false), "");
  main.dispose();
  preview.dispose();
  screenFirst.dispose();
  counted.dispose();
  vis.dispose();
});

test("NormalMaterials per-frame cache reuses synced receiver within a frame and refreshes next frame", () => {
  const map = new T.Texture();
  const m = new T.MeshStandardMaterial({ roughness: 0.3, normalMap: map });
  const g = new T.PlaneGeometry();
  const normals = new NormalMaterials();
  normals.begin(surfaceLayout({ guide: true }), { reflectionSurfaces: new Set([m]) }, true);
  const first = normals.get(m, g, false) as T.MeshStandardNodeMaterial;
  assert.equal(first.roughness, 0.3);
  assert.equal(first.normalMap, map);
  // Same frame with cachePerFrame=true reuses synced proxy immediately.
  assert.equal(normals.get(m, g, false), first);
  normals.end();
  // Next frame picks up unversioned edits.
  m.roughness = 0.7;
  normals.begin(surfaceLayout({ guide: true }), { reflectionSurfaces: new Set([m]) }, true);
  const second = normals.get(m, g, false) as T.MeshStandardNodeMaterial;
  assert.equal(second, first);
  assert.equal(second.roughness, 0.7);
  normals.end();
  normals.dispose();
  map.dispose();
  m.dispose();
  g.dispose();
});

test("albedo demand survives cached draws independently of reflection eligibility", () => {
  const { scene, frame, draws, input } = fixture();
  const material = new T.MeshStandardMaterial({ roughness: 1 });
  const mesh = new T.Mesh(new T.BoxGeometry(), material);
  scene.add(mesh);
  input.traceReflections = false;
  frame();
  assert.equal(draws.camera.albedoSurfaces.size, 0);
  input.materialGuides = true;
  assert.equal(frame().reflectionGuide, false);
  assert.ok(draws.camera.albedoSurfaces.has(material));
  material.transparent = true;
  frame();
  assert.equal(draws.camera.albedoSurfaces.size, 0);
  material.transparent = false;
  frame();
  assert.ok(draws.camera.albedoSurfaces.has(material));
  mesh.onBeforeRender = () => {};
  frame();
  assert.equal(draws.camera.albedoSurfaces.size, 0);
  draws.dispose();
  mesh.geometry.dispose();
  material.dispose();
});

test("retained opaque classification cache invalidates immediately on unversioned mesh and material edits", () => {
  const { scene, frame, draws, hits } = fixture();
  const light = new T.DirectionalLight();
  light.castShadow = true;
  scene.add(light);
  const mat = new T.MeshStandardMaterial({ roughness: 0.4, metalness: 0.2 });
  const mesh = new T.Mesh(new T.BoxGeometry(), mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  // Frame 1 populates opaqueCache; Frame 2 hits cache.
  assert.equal(frame().instances, 1);
  assert.equal(draws.camera.receives(mesh, mat), true);
  assert.equal(frame().reusedInstances, 1);

  // Unversioned alphaTest edit must invalidate cache and mark maskedGroups / candidates.
  mat.alphaTest = 0.5;
  const maskedStats = frame();
  assert.equal(maskedStats.maskedGroups, 1);
  assert.ok(hits.needs.has(traits.candidates));
  mat.alphaTest = 0;
  assert.equal(frame().maskedGroups, 0);

  // Unversioned transparent edit must bypass opaque cache.
  mat.transparent = true;
  assert.equal(frame().transparentGroups, 1);
  assert.equal(draws.camera.receives(mesh, mat), false);
  mat.transparent = false;
  assert.equal(frame().transparentGroups, 0);
  assert.equal(draws.camera.receives(mesh, mat), true);

  // Unversioned compositeOnly userData edit must drop the mesh from ray gather.
  mesh.userData.threeRTComposite = true;
  assert.equal(frame().instances, 0);
  mesh.userData.threeRTComposite = false;
  assert.equal(frame().instances, 1);

  // Unversioned roughnessMap toggle must update reflectionSurfaces immediately.
  assert.equal(draws.camera.reflectionSurfaces.has(mat), false);
  mat.roughnessMap = new T.Texture();
  frame();
  assert.equal(draws.camera.reflectionSurfaces.has(mat), true);
  mat.roughnessMap.dispose();
  mat.roughnessMap = null;
  frame();
  assert.equal(draws.camera.reflectionSurfaces.has(mat), false);

  // Unversioned castShadow toggle must update submitted mask.
  mesh.castShadow = false;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);

  draws.dispose();
  mesh.geometry.dispose();
  mat.dispose();
});

test("opaque reuse respects live feature toggles and attribute layouts", () => {
  const { scene, frame, draws, input, submitted } = fixture();
  const mat = new T.MeshStandardMaterial({ roughnessMap: new T.Texture() });
  const mesh = new T.Mesh(new T.BoxGeometry(), mat);
  scene.add(mesh);
  assert.equal(frame().instances, 1);
  assert.equal(frame().reusedInstances, 1);
  assert.ok(draws.camera.reflectionSurfaces.has(mat));
  input.traceReflections = false;
  input.bounce = false;
  assert.equal(frame().instances, 1);
  // The front only, see the next test.
  assert.equal(submitted[0][8], 0x102);
  assert.ok(!draws.camera.reflectionSurfaces.has(mat));
  input.occlusion = false;
  assert.equal(frame().instances, 0);
  mesh.castShadow = true;
  scene.add(Object.assign(new T.DirectionalLight(), { castShadow: true }));
  assert.equal(frame().instances, 1);
  assert.equal(submitted[0][8], 1);
  input.shadows = false;
  assert.equal(frame().instances, 0);
  input.bounce = true;
  assert.equal(frame().instances, 1);

  const pos = mesh.geometry.getAttribute("position");
  pos.itemSize = 2;
  assert.equal(frame().instances, 0);
  pos.itemSize = 3;
  assert.equal(frame().instances, 1);
  mesh.geometry.index!.itemSize = 2;
  assert.equal(frame().instances, 0);
  draws.dispose();
  mat.roughnessMap!.dispose();
  mesh.geometry.dispose();
  mat.dispose();
});

test("only rays for sharp reflections meet an effect that nobody marked", () => {
  const { scene, frame, submitted, input, draws } = fixture(), options: { effects: "marked" | "reflections" | "world" } = input;
  const mat = new T.MeshBasicMaterial({ transparent: true, blending: T.AdditiveBlending });
  const mesh = new T.Mesh(new T.PlaneGeometry(), mat);
  scene.add(mesh);
  /** The bits that rays ask for, or nothing if the mesh is not in their scene. */
  const mask = (effects: typeof options.effects) => {
    options.effects = effects;
    // Another matrix, so that the instance is sent again.
    mesh.position.x++;
    submitted.length = 0;
    const { instances, skippedMeshes } = frame();
    assert.equal(instances + skippedMeshes, 1);
    return submitted[0]?.[8];
  };
  const ALL = 4 | 16, SHARP = 64;
  assert.deepEqual([mask("reflections"), mask("world"), mask("marked")], [SHARP, ALL, undefined]);
  mat.userData.threeRTEffect = true;
  assert.deepEqual([mask("reflections"), mask("world"), mask("marked")], [ALL, ALL, ALL]);
  mesh.userData.threeRTEffect = false;
  assert.deepEqual([mask("reflections"), mask("world"), mask("marked")], [undefined, undefined, undefined]);
  delete mesh.userData.threeRTEffect;
  delete mat.userData.threeRTEffect;
  // Ordinary blending is no effect, and one mask is for the whole mesh.
  mat.blending = T.NormalBlending;
  assert.deepEqual([mask("reflections"), mask("marked")], [ALL, ALL]);
  mesh.geometry.addGroup(0, 3, 0);
  mesh.geometry.addGroup(3, 3, 1);
  (mesh as T.Mesh).material = [mat, new T.MeshBasicMaterial({ transparent: true, blending: T.AdditiveBlending })];
  assert.equal(mask("reflections"), ALL);
  draws.dispose();
  mesh.geometry.dispose();
});

test("sprites with one material join each other, except for those with a setting of their own", t => {
  const { scene, frame, input, draws } = fixture(), options: { effects: "marked" | "reflections" | "world" } = input;
  const material = new T.SpriteMaterial(), sprites = Array.from({ length: 6 }, () => new T.Sprite(material));
  scene.add(...sprites);
  // (The batches are looked at in place of being computed.)
  const { joined } = ParticlePass.prototype;
  let found: number[] = [];
  t.mock.method(ParticlePass.prototype, "joined", function (this: ParticlePass) {
    found = [...joined.call(this)].map(({ batch }) => "reason" in batch ? -1 : batch.count);
    return [];
  });
  /** How many sprites each batch has. */
  const batches = () => {
    assert.equal(frame().skippedMeshes, 0);
    return found.sort();
  };
  options.effects = "reflections";
  assert.deepEqual(batches(), [6]);
  // Whether it is the first one or a later one that says so.
  for (const i of [0, 3]) {
    sprites[i].userData.threeRTEffect = true;
    assert.deepEqual(batches(), [1, 5], `other rays meet sprite ${i}`);
    sprites[i].userData.threeRTEffect = false;
    assert.deepEqual(batches(), [5], `no ray meets sprite ${i}`);
    sprites[i].userData = { threeRTComposite: true };
    assert.deepEqual(batches(), [5], `sprite ${i} is an overlay`);
    sprites[i].userData = {};
  }
  sprites[1].visible = false;
  sprites[2].layers.set(3);
  assert.deepEqual(batches(), [4]);
  sprites[4].material = new T.SpriteMaterial();
  assert.deepEqual(batches(), [1, 3]);
  material.visible = false;
  assert.deepEqual(batches(), [1]);
  options.effects = "marked";
  assert.deepEqual(batches(), []);
  draws.dispose();
});

test("rays that cull are told which side of a mesh is drawn, whenever it changes", () => {
  const { scene, frame, draws, submitted } = fixture();
  const mat = new T.MeshStandardMaterial(), other = new T.MeshStandardMaterial(), mesh = new T.Mesh(new T.BoxGeometry(), mat);
  scene.add(mesh);
  /** What is sent of the mesh after an edit: the bits of the sides, or nothing if it stays as it was. */
  const sides = () => { submitted.length = 0; assert.equal(frame().instances, 1); return submitted.length ? submitted[0][8] >> 8 : undefined; };
  const FRONT = 1, BACK = 3, BOTH = 0;
  assert.equal(sides(), FRONT);
  assert.equal(sides(), undefined);
  mat.side = T.BackSide;
  assert.equal(sides(), BACK);
  assert.equal(sides(), undefined);
  mat.side = T.DoubleSide;
  assert.equal(sides(), BOTH);
  // Light goes through glass from both sides, and a sheet compares its side at each hit.
  mat.side = T.FrontSide;
  assert.equal(sides(), FRONT);
  mat.transparent = true;
  mat.opacity = 0.5;
  assert.equal(sides(), BOTH);
  mat.transparent = false;
  assert.equal(sides(), FRONT);
  const glass = new T.MeshPhysicalMaterial({ transmission: 1 });
  mesh.material = glass;
  assert.equal(sides(), BOTH);
  // The side of the drawn material counts if that of its hits was left at the default.
  mat.userData.threeRTHitMaterial = other;
  mesh.material = mat;
  assert.equal(sides(), FRONT);
  mat.side = T.DoubleSide;
  assert.equal(sides(), BOTH);
  other.side = T.BackSide;
  assert.equal(sides(), BACK);
  // Several materials: one side if they agree. An instance with rows of its own for each part is never turned.
  const several = (...list: T.Side[]) => { (mesh as T.Mesh).material = list.map(side => new T.MeshStandardMaterial({ side })); };
  several(...Array<T.Side>(6).fill(T.FrontSide));
  assert.equal(sides(), FRONT);
  several(T.FrontSide, T.FrontSide, T.DoubleSide, T.FrontSide, T.FrontSide, T.FrontSide);
  assert.equal(sides(), BOTH);
  several(...Array<T.Side>(6).fill(T.BackSide));
  assert.equal(sides(), BOTH);
  // Out of the way of every ray there is no side either.
  mesh.material = other;
  mesh.userData.threeRTTraced = "soon";
  submitted.length = 0;
  frame();
  assert.equal(submitted[0][8], 0);
  draws.dispose();
  mesh.geometry.dispose();
});

test("what only rays meet, and nodes of a hit material, are classified once until an edit", () => {
  const { scene, frame, draws, hits } = fixture();
  const light = Object.assign(new T.DirectionalLight(), { castShadow: true });
  scene.add(light);
  const plan = (o: T.Mesh) => (draws as unknown as { meshes: { plans: { plans: WeakMap<T.Mesh, object> } } }).meshes.plans.plans.get(o);
  const lit = new T.MeshStandardNodeMaterial({ roughness: 0.8 });
  lit.emissiveNode = T.TSL.vec3(1, 0, 0);
  const shell = new T.Mesh(new T.BoxGeometry(), lit);
  shell.castShadow = true;
  shell.userData.threeRTTraced = "only";
  shell.layers.set(5);
  light.shadow.camera.layers.enable(5);
  scene.add(shell);
  assert.equal(frame().instances, 1);
  const first = plan(shell);
  assert.ok(first);
  assert.equal(frame().reusedInstances, 1);
  assert.equal(plan(shell), first);
  assert.equal(draws.camera.receives(shell, lit), false);

  // Every edit is seen, with or without a new version.
  lit.alphaTest = 0.5;
  assert.equal(frame().maskedGroups, 1);
  assert.ok(hits.needs.has(traits.candidates));
  lit.alphaTest = 0;
  assert.equal(frame().maskedGroups, 0);
  lit.castShadowNode = T.TSL.vec4(0.5);
  assert.equal(frame().maskedGroups, 1);
  lit.castShadowNode = null;
  assert.equal(frame().maskedGroups, 0);
  shell.userData.threeRTTraced = false;
  assert.equal(frame().instances, 0);
  shell.userData.threeRTTraced = "only";
  assert.equal(frame().instances, 1);
  // On the camera's layer it is a surface like any other.
  shell.layers.enable(0);
  assert.equal(frame().instances, 1);
  assert.equal(draws.camera.receives(shell, lit), true);
  shell.layers.disable(0);
  assert.equal(frame().instances, 1);
  assert.equal(draws.camera.receives(shell, lit), false);

  // Drawn with one graph and hit with another: both have nodes.
  const shown = new T.MeshStandardNodeMaterial();
  shown.colorNode = T.TSL.vec3(0, 1, 0);
  shown.userData.threeRTHitMaterial = lit;
  const wall = new T.Mesh(new T.BoxGeometry(), shown);
  scene.add(wall);
  assert.equal(frame().instances, 2);
  assert.ok(plan(wall));
  assert.equal(frame().reusedInstances, 2);
  assert.equal(draws.camera.receives(wall, shown), true);
  // A graph that is drawn and hit can ask for the camera once it is compiled. It is looked at each time.
  shown.userData.threeRTHitMaterial = undefined;
  shown.needsUpdate = true;
  frame();
  const before = plan(wall);
  frame();
  assert.equal(plan(wall), before);
  draws.dispose();
  for (const o of [shell, wall]) o.geometry.dispose();
  lit.dispose();
  shown.dispose();
});

test("a mesh and the shadow it casts from elsewhere are two instances, whether the camera draws it or not", t => {
  const { scene, camera, frame, submitted, retained } = fixture(vertexDevice(t).device);
  const lamp = Object.assign(new T.DirectionalLight(), { castShadow: true }), material = new T.MeshStandardNodeMaterial();
  lamp.shadow.camera.layers.enable(5);
  material.castShadowPositionNode = positionLocal.add(2);
  const mesh = Object.assign(new T.Mesh(new T.BoxGeometry(), material), { castShadow: true });
  scene.add(lamp, mesh);
  frame();
  assert.deepEqual(submitted.map(row => row[0]).sort((a, b) => a - b), [mesh.id * 0x100000, mesh.id * 0x100000 + 0xfffff]);
  mesh.layers.set(5);
  mesh.userData.threeRTTraced = "only";
  frame();
  assert.equal(submitted.length + retained.length, 2);
  // Without the mark rays meet only its shadow.
  delete mesh.userData.threeRTTraced;
  frame();
  assert.equal(submitted.length + retained.length, 1);
  camera.layers.enable(5);
  frame();
  assert.equal(submitted.length + retained.length, 2);
});

test("what rays will meet soon is in their scene, out of their way, until it takes its place", () => {
  const { scene, frame, draws, submitted } = fixture();
  const shell = (x: number) => {
    const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial());
    mesh.position.x = x;
    mesh.layers.set(5);
    mesh.userData.threeRTTraced = "only";
    scene.add(mesh);
    return mesh;
  };
  const coarse = shell(0);
  assert.equal(frame().instances, 1);
  const mask = submitted[0][8], fine = shell(1);
  assert.ok(mask);
  submitted.length = 0;
  fine.userData.threeRTTraced = "soon";
  assert.equal(frame().instances, 2);
  assert.deepEqual(submitted.map(row => row[8]), [0]);
  submitted.length = 0;
  // It takes no work while it waits.
  assert.equal(frame().reusedInstances, 2);
  assert.equal(submitted.length, 0);
  // Both change places in one frame.
  fine.userData.threeRTTraced = "only";
  coarse.visible = false;
  assert.equal(frame().instances, 1);
  assert.deepEqual(submitted.map(row => row[8]), [mask]);
  draws.dispose();
  for (const o of [coarse, fine]) { o.geometry.dispose(); o.material.dispose(); }
});

test("the shapes of a group are to rays what meshes are, and only changes are sent", () => {
  const rowsOf = (hits: BounceMaterials) => (hits as unknown as { rows: { data: Float32Array } }).rows.data;
  const lit = new T.MeshStandardNodeMaterial({ roughness: 0.8, vertexColors: true });
  lit.emissiveNode = T.TSL.vec3(T.TSL.uv().x, 0, 0);
  const kinds = [new T.BoxGeometry(), new T.SphereGeometry(1, 12, 8), new T.TorusGeometry()];
  for (const g of kinds) {
    g.deleteAttribute("normal");
    g.setAttribute("color", new T.BufferAttribute(new Float32Array(g.attributes.position.count * 3).fill(0.4), 3));
  }
  const place = (i: number) => new T.Matrix4().makeTranslation(i * 3, 0, 0);
  // The same scene twice: as meshes, and as one group.
  const a = fixture(), b = fixture(), group = new RayGroup(lit), meshes = new Map<RayShape, T.Mesh>();
  group.layers.set(5);
  b.scene.add(group);
  for (const { scene } of [a, b]) {
    const light = Object.assign(new T.DirectionalLight(), { castShadow: true });
    light.shadow.camera.layers.enable(5);
    scene.add(light, new T.Mesh(kinds[0], new T.MeshStandardMaterial()));
  }
  const add = (i: number) => {
    const m = new T.Mesh(kinds[i % 3], lit), shape = group.place(kinds[i % 3], place(i));
    m.matrixAutoUpdate = false;
    m.matrix.copy(shape.matrix);
    m.castShadow = true;
    m.layers.set(5);
    m.userData.threeRTTraced = "soon";
    a.scene.add(m);
    meshes.set(shape, m);
    return shape;
  };
  const meet = (shape: RayShape, met = true) => { shape.met = met; meshes.get(shape)!.userData.threeRTTraced = met ? "only" : "soon"; };
  const remove = (shape: RayShape) => { group.withdraw(shape); a.scene.remove(meshes.get(shape)!); meshes.delete(shape); };
  const same = (sent: number, what: string) => {
    const x = a.frame(), y = b.frame();
    for (const k of ["instances", "triangles", "reusedInstances", "skippedMeshes"] as const) assert.equal(y[k], x[k], what + ": " + k);
    assert.equal(b.submitted.length, sent, what);
    // By where they stand: mask, and the record at their slot.
    const seen = ({ submitted, hits }: typeof a) => submitted.map(r => [r[2], r[8], ...r[9] as number[]].join()).sort();
    assert.deepEqual(seen(b), seen(a), what);
    const table = ({ updates, hits }: typeof a) => {
      const { previous, slots } = updates as unknown as { previous: Uint32Array; slots: Map<number, number> };
      return [...slots.values()].map(s => [...previous.subarray(s * 21 + 8, s * 21 + 21), ...rowsOf(hits).subarray(s * 24, s * 24 + 8)].join()).sort();
    };
    assert.deepEqual(table(b), table(a), what);
  };
  same(1, "an empty group");
  const shapes = Array.from({ length: 7 }, (_, i) => add(i));
  same(7, "they come");
  same(0, "nothing changes");
  shapes.slice(0, 5).forEach(s => meet(s));
  same(5, "met");
  same(0, "nothing changes");
  remove(shapes[1]);
  remove(shapes[6]);
  same(0, "two leave");
  shapes.push(add(8));
  meet(shapes[7]);
  meet(shapes[0], false);
  same(2, "one in the place of another, and one that nothing meets");
  same(0, "nothing changes");
  // A frame that was given up is made again in full.
  a.frame(false);
  b.frame(false);
  same(7, "after a frame that never was");
  lit.color.setRGB(0.2, 0.4, 0.6);
  same(0, "an edit of the material is in the rows alone");
  // All of its records, and none of what left.
  const offsets = group.shapes.map(s => (b.draws as unknown as { shapes: { shapes: WeakMap<RayGroup, { hit: { normal: { offset: number; length: number; geometry: object } } }[]> } }).shapes.shapes.get(group)![s.id].hit.normal);
  group.shapes.forEach((s, i) => { assert.equal(offsets[i].geometry, s.geometry); assert.equal(offsets[i].length, s.geometry.index!.count / 3); });
  for (const s of [...group.shapes]) remove(s);
  same(0, "all leave");
  assert.throws(() => group.place(kinds[0], new T.Matrix4().makeScale(1, 0, 1)), RangeError);

  // What a group cannot have is said once, and leaves the rest of the scene as it is.
  const clear = new RayGroup(new T.MeshStandardMaterial({ transparent: true, opacity: 0.5 })), warn = console.warn;
  let said = 0;
  console.warn = () => { said++; };
  try {
    clear.place(kinds[0], place(0));
    b.scene.add(clear);
    assert.equal(b.frame().instances, 1);
    b.frame();
  } finally { console.warn = warn; }
  assert.equal(said, 1);
  a.draws.dispose();
  b.draws.dispose();
  for (const g of kinds) g.dispose();
  lit.dispose();
});

test("a group with a material that it cannot have leaves nothing behind", t => {
  const box = new T.BoxGeometry(), moved = new T.MeshStandardNodeMaterial(), warn = t.mock.method(console, "warn", () => {});
  moved.castShadowPositionNode = positionLocal.add(2);
  const lamp = Object.assign(new T.DirectionalLight(), { castShadow: true });
  for (const material of [new T.MeshStandardMaterial({ side: T.BackSide, wireframe: true }), new T.MeshStandardMaterial({ side: T.BackSide, alphaTest: 0.5 }), moved]) {
    const { scene, frame, submitted, retained } = fixture(vertexDevice(t).device), group = Object.assign(new RayGroup(material), { castShadow: true });
    group.place(box, new T.Matrix4());
    const mesh = new T.Mesh(box, new T.MeshStandardMaterial());
    scene.add(lamp, group, mesh);
    for (let i = 0; i < 2; i++) {
      assert.equal(frame().instances, 1);
      assert.deepEqual([...submitted.map(row => row[0]), ...retained.map(() => mesh.id * 0x100000)], [mesh.id * 0x100000]);
    }
  }
  assert.equal(warn.mock.callCount(), 3);
});

test("streamed shapes need their buffers for one build, also when frames are given up", () => {
  let asked: StreamedGeometry | undefined;
  const make = () => {
    const box = new T.BoxGeometry(), gone = { n: 0 }, buffers = () => [{ destroy() { gone.n++; } }] as unknown as GPUBuffer[];
    const g = new StreamedGeometry(box.attributes.position as T.BufferAttribute, box.index!, buffers(), to => { asked = to; });
    g.arrive({ buffer: { destroy() {} } as GPUBuffer, normals: 0, corners: 0 });
    return { g, gone, back: () => { asked = undefined; g.returned({ buffer: {} as GPUBuffer, normals: 0, corners: 0 }, buffers); } };
  };
  const lit = new T.MeshStandardMaterial({ vertexColors: true }), a = fixture(), group = new RayGroup(lit), one = make(), two = make();
  group.layers.set(5);
  const light = Object.assign(new T.DirectionalLight(), { castShadow: true });
  light.shadow.camera.layers.enable(5);
  a.scene.add(group, light, new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial()));
  const shape = group.place(one.g, new T.Matrix4()), inScene = () => a.frame().instances - 1;
  a.frame(false);
  for (let k = 0; k < 3; k++) assert.deepEqual([inScene(), one.gone.n], [1, 0], "the commands may still wait");
  inScene();
  assert.equal(one.gone.n, 1);
  // It stays, and can change, with no buffers at all.
  shape.met = true;
  inScene();
  for (let k = 0; k < 4; k++) a.frame(false);
  assert.equal(inScene(), 1);
  assert.equal(a.submitted.length, 2);
  assert.equal(asked, undefined);
  // Another comes, and the first leaves and comes back.
  group.place(two.g, new T.Matrix4());
  assert.equal(inScene(), 2);
  group.withdraw(shape);
  assert.equal(inScene(), 1);
  group.place(one.g, new T.Matrix4());
  assert.equal(inScene(), 1);
  assert.equal(asked, one.g);
  one.back();
  assert.equal(inScene(), 2);
  for (let k = 0; k < 4; k++) inScene();
  assert.deepEqual([one.gone.n, two.gone.n], [2, 1]);
  a.draws.dispose();
});

test("a cached mesh with zero draws leaves the ray scene and can rejoin", () => {
  for (const instanced of [false, true]) {
    const { scene, frame, draws } = fixture();
    const geo = instanced ? new T.InstancedBufferGeometry() : new T.BufferGeometry();
    geo.setAttribute("position", new T.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    const mesh = new T.Mesh(geo, new T.MeshStandardMaterial());
    const setCount = (n: number) => {
      if (geo instanceof T.InstancedBufferGeometry) geo.instanceCount = n;
      else mesh.count = n;
    };
    scene.add(mesh);
    setCount(1);
    assert.equal(frame().instances, 1);
    assert.equal(frame().reusedInstances, 1);
    setCount(0);
    assert.equal(frame().instances, 0);
    assert.equal(draws.camera.receives(mesh, mesh.material), false);
    setCount(1);
    assert.equal(frame().instances, 1);
    draws.dispose();
    geo.dispose();
    mesh.material.dispose();
  }
});

function fixture(gpu?: GPUDevice) {
  const base = gatherer(gpu);
  const { motion, rays, submitted } = base;
  const rowMajorCalls: { key: number; tx: number; ty: number; tz: number }[] = [];
  let failSync = false;
  let track: ReturnType<typeof motion.register> | undefined;
  const register = motion.register.bind(motion);
  motion.register = (...args) => track = register(...args);

  // Minimal faithful mock of Rust RetainedWorld.sync_primitive_transforms_packed.
  let nextId = 1;
  const prims = new Map<number, {
    count: number;
    parent?: T.Matrix4;
    prevWorld: T.Matrix4[];
    hasPrev: boolean[];
    wasMoving: boolean[];
    valid: boolean[];
    localBits: Uint32Array;
    colorBits: Uint32Array;
    hasColor: boolean;
  }>();
  const mWorld = new T.Matrix4();
  const mLocal = new T.Matrix4();
  const mCurr = new T.Matrix4();
  const mInv = new T.Matrix4();
  const mDelta = new T.Matrix4();
  const write3x4 = (dst: Float32Array, off: number, m: T.Matrix4) => {
    const e = m.elements;
    dst[off] = e[0]; dst[off + 1] = e[4]; dst[off + 2] = e[8]; dst[off + 3] = e[12];
    dst[off + 4] = e[1]; dst[off + 5] = e[5]; dst[off + 6] = e[9]; dst[off + 7] = e[13];
    dst[off + 8] = e[2]; dst[off + 9] = e[6]; dst[off + 10] = e[10]; dst[off + 11] = e[14];
  };
  const ident3x4 = (dst: Float32Array, off: number) => {
    dst[off] = 1; dst[off + 1] = 0; dst[off + 2] = 0; dst[off + 3] = 0;
    dst[off + 4] = 0; dst[off + 5] = 1; dst[off + 6] = 0; dst[off + 7] = 0;
    dst[off + 8] = 0; dst[off + 9] = 0; dst[off + 10] = 1; dst[off + 11] = 0;
  };
  /** Copies that someone has written to, of a batch that is called unwritten. The host looks at no others. */
  const told = new Set<string>();
  let beginFrames = 0;
  let removedPrims = 0;
  let nativeLayers = 0;
  const world: NativeWorld = {
    beginFrame: () => ++beginFrames,
    commitFrame() {},
    discardBindings() {},
    bindSlots: () => true,
    rebindSlots: () => false,
    written(id, copies) { for (let i = 0; i < copies.length; i += 2) for (let copy = copies[i]; copy < copies[i + 1]; copy++) told.add(id + "/" + copy); },
    // The slots are never those of the batch alone, so every copy is visited. Tests that want it otherwise say so.
    holds: () => false,
    retainBatch: () => undefined,
    leave: () => assert.fail("not a retained batch"),
    places: false,
    moved: () => assert.fail("not a placed batch"),
    poses: () => false,
    writeMotion: () => assert.fail("no batch is placed"),
    upsertMesh: id => id || nextId++,
    removeMesh: () => {},
    upsertMaterial: id => id || nextId++,
    removeMaterial: () => {},
    upsertPrimitive: (id, _oid, _f, layers, _m, _mesh, _mat, count) => {
      nativeLayers = layers;
      const pid = id || nextId++;
      const cur = prims.get(pid);
      if (!cur) {
        prims.set(pid, {
          count,
          prevWorld: Array.from({ length: count }, () => new T.Matrix4()),
          hasPrev: new Array(count).fill(false),
          wasMoving: new Array(count).fill(false),
          valid: new Array(count).fill(false),
          localBits: new Uint32Array(count * 16),
          colorBits: new Uint32Array(0),
          hasColor: false,
        });
      } else if (cur.count !== count) {
        const keep = Math.min(cur.count, count);
        const nextLocal = new Uint32Array(count * 16);
        nextLocal.set(cur.localBits.subarray(0, keep * 16));
        cur.localBits = nextLocal;
        while (cur.prevWorld.length < count) cur.prevWorld.push(new T.Matrix4());
        cur.prevWorld.length = count;
        while (cur.hasPrev.length < count) cur.hasPrev.push(false);
        cur.hasPrev.length = count;
        while (cur.wasMoving.length < count) cur.wasMoving.push(false);
        cur.wasMoving.length = count;
        while (cur.valid.length < count) cur.valid.push(false);
        cur.valid.length = count;
        if (cur.hasColor) {
          const nextCol = new Uint32Array(count * 3);
          nextCol.set(cur.colorBits.subarray(0, keep * 3));
          cur.colorBits = nextCol;
        }
        cur.count = count;
      }
      return pid;
    },
    removePrimitive: id => {
      if (prims.delete(id)) removedPrims++;
    },
    syncInstanced: (primId, syncFlags, worldMat, localMats, localCols, count, outWords) => {
      if (failSync) return 0xffff_ffff;
      const p = prims.get(primId);
      if (!p || p.count !== count) return 0xffff_ffff;
      const forceAll = (syncFlags & SYNC_FORCE_ALL) !== 0;
      if ((syncFlags & SYNC_RESET_HISTORY) !== 0) {
        p.hasPrev.fill(false);
        p.wasMoving.fill(false);
        p.valid.fill(false);
      }
      const hasCols = (syncFlags & SYNC_HAS_COLORS) !== 0 && !!localCols;
      if (hasCols && p.colorBits.length !== count * 3) p.colorBits = new Uint32Array(count * 3);
      const localU32 = new Uint32Array(localMats.buffer, localMats.byteOffset, count * 16);
      const colU32 = hasCols ? new Uint32Array(localCols!.buffer, localCols!.byteOffset, count * 3) : null;
      const outF32 = new Float32Array(outWords.buffer, outWords.byteOffset, outWords.length);
      if (p.parent && (syncFlags & SYNC_WORLD_UNCHANGED)) mWorld.copy(p.parent);
      else mWorld.fromArray(worldMat);
      const parentChanged = !p.parent?.equals(mWorld);
      const some = (syncFlags & SYNC_UNWRITTEN) !== 0 && !forceAll && !parentChanged && p.hasColor === hasCols;
      if (parentChanged) (p.parent ??= new T.Matrix4()).copy(mWorld);
      let emitted = 0;
      for (let i = 0; i < count; i++) {
        let localChanged = !p.hasPrev[i];
        const looks = !some || told.has(primId + "/" + i) || localChanged;
        for (let k = 0; looks && k < 16; k++) {
          const v = localU32[i * 16 + k];
          if (p.localBits[i * 16 + k] !== v) { p.localBits[i * 16 + k] = v; localChanged = true; }
        }
        let colorChanged = false;
        if (colU32) {
          if (!p.hasColor || !p.hasPrev[i]) colorChanged = true;
          for (let k = 0; looks && k < 3; k++) {
            const v = colU32[i * 3 + k];
            if (p.colorBits[i * 3 + k] !== v) { p.colorBits[i * 3 + k] = v; colorChanged = true; }
          }
        } else if (p.hasColor) colorChanged = true;

        if (!localChanged && !parentChanged) {
          const stopped = p.wasMoving[i];
          if (stopped) p.wasMoving[i] = false;
          if (forceAll || colorChanged || stopped) {
            const off = emitted * WORLD_SYNC_STRIDE;
            outWords[off] = i;
            outWords[off + 1] =
              (p.valid[i] ? DIRTY_VALID : 0) |
              (stopped ? DIRTY_STOPPED : 0) |
              (colorChanged ? DIRTY_COLOR : 0) |
              (forceAll ? DIRTY_TRANSFORM : 0);
            write3x4(outF32, off + 2, p.prevWorld[i]);
            ident3x4(outF32, off + 14);
            emitted++;
          }
          continue;
        }
        mLocal.fromArray(localMats, i * 16);
        mCurr.multiplyMatrices(mWorld, mLocal);
        const det = mCurr.determinant();
        const off = emitted * WORLD_SYNC_STRIDE;
        outWords[off] = i;
        if (Number.isFinite(det) && det !== 0) {
          const moved = p.hasPrev[i] && p.valid[i] && !p.prevWorld[i].equals(mCurr);
          const stopped = !moved && p.wasMoving[i];
          write3x4(outF32, off + 2, mCurr);
          if (moved) {
            mInv.copy(mCurr).invert();
            mDelta.multiplyMatrices(p.prevWorld[i], mInv);
            write3x4(outF32, off + 14, mDelta);
            p.wasMoving[i] = true;
          } else {
            ident3x4(outF32, off + 14);
            p.wasMoving[i] = false;
          }
          outWords[off + 1] =
            DIRTY_VALID | DIRTY_TRANSFORM | (moved ? DIRTY_MOVED : 0) | (stopped ? DIRTY_STOPPED : 0) | (colorChanged ? DIRTY_COLOR : 0);
          p.prevWorld[i].copy(mCurr);
          p.hasPrev[i] = true;
          p.valid[i] = true;
        } else {
          outWords[off + 1] = DIRTY_TRANSFORM | (p.wasMoving[i] ? DIRTY_STOPPED : 0) | (colorChanged ? DIRTY_COLOR : 0);
          p.hasPrev[i] = true;
          p.wasMoving[i] = false;
          p.valid[i] = false;
        }
        emitted++;
      }
      p.hasColor = hasCols;
      told.clear();
      return emitted;
    },
  };
  Object.assign(rays, {
    world,
    addRowMajor(
      key: number,
      pos: GPUBuffer,
      verts: number,
      pv: number,
      idx: GPUBuffer | null,
      ic: number,
      iw: number,
      iv: number,
      mask: number,
      w34: Float32Array,
      off: number,
      sections?: Uint32Array,
      deforming?: boolean
    ) {
      rowMajorCalls.push({ key, tx: w34[off + 3], ty: w34[off + 7], tz: w34[off + 11] });
      submitted.push([key, pos, verts, pv, idx, ic, iw, iv, mask, w34.subarray(off, off + 12), sections, deforming]);
      return base.updates.addRowMajor(key, 1, verts, pv, idx ? 2 : 0, ic, iw, iv, mask, w34, off, sections, deforming);
    },
  });

  return {
    ...base, world, prims, rowMajorCalls,
    get track() { return track!; },
    get beginFrames() { return beginFrames; },
    get removedPrims() { return removedPrims; },
    get nativeLayers() { return nativeLayers; },
    get failSync() { return failSync; },
    set failSync(value: boolean) { failSync = value; },
  };
}

test("retained light batches can exceed the uniform shortlist and preserve sparse ray slots", () => {
  for (const make of [fixture, placingFixture]) {
    const { scene, frame, input } = make();
    const data = ViewParams.create();
    const feedback = new EmitterFeedback();
    const emitters = new ReflectionEmitters(data, feedback);
    Object.assign(input, { emitters });
    const mesh = new T.InstancedMesh(new T.PlaneGeometry(),
      new T.MeshBasicMaterial({ color: new T.Color(8, 5, 3) }), 64);
    const matrix = new T.Matrix4();
    for (let i = 0; i < 64; i++) mesh.setMatrixAt(i, matrix.makeTranslation(i, 0, 0));
    scene.add(mesh);
    frame();
    const pose = (i: number) => feedback.retained(i, mesh.id, i)?.elements[12];
    assert.equal(data.emitterCount, emitterCapacity);
    assert.equal(pose(63), 63);
    assert.equal(frame().reusedInstances, 64);
    assert.equal(pose(63), 63);
    mesh.setMatrixAt(32, matrix.makeScale(0, 0, 0));
    mesh.setMatrixAt(53, matrix.makeTranslation(85, 0, 0));
    assert.equal(frame().instances, 63);
    assert.equal(pose(32), undefined);
    assert.equal(pose(53), 85);
    mesh.position.x = 2;
    frame();
    assert.equal(pose(53), 87);
    mesh.count = 18;
    frame();
    assert.equal(pose(53), undefined);
    assert.equal(pose(17), 19);
  }
});

test("a custom instance pose is evaluated once for the ray and its direction proposal", () => {
  const { scene, frame, input } = fixture();
  const data = ViewParams.create();
  Object.assign(input, { emitters: new ReflectionEmitters(data) });
  const mesh = new T.InstancedMesh(new T.PlaneGeometry(),
    new T.MeshBasicMaterial({ color: new T.Color(3, 2, 1) }), 1);
  let reads = 0;
  mesh.getMatrixAt = (_, target) => target.makeTranslation(++reads, 0, 0);
  mesh.frustumCulled = false;
  scene.add(mesh);
  frame();
  assert.equal(reads, 1);
  assert.equal(data.emitterBounds[0], 1);
});

test("native RetainedWorld instanced sync streams dirty deltas, retains runs, handles colors/singulars, and falls back on error", () => {
  const f = fixture();
  const { scene, frame, draws, motion, rays, submitted, retained, ranges, rowMajorCalls, prims, world } = f;
  const inst = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), 4);
  const m = new T.Matrix4();
  const col = new T.Color();
  for (let i = 0; i < 4; i++) {
    inst.setMatrixAt(i, m.makeTranslation(i * 2, 0, 0));
    inst.setColorAt(i, col.setRGB(1, 0.5, 0.25));
  }
  scene.add(inst);

  // Frame 1: initial sync submits all 4 instances via addRowMajor.
  rowMajorCalls.length = 0;
  let s = frame();
  assert.equal(f.beginFrames, 1);
  assert.equal(rowMajorCalls.length, 4);
  assert.equal(s.instances, 4);
  assert.equal(s.reusedInstances, 0);
  assert.equal(motion.moving, 0);

  // Frame 2: steady frame uses a single retainRange(0, 4) with zero addRowMajor calls.
  rowMajorCalls.length = 0;
  s = frame();
  assert.equal(rowMajorCalls.length, 0);
  assert.equal(s.reusedInstances, 4);
  assert.deepEqual(ranges, [[0, 4]]);

  // Frame 3: move instance 1, recolor instance 2 (no transform change), make instance 3 singular.
  inst.setMatrixAt(1, m.makeTranslation(12, 0, 0));
  inst.setColorAt(2, col.setRGB(0.2, 0.8, 0.4));
  inst.setMatrixAt(3, m.makeScale(0, 0, 0));
  rowMajorCalls.length = 0;
  s = frame();
  assert.equal(rowMajorCalls.length, 1);
  assert.equal(rowMajorCalls[0].tx, 12);
  assert.equal(s.instances, 3); // instance 3 skipped as singular
  assert.equal(s.reusedInstances, 2); // instance 0 + color-only instance 2 retained in TLAS
  assert.equal(motion.moving, 1);

  // Frame 4: nothing changes -> instance 1 stops moving (identity reset without addRowMajor).
  rowMajorCalls.length = 0;
  s = frame();
  assert.equal(rowMajorCalls.length, 0);
  assert.equal(s.instances, 3);
  assert.equal(s.reusedInstances, 3);
  assert.equal(motion.moving, 0);

  // Frame 5: without an answer from the native side every copy is sent again.
  f.failSync = true;
  rowMajorCalls.length = 0;
  s = frame();
  assert.equal(rowMajorCalls.length, 0);
  assert.equal(s.instances, 3);
  assert.equal(submitted.length, 3);

  // A fallback frame can move an instance away and then back to the
  // last native pose. The native snapshot no longer describes the TLAS.
  inst.setMatrixAt(1, m.makeTranslation(45, 0, 0));
  assert.equal(frame().instances, 3);
  inst.setMatrixAt(1, m.makeTranslation(12, 0, 0));
  f.failSync = false;
  rowMajorCalls.length = 0;
  assert.equal(frame().instances, 3);
  assert.equal(rowMajorCalls[1]?.tx, 12);
  assert.equal(frame().reusedInstances, 3);
  assert.ok(retained.every(slot => slot >= 0));

  // A native resize can outgrow both of the old TS shadow arrays.
  inst.instanceMatrix = new T.InstancedBufferAttribute(new Float32Array(8 * 16), 16);
  inst.instanceColor = new T.InstancedBufferAttribute(new Float32Array(8 * 3), 3);
  inst.count = 8;
  for (let i = 0; i < 8; i++) {
    inst.setMatrixAt(i, m.makeTranslation(i, 0, 0));
    inst.setColorAt(i, col.setRGB(1, 0.5, 0.25));
  }
  assert.equal(frame().instances, 8);
  f.failSync = true;
  assert.equal(frame().instances, 8);

  // The parent keeps its precision.
  f.failSync = false;
  rowMajorCalls.length = 0;
  inst.position.x = 1_000_000.025;
  inst.setMatrixAt(0, m.makeTranslation(-1_000_000, 0, 0));
  assert.equal(frame().instances, 8);
  assert.equal(rowMajorCalls.length, 8);
  assert.equal(rowMajorCalls[0].tx, Math.fround(0.025));
  assert.equal(frame().reusedInstances, 8);

  inst.layers.enable(2);
  assert.equal(frame().reusedInstances, 8);
  assert.equal(f.nativeLayers, inst.layers.mask);

  // A new owner has no previous transform, even when the input attributes match.
  inst.instanceColor = null;
  frame();
  frame();
  const previousId = f.track.instances[0].id;
  inst.setMatrixAt(0, m.makeTranslation(3, 0, 0));
  const beforeSwap = f.removedPrims;
  Object.assign(rays, { world: { ...world } });
  assert.equal(frame().reusedInstances, 0);
  assert.notEqual(f.track.instances[0].id, previousId);
  assert.equal(motion.moving, 0);
  assert.equal(f.removedPrims, beforeSwap + 1);
  assert.equal(prims.size, 1);
  draws.dispose();
  assert.equal(f.removedPrims, beforeSwap + 2);
  assert.equal(prims.size, 0);
  inst.geometry.dispose();
  (inst.material as T.Material).dispose();
});

test("instanced material rebinds preserve motion for each surviving group", () => {
  const f = fixture(), { motion, scene, frame } = f;
  const geometry = new T.PlaneGeometry();
  geometry.addGroup(0, 3, 0);
  geometry.addGroup(3, 3, 1);
  const a = new T.MeshStandardMaterial(), b = a.clone();
  const mesh = new T.InstancedMesh(geometry, [a, b], 1);
  scene.add(mesh);
  const rows: Float32Array[] = [];
  const write = motion.rows.set.bind(motion.rows);
  motion.rows.set = (slot, row) => {
    rows[slot] = row.slice();
    write(slot, row);
  };
  const step = (x: number) => {
    mesh.setMatrixAt(0, new T.Matrix4().makeTranslation(x, 0, 0));
    frame();
    return mesh.material.map(m => rows[motion.prepassOffset(mesh, m)]);
  };
  const [firstA, firstB] = step(0);
  mesh.material = [a, b];
  const [sameA, sameB] = step(1);
  assert.deepEqual([sameA[3], sameB[3], motion.moving], [-1, -1, 2]);
  assert.deepEqual([sameA[12], sameB[12]], [firstA[12], firstB[12]]);

  b.needsUpdate = true;
  const [keptA, newB] = step(2);
  assert.deepEqual([keptA[3], newB[3], motion.moving], [-1, 0, 1]);
  assert.equal(keptA[12], firstA[12]);
  assert.notEqual(newB[12], firstB[12]);

  mesh.material[0] = a.clone();
  const [newA, keptB] = step(3);
  assert.deepEqual([newA[3], keptB[3], motion.moving], [0, -1, 1]);
  assert.notEqual(newA[12], firstA[12]);
  assert.equal(keptB[12], newB[12]);

  // Reallocating a buffer preserves geometry. Editing its vertices does not.
  const positions = geometry.getAttribute("position");
  f.buffers.delete(positions);
  const [sameGeometryA, sameGeometryB] = step(4);
  assert.deepEqual([sameGeometryA[3], sameGeometryB[3], motion.moving], [-1, -1, 2]);
  positions.needsUpdate = true;
  const [changedA, changedB] = step(5);
  assert.deepEqual([changedA[3], changedB[3], motion.moving], [0, 0, 0]);
  assert.notEqual(changedA[12], sameGeometryA[12]);
  assert.notEqual(changedB[12], sameGeometryB[12]);
  assert.equal(f.rowMajorCalls.length, 6);
});

test("only the most recent successful gather owns native handles, even for live JS objects", () => {
  const f = fixture();
  const inst = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), 3);
  f.scene.add(inst);
  assert.equal(f.frame().instances, 3);
  assert.equal(f.prims.size, 1);
  const id = [...f.prims.keys()][0];
  inst.visible = false;
  assert.equal(f.frame(false).instances, 0);
  assert.ok(f.prims.has(id), "abandoned hide must not release the committed primitive");
  assert.equal(f.frame().instances, 0);
  assert.equal(f.prims.size, 0);
  inst.visible = true;
  assert.equal(f.frame().reusedInstances, 0);
  assert.ok(!f.prims.has(id));
  assert.equal(f.frame().reusedInstances, 3);
  inst.count = 0;
  assert.equal(f.frame().instances, 0);
  assert.equal(f.prims.size, 0);
  inst.count = 2;
  assert.equal(f.frame().instances, 2);
  f.failSync = true;
  assert.equal(f.frame().instances, 2);
  assert.equal(f.prims.size, 0);
  f.failSync = false;
  assert.equal(f.frame().reusedInstances, 0);
  f.scene.remove(inst);
  f.frame();
  assert.equal(f.prims.size, 0);
  f.draws.dispose();
  inst.geometry.dispose();
  (inst.material as T.Material).dispose();
});

test("a failed gather or a different camera cannot seed motion from an unseen pose", () => {
  const f = fixture();
  const inst = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), 2);
  const other = new T.PerspectiveCamera();
  f.scene.add(inst);
  f.frame();
  const m = new T.Matrix4();
  inst.setMatrixAt(0, m.makeTranslation(2, 0, 0));
  f.frame(false);
  const abandoned = f.track.instances[0].id;
  inst.setMatrixAt(0, m.makeTranslation(4, 0, 0));
  assert.equal(f.frame().reusedInstances, 0);
  assert.equal(f.motion.moving, 0);
  assert.notEqual(f.track.instances[0].id, abandoned);
  const recovered = f.track.instances[0].id;
  inst.setMatrixAt(0, m.makeTranslation(9, 0, 0));
  f.frame(true, other);
  assert.equal(f.motion.moving, 0);
  assert.notEqual(f.track.instances[0].id, recovered);
  assert.equal(f.frame(true, other).reusedInstances, 2);
  inst.layers.set(3);
  other.layers.set(3);
  assert.equal(f.frame().instances, 0);
  assert.equal(f.prims.size, 0);
  assert.equal(f.frame(true, other).instances, 2);
  assert.equal(f.motion.moving, 0);
  f.draws.dispose();
  inst.geometry.dispose();
  (inst.material as T.Material).dispose();
});

test("only successful builds publish stable TLAS slots, with no transfer on transform-only edits", () => {
  const f = fixture();
  const inst = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), 4);
  const other = new T.Mesh(inst.geometry, inst.material);
  const published: number[][] = [];
  let commits = 0, rejects = false;
  f.world.commitFrame = () => { commits++; };
  f.world.bindSlots = (id, slots, count) => {
    assert.ok(f.prims.has(id));
    published.push([...slots.subarray(0, count)]);
    return true;
  };
  f.world.holds = () => true;
  f.rays.build = () => f.updates.build(() => {
    if (rejects) throw Error("rejected build");
    return built;
  });
  f.scene.add(inst);
  f.frame();
  assert.deepEqual(published, [[0, 1, 2, 3]]);
  const m = new T.Matrix4();
  inst.setMatrixAt(0, m.makeTranslation(2, 0, 0));
  f.frame();
  f.frame();
  assert.equal(commits, 3);
  assert.equal(published.length, 1);

  inst.count = 2;
  rejects = true;
  assert.throws(() => f.frame(), /rejected build/);
  f.draws.abort();
  assert.equal(commits, 3);
  assert.equal(published.length, 1);
  rejects = false;
  f.frame();
  assert.deepEqual(published.at(-1), [0, 1]);
  f.scene.add(other);
  f.frame(); // the scalar mesh takes one of the released tail slots
  inst.count = 4;
  f.frame();
  assert.deepEqual(published.at(-1), [0, 1, 2, 4]);
  inst.setMatrixAt(1, m.makeScale(0, 0, 0));
  f.frame();
  assert.deepEqual(published.at(-1), [0, -1, 2, 4]);
  inst.setMatrixAt(1, m.identity());
  f.frame();
  assert.deepEqual(published.at(-1), [0, 1, 2, 4]);

  rejects = true;
  f.scene.clear();
  const before = commits;
  assert.throws(() => f.frame(), /rejected build/);
  f.draws.abort();
  assert.equal(commits, before);
  assert.equal(f.prims.size, 1);
  rejects = false;
  assert.equal(f.frame().instances, 0);
  assert.equal(commits, before + 1);
  assert.equal(f.prims.size, 0);
  f.draws.dispose();
  inst.geometry.dispose();
  (inst.material as T.Material).dispose();
});

test("aborted additions and rejected native handles leave no orphaned registrations", () => {
  const f = fixture();
  const inst = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), 2);
  f.scene.add(inst);
  let meshes = 0, materials = 0;
  const { upsertMesh, upsertMaterial, upsertPrimitive } = f.world;
  f.world.upsertMesh = (...args) => { if (!args[0]) meshes++; return upsertMesh(...args); };
  f.world.upsertMaterial = (...args) => { if (!args[0]) materials++; return upsertMaterial(...args); };
  f.world.removeMesh = () => { meshes--; };
  f.world.removeMaterial = () => { materials--; };
  const counts = () => [meshes, materials, f.prims.size];
  f.frame(false);
  assert.deepEqual(counts(), [1, 1, 1]);
  f.draws.abort();
  f.draws.abort();
  assert.deepEqual(counts(), [0, 0, 0]);
  f.frame();
  inst.layers.enable(3);
  f.world.upsertPrimitive = () => 0;
  assert.equal(f.frame().instances, 2);
  assert.deepEqual(counts(), [0, 0, 0]);
  f.world.upsertPrimitive = upsertPrimitive;
  f.world.bindSlots = () => false;
  assert.equal(f.frame().instances, 2);
  assert.deepEqual(counts(), [0, 0, 0]);
  f.world.bindSlots = () => true;
  inst.position.x++;
  assert.equal(f.frame().reusedInstances, 0);
  assert.equal(f.motion.moving, 0);
  assert.equal(f.frame().reusedInstances, 2);
  assert.deepEqual(counts(), [1, 1, 1]);
  f.draws.dispose();
  assert.deepEqual(counts(), [0, 0, 0]);
  inst.geometry.dispose();
  (inst.material as T.Material).dispose();
});

test("a failed rebind cannot publish removals for live slots or a partial delta", () => {
  const f = fixture();
  const a = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), 3);
  const b = new T.InstancedMesh(a.geometry, a.material, 2);
  f.scene.add(a, b);
  const bindings = new Map<number, number[]>();
  const retired: number[] = [];
  const remove = f.world.removePrimitive;
  let reject = false, discards = 0;
  f.world.bindSlots = (id, slots, count) => {
    if (reject && count === 1) return false;
    bindings.set(id, [...slots.subarray(0, count)]);
    return true;
  };
  f.world.discardBindings = () => {
    discards++;
    bindings.clear();
  };
  f.world.removePrimitive = id => {
    retired.push(...(bindings.get(id) ?? []));
    bindings.delete(id);
    remove(id);
  };

  assert.equal(f.frame().instances, 5);
  assert.deepEqual([...bindings.values()], [[0, 1, 2], [3, 4]]);
  // The first batch has already rebound when the second fails. The
  // surviving copy at slot 3 is still in the successfully built TLAS.
  a.count = 2;
  b.count = 1;
  reject = true;
  assert.equal(f.frame().instances, 3);
  assert.deepEqual(retired, []);
  assert.equal(discards, 1);
  assert.equal(bindings.size, 0);
  assert.equal(f.prims.size, 1);
  reject = false;
  assert.equal(f.frame().reusedInstances, 0);
  assert.equal(f.updates.changes, 0, "the live TLAS already contains both batches");
  assert.deepEqual([...bindings.values()], [[0, 1], [3]]);
  assert.equal(f.frame().reusedInstances, 3);
  assert.equal(discards, 1);
  f.draws.dispose();
  a.geometry.dispose();
  (a.material as T.Material).dispose();
});

test("stable native batches skip per-copy ray packets while preserving hit and motion history", () => {
  const f = fixture();
  const { world, updates, direct, frame, rays } = f;
  const mesh = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), 4);
  mesh.setColorAt(1, new T.Color(1, 1, 1));
  f.scene.add(mesh);
  const sync = world.syncInstanced;
  let moved = 0, packets = 0;
  world.syncInstanced = (...args) => {
    const count = sync(...args);
    if (!(args[1] & SYNC_RAY_BATCH) || count === 0xffff_ffff) return count;
    moved = 0;
    for (let i = 0; i < count; i++) {
      if (args[6][i * WORLD_SYNC_STRIDE + 1] & DIRTY_TRANSFORM) moved++;
    }
    return count | RAY_BATCH_READY | (moved ? RAY_BATCH_MOVED : 0);
  };
  world.bindSlots = (id, slots, count) => updates.bindBatch(id, slots, count);
  world.holds = (id, slots) => updates.holds(id, slots);
  world.retainBatch = (id, slots, changed) => {
    const highest = updates.retainBatch(id, slots, changed);
    assert.notEqual(highest, undefined);
    direct.live += mesh.count;
    direct.changed += moved;
    return highest;
  };
  rays.build = () => updates.build((_, words, sections, ids) => {
    if (!ids) return built;
    assert.equal(ids.length, 1);
    assert.ok(f.prims.has(ids[0]));
    assert.equal(words, 0);
    assert.equal(sections, undefined);
    packets++;
    return [0, 0, mesh.count, 0, moved];
  });

  assert.equal(frame().instances, 4);
  f.rowMajorCalls.length = 0;
  mesh.setMatrixAt(2, new T.Matrix4().makeTranslation(8, 0, 0));
  mesh.setColorAt(1, new T.Color(1, 0, 0));
  assert.equal(frame().reusedInstances, 3);
  assert.equal(f.motion.moving, 1);
  assert.equal(updates.changes, 1);
  assert.equal(f.rowMajorCalls.length, 0);
  assert.deepEqual(f.retained, []);
  assert.equal(frame().reusedInstances, 4);
  assert.equal(f.motion.moving, 0);
  assert.equal(updates.changes, 0);
  mesh.setColorAt(1, new T.Color(0, 0, 1));
  assert.equal(frame().reusedInstances, 4);
  assert.equal(packets, 1);
  assert.equal(direct.live, 4);

  mesh.count = 3;
  assert.equal(frame().instances, 3);
  assert.equal(direct.live, 0);
  assert.equal(frame().reusedInstances, 3);
  assert.equal(direct.live, 3);
  f.failSync = true;
  mesh.setMatrixAt(2, new T.Matrix4());
  assert.equal(frame().instances, 3);
  assert.equal(direct.live, 0);
  assert.ok(updates.changes > 0);
});

const still = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);

/** The motion and the movers as the GPU has them after an upload. */
function onGpu(f: ReturnType<typeof fixture>) {
  const memory = new Map<GPUBuffer, Float32Array>();
  const device = {
    limits: { maxStorageBufferBindingSize: 1 << 27 },
    createBuffer({ size }: GPUBufferDescriptor) {
      const buffer = { size, destroy() {} } as GPUBuffer;
      memory.set(buffer, new Float32Array(size / 4));
      return buffer;
    },
    queue: {
      writeBuffer(buffer: GPUBuffer, offset: number, data: Float32Array, start: number, length: number) {
        memory.get(buffer)!.set(data.subarray(start, start + length), offset / 4);
      },
    },
  } as unknown as GPUDevice;
  return {
    memory,
    read() {
      const { motion } = f;
      motion.upload(device, true);
      const [rows, movers] = [motion.rows, motion.movers].map(all => Array.from(memory.get(all.buffer!)!.subarray(0, all.bytes / 4)));
      // A row without motion says what no row says.
      const moving = movers.map(row => row && rows.slice(16 * row - 16, 16 * row - 4).some((v, i) => v !== +(i % 5 === 0)) ? row : 0);
      while (moving.at(-1) === 0) moving.pop();
      return { rows, moving };
    },
  };
}

/** Lets the host place every batch whose slots are bound, as webgpu/src/world/placed.rs does. */
function placing(f: ReturnType<typeof fixture>, memory: Map<GPUBuffer, Float32Array>) {
  const { world, updates, direct } = f, seen = { placed: 0, rebound: 0, lost: false };
  const bound = new Map<number, Int32Array>(), batches = new Map<number, { moved: number; steps: Map<number, Float32Array | undefined> }>();
  const { syncInstanced: sync, beginFrame: begin } = world;
  Object.assign(world, {
    places: true,
    beginFrame() { batches.clear(); return begin(); },
    bindSlots(id: number, slots: Int32Array, count: number) {
      bound.set(id, slots.slice(0, count));
      return updates.bindBatch(id, slots, count);
    },
    rebindSlots(id: number, slots: Int32Array, copies: readonly number[]) {
      for (const copy of copies) bound.get(id)![copy] = slots[copy];
      seen.rebound++;
      return updates.rebindBatch(id, slots, copies);
    },
    holds: (id: number, slots: Int32Array) => !seen.lost && updates.holds(id, slots),
    retainBatch(id: number, slots: Int32Array, moved: boolean) {
      direct.live += bound.get(id)!.filter(slot => slot >= 0).length;
      direct.changed += batches.get(id)!.moved;
      return updates.retainBatch(id, slots, moved);
    },
    leave(slot: number) { direct.live--; updates.leave(slot); },
    moved(id: number, balls: Float32Array, regions: Float64Array) {
      assert.ok(balls.length % 4 === 0 && balls[3] > 0);
      const { moved } = batches.get(id)!;
      if (moved) {
        regions.set([1, 2, 3, 4], 1 + 4 * regions[0]);
        regions[0] = ~(regions[0] + 1);
      }
      return moved;
    },
    poses(id: number, out: Float32Array) {
      const { prevWorld, valid } = f.prims.get(id)!;
      for (const [i, last] of prevWorld.entries()) if (valid[i]) last.toArray(out, 16 * i);
      return true;
    },
    writeMotion(movement: GPUBuffer, movers: GPUBuffer | undefined, pairs: Uint32Array, length: number) {
      const met = new Set<number>();
      for (let k = 0; k < length; k += 2) {
        const [id, first] = pairs.subarray(k, k + 2), slots = bound.get(id)!;
        for (const [i, step] of batches.get(id)!.steps) {
          memory.get(movement)!.set(step ?? still, 16 * (first + i));
          if (movers && !met.has(id)) memory.get(movers)![slots[i]] = step ? first + i + 1 : 0;
        }
        met.add(id);
      }
    },
    syncInstanced(...args: Parameters<NativeWorld["syncInstanced"]>) {
      const [id, flags, parent, local, colors, count, out] = args, floats = new Float32Array(out.buffer);
      if (!(flags & SYNC_PLACE)) return sync(...args);
      assert.ok(!(flags & (SYNC_RAY_BATCH | SYNC_RESET_HISTORY)));
      const n = sync(id, flags & ~(SYNC_PLACE | SYNC_POSES | SYNC_FORCE_ALL | (flags & SYNC_FORCE_ALL && SYNC_UNWRITTEN)), parent, local, colors, count, out);
      if (n === 0xffff_ffff) return n;
      const { valid, prevWorld } = f.prims.get(id)!, slots = bound.get(id)!, told = new Map<number, [number, Float32Array]>();
      for (let at = 0; at < n * WORLD_SYNC_STRIDE; at += WORLD_SYNC_STRIDE) told.set(out[at], [out[at + 1], floats.slice(at + 14, at + 26)]);
      const steps = new Map<number, Float32Array | undefined>();
      let moved = 0, entries = 0;
      for (let i = 0; i < count; i++) {
        const [flag, step] = told.get(i) ?? [0, still], lived = slots[i] >= 0, moves = lived && valid[i] && !!(flag & DIRTY_MOVED);
        if (moves) { steps.set(i, step); moved++; }
        else if (lived && valid[i] && flag & DIRTY_STOPPED) steps.set(i, undefined);
        // A copy that comes without a size is said as well.
        const comes = valid[i] && !lived, goes = !valid[i] && (lived || i >= slots.length);
        if (!comes && !goes && !(valid[i] && (flag & DIRTY_COLOR || flags & SYNC_FORCE_ALL || moves && flags & SYNC_POSES))) continue;
        const at = WORLD_SYNC_STRIDE * entries++, e = prevWorld[i].elements;
        out[at] = i;
        out[at + 1] = (valid[i] ? DIRTY_VALID : 0) | flag & DIRTY_COLOR | (comes ? DIRTY_TRANSFORM : 0);
        for (let k = 0; k < 12; k++) floats[at + 2 + k] = e[4 * (k % 4) + Math.floor(k / 4)];
        floats.set(still, at + 14);
      }
      batches.set(id, { moved, steps });
      seen.placed++;
      return entries | RAY_BATCH_READY | RAY_BATCH_PLACED | (moved ? RAY_BATCH_MOVED : 0) | (steps.size > moved ? RAY_BATCH_STOPPED : 0);
    },
  });
  return seen;
}

/** The host places the copies, and nobody looks at what the GPU writes. */
function placingFixture() {
  const f = fixture();
  return Object.assign(f, { placing: placing(f, new Map()) });
}

test("a cloud of points that has rested is followed when it moves again", () => {
  const f = fixture();
  placing(f, onGpu(f).memory);
  const cloud = new T.Points(new T.BufferGeometry(), new T.PointsMaterial({ vertexColors: true }));
  for (const name of ["position", "color"]) cloud.geometry.setAttribute(name, new T.Float32BufferAttribute(new Float32Array(3 * 1025), 3));
  cloud.userData.threeRTEffect = { diameter: 1, batch: false };
  f.scene.add(cloud);
  let unwritten: boolean | undefined;
  const { syncInstanced: sync } = f.world;
  f.world.syncInstanced = (...args) => {
    if (args[5] === 1025) unwritten = (args[1] & SYNC_UNWRITTEN) !== 0;
    return sync(...args);
  };
  const next = () => { unwritten = undefined; f.frame(); return unwritten; };
  for (let i = 0; i < 4; i++) next();
  cloud.position.x = 3;
  cloud.updateMatrixWorld();
  assert.equal(next(), false);
  for (let i = 0; i < 4; i++) next();
  cloud.geometry.attributes.color.setX(7, 1);
  assert.equal(next(), false);
  f.draws.dispose();
  cloud.geometry.dispose();
  cloud.material.dispose();
});

test("copies are compared when the camera can have other ones than in the last frame", () => {
  for (const places of [true, false]) {
    const f = fixture(), { memory } = onGpu(f), place = new T.Matrix4();
    if (places) placing(f, memory);
    const make = (room: number) => {
      const mesh = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), room);
      mesh.count = 4;
      f.scene.add(mesh);
      return mesh;
    };
    const few = make(1024), many = make(1025), quiet = new Set<number>(), told: number[] = [];
    const { syncInstanced: sync, written } = f.world;
    f.world.written = (id, copies) => { told.push(...copies); written(id, copies); };
    f.world.syncInstanced = (...args) => {
      if (args[1] & SYNC_UNWRITTEN) quiet.add(args[3].length / 16);
      return sync(...args);
    };
    const next = () => {
      quiet.clear();
      told.length = 0;
      f.frame();
      // Those of a few copies are uniforms, which three.js sends for every draw.
      assert.ok(!quiet.has(1024));
      return quiet.has(1025);
    };
    assert.equal(next(), false);
    assert.equal(next(), true);
    // The camera never gets this.
    many.setMatrixAt(2, place.makeTranslation(8, 0, 0));
    assert.equal(next(), true);
    many.instanceMatrix.needsUpdate = true;
    assert.equal(next(), false);
    assert.equal(next(), true);
    many.setColorAt(1, new T.Color(1, 0, 0));
    assert.equal(next(), false);
    assert.equal(next(), true);
    many.instanceColor!.needsUpdate = true;
    assert.equal(next(), false);
    assert.equal(next(), true);
    // Three.js reads a new attribute when it first draws it, with all that was written until then.
    f.uploads.set(many.instanceMatrix, null);
    assert.equal(next(), false);
    assert.equal(next(), true);
    const matrices = many.instanceMatrix, colors = many.instanceColor!, draw = () => {
      for (const a of [matrices, colors]) { f.uploads.set(a, a.version); a.clearUpdateRanges(); }
    };
    draw();
    assert.equal(next(), false);
    assert.equal(next(), true);
    // Ranges say where someone has written.
    const write = (a: T.InstancedBufferAttribute, start: number, count: number) => { a.addUpdateRange(start, count); a.needsUpdate = true; };
    write(matrices, 44, 9);
    write(matrices, 0, 1);
    write(colors, 6, 3);
    assert.equal(next(), true);
    assert.deepEqual(told, [2, 4, 0, 1, 2, 3]);
    assert.equal(next(), true);
    assert.deepEqual(told, []);
    // They stay until three.js has sent them, and what it has sent since the last look is not among those that are left.
    write(matrices, 16, 16);
    assert.equal(next(), true);
    assert.deepEqual(told, [2, 4, 0, 1, 1, 2]);
    draw();
    write(matrices, 0, 16);
    assert.equal(next(), true);
    assert.deepEqual(told, [0, 1]);
    write(matrices, 16, 16);
    draw();
    write(matrices, 48, 1000);
    assert.equal(next(), false);
    assert.deepEqual(told, []);
    draw();
    assert.equal(next(), true);
    many.instanceMatrix.setUsage(T.DynamicDrawUsage);
    assert.equal(next(), false);
    assert.equal(next(), false);
    f.draws.dispose();
    for (const mesh of [few, many]) {
      mesh.geometry.dispose();
      (mesh.material as T.Material).dispose();
    }
  }
});

test("copies that the GPU places have the motion that the script would give them", context => {
  Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 1, COPY_DST: 2 } });
  context.after(() => { Reflect.deleteProperty(globalThis, "GPUBufferUsage"); });
  const COUNT = 9, make = (places: boolean) => {
    const f = fixture(), gpu = onGpu(f), seen = places ? placing(f, gpu.memory) : undefined;
    const wood = new T.InstancedMesh<T.BufferGeometry, T.MeshStandardMaterial>(new T.BoxGeometry(), new T.MeshStandardMaterial(), COUNT);
    const first = new T.Mesh(wood.geometry, new T.MeshStandardMaterial()), last = new T.Mesh(wood.geometry, first.material);
    f.scene.add(first, wood, last);
    return { f, gpu, seen, wood, first, last };
  };
  const [plain, placed] = [make(false), make(true)], at = new T.Matrix4();
  let time = 0, absent = -1;
  /** `gone` is not there. */
  const sway = (which: (i: number) => boolean, gone = 4) => {
    time++;
    absent = gone;
    for (const { wood } of [plain, placed]) for (let i = 0; i < COUNT; i++)
      if (which(i)) wood.setMatrixAt(i, i === gone ? at.makeScale(0, 0, 0) : at.makeRotationZ(0.1 * time + i).setPosition(i, 0.1 * time, 0));
  };
  /** One frame of each. How often the GPU has placed the batch. The script has no motion for a copy that is `new` to it,
   * and the GPU goes on with the one that it has. */
  const both = (change?: (all: ReturnType<typeof make>) => void, fresh: (i: number) => boolean = () => false) => {
    const [a, b] = [plain, placed].map(all => {
      change?.(all);
      const { instances, triangles } = all.f.frame(), tables = all.gpu.read(), offset = all.f.motion.offset(all.wood);
      // Nobody reads the rows of a mesh that is not there.
      const used = [all.first, all.wood, all.last].map(mesh => [all.f.motion.offset(mesh)!, mesh === all.wood ? all.wood.count : 1]);
      for (let row = 0; 16 * row < tables.rows.length; row++)
        if (!used.some(([from, count]) => row >= from && row < from + count)) tables.rows.fill(0, 16 * row, 16 * row + 16);
      if (offset !== undefined) for (let i = 0; i < all.wood.count; i++) {
        const row = offset + i;
        // Or that of such a copy.
        if (i === absent) tables.rows.fill(0, 16 * row, 16 * row + 16);
        else if (fresh(i)) {
          tables.rows.fill(0, 16 * row, 16 * row + 12);
          tables.moving = tables.moving.map(v => v === row + 1 ? 0 : v);
        }
      }
      while (tables.moving.at(-1) === 0) tables.moving.pop();
      return { instances, triangles, ...tables };
    });
    const { placed: n } = placed.seen!;
    placed.seen!.placed = 0;
    assert.deepEqual(b, a);
    return n;
  };
  const all = () => true;
  sway(all);
  assert.equal(both(), 0, "new copies are the script's");
  for (let k = 0; k < 3; k++) { sway(all); assert.equal(both(), 1); }
  assert.equal(placed.f.motion.moving, COUNT - 1);
  assert.ok(placed.f.motion.bounds.incomplete && placed.f.motion.bounds.count === 1);
  // One of them moves, some rest, and then all.
  sway(i => i === 2);
  assert.equal(both(), 1);
  assert.equal(placed.f.motion.moving, 1);
  assert.equal(both(), 1);
  assert.equal(placed.f.motion.moving, 0);
  assert.equal(both(), 1);
  // They keep their rows: a thing before them comes and goes, while they move and when they stop.
  for (const visible of [false, true]) {
    sway(all); both();
    sway(all); assert.equal(both(({ first }) => { first.visible = visible; }), 1);
    sway(all); both();
    assert.equal(both(({ first }) => { first.visible = !visible; }), 1);
  }
  // Neighbours that move upload their rows, and all between them.
  sway(all); both();
  sway(all); assert.equal(both(({ first, last }) => { first.position.x += 1; last.position.x -= 1; }), 1);
  // One comes back, and is new to all. Another one goes.
  sway(all, -1); assert.equal(both(), 1);
  assert.equal(placed.f.submitted.length, 1);
  sway(all, -1); both();
  sway(all, 6); assert.equal(both(), 1);
  assert.equal(placed.f.submitted.length, 0);
  sway(all, 2); assert.equal(both(), 1);
  sway(all, -1); both();
  // A tint of one, and another colour for all.
  const tint = new T.Color(1, 0, 0), { material } = plain.wood;
  sway(all, -1); assert.equal(both(({ wood }) => wood.setColorAt(2, tint), all), 1);
  sway(all, -1); both();
  sway(all, -1); assert.equal(both(({ wood }) => wood.setColorAt(2, tint.set(0x00ff00)), i => i === 2), 1);
  sway(all, -1); both();
  sway(all, -1); assert.equal(both(({ wood }) => { wood.material.color.set(0x00ff00); }, all), 1);
  sway(all, -1); both();
  sway(all, -1); assert.equal(both(({ wood }) => { wood.material = material.clone(); }, all), 1);
  sway(all, -1); both();
  // Fewer copies, and all of them again.
  sway(all, -1); assert.equal(both(({ wood }) => { wood.count = 5; }), 1);
  sway(all, -1); both();
  sway(all, -1); assert.equal(both(({ wood }) => { wood.count = COUNT; }), 1);
  assert.equal(placed.f.submitted.length, COUNT - 5);
  sway(all, -1); both();
  // None at all, while another thing moves, and a new batch.
  sway(all, -1); assert.equal(both(({ wood, last }) => { wood.visible = false; last.position.x += 1; }), 0);
  sway(all, -1); assert.equal(both(({ wood }) => { wood.visible = true; }), 0);
  sway(all, -1); assert.equal(both(), 1);
  // Their slots are not theirs any more: the script adds each of them.
  sway(all, -1);
  placed.seen!.lost = true;
  assert.equal(both(), 0);
  assert.equal(placed.f.submitted.length, COUNT);
  placed.seen!.lost = false;
  sway(all, -1); assert.equal(both(), 1);
  // The same while they come to rest.
  placed.seen!.lost = true;
  assert.equal(both(({ last }) => { last.position.x += 1; }), 0);
  placed.seen!.lost = false;
  sway(all, -1); both();
  // Another shape, which rays have to be given.
  sway(all, -1); assert.equal(both(({ wood }) => { wood.geometry = new T.SphereGeometry(1, 4, 4); }), 0);
  sway(all, -1); assert.equal(both(), 1);
  for (const { f, wood, first } of [plain, placed]) {
    f.draws.dispose();
    wood.geometry.dispose();
    wood.material.dispose();
    first.geometry.dispose();
    first.material.dispose();
  }
});

test("each material of a batch that the GPU places has the motion of its copies", context => {
  Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 1, COPY_DST: 2 } });
  context.after(() => { Reflect.deleteProperty(globalThis, "GPUBufferUsage"); });
  const [a, b] = [false, true].map(places => {
    const f = fixture(), gpu = onGpu(f), seen = places ? placing(f, gpu.memory) : undefined, at = new T.Matrix4();
    const mesh = new T.InstancedMesh(new T.BoxGeometry(), [0, 1, 2, 3, 4, 5].map(() => new T.MeshStandardMaterial()), 4), tables = [];
    f.scene.add(mesh);
    for (let k = 0; k < 6; k++) {
      for (let i = 0; i < 4 && k < 4; i++) mesh.setMatrixAt(i, at.makeTranslation(2 * i, 0.1 * k, 0));
      f.frame();
      tables.push(gpu.read());
    }
    assert.equal(seen?.placed ?? 5, 5);
    assert.ok(tables[3].rows.length > 6 * 4 * 12 && tables[3].moving.length === 4 && !tables[5].moving.length);
    return tables;
  });
  assert.deepEqual(b, a);
});

test("copies that only the camera sees keep their motion history while they stand still", () => {
  const { scene, frame, motion } = fixture();
  // It has room for more than fit into uniforms, so its versions count.
  const mesh = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshStandardMaterial(), 1025), at = new T.Matrix4();
  mesh.count = 40;
  mesh.userData.threeRTTraced = false;
  for (let i = 0; i < 40; i++) mesh.setMatrixAt(i, at.makeTranslation(i, 0, 0));
  scene.add(mesh);
  let added = 0;
  const add = motion.add.bind(motion);
  motion.add = (...args) => { added++; add(...args); };
  const next = () => { added = 0; assert.equal(frame().instances, 0); return added; };
  const put = (i: number, m: T.Matrix4) => { mesh.setMatrixAt(i, m); mesh.instanceMatrix.needsUpdate = true; };
  assert.equal(next(), 40);
  assert.equal(next(), 0);
  // One copy moves and stops: only that one is written, and its neighbours stay.
  put(7, at.makeTranslation(7, 1, 0));
  assert.equal(next(), 1);
  assert.equal(motion.moving, 1);
  assert.equal(next(), 0);
  assert.equal(motion.moving, 0);
  // Without a size a copy is not there. It comes back as a new one.
  put(9, at.makeScale(0, 0, 0));
  next();
  assert.equal(next(), 0);
  put(9, at.makeTranslation(9, 0, 0));
  assert.equal(next(), 1);
  assert.equal(motion.moving, 0);
  // Announced ranges are all that is looked at, unless a write was missed in between.
  const range = (i: number) => { mesh.instanceMatrix.clearUpdateRanges(); mesh.instanceMatrix.addUpdateRange(i * 16, 16); mesh.instanceMatrix.needsUpdate = true; };
  assert.equal(next(), 0);
  mesh.setMatrixAt(3, at.makeTranslation(3, 2, 0)); mesh.setMatrixAt(30, at.makeTranslation(30, 2, 0));
  range(3);
  assert.equal(next(), 1);
  assert.equal(next(), 0);
  range(5); range(30);
  assert.equal(next(), 1);
  assert.equal(next(), 0);
  mesh.instanceMatrix.clearUpdateRanges();
  // The parent moves all of them, and a hidden frame breaks the history.
  mesh.position.x = 1;
  assert.equal(next(), 40);
  assert.equal(motion.moving, 40);
  assert.equal(next(), 0);
  mesh.visible = false;
  assert.equal(next(), 0);
  mesh.visible = true;
  assert.equal(next(), 40);
  assert.equal(motion.moving, 0);

  // Three.js sends the matrices of a few copies for every draw, whether their version is another one or not.
  scene.remove(mesh);
  const few = new T.InstancedMesh(mesh.geometry, mesh.material, 40);
  few.userData.threeRTTraced = false;
  scene.add(few);
  assert.equal(next(), 40);
  few.setMatrixAt(7, at.makeTranslation(7, 1, 0));
  assert.equal(next(), 1);
  assert.equal(motion.moving, 1);
  assert.equal(next(), 0);
});

/** Two shapes and four objects, the last one behind the camera. */
function batchOf(f: ReturnType<typeof fixture>) {
  const box = new T.BoxGeometry(), ball = new T.SphereGeometry(0.5, 8, 6);
  const batch = new T.BatchedMesh(8, 400, 1200, new T.MeshStandardMaterial());
  const shapes = [batch.addGeometry(box), batch.addGeometry(ball)];
  const put = (id: number, x: number, z = -5) => batch.setMatrixAt(id, new T.Matrix4().makeTranslation(x, 0, z));
  for (let i = 0; i < 4; i++) put(batch.addInstance(shapes[i % 2]), i, i === 3 ? 50 : -5);
  batch.castShadow = batch.receiveShadow = true;
  f.scene.add(batch);
  const parts = [[0, box.index!.count, 0], [box.index!.count, ball.index!.count, 0]];
  // The script writes every place into the same matrix.
  const add = f.rays.add.bind(f.rays);
  f.rays.add = (...args) => { args[9] = Array.from(args[9]); return add(...args); };
  /** The object, its part of the geometry and its place. */
  const sent = () => f.submitted.map(args => {
    const world = args[9], x = world.length === 16 ? world[12] : world[3];
    return [args[0] - f.submitted[0][0], [...args[10]!], x];
  });
  /** An upload takes the ranges that were written. */
  const upload = () => {
    for (const a of [batch.geometry.index!, ...Object.values(batch.geometry.attributes)]) (a as T.BufferAttribute).clearUpdateRanges();
  };
  return { batch, shapes, parts, put, sent, upload, box, ball };
}

for (const [way, make] of [["script", fixture], ["GPU", placingFixture]] as const)
  test(`every object of a batch is in the rays' scene with the shape it has (${way})`, () => {
    const f = make(), { batch, parts, sent, box, ball, put } = batchOf(f);
    const starts: number[] = [], { surface } = f.hits;
    f.hits.surface = (...args) => { starts.push(args[1]!); return surface.apply(f.hits, args); };
    const first = f.frame();
    assert.equal(first.instances, 4);
    assert.equal(first.skippedMeshes, 0);
    assert.equal(first.triangles, 2 * (box.index!.count + ball.index!.count) / 3);
    assert.deepEqual(sent(), [[0, parts[0], 0], [1, parts[1], 1], [2, parts[0], 2], [3, parts[1], 3]]);
    // A hit looks its triangle up from where the shape begins.
    assert.deepEqual(starts.slice(-4), [0, parts[1][0] / 3, 0, parts[1][0] / 3]);
    assert.equal(f.draws.camera.receives(batch, batch.material as T.Material), true);
    assert.equal(f.frame().reusedInstances, 4);

    put(2, 7);
    assert.equal(f.frame().reusedInstances, 3);
    assert.deepEqual(sent().map(row => row.slice(1)), way === "GPU" ? [] : [[parts[0], 7]]);
    assert.equal(f.motion.moving, 1);

    batch.setVisibleAt(1, false);
    const hidden = f.frame();
    assert.equal(hidden.instances, 3);
    assert.equal(hidden.triangles, (2 * box.index!.count + ball.index!.count) / 3);
    batch.setVisibleAt(1, true);
    assert.equal(f.frame().instances, 4);
    assert.deepEqual(sent().map(row => row.slice(1)), [[parts[1], 1]]);
    assert.equal(f.motion.moving, 0);
    f.scene.remove(batch);
    assert.equal(f.frame().instances, 0);
  });

for (const [way, make] of [["script", fixture], ["GPU", placingFixture]] as const)
  test(`an object that becomes another one where it stands has no past (${way})`, () => {
    const f = make(), { batch, shapes, parts, sent, put } = batchOf(f);
    const histories: number[] = [], { motion } = f;
    for (const name of ["add", "addPrecomputed"] as const) {
      const add = motion[name].bind(motion) as (...args: unknown[]) => void;
      (motion as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        add(...args);
        histories.push((args.at(-1) as { revision: number }).revision);
      };
    }
    f.frame();
    const before = [...histories];
    histories.length = 0;
    batch.setGeometryIdAt(0, shapes[1]);
    assert.equal(f.frame().reusedInstances, 3);
    assert.deepEqual(sent(), [[0, parts[1], 0]]);
    assert.notEqual(histories[0], before[0]);

    // Another object takes the number of one that is deleted.
    batch.deleteInstance(2);
    assert.equal(batch.addInstance(shapes[0]), 2);
    put(2, 2);
    histories.length = 0;
    assert.equal(f.frame().reusedInstances, 3);
    assert.deepEqual(sent().map(row => row.slice(1)), [[parts[0], 2]]);
    assert.notEqual(histories[0], before[2]);
    assert.equal(motion.moving, 0);
    assert.equal(f.frame().reusedInstances, 4);
  });

test("only the shapes of a batch that are written get other versions", () => {
  const f = fixture(), { batch, shapes, upload } = batchOf(f);
  /** For each shape, the versions of its vertices and of its indices. */
  const versions = () => { f.frame(); return [0, 1].map(i => [f.submitted[i][3], f.submitted[i][7]]); };
  const first = versions();
  assert.deepEqual(first[0], first[1]);
  for (const kept of [true, false]) {
    // The first upload of an attribute leaves the ranges, the later ones do not.
    if (!kept) upload();
    const last = f.submitted.length ? [f.submitted[0], f.submitted[1]].map(row => [row[3], row[7]]) : first;
    batch.setGeometryAt(shapes[1], new T.SphereGeometry(0.4, 8, 6));
    const now = versions();
    assert.deepEqual(now[0], last[0]);
    assert.ok(now[1][0] > last[1][0] && now[1][1] > last[1][1]);
    assert.equal(f.frame().reusedInstances, 4);
    batch.setMatrixAt(0, new T.Matrix4().makeTranslation(kept ? 1 : 2, 0, 0));
    batch.setMatrixAt(1, new T.Matrix4().makeTranslation(kept ? 1 : 2, 0, 0));
    assert.deepEqual(versions(), now);
  }
  // Written by hand, with and without a word about where.
  const position = batch.geometry.getAttribute("position") as T.BufferAttribute;
  upload();
  position.setX(0, 3);
  position.addUpdateRange(0, 3);
  position.needsUpdate = true;
  let now = versions();
  assert.equal(now[0][0], position.version);
  assert.notEqual(now[1][0], position.version);
  upload();
  position.needsUpdate = true;
  now = versions();
  assert.deepEqual([now[0][0], now[1][0]], [position.version, position.version]);
  // Other buffers have versions of their own.
  batch.setGeometrySize(500, 1500);
  const other = batch.geometry.getAttribute("position") as T.BufferAttribute;
  now = versions();
  assert.deepEqual([now[0][0], now[1][0]], [other.version, other.version]);
});

test("a batch sends moves without their geometry, unless an object has another shape", () => {
  const f = fixture(), { batch, shapes, put } = batchOf(f), flags: number[] = [];
  const sync = f.world.syncInstanced;
  f.world.syncInstanced = (...args) => { flags.push(args[1]); return sync(...args); };
  f.world.bindSlots = (id, slots, count) => f.updates.bindBatch(id, slots, count);
  f.world.holds = (id, slots) => f.updates.holds(id, slots);
  f.world.retainBatch = () => undefined;
  const direct = () => { flags.length = 0; f.frame(); return !!(flags[0] & SYNC_RAY_BATCH); };
  f.frame();
  put(0, 9);
  assert.equal(direct(), true);
  batch.setGeometryIdAt(0, shapes[1]);
  assert.equal(direct(), false);
  put(0, 8);
  assert.equal(direct(), true);
});

test("a batch with a material for each group is left to the camera", () => {
  const f = fixture(), { batch } = batchOf(f), plain = batch.material;
  assert.equal(f.frame().instances, 4);
  batch.material = [new T.MeshStandardMaterial()] as unknown as T.Material;
  batch.geometry.addGroup(0, 36, 0);
  const stats = f.frame();
  assert.equal(stats.instances, 0);
  assert.equal(stats.skippedMeshes, 1);
  batch.material = plain;
  batch.geometry.clearGroups();
  assert.equal(f.frame().instances, 4);
});

test("the opacity of an object goes along to a program that reads it, on an opaque batch too", () => {
  const f = fixture(), { batch } = batchOf(f), material = new T.MeshStandardNodeMaterial({ color: 0x336699 });
  const alphas: (number | undefined)[] = [], colors: number[][] = [], { add } = f.hits;
  f.hits.add = (...args) => {
    colors.push([...args[0].subarray(0, 3)]);
    alphas.push((args[2] as T.InstancedBufferAttribute & { alphas?: number[] } | undefined)?.alphas?.[args[3]!]);
    return add.apply(f.hits, args);
  };
  batch.setColorAt(1, new T.Vector4(1, 0, 0, 0.25));
  batch.material = material;
  const own = material.color.toArray().map(Math.fround);
  f.frame();
  assert.deepEqual([f.hits.needs.has(traits.fades), alphas[1], colors[1]], [false, 1, own]);
  // The program has the color of the material, so that of the object stands alone.
  material.emissiveNode = batchColor.rgb.mul(batchColor.a);
  material.needsUpdate = true;
  colors.length = alphas.length = 0;
  f.frame();
  assert.deepEqual([f.hits.needs.has(traits.fades), alphas[1], colors[1]], [true, 0.25, [1, 1, 1]]);
});

/** A batch with a program, and the objects that the rays have of it. */
function programOf(t: TestContext, make: (gpu: GPUDevice) => ReturnType<typeof fixture> = fixture) {
  const gpu = vertexDevice(t), f = make(gpu.device), of = batchOf(f), material = new T.MeshStandardNodeMaterial();
  material.positionNode = positionLocal.add(batchIndirectIndex.toFloat());
  of.batch.material = material;
  const [box, ball] = [of.box, of.ball].map(g => g.index!.count), rows: number[][] = [], { add } = f.hits;
  f.hits.add = (...args) => { rows.push([args[1] as number, args[3] as number]); return add.apply(f.hits, args); };
  const frame = () => {
    rows.length = 0;
    const stats = f.frame(), { deformations } = f.input;
    runPasses(gpu.device, graph => deformations.record(graph));
    return { ...stats, deformedVertices: deformations.dispatched };
  };
  /** Where the triangles of each object begin, and how many corners they have. */
  const sections = () => {
    const packet = f.submitted[0][10]!;
    return Array.from({ length: packet.length / 3 }, (_, i) => [...packet.subarray(3 * i, 3 * i + 2)]);
  };
  return { ...f, ...of, ...gpu, material, frame, rows, sections, box, ball };
}

test("the objects of a batch with a vertex program are one ray structure, with a section for each size", t => {
  const f = programOf(t), { batch, box, ball, frame, rows, sections, motion } = f;
  const places = [[0, 2 * box], [2 * box, 2 * ball]];
  const first = frame();
  assert.equal(first.skippedMeshes, 0);
  assert.equal(first.triangles, 2 * (box + ball) / 3);
  assert.equal(f.submitted.length, 1);
  assert.deepEqual(sections(), places);
  assert.deepEqual(rows.map(row => row[1]), [0, 2, 1, 3]);
  // It moves with every change of the program, and may not be taken for the shared geometry.
  assert.equal(f.submitted[0][11], true);
  assert.ok(f.shaders.some(code => code.includes("fn objectOf(") && code.includes("vert.copy")));

  // What stays as it is needs no new records.
  frame();
  frame();
  assert.deepEqual(rows, []);
  assert.deepEqual(sections(), places);

  // A hidden object keeps its place, so that nothing else has to move.
  const indices = () => [f.submitted[0][4], f.submitted[0][7]], before = indices();
  batch.setVisibleAt(1, false);
  assert.equal(frame().triangles, (2 * box + ball) / 3);
  assert.deepEqual(sections(), [places[0], [2 * box + ball, ball]]);
  assert.deepEqual(rows.map(row => row[1]), [0, 2, 3]);
  assert.deepEqual(indices(), before);
  batch.setVisibleAt(1, true);
  frame();
  assert.deepEqual(sections(), places);

  // Another shape moves the ones behind it.
  batch.setGeometryIdAt(0, f.shapes[1]);
  frame();
  assert.deepEqual(sections(), [[0, 3 * ball], [3 * ball, box]]);
  assert.ok(indices().some((v, i) => v !== before[i]));
  batch.deleteInstance(0);
  frame();
  assert.deepEqual(sections(), [[0, 2 * ball], [2 * ball, box]]);
  assert.equal(motion.moving, 0);
});

test("a batch with a program computes its vertices only after a change, and none that no ray meets", t => {
  const f = programOf(t), { batch, put, frame } = f;
  const count = 2 * (24 + 63);
  assert.equal(frame().deformedVertices, count);
  assert.equal(frame().deformedVertices, 0);
  put(1, 3);
  assert.equal(frame().deformedVertices, count);
  batch.setColorAt(1, new T.Color(0xff0000));
  assert.equal(frame().deformedVertices, 0);
  batch.userData.threeRTTraced = false;
  put(1, 4);
  const stats = frame();
  assert.equal(stats.deformedVertices, 0);
  assert.equal(stats.instances, 0);
  assert.equal(stats.skippedMeshes, 0);
});

test("a displacement map comes before the matrices of a batch, so its objects share their shapes", t => {
  const f = programOf(t, fixture), { batch, parts, sent, put, frame } = f;
  const material = new T.MeshStandardNodeMaterial({ displacementScale: 0.1 });
  material.displacementMap = new T.DataTexture(new Uint8Array(4), 1, 1);
  batch.material = material;
  const first = frame();
  assert.equal(first.instances, 4);
  // The whole geometry once, with the room that no shape has taken yet.
  assert.equal(first.deformedVertices, batch.geometry.getAttribute("position").count);
  assert.deepEqual(sent(), [[0, parts[0], 0], [1, parts[1], 1], [2, parts[0], 2], [3, parts[1], 3]]);
  assert.ok(f.submitted.every(args => !args[11]));
  assert.ok(f.shaders.length && f.shaders.every(code => !code.includes("fn objectOf(")));
  put(2, 7);
  const moved = frame();
  assert.equal(moved.reusedInstances, 3);
  assert.equal(moved.deformedVertices, 0);
});

test("a batch keeps its own callback in the prepass, and not one of the application", () => {
  const batch = new T.BatchedMesh(1, 3, 3), own = T.BatchedMesh.prototype.onBeforeRender;
  assert.equal(mutePrepassCallbacks(batch), undefined);
  assert.equal(updatesMaterial(batch), false);
  const calls = () => {};
  batch.onBeforeRender = calls;
  assert.equal(updatesMaterial(batch), true);
  const restore = mutePrepassCallbacks(batch)!;
  assert.equal(batch.onBeforeRender, own);
  restore();
  assert.equal(batch.onBeforeRender, calls);
});

const tintOf = (o: T.Object3D, i: number) =>
  o instanceof T.InstancedMesh && o.instanceColor ? o.instanceColor.array.slice(3 * i, 3 * i + 3).join() : "";

/** Knows the instances by nothing but what it hears of them. */
class Listener implements InstanceReader {
  /** The slot, the place and the tint of every copy that the last frame had, and of those that this one has had so far. */
  was = new Map<string, { slot: number; place: number[]; tint: string }>();
  now: typeof this.was = new Map();
  readonly heard: string[] = [];
  readonly deaf?: T.Object3D;

  constructor(deaf?: T.Object3D) { this.deaf = deaf; }

  begin() {
    [this.was, this.now] = [this.now, new Map()];
    this.heard.length = 0;
  }

  open(mesh: Placed) {
    mesh.poses = true;
    return mesh.traced && mesh.draw.o !== this.deaf;
  }

  keep({ draw: { o }, slots }: Placed, start: number, end: number) {
    assert.ok(end > start);
    this.heard.push(`${o.id} stays ${start}-${end}`);
    for (let i = start; i < end; i++) {
      const last = this.was.get(o.id + "/" + i);
      assert.ok(last, `copy ${i} stays and was not there`);
      assert.equal(slots[i], last.slot, "and at another slot");
      this.now.set(o.id + "/" + i, last);
    }
  }

  change({ draw: { o }, slot, rows, at, world: { elements: e }, turned, tinted, renewed }: Placed, i: number) {
    this.heard.push(`${o.id} changes ${i}`);
    this.now.set(o.id + "/" + i, {
      slot, place: rows ? [...rows.subarray(at, at + 12)] : Array.from({ length: 12 }, (_, k) => e[4 * (k % 4) + (k >> 2)]),
      tint: turned || tinted || renewed ? tintOf(o, i) : this.was.get(o.id + "/" + i)!.tint,
    });
  }

  whole() { assert.fail("no program places these"); }
}

test("a reader knows every instance by what it hears, however the copies are compared", () => {
  // By the script, by the host, and by the host while the GPU places them.
  for (const make of [() => Object.assign(fixture(), { failSync: true }), fixture, placingFixture]) {
    const f = make(), { scene, frame } = f, box = new T.BoxGeometry(), lit = () => new T.MeshStandardMaterial();
    box.addGroup(0, 18, 0);
    box.addGroup(18, 18, 1);
    const crowd = new T.InstancedMesh(box, lit(), 9), two = new T.InstancedMesh(box, [lit(), lit()], 5), one = new T.Mesh(box, lit()), unheard = one.clone();
    // Its matrices are sent when their version says so, and in parts.
    const wood = new T.InstancedMesh(box, lit(), 1025);
    wood.count = 7;
    wood.setColorAt(0, new T.Color());
    const meshes = [crowd, two, one, unheard, wood], values = [wood.instanceMatrix, wood.instanceColor!];
    for (const a of values) f.uploads.set(a, null);
    scene.add(...meshes);
    const readers = [new Listener(unheard), new Listener(unheard)], draws = f.draws as unknown as { readers(view: unknown): InstanceReader[] };
    const { readers: usual } = draws;
    draws.readers = view => [...usual.call(draws, view), ...readers];

    let seed = 7;
    const random = () => (seed = seed * 48271 % 0x7fffffff) / 0x7fffffff, int = (n: number) => Math.floor(random() * n), at = new T.Matrix4();
    const edits = [
      () => { for (let i = 0; i < 9; i++) crowd.setMatrixAt(i, at.makeTranslation(random(), i, 0)); },
      () => { crowd.setMatrixAt(int(9), at.makeTranslation(random(), 0, 5)); },
      () => { crowd.setMatrixAt(int(9), at.makeScale(0, 0, 0)); },
      () => { two.setMatrixAt(int(5), random() < 0.3 ? at.makeScale(0, 0, 0) : at.makeRotationX(random())); },
      () => { crowd.setColorAt(int(9), new T.Color(random(), 0, 0)); },
      () => { if (crowd.instanceColor) crowd.instanceColor = new T.InstancedBufferAttribute(new Float32Array(27).fill(random()), 3); },
      () => { meshes[int(4)].position.x = random(); },
      () => { meshes[int(3)].visible = random() < 0.7; },
      () => { crowd.count = 5 + int(5); },
      () => { (one.material as T.MeshStandardMaterial).color.r = random(); },
      () => { one.scale.setScalar(random() < 0.5 ? 0 : 1); },
      () => { scene.children.reverse(); },
      ...[0, 1, 2, 3].map(way => () => {
        const i = int(7), a = values[+(way === 3)], sent = a.version === f.uploads.get(a);
        if (way === 3) wood.setColorAt(i, new T.Color(0, random(), 0));
        else wood.setMatrixAt(i, way ? at.makeTranslation(random(), 0, i) : at.makeScale(0, 0, 0));
        // Where one writer has said nothing, a range of the next would leave its values out.
        if (a.updateRanges.length || sent && random() < 0.8) a.addUpdateRange(i * a.itemSize, a.itemSize);
        a.needsUpdate = true;
      }),
      () => { for (const a of values) { f.uploads.set(a, a.version); a.clearUpdateRanges(); } },
      () => { wood.position.y = int(2); },
    ];
    for (let k = 0; k < 240; k++) {
      for (let n = int(4); n-- > 0;) edits[int(edits.length)]();
      // One of them has not been built, and the next has nothing to go on from.
      frame(k % 29 !== 28);
      const there = new Map<string, unknown[]>();
      for (const o of [crowd, two, one, wood]) for (let i = 0; o.visible && i < o.count; i++) {
        if (o instanceof T.InstancedMesh) o.getMatrixAt(i, at); else at.identity();
        const { elements: e } = at.premultiply(o.matrixWorld);
        if (at.determinant()) there.set(o.id + "/" + i, [tintOf(o, i), ...Array.from({ length: 12 }, (_, j) => Math.fround(e[4 * (j % 4) + (j >> 2)]))]);
      }
      const [a, b] = readers, known = [...a.now].map(([copy, { place, tint }]) => [copy, [tint, ...place.map(Math.fround)]] as const);
      assert.deepEqual(new Map(known), there, `frame ${k}`);
      assert.equal(new Set([...a.now.values()].map(({ slot }) => slot)).size, there.size, "each at a slot of its own");
      assert.deepEqual(b.heard, a.heard);
    }
  }
});
