import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { numberedTextures } from "../src/tsl-textures.ts";

// (The types of three.js do not have a texture as a parameter of a function.)
const { Fn, positionLocal, sampler, texture, uv, wgslFn } = TSL as any;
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

test("a function without textures, or with a read that the table does not have, stays as it is", () => {
  for (const code of [
    "fn plain(x: f32) -> f32 { return x; } // a note",
    "fn four(map: texture_2d<f32>, s: sampler, p: vec2f) -> vec4f { return textureGather(0, map, s, p); }",
    "fn layer(map: texture_2d_array<f32>, s: sampler, p: vec2f) -> vec4f { return textureSampleLevel(map, s, p, 1, 0.0); }",
    "fn steep(map: texture_3d<f32>, s: sampler, p: vec3f) -> vec4f { return textureSampleGrad(map, s, p, p, p); }",
  ]) assert.equal(numberedTextures(code), code);
  assert.match(
    numberedTextures("fn beside(map: texture_3d<f32>, s: sampler, p: vec3f) -> vec4f { return textureSampleLevel(map, s, p, 1.0, vec3i(1)); }"),
    /sampleField\(map, p \+ vec3f\(vec3i\(1\)\) \/ vec3f\(fieldSize\(map, u32\(1\.0\)\)\), 1\.0\)/
  );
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
  const map = texture(new T.Texture()), layers = texture(new T.DataArrayTexture(new Uint8Array(8), 1, 1, 2));
  const gather = wgslFn("fn four(p: vec2f, map: texture_2d<f32>, s: sampler) -> vec3f { return textureGather(0, map, s, p).xyz; }");
  const layer = wgslFn("fn layer(p: vec2f, map: texture_2d_array<f32>, s: sampler) -> vec3f { return textureSampleLevel(map, s, p, 1, 0.0).xyz; }");
  for (const [node, reason] of [
    [gather(uv(), map, sampler(map)), /texture_2d/],
    [layer(uv(), layers, sampler(layers)), /texture_2d_array|array or depth/],
    [map.sample(uv()).gather(0).xyz, /four texels/],
  ]) {
    const m = new T.MeshStandardNodeMaterial();
    m.colorNode = node;
    m.roughnessNode = map.sample(uv()).x;
    const surface = compileNodeMaterial(m, options);
    assert.deepEqual(surface.used, ["roughnessNode"]);
    assert.deepEqual(surface.dropped.map(d => d.slot), ["colorNode"]);
    assert.match(surface.dropped[0]!.needs.join(), reason as RegExp);
    assert.doesNotMatch(surface.code, /_four|_layer|textureGather/);
  }
});
