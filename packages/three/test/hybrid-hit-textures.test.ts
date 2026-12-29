import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { fieldsWGSL } from "../src/hybrid/tables/materials/fields.ts";
import { HitTextures } from "../src/hybrid/tables/textures/surface.ts";

// (The types of three.js know neither layers nor the comparison of a depth.)
const { int, ivec2, ivec3, storageTexture, texture, texture3D, textureLoad, textureSize, uv, uvec2, vec3 } = TSL as any;
type Node = any;
const linear = { minFilter: T.LinearFilter, magFilter: T.LinearFilter }, mips = { ...linear, minFilter: T.LinearMipmapLinearFilter };
const integers = { format: T.RGBAIntegerFormat, type: T.UnsignedIntType };
const layers = (more: object = {}) => Object.assign(new T.DataArrayTexture(new Uint8Array(4 * 4 * 4 * 3), 4, 4, 3), more);
const compared = (t: T.DepthTexture) => Object.assign(t, { compareFunction: T.LessCompare });
function compile(color: Node, hybrid: object = {}) {
  const m = new T.MeshStandardNodeMaterial();
  m.colorNode = color;
  return compileNodeMaterial(m, { hybrid: { extraParameters: true, extraResources: true, surfaceFootprint: true, ...hybrid } });
}

test("a hit reads layers, integers, depths and texels, each by the function of its kind", () => {
  const map = new T.Texture(), counts = Object.assign(new T.DataTexture(new Uint32Array(64), 4, 4), integers);
  const volume = Object.assign(new T.Data3DTexture(new Int32Array(8), 2, 2, 2), { format: T.RedIntegerFormat, type: T.IntType });
  const target = new T.RenderTarget(8, 8, { depthTexture: new T.DepthTexture(8, 8) }), written = new T.StorageTexture(4, 4);
  const stack = new T.RenderTarget(8, 8, { depth: 3 });
  for (const [color, ...reads] of [
    // The footprint of the ray gives the level.
    [texture(layers(mips), uv()).depth(int(1)).xyz, /rtSampleGrad_2d_array_f32\(m\.mt\[0\]\.x, .*, i32\(1\), .*uvPixel\[0\].*uvPixel\[1\]/],
    [texture(stack.texture, uv()).depth(2).xyz, /rtSampleGrad_2d_array_f32\(m\.mt\[0\]\.x, .*, i32\(2\)/],
    [texture(layers(mips), uv()).depth(2).level(1).xyz, /rtSampleLevel_2d_array_f32\(m\.mt\[0\]\.x, .*, i32\(2\), f32\(1\.0\)\)/],
    [texture(layers(linear), uv()).depth(1).gather(2).xyz, /rtGather2_2d_array_f32\(m\.mt\[0\]\.x, .*, i32\(1\)\)/],
    [textureLoad(layers(), ivec2(1, 2)).depth(2).xyz, /rtLoad_2d_array_f32\(m\.mt\[0\]\.x, vec2i\(.*\), i32\(2\), i32\(/],
    // three.js loads what it does not filter, with functions of its own for the edges.
    [texture(layers(), uv()).depth(1).xyz, /rtLoad_2d_array_f32\(.*tsl_coord_\w*.*rtDimensions_2d_array_f32/],
    [vec3(texture(counts, uv()).xyz), /rtLoad_2d_u32\(.*tsl_coord_\w*.*rtDimensions_2d_u32/],
    [vec3(texture3D(volume).load(ivec3(1)).x), /rtLoad_3d_i32\(m\.mt\[0\]\.x, vec3i\(/],
    [vec3(texture(target.depthTexture, uv()).x), /rtLoad_depth_2d\(m\.mt\[0\]\.x/],
    [vec3(texture(compared(new T.DepthTexture(8, 8)), uv()).compare(0.5)), /rtSampleCompareLevel_depth_2d\(m\.mt\[0\]\.x, .*, 0\.5\)/],
    [vec3(TSL.cubeTexture(compared(new T.CubeDepthTexture(8) as unknown as T.DepthTexture) as any, vec3(1) as any).compare(0.5 as any) as any), /rtSampleCompareLevel_depth_cube\(m\.mt\[0\]\.x, .*, 0\.5\)/],
    [texture(map, uv()).gather(1).xyz, /gatherAt1\(m\.mt\[0\]\.x, /],
    [textureLoad(target.texture, ivec2(1)).xyz, /loadAt\(m\.mt\[0\]\.x, /],
    [textureLoad(written, ivec2(1)).xyz, /loadAt\(m\.mt\[0\]\.x, /],
    [textureLoad(storageTexture(written).toReadOnly(), uvec2(1)).xyz, /loadAt\(m\.mt\[0\]\.x, /],
    [vec3(vec3(textureSize(texture(counts)), 0)), /rtDimensions_2d_u32\(m\.mt\[0\]\.x, i32\(/],
  ] as [Node, ...RegExp[]][]) {
    const f = compile(color);
    assert.deepEqual(f.dropped, []);
    assert.equal(f.textures.length, 1);
    for (const read of reads) assert.match(f.code, read);
    assert.doesNotMatch(f.code + f.helpers, /rtTexture|nodeUniform|\btexture[A-Z]\w*\s*\(/);
  }
});

test("floats that a device does not filter are read as texels, through the functions of the table", () => {
  const map = Object.assign(new T.DataTexture(new Float32Array(64), 4, 4, T.RGBAFormat, T.FloatType), linear);
  const read = texture(map, uv()).xyz;
  assert.match(compile(read, { float32Filterable: true }).code, /msample_grad\(m, 0u/);
  const f = compile(read, { float32Filterable: false });
  assert.deepEqual(f.dropped, []);
  assert.match(f.code, /loadAt\(m\.mt\[0\]\.x, /);
  assert.match(fieldsWGSL([{ type: "texture_2d<f32>", levels: 1 }], f.code), /case 9u: \{ return textureLoad\(fieldMap0, p, level\); \}/);
});

test("a program follows the node to another texture, and the depth of the screen stays out of reach", () => {
  const first = layers(), second = layers(), node = texture(first, uv()).depth(1), f = compile(node.xyz);
  assert.deepEqual(f.textures, [first]);
  node.value = second;
  assert.deepEqual(f.textures, [second]);
  for (const screen of [TSL.viewportDepthTexture(), TSL.viewportSharedTexture()]) {
    assert.match(compile(vec3((screen as Node).x)).dropped[0]!.needs.join(), /screen/);
  }
});

test("the shader has the reads that its programs ask for, with a case for each texture of the shape", () => {
  const fields = ["texture_2d_array<f32>", "texture_depth_2d", "texture_2d_array<f32>", "texture_2d<u32>", "texture_3d<f32>"].map((type, i) => ({ type, levels: i + 1 }));
  const wgsl = fieldsWGSL(fields, `rtSampleGrad_2d_array_f32(m.mt[0].x, p, i32(1), dx, dy) rtLoad_2d_u32(a, b, c)
    rtSampleCompareLevel_depth_2d(a, p, 0.5) rtNumLevels_2d_array_f32(a) rtLoad_2d_u32(a, b, c)`);
  assert.deepEqual([...wgsl.matchAll(/fn (rt\w+)/g)].map(m => m[1]),
    ["rtLoad_2d_u32", "rtNumLevels_2d_array_f32", "rtSampleCompareLevel_depth_2d", "rtSampleGrad_2d_array_f32"]);
  // Layers and the volume have a sampler here, the depth one that compares, and the integers none.
  assert.deepEqual([...wgsl.matchAll(/var (fieldSampler\d|fieldCompare\d)/g)].map(m => m[1]), ["fieldSampler0", "fieldCompare1", "fieldSampler2", "fieldSampler4"]);
  const grad = /fn rtSampleGrad_2d_array_f32[\s\S]*?\n}/.exec(wgsl)![0];
  assert.deepEqual([...grad.matchAll(/case (\d+)u: \{ return textureSampleGrad\(fieldMap(\d)/g)].map(m => [m[1], m[2]]), [["9", "0"], ["11", "2"]]);
  assert.match(wgsl, /fn rtLoad_2d_u32\(slot: f32, p: vec2i, level: i32\) -> vec4<u32>/);
  assert.match(wgsl, /case 9u: \{ return 1u; \}\s+case 11u: \{ return 3u; \}/);
  // Without such reads nothing is added.
  assert.doesNotMatch(fieldsWGSL([{ type: "texture_3d<f32>", levels: 1 }], "sampleField(a, p, 0.0)"), /\brt[A-Z]/);
});

test("eight textures have a binding of their own, and what the view draws into has none", t => {
  for (const [key, value] of Object.entries({ GPUBufferUsage: { COPY_DST: 8, STORAGE: 128 }, GPUTextureUsage: { TEXTURE_BINDING: 4 } })) {
    if (key in globalThis) continue;
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => { Reflect.deleteProperty(globalThis, key); });
  }
  const limits = { maxSampledTexturesPerShaderStage: 32, maxSamplersPerShaderStage: 16, maxTextureArrayLayers: 256, maxStorageBufferBindingSize: 1 << 20 };
  const device = { limits, createSampler: (s: GPUSamplerDescriptor) => s, createBuffer: ({ size }: GPUBufferDescriptor) => ({ size, destroy() {} }),
    queue: { writeBuffer() {} } } as unknown as GPUDevice;
  let current: T.RenderTarget | null = null;
  const renderer = { initTexture() {}, getRenderTarget: () => current } as unknown as T.WebGPURenderer;
  const image = { sampleCount: 1, dimension: "2d", depthOrArrayLayers: 1, usage: 4, format: "rgba8unorm", mipLevelCount: 3, width: 4, height: 4 };
  const depth = (t: T.Texture) => t instanceof T.DepthTexture;
  const maps = new HitTextures(renderer, device, t => ({ ...image, ...depth(t) && { format: "depth24plus-stencil8" },
    ...t instanceof T.DataArrayTexture && { depthOrArrayLayers: 3 }, ...t.type === T.UnsignedIntType && !depth(t) && { format: "rgba32uint" } }) as unknown as GPUTexture);
  t.after(() => maps.dispose());
  const target = new T.RenderTarget(4, 4, { depthTexture: compared(new T.DepthTexture(4, 4)) });
  const counts = Object.assign(new T.DataTexture(new Uint32Array(64), 4, 4), integers);
  maps.begin();
  assert.deepEqual([target.depthTexture!, counts, layers({ ...mips, anisotropy: 4, wrapS: T.RepeatWrapping }), counts].map(x => maps.add(x)), [-9, -10, -11, -10]);
  assert.deepEqual(maps.own, [{ type: "texture_depth_2d", levels: 3 }, { type: "texture_2d<u32>", levels: 3 }, { type: "texture_2d_array<f32>", levels: 3 }]);
  assert.equal(maps.volumes, 0);
  maps.upload();
  const found = maps.resources() as Record<string, GPUSamplerDescriptor>;
  assert.equal(found.fieldCompare0!.compare, "less");
  assert.ok(!found.fieldCompare1 && !found.fieldCompare2);
  assert.deepEqual([found.fieldSampler2!.maxAnisotropy, found.fieldSampler2!.addressModeU, found.fieldSampler2!.mipmapFilter], [4, "repeat", "linear"]);
  for (let i = 3; i < 8; i++) assert.equal(maps.add(layers()), -9 - i);
  assert.equal(maps.skipped, 0);
  assert.equal(maps.add(layers()), 0);
  assert.equal(maps.skipped, 1);
  current = target;
  maps.begin();
  assert.equal(maps.add(target.depthTexture!), 0);
  assert.equal(maps.add(counts), -9);
});
