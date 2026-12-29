import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { writes } from "../src/three-compat.ts";
import { Shader } from "../src/hybrid/graph/shader.ts";
import { inputShape, resolver, storedVertices } from "../src/hybrid/scene/attributes.ts";
import { DeformationPass, storedStreams } from "../src/hybrid/passes/prepare/deform.ts";
import { runPasses } from "./run-passes.ts";
import { geometryIssue } from "../src/hybrid/scene/sections.ts";
import type { NodeMaterialFrame } from "../src/types.ts";

// (Half of these are not in the declarations of three.js, or not with the types they are used with here.)
const { Fn, attribute, attributeArray, buffer, cubeTexture, float, instanceIndex, instancedArray, ivec2, normalLocal, positionLocal,
  reflector, storage, struct, texture, texture3D, textureLoad, transformNormalToView, uniform, uv, varying, vec3, vertexIndex, wgslFn } = TSL as any;

const compact = (code: string) => code.replace(/\s+/g, " ").trim();
const frame = { renderer: null, scene: null, camera: null, object: null, material: null, time: 0 } as unknown as NodeMaterialFrame;
function compile(positionNode: unknown, geometry = new T.PlaneGeometry(1, 1, 3, 3), more: object = {}, options: object = {}) {
  const m = Object.assign(new T.MeshStandardNodeMaterial(), { positionNode }, more);
  return compileNodeMaterial(m, { hybrid: { extraParameters: true, attribute: resolver(geometry, 1, []), ...options } });
}
const reads = (made: ReturnType<typeof compile>) =>
  made.vertex?.resources!.filter(r => r.type !== "sampler").map(({ space, type }) => [space, type.replace(/\s/g, "")] as const);
const count = 16;

test("a vertex program has buffers and textures as three.js reads them", () => {
  const place = attributeArray(count, "vec3"), tall = attributeArray(count, "float"), whole = instancedArray(count, "vec4");
  const parts = instancedArray(count, struct({ place: "vec3", size: "float" }));
  const cases: [string, unknown, [string | undefined, RegExp][], RegExp][] = [
    ["storage", place.element(vertexIndex), [["storage,read", /^array<vec3<f32>>$/]], /vertexBuffer0\[ ?vert\.id ?\]/],
    ["another index", positionLocal.mul(tall.element(vertexIndex.add(1))), [["storage,read", /^array<f32>$/]], /vertexBuffer0\[/],
    ["as an attribute", whole.toAttribute().xyz, [["storage,read", /^array<vec4<f32>>$/]], /vertexBuffer0\[/],
    ["struct", parts.element(vertexIndex).get("place"), [["storage,read", /^array<\w+>$/]], /vertexBuffer0\[.*\]\.place/],
    ["uniform buffer", buffer(new Float32Array(4 * count), "vec4", count).element(vertexIndex).xyz, [["uniform", /^array<vec4<f32>,16>$/]], /vertexBuffer0\[/],
    ["both", place.element(vertexIndex).mul(tall.element(vertexIndex)), [["storage,read", /vec3/], ["storage,read", /f32/]], /vertexBuffer1/],
    ["volume", positionLocal.add(texture3D(new T.Data3DTexture(new Uint8Array(32), 2, 2, 2), vec3(uv(), 0), 0).xyz), [[undefined, /^texture_3d<f32>$/]], /vertexMap0/],
    ["layers", positionLocal.add(texture(new T.DataArrayTexture(new Uint8Array(32), 2, 2, 2), uv()).depth(1).xyz), [[undefined, /^texture_2d_array<f32>$/]], /vertexMap0/],
    ["sky", positionLocal.add(cubeTexture(new T.CubeTexture(), positionLocal).xyz), [[undefined, /^texture_cube<f32>$/]], /vertexMap0/],
    ["integers", positionLocal.add(vec3(textureLoad(Object.assign(new T.DataTexture(new Uint32Array(4), 1, 1), { format: T.RGBAIntegerFormat, type: T.UnsignedIntType }), ivec2(0)).xyz)), [[undefined, /^texture_2d<u32>$/]], /textureLoad\( ?vertexMap0/],
    ["render target", positionLocal.add(textureLoad(new T.RenderTarget(2, 2).texture, ivec2(0)).xyz), [[undefined, /^texture_2d<f32>$/]], /textureLoad\( ?vertexMap0/],
    ["storage texture", positionLocal.add(textureLoad(new T.StorageTexture(2, 2), ivec2(0)).xyz), [[undefined, /^texture_2d<f32>$/]], /textureLoad\( ?vertexMap0/],
  ];
  for (const [name, node, expected, code] of cases) {
    const made = compile(node), found = reads(made);
    assert.deepEqual(made.dropped, [], name);
    assert.equal(found?.length, expected.length, name);
    found!.forEach(([space, type], i) => {
      assert.equal(space, expected[i]![0], name);
      assert.match(type, expected[i]![1], name);
    });
    assert.match(compact(made.vertex!.code), code, name);
    assert.doesNotMatch(made.vertex!.code + made.vertex!.helpers, /nodeUniform|rtTexture|NodeBuffer/, name);
  }
});

test("a program follows the buffer or texture that a node has now", () => {
  const field = texture(new T.DataTexture(new Uint8Array(4), 1, 1), uv());
  const made = compile(positionLocal.add(field.xyz)).vertex!, next = new T.DataTexture(new Uint8Array(4), 1, 1);
  assert.equal(made.perObject, false);
  field.value = next;
  assert.ok(made.resources!.every(r => r.node.value === next));
  // One of each object is not for all meshes of a material.
  const own = texture(next, uv()).onObjectUpdate(() => next);
  assert.equal(compile(positionLocal.add(own.xyz)).vertex!.perObject, true);
});

test("the data of a named attribute is that of the geometry", () => {
  const g = new T.PlaneGeometry(1, 1, 3, 3);
  g.setAttribute("place", new T.StorageBufferAttribute(count, 4));
  const { vertex } = compile(attribute("place").xyz, g);
  assert.deepEqual(vertex!.resources!.map(({ space, type, attribute }) => [space, type.replace(/\s/g, ""), attribute]), [["storage,read", "array<vec4<f32>>", "place"]]);
  assert.equal(vertex!.perObject, true, "another geometry has another buffer");
  assert.deepEqual(vertex!.attributes, []);
  // Hits have only the attributes of the CPU.
  const lit = compile(undefined, g, { colorNode: attribute("place").xyz });
  assert.deepEqual(lit.dropped.map(d => d.slot), ["colorNode"]);
});

test("what no vertex stage has, or what runs before the draw, is refused", () => {
  const flags = instancedArray(count, "uint").toAtomic();
  for (const [node, reason] of [
    [positionLocal.mul(float(flags.element(vertexIndex))), /atomic/],
    [positionLocal.add(texture(new T.VideoTexture({} as HTMLVideoElement), uv()).xyz), /video/],
    [positionLocal.add(reflector().xyz), /before the draw|copy of the screen|render/],
  ] as const) {
    const made = compile(node);
    assert.equal(made.vertex, null);
    assert.match(made.dropped[0]!.needs.join(), reason);
  }
});

test("textures of 32-bit floats have a sampler only where the device filters them", () => {
  const map = Object.assign(new T.DataTexture(new Float32Array(4), 1, 1), { type: T.FloatType, minFilter: T.LinearFilter, magFilter: T.LinearFilter });
  const code = (float32Filterable: boolean) => compile(positionLocal.add(texture(map, uv()).xyz), undefined, {}, { float32Filterable }).vertex!;
  assert.match(code(true).code, /textureSampleLevel/);
  assert.doesNotMatch(code(false).code + code(false).helpers, /textureSample/);
  const read = wgslFn("fn read(p: vec2f, map: texture_2d<f32>, s: sampler) -> vec3f { return textureSampleLevel(map, s, p, 0.0).xyz; }");
  const handed = positionLocal.add(read(uv(), texture(map).setName("map"), TSL.sampler(texture(map) as any)));
  assert.ok(compile(handed, undefined, {}, { float32Filterable: true }).vertex);
  assert.match(compile(handed).dropped[0]!.needs.join(), /does not filter/);
});

test("a normal that hits cannot evaluate comes with the vertices", () => {
  const normals = attributeArray(count, "vec3"), place = attributeArray(count, "vec3").element(vertexIndex);
  const normalNode = varying(transformNormalToView(normals.element(vertexIndex)));
  const made = compile(place, undefined, { normalNode });
  assert.deepEqual(made.dropped, []);
  assert.equal(made.vertex!.normal, true);
  assert.match(made.vertex!.code, /normalOut = /);
  assert.ok(made.approximations.includes("normalNode is evaluated at the vertices"));
  // One that they can evaluate stays there.
  const local = compile(place, undefined, { normalNode: transformNormalToView(normalLocal.add(0.1)) });
  assert.deepEqual([local.vertex!.normal, local.used.includes("normalNode")], [undefined, true]);
});

test("a position that sets the normal of its material does so for rays, and the camera keeps the graph", () => {
  const place = attributeArray(count, "vec3"), normals = attributeArray(count, "vec3");
  const made = compile(Fn(({ material }: any) => {
    material.normalNode = transformNormalToView(normals.element(vertexIndex)).toVarying();
    return place.element(vertexIndex);
  })());
  assert.deepEqual([made.vertex!.normal, made.vertex!.writesVaryings], [true, true]);
  assert.equal(made.vertex!.resources!.length, 2);
});

test("integer vectors and small matrices keep all of their bits as parameters", () => {
  const values: (T.Vector2 | T.Vector3 | T.Vector4)[] = [new T.Vector2(-3, 70000), new T.Vector3(1, -2, 0x7fffffff), new T.Vector4(5, 6, -7, 8)];
  for (const [i, value] of values.entries()) {
    const type = `ivec${i + 2}`, { vertex } = compile(positionLocal.mul(float(uniform(value, type).x)));
    const halves = vertex!.params(frame), n = i + 2, high = n > 2 ? 4 : 2;
    assert.deepEqual(value.toArray(), Array.from({ length: n }, (_, k) => halves[k]! | (halves[high + k]! << 16)), type);
    assert.match(vertex!.code, new RegExp(`vec${n}<i32>\\(vec${n}<u32>\\(`));
  }
  const turned = compile(vec3(uniform(new T.Matrix2(1, 2, 3, 4)).mul(uv()), 0)).vertex!;
  assert.match(turned.code, /mat2x2<f32>\(/);
  assert.deepEqual(turned.params(frame).slice(0, 4), [1, 3, 2, 4]);
});

test("a texture that a shader's own function only loads needs no filter, and depths and integers have their layouts", () => {
  const { bindings } = new Shader("reads", `
    @group(0) var loaded: texture_2d<f32>;
    @group(0) var sampled: texture_2d<f32>;
    @group(0) var linear: sampler;
    @group(0) var depths: texture_depth_2d_array;
    @group(0) var signed: texture_2d<i32>;
    fn one(map: texture_2d<f32>, p: vec2i) -> vec4f { return textureLoad(map, p, 0); }
    fn inner(map: texture_2d<f32>, s: sampler) -> vec4f { return textureSampleLevel(map, s, vec2f(), 0.0); }
    fn two(map: texture_2d<f32>, s: sampler) -> vec4f { return inner(map, s); }
    @compute @workgroup_size(1) fn main() {
      _ = one(loaded, vec2i()) + two(sampled, linear) + textureLoad(depths, vec2i(), 0, 0) + vec4f(textureLoad(signed, vec2i(), 0));
    }`).kernel("main");
  const types = Object.fromEntries(bindings.map(b => [b.name, b.layout.texture]));
  assert.equal(types.loaded!.sampleType, "unfilterable-float");
  assert.equal(types.sampled!.sampleType, "float");
  assert.deepEqual(types.depths, { sampleType: "depth", viewDimension: "2d-array" });
  assert.equal(types.signed!.sampleType, "sint");
});

test("a mesh can have its vertices only on the GPU, without a skin or morph targets", () => {
  const g = new T.PlaneGeometry(1, 1, 3, 3), mesh = new T.Mesh(g, new T.MeshStandardMaterial());
  assert.deepEqual([storedVertices(g), storedStreams(g).length], [false, 0]);
  // (`storage` marks an ordinary attribute as well, of which the CPU has the values.)
  storage(g.getAttribute("uv"), "vec2", count);
  assert.equal(inputShape(g, 1, "uv"), 2);
  for (const width of [3, 4]) {
    g.setAttribute("position", new T.StorageBufferAttribute(count, width));
    assert.equal(geometryIssue(mesh), undefined);
    assert.ok(storedVertices(g));
    assert.equal(inputShape(g, 1, "position"), width + 4);
  }
  g.morphAttributes.position = [new T.BufferAttribute(new Float32Array(3 * count), 3)];
  mesh.updateMorphTargets();
  assert.equal(geometryIssue(mesh), "position-attribute");
  g.setAttribute("position", new T.StorageBufferAttribute(new Uint16Array(3 * count), 3));
  assert.equal(inputShape(g, 1, "position"), 0);
});

test("every way of writing a buffer or a texture on the GPU counts, and reads do not", () => {
  const done: string[] = [], method = (name: string) => () => { done.push(name); };
  const backend: Record<string, (...args: any[]) => void> = Object.fromEntries(
    ["beginRender", "clear", "compute", "copyTextureToTexture", "copyFramebufferToTexture"].map(name => [name, method(name)]));
  const renderer = { backend } as unknown as T.WebGPURenderer;
  const a = new T.StorageBufferAttribute(4, 4), b = new T.StorageBufferAttribute(4, 4), image = new T.StorageTexture(1, 1);
  const target = new T.RenderTarget(1, 1, { count: 2, depthTexture: new T.DepthTexture(1, 1) });
  const all = [a, b, image, ...target.textures, target.depthTexture!], counts = () => all.map(what => writes(renderer, what));
  assert.deepEqual(counts(), [0, 0, 0, 0, 0, 0]);
  backend.compute!(null, null, [{ bindings: [
    { isStorageBuffer: true, access: "readWrite", attribute: a }, { isStorageBuffer: true, access: "readOnly", attribute: b },
    { store: true, access: "writeOnly", texture: image }, { store: false, texture: target.texture }, {},
  ] }], null);
  assert.deepEqual(counts(), [1, 0, 1, 0, 0, 0]);
  const context = { textures: target.textures, depthTexture: target.depthTexture };
  backend.beginRender!(context);
  backend.beginRender!({ textures: null, depthTexture: null });
  assert.deepEqual(counts(), [1, 0, 1, 1, 1, 1]);
  backend.clear!(true, true, true, context);
  backend.clear!(true, true, true, null);
  backend.copyTextureToTexture!(image, target.textures[1]);
  backend.copyFramebufferToTexture!(image, null, null);
  assert.deepEqual(counts(), [1, 0, 2, 2, 3, 2]);
  assert.deepEqual(done, ["compute", "beginRender", "beginRender", "clear", "clear", "copyTextureToTexture", "copyFramebufferToTexture"]);
});

test("vertices of data on the GPU are computed again once it is written, replaced or edited", () => {
  Object.assign(globalThis, { GPUShaderStage: { COMPUTE: 4 }, GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8, STORAGE: 128 },
    GPUTextureUsage: { TEXTURE_BINDING: 4 } });
  const made = (kind: string) => (descriptor: object) => ({ kind, ...descriptor, destroy() {}, createView: () => ({}) });
  const run = { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
  let blocks = 0;
  const device = {
    limits: { maxStorageBufferBindingSize: 1e9, maxBufferSize: 1e9, maxStorageBuffersPerShaderStage: 8, maxComputeWorkgroupsPerDimension: 65535 },
    features: new Set(), queue: { writeBuffer: () => { blocks++; }, submit() {} },
    createBuffer: made("buffer"), createSampler: made("sampler"), createShaderModule: made("module"), createBindGroup: made("group"),
    createBindGroupLayout: made("layout"), createPipelineLayout: made("layout"), createComputePipeline: made("pipeline"),
    createCommandEncoder: () => ({ beginComputePass: () => run, finish: () => ({}) }),
  } as unknown as GPUDevice;
  const backend = { beginRender() {}, clear() {}, compute(..._: unknown[]) {}, copyTextureToTexture() {}, copyFramebufferToTexture() {} };
  const renderer = { backend, initTexture() {} } as unknown as T.WebGPURenderer;
  const buffers = new WeakMap<object, GPUBuffer>(), textures = new WeakMap<object, GPUTexture>();
  const kept = <V,>(map: WeakMap<object, V>, key: object, make: () => V) => map.get(key) ?? (map.set(key, make()), map.get(key)!);
  let layers = 1;
  const pass = new DeformationPass(device, renderer, a => kept(buffers, a, () => ({}) as GPUBuffer), t => kept(textures, t, () =>
    ({ format: "rgba8unorm", dimension: "2d", depthOrArrayLayers: layers, sampleCount: 1, usage: 4 }) as GPUTexture));

  const place = attributeArray(count, "vec3"), heights = new Float32Array(4 * count);
  const map = texture(new T.DataTexture(new Uint8Array(4), 1, 1), uv());
  const m = new T.MeshStandardNodeMaterial(), g = new T.PlaneGeometry(1, 1, 3, 3), mesh = new T.Mesh(g, m);
  m.positionNode = place.element(vertexIndex).add(map.xyz).add(buffer(heights, "vec4", count).element(vertexIndex).xyz);
  const vertex = compileNodeMaterial(m, { hybrid: { attribute: resolver(g, 1, []) } }).vertex! as Parameters<DeformationPass["add"]>[3];
  assert.equal(vertex.resources!.length, 4);
  let time = 0;
  const draw = () => {
    pass.begin(new T.Scene(), new T.Camera(), ++time);
    const deformed = pass.add(mesh, g, m, vertex);
    runPasses(device, graph => pass.record(graph));
    pass.end();
    return deformed && pass.dispatched;
  };
  const write = (value: object) => backend.compute(null, null, [{ bindings: [{ isStorageBuffer: true, access: "readWrite", attribute: value }] }]);
  assert.equal(draw(), count);
  assert.equal(draw(), 0);
  write(new T.StorageBufferAttribute(1, 4));
  assert.equal(draw(), 0, "a shader has written something else");
  for (const [change, what] of [
    [() => write(place.value), "the buffer"],
    [() => { place.value.needsUpdate = true; }, "the buffer from the CPU"],
    [() => { place.value = new T.StorageBufferAttribute(count, 3); }, "another buffer"],
    [() => { map.value.needsUpdate = true; }, "the texture"],
    [() => { map.value = new T.DataTexture(new Uint8Array(4), 1, 1); }, "another texture"],
    [() => { heights[5] = 1; }, "the uniform buffer"],
  ] as const) {
    change();
    assert.equal(draw(), count, what);
    blocks = 0;
    assert.deepEqual([draw(), blocks], [0, 0], what + " once");
  }
  // What the program declares cannot be bound to a texture of another shape.
  layers = 2;
  map.value = new T.DataTexture(new Uint8Array(4), 1, 1);
  assert.equal(draw(), undefined);
  // A sheet whose positions are in a buffer is computed with them.
  g.setAttribute("position", new T.StorageBufferAttribute(count, 3));
  layers = 1;
  map.value = new T.DataTexture(new Uint8Array(4), 1, 1);
  assert.equal(draw(), count);
  assert.equal(draw(), 0);
  write(g.getAttribute("position"));
  assert.equal(draw(), count);
  pass.dispose();
});

test("copies have their own elements of a buffer", () => {
  const places = instancedArray(4, "vec3"), made = compile(positionLocal.add(places.element(instanceIndex))).vertex!;
  assert.match(compact(made.code), /vertexBuffer0\[ ?vert\.copy ?\]/);
  const g = new T.PlaneGeometry(1, 1, 3, 3);
  g.setAttribute("place", new T.StorageInstancedBufferAttribute(4, 3));
  const named = compileNodeMaterial(Object.assign(new T.MeshStandardNodeMaterial(), { positionNode: positionLocal.add(attribute("place")) }),
    { hybrid: { attribute: resolver(g, 4, []) } }).vertex!;
  assert.match(compact(named.code), /vertexBuffer0\[ ?vert\.copy ?\]/);
});
