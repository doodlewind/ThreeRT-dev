// SVG path data as the runtime reads it (runtime/js/core/path-data.ts). The results are a browser's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { svgPath } from "../../../runtime/js/core/path-data.ts";

function calls(d: string) {
  const out: string[] = [];
  const add = (name: string) => (_id: number, ...v: (number | boolean)[]) => {
    out.push([name, ...v.map((n) => typeof n === "number" ? Math.round(n * 100) / 100 + 0 : n)].join(" "));
  };
  svgPath({ moveTo: add("M"), lineTo: add("L"), quadTo: add("Q"), bezierTo: add("C"), ellipse: add("E"), closePath: add("Z") }, 1, d);
  return out;
}

test("an arc's flags may touch each other and the number after them", () => {
  const apart = calls("M5 30 a 10 10 0 0 1 10 -10 h 20 a 10 10 0 0 1 10 10");
  assert.equal(apart.length, 4);
  assert.deepEqual(calls("M5 30a10 10 0 0110-10h20a10 10 0 0110 10"), apart);
  assert.deepEqual(calls("M5 30a10 10 0 01.5.5"), calls("M5 30 a 10 10 0 0 1 0.5 0.5"));
});

test("numbers need no separator where the next cannot belong to the last", () => {
  assert.deepEqual(calls("M10.5.5.5 40.5-1e1-3z"), ["M 10.5 0.5", "L 0.5 40.5", "L -10 -3", "Z"]);
});

test("a move's further points are lines, and a point after z starts from the subpath's start", () => {
  assert.deepEqual(calls("m5 5 20 0 0 20z l 10 10"), ["M 5 5", "L 25 5", "L 25 25", "Z", "L 15 15"]);
});

test("what comes before an error is kept", () => {
  assert.deepEqual(calls("M10 10 L50 10 X 50 50"), ["M 10 10", "L 50 10"]);
  assert.deepEqual(calls("M10 10 L50 10 50"), ["M 10 10", "L 50 10"]);
  assert.deepEqual(calls("M5 5a10 10 0 0 2 20 20"), ["M 5 5"]);
});

test("path data starts with a move, and not with a comma", () => {
  for (const d of ["L10 10 50 50", ",M5 5L40 40", "", " ", "none"]) assert.deepEqual(calls(d), [], d);
});
