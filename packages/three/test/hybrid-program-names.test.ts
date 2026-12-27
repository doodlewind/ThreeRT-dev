import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { compileNodeMaterial } from "../src/tsl.ts";
import { ownNames } from "../src/tsl-names.ts";

// (The types of three.js do not have the members of a struct.)
const { Fn, float, positionLocal, struct, uv, vec3, wgslFn } = TSL as any;
const compile = (slots: Record<string, unknown>) => {
  const surface = compileNodeMaterial(Object.assign(new T.MeshBasicNodeMaterial(), slots), {
    hybrid: { extraParameters: true, extraResources: true },
  });
  assert.deepEqual(surface.dropped, []);
  return surface;
};
const inputs = [{ name: "k", type: "float" }];

test("all that a program declares for the module has its name in front, and nothing else has", () => {
  const { helpers, rename } = ownNames(
    `struct Pair { tone: f32, SCALE: f32 }
const SCALE: f32 = 0.5; // const note = 1;
alias Two = array<Pair, 2>;
const m = 2.0;
var<private> kept : Pair;
fn tone(p: Pair) -> f32 { let local = p.SCALE * SCALE * m; return local + kept.tone; }`,
    "x"
  );
  assert.equal(
    helpers,
    `struct x_Pair { tone: f32, SCALE: f32 }
const x_SCALE: f32 = 0.5; // const note = 1;
alias x_Two = array<x_Pair, 2>;
const x_m = 2.0;
var<private> x_kept : x_Pair;
fn x_tone(p: x_Pair) -> f32 { let local = p.SCALE * x_SCALE * x_m; return local + x_kept.tone; }`
  );
  // In the program itself, `m` is the material.
  assert.equal(
    rename("kept = Pair(m.mp[0].x, 1.0); let tone = tone(kept); o.tone = tone + kept.SCALE;"),
    "x_kept = x_Pair(m.mp[0].x, 1.0); let tone = x_tone(x_kept); o.tone = tone + x_kept.SCALE;"
  );
  assert.equal(ownNames("", "x").rename("m.SCALE"), "m.SCALE");
});

test("a program brings its structs to the surface and to the vertices", () => {
  const Named = struct({ a: "vec3", b: "float" }, "Material"), Plain = struct({ a: "float" });
  const { name, code, helpers, vertex } = compile({
    colorNode: Fn(() => Named(vec3(uv(), 0.5), 0.8).toVar().get("a"))(),
    positionNode: positionLocal.mul(Fn(() => Plain(uv().x).toVar().get("a"))()),
  });
  assert.match(helpers, new RegExp(`struct ${name}_Material \\{\\s*a : vec3<f32>,\\s*b : f32\\s*\\}`));
  assert.match(code, new RegExp(`: ${name}_Material;[^]*= ${name}_Material\\(`));
  assert.match(vertex!.helpers, new RegExp(`struct ${vertex!.name}_StructType0 `));
  assert.match(vertex!.code, new RegExp(`= ${vertex!.name}_StructType0\\(`));
});

test("each slot sets the outer variable that its functions read", () => {
  for (const outside of [true, false]) {
    const make = () => {
      const v = vec3(uv(), 0.5).toVar();
      return Fn(([k]: any[]) => v.mul(k)).setLayout({ name: "scaled", type: "vec3", inputs });
    };
    const shared = outside && make();
    const slot = (k: number) => shared ? shared(float(k)) : Fn(() => make()(float(k)))();
    const { name, code, helpers, coverageCode } = compile({ colorNode: slot(0.8), opacityNode: slot(1.6).y, alphaTest: 0.5 });
    const read = [...helpers.matchAll(/fn (\w+) \( k : f32 \)[^}]*\( (\w+) \*/g)].map(x => x.slice(1));
    assert.deepEqual(read, [[`${name}_scaled`, `${name}_privateVar0`], [`${name}_scaled_1`, `${name}_privateVar1`]]);
    for (const [f, variable] of read) {
      assert.match(helpers, new RegExp(`var<private> ${variable} : vec3<f32>;`));
      const [set, called] = [code.indexOf(`${variable} = `), code.indexOf(`${f}(`)];
      assert.ok(set >= 0 && set < called, code);
    }
    // (A shadow evaluates the opacity alone.)
    assert.match(coverageCode ?? code, new RegExp(`${name}_privateVar1 = [^]*${name}_scaled_1\\(`));
  }
});

test("equal names of a material's functions, and names of the hit, do not meet", () => {
  const { name, code, helpers } = compile({
    colorNode: Fn(() => wgslFn("fn same(p: vec2f) -> vec3f { return vec3f(p, 0.4); }")(uv()).toVar("m").mul(float(0.5).toVar("hit")))(),
    opacityNode: wgslFn("fn same(p: vec2f) -> f32 { return p.y; }")(uv()),
  });
  assert.deepEqual([...helpers.matchAll(/fn (\w+)/g)].map(x => x[1]), [`${name}_same`, `${name}_same_1`]);
  assert.deepEqual([...code.matchAll(/var (\w+)/g)].map(x => x[1]), ["m_1", "hit_1"]);
});

test("a function's own names can be those of the hit, of the material and of a vertex", () => {
  for (const name of ["hit", "vert", "m", "i"]) {
    const written = wgslFn(`fn bend(${name}: vec3f) -> vec3f { return ${name} + vec3f(0.0, ${name}.x, 0.0); }`);
    const local = wgslFn(`fn bend(p: vec3f) -> vec3f { let ${name} = p * 2.0; return ${name}.zyx; }`);
    const laid = Fn(([v]: any[]) => v.yxz.add(v.x)).setLayout({ name: "bend", type: "vec3", inputs: [{ name, type: "vec3" }] });
    for (const bend of [written, local, laid]) {
      const { hybridSurface, vertex } = compile({ colorNode: bend(positionLocal), positionNode: bend(positionLocal) });
      assert.ok(hybridSurface && vertex, name);
    }
  }
});
