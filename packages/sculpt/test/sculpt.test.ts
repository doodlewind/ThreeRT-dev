import assert from "node:assert/strict";
import { test } from "node:test";
import { below, blend, box, cells, cylinder, ellipsoid, fractal, mesh, polygon, ready, rect, rounded, sphere, torus, tube, union, type Field, type Sculpted } from "../src/index.ts";

await ready;
const volume = (m: Sculpted) => {
  let v = 0;
  const p = m.position;
  for (let i = 0; i < m.index.length; i += 3) {
    const [a, b, c] = [m.index[i] * 3, m.index[i + 1] * 3, m.index[i + 2] * 3];
    v += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
  }
  return v;
};
/** Edges, by position, that are not used once in each direction. */
const open = (m: Sculpted) => {
  const id = new Map<string, number>(), at = Array.from({ length: m.position.length / 3 }, (_, i) => { const k = m.position.slice(i * 3, i * 3 + 3).join(); let v = id.get(k); if (v === undefined) id.set(k, v = id.size); return v; });
  const edges = new Map<number, number>();
  for (let i = 0; i < m.index.length; i += 3) for (let k = 0; k < 3; k++) {
    const a = at[m.index[i + k]], b = at[m.index[i + (k + 1) % 3]], key = Math.min(a, b) * 1e7 + Math.max(a, b);
    edges.set(key, (edges.get(key) ?? 0) + (a < b ? 1 : -1));
  }
  return [...edges.values()].filter(v => v).length;
};
const near = (a: number, b: number, share: number) => assert.ok(Math.abs(a - b) <= Math.abs(b) * share, `${a} is not within ${share * 100} % of ${b}`);

test("a box keeps its corners and needs no more than its own triangles", () => {
  const m = mesh(box(1, 0.6, 0.4), { cell: 0.02, maskWeight: 0 });
  assert.equal(m.index.length / 3, 12);
  assert.equal(m.position.length / 3, 24, "four corners a face, each with the face's normal");
  near(volume(m), 0.24, 1e-3);
  for (let i = 0; i < m.position.length; i++) near(Math.abs(m.position[i]), [0.5, 0.3, 0.2][i % 3], 1e-3);
});

test("solids have their volume and are closed", () => {
  const cases: [string, Field, number][] = [
    ["sphere", sphere(0.5), 4 / 3 * Math.PI * 0.125],
    ["cylinder", cylinder(0.3, 1), Math.PI * 0.09],
    ["cone frustum", cylinder(0.3, 1, { top: 0.15 }), Math.PI / 3 * (0.09 + 0.045 + 0.0225)],
    ["torus", torus(0.4, 0.1), 2 * Math.PI ** 2 * 0.4 * 0.01],
    ["ellipsoid", ellipsoid(0.5, 0.3, 0.2), 4 / 3 * Math.PI * 0.03],
    ["drilled box", box(1, 1, 1).cut(cylinder(0.25, 2, { axis: "x" })), 1 - Math.PI * 0.0625],
    ["L extrusion", polygon([[0, 0], [1, 0], [1, 0.3], [0.3, 0.3], [0.3, 1], [0, 1]]).extrude(0.5), 0.255],
    ["turned ring", rect(0.1, 0.2).at(0.4, 0).revolve(), 2 * Math.PI * 0.4 * 0.02],
    ["half", box(1, 1, 1).and(below([1, 1, 0], 0)), 0.5],
    ["row", box(0.1, 0.1, 0.1).repeat("x", 0.2, 5), 0.005],
    ["shell", box(1, 1, 1).shell(0.1), 1 - 0.512],
  ];
  for (const [name, f, v] of cases) {
    const m = mesh(f, { cell: 0.02, error: 0.0005 });
    near(volume(m), v, 0.01);
    assert.equal(open(m), 0, `${name} is open`);
  }
});

test("placement turns as three.js does, and bounds follow", () => {
  const f = box(0.2, 0.2, 0.2).at(1, 0, 0).turn("y", Math.PI / 2);
  assert.ok(f.compile().distance(0, 0, -1) < 0);
  assert.ok(f.bounds[2] < -1 && f.bounds[5] < 0);
  const ring = box(0.1, 0.1, 0.1).at(1, 0, 0).around("y", 6).compile().distance;
  for (let i = 0; i < 6; i++) assert.ok(ring(Math.cos(i * Math.PI / 3), 0, Math.sin(i * Math.PI / 3)) < 0);
});

test("a fillet has its radius; a chamfer is flat", () => {
  const a = box(1, 0.2, 1), b = box(0.2, 1, 1), round = blend(0.1, a, b).compile().distance;
  // The arc's centre is 0.1 off both faces; its nearest point is on the diagonal.
  const p = 0.2 - 0.1 * Math.SQRT1_2;
  near(1 + round(p, p, 0), 1, 1e-6);
  const flat = blend({ k: 0.1, shape: "chamfer" }, a, b).compile().distance;
  for (const [x, y] of [[0.15, 0.15], [0.19, 0.11], [0.12, 0.18]]) near(1 + flat(x, y, 0), 1, 1e-6);
});

test("paint follows the part, through unions and cuts", () => {
  const f = union(box(1, 0.2, 1).paint(1), box(0.2, 1, 0.2).paint(2)).cut(cylinder(0.05, 2, { axis: "z" }).at(0, 0.3, 0).paint(3)).cut(box(0.1, 1, 0.1).at(0.45, 0, 0.45)), m = mesh(f, { cell: 0.02 });
  assert.deepEqual([...new Set(m.paint)].sort(), [1, 2, 3]);
  for (let i = 0; i < m.paint.length; i++) if (m.position[i * 3 + 1] > 0.45) assert.equal(m.paint[i], 2);
});

test("brushes raise and carve; noise stays in its range", () => {
  const slab = box(1, 0.2, 1), path = [[-0.3, 0.1, 0], [0.3, 0.1, 0]] as const;
  assert.ok(slab.stroke(path, { radius: 0.1, depth: 0.03 }).compile().distance(0, 0.12, 0) < 0);
  assert.ok(slab.stroke(path, { radius: 0.1, depth: -0.03 }).compile().distance(0, 0.08, 0) > 0);
  assert.ok(slab.stroke(path, { radius: 0.1, depth: 0.03 }).compile().distance(0, 0.12, 0.3) > 0);
  for (let i = 0; i < 2000; i++) { const v = fractal(i * 0.37, i * 0.11, -i * 0.05); assert.ok(v >= -1 && v <= 1); const [a, b] = cells(i * 0.37, 0.2, i * 0.13); assert.ok(a <= b && a >= 0); }
  const rough = mesh(sphere(0.3).displace((x, y, z) => fractal(x * 12, y * 12, z * 12) * 0.02, 0.02), { cell: 0.01 });
  assert.equal(open(rough), 0);
});

test("bent, twisted and piped solids stay closed", () => {
  for (const f of [box(1, 0.1, 0.2).bend(0.5), box(0.2, 1, 0.1).twist("y", 2), tube(rounded([[0, 0, 0], [0.5, 0, 0], [0.5, 0.5, 0], [0.5, 0.5, 0.5]], 0.15), 0.04)]) assert.equal(open(mesh(f, { cell: 0.012 })), 0);
});

test("warped cloth keeps its thickness", () => {
  const cloth = mesh(box(0.5, 0.6, 0.012).warp("z", (x, y) => 0.03 * Math.sin(x * 25) * (0.3 - y), 0.03, 0.6), { cell: 0.005 });
  near(volume(cloth), 0.5 * 0.6 * 0.012, 0.03);
  assert.equal(open(cloth), 0);
});

test("masks: a crease is enclosed, a rim exposed, a face neither", () => {
  const m = mesh(union(box(1, 0.2, 1), box(0.3, 0.8, 0.3)), { cell: 0.02, error: 0 });
  let crease = 0, rim = 0, face = 0;
  for (let i = 0; i < m.paint.length; i++) {
    const [x, y, z] = m.position.slice(i * 3, i * 3 + 3);
    if (Math.abs(y - 0.1) < 0.01 && Math.abs(Math.abs(x) - 0.15) < 0.01 && Math.abs(z) < 0.1) crease = Math.max(crease, m.cavity[i]);
    if (Math.abs(y - 0.4) < 0.01 && Math.abs(Math.abs(x) - 0.15) < 0.005) rim = Math.max(rim, m.edge[i]);
    if (Math.abs(y - 0.1) < 0.001 && x > 0.32 && x < 0.38 && Math.abs(z) < 0.1) face = Math.max(face, m.edge[i], m.cavity[i]);
  }
  assert.ok(crease > 100 && rim > 60 && face < 10, `${crease} ${rim} ${face}`);
});
