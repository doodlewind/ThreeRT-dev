import assert from "node:assert/strict";
import { test } from "node:test";
import { TorusKnotGeometry } from "three/webgpu";
import { buildDag, buildVirtualMesh, ready } from "../src/virtual/build.ts";
import { ROOT, createDecoded, createPacked, cut, cutMesh, decodeStep, readStep, writeCluster, type Decoded, type MeshData, type MeshRecord } from "../src/virtual/format.ts";

import { sliceMesh, slicePrefix } from "../src/virtual/slice-build.ts";
import { GRID, HEAD, LANES, unpackSlice } from "../src/virtual/slice.ts";

await ready;
function knot(u = 300, v = 40): MeshData {
  const g = new TorusKnotGeometry(1, 0.35, u, v);
  return { position: g.attributes.position.array as Float32Array, normal: g.attributes.normal.array as Float32Array, uv: g.attributes.uv.array as Float32Array, index: Uint32Array.from(g.index!.array) };
}
function load(record: MeshRecord, bytes: Uint8Array, steps = record.steps.length): Decoded {
  const d = createDecoded(record, steps);
  for (let k = 0; k < steps; k++) { const s = record.steps[k]; decodeStep(record, k, bytes.subarray(s.offset, s.offset + s.bytes), d); }
  return d;
}
/** Edges used by one triangle only, by place: a closed mesh has none. */
function openEdges(d: Decoded, t: number) {
  const { index, vertices } = cut(d, t), edges = new Map<string, number>(), place = new Float32Array(d.vertex.buffer);
  const key = (i: number) => { const v = vertices[i] * 8; return `${place[v]},${place[v + 1]},${place[v + 2]}`; };
  for (let i = 0; i < index.length; i += 3) for (let k = 0; k < 3; k++) {
    const a = key(index[i + k]), b = key(index[i + (k + 1) % 3]), e = a < b ? a + "|" + b : b + "|" + a;
    edges.set(e, (edges.get(e) ?? 0) + 1);
  }
  let open = 0;
  for (const c of edges.values()) if (c % 2) open++;
  return open;
}

test("every cut of the DAG is closed, and coarser cuts have fewer triangles", () => {
  const { record, bytes } = buildVirtualMesh(knot(), { name: "knot" });
  const d = load(record, bytes);
  let last = Infinity;
  for (const t of [0, 0.0005, 0.002, 0.01, 0.05]) {
    const { index } = cut(d, t);
    assert.equal(openEdges(d, t), 0, `open edges at ${t}`);
    assert.ok(index.length <= last); last = index.length;
  }
  assert.equal(cut(d, 0).index.length / 3, 300 * 40 * 2);
  assert.ok(last / 3 < 300 * 40 * 2 * 0.1, `coarse ${last / 3}`);
});

test("a prefix of the file is a whole mesh at its step's error", () => {
  const { record, bytes } = buildVirtualMesh(knot());
  assert.ok(record.steps.length >= 3, `${record.steps.length} steps`);
  record.steps.forEach((s, k) => {
    const d = load(record, bytes, k + 1);
    assert.equal(openEdges(d, s.error), 0);
    assert.equal(cut(d, s.error).index.length / 3, s.triangles);
    // Everything coarser is there too.
    assert.equal(openEdges(d, s.error * 4), 0);
  });
});

test("clusters written straight from the file are those of the decoded mesh, wherever the bytes begin", () => {
  const { record, bytes } = buildVirtualMesh(knot(160, 24)), steps = record.steps.length - 1, d = load(record, bytes, steps);
  for (const shift of [0, 1, 4]) {
    const moved = new Uint8Array(bytes.length + shift).subarray(shift); moved.set(bytes);
    const p = createPacked(record, steps, moved), out = new Uint32Array(p.clusters * 192);
    for (let k = 0; k < steps; k++) readStep(record, k, p);
    for (let c = 0; c < p.clusters; c++) writeCluster(p, c, v => v + 7, out, c * 192);
    assert.equal(p.clusters, d.clusters);
    assert.deepEqual(p.chunks, d.chunks);
    assert.deepEqual(p.used, d.used);
    assert.deepEqual(out, d.index.map(v => v + 7));
    record.steps.slice(0, steps).forEach((s, k) => {
      const from = k ? record.steps[k - 1].vertices : 0, size = (s.vertices - from) * 32;
      assert.deepEqual(p.bytes.subarray(s.offset, s.offset + size), d.vertex.subarray(from * 32, from * 32 + size));
    });
  }
});

test("no cut has a hole where a small piece goes on in the next group", () => {
  const { record, bytes } = buildVirtualMesh(knot()), d = load(record, bytes), errors = new Set<number>();
  for (let c = 0; c < d.clusters; c++) if (d.chunks[c * 20 + 17] < ROOT) errors.add(d.chunks[c * 20 + 17]);
  assert.ok(errors.size > 20);
  for (const e of errors) assert.equal(openEdges(d, e), 0, `open edges at ${e}`);
});

test("steps are fine enough that a mesh takes little more than it needs", () => {
  const { record } = buildVirtualMesh(knot());
  for (let k = 1; k < record.steps.length - 1; k++) {
    assert.ok(record.steps[k].error <= record.steps[k - 1].error * 0.76, `step ${k} is no finer`);
    assert.ok(record.steps[k].triangles < record.steps[k - 1].triangles * 4, `step ${k} is too large`);
  }
});

test("errors grow towards the root and the group spheres nest", () => {
  const { record, bytes } = buildVirtualMesh(knot(160, 24));
  const d = load(record, bytes);
  let roots = 0;
  for (let c = 0; c < d.clusters; c++) {
    const o = c * 20, [e, p] = [d.chunks[o + 16], d.chunks[o + 17]];
    assert.ok(p > e);
    if (p >= ROOT) { roots++; continue; }
    const dist = Math.hypot(d.chunks[o + 8] - d.chunks[o + 12], d.chunks[o + 9] - d.chunks[o + 13], d.chunks[o + 10] - d.chunks[o + 14]);
    assert.ok(dist + d.chunks[o + 11] <= d.chunks[o + 15] * 1.001);
  }
  assert.ok(roots <= 4, `${roots} roots`);
});

test("vertex data survives the round trip", () => {
  const m = knot(60, 12), n = m.position.length / 3;
  m.surf = new Uint8Array(n * 4).map((_, i) => (i * 7) & 255); m.paint = new Uint8Array(n * 4).map((_, i) => (i * 13) & 255);
  const { record, bytes } = buildVirtualMesh(m);
  const out = cutMesh(load(record, bytes), 0);
  assert.equal(out.index.length, m.index.length);
  const find = (x: number, y: number, z: number, s: number) => { for (let i = 0; i < n; i++) if (Math.hypot(m.position[i * 3] - x, m.position[i * 3 + 1] - y, m.position[i * 3 + 2] - z) < 1e-4 && m.surf![i * 4] === s) return i; return -1; };
  for (let i = 0; i < out.position.length / 3; i += 37) {
    const s = find(out.position[i * 3], out.position[i * 3 + 1], out.position[i * 3 + 2], out.surf![i * 4]);
    assert.ok(s >= 0);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(out.normal[i * 3 + c] - m.normal[s * 3 + c]) < 1e-3);
    for (let c = 0; c < 2; c++) assert.ok(Math.abs(out.uv![i * 2 + c] - m.uv![s * 2 + c]) < 1e-3);
    for (let c = 0; c < 4; c++) assert.equal(out.paint![i * 4 + c], m.paint![s * 4 + c]);
  }
});

/** Area of the triangles of a cut by the material of their first corner. */
function areas(d: Decoded, t: number) {
  const m = cutMesh(d, t), out = new Map<number, number>(), p = m.position;
  for (let i = 0; i < m.index.length; i += 3) {
    const [a, b, c] = [m.index[i] * 3, m.index[i + 1] * 3, m.index[i + 2] * 3], u = [0, 1, 2].map(k => p[b + k] - p[a + k]), v = [0, 1, 2].map(k => p[c + k] - p[a + k]);
    const s = m.surf![m.index[i] * 4 + 3];
    out.set(s, (out.get(s) ?? 0) + Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2);
  }
  return out;
}
/** A wall of tiles with thin dark joints between them, `n` tiles each way. */
function tiles(n: number, joint = 0.01): MeshData {
  const position: number[] = [], normal: number[] = [], uv: number[] = [], surf: number[] = [], index: number[] = [], at: number[] = [];
  for (let i = 0; i < n; i++) at.push(i, i + 1 - joint); at.push(n);
  for (let y = 0; y + 1 < at.length; y++) for (let x = 0; x + 1 < at.length; x++) {
    const o = position.length / 3, dark = x % 2 || y % 2 ? 9 : 1;
    for (const [a, b] of [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]]) { position.push(at[a], at[b], 0); normal.push(0, 0, 1); uv.push(at[a], at[b]); surf.push(120, 120, 120, dark); }
    index.push(o, o + 1, o + 2, o, o + 2, o + 3);
  }
  return { position: Float32Array.from(position), normal: Float32Array.from(normal), uv: Float32Array.from(uv), surf: Uint8Array.from(surf), index: Uint32Array.from(index) };
}

test("opt-in distant material blending keeps the detailed surface and reduces the first read", () => {
  const mesh = tiles(26, 0.35), distance = 0.6;
  const regular = buildVirtualMesh(mesh), distant = buildVirtualMesh(mesh, { blend: distance });
  const a = load(regular.record, regular.bytes), b = load(distant.record, distant.bytes);
  const original = areas(a, 0);
  for (const error of [0, 0.1, distance * 0.99]) {
    assert.equal(cut(b, error).index.length, mesh.index.length);
    const coverage = areas(b, error);
    for (const [layer, area] of original) assert.ok(Math.abs(coverage.get(layer)! - area) < 0.01);
  }
  assert.ok(distant.record.steps[0].bytes < regular.record.steps[0].bytes);
  const prefix = load(distant.record, distant.bytes, 1);
  assert.ok(cut(prefix, distant.record.steps[0].error).index.length > 0);
  for (const blend of [0, -1, Infinity, NaN]) assert.throws(() => buildVirtualMesh(mesh, { blend }), /blend/);
});

test("a thin material never spreads: it goes once it is thinner than the error, and so do its triangles", () => {
  const n = 40, { record, bytes } = buildVirtualMesh(tiles(n)), d = load(record, bytes), whole = areas(d, 0), dark = whole.get(9)!;
  assert.ok(Math.abs(dark - (n * n - (n * 0.99) ** 2)) < 0.5, `joints ${dark}`);
  for (const t of [...record.steps.map(s => s.error).filter(e => e < 3), 0.003, 0.01, 0.03, 0.1, 0.3, 1, 3]) {
    const now = areas(d, t), all = [...now.values()].reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(all - n * n) < 1, `${all} of ${n * n} at ${t}`);
    assert.ok((now.get(9) ?? 0) < dark * 1.2, `joints ${now.get(9)} of ${dark} at ${t}`);
  }
  assert.ok(Math.abs((areas(d, 0.004).get(9) ?? 0) - dark) < dark * 0.05, "joints wider than the error stay");
  assert.ok(cut(d, 0.1).index.length / 3 < n * n * 0.2, `${cut(d, 0.1).index.length / 3} triangles`);
});

test("a wall of separate panes stays a wall when each pane is smaller than the error", () => {
  // Panes of 1.5 by 4 m with 12 cm between them and 1.4 m from floor to floor, each a little out of true, in a round tower.
  const position: number[] = [], normal: number[] = [], uv: number[] = [], data: number[] = [], index: number[] = [], across = 160, floors = 24, wide = 1.62;
  let seed = 11; const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let f = 0; f < floors; f++) for (let i = 0; i < across; i++) {
    const r = across * wide / 2 / Math.PI, light = random() * 0.2, o = position.length / 3;
    for (const [x, y] of [[0.06, 0], [1.56, 0], [1.56, 4], [0.06, 4]]) { const a = (i * wide + x) / r, out = r + random() * 0.01; position.push(Math.cos(a) * out, f * 5.4 + y, Math.sin(a) * out); normal.push(Math.cos(a), 0, Math.sin(a)); uv.push(x, y); data.push(0.2, 0.2, 0.2, light); }
    index.push(o, o + 2, o + 1, o, o + 3, o + 2);
  }
  const dag = buildDag({ position: Float32Array.from(position), normal: Float32Array.from(normal), uv: Float32Array.from(uv), index: Uint32Array.from(index) }, { joints: 1, weights: { normal: 0.02 }, extra: { data: Float32Array.from(data), size: 4, weights: [0.05, 0.05, 0.05, 0.02], hue: 3 } });
  const at = (error: number) => {
    let area = 0, triangles = 0; const P = dag.position;
    for (const c of dag.clusters) if (c.error <= error && c.parentError > error) for (let t = 0; t < c.triangles.length; t += 3) {
      const [a, b, d] = [0, 1, 2].map(k => c.triangles[t + k] * 3), u = [0, 1, 2].map(k => P[b + k] - P[a + k]), v = [0, 1, 2].map(k => P[d + k] - P[a + k]);
      area += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2; triangles++;
    }
    return { area, triangles };
  };
  const whole = at(0);
  assert.equal(whole.triangles, 2 * across * floors);
  // Closing the gaps adds to it: the floors are a quarter of the wall.
  for (const e of [0.2, 0.5, 1, 2, 4, 8]) assert.ok(at(e).area > whole.area * 0.9 && at(e).area < whole.area * 1.45, `${at(e).area} of ${whole.area} m² at ${e} m`);
  assert.ok(at(0.5).triangles < whole.triangles * 0.4, `${at(0.5).triangles} of ${whole.triangles} triangles`);
  assert.ok(at(4).triangles < whole.triangles * 0.1, `${at(4).triangles} of ${whole.triangles} triangles`);
});

test("detail asks for a finer mesh at the same error", () => {
  const coarse = buildVirtualMesh(knot()), fine = buildVirtualMesh(knot(), { detail: 4 });
  const at = (b: typeof coarse, t: number) => cut(load(b.record, b.bytes), t).index.length;
  assert.ok(at(fine, 0.01) > at(coarse, 0.01) * 1.3, `${at(fine, 0.01)} ${at(coarse, 0.01)}`);
});

test("twigs among leaves neither raise the error of an aggregate nor grow with the leaves", () => {
  const make = (twigs: boolean) => {
    const position: number[] = [], normal: number[] = [], index: number[] = [], surf: number[] = [];
    const part = (x: number, y: number, z: number, wide: number, long: number, id: number) => { const at = position.length / 3; position.push(x, y, z, x + wide, y, z, x, y + long, z); for (let i = 0; i < 3; i++) { normal.push(0, 0, 1); surf.push(id, 0, 0, 0); } index.push(at, at + 1, at + 2); };
    for (let i = 0; i < 4096; i++) { const x = (i % 16) * 0.1, y = (i >> 4 & 15) * 0.1, z = (i >> 8) * 0.1; part(x, y, z, 0.08, 0.08, 1); if (twigs && i % 8 === 0) part(x, y, z, 0.002, 0.4, 2); }
    return buildVirtualMesh({ position: Float32Array.from(position), normal: Float32Array.from(normal), surf: Uint8Array.from(surf), index: Uint32Array.from(index) }, { aggregate: 0.3 });
  };
  const plain = make(false).record, { record, bytes } = make(true), d = load(record, bytes);
  assert.ok(record.steps.length > 2);
  const [mixed, alone] = [record, plain].map(r => r.steps.at(-2)!.error);
  assert.ok(Math.abs(mixed / alone - 1) < 0.1, `${mixed} ${alone}`);
  const coarse = cutMesh(d, record.steps[record.steps.length - 2].error), twigs = [...coarse.surf].filter((v, i) => i % 4 === 0 && v === 2).length;
  assert.equal(twigs, 0);
  assert.ok([...cutMesh(d, 0).surf].some((v, i) => i % 4 === 0 && v === 2));
});

test("an aggregate of loose leaves keeps their area", () => {
  const n = 6000, position = new Float32Array(n * 9), normal = new Float32Array(n * 9), surf = new Uint8Array(n * 12), index = Uint32Array.from({ length: n * 3 }, (_, i) => i);
  let seed = 7; const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let i = 0; i < n; i++) {
    const c = [random() * 4, random() * 4, random() * 4], a = random() * 7;
    for (let k = 0; k < 3; k++) { position.set([c[0] + 0.05 * Math.cos(a + k * 2.1), c[1] + 0.05 * Math.sin(a + k * 2.1), c[2]], i * 9 + k * 3); normal.set([0, 0, 1], i * 9 + k * 3); }
  }
  const { record, bytes } = buildVirtualMesh({ position, normal, surf, index }, { aggregate: 0.6 }), d = load(record, bytes);
  const total = (t: number) => [...areas(d, t).values()].reduce((a, b) => a + b, 0), full = total(0);
  const last = record.steps[0];
  assert.ok(last.triangles < n * 0.5, `${last.triangles} triangles`);
  assert.ok(Math.abs(total(last.error) / full - 1) < 0.25, `${total(last.error)} of ${full}`);
});

test("without levels there is the mesh alone, whole and as fine as it came", () => {
  const mesh = knot(120, 20), all = buildVirtualMesh(mesh), one = buildVirtualMesh(mesh, { levels: 0 }), two = buildVirtualMesh(mesh, { levels: 3 });
  const drawn = (built: typeof all) => { const d = load(built.record, built.bytes); return { finest: cut(d, 0).index.length / 3, coarsest: cut(d, 1e9).index.length / 3, open: openEdges(d, 1e9) }; };
  const [a, b, c] = [all, one, two].map(drawn), triangles = mesh.index.length / 3;
  assert.deepEqual(b, { finest: triangles, coarsest: triangles, open: 0 });
  assert.equal(c.finest, triangles);
  assert.ok(c.coarsest < triangles && c.coarsest > a.coarsest, `${c.coarsest} between ${a.coarsest} and ${triangles}`);
  assert.equal(c.open, 0);
});

test("detail below `finest` is left out, and what stays is still whole", () => {
  const mesh = knot(), all = buildVirtualMesh(mesh).record, less = buildVirtualMesh(mesh, { finest: 0.01 }), last = less.record.steps.at(-1)!;
  assert.equal(all.steps.at(-1)!.error, 0);
  assert.equal(last.error, Math.fround(0.01));
  assert.ok(last.clusters < all.steps.at(-1)!.clusters / 2 && last.triangles > 0);
  assert.equal(openEdges(load(less.record, less.bytes), last.error), 0);
});

test("an aggregate of more parts than a call takes arguments is built", () => {
  const n = 150_000, position = new Float32Array(n * 9), normal = new Float32Array(n * 9), surf = new Uint8Array(n * 12);
  for (let i = 0; i < n; i++) {
    const x = i % 50 * 0.08, y = Math.floor(i / 50) % 50 * 0.08, z = Math.floor(i / 2500) * 0.08;
    position.set([x, y, z, x + 0.05, y, z, x, y + 0.05, z], i * 9);
    for (let k = 0; k < 3; k++) normal[i * 9 + k * 3 + 2] = 1;
  }
  const { record } = buildVirtualMesh({ position, normal, surf, index: Uint32Array.from({ length: n * 3 }, (_, i) => i) }, { aggregate: 0.3 });
  assert.ok(record.steps.length > 1);
});

test("a pattern in the colours of the vertices stays as long as its stripes are wider than the error", () => {
  // A cross of red over fields of blue, with white between them, in cells of 4 cm. All of it is flat.
  const wide = 40, high = 20, cell = 0.04, position: number[] = [], normal: number[] = [], data: number[] = [], index: number[] = [];
  const colour = (x: number, y: number) => {
    const d = Math.abs(Math.abs(x + 0.5 - wide / 2) / 2 - Math.abs(y + 0.5 - high / 2));
    return d < 1.5 ? [0.6, 0.01, 0.02] : d < 3.5 ? [0.8, 0.8, 0.8] : [0.01, 0.03, 0.25];
  };
  for (let y = 0; y < high; y++) for (let x = 0; x < wide; x++) {
    const n = position.length / 3;
    for (const [a, b] of [[0, 0], [1, 0], [1, 1], [0, 1]]) { position.push((x + a) * cell, (y + b) * cell, 0); normal.push(0, 0, 1); data.push(...colour(x, y)); }
    index.push(n, n + 1, n + 2, n, n + 2, n + 3);
  }
  const corners = position.length / 3, mesh = { position: Float32Array.from(position), normal: Float32Array.from(normal), uv: new Float32Array(2 * corners), index: Uint32Array.from(index) };
  const dag = buildDag(mesh, { extra: { data: Float32Array.from(data), size: 3, weights: [0.03, 0.03, 0.03], hue: 3 } }), P = dag.position;
  const drawn = (error: number) => dag.clusters.filter(c => c.error <= error && c.parentError > error).flatMap(c => Array.from(c.triangles));
  const wrong = (triangles: number[]) => {
    let off = 0;
    for (let y = 0; y < high; y++) for (let x = 0; x < wide; x++) {
      const [px, py] = [(x + 0.51) * cell, (y + 0.47) * cell], want = colour(x, y);
      let right = false;
      for (let t = 0; t < triangles.length && !right; t += 3) {
        const [a, b, c] = triangles.slice(t, t + 3), [ux, uy, vx, vy, qx, qy] = [P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[c * 3] - P[a * 3], P[c * 3 + 1] - P[a * 3 + 1], px - P[a * 3], py - P[a * 3 + 1]];
        const d = ux * vy - uy * vx, u = (qx * vy - qy * vx) / d, v = (ux * qy - uy * qx) / d;
        right = u >= 0 && v >= 0 && u + v <= 1 && want.every((w, k) => Math.abs(data[dag.source[a] * 3 + k] * (1 - u - v) + data[dag.source[b] * 3 + k] * u + data[dag.source[c] * 3 + k] * v - w) < 0.1);
      }
      if (!right) off++;
    }
    return off / (wide * high);
  };
  // 1600 at first. The white is some 7 cm wide.
  const [close, far] = [drawn(0.015), drawn(0.03)];
  assert.ok(close.length / 3 < 600 && far.length < close.length / 2, `${close.length / 3} and ${far.length / 3} triangles`);
  assert.ok(wrong(close) < 0.02 && wrong(far) < 0.2, `${wrong(close)} and ${wrong(far)} of the flag have another colour`);
});

test("a texture goes on over new triangles, also beside slivers", () => {
  // A wall of courses. The edge below each has a corner every 5 cm, and all of these go to one far away.
  const long = 8, courses = 12, high = 0.2, steps = 160, position: number[] = [], normal: number[] = [], uv: number[] = [], index: number[] = [];
  const corner = (x: number, y: number) => { position.push(x, y, 0); normal.push(0, 0, 1); uv.push(x * 0.3 + 5, y * 0.3 + 40); return position.length / 3 - 1; };
  for (let c = 0; c < courses; c++) {
    const y = c * high, far = corner(long, y + high), below = Array.from({ length: steps + 1 }, (_, i) => corner(i / steps * long, y));
    for (let i = 0; i < steps; i++) index.push(below[i], below[i + 1], far);
    index.push(far, corner(0, y + high), below[0]);
  }
  const corners = position.length / 3, mesh = { position: Float32Array.from(position), normal: Float32Array.from(normal), uv: Float32Array.from(uv), index: Uint32Array.from(index) };
  const dag = buildDag(mesh, { joints: 1, extra: { data: new Float32Array(3 * corners).fill(0.5), size: 3, weights: [0.03, 0.03, 0.03], hue: 3 } }), P = dag.position, U = dag.uv!;
  let all = 0, off = 0;
  for (const c of dag.clusters) if (c.error > 0) for (let t = 0; t < c.triangles.length; t += 3) {
    const [i, j, k] = c.triangles.slice(t, t + 3), area = Math.abs((P[j * 3] - P[i * 3]) * (P[k * 3 + 1] - P[i * 3 + 1]) - (P[j * 3 + 1] - P[i * 3 + 1]) * (P[k * 3] - P[i * 3]));
    all += area;
    if ([i, j, k].some(v => Math.abs(U[v * 2] - P[v * 3] * 0.3 - 5) > 0.02 || Math.abs(U[v * 2 + 1] - P[v * 3 + 1] * 0.3 - 40) > 0.02)) off += area;
  }
  assert.ok(all > 0 && off / all < 0.01, `${off / all} of the new triangles have lost their texture`);
});

test("a fixed delivery cut is still closed and retains its material words, normals and shared edges", () => {
  const mesh = knot(150, 28);
  const n = mesh.position.length / 3;
  mesh.surf = Uint8Array.from({ length: n * 4 }, (_, i) => i % 256);
  mesh.paint = Uint8Array.from({ length: n * 4 }, (_, i) => (i * 7 + 3) % 256);
  const { record, bytes } = buildVirtualMesh(mesh, { name: "coat" });
  const full = load(record, bytes);
  for (const error of [0, 0.002, 0.019, 0.1]) {
    const prefix = slicePrefix(record, error);
    const slab = new Uint8Array(prefix.bytes + 1);
    slab.set(bytes.subarray(0, prefix.bytes), 1); // a deliberately unaligned source
    const item = sliceMesh(record, slab.subarray(1), { error });
    assert.equal(item.record.steps.length, 1);
    assert.equal(item.record.offset, 0);
    const expected = cutMesh(full, error);
    let called = 0;
    const gpu = unpackSlice(item, (position, index) => {
      called++;
      assert.equal(position.length, expected.position.length);
      assert.deepEqual(index, expected.index);
    });
    assert.equal(called, 1);
    const delivered = load(item.record, gpu);
    assert.equal(openEdges(delivered, 0), 0);
    assert.equal(openEdges(delivered, 100), 0);
    const got = cutMesh(delivered, 0);
    assert.deepEqual(got.uv, expected.uv);
    assert.deepEqual(got.normal, expected.normal);
    assert.deepEqual(got.surf, expected.surf);
    assert.deepEqual(got.paint, expected.paint);
    assert.deepEqual(got.index, expected.index);
    for (let i = 0; i < got.position.length; i++) {
      assert.ok(Math.abs(got.position[i] - expected.position[i]) <= 0.5 / GRID);
    }
  }
});

test("distance-based allowances must give a complete surface, including the transition to the finest groups", () => {
  const { record, bytes } = buildVirtualMesh(knot(), { name: "island" });
  const item = sliceMesh(record, bytes, {
    error: 0, normalBits: 10,
    allowance: (x, y, z, r) => Math.max(0, Math.hypot(x - 1, y, z) - r - 0.4) * 0.11,
  });
  const got = load(item.record, unpackSlice(item));
  assert.equal(openEdges(got, 0), 0);
  const triangles = item.record.steps[0].triangles;
  assert.ok(triangles > record.steps[0].triangles && triangles < record.steps.at(-1)!.triangles);
  assert.equal(cut(got, 0).index.length, triangles * 3);
});

test("bad baked slices fail before an invalid surface can enter the renderer", () => {
  const { record, bytes } = buildVirtualMesh(knot(80, 14));
  assert.throws(() => slicePrefix(record, -1));
  assert.throws(() => sliceMesh(record, bytes.subarray(0, 1), { error: 0 }));
  assert.throws(() => sliceMesh(record, bytes, { error: 0, normalBits: 17 }));
  assert.throws(() => sliceMesh(record, bytes, { error: 0, allowance: () => Infinity }));
  const item = sliceMesh(record, bytes, { error: 0.01 });
  const { data } = item, { vertices, clusters } = item.record.steps[0];
  const at = vertices * LANES;
  assert.throws(() => unpackSlice({ ...item, data: data.subarray(1) }));
  assert.throws(() => unpackSlice({ data, record: { ...item.record, bytes: 2 ** 30 } }));
  for (const [index, value] of [[at + 20, 0], [at + 20, 65], [at + 21, 0], [at + clusters * HEAD, 127], [data.length - 1, 255]]) {
    const bad = data.slice();
    bad[index] = value;
    assert.throws(() => unpackSlice({ ...item, data: bad }));
  }
});

test("transport prediction leaves every GPU word unchanged, with both shared and split vertices", () => {
  const g = new TorusKnotGeometry(1, 0.35, 100, 19).toNonIndexed();
  const split = {
    position: g.attributes.position.array as Float32Array, normal: g.attributes.normal.array as Float32Array,
    uv: g.attributes.uv.array as Float32Array, index: Uint32Array.from({ length: g.attributes.position.count }, (_, i) => i)
  };
  for (const mesh of [knot(80, 15), split] as MeshData[]) {
    const count = mesh.position.length / 3;
    mesh.surf = Uint8Array.from({ length: count * 4 }, (_, i) => (i * 231 + (i >> 3)) % 256);
    mesh.paint = Uint8Array.from({ length: count * 4 }, (_, i) => i * 17 % 256);
    assert.ok(mesh.uv);
    for (let i = 0; i < mesh.uv.length; i++) mesh.uv[i] = (i % 2 ? -1 : 1) * (i % 31) / 2;
    const { record, bytes } = buildVirtualMesh(mesh, { name: "prediction" });
    for (const error of [0, 0.04, 2]) for (const normalBits of [8, 10, 16]) {
      const plain = sliceMesh(record, bytes, { error, normalBits });
      const delta = sliceMesh(record, bytes, { error, normalBits, predict: true });
      assert.equal(delta.record.slice, "delta1");
      const expected = unpackSlice(plain);
      assert.deepEqual(unpackSlice(delta), expected);
      assert.deepEqual(unpackSlice(delta), expected); // The wire bytes are not scratch space.
      assert.throws(() => unpackSlice({ ...delta, data: delta.data.subarray(0, delta.data.length - 1) }));
      assert.throws(() => unpackSlice({ ...plain, data: delta.data }));
      if (mesh === split && !error) {
        const n = delta.record.steps[0].vertices, d = delta.data;
        assert.ok(d.subarray(0, n).some((l, i) => (l & d[i+n] & d[i+2*n] & d[i+3*n]) === 255));
        const bad = d.slice();
        for (let j = 0; j < 4; j++) bad[j*n] = 255;
        assert.throws(() => unpackSlice({ record: delta.record, data: bad }), /position reference/);
      }
    }
  }
});
