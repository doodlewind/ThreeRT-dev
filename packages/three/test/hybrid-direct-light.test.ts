/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import {
  diffuseColor,
  float,
  fwidth,
  normalLocal,
  normalView,
  screenUV,
  specularColor,
  texture,
  texture3D,
  time,
  transformNormalToView,
  uniform,
  uv,
  vec3,
} from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { BounceMaterials } from "../src/hybrid/tables/bounce.ts";
import { HybridInspector } from "../src/hybrid/tables/diagnostics.ts";
import { hitModel, directLighting } from "../src/hybrid/tables/materials/models.ts";
import { SurfacePrograms } from "../src/hybrid/tables/materials/programs.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";

type LightData = Parameters<T.LightingModel["direct"]>[0];
const frame = { camera: new T.PerspectiveCamera(), scene: null, renderer: null, material: null, object: null, time: 0 };

class Painted extends T.LightingModel {
  strength = uniform(0.45);
  override direct({ lightColor, lightDirection, reflectedLight }: LightData) {
    const facing = normalView
      .dot(lightDirection as T.Node<"vec3">)
      .mul(0.5)
      .add(0.5);
    (reflectedLight.directDiffuse as T.Node<"vec3">).addAssign(
      diffuseColor.rgb
        .mul(facing)
        .mul(lightColor as T.Node<"vec3">)
        .mul(this.strength)
    );
    (reflectedLight.directSpecular as T.Node<"vec3">).addAssign(vec3(0.1));
  }
}

function material(model: T.LightingModel) {
  const m = new T.MeshLambertNodeMaterial();
  Object.assign(m, { setupLightingModel: () => model });
  return m;
}

test("custom direct lighting reads the shaded normal and albedo and preserves per-light accumulators", () => {
  const model = new Painted();
  const m = material(model);
  const fn = compileNodeMaterial(m, { hybrid: {} });
  assert.equal(hitModel(m, fn), "direct");
  assert.deepEqual(fn.used, ["setupLightingModel"]);
  assert.deepEqual(fn.dropped, []);
  assert.equal(fn.surface, true);
  assert.match(fn.directLighting!, /rtResponse\.diffuse = .*rtResponse\.diffuse.*rtSurface\.base/);
  assert.match(fn.directLighting!, /dot\( rtSurface\.normal, rtLightDirection \)/);
  assert.match(fn.directLighting!, /rtLightColor/);
  assert.match(fn.directLighting!, /rtResponse\.specular = .*rtResponse\.specular/);
  assert.equal(fn.params(frame)[0], 0.45);
  model.strength.value = 0.8;
  assert.equal(fn.params(frame)[0], 0.8);
  assert.equal(compileNodeMaterial(m).directLighting, undefined);
  assert.equal(hitModel(new T.MeshLambertNodeMaterial()), "lambert");
  const programs = new SurfacePrograms();
  programs.begin();
  const id = programs.use(fn);
  assert.equal(id, programs.use(compileNodeMaterial(material(new Painted()), { hybrid: {} })));
  assert.throws(() => programs.use({ ...fn, directLighting: "different" }), /same program name/);
  programs.finish();
  assert.match(programs.directCases(), /rtResponse/);
  assert.doesNotMatch(programs.cases(false), /rtResponse/);
});

test("a direct graph shares surface uniforms, textures and hit-local projection without a camera matrix per material", () => {
  const map = new T.Texture();
  const gain = uniform(0.25);
  class ScreenPaint extends T.LightingModel {
    override direct({ reflectedLight }: LightData) {
      (reflectedLight.directDiffuse as T.Node<"vec3">).addAssign(texture(map, screenUV).rgb.mul(gain).mul(time));
    }
  }
  const m = material(new ScreenPaint());
  m.colorNode = texture(map, uv()).mul(gain);
  m.normalNode = transformNormalToView(normalLocal);
  const fn = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(fn.dropped, []);
  assert.deepEqual(fn.textures, [map]);
  assert.equal(fn.params(frame).filter(Boolean).length, 1);
  assert.match(fn.code, /transpose\(object_matrix_inverse\(hit\)\).*vec4<f32>/);
  assert.match(fn.code, /o\.animated = true/);
  assert.match(fn.directLighting!, /params\.clipFromWorld/);
  assert.match(fn.approximations.join(" "), /screenUV/);
});

test("direct-only reads update the surface inputs without binding a field in visibility", () => {
  const field = new T.Data3DTexture(new Uint8Array(8), 2, 2, 2);
  class LitField extends T.LightingModel {
    override direct({ reflectedLight }: LightData) {
      const value = texture3D(field, vec3(uv(), time), 0).rgb;
      (reflectedLight.directDiffuse as T.Node<"vec3">).addAssign(value);
    }
  }
  const fn = compileNodeMaterial(material(new LitField()), { hybrid: {} });
  assert.deepEqual(fn.dropped, []);
  assert.equal(fn.inputs.time, true);
  assert.equal(fn.inputs.uv, true);
  assert.equal(fn.bindings?.fields, "lighting");
  assert.match(fn.directLighting!, /sampleField/);
  assert.match(fn.code, /o\.animated = true/);
});

test("unsupported lighting hooks and fragment derivatives retain other slots with a fallback diagnosis", () => {
  class Indirect extends Painted {
    override indirect() {}
  }
  class Derivative extends T.LightingModel {
    override direct({ reflectedLight }: LightData) {
      (reflectedLight.directDiffuse as T.Node<"vec3">).addAssign(vec3(fwidth(uv().x)));
    }
  }
  class NoResponse extends T.LightingModel {
    override direct() {}
  }
  class Broken extends T.LightingModel {
    override direct() {
      throw new Error("missing custom input");
    }
  }
  for (const [model, why] of [
    [new Indirect(), /only direct/],
    [new Derivative(), /fwidth/],
    [new NoResponse(), /write/],
    [new Broken(), /missing custom input/],
  ] as const) {
    const m = material(model);
    m.colorNode = vec3(0.3);
    const fn = compileNodeMaterial(m, { hybrid: {} });
    assert.equal(hitModel(m, fn), "fallback");
    assert.deepEqual(fn.used, ["colorNode"]);
    assert.equal(fn.directLighting, undefined);
    assert.equal(fn.dropped[0]?.slot, "setupLightingModel");
    assert.match(fn.dropped[0]!.needs.join(" "), why);
  }
});

test("custom lights reject read-only writes and unavailable lighting properties", () => {
  for (const mode of ["albedo", "light", "normal", "missing"]) {
    class Invalid extends T.LightingModel {
      override direct({ lightColor, reflectedLight }: LightData) {
        if (mode === "albedo") diffuseColor.rgb.assign(vec3(1));
        if (mode === "light") (lightColor as T.Node<"vec3">).mulAssign(2);
        if (mode === "normal") normalView.assign(vec3(1));
        const c = mode === "missing" ? specularColor.rgb : diffuseColor.rgb;
        (reflectedLight.directDiffuse as T.Node<"vec3">).addAssign(c);
      }
    }
    const m = material(new Invalid());
    const fn = compileNodeMaterial(m, { hybrid: {} });
    assert.equal(hitModel(m, fn), "fallback");
    assert.equal(fn.directLighting, undefined);
    assert.match(fn.dropped[0]!.needs.join(" "), mode === "missing" ? /SpecularColor/ : /read-only/);
  }
});

test("the dispatch is present only in views with a custom model and reports projected lighting as partial", () => {
  const renderer = { shadowMap: { transmitted: false } } as T.WebGPURenderer;
  const device = { limits: { maxSampledTexturesPerShaderStage: 16, maxTextureArrayLayers: 256 } } as GPUDevice;
  const hits = new BounceMaterials(renderer, device, () => {
    throw new Error("unexpected GPU query");
  });
  const geometry = new T.PlaneGeometry();
  const inspector = new HybridInspector();
  const inspect = (m: T.Material) => {
    const params = ViewParams.create();
    const scene = new T.Scene();
    scene.fog = new T.Fog(0xffffff, 0.5, 10);
    inspector.begin();
    hits.begin(scene, new T.PerspectiveCamera(), params, 0);
    assert.deepEqual([params.linearFog, params.fogStart, params.fogEnd], [1, 0.5, 10]);
    const mesh = new T.Mesh(geometry, m);
    const row = inspector.record(mesh, m, -1, 0, 6);
    const { info } = hits.reserve(m, geometry, mesh);
    hits.finishLights(new T.PerspectiveCamera());
    hits.describe(inspector, row, m, geometry, info);
    hits.assemble();
    return row;
  };
  class Gradient extends T.LightingModel {
    override direct({ reflectedLight }: LightData) {
      (reflectedLight.directDiffuse as T.Node<"vec3">).addAssign(vec3(screenUV, float(1)));
    }
  }
  const row = inspect(material(new Gradient()));
  assert.equal(row.hitModel, "direct");
  assert.equal(row.coverage, "partial");
  assert.equal(hits.partial, 1);
  assert.equal(hits.dropped, 0);
  assert.ok(hits.needs.physical & directLighting);
  assert.match(hits.paths!("receivers"), /fn directModel\(/);
  assert.match(hits.paths!("receivers"), /directModel\(point,props,program,m,l,color,custom\)/);
  assert.match(hits.paths!("receivers"), /color = lamp\.color \* attenuation \* mix/);
  assert.equal(inspect(new T.MeshLambertNodeMaterial()).coverage, "full");
  assert.doesNotMatch(hits.paths!("receivers"), /fn directModel\(/);
  assert.equal(hits.needs.physical & directLighting, 0);
  hits.dispose();
  geometry.dispose();
});
