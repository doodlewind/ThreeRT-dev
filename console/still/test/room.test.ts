import assert from "node:assert/strict";
import { test } from "node:test";
import { search, taken } from "../room.ts";

test("a device with time for all it has room for keeps it", () => {
  let asked = 0;
  assert.equal(search((part) => (asked++, 0.7 * part)), 1);
  assert.equal(asked, 1);
});
test("one with less time gets a share that uses it", () => {
  // Triangles grow more slowly than the bytes, and in steps.
  for (const most of [1.2, 2.5, 9]) {
    let last = 0, asked = 0;
    const cost = (part: number) => (asked++, (last = Math.ceil(40 * most * Math.sqrt(part)) / 40)), part = search(cost);
    assert.ok(cost(part) <= 1 && last > 0.85, `${most}: ${last} at ${part}`);
    assert.ok(asked <= 9);
  }
  assert.throws(() => search(() => 2), /no share/);
});
test("the view that takes most of its budget counts, without the worst places", () => {
  const most = new Uint32Array(200);
  for (let place = 0; place < 100; place++) most.set(place < 97 ? [50, 40] : [500, 90], 2 * place);
  assert.equal(taken(most, [{ budget: 100 }, { budget: 50 }]), 0.8);
  assert.equal(taken(most, [{ budget: 100 }, { budget: 5, mirror: true }]), 0.5);
  // A place that nobody looked at says nothing.
  assert.equal(taken(new Uint32Array([0, 0, 30, 60]), [{ budget: 100 }, { budget: 100 }]), 0.6);
});
