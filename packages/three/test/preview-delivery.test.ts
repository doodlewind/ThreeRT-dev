import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choosePreview, progressRange, Preparation } from "../src/preview/index.ts";
import { publishPreviews, stagePreview, validatePreviews, writeAsset } from "../src/preview/build.ts";

const limit = { transfer: 2e6, gpu: 50e6, unpacked: 11e6 };
const hints = { budget: limit, limit, panorama: true, supports: () => true, connection: {} };
test("a requested visit can override conservation, never capacity or capability", async () => {
  const data = { ...hints, connection: { saveData: true } };
  assert.deepEqual(await choosePreview(data), { mode: "panorama", reason: "connection", canStart: true });
  assert.equal((await choosePreview({ ...data, panorama: false })).mode, "poster");
  assert.equal((await choosePreview({ ...data, request: "live" })).mode, "live");
  const supports = () => { throw new Error("blocked"); };
  assert.deepEqual(await choosePreview({ ...data, request: "live", supports }), { mode: "panorama", reason: "graphics", canStart: false });
  assert.deepEqual(await choosePreview({ ...data, request: "live", limit: { ...limit, gpu: 1 } }), { mode: "panorama", reason: "capacity", canStart: false });
});
test("one decision even with a missing poster, a slow sample or a cancelled probe", async () => {
  let count = 0;
  const sample = () => { count++; return { encodedBodySize: 36e3, transferSize: 37e3, responseStart: 1, responseEnd: 900 }; };
  assert.equal((await choosePreview({ ...hints, sample, request: "still" })).reason, "requested");
  assert.equal(count, 0);
  assert.equal((await choosePreview({ ...hints, sample })).reason, "transfer");
  assert.equal((await choosePreview({ ...hints, budgetMs: 0, sample })).mode, "live");
  assert.equal(count, 1);
  assert.equal((await choosePreview({ ...hints, sample: () => { throw new Error(); } })).mode, "live");
  const stop = new AbortController();
  await assert.rejects(choosePreview({ ...hints, signal: stop.signal, supports() { stop.abort(); return true; } }), /abort/i);
});
test("two permalink shells share verified data, exclude other files and preserve a working export after failure", async () => {
  const source = mkdtempSync(join(tmpdir(), "views-"));
  try {
    const output = join(source, "dist");
    const poster = new Uint8Array([1, 7, 4]), media = () => ({ poster, card: poster, thumb: poster });
    const a = writeAsset(source, "art", poster, "raw");
    const scene = { key: "a", resources: [a], budget: { transfer: 3, unpacked: 3, gpu: 4000 } };
    const scenes = [scene, { ...scene, key: "b" }];
    writeFileSync(join(source, "private.bin"), "not a web asset");
    const build = () => stagePreview(output, async root => {
      await publishPreviews({ root, source, prefix: "/kit/show/", scenes, limit, media, page: s => s.key + s.poster });
    });
    await build();
    const first = () => readFileSync(join(output, "index.html"), "utf8");
    assert.match(first(), /^a\/kit\/show\/assets\/a-/);
    assert.match(readFileSync(join(output, "b/index.html"), "utf8"), /^b\/kit\/show\/assets\/b-/);
    const files = readdirSync(join(output, "assets"));
    assert.equal(files.filter(f => f.endsWith(".vgb")).length, 1);
    assert(!files.includes("private.bin"));
    for (const key of ["../c", "assets", "a", "", "bad%2ffile"]) assert.throws(() => validatePreviews([scene, { ...scene, key }], limit));
    writeFileSync(join(source, a.file), new Uint8Array(3));
    await assert.rejects(build(), /Corrupt/);
    rmSync(join(source, a.file));
    symlinkSync(join(source, "private.bin"), join(source, a.file));
    await assert.rejects(build(), /Invalid/);
    assert.match(first(), /^a\//);
  } finally { rmSync(source, { recursive: true }); }
});

test("a slow cover can lead to a panorama without a second network request", async () => {
  const poster = Object.assign(new EventTarget(), { complete: false }) as HTMLImageElement;
  assert.equal((await choosePreview({ ...hints, poster, posterTimeoutMs: 5 })).reason, "transfer");
  const signal = new AbortController();
  const next = choosePreview({ ...hints, poster, posterTimeoutMs: 4000, signal: signal.signal });
  setTimeout(() => signal.abort(), 5);
  await assert.rejects(next, { name: "AbortError" });
  const timed = (ms: number) => () => ({ transferSize: 40700, encodedBodySize: 40000, responseStart: 100, responseEnd: 100 + ms });
  assert.equal((await choosePreview({ ...hints, sample: timed(100), budgetMs: 3000 })).mode, "live");
  assert.equal((await choosePreview({ ...hints, sample: timed(100), minSampleMs: 72, budgetMs: 3000 })).mode, "panorama");
  assert.equal((await choosePreview({ ...hints, sample: timed(35), minSampleMs: 10, budgetMs: 500 })).mode, "live");
});

test("joining preparation jobs keeps progress monotonic and signals ready only once", () => {
  const fractions: number[] = [], ready: boolean[] = [];
  for (const [from, to] of [[0,.8],[.8,1]]) {
    const next = new Preparation([{ name: "Task", weight: 1 }], progressRange(p => {
      fractions.push(p.fraction);
      ready.push(p.ready);
    }, from, to));
    next.next();
    next.report(1,2);
    next.finish();
  }
  assert.deepEqual(fractions,[0,.4,.8,.8,.9,1]);
  assert.deepEqual(ready,[false,false,false,false,false,true]);
  for (const [start,end] of [[1,0],[0,-1],[.5,.5],[0,1.1],[NaN,1]]) assert.throws(() => progressRange(() => {},start,end));
});

test("a cached poster can reuse a recent estimate without a probe or persistent identifier", async () => {
  let value = "";
  const remember = { getItem: () => value, setItem: (_: string, v: string) => { value = v; } };
  const live = async (ms: number) => choosePreview({ ...hints, budgetMs: 1500, remember, sample: () => ({
    transferSize: ms ? 65536 : 0, encodedBodySize: 65536, responseStart: 11, responseEnd: 11 + ms
  }) });
  assert.equal((await live(250)).mode, "panorama");
  assert.equal((await live(0)).reason, "transfer");
  assert.deepEqual(JSON.parse(value).slice(1),[65536,250]);
  value = JSON.stringify([Date.now()-200000,65536,250]);
  assert.equal((await live(0)).mode, "live");
  assert.equal((await live(250)).mode, "panorama");
  assert.equal((await live(5)).mode, "live");
  assert.equal((await live(0)).mode, "live");
  value = "invalid";
  assert.equal((await live(0)).mode, "live");
  remember.setItem = () => { throw Error("Unavailable"); };
  assert.equal((await live(250)).mode, "panorama");
});
