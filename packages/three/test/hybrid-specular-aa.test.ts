import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { texture, vec3 } from "three/tsl";
import { SpecularAA, specularMap } from "../src/hybrid/raster/specular-aa.ts";
import { checkHybridOptions } from "../src/hybrid/settings/options.ts";
import { createReceiver } from "../src/hybrid/view/receiver.ts";

test("specular sampling follows the actual grid, including independent axes", () => {
  assert.throws(() => checkHybridOptions({ specularAA: 1 as unknown as boolean }), /specularAA/);
  const aa = new SpecularAA();
  assert.equal(aa.begin(321,201,641,401), true);
  assert.equal(aa.begin(641,401,641,401), false);
  assert.equal(aa.begin(641,201,641,401), true);
  assert.equal(aa.begin(800,600,641,401), false);
});

test("reflection receivers respect sampling exclusions on the source", () => {
  const m = new T.MeshPhysicalMaterial();
  const guide = createReceiver(m);
  const map = new T.Texture();
  m.clearcoatNormalMap = map;
  assert.equal(specularMap(guide, map), true);
  m.emissiveMap = map;
  assert.equal(specularMap(guide, map), false);
  m.emissiveMap = null;
  m.transparent = true;
  assert.equal(specularMap(guide, map), false);
});

test("an authored normal keeps its own texture footprint on the camera and guide", () => {
  const m = new T.MeshStandardNodeMaterial();
  const map = m.normalMap = new T.Texture();
  const proxy = createReceiver(m);
  assert.equal(specularMap(proxy, map), true);
  m.normalNode = vec3(0,0,1);
  assert.equal(specularMap(m, map), false);
  assert.equal(specularMap(proxy, map), false);
});

test("specular gradients are limited to default fragment sampling of mapped materials", () => {
  const aa = new SpecularAA();
  aa.begin(320,200,640,400);
  const map = new T.Texture();
  map.channel = 1;
  const node = texture(map);
  for (const material of [new T.MeshStandardMaterial(), new T.MeshPhysicalNodeMaterial()]) {
    const builder = { material, shaderStage: "fragment" };
    assert.equal(aa.getTextureGradient(node,builder), null);
    material.normalMap = map;
    assert.equal(aa.getTextureGradient(node,builder)?.length, 2);
    assert.equal(aa.getTextureGradient(node,{ ...builder, shaderStage: "vertex" }), null);
    for (const context of [{ getUV: () => null }, { getTextureLevel: () => null }, { forceUVContext: true }])
      assert.equal(aa.getTextureGradient(node,{ ...builder, context }), null);
    material.normalMap = null;
    material.roughnessMap = map;
    assert.equal(aa.getTextureGradient(node,builder)?.length, 2);
    material.alphaMap = map;
    assert.equal(specularMap(material,map), false);
    material.alphaMap = null;
    material.map = map;
    assert.equal(specularMap(material,map), false);
    material.map = null;
    material.transparent = true;
    assert.equal(specularMap(material,map), false);
    material.transparent = false;
    const target = new T.RenderTarget();
    material.normalMap = target.texture;
    assert.equal(specularMap(material,target.texture), false);
    target.dispose();
    material.dispose();
  }
  map.dispose();
});
