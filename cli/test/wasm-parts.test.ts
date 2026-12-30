// tsn's C of a WebAssembly module, cut into files that compile side by side (tools/tsn/build.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { wasmParts } from "../../tools/tsn/build.ts";

const NAME = "wasm0123456789abcdef";
const body = (i: number, lines: number) => `static uint32_t ${NAME}_f${i}(TsnWI *I, uint32_t l0) {\n${`  l0 = ${NAME}_f0(I, l0);\n`.repeat(lines)}  return l0;\n}\n`;
const before = `#include "tsn2.h"\nstatic void ${NAME}_x0(void *code, TsnWI *I) { code(I); }\n${[0, 1, 2, 3].map(i => `static uint32_t ${NAME}_f${i}(TsnWI *I, uint32_t l0);\n`).join("")}static const uint8_t ${NAME}_d0[] = {1,};\n`;
const after = `static void ${NAME}_init(TsnWI *I) {\n}\nstatic const TsnWFn ${NAME}_fns[] = {\n  { (void *)${NAME}_f0 }, };\n`;
/** An import has its body on one line. */
const functions = [`static uint32_t ${NAME}_f0(TsnWI *I, uint32_t l0) { return tsn2_w_import(I, l0); }\n`, body(1, 30_000), body(2, 40_000), body(3, 2)];

test("every function is in one part, and every part can call it", () => {
  const parts = wasmParts(before + functions.join("") + after, NAME);
  assert.equal(parts.length, 3);
  for (const [i, text] of functions.entries()) {
    const open = text.replace("static ", '__attribute__((visibility("hidden"))) ');
    assert.deepEqual(parts.map(p => p.split(open).length - 1), [[1, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]][i]);
  }
  for (const part of parts) {
    assert.ok(part.startsWith(`#include "tsn2.h"\nstatic void ${NAME}_x0(`));
    assert.equal(part.match(/^__attribute__\S+ uint32_t \w+_f\d\([^)]*\);$/gm)?.length, 4);
    assert.doesNotMatch(part, new RegExp(`^static [^\\n]*${NAME}_f\\d`, "m"));
  }
  // The tables are in the last one alone.
  assert.deepEqual(parts.map(p => p.includes(`${NAME}_init`)), [false, false, true]);
});

test("a small module stays one file, and one that has no code is left as it is", () => {
  assert.equal(wasmParts(before + functions[0] + functions[3] + after, NAME).length, 1);
  assert.deepEqual(wasmParts(after, NAME), [after]);
});

test("what tsn writes between two functions is not lost unseen", () => {
  assert.throws(() => wasmParts(before + functions[0] + "static int between;\n" + functions[3] + after, NAME), /between its functions/);
});
