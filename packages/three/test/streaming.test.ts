// The two ways a scene can read its files: by the host, straight into buffers, and with byte ranges in script. What is on
// the GPU afterwards has to be the same. The host here is a model of webgpu/src/stream.rs, whose own tests are there.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three/webgpu";
import { HitNormals } from "../src/hybrid/tables/normals.ts";
import { HitCorners } from "../src/hybrid/tables/textures/surface.ts";
import { ShapeStream, StreamedGeometry, type DirectStreaming, type ReadRange, type Shape, type Streamed } from "../src/streaming/index.ts";
import { buildVirtualMesh, ready } from "../src/virtual/build.ts";
import { CHUNK_FLOATS, createDecoded, createPacked, decodeStep, readStep, ROOT, VERTEX_BYTES, writeCluster, type MeshRecord } from "../src/virtual/format.ts";
import type { VirtualGeometry } from "../src/virtual/geometry.ts";
import { placer, VirtualStore } from "../src/virtual/stream.ts";

await ready;

type Memory = { data: Uint8Array; size: number; gone: boolean; destroy(): void };
const bytesOf = (v: ArrayBufferView) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
const joined = (...parts: ArrayBufferView[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0)); let at = 0; for (const p of parts) { out.set(bytesOf(p), at); at += p.byteLength; } return out; };
function device(streaming?: DirectStreaming) {
  const kept = new Map<object, { buffer?: Memory }>();
  Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, VERTEX: 32, INDEX: 16 } });
  const count = { written: 0, copied: 0 };
  const gpu = {
    streaming,
    limits: { maxStorageBufferBindingSize: 2 ** 30, maxBufferSize: 2 ** 30 },
    createBuffer: ({ size }: { size: number }) => memory(new Uint8Array(size)),
    createCommandEncoder() {
      const work: (() => void)[] = [], used: Memory[] = [];
      return {
        copyBufferToBuffer(a: Memory, from: number, b: Memory, to: number, size: number) {
          assert.notEqual(a, b, "WebGPU copies between two buffers only");
          assert.ok(!(from & 3 || to & 3 || size & 3) && from + size <= a.size && to + size <= b.size, "inside of both, by words");
          used.push(a, b);
          work.push(() => { b.data.set(a.data.subarray(from, from + size), to); count.copied += size; });
        },
        finish: () => () => { assert.ok(used.every(m => !m.gone), "nothing is destroyed before the queue has its copy"); for (const w of work) w(); },
      };
    },
    queue: {
      writeBuffer(b: Memory, at: number, v: ArrayBufferView & { BYTES_PER_ELEMENT: number }, from: number, size: number) { const n = v.BYTES_PER_ELEMENT; b.data.set(bytesOf(v).subarray(from * n, (from + size) * n), at); count.written += size * n; },
      submit(list: (() => void)[]) { for (const run of list) run(); },
    },
  };
  const get = (a: object) => kept.get(a) ?? kept.set(a, {}).get(a)!;
  return { gpu: gpu as unknown as GPUDevice, renderer: { backend: { device: gpu, get } } as unknown as THREE.WebGPURenderer, count, get };
}
function memory(data: Uint8Array): Memory { return { data, size: data.byteLength, gone: false, destroy() { this.gone = true; } }; }

/** Files by their address, read when the test says so. */
class Host implements DirectStreaming {
  readonly files: Uint8Array[] = []; readonly names: string[] = []; readonly made: Memory[] = []; readonly asked: { offset: number; bytes: number }[] = [];
  private readonly out = new Map<number, { answer: () => [Memory, ArrayBuffer] | string; done?: Streamed }>(); private next = 1; private readonly here: number[] = [];
  readonly times = { bytes: 0, read: 0, unpack: 0 };
  add(name: string, bytes: Uint8Array): ReadRange { this.names.push(name); this.files.push(bytes); return Object.assign(() => { throw new Error("read in script"); }, { url: name }); }
  open(url: string) { const i = this.names.indexOf(url); return i < 0 ? undefined : i; }
  private request(offset: number, bytes: number, answer: () => [Memory, ArrayBuffer] | string, done: Streamed) { this.asked.push({ offset, bytes }); this.out.set(this.next, { answer, done }); return this.next++; }
  get waiting() { return [...this.out.values()].filter(r => r.done).length; }
  /** Reads some of what was asked for, in any order. */
  work(n = Infinity, pick = () => 0) { const left = [...this.out.keys()].filter(t => !this.here.includes(t)); for (; n > 0 && left.length; n--) this.here.push(...left.splice(Math.floor(pick() * left.length), 1)); }
  take() {
    for (const t of this.here.splice(0)) {
      const { answer, done } = this.out.get(t)!, got = answer(); this.out.delete(t);
      if (typeof got === "string") { done?.(undefined, got); continue; }
      this.made.push(got[0]);
      if (done) done(got[0] as unknown as GPUBuffer, got[1]); else got[0].destroy();
    }
  }
  cancel(t: number) { const r = this.out.get(t); if (r) r.done = undefined; }
  mesh(file: number, offset: number, bytes: number, steps: Uint32Array, ranges: Uint32Array, errorScale: number, done: Streamed) {
    const part = this.files[file].slice(offset, offset + bytes), totals: MeshRecord["steps"] = [];
    for (let k = 0; k < steps.length; k += 4) totals.push({ vertices: steps[k], clusters: steps[k + 1], refs: steps[k + 2], offset: k ? steps[k + 3] : 0, bytes: 0, error: 0, triangles: 0 });
    // The steps before are one that has no bytes.
    const record = { steps: totals } as unknown as MeshRecord, place = placer(Array.from({ length: ranges.length / 2 }, (_, i) => ({ at: ranges[i * 2], count: ranges[i * 2 + 1] })));
    return this.request(offset, bytes, () => {
      const p = createPacked(record, totals.length, part, 1), triangles = new Uint32Array(p.clusters * 192), table = new Float32Array(p.clusters * CHUNK_FLOATS), vertices: Uint8Array[] = [];
      for (let k = 1; k < totals.length; k++) { readStep(record, k, p); vertices.push(part.subarray(totals[k].offset, totals[k].offset + (totals[k].vertices - totals[k - 1].vertices) * VERTEX_BYTES)); }
      for (let c = 0; c < p.clusters; c++) {
        const from = p.clusters - 1 - c; writeCluster(p, from, place, triangles, c * 192);
        table.set(p.chunks.subarray(from * CHUNK_FLOATS, (from + 1) * CHUNK_FLOATS), c * CHUNK_FLOATS);
        if (table[c * CHUNK_FLOATS + 17] < ROOT) table[c * CHUNK_FLOATS + 17] *= errorScale;
      }
      return [memory(joined(...vertices, triangles)), table.buffer];
    }, done);
  }
  refuse = false;
  shape(file: number, offset: number, bytes: number, counts: Uint32Array, bounds: Float64Array, tables: Float32Array, keep: boolean, done: Streamed) {
    const [n, indices, wide, , index, corners] = counts, part = this.files[file].slice(offset, offset + bytes);
    return this.request(offset, bytes, () => {
      if (this.refuse) return "refused";
      const at = new Uint16Array(part.slice(corners, corners + n * 6).buffer), position = Float32Array.from(at, (v, i) => bounds[i % 3] + v * bounds[3 + i % 3] / 65535), list = part.slice(index, index + indices * wide), padded = new Uint8Array(Math.ceil(list.length / 4) * 4), g = new THREE.BufferGeometry();
      padded.set(list); g.setAttribute("position", new THREE.BufferAttribute(position, 3)); g.setIndex(new THREE.BufferAttribute(wide === 4 ? new Uint32Array(list.buffer) : new Uint16Array(list.buffer), 1));
      g.setAttribute("color", new THREE.BufferAttribute(Float32Array.from({ length: n * 3 }, (_, i) => tables[part[Math.floor(i / 3) * 4 + i % 3]]), 3)); g.setAttribute("uv", new THREE.BufferAttribute(Float32Array.from({ length: n * 2 }, (_, i) => i % 2 ? 0 : tables[256 + part[i * 2 + 3]]), 2));
      const r = records(g); return [memory(joined(position, padded, r.normals, r.corners)), keep ? joined(position, padded).buffer as ArrayBuffer : new ArrayBuffer(0)];
    }, done);
  }
}
/** What the tables make of an ordinary geometry. */
function records(g: THREE.BufferGeometry) {
  const { gpu } = device(), out = [new HitNormals(), new HitCorners()].map(t => { t.begin(); if (t instanceof HitNormals) t.add(g); else t.add(g, true, true); t.layout(2 ** 30); const n = t.bytes; t.upload(gpu); return (t.buffer as unknown as Memory).data.slice(0, n); });
  return { normals: out[0], corners: out[1] };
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
const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1e6);

/** What is drawn, against the same steps read from the file at once. */
function same(store: VirtualStore, g: VirtualGeometry, built: ReturnType<typeof sheet>, scale: number) {
  const r = g.resident!, d = createDecoded(built.record, r.steps), pool = store.pool as unknown as { vertex: { buffer: Memory }; index: { buffer: Memory } };
  for (let k = 0; k < r.steps; k++) { const s = built.record.steps[k]; decodeStep(built.record, k, built.bytes.subarray(s.offset, s.offset + s.bytes), d); }
  const index = new Uint32Array(pool.index.buffer.data.buffer, r.triangleBase * 12, d.index.length), vertex = new Uint32Array(pool.vertex.buffer.data.buffer), was = new Uint32Array(d.vertex.buffer); let wrong = 0;
  assert.equal(r.chunkCount, d.clusters);
  for (let c = 0; c < d.clusters; c++) {
    const from = d.clusters - 1 - c;
    for (let j = 0; j < 192; j++) for (let w = 0; w < 8; w++) if (vertex[index[c * 192 + j] * 8 + w] !== was[d.index[from * 192 + j] * 8 + w]) wrong++;
    for (let j = 0; j < CHUNK_FLOATS; j++) { const e = d.chunks[from * CHUNK_FLOATS + j], value = j === 16 ? (e <= r.error ? 0 : e * scale) : j === 17 && e < ROOT ? e * scale : e; if (r.chunkArray[c * CHUNK_FLOATS + j] !== Math.fround(value)) wrong++; }
  }
  assert.equal(wrong, 0);
}

test("meshes that the host reads are the ones of the file, however they come and go", () => {
  const host = new Host(), { renderer, count } = device(host), kinds = [sheet(60), sheet(90, 0.4), sheet(130, 1.1)], reads = kinds.map((k, i) => host.add(`mesh${i}`, k.bytes)); let seed = 5;
  const next = () => { seed = Math.imul(seed, 1103515245) + 12345 & 0x7fffffff; return seed / 0x7fffffff; };
  const store = new VirtualStore(renderer, { memoryMiB: 3, uploadMiB: 0.4 }), here: { g: VirtualGeometry; kind: number; place: { near: number } }[] = [], free = [store.pool.vertices.free, store.pool.clusters.free]; let changes = 0;
  for (let k = 0; k < 700; k++) {
    if (here.length < 14 && next() < 0.2) {
      const kind = Math.floor(next() * 3), place = { near: 0.05 }, g = store.geometry(kinds[kind].record, reads[kind], proxy(), { errorScale: kind ? 1 : 0.5 });
      store.add(new THREE.Mesh(g), () => place.near); here.push({ g, kind, place });
    }
    if (here.length && next() < 0.03) store.forget(here.splice(Math.floor(next() * here.length), 1)[0].g);
    for (const h of here) if (next() < 0.03) h.place.near = 10 ** (next() * 6 - 1);
    const was = here.map(h => h.g.resident);
    host.work(Math.floor(next() * 4), next);
    store.update(camera, 1000, 1 / 60);
    here.forEach(({ g, kind }, i) => { if (g.resident && g.resident !== was[i]) { changes++; same(store, g, kinds[kind], kind ? 1 : 0.5); } });
    if (k % 50 === 0) for (const { g, kind } of here) if (g.resident) same(store, g, kinds[kind], kind ? 1 : 0.5);
  }
  assert.ok(changes > 100, changes + " changes");
  assert.equal(count.written, 0, "script writes nothing to the pool");
  for (const { g } of here) store.forget(g);
  store.update(camera, 1000, 1 / 60); host.work(); store.update(camera, 1000, 1 / 60); store.update(camera, 1000, 1 / 60);
  assert.deepEqual([store.pool.vertices.free, store.pool.clusters.free], free);
  assert.equal(host.waiting, 0);
  assert.ok(host.made.length > 50, host.made.length + " buffers");
  assert.equal(host.made.filter(m => !m.gone).length, 0, "no buffer is left behind");
});

test("a file that the host does not have is read in script", () => {
  const host = new Host(), { renderer, count } = device(host), built = sheet(60), store = new VirtualStore(renderer, { memoryMiB: 8, budgetMs: 1e9 });
  const g = store.geometry(built.record, Object.assign((at: number, n: number) => built.bytes.subarray(at, at + n), { url: "elsewhere" }), proxy());
  store.add(new THREE.Mesh(g), () => 0.05);
  for (let k = 0; k < 20; k++) store.update(camera, 1000, 1 / 60);
  assert.equal(g.resident!.steps, built.record.steps.length); same(store, g, built, 1);
  assert.equal(host.asked.length, 0); assert.ok(count.written > 0);
});

/** A row of so many triangles, as a file has it. */
function strip(triangles: number, offset = 8) {
  const n = triangles + 2, paint = new Uint8Array(n * 4).map((_, i) => (i * 37) & 255), index = new Uint16Array(triangles * 3).map((_, i) => Math.floor(i / 3) + (Math.floor(i / 3) & 1 ? [1, 0, 2] : [0, 1, 2])[i % 3]), corners = new Uint16Array(n * 3).map((_, i) => i % 3 === 0 ? i * 11 : i % 3 === 1 ? (i & 1) * 65535 : i * 5);
  const bytes = joined(new Uint8Array(offset), paint, index, corners), shape: Shape = { offset, bytes: bytes.length - offset, vertices: n, indices: triangles * 3, min: [-1, 2, 0.5], size: [3, 1, 8] };
  return { bytes, shape };
}
const options = { color: Float32Array.from({ length: 256 }, (_, i) => (i / 255) ** 2.2), first: Float32Array.from({ length: 256 }, (_, i) => i / 64 - 1) };

test("a shape is the same mesh with the same hit records either way", async () => {
  for (const triangles of [7, 40]) {
    const { bytes, shape } = strip(triangles), host = new Host(), direct = device(host), plain = device(), at = host.add("shapes", bytes);
    const a = new ShapeStream(direct.renderer, options), b = new ShapeStream(plain.renderer, options), first = a.load(at, shape, { keep: true }), second = b.load((o, n) => bytes.subarray(o, o + n), shape);
    assert.deepEqual([a.direct, b.direct], [true, false]);
    host.work(); a.update(); b.update();
    const g = await first as StreamedGeometry, h = await second, buffer = (x: THREE.BufferAttribute) => direct.get(x).buffer!.data;
    assert.ok(g instanceof StreamedGeometry && !(h instanceof StreamedGeometry));
    assert.deepEqual(g.boundingBox, h.boundingBox);
    for (const name of ["position", "color", "uv"]) assert.equal(g.getAttribute(name).count, h.getAttribute(name).count);
    assert.equal(g.index!.count, triangles * 3);
    assert.deepEqual([...buffer(g.attributes.position as THREE.BufferAttribute)], [...bytesOf(h.attributes.position.array)]);
    assert.deepEqual([...buffer(g.index!).subarray(0, triangles * 6)], [...bytesOf(h.index!.array)]);
    assert.deepEqual([g.attributes.position.array, g.index!.array], [h.attributes.position.array, h.index!.array], "kept for script");
    const own = records(h), tables = [new HitNormals(), new HitCorners()] as const;
    for (const t of tables) { t.begin(); if (t instanceof HitNormals) t.add(g); else t.add(g, false, true); t.layout(2 ** 30); assert.equal(host.made[0].gone, false); t.upload(direct.gpu); }
    assert.deepEqual([...(tables[0].buffer as unknown as Memory).data.subarray(0, own.normals.length)], [...own.normals]);
    assert.deepEqual([...(tables[1].buffer as unknown as Memory).data.subarray(0, own.corners.length)], [...own.corners]);
    assert.equal(host.made[0].gone, true, "both tables have their part");
  }
});

test("records stay while a mesh is out of the scene, and go with it", async () => {
  const { bytes, shape } = strip(40), host = new Host(), { renderer, gpu, count, get } = device(host), at = host.add("shapes", bytes), stream = new ShapeStream(renderer, options), table = new HitNormals();
  const coming = [stream.load(at, shape), stream.load(at, shape)]; host.work(); stream.update();
  const [a, b] = await Promise.all(coming) as StreamedGeometry[], frame = (...list: StreamedGeometry[]) => { table.begin(); const blocks = list.map(g => table.add(g)); table.layout(2 ** 30); table.upload(gpu); return blocks; };
  const [, there] = frame(a, b), { offset } = there, bytesThere = () => [...(table.buffer as unknown as Memory).data.subarray(there.offset * 16, (there.offset + 40) * 16)], was = bytesThere();
  const { copied } = count;
  for (let k = 0; k < 5; k++) frame(a);
  assert.equal(frame(a, b)[1], there);
  assert.deepEqual([there.offset, count.copied, table.bytes], [offset, copied, 80 * 16]);
  const own = get(a.attributes.position).buffer!; a.dispose(); assert.ok(own.gone && host.made[0].gone);
  frame(b); assert.equal(table.bytes, 40 * 16 + there.offset * 16); assert.deepEqual(bytesThere(), was);
  b.dispose(); frame(); assert.equal(table.bytes, 0);
});

test("a table that is made anew asks for the records again", async () => {
  const { bytes, shape } = strip(40), host = new Host(), { renderer, gpu } = device(host), at = host.add("shapes", bytes), stream = new ShapeStream(renderer, options);
  const coming = stream.load(at, shape); host.work(); stream.update(); const g = await coming as StreamedGeometry;
  const use = (n: HitNormals, c: HitCorners) => { for (const t of [n, c]) { t.begin(); if (t instanceof HitNormals) t.add(g); else t.add(g, true, true); t.layout(2 ** 30); t.upload(gpu); } };
  const old = [new HitNormals(), new HitCorners()] as const, anew = [new HitNormals(), new HitCorners()] as const; use(...old); assert.equal(g.records, undefined);
  use(...anew); use(...anew); assert.equal(host.asked.length, 2, "asked once");
  host.work(); stream.update(); use(...anew);
  for (const k of [0, 1]) assert.deepEqual((anew[k].buffer as unknown as Memory).data, (old[k].buffer as unknown as Memory).data);
  assert.ok(host.made.every(m => m.gone));
});

test("a shape lets go of its buffers once it is built, and has them again when they are needed", async () => {
  const { bytes, shape } = strip(40), host = new Host(), { renderer, gpu, get } = device(host), at = host.add("shapes", bytes), stream = new ShapeStream(renderer, options);
  const coming = [stream.load(at, shape), stream.load(at, shape, { keep: true })]; host.work(); stream.update();
  const [g, kept] = await Promise.all(coming) as StreamedGeometry[], buffers = (x: StreamedGeometry) => [x.attributes.position as THREE.BufferAttribute, x.index!].map(a => get(a).buffer!), was = buffers(g), records = new HitNormals();
  const use = () => { records.begin(); records.add(g); records.layout(2 ** 30); records.upload(gpu); };
  use(); assert.ok(g.solid());
  g.built(); kept.built();
  assert.ok(was.every(b => b.gone) && buffers(kept).every(b => !b.gone), "what script reads too stays as it is");
  for (let k = 0; k < 3; k++) assert.equal(g.solid(), false);
  assert.equal(host.asked.length, 3, "asked once");
  host.refuse = true; host.work(); stream.update(); assert.equal(g.solid(), false); host.refuse = false;
  host.work(); stream.update(); assert.equal(g.solid(), true); assert.equal(host.asked.length, 4, "and once more after it failed");
  buffers(g).forEach((b, i) => { assert.ok(b !== was[i] && !b.gone); assert.deepEqual(b.data, was[i].data); });
  assert.ok(host.made.at(-1)!.gone, "the tables have their records already");
  // Both at once: new tables, and a new ray scene.
  g.built(); const anew = new HitNormals(), also = () => { anew.begin(); anew.add(g); anew.layout(2 ** 30); anew.upload(gpu); };
  g.take("corners"); g.records = undefined; assert.equal(g.solid(), false); also();
  assert.equal(host.asked.length, 5); host.work(); stream.update(); also();
  assert.deepEqual((anew.buffer as unknown as Memory).data, (records.buffer as unknown as Memory).data); assert.ok(g.solid());
  g.dispose(); kept.dispose(); assert.ok([...was, ...buffers(g), ...buffers(kept)].every(b => b.gone)); assert.ok(host.made.every(b => b.gone)); assert.equal(g.solid(), false);
});

test("what the host refuses is read in script", async () => {
  const { bytes, shape } = strip(12), host = new Host(), { renderer } = device(host), stream = new ShapeStream(renderer, options); host.refuse = true; host.add("shapes", bytes);
  const coming = stream.load(Object.assign((o: number, n: number) => bytes.subarray(o, o + n), { url: "shapes" }), shape); host.work(); stream.update(); stream.update();
  const g = await coming; assert.ok(!(g instanceof StreamedGeometry)); assert.equal(g.index!.count, 36);
});

test("a full table lets go of what is not in the scene, moves what is, and only then grows", async () => {
  const host = new Host(), { renderer, gpu, count } = device(host), stream = new ShapeStream(renderer, options); let seed = 11;
  const next = () => { seed = Math.imul(seed, 1103515245) + 12345 & 0x7fffffff; return seed / 0x7fffffff; };
  const kinds = Array.from({ length: 40 }, (_, i) => { const { bytes, shape } = strip(3 + i * 5); return { shape, read: host.add(`shape${i}`, bytes) }; });
  const coming = kinds.map(k => stream.load(k.read, k.shape)); host.work(); stream.update();
  const shapes = (await Promise.all(coming)) as StreamedGeometry[], right = shapes.map((g, i) => { const t = new HitNormals(); t.begin(); t.add(g); t.layout(2 ** 30); t.upload(gpu); return (t.buffer as unknown as Memory).data.slice(0, kinds[i].shape.indices / 3 * 16); });
  // As much as half of them have, and some more. Tables of this size do not grow by themselves.
  const total = right.reduce((n, r) => n + r.length, 0), table = new HitNormals(); table.reserve = Math.ceil(total * 0.62 / 4096) * 4096;
  const here = new Set<number>(); let moves = 0, sizes = new Set<number>(), last = new Map<number, number>();
  for (let k = 0; k < 600; k++) {
    const used = () => [...here].reduce((n, i) => n + right[i].length, 0);
    for (let j = 0; j < 3; j++) { const i = Math.floor(next() * shapes.length); if (here.has(i)) here.delete(i); else if (used() + right[i].length <= table.reserve) here.add(i); }
    table.begin(); const blocks = new Map([...here].map(i => [i, table.add(shapes[i])])); table.layout(2 ** 30); table.upload(gpu);
    host.work(); stream.update();
    const data = (table.buffer as unknown as Memory | undefined)?.data; if (data) sizes.add(data.length);
    for (const [i, b] of blocks) {
      if (last.has(i) && last.get(i) !== b.offset) moves++;
      // Those that were let go of are read again, and are there some frames later.
      if (!b.dirty) assert.deepEqual(data!.subarray(b.offset * 16, (b.offset + b.length) * 16), right[i], `frame ${k}, shape ${i}`);
    }
    last = new Map([...blocks].map(([i, b]) => [i, b.offset]));
  }
  assert.deepEqual([...sizes], [table.reserve], "it never had to grow");
  assert.ok(moves > 5, `${moves} moves`); assert.equal(count.written, 0);
  // All at once is more than it has room for.
  for (let k = 0; k < 4; k++) { table.begin(); const blocks = shapes.map(g => table.add(g)); table.layout(2 ** 30); table.upload(gpu); host.work(); stream.update(); if (k === 3) blocks.forEach((b, i) => assert.deepEqual((table.buffer as unknown as Memory).data.subarray(b.offset * 16, (b.offset + b.length) * 16), right[i])); }
  assert.ok((table.buffer as unknown as Memory).size >= total);
});

test("only so much is on its way to the card at once, and all of it comes, in its order", async () => {
  const { bytes, shape } = strip(40), host = new Host(), { renderer } = device(host), at = host.add("shapes", bytes), each = shape.vertices * 12 + shape.indices * 20;
  const stream = new ShapeStream(renderer, { ...options, uploadMiB: each * 3.5 / 2 ** 20 }), came: number[] = [];
  const all = Array.from({ length: 11 }, (_, i) => stream.load(at, shape).then(g => { came.push(i); g.dispose(); }));
  for (let turn = 0; came.length < 11; turn++) {
    assert.ok(host.waiting <= 4 && turn < 20, `${host.waiting} on their way`);
    host.work(); stream.update(); await new Promise(done => setImmediate(done));
  }
  await Promise.all(all);
  assert.deepEqual(came, all.map((_, i) => i));
  // One that is larger than all the room comes too.
  const small = new ShapeStream(renderer, { ...options, uploadMiB: each / 2 / 2 ** 20 }), g = small.load(at, shape);
  host.work(); small.update(); (await g).dispose();
});
