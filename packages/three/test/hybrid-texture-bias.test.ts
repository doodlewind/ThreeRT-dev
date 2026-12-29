import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { cubeTexture, float, positionWorld, texture, texture3D, uv, vec2 } from "three/tsl";
import { displayBias, TextureBias } from "../src/hybrid/passes/surfaces/texture-bias.ts";
import type { ReconstructionStatus } from "../src/three-compat.ts";

test("the textures of an enlarged picture have the detail of the display and what the upscaler gathers beyond it", () => {
  const bias = (method: ReconstructionStatus["method"], input: [number, number]) => displayBias({ method, reason: null, input }, 1600, 1000);
  for (const method of ["dlss", "dlss-rr", "fsr", "metalfx", "metalfx-denoised"] as const) {
    assert.equal(bias(method, [800, 500]), -2);
    assert.equal(bias(method, [1600, 1000]), -1);
  }
  assert.equal(bias("temporal", [800, 500]), -1.3);
  // The smaller axis decides.
  assert.equal(bias("dlss", [800, 1000]), -2);
  assert.equal(bias("dlss", [1600, 250]), -3);
});

type Setup = (material: T.MeshBasicNodeMaterial, map: T.Texture) => void;
type Hooks = { getTextureBias?: TextureBias["getTextureBias"]; getTextureGradient?: () => T.Node<"vec2">[] };

// Build the shaders on the CPU, as the hybrid pass installs its hooks.
function samples(setup: Setup, hooks: Hooks = { getTextureBias: new TextureBias().getTextureBias }) {
  const map = new T.Texture();
  map.image = { width: 4, height: 4 } as HTMLImageElement;
  const material = new T.MeshBasicNodeMaterial();
  setup(material, map);
  const mesh = new T.Mesh(new T.PlaneGeometry(), material);
  const target = new T.RenderTarget(1, 1);
  const renderer = new T.WebGPURenderer({ canvas: { width: 1, height: 1, style: {} } as HTMLCanvasElement });
  Object.assign(renderer, { getRenderTarget: () => target, getMRT: () => null, hasFeature: () => false, hasCompatibility: () => false,
    _bindings: { getSharedBindGroup: (group: unknown) => group } });
  const builder = new T.WGSLNodeBuilder(mesh, renderer) as T.WGSLNodeBuilder & {
    build(): void; scene: T.Scene; fragmentShader: string; vertexShader: string; context: object;
  };
  try {
    builder.camera = new T.PerspectiveCamera();
    builder.scene = new T.Scene();
    Object.assign(builder.context, hooks);
    builder.build();
    const calls = (code: string) => [...code.matchAll(/texture(?:Sample|Load|Gather)\w*\(.*/g)].map(m => m[0]);
    return { fragment: calls(builder.fragmentShader), vertex: calls(builder.vertexShader) };
  } finally {
    mesh.geometry.dispose();
    material.dispose();
    map.dispose();
    target.dispose();
    renderer.dispose();
  }
}

test("a sample gains the bias whatever its coordinates, and adds it to a bias of its own", () => {
  const maps: Setup[] = [
    (m, map) => { m.map = map; },
    (m, map) => { m.colorNode = texture(map); },
    (m, map) => { m.colorNode = texture(map, positionWorld.xz.mul(3)); },
    (m, map) => { m.colorNode = texture(map).sample(uv().mul(7)); },
    (m, map) => { m.alphaMap = map; m.alphaTest = 0.5; },
  ];
  for (const setup of maps) {
    const { fragment } = samples(setup);
    assert.equal(fragment.length, 1);
    assert.match(fragment[0]!, /^textureSampleBias\(.*, render\.\w+ \)/);
    assert.match(samples(setup, {}).fragment[0]!, /^textureSample\(/, "without an upscaler the shader is the application's");
  }
  assert.match(samples((m, map) => { m.colorNode = texture(map).bias(float(2)); }).fragment[0]!, /^textureSampleBias\(.*, \( render\.\w+ \+ 2\.0 \) \)/);
});

test("gradients shrink with the bias", () => {
  const own = samples((m, map) => { m.colorNode = texture(map).grad(vec2(0.25, 0), vec2(0, 0.25)); }).fragment[0]!;
  assert.match(own, /^textureSampleGrad\(/);
  assert.equal(own.match(/exp2\( render\.\w+ \)/g)?.length, 2);
  // Visible triangles have their gradients from the context.
  const context = samples((m, map) => { m.map = map; }, {
    getTextureBias: new TextureBias().getTextureBias, getTextureGradient: () => [vec2(0.25, 0), vec2(0, 0.25)],
  }).fragment[0]!;
  assert.match(context, /^textureSampleGrad\(/);
  assert.equal(context.match(/exp2\( render\.\w+ \)/g)?.length, 2);
});

test("samples with a level, and textures without levels or from another picture, stay as they are", () => {
  const same: Setup[] = [
    (m, map) => { m.colorNode = texture(map).level(float(1)); },
    (m, map) => { m.colorNode = texture(map).load(vec2(0)); },
    (m, map) => { m.colorNode = texture(map).gather(); },
    (m, map) => { map.minFilter = T.LinearFilter; m.colorNode = texture(map); },
    (m, map) => { map.minFilter = T.NearestFilter; m.colorNode = texture(map); },
    (m, map) => { map.minFilter = map.magFilter = T.NearestFilter; m.colorNode = texture(map); },
    (m, map) => { map.type = T.FloatType; m.colorNode = texture(map); },
    (m) => { m.colorNode = texture(Object.assign(new T.FramebufferTexture(4, 4), { minFilter: T.LinearMipmapLinearFilter, magFilter: T.LinearFilter })); },
    (m) => { m.colorNode = cubeTexture(new T.CubeTexture()); },
    (m) => { m.colorNode = texture3D(Object.assign(new T.Data3DTexture(new Uint8Array(4), 1, 1, 1), { minFilter: T.LinearMipmapLinearFilter, magFilter: T.LinearFilter })); },
    (m, map) => { Object.assign(m, { isShadowPassMaterial: true }); m.colorNode = texture(map); },
  ];
  for (const [i, setup] of same.entries()) {
    const { fragment } = samples(setup);
    assert.equal(fragment.length, 1, "case " + i);
    assert.doesNotMatch(fragment[0]!, /textureSampleBias|exp2/, "case " + i);
  }
  const { vertex, fragment } = samples((m, map) => {
    m.positionNode = texture(map).xyz;
    m.colorNode = texture(map);
  });
  assert.match(vertex[0]!, /^textureSampleLevel\(/);
  assert.match(fragment[0]!, /^textureSampleBias\(/);
});
