import assert from "node:assert/strict";
import { test } from "node:test";
import { beside, rail, sweep, type Swept } from "../src/sweep.ts";

const area = (m: Swept) => { let s = 0; for (let i = 0; i < m.index.length; i += 3) { const [a, b, c] = m.index.subarray(i, i + 3), p = (k: number) => m.position.subarray(k * 3, k * 3 + 3), u = p(b).map((v, k) => v - p(a)[k]), w = p(c).map((v, k) => v - p(a)[k]); s += Math.hypot(u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]) / 2; } return s; };
const volume = (m: Swept) => { let s = 0; for (let i = 0; i < m.index.length; i += 3) { const [a, b, c] = [...m.index.subarray(i, i + 3)].map(k => m.position.subarray(k * 3, k * 3 + 3)); s += (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6; } return s; };
/** Clockwise seen with y up: its left is its outside. */
const square = [[0, 0], [0, 2], [2, 2], [2, 0]] as const;

test("rounded corners keep to the circle and turn their normals with it", () => {
  const r = rail(square, { closed: true, radius: 0.5, tolerance: 1e-4 });
  for (const p of r.points) { const c = [p.x < 1 ? 0.5 : 1.5, p.y < 1 ? 0.5 : 1.5]; assert.ok(Math.abs(Math.hypot(p.x - c[0], p.y - c[1]) - 0.5) < 1e-9); assert.ok(Math.abs((p.x - c[0]) * 2 - p.nx) < 1e-9 && Math.abs((p.y - c[1]) * 2 - p.ny) < 1e-9); }
  assert.ok(Math.abs(r.points.at(-1)!.at - (8 - 8 * 0.5 + Math.PI)) < 1.1);
});
test("a radius too large for its sides is taken back", () => { for (const p of rail(square, { closed: true, radius: 5 }).points) assert.ok(p.x > -1e-9 && p.x < 2 + 1e-9 && p.y > -1e-9 && p.y < 2 + 1e-9); });
test("parallel lines are parallel, also past the centre of a corner", () => {
  const r = rail(square, { closed: true, radius: 0.1 });
  for (const w of [0.3, -0.05, -0.4]) { let lo = Infinity, hi = -Infinity; for (const p of r.points) { const q = beside(p, w); lo = Math.min(lo, q[0], q[1]); hi = Math.max(hi, q[0], q[1]); } assert.ok(Math.abs(lo + w) < 1e-9 && Math.abs(hi - 2 - w) < 1e-9, `${w}: ${lo} ${hi}`); }
});
test("a plate is closed and faces outwards", () => {
  const m = sweep(rail(square, { closed: true, radius: 0.2, tolerance: 1e-4 }), rail([[0, 0.5], [0, 0]]), { fill: "both" }), flat = 4 - (4 - Math.PI) * 0.04;
  assert.ok(Math.abs(volume(m) - flat * 0.5) < 2e-3, `${volume(m)}`);
  for (let i = 0; i < m.position.length; i += 3) assert.ok(Math.abs(Math.hypot(m.normal[i], m.normal[i + 1], m.normal[i + 2]) - 1) < 1e-6);
});
test("a beam along an open path has caps, both ways round", () => {
  const box = rail([[-0.1, 0], [-0.1, 0.2], [0.1, 0.2], [0.1, 0]], { closed: true });
  for (const path of [[[0, 0], [3, 0]], [[3, 0], [0, 0]], [[0, 0], [2, 0], [2, 2]], [[0, 0], [2, 0], [2, -2]]] as const) { const m = sweep(rail(path as any), box, { caps: true }), length = path.length === 2 ? 3 : 4; assert.ok(Math.abs(volume(m) - 0.04 * length) < 1e-3, `${volume(m)}`); assert.ok(area(m) > 0.8 * length); }
});
