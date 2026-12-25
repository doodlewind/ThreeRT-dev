import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { checkHybridOptions } from "../src/hybrid/settings/options.ts";
import { context, vec3 } from "three/tsl";
import { directLights, type DirectHighlights } from "../src/hybrid/lights/highlights.ts";
import { LightLoop } from "../src/hybrid/lights/light-loop.ts";
import { KeepLookup } from "../src/hybrid/raster/overrides.ts";
import { SpecularAA } from "../src/hybrid/raster/specular-aa.ts";
import type { Builder } from "../src/three-compat.ts";
import { LightWriter, sourceRadius } from "../src/hybrid/lights/lights.ts";
import { Light } from "../src/hybrid/view/light.ts";

test("only standard point and spot sources change the standard light list", () => {
  assert.throws(() => checkHybridOptions({ finiteLightSpecular: 1 as unknown as boolean }), /finiteLightSpecular/);
  const renderer = {} as T.WebGPURenderer;
  const scene = new T.Scene(), camera = new T.PerspectiveCamera();
  const material = new T.MeshStandardNodeMaterial();
  const object = new T.Mesh(new T.PlaneGeometry(), material);
  const light = new T.PointLight();
  const lightsNode = new T.LightsNode().setLights([light]);
  const base = { renderer, scene, camera, material, object, context: {}, lightsNode };
  function setup(overrides: Partial<typeof base> = {}, visible = true, radius: number | undefined = 0) {
    const builder = { ...base, ...overrides };
    return directLights(builder, builder.lightsNode, { radius, visible });
  }
  assert.notEqual(setup(), lightsNode);
  const sun = new T.DirectionalLight();
  sun.userData.radius = 1;
  const distant = new T.LightsNode().setLights([sun]);
  assert.equal(setup({ lightsNode: distant }), distant);

  light.userData.radius = 0;
  const local = setup();
  assert.notEqual(local, lightsNode);
  assert.deepEqual(local.getLights(), [light]);
  const hidden = setup({ lightsNode: distant }, false);
  assert.notEqual(hidden, distant);
  assert.deepEqual(hidden.getLights(), [sun]);
  assert.equal(lightsNode.setupDirectLight, T.LightsNode.prototype.setupDirectLight);
  const custom = new T.MeshStandardNodeMaterial();
  custom.lightsNode = new T.LightsNode().setLights([new T.SpotLight()]);
  assert.equal(setup({ material: custom }), lightsNode);
  custom.lightsNode = null;
  custom.setupLightingModel = () => new T.PhysicalLightingModel();
  assert.equal(setup({ material: custom }), lightsNode);
  class CustomLights extends T.LightsNode {}
  const special = new CustomLights().setLights([light]);
  assert.equal(setup({ lightsNode: special }), special);
});

test("explicit radius agrees with shadow sampling while the implicit shadow default stays separate", () => {
  const light = new T.SpotLight();
  const writer = new LightWriter();
  const row = Light.create();
  const radius = () => { writer.write(light, row); return row.radius; };
  for (const value of [0, 0.25, 2, 2000]) {
    light.userData.radius = value;
    assert.equal(sourceRadius(light, 0), Math.min(1000, value));
    assert.equal(radius(), Math.fround(sourceRadius(light, 0)));
  }
  for (const value of [undefined, NaN, -1, Infinity, "1"]) {
    light.userData.radius = value;
    assert.equal(sourceRadius(light, 0), 0);
    assert.equal(radius(), Math.fround(writer.defaultRadius));
  }
});

// Build the camera shader on the CPU, as the hybrid pass installs its hooks.
function fragment(direct: DirectHighlights, light: T.Light | T.Light[] = new T.PointLight(), clearcoat = 1,
  overrides?: Map<T.Node, unknown>) {
  const material = new T.MeshPhysicalNodeMaterial({ clearcoat, normalMap: new T.DataTexture(new Uint8Array(4), 1, 1) });
  const mesh = new T.Mesh(new T.PlaneGeometry(), material);
  const target = new T.RenderTarget(1, 1);
  const renderer = new T.WebGPURenderer({ canvas: { width: 1, height: 1, style: {} } as HTMLCanvasElement });
  Object.assign(renderer, {
    getRenderTarget: () => target, getMRT: () => null,
    shadowMap: { enabled: true }, hasFeature: () => false, hasCompatibility: () => false,
    _bindings: { getSharedBindGroup: (group: unknown) => group },
  });
  const builder = new T.WGSLNodeBuilder(mesh, renderer) as T.WGSLNodeBuilder & {
    build(): void; scene: T.Scene; fragmentShader: string; lightsNode: T.LightsNode; context: object;
  };
  const lights = new T.LightsNode().setLights([light].flat());
  if (overrides) mesh.receiveShadow = true;
  const node = context({ overrideNodes: overrides ?? new Map([[lights, (b: Builder) => directLights(b, lights, direct)]]) });
  try {
    builder.camera = new T.PerspectiveCamera();
    builder.scene = new T.Scene();
    builder.lightsNode = lights;
    Object.assign(builder.context, (node as unknown as { value: object }).value);
    builder.build();
    return builder.fragmentShader;
  } finally {
    mesh.geometry.dispose();
    material.normalMap?.dispose();
    material.dispose();
    target.dispose();
    renderer.dispose();
  }
}

test("the camera shader widens local highlights in both lobes and leaves distant lights alone", () => {
  const calls = (code: string) => code.split("fn main(")[1]!.match(/diskSpecularWeight\(/g)?.length ?? 0;
  assert.equal(calls(fragment({ radius: 0, visible: true })), 2);
  assert.equal(calls(fragment({ radius: 0, visible: true }, new T.DirectionalLight())), 0);
  assert.equal(calls(fragment({ visible: true })), 0);
});

test("local lights share one copy of the BRDF in a loop", () => {
  const body = (code: string) => code.split("fn main(")[1]!;
  for (const [radius, coat] of [[undefined, 0], [undefined, 1], [0, 0], [0, 1]] as const) {
    const lights = [new T.PointLight(0xffffff, 1, 5), new T.SpotLight(), new T.PointLight()];
    const loop = new LightLoop(lights as (T.PointLight | T.SpotLight)[]);
    const slots: unknown[] = [];
    const code = body(fragment({ radius, visible: true, loop: { of: () => loop, shadow: (_, slot) => {
      slots.push(slot);
      return vec3(0.5);
    } } }, lights, coat));
    const start = code.search(/\bfor \(/), brdf = coat ? 2 : 1;
    assert.ok(start > 0, code);
    // Once for every lobe, whatever the number of lights, and nothing with a derivative inside.
    assert.equal(code.match(/\b(clearcoatSpecularDirect|directSpecular) = \( \1 \+/g)?.length, brdf);
    assert.equal(code.match(/diskSpecularWeight\(/g)?.length ?? 0, radius === undefined ? 0 : brdf);
    assert.ok(!/textureSample\(|dpdx\(/.test(code.slice(start)), "derivatives in the loop");
    for (const name of ["directDiffuse", "directSpecular", ...(coat ? ["clearcoatSpecularDirect"] : [])]) {
      const zeros = [...code.matchAll(new RegExp(`\\b${name} = vec3<f32>\\( 0\\.0`, "g"))];
      assert.equal(zeros.length, 1, name);
      assert.ok(zeros[0]!.index < start, name);
    }
    assert.equal(slots.length, 0, "the mesh does not receive shadows");
  }
  // A light of another kind keeps its own code.
  const sun = new T.DirectionalLight(), lamp = new T.PointLight(), loop = new LightLoop([lamp]);
  const both = body(fragment({ visible: true, loop: { of: () => loop, shadow: () => vec3(1) } }, [sun, lamp], 0));
  assert.equal(both.match(/\bdirectSpecular = \( directSpecular \+/g)?.length, 2);
});

test("the loop holds the lights that reach the view, with the slot of a traced shadow", () => {
  const camera = new T.PerspectiveCamera(60, 1, 0.1, 100);
  camera.coordinateSystem = T.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  camera.position.set(0, 0, 10);
  camera.updateMatrixWorld();
  const at = (light: T.PointLight | T.SpotLight, x: number, y: number, z: number) => {
    light.position.set(x, y, z);
    light.updateMatrixWorld();
    return light;
  };
  const off = at(new T.PointLight(0xffffff, 0, 5), 0, 0, 0);
  const behind = at(new T.PointLight(0xffffff, 1, 5), 0, 0, 30);
  const near = at(new T.PointLight(0xffffff, 2, 5, 1.5), 1, 2, 3);
  const endless = at(new T.PointLight(0x00ff00, 1, 0), 0, 0, 40);
  const cone = at(new T.SpotLight(0xffffff, 1, 20, 0.5, 0.5, 2), 0, 4, 0) as T.SpotLight;
  cone.target.updateMatrixWorld();
  cone.userData.radius = 0.25;
  const loop = new LightLoop([off, behind, near, endless, cone]);
  const writer = new LightWriter();
  writer.finiteLightSpecular = true;
  loop.update(camera, [cone, near], writer);
  assert.equal(loop.count.value, 3);
  const rows = loop.data.array as T.Vector4[], round = (v: T.Vector4) => v.toArray().map(x => +x.toFixed(4) + 0);
  assert.deepEqual(round(rows[0]!), [1, 2, -7, 5]);
  assert.deepEqual(round(rows[1]!), [2, 2, 2, 1.5]);
  assert.deepEqual(round(rows[2]!), [0, 0, 0, -2]);
  assert.deepEqual(round(rows[3]!), [-1, 1, 0.06, 0]);
  assert.deepEqual(round(rows[4]!), [0, 0, 30, 0]);
  assert.deepEqual(round(rows[5]!), [0, 1, 0, 2]);
  assert.equal(rows[7]!.y, -1);
  assert.deepEqual(round(rows[10]!), [0, 1, 0, +Math.cos(0.5).toFixed(4)]);
  assert.deepEqual(round(rows[11]!), [+Math.cos(0.25).toFixed(4), 0, 0.25, 0]);
});

test("lobe widths are filtered before the lighting model derives its energy terms", () => {
  const plain = fragment({ visible: true });
  const filtered = fragment({ visible: true, filter: new SpecularAA() });
  const widths = (code: string) => code.slice(0, code.indexOf("textureSampleLevel(")).match(/\bRoughness = /g)?.length;
  assert.equal(widths(filtered)! - widths(plain)!, 1);
});

test("a replaced light list keeps the traced shadows of its lights", () => {
  // The overrides of the hybrid pass: a shadow node is known once the list is built.
  class Shadows extends Map<T.Node, unknown> {
    readonly lists: DirectHighlights;
    constructor(lists: DirectHighlights, entries?: Map<T.Node, unknown>) { super(entries ?? []); this.lists = lists; }
    override get(node: T.Node): unknown {
      const known = super.get(node);
      if (known !== undefined) return known;
      let made: unknown;
      if (node instanceof T.LightsNode) made = (b: Builder) =>
        new KeepLookup(directLights(b, node, this.lists), entries => new Shadows(this.lists, entries));
      else if ((node as { isShadowNode?: boolean }).isShadowNode) made = () => vec3(0.625);
      if (made) this.set(node, made);
      return made;
    }
  }
  const lamp = new T.PointLight(), sun = new T.DirectionalLight();
  sun.castShadow = true;
  const loop = new LightLoop([lamp]);
  for (const direct of [{ radius: 0, visible: true }, { visible: true, loop: { of: () => loop, shadow: () => vec3(1) } }]) {
    const code = fragment(direct, [sun, lamp], 0, new Shadows(direct));
    assert.match(code, /0\.625/);
    assert.ok(!/texture_depth_2d/.test(code), "the shadow map is still read");
  }
});
