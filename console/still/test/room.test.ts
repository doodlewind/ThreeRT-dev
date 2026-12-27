import assert from "node:assert/strict";
import { test } from "node:test";
import { larger, search } from "../room.ts";

test("a device with time for all it has room for keeps it", () => {
  let asked = 0;
  assert.equal(search(() => (asked++, { loss: 0.3, larger: 0 })), 1);
  assert.equal(asked, 1);
});
test("one with less time gets a share that costs least in all", () => {
  // Little is lost at first, then what one sees. Errors grow with the triangles.
  const cost = (dear: number) => (part: number) => ({ loss: dear * (1 / part - 1), larger: Math.max(0, 1.6 + Math.log2(part)) });
  const [cheap, costly] = [0.3, 3].map((dear) => search(cost(dear)));
  assert.ok(cheap! < 0.5 && cheap! > 0.2, `${cheap}`);
  assert.equal(costly, 1);
});
test("errors are those of the views that the eye has, where anything is seen", () => {
  const most = new Uint32Array([9, 9, 9, 9, 0, 0]), radians = new Float32Array([0.002, 0.5, 0.008, 0.5, 9, 9]);
  assert.ok(Math.abs(larger(radians, most, [{ budget: 10 }, { budget: 5, mirror: true }], 0.002) - 1) < 1e-5);
  assert.ok(Math.abs(larger(radians, most, [{ budget: 10, radians: 0.001 }, { budget: 5, mirror: true }], 0.002) - 2) < 1e-5);
});
