import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { SunLight } from "three/addons/lights/SunLight.js";
import { LightLists } from "../src/hybrid/tables/lights/light-lists.ts";
import { isDirectLight, LightWriter, ShadowLayers } from "../src/hybrid/tables/lights/lights.ts";
import { lights, positionWorld, texture, uniform, vec3 } from "three/tsl";
import { LightingSelection, RegisteredLights } from "../src/hybrid/tables/materials/node-lights.ts";
import { mutePrepassCallbacks } from "../src/hybrid/passes/surfaces/prepass.ts";
import { compileNodeMaterial } from "../src/tsl.ts";
import { Light, lightKind } from "../src/hybrid/shared/light.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";

const frame = {
  object: null,
  material: null,
  renderer: null,
  time: 0,
  camera: new T.PerspectiveCamera(),
  scene: new T.Scene(),
};

test("shadow cameras inherit view layers or share one of three independent instance bits", () => {
  const selector = new ShadowLayers(),
    camera = new T.PerspectiveCamera();
  const first = new T.DirectionalLight(),
    second = new T.SpotLight(),
    third = new T.PointLight();
  const mesh = new T.Mesh();
  camera.layers.enable(5);
  selector.begin(camera);
  assert.equal(selector.light(first), 1);
  mesh.layers.set(5);
  assert.equal(selector.caster(mesh), 1);
  second.shadow.camera.layers.set(31);
  assert.equal(selector.light(second), 64);
  third.shadow.camera.layers.set(31);
  assert.equal(selector.light(third), 64);
  third.shadow.camera.layers.set(4);
  assert.equal(selector.light(third), 128);
  mesh.layers.set(31);
  mesh.layers.enable(4);
  assert.equal(selector.caster(mesh), 192);
  third.shadow.camera.layers.set(3);
  assert.equal(selector.light(third), 0);
  assert.equal(selector.overflow, true);
  selector.begin(camera);
  assert.equal(selector.overflow, false);
  assert.equal(selector.caster(mesh), 0);
});

test("SunLight uses its world position with infinite range, including in a material-local list", () => {
  const parent = new T.Group(),
    sun = new SunLight(0xffffff, 3);
  parent.add(sun);
  parent.position.set(2, 0, 0);
  sun.position.set(1, 4, 0);
  sun.castShadow = true;
  sun.shadow.intensity = 0.5;
  assert.ok(isDirectLight(sun));
  assert.ok(!isDirectLight(new T.AmbientLight()));
  const writer = new LightWriter(),
    data = Light.create();
  writer.write(sun, data);
  assert.deepEqual(new Float32Array([...data.position, ...data.color, data.shadow]), new Float32Array([0.6, 0.8, 0, 3, 3, 3, 0.5]));
  assert.equal(data.kind, lightKind.distant);
  const lights = new LightLists();
  lights.begin();
  lights.scene.push(sun);
  lights.finishScene(new T.PerspectiveCamera());
  assert.deepEqual(lights.sceneMissing, []);
  assert.ok(lights.rows.bytes > 0);
  const directional = new T.DirectionalLight();
  directional.target.position.set(0, 1, -1);
  writer.write(directional, data);
  assert.deepEqual([...data.position], [0, 0, 1]);
});

test("registered lighting follows late and replaced textures and updates its live uniforms", () => {
  class Field extends T.Light {
    map: T.Texture | null = null;
  }
  class FieldNode extends T.AnalyticLightNode<Field> {
    gain = uniform(0);
    override update() {
      this.gain.value = this.light!.intensity;
      return undefined;
    }
    override setup(builder: T.NodeBuilder) {
      if (this.light!.map) {
        const context = builder.context as unknown as { irradiance: T.Node<"vec3"> };
        context.irradiance.addAssign(texture(this.light!.map, positionWorld.xz).rgb.mul(this.gain));
      }
      return null;
    }
  }
  Field.registerNode(FieldNode);
  const field = new Field(),
    registered = new RegisteredLights();
  assert.deepEqual(registered.get(field, frame), []);
  field.map = new T.Texture();
  const a = registered.get(field, frame)![0]!.program;
  assert.equal(a.textures[0], field.map);
  field.intensity = 7;
  assert.equal(registered.get(field, frame)![0]!.program, a);
  assert.equal(a.params(frame)[0], 7);
  field.map = new T.Texture();
  assert.equal(registered.get(field, frame)![0]!.program.textures[0], field.map);
  field.map = null;
  assert.deepEqual(registered.get(field, frame), []);
  field.castShadow = true;
  assert.equal(registered.get(field, frame), undefined);
  class Other extends T.Light {}
  class OtherNode extends T.AnalyticLightNode<Other> {
    override setup(builder: T.NodeBuilder) {
      void builder.renderer;
      return null;
    }
  }
  Other.registerNode(OtherNode);
  assert.equal(registered.get(new Other(), frame), undefined);
});

test("transient light setup failures retry without replacing the light or its texture", () => {
  class Deferred extends T.Light {
    ready = false;
  }
  let attempts = 0;
  class DeferredNode extends T.AnalyticLightNode<Deferred> {
    override setup(builder: T.NodeBuilder) {
      attempts++;
      if (!this.light!.ready) throw Error("light data pending");
      const context = builder.context as unknown as { irradiance: T.Node<"vec3"> };
      context.irradiance.addAssign(vec3(1, 0, 0));
      return null;
    }
  }
  Deferred.registerNode(DeferredNode);
  const light = new Deferred();
  const cache = new RegisteredLights();
  assert.equal(cache.get(light, frame), undefined);
  assert.match(cache.failure(light)!, /light data pending/);
  light.ready = true;
  const terms = cache.get(light, frame);
  assert.equal(terms?.length, 1);
  assert.equal(cache.failure(light), undefined);
  assert.equal(cache.get(light, frame), terms);
  assert.equal(attempts, 2);
});

test("an unsupported builder input does not recompile a light on every draw", () => {
  class Unsupported extends T.Light {}
  let attempts = 0;
  class UnsupportedNode extends T.AnalyticLightNode<Unsupported> {
    override setup(builder: T.NodeBuilder) {
      attempts++;
      void builder.renderer;
      return null;
    }
  }
  Unsupported.registerNode(UnsupportedNode);
  const light = new Unsupported();
  const cache = new RegisteredLights();
  assert.equal(cache.get(light, frame), undefined);
  assert.equal(cache.get(light, frame), undefined);
  assert.match(cache.failure(light)!, /unsupported light input renderer/);
  assert.equal(attempts, 1);
});

test("a failed uniform update clears its diagnostic on recovery without recompiling the light", () => {
  class Pulsing extends T.Light {}
  let ready = false,
    builds = 0;
  class PulsingNode extends T.AnalyticLightNode<Pulsing> {
    override setup(builder: T.NodeBuilder) {
      builds++;
      const context = builder.context as unknown as { irradiance: T.Node<"vec3"> };
      context.irradiance.addAssign(vec3(1, 1, 1));
      return null;
    }
    override update() {
      if (!ready) throw Error("waiting for uniform");
      return undefined;
    }
  }
  Pulsing.registerNode(PulsingNode);
  const cache = new RegisteredLights(),
    light = new Pulsing();
  assert.equal(cache.get(light, frame), undefined);
  assert.match(cache.failure(light)!, /light update.*waiting for uniform/);
  ready = true;
  assert.equal(cache.get(light, frame)?.length, 1);
  assert.equal(cache.failure(light), undefined);
  assert.equal(builds, 1);
});

test("an interrupted lighting selection retries on the next view and caches its success", () => {
  let ready = false,
    calls = 0;
  class DeferredMaterial extends T.MeshStandardNodeMaterial {
    override setupLighting(builder: T.NodeBuilder) {
      calls++;
      if (!ready) throw Error("lighting not ready");
      return super.setupLighting(builder);
    }
  }
  const cache = new LightingSelection();
  const material = new DeferredMaterial();
  const f = { ...frame, scene: new T.Scene().add(new T.AmbientLight()) };
  assert.equal(cache.select(material, f), undefined);
  assert.equal(cache.select(material, f), undefined);
  assert.match(cache.failure(material)!, /setupLighting.*lighting not ready/);
  ready = true;
  cache.begin();
  assert.equal(cache.select(material, f), null);
  assert.equal(cache.failure(material), undefined);
  cache.begin();
  assert.equal(cache.select(material, f), null);
  assert.equal(calls, 2);
});

test("additional parameter blocks preserve the path ABI and roll back an oversized graph", () => {
  const m = new T.MeshStandardNodeMaterial();
  const terms = Array.from({ length: 33 }, (_, i) => uniform(new T.Vector3(i + 1, 0, 0)));
  const graph = (n: number) => terms.slice(0, n).reduce<T.Node<"vec3">>((x, y) => x.add(y), vec3(0));
  m.colorNode = graph(31);
  const opts = { hybrid: { extraParameters: true } };
  const compiled = compileNodeMaterial(m, opts);
  assert.deepEqual(compiled.dropped, []);
  assert.equal(compiled.params(frame)[120], 31);
  assert.match(compiled.code, /properties\[u32\(m\.spill\[2\]\)\]\.mp\[6\]/);
  assert.ok(compileNodeMaterial(m).dropped.length);
  m.colorNode = graph(33);
  m.opacityNode = uniform(0.7);
  const fallback = compileNodeMaterial(m, opts);
  assert.match(fallback.dropped[0]!.needs.join(" "), /128 parameter/);
  assert.equal(fallback.params(frame)[0], 0.7);
});

test("inherited lighting accepts only a delegated model with a subset of the scene lights", () => {
  class Filter extends T.MeshStandardNodeMaterial {
    override setupLighting(builder: T.NodeBuilder) {
      const b = builder as T.NodeBuilder & { lightsNode: T.LightsNode };
      const original = b.lightsNode;
      b.lightsNode = lights(original.getLights().filter(l => !(l instanceof T.PointLight)));
      try {
        return super.setupLighting(builder);
      } finally {
        b.lightsNode = original;
      }
    }
  }
  class Blend extends Filter {
    override setupLighting(builder: T.NodeBuilder) {
      return (super.setupLighting(builder) as T.Node<"vec3">).mul(0.5);
    }
  }
  const ambient = new T.AmbientLight(),
    point = new T.PointLight();
  const m = new Filter(),
    selector = new LightingSelection();
  const f = { ...frame, scene: new T.Scene().add(ambient, point) };
  const selected = selector.select(m, f);
  assert.deepEqual(selected?.getLights(), [ambient]);
  selector.begin();
  assert.equal(selector.select(m, f), selected);
  assert.equal(selector.select(new Blend(), f), undefined);
  point.visible = false;
  selector.begin();
  assert.equal(selector.select(m, f), null);
});

test("private prepass callbacks restore own and inherited descriptors after an exception", () => {
  let count = 0;
  class Mesh extends T.Mesh {
    override onBeforeRender() {
      count++;
    }
  }
  const mesh = new Mesh();
  mesh.onAfterRender = () => {
    count++;
  };
  const own = Object.getOwnPropertyDescriptor(mesh, "onAfterRender");
  assert.throws(() => {
    const restore = mutePrepassCallbacks(mesh);
    try {
      mesh.onBeforeRender();
      assert.equal(mesh.onAfterRender, T.Object3D.prototype.onAfterRender);
      throw Error("interrupted");
    } finally {
      restore?.();
    }
  }, /interrupted/);
  assert.equal(count, 0);
  assert.ok(!Object.hasOwn(mesh, "onBeforeRender"));
  assert.deepEqual(Object.getOwnPropertyDescriptor(mesh, "onAfterRender"), own);
  mesh.onBeforeRender();
  assert.equal(count, 1);
});
