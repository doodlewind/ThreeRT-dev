import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { mrt, output, time, uniform, uvec2, vec3, vec4, viewportTexture } from "three/tsl";
import { createReceiver, materialAlbedo, supportsAlbedo, syncReceiver } from "../src/hybrid/shared/receiver.ts";

test("opaque albedo keeps dielectric maps and vertex colors without changing reflection-only receivers", () => {
  const map = new T.Texture();
  const material = new T.MeshStandardMaterial({ map, metalness: 0, roughness: 1, vertexColors: true });
  assert.ok(supportsAlbedo(material));
  const reflection = createReceiver(material);
  syncReceiver(reflection, material, false);
  assert.equal(reflection.map, null);
  assert.equal(reflection.vertexColors, false);
  const albedo = createReceiver(material);
  syncReceiver(albedo, material, false, true);
  assert.equal(albedo.map, map);
  assert.ok(albedo.vertexColors);
  const version = albedo.version;
  material.color.setRGB(0, 0, 0);
  syncReceiver(albedo, material, false, true);
  assert.equal(albedo.version, version);
  assert.equal(albedo.color, material.color);
  material.map = null;
  material.vertexColors = false;
  syncReceiver(albedo, material, false, true);
  assert.ok(albedo.version > version);
  assert.equal(albedo.map, null);
  assert.equal(albedo.vertexColors, false);
  reflection.dispose();
  albedo.dispose();
  material.dispose();
  map.dispose();
});

test("albedo accepts standard layers and declines custom or non-opaque lighting", () => {
  for (const material of [new T.MeshPhysicalMaterial(), new T.MeshPhysicalNodeMaterial()]) {
    material.clearcoat = 1;
    material.specularIntensity = 0;
    assert.ok(supportsAlbedo(material));
    for (const slot of ["transmission", "sheen", "iridescence", "anisotropy", "retroreflectivity", "diffuseRoughness"] as const) {
      material[slot] = 0.2;
      assert.equal(supportsAlbedo(material), false);
      material[slot] = 0;
    }
    material.transparent = true;
    assert.equal(supportsAlbedo(material), false);
    material.dispose();
  }
  class Custom extends T.MeshStandardNodeMaterial {}
  for (const m of [new T.MeshBasicMaterial(), new Custom(), new T.MeshStandardMaterial({ blending: T.AdditiveBlending })]) {
    assert.equal(supportsAlbedo(m), false);
    m.dispose();
  }
  const m = new T.MeshStandardNodeMaterial();
  m.outputNode = vec4(0);
  assert.equal(supportsAlbedo(m), false);
  m.outputNode = null;
  m.setupSpecular = () => {};
  assert.equal(supportsAlbedo(m), false);
  m.dispose();
});

test("albedo checks replay safety even for fully rough materials and does not run callbacks", () => {
  const m = new T.MeshStandardNodeMaterial();
  const mesh = new T.Mesh(new T.PlaneGeometry(), m);
  m.colorNode = vec3(time.sin());
  assert.ok(supportsAlbedo(m, mesh));
  let calls = 0;
  m.colorNode = vec3(uniform(0.2).onRenderUpdate(() => ++calls));
  assert.equal(supportsAlbedo(m, mesh), false);
  m.colorNode = null;
  m.maskNode = viewportTexture().r.greaterThan(0);
  assert.equal(supportsAlbedo(m, mesh), false);
  m.maskNode = null;
  mesh.onBeforeRender = () => { calls++; };
  assert.equal(supportsAlbedo(m, mesh), false);
  m.onBeforeRender = () => { calls++; };
  assert.equal(supportsAlbedo(m), false);
  assert.equal(calls, 0);
  m.dispose();
  mesh.geometry.dispose();
});

// Build the real fragment graph on the CPU. Only renderer initialization
// and the device's bind group cache are unnecessary for shader generation.
function fragment(source: T.Material) {
  const material = createReceiver(source);
  material.lights = material.fog = material.toneMapped = false;
  syncReceiver(material, source, false, true);
  material.mrtNode = mrt({ albedo: materialAlbedo(source) });
  const target = new T.RenderTarget(1, 1, { count: 2 });
  target.textures[0].name = "output";
  Object.assign(target.textures[1], { name: "albedo", format: T.RGIntegerFormat, type: T.UnsignedIntType });
  const renderer = new T.WebGPURenderer({ canvas: { width: 1, height: 1, style: {} } as HTMLCanvasElement });
  const outputs = mrt({ output, albedo: uvec2(0) });
  Object.assign(renderer, {
    getRenderTarget: () => target, getMRT: () => outputs,
    hasFeature: () => false, hasCompatibility: () => false,
    _bindings: { getSharedBindGroup: (group: unknown) => group },
  });
  const mesh = new T.Mesh(new T.PlaneGeometry(), material);
  const builder = new T.WGSLNodeBuilder(mesh, renderer) as T.WGSLNodeBuilder & {
    build(): void; scene: T.Scene; fragmentShader: string;
  };
  try {
    builder.camera = new T.PerspectiveCamera();
    builder.scene = new T.Scene();
    builder.build();
    return builder.fragmentShader;
  } finally {
    mesh.geometry.dispose();
    material.dispose();
    target.dispose();
    renderer.dispose();
  }
}

test("directional albedo writes two integer words, with a validity byte even for black surfaces", () => {
  const material = new T.MeshPhysicalNodeMaterial({ color: 0, specularIntensity: 0 });
  assert.ok(supportsAlbedo(material));
  const base = fragment(material);
  assert.match(base, /@location\( 1 \) m1 : vec2<u32>/);
  assert.equal(base.match(/pack4x8unorm\(/g)?.length, 2);
  assert.match(base, /packMaterialAlbedo\( vec4<f32>\( DiffuseContribution, Metalness \), vec4<f32>\( .*SpecularColorBlended.*SpecularF90.*?, 1\.0 \) \)/);
  assert.equal(base.match(/textureSampleLevel\(/g)?.length, 1);
  material.clearcoatNode = uniform(1);
  const coated = fragment(material);
  assert.equal(coated.match(/textureSampleLevel\(/g)?.length, 2);
  assert.match(coated, /= vec2<f32>\( ClearcoatRoughness, \w+ \);\s+\w+ = textureSampleLevel\(/);
  assert.match(coated, /dot\( clearcoatNormalView, positionViewDirection \)/);
  material.dispose();
});
