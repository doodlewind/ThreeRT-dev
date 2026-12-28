import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { numberedTextures } from "../src/tsl-textures.ts";

// (The types of three.js do not have a texture as a parameter of a function.)
const { Fn, int, positionLocal, sampler, texture, uv, viewportDepthTexture, wgslFn } = TSL as any;
const options = { hybrid: { extraParameters: true, extraResources: true } };
const read = "fn read(p: vec2f, map: texture_2d<f32>, s: sampler) -> vec3f { return textureSampleLevel(map, s, p, 0.0).xyz; }";
const compact = (code: string) => code.replace(/\s+/g, " ").trim();

test("a function's reads of a texture become reads of the table, whatever stands around them", () => {
  assert.equal(
    compact(numberedTextures(`
      fn plain(x: f32) -> f32 { return x; }
      // textureSample(map (
      fn both(map: texture_2d<f32>, s: sampler, volume: texture_3d < f32 >, sky: texture_cube<f32>, p: vec3f) -> vec4f {
        let size = vec2f(textureDimensions(map));
        let near = textureSample(map, s, textureLoad(map, vec2u(p.xy * size), 0).xy);
        return near + textureSampleLevel(volume, s, p, plain(1.0)) + textureSample(sky, s, p) + inner(map, s, p.xy);
      }
      fn inner(map: texture_2d<f32>, s: sampler, p: vec2f) -> vec4f { return textureSampleBias(map, s, p, 1.5, vec2i(1, 0)); }`)),
    compact(`
      fn plain(x: f32) -> f32 { return x; }
      fn both(map: f32, s: f32, volume: f32, sky: f32, p: vec3f) -> vec4f {
        let size = vec2f(mapSize(map, u32(0)));
        let near = mapLevel(map, loadAt(map, vec2i(vec2u(p.xy * size)), u32(0)).xy, false, 0.0);
        return near + sampleField(volume, p, plain(1.0)) + cubeAt(sky, p, 0.0) + inner(map, s, p.xy);
      }
      fn inner(map: f32, s: f32, p: vec2f) -> vec4f { return mapLevel(map, p + vec2f(vec2i(1, 0)) / vec2f(mapSize(map, u32(1.5))), false, 1.5); }`)
  );
});

test("a function without textures, or with a read that no hit has, stays as it is", () => {
  for (const code of [
    "fn plain(x: f32) -> f32 { return x; } // a note",
    "fn four(map: texture_2d<f32>, s: sampler, p: vec2f, c: i32) -> vec4f { return textureGather(c, map, s, p); }",
    "fn whole(map: texture_2d<u32>, s: sampler, p: vec2f) -> vec4u { return textureGather(0, map, s, p); }",
    "fn samples(map: texture_multisampled_2d<f32>, p: vec2f) -> vec4f { return textureLoad(map, vec2i(p), 1); }",
    "fn store(map: texture_storage_2d<rgba8unorm, write>, p: vec2f) -> vec4f { textureStore(map, vec2i(p), vec4f(1)); return vec4f(1); }",
    "fn video(map: texture_external, s: sampler, p: vec2f) -> vec4f { return textureSampleBaseClampToEdge(map, s, p); }",
  ]) assert.equal(numberedTextures(code), code);
  assert.match(
    numberedTextures("fn beside(map: texture_3d<f32>, s: sampler, p: vec3f) -> vec4f { return textureSampleLevel(map, s, p, 1.0, vec3i(1)); }"),
    /sampleField\(map, p \+ vec3f\(vec3i\(1\)\) \/ vec3f\(fieldSize\(map, u32\(1\.0\)\)\), 1\.0\)/
  );
});

test("a function's reads of layers, integers and depths become calls for their kind", () => {
  for (const [type, code, read] of [
    ["texture_2d<f32>", "textureGather(2, map, s, p.xy)", "gatherAt2(map, p.xy)"],
    ["texture_2d_array<f32>", "textureSample(map, s, p.xy, 1)", "rtSampleLevel_2d_array_f32(map, p.xy, i32(1), 0.0)"],
    ["texture_2d_array<f32>", "textureSampleLevel(map, s, p.xy, u32(p.z), 2.0, vec2i(1, 0))",
      "rtSampleLevel_2d_array_f32(map, p.xy + vec2f(vec2i(1, 0)) / vec2f(rtDimensions_2d_array_f32(map, i32(2.0))), i32(u32(p.z)), f32(2.0))"],
    ["texture_2d_array<f32>", "textureSampleGrad(map, s, p.xy, 1, a, b)", "rtSampleGrad_2d_array_f32(map, p.xy, i32(1), a, b)"],
    ["texture_2d_array<f32>", "textureNumLayers(map)", "rtNumLayers_2d_array_f32(map)"],
    ["texture_2d_array<f32>", "textureGather(0, map, s, p.xy, 1)", "rtGather0_2d_array_f32(map, p.xy, i32(1))"],
    ["texture_2d_array<i32>", "textureLoad(map, vec2i(p.xy), 1, 0)", "rtLoad_2d_array_i32(map, vec2i(vec2i(p.xy)), i32(1), i32(0))"],
    ["texture_2d<u32>", "textureLoad(map, vec2u(p.xy), 0)", "rtLoad_2d_u32(map, vec2i(vec2u(p.xy)), i32(0))"],
    ["texture_3d<f32>", "textureLoad(map, vec3u(p), textureNumLevels(map) - 1)", "rtLoad_3d_f32(map, vec3i(vec3u(p)), i32(rtNumLevels_3d_f32(map) - 1))"],
    ["texture_3d<f32>", "textureSampleGrad(map, s, p, p, p)", "rtSampleGrad_3d_f32(map, p, p, p)"],
    ["texture_depth_2d", "textureLoad(map, vec2i(p.xy), 0)", "rtLoad_depth_2d(map, vec2i(vec2i(p.xy)), i32(0))"],
    ["texture_depth_2d", "textureSampleCompare(map, s, p.xy, 0.5)", "rtSampleCompareLevel_depth_2d(map, p.xy, 0.5)"],
    ["texture_depth_2d", "textureGather(map, s, p.xy)", "rtGather_depth_2d(map, p.xy)"],
    ["texture_depth_2d_array", "textureGatherCompare(map, s, p.xy, 1, 0.5)", "rtGatherCompare_depth_2d_array(map, p.xy, i32(1), 0.5)"],
    ["texture_depth_cube", "textureSampleCompareLevel(map, s, p, 0.5)", "rtSampleCompareLevel_depth_cube(map, p, 0.5)"],
  ]) {
    const wrap = (type: string, s: string, body: string) => `fn f(map: ${type}, s: ${s}, p: vec3f) { let x = ${body}; }`;
    const sampler = /Compare/.test(code!) ? "sampler_comparison" : "sampler";
    assert.equal(numberedTextures(wrap(type!, sampler, code!)), wrap("f32", "f32", read!));
  }
});

test("a hit hands over the slot of a texture, and a vertex program its binding", () => {
  const first = new T.Texture(), second = new T.Texture();
  const m = new T.MeshStandardNodeMaterial(), f = wgslFn(read);
  const handed = (t: T.Texture) => f(uv(), texture(t).setName("map"), sampler(t));
  m.roughnessNode = texture(first, uv()).x;
  m.colorNode = handed(second);
  m.emissiveNode = handed(first);
  m.positionNode = positionLocal.add(handed(second));
  const surface = compileNodeMaterial(m, options), vertex = surface.vertex!;
  assert.deepEqual(surface.dropped, []);
  assert.deepEqual([...surface.textures].sort((a, b) => a.id - b.id), [first, second]);
  for (const t of [first, second]) {
    assert.match(surface.code, new RegExp(`_read\\(.*, m\\.mt\\[0\\]\\.${"xy"[surface.textures.indexOf(t)]}, 0\\.0 \\)`));
  }
  assert.match(surface.helpers, /_read \( p: vec2f, map: f32, s: f32 \)/);
  assert.deepEqual(vertex.resources!.map(r => r.node.value), [second, second]);
  assert.match(vertex.code, /_read\(.*, vertexMap0, vertexSampler0 \)/);
  assert.match(vertex.helpers, /map: texture_2d<f32>, s: sampler/);
  for (const code of [surface.code, surface.helpers, vertex.code, vertex.helpers]) assert.doesNotMatch(code, /nodeUniform|rtTexture/);
});

test("a function with a layout takes a texture, and hands one over", () => {
  const map = texture(new T.Texture()), f = wgslFn(read);
  const inputs = [{ name: "p", type: "vec2" }];
  const m = new T.MeshStandardNodeMaterial();
  m.colorNode = Fn(([t, p]: any[]) => t.sample(p).xyz).setLayout({ name: "takes", type: "vec3", inputs: [{ name: "t", type: "texture" }, ...inputs] })(map, uv());
  m.emissiveNode = Fn(([p]: any[]) => f(p, map, sampler(map))).setLayout({ name: "gives", type: "vec3", inputs })(uv());
  const surface = compileNodeMaterial(m, options);
  assert.deepEqual(surface.dropped, []);
  assert.deepEqual(surface.used, ["colorNode", "emissiveNode"]);
  assert.equal(surface.textures.length, 1);
  assert.doesNotMatch(surface.code + surface.helpers, /nodeUniform|rtTexture|texture_2d/);
});

test("a read that a hit does not have costs its own slot, and says so", () => {
  const map = texture(new T.Texture()), plain = texture(new T.DataArrayTexture(new Uint8Array(8), 1, 1, 2));
  plain.value.minFilter = plain.value.magFilter = T.LinearFilter;
  const channel = wgslFn("fn four(p: vec2f, c: i32, map: texture_2d<f32>, s: sampler) -> vec3f { return textureGather(c, map, s, p).xyz; }");
  for (const [node, reason] of [
    [channel(uv(), int(1), map, sampler(map)), /texture_2d/],
    // (WGSL has no such read either.)
    [plain.sample(uv()).xyz, /a read of a texture/],
    [viewportDepthTexture().x, /screen/],
  ]) {
    const m = new T.MeshStandardNodeMaterial();
    m.colorNode = node;
    m.roughnessNode = map.sample(uv()).x;
    const surface = compileNodeMaterial(m, options);
    assert.deepEqual(surface.used, ["roughnessNode"]);
    assert.deepEqual(surface.dropped.map(d => d.slot), ["colorNode"]);
    assert.match(surface.dropped[0]!.needs.join(), reason as RegExp);
    assert.doesNotMatch(surface.code, /_four|textureGather/);
  }
});
