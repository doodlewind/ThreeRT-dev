import assert from "node:assert/strict";
import test from "node:test";
import { SpecularAA } from "../src/hybrid/passes/surfaces/specular-aa.ts";
import { checkHybridOptions } from "../src/hybrid/settings/options.ts";

test("specular filtering follows the actual grid, including independent axes", () => {
  assert.throws(() => checkHybridOptions({ specularAA: 1 as unknown as boolean }), /specularAA/);
  const aa = new SpecularAA();
  assert.equal(aa.begin(321,201,641,401), true);
  assert.equal(aa.begin(641,401,641,401), false);
  assert.equal(aa.begin(641,201,641,401), true);
  assert.equal(aa.begin(800,600,641,401), false);
});
