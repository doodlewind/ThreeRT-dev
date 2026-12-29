import { displaySurface, fitsSurface, normalTarget, surfaceLayout } from "../src/hybrid/passes/surfaces/gbuffer.ts";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { context, Fn, time, uniform, vec3, vec4, viewportTexture } from "three/tsl";
import { NormalMaterials, paneMRT } from "../src/hybrid/passes/surfaces/prepass.ts";
import { HitTextures } from "../src/hybrid/tables/textures/surface.ts";
import { ownsEnvironment, reflectionInput, lightUse, packReceiver, receiverRoughness, skyRatio, tracedSky, usesLight, zeroReflection } from "../src/hybrid/shared/receiver.ts";
import { knownReach } from "../src/hybrid/tables/lights/lights.ts";
import { rayTracingOptions } from "../src/hybrid/settings/options.ts";
import { MotionTable } from "../src/hybrid/tables/motion.ts";

test("each material says what it does with the visibility of a light", () => {
  const object = new T.Mesh(), { front, both, raw } = lightUse;
  for (const Kind of [T.MeshStandardMaterial, T.MeshPhysicalMaterial, T.MeshLambertMaterial, T.MeshPhongMaterial,
    T.MeshLambertNodeMaterial, T.MeshPhongNodeMaterial]) assert.equal(usesLight(new Kind(), object), front);
  for (const m of [new T.MeshStandardNodeMaterial(), new T.MeshPhysicalNodeMaterial()]) {
    m.normalNode = vec3(0, 0, 1);
    m.roughnessNode = uniform(0.5);
    assert.equal(usesLight(m, object), front);
    m.receivedShadowNode = Fn(() => vec3(1));
    assert.equal(usesLight(m, object), raw);
    m.receivedShadowNode = null;
    m.receivedShadowPositionNode = vec3(1);
    assert.equal(usesLight(m, object), raw);
    m.receivedShadowPositionNode = null;
    m.setupLightingModel = () => { throw new Error("custom lighting"); };
    assert.equal(usesLight(m, object), raw);
  }
  for (const toon of [new T.MeshToonMaterial(), new T.MeshToonNodeMaterial()]) assert.equal(usesLight(toon, object), both);
  const scattering = new T.MeshSSSNodeMaterial();
  assert.equal(usesLight(scattering, object), front);
  scattering.thicknessColorNode = vec3(1);
  assert.equal(usesLight(scattering, object), both);
  class Special extends T.MeshStandardNodeMaterial {}
  for (const custom of [new Special(), new T.ShadowMaterial(), new T.ShadowNodeMaterial()]) assert.equal(usesLight(custom), raw);
  // The prepass holds the width of the lobe next to it, exactly in a half float.
  assert.equal(packReceiver(new T.MeshBasicMaterial()), -1);
  assert.equal(packReceiver(new T.MeshStandardMaterial({ roughness: 0.5 })), 0.5);
  assert.equal(packReceiver(new T.MeshToonMaterial()), 3);
  assert.equal(packReceiver(new T.ShadowMaterial()), 5);
});

test("only range, cone and color bound a light without nodes of its own", () => {
  for (const light of [new T.DirectionalLight(), new T.PointLight(), new T.SpotLight()]) {
    assert.equal(knownReach(light), true);
    assert.equal(knownReach(Object.assign(light, { colorNode: vec3(1) })), false);
  }
  assert.equal(knownReach(new T.ProjectorLight()), false);
});

test("the per-view guide switch preserves reflection samples and rejects non-booleans", () => {
  const options = rayTracingOptions({ reflectionGuide: false, reflectionSamples: 3 });
  assert.equal(options.reflectionGuide, false);
  assert.equal(options.reflectionSamples, 3);
  assert.throws(() => rayTracingOptions({ reflectionGuide: "false" as never }), /reflectionGuide/);
});

test("named MRT layouts keep stable identities and motion addresses", () => {
  assert.ok(paneMRT.has("output"));
  const layouts = new Set<typeof paneMRT>([paneMRT]);
  for (const origins of [false, true])
    for (const vertexMotion of [false, true])
      for (const guide of [false, true])
        for (const albedo of [false, true]) {
          const request = { origins, vertexMotion, guide, albedo };
          const layout = surfaceLayout(request);
          const target = normalTarget(layout);
          const names = [
            "output",
            ...(origins ? ["shadowDelta"] : []),
            ...(vertexMotion ? ["vertexDelta"] : []),
            ...(guide ? ["reflectionSurface"] : []),
            ...(albedo ? ["materialAlbedo"] : []),
          ];
          assert.deepEqual(target.textures.map(t => t.name), names);
          for (const key of ["shadowDelta", "vertexDelta", "reflectionSurface", "materialAlbedo"] as const)
            assert.equal(target[key], target.textures.find(t => t.name === key));
          if (albedo) {
            assert.equal(target.materialAlbedo!.type, T.UnsignedIntType);
            assert.equal(target.materialAlbedo!.format, T.RGIntegerFormat);
          }
          assert.equal(layout.bytesPerSample, 8 * names.length);
          assert.ok(!layouts.has(layout.mrt));
          layouts.add(layout.mrt);
          for (const name of names) assert.ok(layout.mrt.has(name));
          assert.equal(surfaceLayout(request), layout);
          target.dispose();
        }
  assert.equal(layouts.size, 17);
});

test("display guides respect negotiated demand and both attachment limits", () => {
  const base = surfaceLayout({ origins: true, vertexMotion: true, guide: true });
  const limits = { maxColorAttachments: 5, maxColorAttachmentBytesPerSample: 40 };
  const full = displaySurface(base, limits, true, true);
  assert.ok(full.albedo && full.guide && full.origins && full.vertexMotion);
  assert.ok(fitsSurface(full, limits));
  assert.equal(displaySurface(base, limits, false, true), base);
  assert.equal(displaySurface(base, limits, true, false), base);
  assert.equal(displaySurface(base, { ...limits, maxColorAttachments: 4 }, true, true), base);
  assert.equal(displaySurface(base, { ...limits, maxColorAttachmentBytesPerSample: 32 }, true, true), base);
});

test("a mapped or animated roughness can differ per pixel without rewriting any motion rows", () => {
  const geo = new T.PlaneGeometry();
  const map = new T.DataTexture(new Uint8Array([0, 32, 0, 255]), 1, 1);
  const mapped = new T.MeshStandardMaterial({ roughness: 1, roughnessMap: map });
  const node = new T.MeshStandardNodeMaterial();
  const value = uniform(1);
  node.roughnessNode = value;
  const motion = new MotionTable(true);
  motion.classifyReflections = true;
  const mesh = new T.Mesh(geo, node);
  const prepass = new NormalMaterials();
  prepass.begin(surfaceLayout({ guide: true }), { reflectionSurfaces: new Set<T.Material>([mapped, node]) });
  motion.begin();
  const row = motion.register(mesh, 1);
  assert.equal(row.skipReflection, false);
  const a = prepass.get(mapped, geo, false, motion);
  const b = prepass.get(node, geo, false, motion);
  assert.notEqual(a, b);
  assert.ok(a.mrtNode?.has("reflectionSurface"));
  assert.ok(b.mrtNode?.has("reflectionSurface"));
  assert.equal((a as T.MeshStandardNodeMaterial).roughnessMap, map);
  const before = b.version;
  value.value = 32 / 255;
  motion.begin();
  assert.equal(motion.register(mesh, 1).rewrite, false);
  assert.equal(prepass.get(node, geo, false, motion), b);
  assert.equal(b.version, before);
  assert.equal(node.version, 0);
  assert.equal(node.roughnessNode, value);
  prepass.end();
  prepass.dispose();
  motion.dispose();
  geo.dispose();
  map.dispose();
  mapped.dispose();
  node.dispose();
});

test("opaque dielectrics can omit base color until a change in metalness or coverage", () => {
  const map = new T.Texture();
  const m = new T.MeshStandardMaterial({
    roughness: 0.4,
    normalMap: map,
    vertexColors: true,
    map,
    metalnessMap: map,
  });
  const g = new T.PlaneGeometry();
  const normals = new NormalMaterials();
  normals.begin(surfaceLayout({ guide: true }), { reflectionSurfaces: new Set([m]) });
  const proxy = normals.get(m, g, false) as T.MeshStandardNodeMaterial;
  assert.equal(proxy.normalMap, map);
  assert.equal(proxy.map, null);
  assert.equal(proxy.vertexColors, false);
  assert.equal(proxy.metalnessMap, null);
  const version = proxy.version;
  m.metalness = 0.15;
  assert.equal(normals.get(m, g, false), proxy);
  assert.equal(proxy.map, map);
  assert.equal(proxy.vertexColors, true);
  assert.equal(proxy.metalnessMap, map);
  assert.ok(proxy.version > version);
  const bound = proxy.version;
  for (const strength of [0, 1, 0]) {
    m.metalness = strength;
    assert.equal(normals.get(m, g, false).version, bound);
    assert.equal(proxy.metalness, strength);
  }
  m.alphaTest = 0.5;
  const alpha = normals.get(m, g, false);
  assert.equal(alpha.map, map);
  assert.equal(alpha.vertexColors, true);
  assert.equal(m.map, map);
  normals.end();
  normals.dispose();
  map.dispose();
  m.dispose();
  g.dispose();
});

test("metal base colors drive the pixel response, opaque dielectric albedo alone does not", () => {
  const t = new T.Texture();
  const m = new T.MeshStandardMaterial({ map: t, roughness: 0.5 });
  assert.equal(reflectionInput(m), "scalar");
  m.metalness = 1;
  assert.equal(reflectionInput(m), "surface");
  m.map = null;
  m.vertexColors = true;
  assert.equal(reflectionInput(m), "surface");
  const n = new T.MeshStandardNodeMaterial({ roughness: 0.5, metalness: 1 });
  n.colorNode = vec3(0.25);
  assert.equal(reflectionInput(n), "surface");
  n.dispose();
  m.dispose();
  t.dispose();
});

test("coated cutouts preserve their source graph, motion and custom shadow origin", () => {
  const m = new T.MeshPhysicalNodeMaterial({ roughness: 1, alphaTest: 0.4 });
  m.clearcoatNode = uniform(1);
  m.clearcoatRoughnessNode = uniform(0.05);
  m.normalNode = vec3(0, 0, 1);
  m.receivedShadowPositionNode = vec3(2, 1, 0);
  m.outputNode = vec4(1);
  const normals = new NormalMaterials();
  const g = new T.PlaneGeometry();
  normals.begin(surfaceLayout({ origins: true, vertexMotion: true, guide: true }), { reflectionSurfaces: new Set([m]) });
  const p = normals.get(m, g, true, undefined, false, { delta: vec3(0.2) });
  assert.equal(p.alphaTest, 0.4);
  assert.ok(p.mrtNode && p.mrtNode.has("reflectionSurface"));
  assert.ok(p.mrtNode.has("shadowDelta") && p.mrtNode.has("vertexDelta"));
  assert.ok(p.outputNode && p.outputNode !== m.outputNode);
  assert.equal(p.lights, false);
  assert.equal(m.mrtNode, null);
  normals.end();
  normals.dispose();
  m.dispose();
  g.dispose();
});

test("unknown camera variants remain conservative and application hooks own the final output", () => {
  class Custom extends T.MeshStandardNodeMaterial {
    override setupVariants(builder: T.NodeBuilder) {
      super.setupVariants(builder);
    }
  }
  const custom = new Custom();
  assert.ok(!zeroReflection(custom));
  custom.roughnessNode = uniform(0.1);
  assert.equal(reflectionInput(custom), "fallback");
  const m = new T.MeshStandardNodeMaterial();
  m.roughness = 0;
  assert.equal(receiverRoughness(m), 0);
  assert.equal(reflectionInput(m), "scalar");
  m.roughnessNode = uniform(0.2);
  assert.equal(reflectionInput(m), "surface");
  m.outputNode = vec4(0);
  assert.equal(reflectionInput(m), "surface");
  m.fragmentNode = vec4(0);
  assert.equal(reflectionInput(m), "none");
  m.fragmentNode = null;
  m.envNode = vec3(0.1);
  assert.equal(reflectionInput(m), "none");
  m.envNode = null;
  m.contextNode = context({ getOutput: (x: T.Node) => x });
  assert.equal(reflectionInput(m), "none");
  custom.dispose();
  m.dispose();
});

test("a custom F0 cannot give a unit-roughness base layer a nonzero reflection", () => {
  class Specular extends T.MeshStandardNodeMaterial {
    override setupSpecular() {
      super.setupSpecular();
    }
  }
  const m = new Specular({ roughness: 1 });
  assert.equal(reflectionInput(m), "zero");
  assert.ok(zeroReflection(m));
  m.roughnessNode = uniform(0.3);
  assert.equal(reflectionInput(m), "fallback");
  assert.ok(!zeroReflection(m));
  m.dispose();
});

test("material overrides and draw callbacks cannot prove a zero or override the scene environment", () => {
  const m = new T.MeshStandardNodeMaterial({ roughness: 1 });
  const mesh = new T.Mesh(new T.PlaneGeometry(), m);
  assert.ok(zeroReflection(m, mesh));
  mesh.onBeforeRender = () => {
    m.roughness = 0.2;
  };
  assert.equal(zeroReflection(m, mesh), false);
  assert.equal(reflectionInput(m, null, mesh), "fallback");
  assert.equal(m.roughness, 1);
  const scene = new T.Scene();
  assert.equal(tracedSky(scene, false), null);
  scene.environment = new T.Texture();
  assert.equal(tracedSky(scene, false), "unseen");
  assert.equal(tracedSky(scene, true), scene.environment);
  scene.environmentNode = vec3(0);
  assert.equal(tracedSky(scene, true), "unseen");
  assert.equal(reflectionInput(m, "unseen"), "none");
  scene.environment.dispose();
  mesh.geometry.dispose();
  m.dispose();
});

test("a map that is the sky of the scene leaves it to the rays", () => {
  const scene = new T.Scene(), sky = scene.environment = new T.Texture();
  const m = new T.MeshStandardMaterial({ roughness: 0.5, envMap: sky, envMapIntensity: 1.5 });
  assert.equal(ownsEnvironment(m, tracedSky(scene, true)), false);
  assert.equal(reflectionInput(m, tracedSky(scene, true)), "scalar");
  assert.equal(skyRatio(m, scene), 1.5);
  scene.environmentIntensity = 0.5;
  assert.equal(skyRatio(m, scene), 3);
  // The rays have no sky to make stronger.
  scene.environmentIntensity = 0;
  assert.equal(skyRatio(m, scene), 0);
  assert.ok(ownsEnvironment(m, tracedSky(scene, true)));
  scene.environmentIntensity = 1;
  assert.ok(ownsEnvironment(m, tracedSky(scene, false)), "the rays cannot read it");
  m.envMap = sky.clone();
  assert.ok(ownsEnvironment(m, tracedSky(scene, true)), "another map");
  assert.equal(skyRatio(m, scene), 0);
  const node = new T.MeshStandardNodeMaterial({ envMap: sky });
  node.envNode = vec3(1);
  assert.ok(ownsEnvironment(node, tracedSky(scene, true)), "its own node");
  assert.equal(ownsEnvironment(new T.MeshPhongMaterial(), "unseen"), false, "takes none");
  for (const x of [m, node, sky, m.envMap]) x.dispose();
});

test("camera replay rejects viewport reads and callbacks without executing them", () => {
  let updates = 0;
  const m = new T.MeshStandardNodeMaterial();
  m.roughnessNode = uniform(0.2)
    .onRenderUpdate(() => {
      updates++;
      return 0.4;
    })
    .add(0.1);
  assert.equal(reflectionInput(m), "fallback");
  assert.equal(updates, 0);
  const changing = uniform(0.3);
  m.roughnessNode = changing.add(0.1);
  assert.equal(reflectionInput(m), "surface");
  changing.onRenderUpdate(() => ++updates);
  m.needsUpdate = true;
  assert.equal(reflectionInput(m), "fallback");
  m.roughnessNode = viewportTexture().r;
  assert.equal(reflectionInput(m), "fallback");
  m.roughnessNode = time.sin().abs();
  assert.equal(reflectionInput(m), "surface");
  m.onBeforeRender = () => {
    updates++;
  };
  assert.equal(reflectionInput(m), "fallback");
  assert.equal(updates, 0);
  m.dispose();
});

test("two extra sampled guides share the stage limit without dropping prior texture bindings", () => {
  const device = {
    limits: { maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16, maxTextureArrayLayers: 256 },
  } as GPUDevice;
  const table = new HitTextures({} as T.WebGPURenderer, device, () => {
    throw Error("no upload");
  });
  table.begin();
  table.count = 12;
  assert.ok(table.reserveOrigin());
  assert.ok(table.reserveGuides(2));
  assert.equal(table.direct, 9);
  assert.equal(table.packed, 3);
  table.begin();
  table.count = 266;
  assert.ok(table.reserveOrigin());
  const before = table.direct;
  assert.ok(!table.reserveGuides(2));
  assert.equal(table.direct, before);
  assert.equal(table.packed, 256);
});
