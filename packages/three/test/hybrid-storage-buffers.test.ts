import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { BounceMaterials } from "../src/hybrid/tables/bounce.ts";
import { resolver } from "../src/hybrid/scene/attributes.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";

// (The types of three.js know neither structs in buffers nor their members.)
type Node = any;
const { attribute, attributeArray, Fn, instancedArray, instanceIndex, struct, texture, uint, uv, vec3, vec4 } = TSL as any;
const compile = (color: Node, geometry: T.BufferGeometry = new T.PlaneGeometry()) => {
  const m = new T.MeshStandardNodeMaterial();
  m.colorNode = color;
  return compileNodeMaterial(m, { hybrid: { extraParameters: true, extraResources: true, surfaceFootprint: true, attribute: resolver(geometry, 4, []) } });
};
/** The stride, offset and size of every read, in words. */
const reads = (code: string) => Array.from(code.matchAll(/rtStorage\(m,\d+u,[^,]+(?:\([^)]*\))?,(\d+)u,(\d+)u,(\d+)u\)/g), m => m.slice(1).map(Number));
const complete = (color: Node, geometry?: T.BufferGeometry) => {
  const f = compile(color, geometry);
  assert.deepEqual(f.dropped, []);
  return f;
};

test("a hit reads the members of a struct where WGSL has them", () => {
  const Look = struct({ id: "uint", tint: "vec3", gain: "float", at: "vec2", frame: "mat3", turn: "mat2", cell: "ivec2", whole: "mat4", end: "float" }, "Look");
  const look = instancedArray(4, Look).element(instanceIndex);
  // The struct takes 52 words, a multiple of the four of its largest member.
  assert.deepEqual(reads(complete(look.get("tint").mul(look.get("gain"))).code), [[52, 4, 3], [52, 7, 1]]);
  assert.deepEqual(reads(complete(vec3(look.get("at"), look.get("end"))).code), [[52, 8, 2], [52, 48, 1]]);
  assert.deepEqual(reads(complete(look.get("frame").mul(vec3(1))).code), [[52, 12, 3], [52, 16, 3], [52, 20, 3]]);
  assert.deepEqual(reads(complete(vec3(look.get("turn").mul(uv()), look.get("cell").x)).code), [[52, 24, 2], [52, 26, 2], [52, 28, 2]]);
  assert.match(complete(vec3(look.get("cell"), look.get("id"))).code, /bitcast<vec2<i32>>\(rtStorage.*\n.* = rtStorage/);
  // A variable has the whole struct, whose type goes with the program.
  const whole = look.toVar(), f = complete(whole.get("tint").add(whole.get("whole").mul(vec4(1)).xyz));
  assert.equal(reads(f.code).length, 15);
  assert.match(f.helpers, /struct \w*Look \{/);
});

test("vectors of three and matrices have the stride of their buffer, and one read serves all uses", () => {
  const strides = (type: string, value: (e: Node) => Node) => reads(complete(value(instancedArray(4, type).element(instanceIndex))).code);
  assert.deepEqual(strides("vec3", e => e.mul(e.x).add(e)), [[4, 0, 3]]);
  assert.deepEqual(strides("mat2", e => vec3(e.mul(uv()), 0)), [[4, 0, 2], [4, 2, 2]]);
  assert.deepEqual(strides("mat3", e => e.mul(vec3(1)).add(e.mul(vec3(2)))), [[12, 0, 3], [12, 4, 3], [12, 8, 3]]);
  assert.deepEqual(strides("mat4", e => e.element(1).xyz), [[16, 0, 4], [16, 4, 4], [16, 8, 4], [16, 12, 4]]);
});

test("a write, an atomic value and a ninth buffer leave the slot out", () => {
  const values = instancedArray(4, "vec3"), counters = instancedArray(4, "uint").toAtomic();
  const why = (color: Node) => compile(color).dropped.map(d => d.needs.join(" ")).join(" ");
  assert.match(why(Fn(() => { values.element(instanceIndex).assign(vec3(1)); return vec3(1); })()), /a write to a storage buffer/);
  assert.match(why(vec3(counters.element(0))), /without atomics/);
  const sum = (n: number) => Array.from({ length: n }, () => attributeArray(4, "vec3").element(0)).reduce((a: Node, b: Node) => a.add(b));
  assert.equal(complete(sum(8)).storage!.length, 8);
  assert.match(why(sum(9)), /more than eight storage buffers/);
});

test("an attribute of each instance that is only on the GPU is a buffer of the geometry", () => {
  const tints = instancedArray(4, "vec3"), geometry = new T.PlaneGeometry();
  const gains = new T.StorageInstancedBufferAttribute(new Float32Array(4), 1);
  geometry.setAttribute("gain", gains);
  const f = complete(tints.toAttribute().mul(attribute("gain", "float")), geometry);
  assert.deepEqual(f.storage!.map(b => [b.node.value === tints.value || b.node.value === gains, b.attribute]), [[true, undefined], [true, "gain"]]);
  assert.equal(f.perObject, true);
});

test("a value of the instance keeps the level of a texture that it scales", () => {
  const map = new T.DataTexture(new Uint8Array(64), 4, 4), values = attributeArray(4, "vec2"), order = attributeArray(4, "uint");
  const read = (scale: Node) => complete(texture(map, uv().mul(scale)).rgb).code;
  assert.match(read(values.element(order.element(instanceIndex).mod(uint(4)))), /msample_grad\(/);
  assert.doesNotMatch(read(values.element(uv().x.mul(4).toUint())), /msample_grad\(/);
});

test("the view follows a swapped buffer, and a material that finds no room is without its buffer", () => {
  const limits = { maxTextureArrayLayers: 256, maxStorageBuffersPerShaderStage: 16 };
  const hits = new BounceMaterials({ shadowMap: {} } as T.WebGPURenderer, { limits } as GPUDevice, () => assert.fail("unexpected upload"));
  const geometry = new T.PlaneGeometry(), scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const materials = Array.from({ length: 6 }, () => {
    const node = attributeArray(4, "vec3");
    return { node, material: Object.assign(new T.MeshStandardNodeMaterial(), { colorNode: node.element(instanceIndex), roughnessNode: uv().x }) };
  });
  const bound = () => {
    hits.begin(scene, camera, ViewParams.create(), 0);
    const used = materials.map(({ material }) => hits.reserve(material, geometry, new T.Mesh(geometry, material)).info.fn!.used);
    return { used, buffers: [...(hits as unknown as { storage: T.BufferAttribute[] }).storage] };
  };
  const { used, buffers } = bound();
  assert.deepEqual(buffers, materials.slice(0, 5).map(m => m.node.value));
  assert.deepEqual(used.map(slots => slots.includes("colorNode")), [true, true, true, true, true, false]);
  assert.ok(used.every(slots => slots.includes("roughnessNode")));
  // (Holes that a ray cannot know leave the whole mesh out.)
  const cutout = Object.assign(new T.MeshBasicNodeMaterial({ alphaTest: 0.5 }), { opacityNode: attributeArray(4, "float").element(0) });
  assert.equal(hits.alphaIssue(cutout, geometry), "custom-alpha");
  materials[0]!.node.value = new T.StorageBufferAttribute(new Float32Array(16), 4);
  assert.equal(bound().buffers[0], materials[0]!.node.value);
  // The last one has its buffer again as soon as there is room.
  materials.splice(0, 2);
  assert.deepEqual(bound().used.map(slots => slots.includes("colorNode")), [true, true, true, true]);
});
