import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { inputShape } from "../src/hybrid/scene/attributes.ts";
import { contentOf } from "../src/hybrid/scene/geometry-content.ts";
import { range } from "../src/tessellation/heights.ts";
import { edgeLevel, MAX_LEVEL } from "../src/tessellation/kernels.ts";
import { reliefOf } from "../src/tessellation/relief.ts";
import { FIXED, patches, prepareSurface, SEAM, type Surface } from "../src/tessellation/topology.ts";

const options = { maxEdge: 1, cell: 100, seam: 0, uv: "uv" };
const defaults = { normalMaps: true, depth: 1, seam: 0.02, distance: 40 };
const at = (s: Surface, v: number) => [0, 1, 2].map(k => s.vertices[v * s.stride + k]);
function area(s: Surface) {
  let sum = 0;
  for (const { index } of s.cells) for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map(k => new T.Vector3(...at(s, index[i + k])));
    sum += b.sub(a).cross(c.sub(a)).length() / 2;
  }
  return sum;
}
/** How many triangles are at each edge, by the places of its ends. */
function edges(s: Surface) {
  const count = new Map<string, number>();
  for (const { index } of s.cells) for (let i = 0; i < index.length; i += 3) for (let j = 0; j < 3; j++) {
    const a = s.places[index[i + j]], b = s.places[index[i + (j + 1) % 3]], key = Math.min(a, b) + "_" + Math.max(a, b);
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  return count;
}

test("a surface is cut into short patches and stays closed", () => {
  const box = new T.BoxGeometry(5, 3, 2), s = prepareSurface(box, options);
  assert.ok(Math.abs(area(s) - 2 * (15 + 10 + 6)) < 1e-3);
  for (const { index } of s.cells) for (let i = 0; i < index.length; i += 3) for (let j = 0; j < 3; j++) {
    assert.ok(new T.Vector3(...at(s, index[i + j])).distanceTo(new T.Vector3(...at(s, index[i + (j + 1) % 3]))) <= 1 + 1e-5);
  }
  // Two on each edge, also where faces meet that have vertices of their own.
  assert.deepEqual([...new Set(edges(s).values())], [2]);
  assert.ok(Math.abs(s.unitsPerUV - Math.sqrt(62 / 6)) < 1e-3);
});

test("relief ends at the seams, and there is some within every face", () => {
  const s = prepareSurface(new T.BoxGeometry(2, 2, 2), { ...options, maxEdge: 10, seam: 0.1 });
  let inside = 0;
  for (let v = 0; v < s.count; v++) {
    const flat = at(s, v).filter(x => Math.abs(Math.abs(x) - 1) < 1e-6).length, far = s.vertices[v * s.stride + SEAM];
    if (flat > 1) assert.equal(far, 0); else { inside++; assert.ok(far > 0.1); }
  }
  assert.ok(inside >= 6);
  assert.deepEqual([...new Set(edges(s).values())], [2]);
  // A plane in one piece has none but its rim.
  const plane = prepareSurface(new T.PlaneGeometry(4, 4, 4, 4), { ...options, maxEdge: 10, seam: 0.1 });
  assert.equal(Array.from({ length: plane.count }, (_, v) => plane.vertices[v * plane.stride + SEAM]).filter(d => d === 0).length, 16);
});

test("large surfaces are cells that share their vertices", () => {
  const s = prepareSurface(new T.PlaneGeometry(40, 40, 40, 40), { ...options, maxEdge: 2, cell: 8 });
  assert.equal(s.cells.length, 25);
  assert.equal(s.cells.reduce((sum, c) => sum + c.index.length / 3, 0), s.triangles);
  assert.equal(s.count, 41 * 41);
  assert.ok(s.cells.every(c => c.sphere.radius < 8));
  // Four by four of them are a block, and those at the end are blocks of their own.
  assert.deepEqual([0, 1, 2, 3].map(b => s.cells.filter(c => c.block === b).length).sort((a, b) => a - b), [1, 4, 4, 16]);
});

test("columns keep their attributes, and a triangle list is joined", () => {
  const g = new T.PlaneGeometry(1, 1, 3, 3).toNonIndexed();
  g.setAttribute("color", new T.BufferAttribute(new Uint8Array(g.getAttribute("position").count * 4).fill(51), 4, true));
  const s = prepareSurface(g, options);
  assert.equal(s.count, 16);
  assert.deepEqual(s.columns.map(c => [c.name, c.size, c.offset]), [["uv", 2, FIXED], ["color", 4, FIXED + 2]]);
  assert.ok(Math.abs(s.vertices[FIXED + 2] - 0.2) < 1e-6);
});

test("both sides of an edge name its ends in the same order", () => {
  const s = prepareSurface(new T.BoxGeometry(1, 1, 1), options), p = patches(s.cells[0], s.places), { index } = s.cells[0];
  for (let t = 0; t < p.length / 4; t++) {
    const [a, b, c, turned] = p.subarray(4 * t, 4 * t + 4);
    assert.ok(s.places[a] < s.places[b] && s.places[b] < s.places[c]);
    const [x, y, z] = index.subarray(3 * t, 3 * t + 3), same = [[x, y, z], [y, z, x], [z, x, y]].some(o => o[0] === a && o[1] === b && o[2] === c);
    assert.equal(turned, same ? 0 : 1);
  }
});

test("levels fall with the distance, end with the relief and are no finer than the map", () => {
  const level = (d: number, texel = 1e-4, floor = 0) => edgeLevel(1, d, 100, texel, floor, 40);
  assert.ok(Math.abs(level(2) - level(4) - 1) < 1e-9);
  assert.ok(Math.abs(level(2, 1e-4, -1) - level(2) + 1) < 1e-9);
  assert.equal(level(40), 0);
  assert.equal(level(1, 1 / 8), 3);
  assert.ok(level(0.01) > 6 && MAX_LEVEL === 7);
});

test("what is raised, and why something is not", () => {
  const map = new T.DataTexture(new Uint8Array(16), 2, 2);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  const plain = () => new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardMaterial({ normalMap: map }));
  assert.equal((reliefOf(plain(), defaults) as { kind: string }).kind, "normals");
  assert.equal(reliefOf(plain(), { ...defaults, normalMaps: false }), undefined);
  const moved = new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardMaterial({ displacementMap: map, displacementScale: 3, displacementBias: -1 }));
  const relief = reliefOf(moved, defaults);
  assert.ok(relief && typeof relief === "object" && relief.kind === "map" && relief.scale === 3 && relief.bias === -1);
  const left = plain();
  left.userData.threeRTTessellation = false;
  assert.equal(reliefOf(left, defaults), undefined);
  // Without being asked for, nobody is told.
  const many = new T.InstancedMesh(new T.PlaneGeometry(), plain().material, 2);
  assert.equal(reliefOf(many, defaults), undefined);
  many.userData.threeRTTessellation = {};
  assert.equal(reliefOf(many, defaults), "instanced");
  const own = new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardNodeMaterial({ normalMap: map }));
  own.geometry.setAttribute("shade", new T.BufferAttribute(new Float32Array(4), 1));
  own.userData.threeRTTessellation = {};
  assert.ok(typeof reliefOf(own, defaults) === "object");
  own.material.colorNode = new T.Node("vec3") as unknown as typeof own.material.colorNode;
  assert.equal(reliefOf(own, defaults), "node-attributes");
});

test("a few texels do not decide how deep a map is", () => {
  const heights = new Float32Array(10000).map((_, i) => i % 100 / 100);
  heights[5] = 40;
  const [low, high] = range(heights);
  assert.ok(low >= 0 && low < 0.05 && high < 1.1);
  assert.deepEqual(range(new Float32Array(8)), [0, 0]);
});

test("the history of the light belongs to the surface, not to the triangles that compute makes of it", () => {
  const change = (g: T.BufferGeometry) => {
    const { surface, revision } = contentOf(g).look();
    g.getAttribute("position").needsUpdate = true;
    const now = contentOf(g).look();
    assert.notEqual(now.revision, revision);
    return now.surface === surface;
  };
  assert.equal(change(new T.PlaneGeometry()), false);
  assert.equal(change(Object.assign(new T.PlaneGeometry(), { surface: {} })), true);
});

test("rays do not read attributes that only the GPU has", () => {
  const g = Object.assign(new T.PlaneGeometry(), { isTessellatedGeometry: true });
  g.setAttribute("uv1", g.getAttribute("uv"));
  assert.equal(inputShape(g, 1, "uv"), 2);
  assert.equal(inputShape(g, 1, "uv1"), 0);
});
