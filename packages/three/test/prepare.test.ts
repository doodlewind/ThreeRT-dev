import assert from "node:assert/strict";
import { test } from "node:test";
import * as T from "three/webgpu";
import { view, type Plan, type SurfaceRecord } from "../src/prepare/file.ts";
import { fit, type Room } from "../src/prepare/fit.ts";
import { describe, prepare, type Prepared } from "../src/prepare/prepare.ts";
import { reduce } from "../src/prepare/reduce.ts";
import { STANDS } from "../src/prepare/sight.ts";
import { collect } from "../src/prepare/scene.ts";
import { decide, GROUP, linksOf, NONE, RUN } from "../src/prepare/runs.ts";
import { between, StillLight } from "../src/prepare/still-light.ts";
import { gaps } from "../src/prepare/gap.ts";
import { tracer, tree } from "../src/prepare/trace.ts";
import { shown } from "../src/prepare/shown.ts";
import { shares, under } from "../src/prepare/under.ts";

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
  const sun = new T.DirectionalLight(0xffffff, 3), lamp = new T.PointLight(0xffaa66, 20, 12), camera = new T.PerspectiveCamera();
  describe(sun, { moves: { at: [12], towards: () => ({ x: 0, y: 1, z: 0 }) }, sky: { all: () => 1 } });
  describe(lamp, { changes: "power", group: "lamps" });
  lamp.position.set(4, 3, 3);
  describe(camera, { within: { area: [-9, -3, 9, 9], floor: () => 0, eyes: [1.5, 1.8] } });
  root.add(sun, lamp, camera);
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

test("a scene is prepared from its objects and what is said of them", async (t) => {
  const done = await prepare(yard()), { plan } = done, data = dataOf(done);

  await t.test("the same scene gives the same, another gives something else", async () => {
    const again = await prepare(yard());
    assert.equal(again.plan.source, plan.source);
    assert.deepEqual(new Uint8Array(dataOf(again)), new Uint8Array(data));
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

  const room = (geometry: number): Room => ({ geometry, vertex: 26, index: 2, radians: 0.0005, light: ["sun", "sky"] });
  await t.test("a device's share draws what the whole would, from any place and with a pixel no smaller than its own", () => {
    const some = fit(plan, data, room(1e9)), part = dataOf(some);
    assert.deepEqual(some.plan.channels.map((c) => c.kind), ["sun", "sky"]);
    for (const s of plan.surfaces) {
      const a = shapeOf(data, s), b = shapeOf(part, some.plan.surfaces.find((o) => o.key === s.key)!);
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
