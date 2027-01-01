import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import {
  Discard,
  Fn,
  diffuseColor,
  float,
  positionWorld,
  uniform,
  uv,
  vec3,
  vec4,
  viewportTexture,
  wgslFn,
} from "three/tsl";
import { BounceMaterials, missingCoverage } from "../src/hybrid/tables/bounce.ts";
import { HybridInspector } from "../src/hybrid/tables/diagnostics.ts";
import { compileNodeMaterial } from "../src/tsl.ts";
import { type HitShader, traits } from "../src/hybrid/tables/materials/programs.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { hitAt } from "../src/hybrid/tables/materials/layout.ts";

function materials(visibilityOnly = false) {
  const hits = new BounceMaterials(
    { shadowMap: { transmitted: false } } as T.WebGPURenderer,
    { limits: { maxSampledTexturesPerShaderStage: 16, maxTextureArrayLayers: 256 } } as GPUDevice,
    () => {
      throw new Error("unexpected GPU query");
    },
    "hardware",
    false,
    visibilityOnly
  );
  hits.begin(new T.Scene(), new T.PerspectiveCamera(), ViewParams.create(), 0);
  return hits;
}

test("a shader that is there serves every view that asks for no more", () => {
  const hits = materials();
  const geometry = new T.PlaneGeometry();
  const cutout = (axis: "x" | "y") => {
    const material = new T.MeshBasicNodeMaterial({ alphaTest: 0.5 });
    material.opacityNode = uv()[axis];
    return new T.Mesh(geometry, material);
  };
  const first = cutout("x"), second = cutout("y");
  const gather = (meshes: typeof first[], more = 0) => {
    hits.begin(new T.Scene(), new T.PerspectiveCamera(), ViewParams.create(), 0);
    for (const mesh of meshes) hits.reserve(mesh.material, geometry, mesh);
    hits.ask(traits.candidates | more);
    hits.layout(1 << 20);
  };
  const serves = (ready: HitShader) => {
    if (ready.lack(hits.asked)) return false;
    hits.aim(ready);
    hits.assemble();
    return hits.shader === ready && hits.shaderKey.endsWith(ready.content);
  };
  const made = () => {
    hits.assemble();
    return hits.shader!;
  };
  gather([first]);
  const one = made();
  gather([first, second]);
  assert.equal(serves(one), false);
  const both = made();
  // Without one of them, and with a program that has come anew.
  for (const meshes of [[first], [second], [], [second, first]]) {
    gather(meshes);
    assert.ok(serves(both));
  }
  gather([second]);
  assert.equal(serves(one), false);
  gather([first], traits.groups);
  assert.equal(serves(both), false);
  const grouped = made();
  gather([first]);
  assert.ok(serves(grouped));
  hits.dispose();
  first.material.dispose();
  second.material.dispose();
  geometry.dispose();
});

test("a scene light diagnostic preserves the stage and disappears after the light is ready", () => {
  class Deferred extends T.Light {}
  let ready = false;
  class DeferredNode extends T.AnalyticLightNode<Deferred> {
    override setup(builder: T.NodeBuilder) {
      if (!ready) throw Error("waiting for data");
      const context = builder.context as unknown as { irradiance: T.Node<"vec3"> };
      context.irradiance.addAssign(vec3(1, 0, 0));
      return null;
    }
  }
  Deferred.registerNode(DeferredNode);
  const light = new Deferred(),
    hits = materials(),
    inspect = new HybridInspector();
  const mat = new T.MeshStandardMaterial(),
    mesh = new T.Mesh(new T.PlaneGeometry(), mat);
  const draw = () => {
    const params = ViewParams.create();
    hits.begin(new T.Scene(), new T.PerspectiveCamera(), params, 0);
    hits.sceneLight(light);
    hits.finishLights(new T.PerspectiveCamera());
    const row = inspect.record(mesh, mat, -1, 0, 6);
    hits.describe(inspect, row, mat, mesh.geometry, hits.reserve(mat, mesh.geometry, mesh).info);
    return row.issues.find(issue => issue.reason === "scene-light");
  };
  assert.match(draw()?.needs?.join(" ") ?? "", /light setup.*waiting for data/);
  ready = true;
  assert.equal(draw(), undefined);
  hits.dispose();
  mat.dispose();
  mesh.geometry.dispose();
});

test("an RGB-only derivative leaves an independent opacity mask in both ray paths", () => {
  for (const visibilityOnly of [false, true]) {
    const hits = materials(visibilityOnly);
    const m = new T.MeshBasicNodeMaterial();
    m.color.setRGB(0.25, 0.5, 0.75);
    m.map = new T.Texture();
    hits.textures.add = t => (t === m.map ? 7 : 0);
    m.alphaTest = 0.4;
    m.colorNode = Fn(() => positionWorld.dFdx().abs())();
    m.opacityNode = uv().x.mul(uniform(0.7));
    const mesh = new T.Mesh(new T.PlaneGeometry(), m);
    assert.equal(hits.alphaIssue(m, mesh.geometry), undefined);
    const { info, values } = hits.reserve(m, mesh.geometry, mesh);
    assert.equal(info.fn?.rgbFallback, visibilityOnly ? true : undefined);
    if (!visibilityOnly) {
      assert.match(info.fn!.code, /rtPixelDelta/);
      assert.doesNotMatch(info.fn!.coverageCode!, /rtPixelDelta/);
      assert.match(info.fn!.coverageCode!, /o\.opacity = o\.opacity \*/);
      hits.ask(traits.candidates);
      hits.assemble();
      // The helpers of the program come along; what counts is that no test uses them.
      assert.doesNotMatch(hits.coverage, /rtPixelDelta\(hit,[01]u\)/);
      hits.ask(traits.tintedShadows);
      hits.assemble();
      assert.match(hits.coverage, /rtPixelDelta\(hit,[01]u\)/);
    }
    assert.deepEqual(info.fn?.used, visibilityOnly ? ["opacityNode"] : ["colorNode", "opacityNode"]);
    assert.deepEqual([...values.slice(0, 3)], [0.25, 0.5, 0.75]);
    // The base map must not replace colorNode's implicit unit alpha.
    // Its alpha still participates in Three's shadow override.
    assert.equal(values[hitAt.map], -7);
    assert.match(info.fn!.code, /o\.opacity = o\.opacity \*/);
    assert.doesNotMatch(info.fn!.code, /dpdx/);
    const inspector = new HybridInspector();
    const row = inspector.record(mesh, m, -1, 0, 6);
    hits.describe(inspector, row, m, mesh.geometry, info);
    assert.equal(row.coverage, "partial");
    assert.equal(
      row.issues.some(i => i.slot === "colorNode" && i.needs?.some(s => s.includes("dFdx"))),
      visibilityOnly
    );
    const explanation = visibilityOnly ? "independent opacityNode" : "projected surface footprint";
    assert.ok(row.issues.some(i => i.reason === "approximation" && i.needs?.some(s => s.includes(explanation))));
    assert.equal(hits.dropped, 0);
    assert.equal(hits.partial, 1);
    hits.dispose();
    mesh.geometry.dispose();
    m.map.dispose();
  }
});

test("unavailable viewport feedback reports the responsible coverage slot", () => {
  const m = new T.MeshStandardNodeMaterial();
  m.alphaTest = 0.5;
  m.opacityNode = viewportTexture().a;
  const failed = missingCoverage(compileNodeMaterial(m, { hybrid: { extraResources: true } }));
  assert.equal(failed?.slot, "opacityNode");
  assert.match(failed!.needs.join(" "), /screen space|framebuffer/);
  assert.doesNotMatch(failed!.needs.join(" "), /is not a function/);
});

test("an over-budget RGB slot rolls its parameters back before opacity", () => {
  const m = new T.MeshStandardNodeMaterial();
  m.colorNode = Array.from({ length: 13 }, () => uniform(new T.Vector3(1, 2, 3))).reduce<T.Node<"vec3">>(
    (a, b) => a.add(b),
    vec3(0)
  );
  m.opacityNode = uniform(0.25);
  const fn = compileNodeMaterial(m, { hybrid: {} });
  assert.equal(fn.rgbFallback, true);
  assert.deepEqual(fn.used, ["opacityNode"]);
  assert.match(fn.dropped[0]!.needs.join(" "), /32 parameter/);
  assert.match(fn.code, /m\.mp\[0\]\.x/);
  assert.equal(compileNodeMaterial(m).rgbFallback, undefined);
});

test("RGBA, discarded fragments, shared writes and invalid opacity still reject the candidate", () => {
  const g = new T.PlaneGeometry();
  const hits = materials();
  const derivative = positionWorld.dFdy();
  const shared = float(0.7).toVar();
  const discardHelper = wgslFn("fn reject(x: vec3f) -> vec3f { discard; return x; }");
  const cases = [
    [vec4(derivative, 0.3), float(1)],
    [
      Fn(() => {
        Discard();
        return derivative;
      })(),
      float(1),
    ],
    [discardHelper(derivative) as T.Node<"vec3">, float(1)],
    [
      Fn(() => {
        shared.assign(0.3);
        return derivative;
      })(),
      shared,
    ],
    [
      Fn(() => {
        diffuseColor.a.assign(0.3);
        return derivative;
      })(),
      float(1),
    ],
    [derivative, diffuseColor.r],
    [derivative, uv().x.dFdx()],
  ] as const;
  for (const [color, opacity] of cases) {
    const m = new T.MeshBasicNodeMaterial();
    m.alphaTest = 0.5;
    m.colorNode = color;
    m.opacityNode = opacity;
    const fn = compileNodeMaterial(m, { hybrid: {} });
    assert.equal(fn.rgbFallback, undefined);
    assert.equal(hits.alphaIssue(m, g), "custom-alpha");
  }
  const m = new T.MeshBasicNodeMaterial();
  m.colorNode = derivative;
  m.opacityNode = float(0.8);
  m.maskNode = uv().x.dFdx().greaterThan(0.1);
  assert.equal(compileNodeMaterial(m, { hybrid: {} }).rgbFallback, undefined);
  assert.equal(hits.alphaIssue(m, g), "custom-alpha");
  hits.dispose();
  g.dispose();
});

test("coverage counts InstancedBufferGeometry including finite, empty and inferred draws", () => {
  const inspector = new HybridInspector();
  const g = new T.InstancedBufferGeometry();
  const m = new T.MeshBasicMaterial();
  const mesh = new T.Mesh(g, m);
  const copies = (o: T.Mesh) => inspector.record(o, m, -1, 0, 6, "position-instance").instances;
  assert.equal(copies(mesh), 1);
  g.setAttribute("offset", new T.InstancedBufferAttribute(new Float32Array(21), 3, false, 2));
  assert.equal(copies(mesh), 14);
  const data = new T.InstancedInterleavedBuffer(new Float32Array(12), 3, 3);
  g.setAttribute("phase", new T.InterleavedBufferAttribute(data, 1, 1));
  assert.equal(copies(mesh), 12);
  g.instanceCount = 6;
  assert.equal(copies(mesh), 6);
  g.instanceCount = 0;
  assert.equal(copies(mesh), 0);
  const batch = new T.InstancedMesh(new T.PlaneGeometry(), m, 5);
  assert.equal(copies(batch), 5);
  batch.count = 0;
  assert.equal(copies(batch), 0);
  batch.geometry.dispose();
  g.dispose();
});

test("changing reflection depth recompiles the indirect hit shader only across the single-segment boundary", () => {
  const hits = materials();
  hits.assemble(2,1);
  const single = hits.paths!("receivers");
  assert.match(single,/fn indirectSample/);
  assert.match(single,/step \+ 1u < segments && !specularRay/);
  assert.doesNotMatch(single,/!specularRay \|\| step \+ 1u </);
  hits.assemble(2,2);
  const multi = hits.paths!("receivers");
  assert.match(multi,/fn indirectSample/);
  assert.match(multi,/!specularRay \|\| step \+ 1u < 2u/);
  hits.assemble(2,4);
  assert.equal(hits.paths!("receivers"),multi);
  hits.assemble(2,1);
  assert.equal(hits.paths!("receivers"),single);
  hits.assemble(1,4);
  assert.doesNotMatch(hits.paths!("receivers"),/fn indirectSample/);
  hits.assemble(0,4);
  assert.doesNotMatch(hits.paths!("receivers"),/fn indirectSample/);
});
