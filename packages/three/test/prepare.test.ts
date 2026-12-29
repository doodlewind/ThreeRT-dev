import assert from "node:assert/strict";
import { test } from "node:test";
import * as T from "three/webgpu";
import { view, type Plan, type SurfaceRecord } from "../src/prepare/file.ts";
import { fit, type Room } from "../src/prepare/fit.ts";
import { describe, prepare, type Prepared } from "../src/prepare/prepare.ts";
import { reduce } from "../src/prepare/reduce.ts";
import { STANDS } from "../src/prepare/sight.ts";
import { collect, eyes, faced, samples } from "../src/prepare/scene.ts";
import { visible } from "../src/prepare/seen.ts";
import { decide, GROUP, linksOf, NONE, RUN } from "../src/prepare/runs.ts";
import { between, price, StillLight } from "../src/prepare/still-light.ts";
import { gaps } from "../src/prepare/gap.ts";
import { means } from "../src/prepare/mean.ts";
import { directions, FRONT, straight } from "../src/prepare/light.ts";
import { tracer, tree } from "../src/prepare/trace.ts";
import { shown } from "../src/prepare/shown.ts";
import { shares, under } from "../src/prepare/under.ts";

const ROOM: Room = { geometry: 1e9, vertex: 32, index: 2, radians: 0.01, light: ["sky"] };
type Shape = { position: Float32Array; index: ArrayLike<number>; runs: Uint32Array; groups: Float32Array };
/** The triangles that a renderer draws from an eye, and how many of them. */
function drawn({ index, runs, groups }: Shape, eye: number[], radians: number, links = linksOf(runs, groups.length / GROUP)) {
  const coarse = new Uint8Array(groups.length / GROUP), out: number[] = [];
  decide(groups, links, eye[0], eye[1], eye[2], radians, 0, coarse);
  for (let r = 0; r < runs.length; r += RUN) {
    const [first, many, made, into] = runs.subarray(r, r + 4);
    if ((made === NONE || coarse[made]) && !(into !== NONE && coarse[into])) for (let k = first; k < first + many; k++) out.push(index[k]);
  }
  return out;
}
/** Edges that an odd number of triangles use, by place: a closed mesh has none. */
function open(position: Float32Array, index: number[]) {
  const edges = new Map<string, number>(), key = (v: number) => position.subarray(3 * v, 3 * v + 3).join();
  for (let i = 0; i < index.length; i += 3) for (let k = 0; k < 3; k++) {
    const a = key(index[i + k]), b = key(index[i + ((k + 1) % 3)]), e = a < b ? a + "|" + b : b + "|" + a;
    edges.set(e, (edges.get(e) ?? 0) + 1);
  }
  return [...edges.values()].filter((n) => n % 2).length;
}
const shared = (a: Float32Array | Uint32Array | Uint8Array) => { const s = new SharedArrayBuffer(a.byteLength); new Uint8Array(s).set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)); return s; };
/** A geometry's corners as the tool has them, all white. */
function soup(g: T.BufferGeometry) {
  const { position: p, normal: n, uv } = g.attributes, i = g.index!.array, out = new Float32Array(11 * i.length);
  for (let k = 0; k < i.length; k++) out.set([...[p.getX(i[k]), p.getY(i[k]), p.getZ(i[k])].map((x) => Math.round(x * 2000) / 2000), n.getX(i[k]), n.getY(i[k]), n.getZ(i[k]), 1, 1, 1, uv.getX(i[k]), uv.getY(i[k])], 11 * k);
  return out;
}
const joined = (parts: Float32Array[]) => { const all = new Float32Array(parts.reduce((s, p) => s + p.length, 0)); let at = 0; for (const p of parts) { all.set(p, at); at += p.length; } return all; };
/** A tree of the triangles at `corners`, each called by its number. */
const standing = (corners: Float32Array) => tree(Float32Array.from({ length: corners.length / 11 * 3 }, (_, i) => corners[11 * Math.floor(i / 3) + (i % 3)]), Uint32Array.from({ length: corners.length / 33 }, (_, i) => i));
const alone = (corners: Float32Array, side: (triangle: number) => number, crowd = false) => {
  const n = corners.length / 11;
  return reduce({
    surfaces: [{ soup: shared(corners), corner: 0, importance: 1, crowd, thin: false }], ids: shared(new Uint32Array(n)), seen: shared(Uint8Array.from({ length: n / 3 }, (_, t) => side(t))),
    open: shared(new Float32Array(1).fill(2)), light: shared(new Uint8Array(1).fill(200)), channels: 1, weights: [0.04], tree: standing(corners), world: new T.Matrix4().elements, eye: 1.6,
  })(0);
};

test("runs are decided about by groups alone, and no cut has a gap", async () => {
  const shape = await alone(soup(new T.TorusKnotGeometry(1, 0.35, 300, 40)), () => 1);
  let before = Infinity;
  for (const radians of [0, 0.002, 0.01, 0.04, 0.2]) for (const eye of [[0, 0, 3], [1.6, 0.2, 0], [0, 20, 0]]) {
    const index = drawn(shape, eye, radians);
    // From where two strands are one to the eye they are one, and what they look at each other with is gone.
    if (radians * Math.hypot(...eye) < 0.05) assert.equal(open(shape.position, index), 0, `${radians} rad from ${eye}`);
    // Where the error is more than a strand is thick (0.7 m), all of the knot is within two pixels and there is no inside.
    const thick = radians * Math.hypot(...eye) < 0.7;
    const trace = tracer(tree(Float32Array.from(index.flatMap((v) => [...shape.position.subarray(3 * v, 3 * v + 3)])), new Uint32Array(index.length / 3)));
    let inside = 0;  // The second eye is in the middle of a strand.
    for (let i = 0; i < 5000; i++) { const way = [0, 1, 2].map((a) => 1.6 * Math.sin((i + 1) * [1.7, 2.3, 3.1][a]) - eye[a]), l = Math.hypot(...way), hit = trace(eye[0], eye[1], eye[2], way[0] / l, way[1] / l, way[2] / l); if (hit.part >= 0 && hit.back) inside++; }
    if (thick && eye[0] !== 1.6) assert(inside < 25, `${inside} of 5000 rays look inside, ${radians} rad from ${eye}`);
    if (eye[1] === 20) { assert(index.length <= before); before = index.length; }
  }
  assert(before < 0.1 * 300 * 40 * 6, `${before / 3} triangles from far away`);
});

test("a wall of stones loses their sides once a joint is less than two pixels, and nobody looks through it", async () => {
  // Stones of 40 by 20 cm, each row half a stone further, 12 mm apart, with their edges cut off.
  const stones: Float32Array[] = [], shape = new T.Shape([[-0.194, -0.094], [0.194, -0.094], [0.194, 0.094], [-0.194, 0.094]].map(([x, y]) => new T.Vector2(x, y)));
  const stone = new T.ExtrudeGeometry(shape, { depth: 0.13, bevelEnabled: true, bevelSegments: 1, bevelSize: 0.005, bevelOffset: -0.005, bevelThickness: 0.005 }), n = stone.attributes.position.count;
  stone.setIndex(Array.from({ length: n }, (_, i) => i));
  for (let y = 0; y < 16; y++) for (let x = 0; x < 12; x++) stones.push(soup(stone.clone().translate(0.4 * x + (y % 2) * 0.2, 0.2 * y, 0)));
  const all = joined(stones), wall = await alone(all, (t) => (all[33 * t + 5] < -0.5 ? 0 : 1)), many = 12 * 16;
  const look = (e: number) => {
    const index = drawn(wall, [2.4, 1.6, 100], e / 99.8), P = (v: number) => wall.position.subarray(3 * v, 3 * v + 3), corners = Float32Array.from(index.flatMap((v) => [...P(v)]));
    let front = 0, sides = 0, through = 0;
    for (let t = 0; t < corners.length; t += 9) { const [a, b, c] = [0, 3, 6].map((k) => new T.Vector3().fromArray(corners, t + k)), n = b.sub(a).cross(c.sub(a)), area = n.length() / 2; if (n.z / 2 / area > 0.7) front += area; else sides += area; }
    const trace = tracer(tree(corners, new Uint32Array(corners.length / 9)));
    for (let i = 0; i < 4000; i++) if (trace(0.3 + 4.2 * ((i * 0.618034) % 1), 0.1 + 2.9 * ((i * 0.414214) % 1), 5, 0.0001, 0.0001, -1).part < 0) through++;
    return { triangles: index.length / 3, front, sides, through: through / 4000 };
  };
  const near = look(0.001), far = look(0.026);
  assert(near.sides > near.front && near.through > 0.05, `${JSON.stringify(near)}: the joints are open`);
  // The ends of the rows are open to the side.
  assert(far.sides < 0.13 * near.sides, `${far.sides} of ${near.sides} m² of sides`);
  assert(far.front > near.front && far.front < 4.8 * 3.2 * 1.05, `${far.front} m² of front`);
  assert(far.through < 0.004, `${far.through} of all rays go through`);
  assert(far.triangles < 2 * many, `${far.triangles} triangles for ${many} stones`);
});

test("a level that lies behind what it stands for has the look of that", () => {
  // Red stones in the light, two of them, and black mortar five centimetres behind them that has none.
  const face = (x: number, y: number, z: number, w: number, h: number, red: number) => { const s = soup(new T.PlaneGeometry(w, h).translate(x, y, z)); for (let o = 0; o < s.length; o += 11) s.set([red, 0, 0], o + 6); return s; };
  const wall = joined([face(-0.5, 0, 0.05, 0.96, 1, 1), face(0.5, 0, 0.05, 0.96, 1, 0.25), face(0, 0, 0, 4, 1, 0)]), n = wall.length / 11, light = new Uint8Array(n).fill(200, 0, 12);
  const front = shown(standing(wall), new T.Matrix4().elements, Uint32Array.from({ length: n }, (_, i) => i), new Uint8Array(n / 3).fill(1), light, 1);
  const look = (x: number, z: number, error: number, red: number, bright: number) => { const to = { color: [red, 0, 0] as [number, number, number], light: Uint8Array.of(bright) }; front(Float32Array.of(x, 0, z), Float32Array.of(0, 0, 1), 0, error, to, wall, 0); return [to.color[0], to.light[0]]; };
  assert.deepEqual(look(-0.5, 0, 0.1, 0, 0), [1, 200]);
  // A finer level knows them apart: there the mortar is not seen, and nobody asks.
  assert.deepEqual(look(-0.5, 0, 0.02, 0, 0), [0, 0]);
  // Beside the stones it is what one sees.
  assert.deepEqual(look(1.5, 0, 0.1, 0, 0), [0, 0]);
  // A stone's own corner keeps its colour beside the next one, and gets the light of around it: most of that of the stones.
  const [red, bright] = look(-0.03, 0.05, 0.1, 1, 90);
  assert.equal(red, 1);
  assert(bright > 170 && bright < 200, String(bright));
});

test("what lies open between things is no side of a joint", () => {
  // An alley whose floor ends inside the walls around it, a board of 1 cm in the open, and a box half a centimetre from a wall.
  const quad = (a: number[], b: number[], c: number[], d: number[]) => [a, b, c, a, c, d].flat(), floor = quad([-1.2, 0, 4], [1.2, 0, 4], [1.2, 0, 0], [-1.2, 0, 0]);
  const left = quad([-1, -1, 4], [-1, -1, 0], [-1, 3, 0], [-1, 3, 4]), right = quad([1, -1, 0], [1, -1, 4], [1, 3, 4], [1, 3, 0]), front = quad([0, 1, 2], [0.4, 1, 2], [0.4, 2, 2], [0, 2, 2]), back = quad([0.4, 1, 1.99], [0, 1, 1.99], [0, 2, 1.99], [0.4, 2, 1.99]);
  const side = quad([0.995, 0.2, 1], [0.995, 0.2, 0.5], [0.995, 0.8, 0.5], [0.995, 0.8, 1]);
  const all = Float32Array.from([...floor, ...left, ...right, ...front, ...back, ...side]), away = gaps(tree(all, new Uint32Array(all.length / 9)), new T.Matrix4().elements, 1.6), at = (list: number[], near: number) => away(list.slice(0, 9), near);
  assert.equal(at(floor, 0.3), Infinity);
  for (const board of [front, back]) assert.equal(at(board, 0.05), Infinity);
  assert(Math.abs(at(side, 0.02) - 0.005) < 1e-4, String(at(side, 0.02)));
  assert.equal(at(right, 0.02), Infinity);
  assert(Math.abs(at(left, 2.5) - 2) < 0.02, String(at(left, 2.5)));
});

test("a curtain behind a window is no side of a joint", () => {
  // A wall from which 0.4 m by 1 m are missing, and a curtain 4 cm behind it that is larger than the window.
  const quad = (a: number[], b: number[], c: number[], d: number[]) => [a, b, c, a, c, d].flat(), upright = (x0: number, y0: number, x1: number, y1: number, z: number) => quad([x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]);
  const inner = (x0: number, y0: number, x1: number, y1: number) => quad([x1, y0, 0], [x0, y0, 0], [x0, y1, 0], [x1, y1, 0]), curtain = upright(-0.4, 0.8, 0.4, 2.2, -0.04), behind = upright(-0.9, 0.8, -0.5, 2.2, -0.04);
  const wall = [[-2, 0, -0.2, 3], [0.2, 0, 2, 3], [-0.2, 0, 0.2, 1], [-0.2, 2, 0.2, 3]].flatMap(([a, b, c, d]) => [...upright(a, b, c, d, 0.1), ...inner(a, b, c, d)]);
  const all = Float32Array.from([...wall, ...curtain, ...behind]), away = gaps(tree(all, new Uint32Array(all.length / 9)), new T.Matrix4().elements, 1.6);
  for (const t of [0, 9]) {
    assert.equal(away(curtain.slice(t, t + 9), 0.05), Infinity);
    assert(Math.abs(away(behind.slice(t, t + 9), 0.05) - 0.04) < 1e-3);
  }
});

test("of a crowd there are fewer and larger parts from afar, as much of them as before", async () => {
  let state = 5;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647, leaf = new T.PlaneGeometry(0.1, 0.06), leaves: Float32Array[] = [];
  for (let i = 0; i < 3000; i++) leaves.push(soup(leaf.clone().rotateX(6 * random()).rotateY(6 * random()).translate(2 * random(), 2 * random(), 2 * random())));
  const shape = await alone(joined(leaves), () => 3, true), area = (index: number[]) => {
    let sum = 0;
    for (let t = 0; t < index.length; t += 3) { const [a, b, c] = [0, 1, 2].map((k) => new T.Vector3().fromArray(shape.position, 3 * index[t + k])); sum += b.sub(a).cross(c.sub(a)).length() / 2; }
    return sum;
  };
  const near = drawn(shape, [1, 1, 5], 1e-5), far = drawn(shape, [1, 1, 60], 0.002);
  assert.equal(near.length / 6, 3000);
  assert(Math.abs(area(near) - 3000 * 0.006) < 0.1, String(area(near)));
  assert(far.length < 0.3 * near.length, `${far.length / 6} parts from afar`);
  assert(Math.abs(area(far) / area(near) - 1) < 0.1, String(area(far) / area(near)));
  assert(shape.sides.every((s) => s === 3));
});

test("what is seen from behind alone is turned, and only what is seen from both sides says so", async () => {
  const corners = soup(new T.PlaneGeometry(4, 4, 8, 8)), face = (s: { position: Float32Array; index: Uint32Array }, t: number) => {
    const [a, b, c] = [0, 1, 2].map((k) => new T.Vector3().fromArray(s.position, 3 * s.index[3 * t + k]));
    return b.sub(a).cross(c.sub(a)).z;
  };
  for (const [side, z, kept] of [[1, 1, 1], [2, -1, 1], [3, 1, 3]] as const) {
    const s = await alone(corners, () => side);
    assert.equal(s.sides.length, s.index.length / 3);
    for (let t = 0; t < s.sides.length; t++) { assert.equal(Math.sign(face(s, t)), z); assert.equal(s.sides[t], kept); }
  }
  assert.equal((await alone(corners, () => 0)).index.length, 0);
});

test("a sheet that is seen from both sides is two, back to back", async () => {
  const corners = soup(new T.PlaneGeometry(4, 4, 8, 8)), n = corners.length / 11;
  const s = await reduce({
    surfaces: [{ soup: shared(corners), corner: 0, importance: 1, crowd: false, thin: false, part: "sheets" }], ids: shared(new Uint32Array(n)), behind: shared(new Uint32Array(n).fill(1)), seen: shared(new Uint8Array(n / 3).fill(7)),
    open: shared(new Float32Array(2).fill(2)), light: shared(Uint8Array.of(200, 40)), channels: 1, weights: [0.04], tree: standing(corners), world: new T.Matrix4().elements, eye: 1.6,
  })(0), area = [0, 0];
  assert(s.sides.every((side) => side === 1));
  const index = drawn(s, [0, 0, 3], 1e-5);
  for (let t = 0; t < index.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => new T.Vector3().fromArray(s.position, 3 * index[t + k])), z = a.z, twice = b.sub(a).cross(c.sub(a)).z, back = Number(twice < 0);
    area[back] += Math.abs(twice) / 2;
    assert(Math.abs(z + 0.001 * back) < 1e-6, String(z));
    for (let k = 0; k < 3; k++) assert.equal(s.light[index[t + k]], back ? 40 : 200);
  }
  assert(area.every((a) => Math.abs(a - 16) < 1e-3), String(area));
  // Another job has all the rest.
  assert.equal((await reduce({
    surfaces: [{ soup: shared(corners), corner: 0, importance: 1, crowd: false, thin: false, part: "solid" }], ids: shared(new Uint32Array(n)), seen: shared(new Uint8Array(n / 3).fill(7)),
    open: shared(new Float32Array(1).fill(2)), light: shared(new Uint8Array(1)), channels: 1, weights: [0.04], tree: standing(corners), world: new T.Matrix4().elements, eye: 1.6,
  })(0)).index.length, 0);
});

/** A yard: ground, a wall right through it, a box and a thing full of detail on this side, and one box behind the wall. */
function yard(more: { wall?: boolean } = {}) {
  const root = new T.Group(), add = (name: string, g: T.BufferGeometry, x: number, y: number, z: number, m: Partial<T.MeshStandardMaterialParameters> = {}) => {
    const mesh = new T.Mesh(g, new T.MeshStandardMaterial({ name, color: 0x808080, ...m }));
    mesh.name = name;
    mesh.position.set(x, y, z);
    root.add(mesh);
    return mesh;
  };
  (root as unknown as { static: boolean }).static = true;
  add("ground", new T.PlaneGeometry(40, 40, 20, 20).rotateX(-Math.PI / 2), 0, 0, 0);
  if (more.wall !== false) add("wall", new T.BoxGeometry(40, 12, 0.4), 0, 6, -6);
  add("hidden", new T.BoxGeometry(1, 1, 1), 0, 0.5, -10);
  add("box", new T.BoxGeometry(2, 2, 2), 4, 1, 0);
  add("knot", new T.TorusKnotGeometry(0.8, 0.25, 200, 24), -4, 1.6, 0);
  add("flag", new T.PlaneGeometry(1.5, 1, 6, 4).rotateY(Math.PI / 2), 0, 2, 3);
  const sun = new T.DirectionalLight(0xffffff, 3), lamp = new T.PointLight(0xffaa66, 20, 12), camera = new T.PerspectiveCamera();
  describe(sun, { moves: { at: [12], towards: () => ({ x: 0, y: 1, z: 0 }) }, sky: { all: () => 1 } });
  describe(lamp, { changes: "power", group: "lamps" });
  lamp.position.set(4, 3, 3);
  describe(camera, { within: { area: [-9, -3, 9, 9], floor: (x, z) => (Math.abs(x - 4) < 1.1 && Math.abs(z) < 1.1 ? undefined : 0), eyes: [1.5, 2.6], ground: { step: 0.5, area: [-9, -3, 12, 9], height: (x, z) => (Math.abs(x - 4) < 1 ? (Math.abs(z) < 1 ? 2 : undefined) : undefined) } } });
  root.add(sun, lamp, camera);
  return root;
}
/** Some ground, for tests of what stands on it. */
function plot() {
  const root = Object.assign(new T.Group(), { static: true }), sun = new T.DirectionalLight();
  root.add(new T.Mesh(new T.PlaneGeometry(6, 6).rotateX(-Math.PI / 2), new T.MeshStandardMaterial({ name: "ground" })));
  root.add(describe(sun, { moves: { at: [12], towards: () => ({ x: 0, y: 1, z: 0 }) }, sky: { all: () => 1 } }));
  root.add(describe(new T.PerspectiveCamera(), { within: { area: [-1, -1, 1, 1], floor: () => 0, eyes: [1.5, 2] } }));
  return root;
}
const dataOf = ({ bytes }: Pick<Prepared, "bytes">) => { const out = new Uint8Array(bytes.size); let at = 0; for (const p of bytes.parts) { out.set(p, at); at += p.length; } return out.buffer; };
const shapeOf = (data: ArrayBuffer, s: SurfaceRecord): Shape => ({ position: view(data, s.position), index: view(data, s.index), runs: view(data, s.runs), groups: view(data, s.groups) });
/** The largest value of a channel among the vertices that a test picks. */
function lit(plan: Plan, data: ArrayBuffer, key: string, kind: string, where: (x: number, y: number, z: number) => boolean) {
  const s = plan.surfaces.find((s) => s.key === key)!, p = view<Float32Array>(data, s.position), light = view<Uint8Array>(data, s.light), C = plan.channels.length, c = plan.channels.findIndex((c) => c.kind === kind);
  let most = -1;
  for (let v = 0; v < s.vertices; v++) if (where(p[3 * v], p[3 * v + 1], p[3 * v + 2])) most = Math.max(most, (light[C * v + c] / 255) ** 2 * plan.channels[c].full);
  assert(most >= 0, `no vertex of ${key} there`);
  return most;
}

test("a coarse corner has the mean of what is around it and faces as it does", () => {
  // A step: a floor of black and white stripes 5 cm wide, and a red riser at its end.
  const position: number[] = [], normal: number[] = [], shade: number[][] = [], quad = (p: number[][], n: number[], c: number[]) => { for (const k of [0, 1, 2, 0, 2, 3]) { position.push(...p[k]); normal.push(...n); shade.push(c); } };
  for (let i = 0; i < 40; i++) for (let j = 0; j < 40; j++) quad([[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]].map(([x, y]) => [x / 20, y / 20, 0]), [0, 0, 1], i % 2 ? [1, 1, 1] : [0, 0, 0]);
  for (let j = 0; j < 40; j++) quad([[2, j / 20, 0], [2, (j + 1) / 20, 0], [2, (j + 1) / 20, -0.2], [2, j / 20, -0.2]], [1, 0, 0], [1, 0, 0]);
  const mean = means(Float32Array.from(position), Float32Array.from(normal), Uint32Array.from({ length: shade.length }, (_, i) => i), 3, (v, w, to, at) => { for (let a = 0; a < 3; a++) to[at + a] += w * shade[v][a]; }), out = new Float64Array(3);
  assert(mean.at(1, 1, 0, 0, 0, 1, 0.4, out));
  assert([...out].every((c) => Math.abs(c - 0.5) < 0.06), String(out));
  assert(mean.at(2, 1, 0, 0, 0, 1, 0.4, out) && out[1] > 0.4, String(out));
  assert(mean.at(2, 1, 0, 1, 0, 0, 0.4, out));
  assert.deepEqual([...out].map((c) => Math.round(1e4 * c) / 1e4), [1, 0, 0]);
  assert(!mean.at(1, 1, 3, 0, 0, 1, 0.4, out) && !mean.at(1, 1, 0, 0, 0, -1, 0.4, out));
});

test("light is looked for right before the side that is seen", () => {
  // A cloth in soft folds, far from the origin, where a small turn of a normal is a long way.
  const cloth = new T.PlaneGeometry(2, 1, 80, 20), p = cloth.attributes.position, fold = (x: number) => 0.06 * Math.sin(5 * x);
  for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) + 60, p.getY(i) + 8, fold(p.getX(i)) + 40);
  cloth.computeVertexNormals();
  const root = Object.assign(new T.Group(), { static: true }).add(new T.Mesh(cloth, new T.MeshStandardMaterial()), describe(new T.PerspectiveCamera(), { within: { area: [50, 30, 70, 50], floor: () => 0, eyes: [1.5, 1.8] } }));
  const sampled = samples(collect(root));
  for (const [code, sides] of [[1, [1]], [2, [-1]], [7, [1, -1]]] as const) {
    const { places, ways } = faced(sampled, new Uint8Array(sampled.pale.length).fill(code), new Float32Array(2 * sampled.pale.length).fill(1 / 3)), count = ways.length / sides.length;
    sides.forEach((side, n) => {
      for (let s = n * count; s < (n + 1) * count; s++) {
        // Where the sample looks to is `ways`, along its normal or against it.
        const [x, , z, , , nz] = places.subarray(6 * s, 6 * s + 6), off = side * (z - 40 - fold(x - 60));
        assert.equal(Math.sign(ways[s] === 2 ? -nz : nz), side);
        assert(off > -0.002 && off < 0.02, `${off} m before side ${side}, seen ${code}`);
      }
    });
  }
});

test("what lies right under a cover has the light of the cover", () => {
  // Three beds of a metre: one behind a panel 6 mm before it, one in a block half a metre thick, one in the open.
  const solid: number[] = [], seen: number[] = [], quad = (x: number, z: number, wide: number, up: 1 | -1, code: number) => {
    const c = [[x - wide, 0], [x + wide, 0], [x + wide, 1], [x - wide, 1]].map(([u, v]) => [u, 2 * wide * (v - 0.5), z]);
    for (const k of up > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]) solid.push(...c[k]);
    seen.push(code, code);
  };
  for (const x of [0, 10, 20]) quad(x, 0, 0.5, 1, 1);
  quad(0, 0.006, 0.6, 1, 1);
  // The underside of the block is seen by nobody.
  quad(10, 0.006, 0.6, -1, 0);
  quad(10, 0.5, 0.6, 1, 1);
  const places = [0, 10, 20].flatMap((x) => [x, 0, 0, 0, 0, 1]), light = new SharedArrayBuffer(4 * 3);
  const at = straight({
    tree: tree(Float32Array.from(solid), Uint32Array.from({ length: seen.length }, (_, i) => i)), sky: [new Float32Array(directions.length).fill(1)], lamps: [], groups: 0, suns: [],
    at: shared(Float32Array.from(places)), solid: shared(Float32Array.from(solid)), seen: shared(Uint8Array.from(seen)), ways: shared(Uint8Array.of(1, 1, 1)), homes: shared(Uint32Array.of(0, 6, 12)), spots: shared(new Float32Array(2 * seen.length).fill(1 / 3)),
    side: new SharedArrayBuffer(3), hits: new SharedArrayBuffer(4 * 3 * FRONT), light, bulbs: new SharedArrayBuffer(0), open: new SharedArrayBuffer(4 * 3),
  } as unknown as Parameters<typeof straight>[0]);
  for (const s of [0, 1, 2]) at(s);
  const [covered, buried, open] = new Float32Array(light);
  assert.equal(open, 1);
  assert.equal(covered, 1);
  assert(buried < 0.05, String(buried));
});

test("the side of a stone that goes on under the mortar gets the light of what is seen of it", () => {
  // A joint a centimetre wide between two sides eight high, with mortar two below their tops. Light is asked for at the lower
  // edge of one side: once with nothing known of where it is seen, once with the middle of the part above the mortar.
  const solid: number[] = [], quad = (...c: number[][]) => { for (const k of [0, 1, 2, 0, 2, 3]) solid.push(...c[k]); };
  quad([0, 0, 1], [0, 0, -1], [0, 0.08, -1], [0, 0.08, 1]);
  quad([0.01, 0, -1], [0.01, 0, 1], [0.01, 0.08, 1], [0.01, 0.08, -1]);
  for (const y of [0.06, 0]) quad([-1, y, 1], [1, y, 1], [1, y, -1], [-1, y, -1]);
  const lit = (spot: number[]) => {
    const light = new SharedArrayBuffer(4), triangles = solid.length / 9, spots = Float32Array.from({ length: 2 * triangles }, (_, i) => spot[i % 2]);
    straight({
      tree: tree(Float32Array.from(solid), Uint32Array.from({ length: triangles }, (_, i) => i)), sky: [new Float32Array(directions.length).fill(1)], lamps: [], groups: 0, suns: [],
      at: shared(Float32Array.of(0, 0.03, 0.2, 1, 0, 0)), solid: shared(Float32Array.from(solid)), seen: shared(new Uint8Array(triangles).fill(1)), ways: shared(Uint8Array.of(1)), homes: shared(Uint32Array.of(0)), spots: shared(spots),
      side: new SharedArrayBuffer(1), hits: new SharedArrayBuffer(4 * FRONT), light, bulbs: new SharedArrayBuffer(0), open: new SharedArrayBuffer(4),
    } as unknown as Parameters<typeof straight>[0])(0);
    return new Float32Array(light)[0];
  };
  const dark = lit([-1, -1]);
  assert(dark < 0.03, String(dark));
  const got = lit([0.05, 0.9]);
  // At the mouth of the joint half of the sky is before it, and no more.
  assert(got > 0.3 && got < 0.6, String(got));
});

test("what has a picture sends on as much light as that is bright", () => {
  const wall = (color: number, mapped?: number) => {
    const mesh = new T.Mesh(new T.PlaneGeometry(2, 2), new T.MeshStandardMaterial({ color: new T.Color().setScalar(color) })), root = Object.assign(new T.Group(), { static: true });
    root.add(describe(mesh, { mapped }), describe(new T.PerspectiveCamera(), { within: { area: [-9, -9, 9, 9], floor: () => 0, eyes: [1.5, 1.8] } }));
    return collect(root).surfaces[0].pale;
  };
  const even = wall(0.3);
  assert(Math.abs(even[0] - 0.3) < 1e-3);
  // Its colour makes up for the picture.
  assert(wall(0.3 / 0.4, 0.4).every((v, i) => Math.abs(v - even[i]) < 1e-3));
});
test("a surface has one picture, and says what that is of", () => {
  const [stone, curtain] = ["stone", "curtain"].map((name) => Object.assign(new T.Texture(), { name })), look = (maps: object) => {
    const root = Object.assign(new T.Group(), { static: true });
    root.add(new T.Mesh(new T.PlaneGeometry(2, 2), new T.MeshStandardMaterial(maps)), describe(new T.PerspectiveCamera(), { within: { area: [-9, -9, 9, 9], floor: () => 0, eyes: [1.5, 1.8] } }));
    const { map, sends } = collect(root).surfaces[0].look;
    return [map, sends];
  };
  assert.deepEqual([{}, { map: stone }, { map: curtain, emissiveMap: curtain }, { emissiveMap: curtain }, { map: stone, emissiveMap: curtain }].map(look),
    [[undefined, undefined], ["stone", undefined], ["curtain", "too"], ["curtain", "alone"], ["stone", undefined]]);
});

test("copies of one geometry come out as if each were a mesh of its own", () => {
  const box = new T.BoxGeometry(1, 2, 3), material = new T.MeshStandardMaterial({ name: "box" }), places = [new T.Matrix4().makeTranslation(3, 1, 0), new T.Matrix4().makeRotationY(0.4).setPosition(-2, 1, 1), new T.Matrix4().makeScale(-1, 1, 1).setPosition(0, 1, 5)];
  const root = (objects: T.Object3D[]) => {
    const group = Object.assign(new T.Group(), { static: true }), camera = describe(new T.PerspectiveCamera(), { within: { area: [-9, -9, 9, 9], floor: () => 0, eyes: [1.5, 1.8] } });
    group.position.set(1, 0, 2);
    return group.add(...objects, camera);
  };
  const many = new T.InstancedMesh(box, material, 3), each = places.map((m, i) => {
    const colour = new T.Color(0.2 * i, 0.5, 1), one = new T.Mesh(box.clone(), material);
    many.setMatrixAt(i, m);
    many.setColorAt(i, colour);
    one.geometry.setAttribute("color", new T.Float32BufferAttribute(Array.from({ length: 24 }, () => colour.toArray()).flat(), 3));
    one.applyMatrix4(m);
    return one;
  });
  const [a, b] = [collect(root([many])), collect(root(each))].map(({ surfaces: [s] }) => Array.from(s.soup, (x) => Math.round(x * 1000) / 1000 + 0));
  assert.deepEqual(a, b);
  // Seen from outside, the mirrored one too.
  const centre = [0, 0, 0]; let volume = 0;
  for (let i = 0; i < a.length; i += 33) { const [p, q, r] = [0, 11, 22].map((k) => new T.Vector3(a[i + k] - centre[0], a[i + k + 1], a[i + k + 2])); volume += p.dot(q.cross(r)) / 6; }
  assert(Math.abs(volume - 18) < 0.05, String(volume));
});

test("what is seen of a triangle does not depend on those that a thread had before it", () => {
  const scene = collect(yard()), { solid } = samples(scene), n = solid.length / 9;
  const work = { tree: tree(solid, Uint32Array.from({ length: n }, (_, t) => t)), solid: shared(solid), eyes: shared(eyes(scene)), looks: new SharedArrayBuffer(8 * n) };
  const [up, down] = [(i: number) => i, (i: number) => n - 1 - i].map((nth) => {
    const seen = new SharedArrayBuffer(n), spots = new SharedArrayBuffer(8 * n), look = visible({ ...work, seen, spots });
    for (let i = 0; i < n; i++) look(nth(i));
    return { seen: new Uint8Array(seen), spots: new Float32Array(spots) };
  });
  assert(up.seen.some(Boolean) && !up.seen.every(Boolean));
  assert.equal(up.seen.filter((side, t) => side !== down.seen[t] || up.spots[2 * t] !== down.spots[2 * t] || up.spots[2 * t + 1] !== down.spots[2 * t + 1]).length, 0);
});

test("a scene is prepared from its objects and what is said of them", async (t) => {
  const done = await prepare(yard()), { plan } = done, data = dataOf(done);

  await t.test("the same scene gives the same, another gives something else", async () => {
    const again = await prepare(yard());
    assert.equal(again.plan.source, plan.source);
    // Not deepEqual: to say how a megabyte differs from another takes more memory than a CI machine has.
    assert(Buffer.from(dataOf(again)).equals(Buffer.from(data)), "the same scene gave other bytes");
    assert.notEqual((await prepare(yard({ wall: false }))).plan.source, plan.source);
  });
  await t.test("what no camera sees is not there", () => {
    assert(!plan.surfaces.some((s) => s.key === "hidden"));
    // The far side of the wall, its top, and the ground behind it.
    for (const key of ["wall", "ground"]) { const s = plan.surfaces.find((s) => s.key === key)!; assert(s.triangles < 0.9 * s.before, `${key}: ${s.triangles} of ${s.before}`); }
  });
  await t.test("light is a share of what the sky, the sun and the lamps are worth", () => {
    const top = (_: number, y: number) => y > 1.99;
    // The wall takes some of the sky away, and more of it from the side that faces it.
    const sky = lit(plan, data, "box", "sky", top), side = lit(plan, data, "box", "sky", (_, y, z) => y > 0.5 && y < 1.9 && z < -0.99);
    assert(sky > 0.7 && sky < 0.95, String(sky));
    assert(side < 0.6 * sky, String(side));
    assert(lit(plan, data, "box", "sun", top) > 0.99);
    assert(lit(plan, data, "box", "lamps", top) > 10 * lit(plan, data, "wall", "lamps", (x) => x < -15));
  });

  await t.test("a flag has two sides, each in its own light", () => {
    assert(!plan.surfaces.some((s) => s.key === "flag" && !s.sheets));
    const s = plan.surfaces.find((s) => s.key === "flag")!, C = plan.channels.length, c = plan.channels.findIndex((c) => c.kind === "lamps"), { position, index } = shapeOf(data, s), light = view<Uint8Array>(data, s.light), normal = view<Int16Array>(data, s.normal);
    const sides = [1, -1].map((way) => Array.from({ length: s.vertices }, (_, v) => v).filter((v) => Math.sign(normal[2 * v]) === way)), bright = sides.map((list) => list.reduce((n, v) => n + (light[C * v + c] / 255) ** 2 * plan.channels[c].full, 0) / list.length);
    assert(bright[0] > 10 * bright[1], `${bright} of the lamp in front of it`);
    // Back to back: whoever draws no backs sees one of them from either side.
    for (let t = 0; t < index.length; t += 3) {
      const [a, b, d] = [0, 1, 2].map((k) => new T.Vector3().fromArray(position, 3 * index[t + k])), way = Math.sign(b.sub(a).cross(d.sub(a)).x);
      for (let k = 0; k < 3; k++) { assert.equal(Math.sign(normal[2 * index[t + k]]), way); assert(Math.abs(position[3 * index[t + k]] - (way > 0 ? 0 : -0.001)) < 1e-6); }
    }
  });
  await t.test("light has the colour of what sent it on", () => {
    // All is grey here.
    assert.deepEqual(plan.sent!.colour, [1, 1, 1]);
    const [most, less] = plan.sent!.sky;
    assert(most > 0.1 && most < 1 && less > 0, String(plan.sent!.sky));
    const worth = [0, 1, 2].map(() => new T.Vector4()), sent = { colour: [1.2, 1, 0.5] as [number, number, number], sky: [1, 1] as [number, number] };
    price({ sky: ["all"], groups: ["lamps"], sent }, [{ kind: "sky", of: 0, full: 1 }, { kind: "sun-sent", of: 0, full: 0.5 }, { kind: "lamps", of: 0, full: 2 }], { at: 12, sky: { all: new T.Color(1, 1, 1) }, sun: new T.Color(2, 2, 2), lamps: { lamps: new T.Color(3, 3, 3) } }, [1], worth);
    assert.deepEqual(worth.map((v) => v.toArray()), [[1, 1.2, 6, 0], [1, 1, 6, 0], [1, 0.5, 6, 0]]);
  });
  await t.test("the ground is known at each place asked for, and where somebody can stand", () => {
    const { step, from, size, low, unit, data: ref } = plan.ground!, ground = view<Uint16Array>(data, ref), at = (x: number, z: number) => ground[(x - from[0]) / step + size[0] * ((z - from[1]) / step)];
    assert.deepEqual([step, from, size], [0.5, [-9, -3], [43, 25]]);
    assert.equal(ground.length, 43 * 25);
    const high = (x: number, z: number) => low + unit * ((at(x, z) >> 1) - 1);
    assert.deepEqual([high(0, 0), at(0, 0) & 1], [0, 1]);
    // The box: it has a height, and nobody gets onto it. Right beside it, nobody knows.
    assert(Math.abs(high(4, 0) - 2) < unit && !(at(4, 0) & 1));
    assert.equal(at(5, 0), 0);
    const fitted = fit(plan, data, { ...ROOM, light: ["sky", "sun"] });
    assert.deepEqual(view<Uint16Array>(dataOf(fitted), fitted.plan.ground!.data), ground);
  });
  await t.test("no light is asked for twice", () => {
    assert.throws(() => fit(plan, data, { ...ROOM, light: ["lamps", "lamps-sent"] }), /lamps-sent/);
    fit(plan, data, { ...ROOM, light: ["lamps"] });
  });
  await t.test("the air has the light of each side", () => {
    const { size: [wide, deep], from, square, channels, data: ref } = plan.air!, bytes = view<Uint8Array>(data, ref), step = bytes.length / (wide * deep), C = channels.length;
    // In front of the wall at z = -5.8, and near the lamp.
    const at = (x: number, z: number, face: number, c: number) => (bytes[(Math.floor((x - from[0]) / square) + wide * Math.floor((z - from[1]) / square)) * step + face * C + c] / 255) ** 2 * channels[c].full, sky = channels.findIndex((c) => c.kind === "sky");
    assert.equal(step, 6 * C + plan.lamps.length + plan.air!.suns!);
    assert(at(8, -2.5, 5, sky) < 0.7 * at(8, -2.5, 4, sky), "towards the wall and away from it");
    assert(at(8, 8, 2, sky) > 1.5 * at(8, 8, 0, sky) && at(8, 8, 0, sky) > 1.2 * at(8, 8, 3, sky), [0, 1, 2, 3, 4, 5].map((f) => at(8, 8, f, sky)).join());
  });

  const room = (geometry: number): Room => ({ geometry, vertex: 26, index: 2, radians: 0.0005, light: ["sun", "sky"] });
  await t.test("a device's share draws what the whole would, from any place and with a pixel no smaller than its own", () => {
    const some = fit(plan, data, room(1e9)), part = dataOf(some);
    assert.deepEqual(some.plan.channels.map((c) => c.kind), ["sun", "sky"]);
    for (const s of plan.surfaces) {
      const a = shapeOf(data, s), b = shapeOf(part, some.plan.surfaces.find((o) => o.key === s.key && o.sheets === s.sheets)!);
      for (const eye of [[0, 1.6, 8], [-4, 1.6, 3], [8, 1.7, -2]]) for (const radians of [0.0005, 0.004, 0.03]) {
        const at = eye.map((x) => x), key = ({ position }: Shape, index: number[]) => index.map((v) => position.subarray(3 * v, 3 * v + 3).join()).sort().join(";");
        assert.equal(key(b, drawn(b, at, radians)), key(a, drawn(a, at, radians)), `${s.key} from ${eye} at ${radians}`);
      }
    }
  });
  await t.test("a smaller room is kept to, and gives up the finest detail alone", () => {
    const whole = fit(plan, data, room(1e9)), size = (p: Plan) => p.surfaces.reduce((n, s) => n + s.vertices * 26 + s.index.count * 2, 0), least = size(plan) * 0.4;
    const small = fit(plan, data, room(least));
    assert(size(small.plan) <= least);
    assert(size(small.plan) > 0.5 * least);
    assert(whole.plan.loss < 1e-6);
    assert(small.plan.loss > whole.plan.loss);
    assert.equal(small.plan.surfaces.length, plan.surfaces.length);
    for (const s of small.plan.surfaces) assert.equal(s.under!.count, s.runs.count / RUN);
  });
  await t.test("each square keeps places that a camera can be at, and so does a share", () => {
    const { table, eyes, ground, square, from, size: [wide] } = plan.sight, rows = view<Uint32Array>(data, table), at = view<Float32Array>(data, eyes!), each = at.length / 3 / ground.count, [low, high] = plan.within.eyes, floor = view<Float32Array>(data, ground);
    assert.equal(each, STANDS);
    rows.forEach((row, i) => {
      for (let k = 3 * each * (row - 1); row && k < 3 * each * row; k += 3) {
        assert(Math.floor((at[k] - from[0]) / square) === i % wide && Math.floor((at[k + 2] - from[1]) / square) === Math.floor(i / wide));
        assert(at[k + 1] >= floor[row - 1] + low - 1e-3 && at[k + 1] < floor[row - 1] + high + square);
      }
    });
    const share = fit(plan, data, room(1e9));
    assert.equal(share.plan.sight.eyes!.count, at.length);
  });
  await t.test("the table knows a wall", () => {
    const { table, codes, size: [wide], from, square } = plan.sight, rows = view<Uint32Array>(data, table), bytes = view<Uint8Array>(data, codes), row = rows[Math.floor((0 - from[0]) / square) + Math.floor((6 - from[1]) / square) * wide];
    assert(row > 0);
    const box = plan.surfaces.find((s) => s.key === "box")!;
    assert(Array.from({ length: box.runs.count / RUN }, (_, r) => bytes[(row - 1) * plan.runs + box.first + r] & 15).some(Boolean));
  });
});

test("what moves is prepared by itself, in its own coordinates", async (t) => {
  const root = plot(), material = (name: string, more: Partial<T.MeshStandardMaterialParameters> = {}) => new T.MeshStandardMaterial({ name, ...more });
  // Something that a device with less room can do with less of, and a lamp that is not of a body.
  const knot = new T.Mesh(new T.TorusKnotGeometry(0.5, 0.15, 120, 12), new T.MeshStandardMaterial({ name: "knot" }));
  knot.position.set(0, 1, -2.5);
  root.add(knot, describe(new T.PointLight(0xffaa66, 20, 12), { changes: "power", group: "lamps" }));
  const cart = (x: number) => {
    const group = new T.Group(), part = (g: T.BufferGeometry, m: T.Material, at: readonly [number, number, number]) => { const mesh = new T.Mesh(g, m); mesh.position.set(...at); group.add(mesh); };
    part(new T.SphereGeometry(0.5, 48, 32), material("ball", { side: T.DoubleSide }), [0, 0.5, 0]);
    part(new T.PlaneGeometry(1, 1, 4, 4), material("sign", { side: T.DoubleSide }), [0, 0.5, 1]);
    // One that nobody sees, and one behind a pane.
    part(new T.BoxGeometry(0.2, 0.2, 0.2), material("engine"), [0, 0.5, 0]);
    part(new T.SphereGeometry(0.1, 24, 16), material("lamp"), [0, 0.5, 1.2]);
    part(new T.BoxGeometry(0.3, 0.3, 0.3), material("pane", { transparent: true, opacity: 0.3 }), [0, 0.5, 1.2]);
    group.add(new T.PointLight());
    group.position.set(x, 3, 4); group.rotation.y = x; group.scale.setScalar(2);
    root.add(describe(group, { body: "cart" }));
  };
  cart(2); cart(-3);
  const lid = new T.Mesh(new T.BoxGeometry(1, 0.1, 1, 8, 1, 8).translate(0, 0.05, 0), material("lid"));
  root.add(describe(lid, { body: "lid", poses: { count: 3, seconds: 2, clips: { rise: 2, open: { count: 1, once: true } }, set: (pose) => { bone.position.y = pose; } } }));
  // It hangs on something of its own that the pose moves.
  const bone = new T.Group(), knob = new T.Mesh(new T.SphereGeometry(0.2, 24, 16), material("knob"));
  bone.add(knob); lid.add(bone);
  lid.position.set(-2, 1, 0); lid.rotation.y = 1;
  describe(lid, { joints: { knob: bone } });
  // One that changes its shape: from 1 m wide to 2.
  const narrow = new T.BoxGeometry(1, 1, 1, 6, 6, 6), wide = new T.BoxGeometry(2, 1, 1, 6, 6, 6), tent = new T.Mesh(narrow.translate(0, 0.5, 0), material("tent"));
  narrow.morphAttributes.position = [wide.translate(0, 0.5, 0).getAttribute("position")];
  tent.updateMorphTargets();
  root.add(describe(tent, { body: "tent", poses: { count: 2, seconds: 1, clips: { open: { count: 2, once: true } }, set: (pose) => { tent.morphTargetInfluences![0] = pose; } } }));
  const done = await prepare(root), { plan } = done, data = dataOf(done), [first, second] = plan.bodies!;
  const count = (b: typeof first, key: string, level = 0) => b.parts.find((p) => p.key === key)!.ranges[2 * level + 1] / 3;

  await t.test("once for each name, and nothing of it stays in the scene", () => {
    assert.deepEqual(plan.bodies!.map((b) => [b.name, b.poses]), [["cart", 1], ["lid", 3], ["tent", 2]]);
    assert(!plan.surfaces.some((s) => ["ball", "sign", "lid", "knob"].includes(s.key)));
    assert.equal(plan.lamps.length, 1);
    // As large as it is there, but not where it is.
    first.box.forEach((v, a) => assert(Math.abs(v - [-1, 0, -1, 1, 2, 2.7][a]) < 0.01, first.box.join()));
  });
  await t.test("only what shows from outside is there, or through a pane", () => {
    assert.deepEqual(first.parts.map((p) => p.key).sort(), ["ball", "lamp", "pane", "sign"]);
    assert(count(first, "lamp") > 0.9 * 24 * 15 * 2, `${count(first, "lamp")}`);
    const { opacity } = first.parts.find((p) => p.key === "pane")!.look;
    assert.equal(opacity, 0.3);
  });
  await t.test("what is seen from both sides has two, and what is closed has one", () => {
    assert.equal(count(first, "sign"), 2 * 32);
    // It stands on the ground: a few of its triangles do not show.
    assert(count(first, "ball") > 0.98 * 48 * 31 * 2 && count(first, "ball") <= 48 * 31 * 2, `${count(first, "ball")}`);
    const sign = first.parts.find((p) => p.key === "sign")!, normal = view<Int16Array>(data, sign.normal), position = view<Float32Array>(data, sign.position), index = view<Uint32Array>(data, sign.index);
    for (let k = 0; k < sign.ranges[1]; k += 3) {
      const [a, b, c] = [0, 1, 2].map((i) => new T.Vector3().fromArray(position, 3 * index[k + i])), way = b.sub(a).cross(c.sub(a)).z;
      // Towards +z or -z: that is the third number of an octahedron, and its sign that of 1 - |x| - |y|.
      const [x, y] = [normal[2 * index[k]] / 32767, normal[2 * index[k] + 1] / 32767];
      assert.equal(Math.sign(way), Math.sign(0.5 - Math.abs(x) - Math.abs(y)));
    }
  });
  await t.test("each level has fewer triangles", () => {
    for (const b of plan.bodies!) {
      const all = b.levels.map((_, l) => b.parts.reduce((n, p) => n + p.ranges[2 * l + 1], 0));
      assert(b.levels.length > 2 && b.levels[0] === 0, `${b.name}: ${b.levels}`);
      for (let l = 1; l < all.length; l++) assert(all[l] < all[l - 1] && b.levels[l] > b.levels[l - 1], `${all}`);
    }
  });
  await t.test("a body says how it moves, and where its joints are then", () => {
    assert.deepEqual([first.clips, first.joints], [undefined, undefined]);
    assert.deepEqual(second.clips, [{ name: "rise", count: 2 }, { name: "open", count: 1, once: true }]);
    const check = (b: typeof second, data: ArrayBuffer) => { assert.deepEqual(b.joints!.names, ["knob"]); view<Float32Array>(data, b.joints!.data).forEach((v, k) => assert(Math.abs(v - (k % 3 === 1 ? Math.floor(k / 3) : 0)) < 1e-6)); };
    check(second, data);
    const fitted = fit(plan, data, ROOM);
    check(fitted.plan.bodies![1], dataOf(fitted));
    const wrong = plot();
    wrong.add(describe(new T.Mesh(new T.BoxGeometry(), material("box")), { body: "box", poses: { count: 3, seconds: 1, clips: { one: 2 }, set() {} } }));
    return assert.rejects(prepare(wrong), /3 poses, and its clips 2/);
  });
  await t.test("one that changes its shape has the corners of that", () => {
    const [part] = plan.bodies![2].parts, position = view<Float32Array>(data, part.position), n = part.vertices, far = (pose: number) => Math.max(...position.subarray(3 * pose * n, 3 * (pose + 1) * n).filter((_, k) => k % 3 === 0));
    assert(Math.abs(far(0) - 0.5) < 1e-3 && Math.abs(far(1) - 1) < 1e-3, `${far(0)}, ${far(1)}`);
  });
  await t.test("a pose moves corners and nothing else", () => {
    const knob = second.parts.find((p) => p.key === "knob")!, position = view<Float32Array>(data, knob.position), normal = view<Int16Array>(data, knob.normal), n = knob.vertices;
    assert.equal(position.length, 9 * n);
    for (let v = 0; v < n; v++) for (const pose of [1, 2]) {
      assert(Math.abs(position[3 * (pose * n + v) + 1] - position[3 * v + 1] - pose) < 1e-3);
      assert(Math.abs(position[3 * (pose * n + v)] - position[3 * v]) < 1e-3);
      for (let a = 0; a < 2; a++) assert(Math.abs(normal[2 * (pose * n + v) + a] - normal[2 * v + a]) <= 2);
    }
  });
  await t.test("the ground takes light from its underside, and it takes some from the ground", () => {
    const ball = first.parts.find((p) => p.key === "ball")!, open = view<Uint8Array>(data, ball.open), position = view<Float32Array>(data, ball.position);
    const mean = (low: number, high: number) => { const some = [...open].filter((_, v) => position[3 * v + 1] >= low && position[3 * v + 1] <= high); return some.reduce((a, b) => a + b, 0) / some.length; };
    assert(mean(1.8, 2) > 230 && mean(0, 0.1) < 60, `${mean(1.8, 2)} above, ${mean(0, 0.1)} below`);
    const { size: [wide, deep], data: ref, from, step } = first.shade, dark = view<Uint8Array>(data, ref), at = (x: number, z: number) => dark[Math.round((x - from[0]) / step[0]) + wide * Math.round((z - from[1]) / step[1])];
    assert(at(0, 0) > 200, `${at(0, 0)}`);
    for (let i = 0; i < wide; i++) assert(!dark[i] && !dark[i + wide * (deep - 1)]);
  });
  await t.test("a device gets the levels that it can show, and less room for the rest", () => {
    const room = (radians: number, geometry = 1e9): Room => ({ geometry, vertex: 20, index: 2, radians, light: ["sky"] }), fine = fit(plan, data, room(1e-5)), coarse = fit(plan, data, room(first.levels[1] * 1.01)), part = dataOf(coarse), b = coarse.plan.bodies![0];
    assert.deepEqual(fine.plan.bodies!.map((b) => b.levels.length), plan.bodies!.map((b) => b.levels.length));
    assert.deepEqual([b.levels.length, b.levels[0]], [first.levels.length - 1, 0]);
    const corners = (p: typeof b.parts[number], from: ArrayBuffer, level: number) => { const place = view<Float32Array>(from, p.position); return [...view<Uint32Array>(from, p.index).subarray(p.ranges[2 * level], p.ranges[2 * level] + p.ranges[2 * level + 1])].map((v) => place.subarray(3 * v, 3 * v + 3).join()); };
    b.parts.forEach((p, i) => assert.deepEqual(corners(p, part, 0), corners(first.parts[i], data, 1)));
    const size = (p: Plan) => p.surfaces.reduce((n, s) => n + s.vertices * 20 + s.index.count * 2, 0) + p.bodies!.reduce((n, b) => n + b.parts.reduce((n, p) => n + p.vertices * (20 + (b.poses > 1 ? 12 * b.poses : 0)) + p.index.count * 2, 0), 0);
    // One that has time for fewer triangles gets no more of any body, and of the last level whatever that has.
    const count = (b: typeof first, level = 0) => b.parts.reduce((n, p) => n + p.ranges[2 * level + 1], 0) / 3;
    const third = fit(plan, data, { ...room(1e-5), body: count(first, 2) }).plan.bodies!, last = fit(plan, data, { ...room(1e-5), body: 1 }).plan.bodies!;
    assert.deepEqual([count(third[0]), third[0].levels.length, third[0].levels[0]], [count(first, 2), first.levels.length - 2, 0]);
    last.forEach((b, i) => assert.deepEqual([b.levels, count(b)], [[0], count(plan.bodies![i], plan.bodies![i].levels.length - 1)]));
    const all = size(coarse.plan);
    assert(size(fit(plan, data, room(first.levels[1] * 1.01, 0.8 * all)).plan) <= 0.8 * all);
    // An app that draws them by itself gets all the room for what stands.
    const alone = fit(plan, data, { ...room(1e-5), bodies: false });
    assert.deepEqual(["bodies" in alone.plan, "ground" in alone.plan, alone.plan.runs], [false, false, fine.plan.runs]);
    assert(alone.bytes.size < fine.bytes.size);
  });
});

test("the levels of a body go along the seams of its picture for as long as that pays", async () => {
  const root = plot();
  // A ball of six sides, each with so many parts of the picture, and gaps between those.
  const ball = (name: string, cells: number) => {
    const g = new T.BoxGeometry(1, 1, 1, 24, 24, 24).toNonIndexed(), p = g.getAttribute("position"), n = g.getAttribute("normal"), uv = g.getAttribute("uv"), v = new T.Vector3();
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).normalize();
      n.setXYZ(i, v.x, v.y, v.z);
      v.multiplyScalar(1 + 0.03 * Math.sin(9 * v.x) * Math.sin(8 * v.y) * Math.sin(7 * v.z));
      p.setXYZ(i, v.x, v.y + 1.1, v.z);
    }
    for (let t = 0; t < p.count; t += 3) for (const [k, wide] of [3, 2].entries()) {
      const side = Math.floor((6 * t) / p.count), own = [0, 1, 2].map((i) => cells * uv.getComponent(t + i, k)), cell = Math.floor((own[0] + own[1] + own[2]) / 3), at = cell + cells * (k ? Math.floor(side / 3) : side % 3);
      own.forEach((f, i) => uv.setComponent(t + i, k, (at + 0.1 + 0.8 * (f - cell)) / (cells * wide)));
    }
    root.add(describe(new T.Mesh(g, new T.MeshStandardMaterial({ name, map: Object.assign(new T.Texture(), { flipY: false }) })), { body: name }));
  };
  ball("few", 1); ball("many", 8);
  const done = await prepare(root), data = dataOf(done);
  for (const [n, cells] of [1, 8].entries()) {
    const { name, levels, parts: [part] } = done.plan.bodies![n], at = view<Float32Array>(data, part.uv), index = view<Uint32Array>(data, part.index), position = view<Float32Array>(data, part.position);
    assert.equal(part.look.flipY, false);
    assert(cells > 1 ? part.pictured > 1 && part.pictured < levels.length : part.pictured === levels.length, `${name}: ${part.pictured} of ${levels.length}`);
    const cell = (v: number) => Math.floor(3 * cells * at[2 * v]) + 3 * cells * Math.floor(2 * cells * at[2 * v + 1]);
    for (let l = 0; l < levels.length; l++) {
      let across = 0, off = 0;
      for (let k = part.ranges[2 * l]; k < part.ranges[2 * l] + part.ranges[2 * l + 1]; k += 3) {
        const corners = [0, 1, 2].map((i) => index[k + i]);
        across += Number(new Set(corners.map(cell)).size > 1);
        off = Math.max(off, Math.abs(Math.hypot(...[0, 1, 2].map((a) => corners.reduce((s, v) => s + position[3 * v + a], 0) / 3 - (a === 1 ? 1.1 : 0))) - 1));
      }
      assert.equal(across > 0, l >= part.pictured, `${name}: ${across} triangles of level ${l} lie across seams`);
      assert(off < 0.035 + 2 * levels[l], `${name}: level ${l} is ${off} off, and says ${levels[l]}`);
    }
  }
});

test("a surface of a body crosses its seams by itself", async () => {
  const root = plot(), body = describe(new T.Group(), { body: "ball" }), g = new T.IcosahedronGeometry(1, 40), p = g.getAttribute("position"), shade = new Float32Array(3 * p.count);
  // Each triangle has a shade of its own, as when that was kept by corner: all lines are between colours.
  for (let i = 0; i < p.count; i++) shade.fill(0.3 + 0.7 * ((Math.floor(i / 3) * 0.618) % 1), 3 * i, 3 * i + 3);
  const sign = new T.PlaneGeometry(0.4, 0.2, 8, 4).translate(0, 0, 1.2);
  body.add(new T.Mesh(g.setAttribute("color", new T.BufferAttribute(shade, 3)), new T.MeshStandardMaterial({ name: "ball" })), new T.Mesh(sign, new T.MeshStandardMaterial({ name: "sign", map: new T.Texture() })));
  root.add(body);
  const done = await prepare(root), data = dataOf(done), { levels, parts: [ball, plate] } = done.plan.bodies![0], few = levels.findIndex((_, l) => ball.ranges[2 * l + 1] / 3 < 400);
  assert(few > 0 && levels[few] < 0.06, `fewer than 400 triangles at ${levels[few]}`);
  assert.equal(ball.pictured, 0);
  assert.equal(plate.pictured, levels.length);
  // Its corners have the mean of the shades around them there.
  const color = view<Uint16Array>(data, ball.color), index = view<Uint32Array>(data, ball.index), last = [...index.subarray(ball.ranges[2 * few], ball.ranges[2 * few] + ball.ranges[2 * few + 1])];
  for (const v of last) assert(Math.abs(color[4 * v] / 65535 - 0.65) < 0.3, `a shade of ${color[4 * v] / 65535}`);
});

test("what bends is where its bones are, on whatever it hangs", async () => {
  const root = plot(), bone = new T.Bone(), g = new T.BoxGeometry(0.4, 0.4, 0.4), n = g.getAttribute("position").count;
  g.setAttribute("skinIndex", new T.Uint16BufferAttribute(new Uint16Array(4 * n), 4)).setAttribute("skinWeight", new T.Float32BufferAttribute(Array.from({ length: 4 * n }, (_, i) => Number(i % 4 === 0)), 4));
  const mesh = new T.SkinnedMesh(g, new T.MeshStandardMaterial({ name: "driver" })), seat = new T.Group(), car = describe(new T.Group(), { body: "car" });
  mesh.add(bone); mesh.updateMatrixWorld(true); mesh.bind(new T.Skeleton([bone]));
  bone.position.y = 1;
  seat.position.set(0.5, 0, 0); seat.scale.setScalar(2); seat.add(mesh); car.add(seat); car.position.set(3, 0, 4); root.add(car);
  assert.deepEqual((await prepare(root)).plan.bodies![0].box.map((v) => Math.round(10 * v) / 10), [0.1, 1.6, -0.4, 0.9, 2.4, 0.4]);
});

test("what lies right under something else is told apart from what shows", async () => {
  // Paving: stones of 0.96 m on a bed 3 cm below their tops, with joints between them. A table a metre high hides nothing for good.
  const soup: number[] = [], part: number[] = [], quad = (x0: number, z0: number, x1: number, z1: number, y: number, of: number) => {
    soup.push(x0, y, z0, x1, y, z1, x1, y, z0, x0, y, z0, x0, y, z1, x1, y, z1);
    part.push(of, of);
  };
  quad(-10, -10, 10, 10, 0, 0);
  for (let i = -10; i < 10; i++) for (let j = -10; j < 10; j++) quad(i + 0.02, j + 0.02, i + 0.98, j + 0.98, 0.03, 1);
  quad(-4, -4, 4, 4, 1, 2);
  const look = under({ tree: tree(Float32Array.from(soup), Uint32Array.from(part)), runs: 5, eyes: Float32Array.from([-9, 1.7, 0, 9, 1.7, 1, 0, 1.7, 9]) }), counts = new Float64Array(10);
  for (let e = 0; e < 3; e++) look(e).forEach((n, i) => { counts[i] += n; });
  // Run 3 stands for the bed and the stones, 4 for run 3.
  const [bed, stones, table, both, all] = shares(counts, Int32Array.of(-1, -1, -1, 0, 1), Int32Array.of(0, 0, -1, 1, -1), Uint32Array.of(0, 1));
  assert(bed > 230, String(bed));
  assert.equal(stones, 0);
  assert.equal(table, 0);
  assert(both > 100 && both < 150, String(both));
  assert.equal(all, both);
});

test("the light of a moment is what each share is worth then", () => {
  assert.deepEqual(between([8, 11, 14], 7), [1, 0, 0]);
  assert.deepEqual(between([8, 11, 14], 12.5), [0, 0.5, 0.5]);
  assert.deepEqual(between([8, 11, 14], 20), [0, 0, 1]);
  const channels = ([["sky", 0, 1], ["sky", 1, 0.5], ["lamps", 0, 2], ["lamps", 1, 3], ["sun", 0, 1], ["sun", 1, 1], ["sun-sent", 0, 0.2], ["sun-sent", 1, 0.4]] as const).map(([kind, of, full]) => ({ kind, of, full }));
  const light = new StillLight({ channels, sky: ["high", "low"], groups: ["street", "signs"], suns: [{ at: 8, towards: [0, 1, 0] }, { at: 12, towards: [0, 1, 0] }] });
  light.set({ at: 9, sky: { high: new T.Color(1, 2, 3), low: new T.Color(4, 5, 6) }, sun: new T.Color(8, 4, 2), lamps: { signs: new T.Color(1, 0, 0) } });
  // Red, green and blue of four channels at a time.
  const worth = (light as unknown as { worth: T.Vector4[] }).worth.map((v) => v.toArray().map((x) => +x.toFixed(4)));
  assert.deepEqual(worth, [[1, 2, 0, 3], [2, 2.5, 0, 0], [3, 3, 0, 0], [0, 0, 1.2, 0.8], [0, 0, 0.6, 0.4], [0, 0, 0.3, 0.2]]);
  // The sun itself apart: a map may know better where it gets to.
  assert.deepEqual((light as unknown as { path: T.Vector4[] }).path.map((v) => v.toArray()), [[0, 0, 0, 0], [0.75, 0.25, 0, 0]]);
  assert.deepEqual(light.sun.value.toArray(), [8, 4, 2]);
});
