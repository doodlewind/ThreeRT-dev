import assert from "node:assert/strict";
import { test } from "node:test";
import { Ranges } from "../src/virtual/pool.ts";
import { placer } from "../src/virtual/stream.ts";

/** Deterministic numbers in [0, 1). */
const dice = (seed: number) => () => { seed = Math.imul(seed ^ seed >>> 15, 1 | seed); seed = seed + Math.imul(seed ^ seed >>> 7, 61 | seed) ^ seed; return ((seed ^ seed >>> 14) >>> 0) / 4294967296; };

test("Ranges give back what they took, and gather room that is in pieces", () => {
  const r = new Ranges(1000), a = Array.from({ length: 10 }, () => r.take(100));
  assert.equal(r.take(1), -1);
  for (const i of [1, 3, 5, 7]) r.give(a[i], 100);
  assert.equal(r.free, 400);
  assert.equal(r.longest, 100);
  assert.equal(r.take(250), -1);
  const got = r.gather(250)!;
  assert.equal(got.reduce((s, p) => s + p.count, 0), 250);
  assert.equal(r.free, 150);
  assert.equal(r.gather(151), undefined);
  for (const p of got) r.give(p.at, p.count);
  for (const i of [0, 2, 4, 6, 8, 9]) r.give(a[i], 100);
  assert.equal(r.longest, 1000);
});

test("Great ranges are taken from the far end", () => {
  const r = new Ranges(100);
  assert.equal(r.takeLast(30), 70);
  assert.equal(r.take(10), 0);
  assert.equal(r.takeLast(60), 10);
  assert.equal(r.takeLast(1), -1);
  r.give(70, 30); r.give(10, 60); r.give(0, 10);
  assert.equal(r.longest, 100);
});

test("A range grows towards the start where that is free", () => {
  const r = new Ranges(100), a = r.takeLast(20);
  assert.equal(r.takeBefore(a, 30), true);
  assert.equal(r.free, 50);
  assert.equal(r.takeBefore(a - 30, 51), false);
  assert.equal(r.takeBefore(a, 1), false, "it is taken");
  assert.equal(r.takeBefore(a - 30, 50), true);
  assert.equal(r.free, 0);
  r.give(0, 100);
  assert.equal(r.longest, 100);
});

test("Ranges never overlap in long use", () => {
  const next = dice(7), size = 4096, r = new Ranges(size), used = new Uint8Array(size), held: { at: number; count: number }[][] = [];
  for (let i = 0; i < 4000; i++) {
    if (next() < 0.52) {
      const n = 1 + Math.floor(next() * next() * 600), got = next() < 0.5 ? r.gather(n) : (at => at < 0 ? undefined : [{ at, count: n }])(next() < 0.5 ? r.take(n) : r.takeLast(n));
      if (!got) continue;
      for (const p of got) for (let k = p.at; k < p.at + p.count; k++) { assert.equal(used[k], 0); used[k] = 1; }
      held.push(got);
    } else if (held.length) for (const p of held.splice(Math.floor(next() * held.length), 1)[0]) { used.fill(0, p.at, p.at + p.count); r.give(p.at, p.count); }
    assert.equal(r.free, size - used.reduce((s, u) => s + u, 0));
  }
});

test("Free pieces are joined where the fewest units lie between them, and never over what has to stay", () => {
  const next = dice(23); let found = 0, none = 0;
  for (let round = 0; round < 400; round++) {
    const size = 400, r = new Ranges(size), held: { at: number; count: number }[] = [], stays = new Set<number>();
    for (let n = 1 + Math.floor(next() * 40), at = r.take(n); at >= 0; n = 1 + Math.floor(next() * 40), at = r.take(n)) held.push({ at, count: n });
    if (r.free) { const count = r.free; held.push({ at: r.take(count), count }); }
    const holes: { at: number; count: number }[] = [];
    for (const h of held) if (next() < 0.4) { r.give(h.at, h.count); const last = holes.at(-1); if (last && last.at + last.count === h.at) last.count += h.count; else holes.push({ ...h }); } else if (next() < 0.15) stays.add(h.at);
    const between = (from: number, to: number) => { for (const at of stays) if (at >= from && at < to) return -1; return to - from; }, need = 1 + Math.floor(next() * 120);
    let least = Infinity;
    for (let i = 0; i < holes.length; i++) for (let j = i, room = 0, units = 0; j < holes.length; j++) {
      if (j > i) { const n = between(holes[j - 1].at + holes[j - 1].count, holes[j].at); if (n < 0) break; units += n; }
      room += holes[j].count; if (room >= need) { least = Math.min(least, units); break; }
    }
    const got = r.cheapest(need, between);
    if (!got) { assert.equal(least, Infinity); none++; continue; }
    assert.equal(got.units, least); found++;
    const free = r.free, units = r.close(got.first, got.last);
    assert.ok(units >= need); assert.equal(r.free, free - units);
  }
  assert.ok(found > 50 && none > 5, `${found} found, ${none} not`);
});

test("A vertex is found in the range that holds it", () => {
  const ranges = [{ at: 500, count: 10 }, { at: 0, count: 3 }, { at: 90, count: 20 }], place = placer(ranges), all = ranges.flatMap(r => Array.from({ length: r.count }, (_, i) => r.at + i));
  for (const v of [0, 9, 10, 12, 13, 32, 5, 11, 0]) assert.equal(place(v), all[v]);
  assert.equal(placer([{ at: 7, count: 4 }])(3), 10);
});
