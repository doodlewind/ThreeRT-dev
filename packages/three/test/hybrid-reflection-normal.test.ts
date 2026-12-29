import { surfaceLayout } from "../src/hybrid/passes/surfaces/gbuffer.ts";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { positionWorld, vec3 } from "three/tsl";
import { NormalMaterials } from "../src/hybrid/passes/surfaces/prepass.ts";


test("the reflection attachment coexists with vertex motion, shadow origins and moving roughness", () => {
  const material = new T.MeshPhysicalNodeMaterial();
  const geo = new T.PlaneGeometry();
  const pass = new NormalMaterials();
  const delta = vec3(0, 1, 0);
  material.normalNode = vec3(.1, 0, 1).normalize();
  material.roughnessNode = positionWorld.x.abs().saturate();
  material.receivedShadowPositionNode = positionWorld;
  pass.begin(surfaceLayout({ origins: true, vertexMotion: true, guide: true }), { reflectionSurfaces: new Set([material]) });
  const draw = () => pass.get(material, geo, false, undefined, false, { delta });
  const first = draw();
  for (const name of ["shadowDelta", "vertexDelta", "reflectionSurface"]) assert.ok(first.mrtNode?.has(name));
  material.receivedShadowPositionNode = null;
  assert.equal(first, draw());
  assert.ok(!first.mrtNode?.has("shadowDelta"));
  assert.ok(first.mrtNode?.has("vertexDelta"));
  assert.ok(first.mrtNode?.has("reflectionSurface"));
  pass.end();
  pass.begin(surfaceLayout({ origins: true, vertexMotion: true }));
  assert.ok(!draw().mrtNode?.has("reflectionSurface"));
  pass.end();
  pass.dispose();
  material.dispose();
  geo.dispose();
});
