import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { cubeTexture, normalWorld, pmremTexture, texture, uv, vec3 } from "three/tsl";
import { environmentBlock } from "../src/hybrid/tables/materials/environments.ts";
import { surfaceRevision } from "../src/hybrid/tables/materials/material-cache.ts";
import type { HitModel } from "../src/hybrid/tables/materials/models.ts";
import type { Surface } from "../src/hybrid/scene/sections.ts";
import { environmentAt as at } from "../src/hybrid/tables/materials/layout.ts";
import { environmentTexture } from "../src/three-compat.ts";
import { compileNodeMaterial } from "../src/tsl.ts";

const map = new T.Texture(), cube = new T.CubeTexture();
/** What Three filters by itself: it comes with its levels. */
const filtered = Object.assign(new T.CubeTexture(), { isPMREMTexture: true, mipmaps: [64, 32, 16, 8].map(width => ({ width, height: width })) });

function write(material: T.Material, model: HitModel, scene: T.Scene | null = null, computed = false, room = true) {
  const row = new Float32Array(104).fill(7), seen: T.Texture[] = [];
  const textures = { add: (t?: T.Texture | null) => t && room ? seen.push(t) : 0 };
  return { found: environmentBlock(material, model, computed, {} as T.WebGPURenderer, scene, textures, row), row: [...row.slice(0, 16)], seen };
}

test("a texture node is an environment like an envMap, and any other node runs at the hit", () => {
  const standard = new T.MeshStandardNodeMaterial(), basic = new T.MeshBasicNodeMaterial();
  assert.equal(environmentTexture(standard), null);
  standard.envMap = map;
  assert.equal(environmentTexture(standard), map);
  for (const [node, picture, pixels] of [[texture(map), map, map], [cubeTexture(cube), cube, cube], [pmremTexture(map), map, map],
    [cubeTexture(cube, normalWorld), cube, undefined], [texture(map).mul(2), undefined, undefined], [vec3(1), undefined, undefined]] as const) {
    standard.envNode = basic.envNode = node as unknown as T.Node<"vec3">;
    assert.equal(environmentTexture(standard), picture);
    assert.equal(environmentTexture(basic), pixels);
    const { used } = compileNodeMaterial(standard, { hybrid: {} });
    assert.deepEqual(used, picture ? [] : ["envNode"]);
    // Without another node it needs no program.
    assert.equal(surfaceRevision(standard as unknown as Surface, "derivatives" as never).nodes, !picture);
  }
  standard.envNode = texture(map) as unknown as T.Node<"vec3">;
  standard.colorNode = vec3(uv(), 0);
  assert.deepEqual(compileNodeMaterial(standard, { hybrid: {} }).used, ["colorNode"]);
});

test("a standard material reads the filtered copy of its environment, as strong and as turned as Three", () => {
  const material = new T.MeshStandardMaterial({ envMap: filtered, envMapIntensity: 2 }), scene = new T.Scene();
  material.envMapRotation.set(0, Math.PI / 2, 0);
  const { found, row, seen } = write(material, "standard", scene);
  assert.equal(found, true);
  assert.deepEqual(seen, [filtered]);
  assert.deepEqual([row[at.map], row[at.intensity], row[at.roughest], row[at.combine]], [1, 2, 3, 0]);
  const x = new T.Vector3(1, 0, 0).applyEuler(material.envMapRotation).toArray();
  // It turns the map, so a direction turns back.
  assert.deepEqual([row[at.turnX], row[at.turnY], row[at.turnZ]].map(v => Math.round(v!)), x.map(v => Math.round(v)));
  // The sky of the scene comes from the rays.
  scene.environment = filtered;
  assert.equal(write(material, "standard", scene).found, undefined);
  scene.environmentIntensity = 0;
  assert.equal(write(material, "standard", scene).found, true);
  assert.equal(write(material, "standard", null, false, false).found, false);
  assert.equal(write(new T.MeshStandardMaterial(), "standard", scene).found, undefined);
});

test("an environment node takes the strength and the turn of the scene", () => {
  const material = new T.MeshPhysicalNodeMaterial({ envMapIntensity: 5 }), scene = new T.Scene();
  material.envNode = pmremTexture(filtered) as unknown as T.Node<"vec3">;
  scene.environment = map;
  scene.environmentIntensity = 3;
  scene.environmentRotation.set(0, 0, Math.PI);
  const { found, row } = write(material, "physical", scene);
  assert.equal(found, true);
  assert.deepEqual([row[at.intensity], row[at.turnX], row[at.turnY + 1], row[at.turnZ + 2]].map(v => Math.round(v!)), [3, -1, -1, 1]);
  material.envNode = vec3(1) as unknown as T.Node<"vec3">;
  const computed = write(material, "physical", scene, true);
  assert.equal(computed.found, true);
  assert.deepEqual([computed.row[at.map], computed.row[at.intensity], computed.row[at.roughest], computed.row[at.combine]], [0, 3, 0, 0]);
});

test("the other materials combine a sharp environment with their color", () => {
  const material = new T.MeshBasicMaterial({ envMap: cube, reflectivity: 0.5, combine: T.MixOperation, specularMap: map });
  const { found, row, seen } = write(material, "unlit");
  assert.equal(found, true);
  assert.deepEqual(seen, [cube, map]);
  assert.deepEqual([at.map, at.combine, at.reflectivity, at.refractionRatio, at.specularMap].map(i => row[i]), [1, 2, 0.5, 0, 2]);
  const glass = new T.MeshPhongMaterial({ envMap: new T.CubeTexture([], T.CubeRefractionMapping), refractionRatio: 0.75 });
  assert.deepEqual([at.combine, at.reflectivity, at.refractionRatio, at.specularMap].map(i => write(glass, "phong").row[i]), [1, 1, 0.75, 0]);
  assert.equal(write(new T.MeshLambertMaterial({ envMap: cube }), "lambert", null, false, false).found, false);
  assert.equal(write(new T.MeshLambertMaterial({ envMap: cube }), "direct").found, false);
  // Three has no environment for these.
  assert.equal(write(Object.assign(new T.MeshToonMaterial(), { envMap: cube }), "toon").found, undefined);
});
