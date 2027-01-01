// What the store has put into the memory of the GPU, against the file. The device here is one whose buffers can be read.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { buildVirtualMesh, ready } from "../src/virtual/build.ts";
import { CHUNK_FLOATS, createDecoded, decodeStep, ROOT, VERTEX_BYTES } from "../src/virtual/format.ts";
import type { VirtualGeometry } from "../src/virtual/geometry.ts";
import { VirtualStore } from "../src/virtual/stream.ts";

await ready;

type Memory = { data: Uint8Array; destroy(): void };
function device() {
  const kept = new Map<object, { buffer?: Memory }>(), bytesOf = (v: ArrayBufferView) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, VERTEX: 32 } });
  const count = { written: 0, moved: 0 };
  const gpu = {
    limits: { maxStorageBufferBindingSize: 2 ** 30, maxBufferSize: 2 ** 30 },
    createBuffer: ({ size }: { size: number }): Memory => ({ data: new Uint8Array(size), destroy() {} }),
    createCommandEncoder() {
      const work: (() => void)[] = [];
      return {
        copyBufferToBuffer(a: Memory, from: number, b: Memory, to: number, size: number) { assert.notEqual(a, b, "WebGPU copies between two buffers only"); work.push(() => { b.data.set(a.data.subarray(from, from + size), to); count.moved += size; }); },
        finish: () => () => { for (const w of work) w(); },
      };
    },
    queue: {
      writeBuffer(b: Memory, at: number, v: ArrayBufferView & { BYTES_PER_ELEMENT: number }, from: number, size: number) { const n = v.BYTES_PER_ELEMENT; b.data.set(bytesOf(v).subarray(from * n, (from + size) * n), at); count.written += size * n; },
      submit(list: (() => void)[]) { for (const run of list) run(); },
    },
  };
  const renderer = { backend: { device: gpu, get: (a: object) => kept.get(a) ?? kept.set(a, {}).get(a)! } } as unknown as THREE.WebGPURenderer;
  return { renderer, count };
}

function sheet(side: number, k = 0.7) {
  const position = new Float32Array(side * side * 3), normal = new Float32Array(side * side * 3), index: number[] = [];
  for (let z = 0; z < side; z++) for (let x = 0; x < side; x++) {
    const i = z * side + x; position.set([x, Math.sin(x * k) * Math.cos(z * 0.9), z], i * 3); normal[i * 3 + 1] = 1;
    if (x && z) index.push(i, i - side, i - 1, i - side, i - side - 1, i - 1);
  }
  return buildVirtualMesh({ position, normal, index: Uint32Array.from(index) });
}
const proxy = () => ({ position: new Float32Array(9), normal: new Float32Array(9), uv: new Float32Array(6), index: Uint32Array.from([0, 1, 2]) });

/** Every triangle and every row of the cluster table of what is drawn, against the same steps read from the file at once. */
function same(store: VirtualStore, g: VirtualGeometry, built: ReturnType<typeof sheet>) {
  const r = g.resident!, d = createDecoded(built.record, r.steps), pool = store.pool as unknown as { vertex: { buffer: Memory }; index: { buffer: Memory } };
  for (let k = 0; k < r.steps; k++) { const s = built.record.steps[k]; decodeStep(built.record, k, built.bytes.subarray(s.offset, s.offset + s.bytes), d); }
  assert.equal(r.chunkCount, d.clusters);
  assert.equal(r.vertices.reduce((n, v) => n + v.count, 0), d.vertices);
  assert.equal(r.error, built.record.steps[r.steps - 1].error);
  const index = new Uint32Array(pool.index.buffer.data.buffer, r.triangleBase * 12, d.index.length), vertex = new Uint32Array(pool.vertex.buffer.data.buffer), was = new Uint32Array(d.vertex.buffer), words = VERTEX_BYTES / 4;
  let wrong = 0;
  for (let c = 0; c < d.clusters; c++) {
    const from = d.clusters - 1 - c;
    for (let j = 0; j < 192; j++) { const a = index[c * 192 + j] * words, b = d.index[from * 192 + j] * words; for (let w = 0; w < words; w++) if (vertex[a + w] !== was[b + w]) wrong++; }
    for (let j = 0; j < CHUNK_FLOATS; j++) { const e = d.chunks[from * CHUNK_FLOATS + j]; if (r.chunkArray[c * CHUNK_FLOATS + j] !== (j === 16 && e <= r.error ? 0 : e)) wrong++; }
  }
  assert.equal(wrong, 0);
  assert.equal(r.lodOffsetValues.reduce((n, l) => n + l.y, 0), d.clusters * 64, "the runs hold all clusters");
}

const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1e6);

test("each byte of a mesh is read once, and what is there is never uploaded again", () => {
  const built = sheet(150), { renderer, count } = device(), asked: [number, number][] = [];
  const store = new VirtualStore(renderer, { memoryMiB: 64, uploadMiB: 64, budgetMs: 1e9 }), g = store.geometry(built.record, (at, n) => { asked.push([at, n]); return built.bytes.subarray(at, at + n); }, proxy());
  store.add(new THREE.Mesh(g), () => 0.05);
  for (let k = 0; k < 40; k++) { store.update(camera, 1000, 1 / 60); if (g.resident) same(store, g, built); }
  assert.equal(g.resident!.steps, built.record.steps.length);
  assert.ok(asked.length > 2);
  let end = 0;
  for (const [at, n] of asked) { assert.equal(at, end); end += n; }
  assert.equal(end, built.record.bytes);
  const last = built.record.steps.at(-1)!;
  assert.equal(count.written, last.vertices * VERTEX_BYTES + last.clusters * 768);
});

test("what gives up detail reads and uploads nothing, and is the coarser mesh", () => {
  const built = sheet(150), { renderer, count } = device(), steps = built.record.steps, last = steps.at(-1)!; let reads = 0;
  // Room for the clusters of one mesh in full and little more.
  const store = new VirtualStore(renderer, { memoryMiB: Math.ceil(last.vertices * VERTEX_BYTES * 1.3 / 0.66 / 2 ** 20 * 10) / 10, uploadMiB: 64, budgetMs: 1e9 });
  const add = () => { const g = store.geometry(built.record, (at, n) => { reads++; return built.bytes.subarray(at, at + n); }, proxy()), place = { near: 0.05 }; store.add(new THREE.Mesh(g), () => place.near); return { g, place }; };
  const a = add(); for (let k = 0; k < 60; k++) store.update(camera, 1000, 1 / 60);
  const full = a.g.resident!.steps; assert.ok(full > 2);
  a.place.near = 1e5; const { written } = count, before = reads; store.update(camera, 1000, 1 / 60);
  assert.equal(a.g.resident!.steps, full, "detail stays as long as nobody needs the room");
  const b = add(); let shortened = -1;
  for (let k = 0; k < 60; k++) {
    store.update(camera, 1000, 1 / 60);
    if (shortened < 0 && a.g.resident!.steps < full) shortened = k;
    same(store, a.g, built); if (b.g.resident) same(store, b.g, built);
  }
  assert.ok(shortened >= 0);
  assert.equal(a.g.resident!.steps, 1);
  assert.ok(b.g.resident!.steps >= full - 1);
  const now = steps[b.g.resident!.steps - 1];
  assert.equal(count.written - written, now.vertices * VERTEX_BYTES + now.clusters * 768, "only the other one was uploaded");
  assert.ok(reads - before <= steps.length);
});

test("many meshes that come and go in too little memory are always whole, and leave nothing behind", () => {
  const kinds = [sheet(60), sheet(90, 0.4), sheet(130, 1.1)], { renderer } = device(); let seed = 11;
  const next = () => { seed = Math.imul(seed, 1103515245) + 12345 & 0x7fffffff; return seed / 0x7fffffff; };
  const store = new VirtualStore(renderer, { memoryMiB: 3, uploadMiB: 0.4, budgetMs: 1e9 }), here: { g: VirtualGeometry; kind: number; place: { near: number } }[] = [], waiting: (() => void)[] = [];
  const free = [store.pool.vertices.free, store.pool.clusters.free]; let changes = 0;
  for (let k = 0; k < 900; k++) {
    if (here.length < 14 && next() < 0.2) {
      const kind = Math.floor(next() * kinds.length), built = kinds[kind], place = { near: 0.05 };
      const g = store.geometry(built.record, (at, n) => ({ then: (done: (b: Uint8Array) => void) => waiting.push(() => done(built.bytes.subarray(at, at + n))) }) as unknown as Promise<Uint8Array>, proxy());
      store.add(new THREE.Mesh(g), () => place.near); here.push({ g, kind, place });
    }
    if (here.length && next() < 0.03) store.forget(here.splice(Math.floor(next() * here.length), 1)[0].g);
    for (const h of here) if (next() < 0.03) h.place.near = 10 ** (next() * 6 - 1);
    const was = here.map(h => h.g.resident);
    store.update(camera, 1000, 1 / 60);
    here.forEach(({ g, kind }, i) => { if (g.resident && g.resident !== was[i]) { changes++; same(store, g, kinds[kind]); } });
    if (k % 50 === 0) for (const { g, kind } of here) if (g.resident) same(store, g, kinds[kind]);
    for (const answer of waiting.splice(0, Math.floor(next() * 4))) answer();
  }
  assert.ok(changes > 100, changes + " changes");
  for (const { g } of here) store.forget(g);
  store.update(camera, 1000, 1 / 60); store.update(camera, 1000, 1 / 60);
  assert.deepEqual([store.pool.vertices.free, store.pool.clusters.free], free);
});

test("a large mesh comes in where room for it is free only in pieces", () => {
  const small = sheet(40), large = sheet(130), { renderer, count } = device(), fine = (b: typeof small) => b.record.steps.at(-1)!;
  const n = Math.ceil(fine(large).clusters / fine(small).clusters) * 3;
  const store = new VirtualStore(renderer, { memoryMiB: (n * fine(small).clusters * 1.1) * 768 / 0.26 / 2 ** 20, uploadMiB: 64, budgetMs: 1e9 });
  const add = (b: typeof small) => { const g = store.geometry(b.record, (at, k) => b.bytes.subarray(at, at + k), proxy()); store.add(new THREE.Mesh(g), () => 0.05); return g; };
  const some = Array.from({ length: n }, () => add(small)), run = (k: number) => { for (let i = 0; i < k; i++) store.update(camera, 1000, 1 / 60); };
  run(40);
  for (const g of some) assert.equal(g.resident!.steps, small.record.steps.length);
  // Every other one goes, by where they lie.
  some.sort((a, b) => a.resident!.clusterBase - b.resident!.clusterBase);
  const stay = some.filter((_, i) => i % 2);
  some.forEach((g, i) => { if (i % 2 === 0) store.forget(g); });
  run(2);
  const { clusters } = store.pool;
  while (clusters.longest >= fine(large).clusters) clusters.take(clusters.longest);
  assert.ok(clusters.free > fine(large).clusters);
  const { written } = count, g = add(large);
  run(60);
  assert.equal(g.resident!.steps, large.record.steps.length, "it is there in full");
  assert.ok(store.stats.moved > 0);
  same(store, g, large);
  for (const s of stay) { same(store, s, small); assert.equal(s.resident!.triangleBase, s.resident!.clusterBase * 64); }
  assert.equal(count.written - written, fine(large).vertices * VERTEX_BYTES + fine(large).clusters * 768, "only the new one was uploaded");
});

test("errors that count for a quarter ask for the detail of four times the distance, on both sides", () => {
  const built = sheet(150), { renderer } = device(), read = (at: number, n: number) => built.bytes.subarray(at, at + n), seen = new Set<number>();
  for (const near of [1, 6, 30, 200, 1500]) {
    const store = new VirtualStore(renderer, { memoryMiB: 64, uploadMiB: 64, budgetMs: 1e9 });
    const a = store.geometry(built.record, read, proxy(), { errorScale: 0.25 }), b = store.geometry(built.record, read, proxy());
    store.add(new THREE.Mesh(a), () => near); store.add(new THREE.Mesh(b), () => near * 4);
    for (let k = 0; k < 30; k++) store.update(camera, 1000, 1 / 60);
    const [x, y] = [a.resident!, b.resident!];
    assert.equal(x.steps, y.steps); seen.add(x.steps);
    // The GPU chooses by the errors in the table.
    for (let c = 0; c < x.chunkCount; c++) for (const j of [16, 17]) { const e = y.chunkArray[c * CHUNK_FLOATS + j]; assert.equal(x.chunkArray[c * CHUNK_FLOATS + j], e < ROOT ? Math.fround(e * 0.25) : e); }
    store.dispose();
  }
  assert.ok(seen.size > 2, "the distances are of different detail");
});

test("where not even the coarsest meshes fit, the store asks for those and for no less", () => {
  const built = sheet(60), { renderer } = device(), { vertices } = built.record.steps[0], n = 20;
  const store = new VirtualStore(renderer, { memoryMiB: vertices * VERTEX_BYTES * n * 0.5 / 0.74 / 2 ** 20, uploadMiB: 64, budgetMs: 1e9 });
  for (let k = 0; k < n; k++) store.add(new THREE.Mesh(store.geometry(built.record, (at, size) => built.bytes.subarray(at, at + size), proxy())), () => 5);
  for (let k = 0; k < 2000; k++) store.update(camera, 1000, 1 / 60);
  const { pressure } = store.stats;
  assert.ok(pressure > 1 && pressure < 1e4, `${pressure}`);
  store.update(camera, 1000, 1 / 60);
  assert.equal(store.stats.pressure, pressure);
});

test("a streaming mesh installs its minimum prefix atomically and still refines up close", async () => {
  const built = sheet(150), { renderer } = device(), record = built.record;
  const minimumSteps = record.steps.length - 1, last = record.steps[minimumSteps - 1];
  assert.ok(minimumSteps > 1 && last.offset + last.bytes > 2 ** 19, "the prefix spans multiple regular reads");
  const store = new VirtualStore(renderer, { memoryMiB: 64, uploadMiB: 0.25, inFlightMiB: 0.25, budgetMs: 1e9 });
  const requests: [number, number][] = [];
  const g = store.geometry(record, (at, n) => {
    requests.push([at, n]);
    return built.bytes.subarray(at, at + n);
  }, proxy(), { minimumSteps });
  let distance = Infinity;
  store.add(new THREE.Mesh(g), () => distance);
  const ready = store.ready(g);
  for (let i = 0; i < 160; i++) {
    store.update(camera, 1000, 1 / 60);
    if (g.resident) assert.equal(g.resident.steps, minimumSteps);
    else assert.equal(store.atTarget(g), false);
  }
  assert.equal(g.resident?.steps, minimumSteps);
  await ready;
  assert.deepEqual(requests, [[0, last.offset + last.bytes]]);
  same(store, g, built);
  assert.ok(store.atTarget(g));
  distance = 0.05;
  for (let i = 0; i < 100; i++) store.update(camera, 1000, 1 / 60);
  assert.equal(g.resident?.steps, record.steps.length);
  assert.equal(requests[1][0], last.offset + last.bytes);
  same(store, g, built);
});

test("pressure can reclaim refinements while keeping a shared mesh usable", () => {
  const built = sheet(120), { renderer } = device(), { record } = built, last = record.steps.at(-1)!;
  const minimumSteps = 3, read = (at: number, n: number) => built.bytes.subarray(at, at + n);
  const bytes = Math.max(last.vertices * VERTEX_BYTES / 0.74, last.clusters * 768 / 0.26);
  const store = new VirtualStore(renderer, { memoryMiB: bytes * 1.24 / 2 ** 20, uploadMiB: 64, budgetMs: 1e9 });
  let nearby = true;
  const g = store.geometry(record, read, proxy(), { minimumSteps });
  store.add(new THREE.Mesh(g), () => nearby ? 0.05 : Infinity);
  for (let i = 0; i < 40; i++) store.update(camera, 1000, 1 / 60);
  assert.equal(g.resident?.steps, record.steps.length);
  nearby = false;
  for (let i = 0; i < 4; i++) store.add(new THREE.Mesh(store.geometry(record, read, proxy())), () => 0.05);
  for (let i = 0; i < 120; i++) {
    store.update(camera, 1000, 1 / 60);
    assert.ok(g.resident && g.resident.steps >= minimumSteps);
  }
  assert.equal(g.resident?.steps, minimumSteps);
  same(store, g, built);
});

test("minimum steps are bounded and release their share of the pool when forgotten", () => {
  const built = sheet(100), { renderer } = device(), record = built.record, minimumSteps = record.steps.length;
  const end = record.steps[minimumSteps - 1], bytes = Math.max(end.vertices * VERTEX_BYTES / 0.74, end.clusters * 768 / 0.26);
  const store = new VirtualStore(renderer, { memoryMiB: bytes * 1.1 / 2 ** 20, uploadMiB: 64, budgetMs: 1e9 });
  const add = (n: number) => store.geometry(record, (at, size) => built.bytes.subarray(at, at + size), proxy(), { minimumSteps: n });
  for (const n of [0, -1, 1.1, NaN, Infinity, minimumSteps + 1]) assert.throws(() => add(n), /minimum steps/);
  const first = add(minimumSteps);
  assert.throws(() => add(minimumSteps), /GPU budget/);
  store.add(new THREE.Mesh(first), () => 1e6);
  for (let i = 0; i < 80; i++) store.update(camera, 1000, 1 / 60);
  assert.equal(first.resident?.steps, minimumSteps);
  assert.equal(store.stats.pressure, 1, "a required prefix cannot be made smaller by increasing pressure");
  store.forget(first);
  const next = add(minimumSteps);
  store.add(new THREE.Mesh(next), () => 1e6);
  for (let i = 0; i < 80; i++) store.update(camera, 1000, 1 / 60);
  assert.equal(next.resident?.steps, minimumSteps);
  same(store, next, built);
});

test("resident delivery admits one complete mesh at a time, never a coarser prefix", async () => {
  const { renderer, count } = device(), built = sheet(72);
  assert.ok(built.record.steps.length > 1);
  const store = new VirtualStore(renderer, { delivery: "resident", memoryMiB: 16, budgetMs: 1e-9, inFlightMiB: 0.01, uploadMiB: 0.01 });
  const calls: number[][] = [];
  const add = () => store.geometry(built.record, (at, n) => {
    calls.push([at, n]);
    return built.bytes.subarray(at, at + n);
  }, proxy());
  const a = add(), b = add(), bytes = built.record.bytes;
  const opened = Promise.all([store.ready(a), store.ready(b)]);
  assert.equal(store.atTarget(a), false);
  assert.deepEqual(store.preparation, { installed: 0, total: 2 * bytes, complete: false });
  for (let k = 0; k < 500 && !store.preparation.complete; k++) {
    store.update(camera, 1, 0);
    for (const g of [a, b]) if (g.resident) assert.equal(g.resident.steps, built.record.steps.length);
    assert.ok([0, bytes, 2 * bytes].includes(store.preparation.installed));
  }
  assert.equal(store.preparation.complete, true);
  await opened;
  same(store, a, built); same(store, b, built);
  assert.equal(store.atTarget(a), true);
  const written = count.written;
  store.pixelError = 1e6;
  for (let i = 0; i < 60; i++) store.update(camera, 10, 0.1);
  assert.equal(count.written, written);
  assert.equal(store.stats.pressure, 1);
  assert.equal(store.stats.behind, 0);
  assert.equal(store.stats.triangles, 2 * built.record.steps.at(-1)!.triangles);
  assert.deepEqual(calls, [[0, bytes], [0, bytes]]);
  store.forget(a);
  store.update(camera, 500, 0);
  assert.deepEqual(store.preparation, { installed: bytes, total: bytes, complete: true });
  store.dispose();
});

test("resident delivery rejects capacity and incomplete data before revealing a surface", async () => {
  const { renderer } = device(), built = sheet(40), record = built.record;
  const store = new VirtualStore(renderer, { delivery: "resident", memoryMiB: 8 });
  assert.throws(() => store.geometry({ ...record, bytes: record.bytes + 1 }, () => built.bytes, proxy()), /Incomplete/);
  assert.throws(() => store.geometry({ ...record, steps: record.steps.map(s => ({ ...s, vertices: 1e8 })) }, () => built.bytes, proxy()), /budget/);
  assert.equal(store.preparation.total, 0);
  const g = store.geometry(record, async () => built.bytes.subarray(1), proxy());
  const failed = assert.rejects(store.ready(g), /complete mesh/);
  store.update(camera, 500, 1 / 60);
  await failed;
  assert.throws(() => store.update(camera, 500, 1 / 60), /complete mesh/);
  assert.equal(store.preparation.complete, false);
  assert.equal(g.resident, undefined);
  store.dispose();
});

test("a late resident read cannot install after cancellation", async () => {
  const { renderer, count } = device(), built = sheet(30);
  const store = new VirtualStore(renderer, { delivery: "resident", memoryMiB: 4 });
  let send!: (data: Uint8Array) => void;
  const g = store.geometry(built.record, () => new Promise<Uint8Array>(resolve => { send = resolve; }), proxy());
  const closed = assert.rejects(store.ready(g), /removed/);
  store.update(camera, 600, 0);
  store.forget(g);
  send(built.bytes);
  await closed;
  store.update(camera, 600, 0);
  assert.equal(count.written, 0);
  assert.equal(store.preparation.total, 0);
  assert.equal(store.stats.loading, 0);
  store.dispose();
});
