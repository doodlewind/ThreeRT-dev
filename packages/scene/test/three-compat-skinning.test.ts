// three.js r188 parity for Bone / Skeleton / SkinnedMesh and morph targets (packages/scene/src/skinning.ts), and what
// the scene binding sends of a mesh that deforms: the same rig built with both libraries, posed the same way, vertex
// by vertex.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import * as RT from "../src/index.ts";

// (The same code builds the rig with either library: what it names is in both.)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Lib = any;

/** A strip of 2 x (SEG + 1) vertices along y held by three bones in a chain (at y = 0, 1, 2), with two morph targets. */
const SEG = 8;
function rig(L: Lib, relative: boolean) {
  const positions: number[] = [], normals: number[] = [], skinIndex: number[] = [], skinWeight: number[] = [], index: number[] = [];
  const bulge: number[] = [], lean: number[] = [], leanN: number[] = [];
  for (let k = 0; k <= SEG; k++) {
    const y = (k / SEG) * 3;
    for (const x of [-0.3, 0.3]) {
      positions.push(x, y, 0);
      normals.push(0, 0, 1);
      const b = Math.min(1, Math.floor(y)), f = y - b > 1 ? 1 : y - b;
      // (The vertex's two bones; a third weight on bone 2 near the top; one vertex without any weight.)
      const top = y > 2.5 ? 0.25 : 0;
      skinIndex.push(b, b + 1, 2, 0);
      skinWeight.push(...(k === 3 && x < 0 ? [0, 0, 0, 0] : [(1 - f) * (1 - top), f * (1 - top), top, 0]));
      const dz = 0.4 * Math.sin((Math.PI * y) / 3);
      bulge.push(...(relative ? [0, 0, dz] : [x, y, dz]));
      lean.push(...(relative ? [0.2 * y, 0, 0] : [x + 0.2 * y, y, 0]));
      leanN.push(...(relative ? [0, 0.3, 0] : [0, 0.3, 1]));
    }
    if (k < SEG) index.push(k * 2, k * 2 + 1, k * 2 + 2, k * 2 + 1, k * 2 + 3, k * 2 + 2);
  }
  const g = new L.BufferGeometry();
  g.setAttribute("position", new L.Float32BufferAttribute(positions, 3));
  g.setAttribute("normal", new L.Float32BufferAttribute(normals, 3));
  g.setAttribute("skinIndex", new L.Uint16BufferAttribute(skinIndex, 4));
  g.setAttribute("skinWeight", new L.Float32BufferAttribute(skinWeight, 4));
  g.setIndex(index);
  const named = (a: THREE.BufferAttribute | RT.BufferAttribute, name: string) => { a.name = name; return a; };
  (g.morphAttributes as Record<string, unknown[]>).position = [named(new L.Float32BufferAttribute(bulge, 3), "bulge"), named(new L.Float32BufferAttribute(lean, 3), "lean")];
  (g.morphAttributes as Record<string, unknown[]>).normal = [named(new L.Float32BufferAttribute(normals, 3), "bulge"), named(new L.Float32BufferAttribute(leanN, 3), "lean")];
  if (!relative) (g.morphAttributes as Record<string, unknown[]>).normal = [named(new L.Float32BufferAttribute(normals, 3), "bulge"), named(new L.Float32BufferAttribute(leanN, 3), "lean")];
  else (g.morphAttributes as Record<string, unknown[]>).normal = [named(new L.Float32BufferAttribute(normals.map(() => 0), 3), "bulge"), named(new L.Float32BufferAttribute(leanN, 3), "lean")];
  g.morphTargetsRelative = relative;
  const bones = [0, 1, 2].map((k) => {
    const b = new L.Bone();
    b.name = `bone${k}`;
    b.position.y = k === 0 ? 0 : 1;
    return b;
  });
  (bones[0] as THREE.Bone).add(bones[1] as THREE.Bone);
  (bones[1] as THREE.Bone).add(bones[2] as THREE.Bone);
  const mesh = new L.SkinnedMesh(g as never, new L.MeshStandardMaterial() as never);
  mesh.name = "strip";
  (mesh as THREE.SkinnedMesh).add(bones[0] as THREE.Bone);
  mesh.position.set(0.5, -0.25, 1);
  mesh.rotation.y = 0.4;
  (mesh as THREE.SkinnedMesh).bind(new L.Skeleton(bones as never) as never);
  return { mesh, bones, g };
}

function pose(r: ReturnType<typeof rig>, step: number) {
  const [b0, b1, b2] = r.bones;
  b0!.rotation.z = 0.2 * step;
  b1!.rotation.x = 0.5 * step;
  b1!.position.x = 0.1 * step;
  b2!.rotation.z = -0.7 * step;
  b2!.scale.set(1 + 0.2 * step, 1, 1 - 0.1 * step);
  r.mesh.morphTargetInfluences![0] = 0.5 * step;
  r.mesh.morphTargetInfluences![1] = step > 1 ? -0.3 : 0;
  (r.mesh as THREE.SkinnedMesh).updateMatrixWorld(true);
}

const near = (a: number, b: number, eps: number) => Math.abs(a - b) <= eps;

for (const relative of [true, false]) {
  test(`SkinnedMesh: vertices placed by bones and morph targets as three.js places them (${relative ? "relative" : "absolute"} targets)`, () => {
    const a = rig(THREE, relative), b = rig(RT, relative);
    assert.deepEqual(b.mesh.morphTargetDictionary, a.mesh.morphTargetDictionary);
    assert.deepEqual(b.mesh.morphTargetInfluences, [0, 0]);
    assert.equal((b.mesh as RT.SkinnedMesh).isSkinnedMesh, true);
    assert.equal((b.bones[0] as RT.Bone).isBone, true);
    assert.equal(b.mesh.type, a.mesh.type);
    const n = a.g.getAttribute("position")!.count;
    let moved = 0;
    for (const step of [0, 1, 2]) {
      pose(a, step);
      pose(b, step);
      const sa = (a.mesh as THREE.SkinnedMesh).skeleton, sb = (b.mesh as RT.SkinnedMesh).skeleton;
      sa.update();
      sb.update();
      const ma = sa.boneMatrices!;
      for (let i = 0; i < ma.length; i++) assert.ok(near(sb.boneMatrices[i]!, ma[i]!, 1e-6), `step ${step}: bone matrix ${i}`);
      for (let i = 0; i < n; i++) {
        const va = (a.mesh as THREE.SkinnedMesh).getVertexPosition(i, new THREE.Vector3());
        const vb = (b.mesh as RT.SkinnedMesh).getVertexPosition(i, new RT.Vector3());
        assert.ok(near(vb.x, va.x, 1e-9) && near(vb.y, va.y, 1e-9) && near(vb.z, va.z, 1e-9), `step ${step}, vertex ${i}: ${vb.toArray()} against three's ${va.toArray()}`);
        if (step > 0 && va.distanceTo(new THREE.Vector3().fromBufferAttribute(a.g.getAttribute("position") as THREE.BufferAttribute, i)) > 0.05) moved++;
      }
    }
    assert.ok(moved > n, `the poses move the vertices (${moved})`);
  });
}

test("Skeleton: inverses, pose, clone, getBoneByName as three.js", () => {
  const a = rig(THREE, true), b = rig(RT, true);
  const sa = (a.mesh as THREE.SkinnedMesh).skeleton, sb = (b.mesh as RT.SkinnedMesh).skeleton;
  assert.equal(sb.bones.length, 3);
  assert.equal(sb.getBoneByName("bone2"), b.bones[2]);
  assert.equal(sb.getBoneByName("nope"), undefined);
  for (let k = 0; k < 3; k++) for (let i = 0; i < 16; i++) assert.ok(near(sb.boneInverses[k]!.elements[i]!, sa.boneInverses[k]!.elements[i]!, 1e-12), `inverse ${k}[${i}]`);
  pose(a, 2);
  pose(b, 2);
  (a.mesh as THREE.SkinnedMesh).pose();
  (b.mesh as RT.SkinnedMesh).pose();
  for (let k = 0; k < 3; k++) {
    const [x, y] = [a.bones[k]!, b.bones[k]!];
    assert.ok(near(y.position.x, x.position.x, 1e-9) && near(y.position.y, x.position.y, 1e-9) && near(y.quaternion.w, x.quaternion.w, 1e-9) && near(y.scale.x, x.scale.x, 1e-9), `bone ${k} back at its bind pose`);
  }
  const c = sb.clone();
  assert.ok(c !== sb && c.bones[1] === sb.bones[1] && c.boneMatrices.length === 48);
  const w = b.g.getAttribute("skinWeight")!;
  (b.mesh as RT.SkinnedMesh).normalizeSkinWeights();
  (a.mesh as THREE.SkinnedMesh).normalizeSkinWeights();
  const wa = a.g.getAttribute("skinWeight")!;
  for (let i = 0; i < w.array.length; i++) assert.ok(near(w.array[i]!, wa.array[i]!, 1e-7), `weight ${i}`);
});

test("a mesh that deforms is sent deformed, again when a bone or an influence changed, and not otherwise", () => {
  const a = rig(THREE, true), b = rig(RT, true);
  const scene = new RT.Scene();
  scene.add(b.mesh as RT.SkinnedMesh);
  const camera = new RT.PerspectiveCamera(50, 16 / 9, 0.1, 100);
  scene.add(camera);
  const engine = new RT.RecordingEngine();
  const binding = new RT.SceneBinding(engine, scene, camera);
  const sent = () => engine.take().filter((c) => c[0] === "geometry");
  const expected = (step: number) => {
    pose(a, step);
    const n = a.g.getAttribute("position")!.count;
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(...(a.mesh as THREE.SkinnedMesh).getVertexPosition(i, new THREE.Vector3()).toArray());
    return out;
  };
  const check = (what: string, call: unknown[], step: number) => {
    const want = expected(step), got = call[2] as Float32Array;
    assert.equal(got.length, want.length, what);
    for (let i = 0; i < want.length; i++) assert.ok(near(got[i]!, want[i]!, 2e-6), `${what}: position ${i} is ${got[i]}, three's ${want[i]}`);
    // Normals: three's vertex shader's, by the same matrices as the positions (unit length).
    const normals = call[3] as Float32Array;
    // (Vertex 6 has no weight: no bone holds it, and its normal is none, as its position is the origin's.)
    for (let i = 0; i < normals.length; i += 3) assert.ok(near(Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!), i === 18 ? 0 : 1, 1e-5), `${what}: normal ${i / 3} is a unit vector`);
  };
  pose(b, 0);
  binding.sync();
  const first = engine.take();
  const geometry = first.filter((c) => c[0] === "geometry");
  assert.equal(geometry.length, 1, "the mesh's geometry, once");
  check("as bound", geometry[0]!, 0);
  const object = first.find((c) => c[0] === "object" && (c[2] as { kind: string }).kind === "mesh")!;
  assert.equal((object[2] as { dynamicGeometry?: boolean }).dynamicGeometry, true, "a mesh that deforms has an acceleration structure of its own");
  assert.equal((object[2] as { geometry: number }).geometry, geometry[0]![1], "it is drawn from its deformed geometry");
  for (const step of [1, 2]) {
    pose(b, step);
    binding.sync();
    const again = sent();
    assert.equal(again.length, 1, `step ${step}: sent again`);
    assert.equal(again[0]![1], geometry[0]![1], `step ${step}: the same geometry, in place`);
    check(`step ${step}`, again[0]!, step);
  }
  binding.sync();
  assert.equal(sent().length, 0, "nothing changed: nothing sent");
  // An influence alone.
  b.mesh.morphTargetInfluences![0] = 0.9;
  a.mesh.morphTargetInfluences![0] = 0.9;
  binding.sync();
  const morphed = sent();
  assert.equal(morphed.length, 1, "an influence changed: sent again");
  const n = a.g.getAttribute("position")!.count;
  for (let i = 0; i < n; i++) {
    const v = (a.mesh as THREE.SkinnedMesh).getVertexPosition(i, new THREE.Vector3());
    const got = (morphed[0]![2] as Float32Array).subarray(i * 3, i * 3 + 3);
    assert.ok(near(got[0]!, v.x, 2e-6) && near(got[1]!, v.y, 2e-6) && near(got[2]!, v.z, 2e-6), `influence: vertex ${i}`);
  }
});

test("a mesh with morph targets and no skeleton is drawn with its targets blended", () => {
  const build = (L: Lib) => {
    const g = new L.BufferGeometry();
    g.setAttribute("position", new L.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    const up = new L.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 2], 3);
    up.name = "up";
    (g.morphAttributes as Record<string, unknown[]>).position = [up];
    g.morphTargetsRelative = true;
    return new L.Mesh(g as never, new L.MeshStandardMaterial() as never);
  };
  const a = build(THREE) as THREE.Mesh, b = build(RT) as RT.Mesh;
  assert.deepEqual(b.morphTargetDictionary, { up: 0 });
  assert.deepEqual(a.morphTargetDictionary, { up: 0 });
  const scene = new RT.Scene();
  scene.add(b);
  const camera = new RT.PerspectiveCamera();
  scene.add(camera);
  const engine = new RT.RecordingEngine();
  const binding = new RT.SceneBinding(engine, scene, camera);
  binding.sync();
  assert.deepEqual([...(engine.take().find((c) => c[0] === "geometry")![2] as Float32Array)], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  b.morphTargetInfluences![0] = 0.5;
  a.morphTargetInfluences![0] = 0.5;
  binding.sync();
  const got = engine.take().filter((c) => c[0] === "geometry");
  assert.equal(got.length, 1);
  assert.deepEqual([...(got[0]![2] as Float32Array)], [0, 0, 0.5, 1, 0, 0.5, 0, 1, 1]);
  assert.deepEqual(a.getVertexPosition(2, new THREE.Vector3()).toArray(), b.getVertexPosition(2, new RT.Vector3()).toArray());
  // A clone has its own influences.
  const c = b.clone() as RT.Mesh;
  c.morphTargetInfluences![0] = 1;
  assert.equal(b.morphTargetInfluences![0], 0.5);
});
