// A page's classic scripts as functions, for a player that cannot evaluate a text (tools/tsn/classic.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import { classicModule } from "../../tools/tsn/classic.ts";

/** What the scripts leave on a global object of their own, run one after the other: as the browser does, and as functions. */
function both(...scripts: string[]) {
  const run = (each: (source: string, page: object) => void) => {
    const page: any = createContext({ said: [] });
    page.window = page;
    for (const source of scripts) try { each(source, page); } catch (e) { page.said.push((e as Error).name); }
    delete page.window;
    return JSON.parse(JSON.stringify(page, (_, value) => typeof value === "function" ? "function" : value));
  };
  const evaluated = run((source, page) => { runInContext(source, page); });
  const called = run((source, page) => {
    const text = classicModule(source).replace(/export \{[^}]*\};\s*$/, "");
    runInContext('"use strict";\n(() => {' + text + "\nreturn stdin_default;\n})().call(globalThis);", page);
  });
  assert.deepEqual(called, evaluated);
  return called;
}

test("what a classic script declares is there for the next one", () => {
  const page = both(
    "var a = 1, b; function twice(x) { return 2 * x; }\nwindow.config = { a: a }; implied = 7;",
    "said.push(a, typeof b, twice(a), config.a, implied, window.a, this === window); a = 5;",
    "said.push(a, window.a); var a; said.push(a); var twice = 3;",
    "said.push(typeof twice)");
  assert.deepEqual(page.said, [1, "undefined", 2, 1, 7, 1, true, 5, 5, 5, "number"]);
});

test("every way to declare with var", () => {
  const page = both(`
    said.push(typeof late, late(), typeof c)
    var { c, d: [e, ...f], g = 4 } = { c: 1, d: [2, 3, 4] }, h = c
    said.push("line")
    var [i] = [9]
    if (h) var j = 1; else var k = 2
    for (var l = 0, m = 2; l < m; l++) { var n = l }
    for (var o in { p: 1 }) said.push(o)
    for (var [q, r] of [[1, 2]]) said.push(q + r)
    for (var s; !s; s = 1);
    { var t = 1; let u = 2; }
    try { var v = null.x } catch (w) { var x = typeof w }
    switch (1) { case 1: var y = "y" }
    function late() { return "late" }
    var z = () => { var inner = 1; return inner }
    said.push(c, e, f, g, h, i, j, typeof k, l, m, n, o, s, t, typeof v, x, y, z())`,
    "said.push(typeof u, typeof w, typeof inner, typeof c, typeof x, late.name)");
  assert.deepEqual(page.said.slice(-6), ["undefined", "undefined", "undefined", "number", "string", "late"]);
});

test("a function may be replaced, and use its own name", () => {
  both("function f(n) { return n ? f(n - 1) : 'end' }\nsaid.push(f(3)); async function g() {} function* h() { yield 1 }\nsaid.push([...h()].length)",
    "f = () => 'new'; said.push(f())", "said.push(f(), typeof g)");
});

test("what is the script's own stays so", () => {
  const page = both("let a = 1; const b = 2; class C {}\nsaid.push(a + b, typeof C); (function () { var d = 1; e = d; })()",
    "said.push(typeof d, e)");
  assert.deepEqual(page.said, [3, "function", "undefined", 1]);
});

test("one that fails, and one that is not strict JavaScript", () => {
  assert.deepEqual(both("var a = 1; null.at; a = 2", "said.push(a)").said, ["TypeError", 1]);
  assert.throws(() => classicModule("with (a) b()"));
  assert.throws(() => classicModule("var a = ;"));
});
