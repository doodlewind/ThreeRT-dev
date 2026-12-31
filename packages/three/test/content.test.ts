import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openContent } from "../../../runtime/js/core/content.ts";
import { installGroup, library, openBlockCache, removeGroup, type ContentGroup, type ContentStore, type InstallOptions, type Source } from "../src/content.ts";

const hash = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const bytes = (s: string) => new TextEncoder().encode(s);

function fixture(limit = 65536, maxBlocks = 256) {
  const server = new Map<string, Uint8Array>();
  const disk = new Map<string, Uint8Array>();
  const requests: string[] = [], batches: number[] = [];
  let head = "";
  const usage = () => Array.from(disk.values()).reduce((v, a) => v + a.byteLength, 0);
  const store: ContentStore = {
    async status() {
      return { bytes: usage(), maxIndex: 1e6, limit, maxBlocks, maxBlock: 500,
        revision: hash(head), text: head, objects: Object.fromEntries([...disk].map(([h,b]) => [h, b.byteLength])) };
    },
    async put(b, expect) {
      const key = hash(b);
      if (!b.length || b.length > 500 || expect && key !== expect) throw Error("Digest mismatch");
      if (usage() + b.length - (disk.get(key)?.length ?? 0) > limit) throw Error("Quota");
      disk.set(key, new Uint8Array(b));
      return key;
    },
    async read(key) {
      const block = disk.get(key);
      if (!block) return null;
      if (hash(block) !== key) throw Error("Corrupt");
      return new Uint8Array(block).buffer;
    },
    async verify(keys) {
      batches.push(keys.length);
      assert.ok(keys.length <= 32);
      return keys.filter(k => disk.has(k) && hash(disk.get(k)!) === k);
    },
    async commit({ revision, text, keep }) {
      if (revision !== hash(head)) throw Error("Concurrent edit");
      for (const key of keep) assert.ok(disk.has(key), "Missing block");
      head = text;
      for (const key of disk.keys()) if (!keep.includes(key)) disk.delete(key);
      return hash(head);
    }
  };
  function group(id: string, names: string[], version = 1, recipe = "v1"): ContentGroup<{ label: string }> {
    const sources = names.map(name => {
      const b = bytes(name), sha256 = hash(b);
      server.set(sha256, b);
      return { sha256, bytes: b.byteLength };
    });
    return { id, version, digest: hash(JSON.stringify(sources)), recipe, data: { label: id }, sources };
  }
  const fetch = async (s: Source) => { requests.push(s.sha256); return server.get(s.sha256)!; };
  const options: InstallOptions = { fetch, bake: async b => new Uint8Array([1, ...b]) };
  return { server, store, options, fetch, group, requests, batches, disk };
}

test("an immutable startup cache keeps independent buffers, ends on close, and resets on rebuild", async () => {
  const { store, disk } = fixture();
  const first = (await openBlockCache(store, "/r1", 32))!;
  let reads = 0;
  const get = async () => { reads++; return bytes("one").buffer; };
  const a = await first.load("asset-1", 3, get);
  new Uint8Array(a).fill(0);
  await first.close();
  await first.load("asset-2", 3, get);
  assert.equal(first.bytes, 3);
  const next = (await openBlockCache(store, "/r1", 32))!;
  assert.deepEqual(await next.load("asset-1", 3, get), bytes("one").buffer);
  assert.equal(reads, 2);
  assert.equal(next.reused, 3);
  await next.load("asset-2", 3, get);
  assert.equal(reads, 3);
  await next.close();
  assert.equal(disk.size, 1);
  const rebuilt = (await openBlockCache(store, "/r2", 32))!;
  assert.equal(disk.size, 0);
  assert.deepEqual(await rebuilt.load("asset-1", 3, get), bytes("one").buffer);
  assert.equal(reads, 4);
  assert.ok(await rebuilt.clear());
  assert.equal(rebuilt.bytes, 0);
  assert.equal((await store.status()).text, "");
  assert.equal(disk.size, 0);
});

test("no takeover of unindexed downloads, a library, or an unknown index", async () => {
  const { store, options, group, disk } = fixture();
  assert.equal(await openBlockCache(undefined, "r1", 12), undefined);
  assert.equal(await openBlockCache({ ...store, status: async () => { throw Error("busy"); } }, "r1", 12), undefined);
  const unclaimed = await store.put(bytes("kept"));
  assert.equal(await openBlockCache(store, "r1", 12), undefined);
  assert.ok(disk.has(unclaimed));
  await installGroup(store, group("one", ["a"]), options);
  const prior = await store.status();
  assert.equal(await openBlockCache(store, "r1", 12), undefined);
  assert.deepEqual(await store.status(), prior);
  for (const text of ["{}", "{", '{"format":"threert-block-cache-1","generation":"r1","blocks":[1]}']) {
    await store.commit({ revision: (await store.status()).revision, text, keep: [unclaimed] });
    assert.equal(await openBlockCache(store, "r1", 12), undefined);
    assert.equal((await store.status()).text, text);
    assert.ok(disk.has(unclaimed));
  }
});

test("only complete blocks within the budget are saved, missing and damaged data refetch", async () => {
  const { store, disk } = fixture(6, 2);
  const cache = (await openBlockCache(store, "rev", 99))!;
  assert.equal(cache.limit, 6);
  const read = async () => bytes("new").buffer;
  await cache.load("token?key=test", 3, read);
  assert.equal(cache.bytes, 0);
  await cache.load("short", 4, read);
  assert.equal(disk.size, 0);
  await assert.rejects(cache.load("err", 4, async () => { throw Error("Network"); }), /Network/);
  await cache.load("a", 3, read);
  disk.get(hash("new"))![0]++;
  assert.deepEqual(await cache.load("a", 3, read), bytes("new").buffer);
  assert.equal(cache.reused, 0);
  assert.deepEqual(await store.read(hash("new")), bytes("new").buffer);
  disk.clear();
  assert.deepEqual(await cache.load("a", 3, read), bytes("new").buffer);
  await cache.load("b", 3, async () => bytes("two").buffer);
  await cache.load("c", 3, async () => bytes("out").buffer);
  await cache.close();
  assert.equal(cache.bytes, 6);
  assert.equal(disk.size, 2);
  disk.delete(hash("new"));
  const next = (await openBlockCache(store, "rev", 6))!;
  assert.equal(next.bytes, 3);
  assert.deepEqual(await next.load("b", 3, read), bytes("two").buffer);
  assert.equal(next.reused, 3);
});

test("writes and commits serialize, an interrupted batch resumes at its last checkpoint", async () => {
  const { store, disk } = fixture();
  let busy = 0, max = 0;
  const strict = { ...store, async put(b: Uint8Array) {
    max = Math.max(++busy, max);
    await Promise.resolve();
    try { return await store.put(b); } finally { busy--; }
  } };
  const blocks = Array.from({ length: 68 }, (_, i) => bytes("file-" + i));
  const cache = (await openBlockCache(strict, "r1", 1024))!;
  await Promise.all(blocks.map((b,i) => cache.load(String(i), b.byteLength, async () => b.buffer)));
  assert.equal(max, 1);
  assert.equal(disk.size, 68);
  const next = (await openBlockCache(store, "r1", 1024))!;
  assert.equal(disk.size, 64);
  assert.deepEqual(await next.load("0", 6, async () => { throw Error("Offline"); }), blocks[0].buffer);
  await next.close();
});

test("warm reads are bounded and independent of a source waiting for the network", async () => {
  const { store } = fixture();
  const cold = (await openBlockCache(store, "r1", 128))!;
  await cold.load("chunk", 3, async () => bytes("one").buffer);
  await cold.close();
  let busy = 0, max = 0;
  const warm = (await openBlockCache({ ...store, async read(key) {
    max = Math.max(++busy, max);
    await Promise.resolve();
    try { return await store.read(key); } finally { busy--; }
  } }, "r1", 128))!;
  let end!: (b: ArrayBuffer) => void;
  const slow = warm.load("slow", 3, () => new Promise(done => { end = done; }));
  const hits = await Promise.all(Array.from({ length: 20 }, () =>
    warm.load("chunk", 3, async () => { throw Error("Miss"); })));
  assert.equal(new Set(hits).size, hits.length);
  assert.equal(max, 3);
  assert.equal(warm.reused, 60);
  end(bytes("two").buffer);
  await slow;
  await warm.close();
});

test("quota errors, changed owners and an in-flight clear leave the source usable", async () => {
  const { store, disk } = fixture();
  const data = bytes("fresh").buffer;
  const bad = (await openBlockCache({ ...store, put: async () => { throw Error("full"); } }, "one", 1024))!;
  assert.equal(await bad.load("x", 5, async () => data), data);
  await bad.close();
  assert.equal(disk.size, 0);
  const cache = (await openBlockCache(store, "one", 1024))!;
  let returned!: (b: ArrayBuffer) => void;
  const request = cache.load("x", 5, () => new Promise(done => { returned = done; }));
  assert.ok(await cache.clear());
  returned(data);
  assert.equal(await request, data);
  assert.equal(disk.size, 0);
  const second = (await openBlockCache(store, "two", 1024))!;
  await second.load("x", 5, async () => data);
  await store.commit({ revision: (await store.status()).revision, text: "other", keep: [hash("fresh")] });
  await second.close();
  assert.equal(await second.clear(), false);
  assert.ok(disk.has(hash("fresh")));
  assert.equal((await store.status()).text, "other");
});

test("a page holds private copies, reads once across concurrent requests and drains on close", async () => {
  const { store, disk } = fixture();
  const cache = (await openBlockCache(store, "r1", 12, { pageBytes: 8 }))!;
  const fail = async () => { throw Error("Unexpected download"); };
  const a = await cache.load("a", 3, async () => bytes("one").buffer);
  new Uint8Array(a).fill(0);
  assert.equal(cache.bytes, 3);
  const copy = await cache.load("a", 3, fail);
  assert.deepEqual(copy, bytes("one").buffer);
  new Uint8Array(copy).fill(0);
  await cache.load("b", 3, async () => bytes("two").buffer);
  await cache.load("c", 3, async () => bytes("tri").buffer);
  assert.deepEqual([...disk.keys()], [hash("onetwo")]);
  await cache.close();
  assert.equal(cache.bytes, 9);
  assert.deepEqual([...disk.keys()], [hash("onetwo"), hash("tri")]);
  let reads = 0;
  const warm = (await openBlockCache({ ...store, read(key) { reads++; return store.read(key); } }, "r1", 12))!;
  const [one, two] = await Promise.all([warm.load("a", 3, fail), warm.load("b", 3, fail)]);
  assert.equal(reads, 1);
  assert.deepEqual(one, bytes("one").buffer);
  assert.deepEqual(two, bytes("two").buffer);
  new Uint8Array(one).fill(0);
  assert.deepEqual(await warm.load("a", 3, fail), bytes("one").buffer);
  assert.equal(warm.reused, 9);
  assert.deepEqual(await warm.load("c", 3, fail), bytes("tri").buffer);
  await warm.close();
});

test("old indexes survive paging, smaller budgets and failed reads drop whole pages", async () => {
  const { store, disk } = fixture();
  const simple = (await openBlockCache(store, "r", 12))!;
  await simple.load("one", 3, async () => bytes("one").buffer);
  await simple.close();
  const old = await store.status();
  const pack = (await openBlockCache(store, "r", 12, { pageBytes: 6 }))!;
  assert.deepEqual(await store.status(), old);
  const fetch = (s: string) => async () => bytes(s).buffer;
  for (const k of ["two", "tri", "end", "out"]) await pack.load(k, 3, fetch(k));
  await pack.close();
  assert.equal(pack.bytes, 12);
  assert.deepEqual([...disk.keys()], [hash("one"), hash("twotri"), hash("end")]);
  disk.get(hash("twotri"))![1]++;
  const repair = (await openBlockCache(store, "r", 12, { pageBytes: 6 }))!;
  for (const k of ["one", "two", "tri", "end"]) assert.deepEqual(await repair.load(k, 3, fetch(k)), bytes(k).buffer);
  assert.equal(repair.reused, 6);
  await repair.close();
  assert.deepEqual(disk.get(hash("twotri")), bytes("twotri"));
  const small = (await openBlockCache(store, "r", 9, { pageBytes: 6 }))!;
  assert.equal(small.bytes, 6);
  assert.deepEqual([...disk.keys()], [hash("one"), hash("end")]);
  await small.load("new", 3, fetch("new"));
  assert.ok(await small.clear());
  assert.equal(small.bytes, 0);
  await small.close();
  assert.equal(disk.size, 0);
});

test("interrupted pages only resume completed checkpoints, partial captures never alias a key", async () => {
  const { store, disk } = fixture();
  const cache = (await openBlockCache(store, "r", 1024, { pageBytes: 16 }))!;
  const values = Array.from({ length: 81 }, (_, i) => new Uint8Array([i]));
  await Promise.all(values.flatMap((v, i) => [0, 1].map(() => cache.load(String(i), 1, async () => v.buffer))));
  assert.equal(cache.bytes, 81);
  assert.equal(disk.size, 5);
  const warm = (await openBlockCache(store, "r", 1024, { pageBytes: 16 }))!;
  assert.equal(warm.bytes, 64);
  assert.equal(disk.size, 4);
  for (const [i, v] of values.entries()) assert.deepEqual(await warm.load(String(i), 1, async () => v.buffer), v.buffer);
  assert.equal(warm.reused, 64);
  await warm.close();
  assert.equal(disk.size, 6);
});

test("paging respects host limits and preserves foreign or malformed indexes", async () => {
  const { store } = fixture();
  for (const pageBytes of [Infinity, -1, 0.1]) assert.equal(await openBlockCache(store, "r", 500, { pageBytes }), undefined);
  const pack = (await openBlockCache(store, "r", 2048, { pageBytes: 4096 }))!;
  for (let i = 0; i < 5; i++) await pack.load(String(i), 200, async () => new Uint8Array(200).fill(i).buffer);
  await pack.close();
  const original = await store.status();
  assert.deepEqual(Object.values(original.objects).sort(), [200, 400, 400]);
  const { format } = JSON.parse(original.text);
  for (const parts of [[["a", 200], ["a", 200]], [["a", -1], ["b", 401]], [["a", 100], ["?", 300]]]) {
    const text = JSON.stringify({ format, generation: "r", blocks: [[parts, Object.keys(original.objects)[0]]] });
    await store.commit({ revision: (await store.status()).revision, text, keep: Object.keys(original.objects) });
    const before = await store.status();
    assert.equal(await openBlockCache(store, "r", 2048), undefined);
    assert.deepEqual(await store.status(), before);
  }
});

test("a failed page write leaves the source usable, and clear wins over an active flush", async () => {
  const { store, disk } = fixture();
  const failing = (await openBlockCache({ ...store, put: async () => { throw Error("full"); } },
    "r", 12, { pageBytes: 6 }))!;
  for (const k of ["one", "two", "tri"]) {
    assert.deepEqual(await failing.load(k, 3, async () => bytes(k).buffer), bytes(k).buffer);
  }
  await failing.close();
  assert.equal(failing.bytes, 0);
  assert.equal(disk.size, 0);
  let release!: () => void, started!: () => void;
  const entered = new Promise<void>(done => { started = done; });
  const wait = new Promise<void>(done => { release = done; });
  const slow = (await openBlockCache({ ...store, async put(b) { started(); await wait; return store.put(b); } },
    "r", 12, { pageBytes: 6 }))!;
  await slow.load("one", 3, async () => bytes("one").buffer);
  const last = slow.load("two", 3, async () => bytes("two").buffer);
  await entered;
  const clear = slow.clear();
  release();
  assert.deepEqual(await last, bytes("two").buffer);
  assert.ok(await clear);
  assert.equal(slow.bytes, 0);
  assert.equal(disk.size, 0);
});

test("a page cannot hide excess keys or overrun the index", async () => {
  for (const [maxBlocks, maxIndex] of [[2, 65536], [128, 216]]) {
    const { store } = fixture(128, maxBlocks);
    const capped = { ...store, async status() { return { ...await store.status(), maxIndex }; } };
    const cache = (await openBlockCache(capped, "r", 128, { pageBytes: 32 }))!;
    for (const k of ["a", "b", "c", "d"]) await cache.load(k, 1, async () => bytes(k).buffer);
    await cache.close();
    assert.equal(cache.bytes, 2);
    assert.ok((await store.status()).text.length <= maxIndex);
  }
});

test("the shared page read cache evicts cold pages", async () => {
  const { store } = fixture();
  const make = (await openBlockCache(store, "r", 128, { pageBytes: 2 }))!;
  for (let i = 0; i < 34; i++) await make.load(String(i), 1, async () => new Uint8Array([i]).buffer);
  await make.close();
  let reads = 0;
  const pack = (await openBlockCache({ ...store, read(h) { reads++; return store.read(h); } }, "r", 128))!;
  const fail = async () => { throw Error("Unexpected download"); };
  for (let k = 0; k < 34; k++) await pack.load(String(k), 1, fail);
  assert.equal(reads, 17);
  assert.deepEqual(await pack.load("0", 1, fail), new Uint8Array([0]).buffer);
  assert.equal(reads, 18);
  await pack.close();
});

test("multiple independent groups share compiled outputs and only the final owner releases them", async () => {
  const { store, options, group, disk } = fixture();
  const a = await installGroup(store, group("one", ["a", "b"]), options);
  const b = await installGroup(store, group("two", ["b", "c"]), options);
  assert.equal(b.received, 1);
  assert.equal(b.reused, 1);
  assert.equal(b.installed.outputs[0], a.installed.outputs[1]);
  assert.equal(disk.size, 3);
  await removeGroup(store, "one");
  assert.equal(disk.size, 2);
  assert.deepEqual((await library(store)).groups, [b.installed]);
  await removeGroup(store, "two");
  assert.equal(disk.size, 0);
});

test("a failed update or digest check cannot displace the playable revision", async () => {
  const { store, options, group, requests, disk } = fixture();
  const a = await installGroup(store, group("one", ["a"]), options);
  const next = group("one", ["a", "c"], 2);
  await assert.rejects(installGroup(store, next, { ...options, fetch: async () => bytes("zz") }), /Incomplete/);
  await assert.rejects(installGroup(store, next, { ...options, fetch: async () => bytes("z") }), /Digest/);
  assert.equal(disk.size, 1);
  await assert.rejects(installGroup(store, next, { ...options, bake: async () => { throw Error("Compiler"); } }), /Compiler/);
  assert.deepEqual((await library(store)).groups, [a.installed]);
  const b = await installGroup(store, next, options);
  assert.equal(b.received, 0);
  assert.equal(b.prepared, 1);
  assert.equal(requests.length, 2);
  assert.equal(disk.size, 2);
  for (const stale of [group("one", ["d"], 2), group("one", ["d"], 1)]) {
    await assert.rejects(installGroup(store, stale, options), /conflicting/);
  }
  assert.deepEqual((await library(store)).groups, [b.installed]);
});

test("cancelled downloads survive unrelated jobs, a restart and optional cleanup", async () => {
  const { store, options, group, disk } = fixture();
  const ctrl = new AbortController();
  const item = group("one", ["file", "other"]);
  await assert.rejects(installGroup(store, item, {
    ...options, signal: ctrl.signal,
    report: p => { if (p.unit === "bytes" && p.completed === 4) ctrl.abort(); }
  }), { name: "AbortError" });
  assert.equal((await library(store)).groups.length, 0);
  assert.equal(disk.size, 1);
  await installGroup(store, group("two", ["z"]), options);
  await removeGroup(store, "two");
  assert.equal(disk.size, 1);
  const retry = await installGroup({ ...store }, item, options);
  assert.equal(retry.received, 5);
  assert.equal(disk.size, 2);
  await store.put(bytes("unfinished"));
  await removeGroup(store);
  assert.equal(disk.size, 2);
  assert.deepEqual((await library(store)).groups, [retry.installed]);
});

test("missing and corrupt outputs can be repaired independently using either verification path", async () => {
  const { store, options, group, disk } = fixture();
  const first = group("a", ["asset"]), second = group("b", ["second"]);
  const a = await installGroup(store, first, options), b = await installGroup(store, second, options);
  disk.delete(a.installed.outputs[0]);
  disk.delete(b.installed.outputs[0]);
  assert.equal((await installGroup(store, first, options)).prepared, 1);
  assert.equal((await installGroup(store, second, options)).prepared, 1);
  for (const verify of [store.verify, undefined]) {
    disk.set(a.installed.outputs[0], bytes("broken"));
    const result = await installGroup({ ...store, verify }, first, options);
    assert.equal(result.received, 5);
    assert.equal(result.prepared, 1);
    assert.ok(await store.read(a.installed.outputs[0]));
  }
});

test("byte and count budgets fail early; repair at full capacity replaces damaged data", async () => {
  for (const [quota, count] of [[2, 30], [200, 1]]) {
    const { store, fetch, requests, group, disk } = fixture(quota, count);
    const item = group("a", ["ab"]);
    await installGroup(store, item, { fetch });
    const before = requests.length;
    await assert.rejects(installGroup(store, group("b", ["x"]), { fetch }), /space/);
    assert.equal(requests.length, before);
    disk.set(item.sources[0].sha256, bytes("zy"));
    await installGroup(store, item, { fetch });
    assert.equal(requests.length, before + 1);
  }
  const { store, group, options, disk } = fixture(5);
  await assert.rejects(installGroup(store, group("a", ["abc"]), options), /Quota/);
  assert.equal((await library(store)).groups.length, 0);
  await removeGroup(store);
  assert.equal(disk.size, 0);
});

test("a busy library rejects overlapping edits, and checks the revision again on commit", async () => {
  const { store, fetch, group, options } = fixture();
  const item = group("a", ["x"]);
  const first = installGroup(store, item, options);
  await assert.rejects(removeGroup(store), /busy/);
  await first;
  const stale = installGroup(store, group("b", ["y"]), {
    ...options, async fetch(s) { await removeGroup({ ...store }, "a"); return fetch(s); }
  });
  await assert.rejects(stale, /Concurrent/);
  assert.deepEqual((await library(store)).groups, []);
  await installGroup(store, item, options);
});

test("bounded parallel work preserves order, reports real work and batches cache checks", async () => {
  const { store, options, group, fetch, requests, batches } = fixture();
  const item = group("a", Array.from({ length: 70 }, (_, i) => "pic-" + i));
  let downloading = 0, baking = 0, peak = 0, busy = 0, fraction = 0, ready = 0;
  const pause = () => new Promise(r => setTimeout(r, 1));
  const result = await installGroup(store, item, {
    downloads: 4, compilers: 3,
    async fetch(s) { peak = Math.max(peak, ++downloading); await pause(); downloading--; return fetch(s); },
    async bake(b) { busy = Math.max(busy, ++baking); await pause(); baking--; return options.bake!(b); },
    report(p) { assert.ok(p.fraction >= fraction && p.fraction <= 1); fraction = p.fraction; if (p.ready) ready++; }
  });
  assert.deepEqual([peak, busy, ready, fraction], [4, 3, 1, 1]);
  assert.deepEqual(result.installed.outputs, item.sources.map((_, i) => hash(new Uint8Array([1, ...bytes("pic-" + i)]))));
  assert.equal((await installGroup(store, item, options)).reused, 70);
  assert.deepEqual(batches, [32, 32, 6]);
  assert.equal(requests.length, 70);
  assert.equal((await installGroup(store, { ...item, recipe: "v2" }, options)).prepared, 70);
});

test("invalid group metadata and unrecognized indexes fail before downloads", async () => {
  const { store, group, options, requests } = fixture();
  const good = group("a", ["b"]);
  for (const change of [{ sources: [] }, { sources: [null] }, { id: 3 }, { recipe: {} }, { version: -1 },
    { digest: "0" }, { sources: [...good.sources, ...good.sources] }, { sources: [{ sha256: hash("b"), bytes: 0 }] }]) {
    await assert.rejects(installGroup(store, { ...good, ...change } as typeof good, options), /Invalid/);
  }
  await assert.rejects(installGroup(store, good, { ...options, downloads: 10 }), /concurrency/);
  await store.commit({ text: "null", revision: hash(""), keep: [] });
  await assert.rejects(installGroup(store, good, options), /Unrecognized/);
  assert.equal(requests.length, 0);
});

test("content wrapper preserves hashes, offsets and host rejections", async () => {
  const key = hash("actual");
  const store = openContent((op, data, expected, done) => {
    if (op === "read") return done("Damaged", null);
    if (op === "verify") return done(null, data);
    if (op === "status") return done(null, '{"bytes":7}');
    if (op === "commit") return done(null, JSON.parse(data as string).text);
    assert.equal(op, "put");
    assert.equal(hash(data), key);
    done(null, expected);
  });
  assert.ok(Object.isFrozen(store));
  assert.equal(await store.put(bytes("-actual-").subarray(1, 7), key), key);
  assert.equal((await store.status()).bytes, 7);
  await assert.rejects(store.read(key), /Damaged/);
  assert.deepEqual(await store.verify!([key]), [key]);
  assert.equal(await store.commit({ text: "index", keep: [key], revision: "v" }), "index");
});

test("interrupted baking survives a relaunch and another install without exposing half an update", async () => {
  const { store, options, group, disk } = fixture();
  const first = await installGroup(store, group("a", ["rev1"]), options);
  const next = group("a", Array.from({length: 75}, (_, i) => "source-" + i), 2);
  const ctrl = new AbortController();
  await assert.rejects(installGroup(store, next, {
    ...options, signal: ctrl.signal,
    report: p => { if (p.stage === "Preparing local data" && p.completed === 39) ctrl.abort(); }
  }), { name: "AbortError" });
  const lib = await library({ ...store });
  assert.deepEqual(lib.groups, [first.installed]);
  assert.equal(lib.pending[0].pairs.length, 39);
  assert.equal(disk.size, 76);
  await installGroup(store, group("b", ["other"]), options);
  const resumed = await installGroup({ ...store }, next, { ...options, async fetch() { throw Error("Redownload"); } });
  assert.deepEqual([resumed.received, resumed.reused, resumed.prepared], [0, 39, 36]);
  const final = await library(store);
  assert.equal(final.groups.length, 2);
  assert.deepEqual(final.pending, []);
  assert.equal(disk.size, 76);
  assert(!disk.has(first.installed.outputs[0]));
});

test("checkpoint recovery rechecks damaged outputs and keeps recipes separate", async () => {
  const { store, options, group, disk } = fixture();
  const item = group("a", ["a", "b", "c"]);
  await assert.rejects(installGroup(store, item, {
    ...options, async bake(b) {
      if (b[0] === 99) throw Error("Compiler failed");
      return options.bake!(b);
    }
  }), /Compiler failed/);
  const lib = await library(store);
  assert.equal(lib.groups.length, 0);
  assert.equal(lib.pending[0].pairs.length, 2);
  disk.set(lib.pending[0].pairs[1][1], bytes("bad"));
  const other = await installGroup(store, group("b", ["a"], 1, "new"), { ...options, bake: async b => bytes("new") });
  assert.equal(other.reused, 0);
  const next = await installGroup(store, item, options);
  assert.deepEqual([next.received, next.reused, next.prepared], [1, 1, 2]);
  assert.equal(disk.size, 4);
  assert.equal((await library(store)).pending.length, 0);
});

test("checkpoints reclaim source bytes in bounded batches and can be explicitly cleared", async () => {
  const { store, options, group, disk } = fixture(175);
  const item = group("a", Array.from({length: 64}, (_, i) => String(i).padStart(2,"0")));
  // A pack with 128 download + 192 prepared bytes cannot fit, even after source cleanup.
  await assert.rejects(installGroup(store, item, options), /Quota/);
  assert.equal((await library(store)).groups.length, 0);
  assert((await library(store)).pending.length);
  await removeGroup(store);
  assert.equal(disk.size, 0);
  assert.equal((await library(store)).pending.length, 0);
  const other = fixture(260);
  const good = await installGroup(other.store, other.group("b", Array.from({length:64}, (_,i) => String(i).padStart(2,"0"))), other.options);
  assert.equal(good.prepared,64);
  assert.equal(other.disk.size,64);
});

test("pipeline prepares verified inputs while a slow download is still in flight", async () => {
  const { store, group, fetch, options, disk } = fixture();
  const names = Array.from({ length: 71 }, (_, n) => n + "x".repeat(1 + ((n * 17) % 45)));
  const item = group("stream", names);
  const largest = Math.max(...item.sources.slice(0, 32).map(r => r.bytes));
  const pause = () => new Promise(r => setTimeout(r, 1));
  let unblock!: () => void;
  const slow = new Promise<void>(r => { unblock = r; });
  let baking = 0, fetching = 0, peakBaking = 0, peakFetching = 0, overlapped = false, ready = 0;
  let last = 0, verified = 0, transformed = 0;
  const sourceBytes = item.sources.reduce((n, s) => n + s.bytes, 0);
  const result = await installGroup(store, item, {
    pipeline: true, downloads: 3, compilers: 2,
    async fetch(s) {
      peakFetching = Math.max(peakFetching, ++fetching);
      if (s.bytes === largest) await slow;
      await pause();
      fetching--;
      return fetch(s);
    },
    async bake(input) {
      assert.ok(disk.has(hash(input)), "the input must already be verified and durable");
      if (fetching) overlapped = true;
      peakBaking = Math.max(peakBaking, ++baking);
      unblock();
      await pause();
      baking--;
      return options.bake!(input);
    },
    report(p) {
      assert.ok(p.fraction >= last && p.fraction <= 1);
      last = p.fraction;
      if (p.ready) ready++;
      if (p.transfer) {
        assert.equal(p.transfer.total, sourceBytes);
        assert.ok(p.transfer.received >= verified);
        assert.ok(p.completed >= transformed);
        verified = p.transfer.received;
        transformed = p.completed;
      }
    }
  });
  assert.deepEqual([overlapped, peakBaking, peakFetching, ready, last], [true, 2, 3, 1, 1]);
  assert.deepEqual([result.received, verified, transformed], [sourceBytes, sourceBytes, names.length]);
  assert.deepEqual(result.installed.outputs, names.map(n => hash(new Uint8Array([1, ...bytes(n)]))));
  assert.equal(disk.size, names.length);
});

test("pipeline never transforms damaged traffic and checkpoints only complete outputs", async () => {
  const { store, group, fetch, options, requests } = fixture();
  const old = await installGroup(store, group("a", ["first"]), options);
  const item = group("a", ["first", "second", "third", "fourth", "bad"], 2);
  const empty = bytes("xxx");
  const pipeline = { ...options, pipeline: true, downloads: 1, compilers: 1 };
  await assert.rejects(installGroup(store, item, {
    ...pipeline,
    async fetch(s) { return s.sha256 === hash(bytes("bad")) ? empty : fetch(s); },
    async bake(input) {
      assert.notEqual(hash(input), hash(empty));
      return options.bake!(input);
    }
  }), /Digest mismatch/);
  const resumed = await library(store);
  assert.deepEqual(resumed.groups, [old.installed]);
  assert.ok(resumed.pending[0].pairs.length > 0);
  requests.length = 0;
  const result = await installGroup(store, item, pipeline);
  assert.equal(result.received, 3);
  assert.deepEqual(requests, [hash(bytes("bad"))]);
  assert.equal(result.reused, 1 + resumed.pending[0].pairs.length);
  assert.equal((await library(store)).pending.length, 0);
});

test("cancel a pipelined update without queuing the rest or dropping a previous installation", async () => {
  const { group, options, store, requests, disk } = fixture();
  const first = await installGroup(store, group("a", ["original"]), options);
  const names = Array.from({ length: 87 }, (_, n) => "asset-" + n);
  const item = group("a", names, 2);
  const controller = new AbortController();
  const pipeline = { ...options, pipeline: true, downloads: 4, compilers: 3 };
  requests.length = 0;
  await assert.rejects(installGroup(store, item, {
    ...pipeline, signal: controller.signal,
    report(p) { if (p.transfer && p.completed === 35) controller.abort(); }
  }), /abort/i);
  const saved = await library(store), count = saved.pending[0].pairs.length, n = requests.length;
  assert.deepEqual(saved.groups, [first.installed]);
  assert.ok(count >= 35 && count <= 38);
  assert.ok(n >= count && n < 45);
  const result = await installGroup(store, item, pipeline);
  assert.equal(result.reused, count);
  assert.equal(result.prepared + result.reused, names.length);
  assert.ok(requests.length <= n + names.length - count);
  assert.equal(disk.size, names.length);
});

test("pipelining neither changes raw downloads nor shares a caller's mutable buffer with a compiler", async () => {
  const { group, store, fetch, server } = fixture();
  const raw = await installGroup(store, group("raw", ["one"]), { pipeline: true, fetch });
  assert.equal(raw.prepared, 0);
  assert.equal(raw.installed.outputs[0], hash(bytes("one")));
  const copy = group("transformed", ["two"], 1, "new-codec");
  const id = copy.sources[0].sha256;
  const { installed } = await installGroup(store, copy, {
    pipeline: true, fetch,
    async bake(input) {
      server.get(id)!.fill(7);
      assert.equal(hash(input), id);
      return input;
    }
  });
  assert.equal(installed.outputs[0], id);
});
