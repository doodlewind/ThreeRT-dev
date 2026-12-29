// Programs that do not compile. The shaders of a view hold those of all its materials, so each one must be found and left out.
import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { uv, vec3 } from "three/tsl";
import { Kernels, Shader } from "../src/hybrid/graph/shader.ts";
import { SurfacePrograms } from "../src/hybrid/tables/materials/programs.ts";
import { BounceMaterials } from "../src/hybrid/tables/bounce.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { compileNodeMaterial } from "../src/tsl.ts";

const basic = new T.MeshBasicNodeMaterial();
basic.colorNode = vec3(uv(), 0);
const compiled = compileNodeMaterial(basic, { hybrid: { extraResources: true } });

function table(count: number) {
  const programs = new SurfacePrograms();
  const frame = () => {
    programs.begin();
    for (let i = 0; i < count; i++) if (!programs.refused.has("p" + i)) programs.use({ ...compiled, name: "p" + i });
    return programs.finish();
  };
  return { programs, frame, names: () => Array.from(programs.programs, fn => fn.name), key: frame() };
}

test("all programs to blame are found in one go, and every other one keeps its case", t => {
  const logged = t.mock.method(console, "error", () => {});
  const { programs, names, frame, key } = table(40), bad = ["p0", "p17", "p18", "p39"];
  const slots = new Map(Array.from(programs.programs, fn => [fn.name, fn.slot]));
  let tries = 0;
  assert.ok(programs.refuse(() => { tries++; return names().find(name => bad.includes(name)) ?? null; }));
  assert.deepEqual([...programs.refused], bad.map(name => [name, name]));
  assert.equal(logged.mock.callCount(), bad.length);
  assert.ok(tries <= 2 + bad.length * 7, `${tries} tries`);
  assert.equal(names().length, 36);
  assert.notEqual(frame(), key);
  for (const { name, slot } of programs.programs) assert.equal(slot, slots.get(name));
  // What prepares a view and what draws it know the same.
  assert.equal(new SurfacePrograms(programs).refused, programs.refused);
});

test("of two programs that do not go together the first one stays, and without a culprit all of them do", t => {
  t.mock.method(console, "error", () => {});
  const { programs, names, frame, key } = table(9);
  for (const error of ["the view itself", null]) assert.equal(programs.refuse(() => error), false);
  assert.equal(frame(), key);
  assert.ok(programs.refuse(() => names().includes("p2") && names().includes("p6") ? "twice" : null));
  assert.deepEqual([...programs.refused.keys()], ["p6"]);
});

test("a kernel that does not compile is written and tried only once", t => {
  const logged = t.mock.method(console, "error", () => {});
  const tried: string[] = [];
  const device = { createShaderModule: ({ code }: GPUShaderModuleDescriptor) => { tried.push(code); return {}; } } as unknown as GPUDevice;
  const kernels = new Kernels(make => { make(); return tried.at(-1)!.includes("missing") ? "missing" : null; });
  const text = (body: string) => () => new Shader("test", `@compute @workgroup_size(1) fn main() { ${body} }`);
  for (let i = 0; i < 2; i++) assert.equal(kernels.make("bad", text("missing"), device), undefined);
  assert.equal(kernels.make("good", text(""), device), kernels.make("good", () => assert.fail("written again"), device));
  assert.equal(tried.length, 2);
  assert.equal(logged.mock.callCount(), 1);
});

test("without its nodes an unlit material is black at a hit, a lit one has its fields and a cutout is no solid sheet", () => {
  const hits = new BounceMaterials({ shadowMap: {} } as T.WebGPURenderer, { limits: { maxTextureArrayLayers: 256 } } as GPUDevice, () => assert.fail("unexpected upload"));
  const begin = () => hits.begin(new T.Scene(), new T.PerspectiveCamera(), ViewParams.create(), 0);
  const geometry = new T.PlaneGeometry(), color = vec3(uv(), 0.5);
  const unlit = Object.assign(new T.MeshBasicNodeMaterial(), { colorNode: color });
  const lit = Object.assign(new T.MeshStandardNodeMaterial({ color: 0x0000ff, emissive: 0x00ff00 }), { colorNode: color });
  const cutout = Object.assign(new T.MeshBasicNodeMaterial({ alphaTest: 0.5 }), { opacityNode: uv().x });
  const look = (m: T.Material) => {
    const { info } = hits.reserve(m, geometry, new T.Mesh(geometry, m));
    return { fn: info.fn, color: [...info.values.slice(0, 3)], light: [...info.values.slice(4, 7)] };
  };
  begin();
  assert.equal(hits.alphaIssue(cutout, geometry), undefined);
  for (const m of [unlit, lit, cutout]) hits.functions.refused.set(look(m).fn!.name, "missing");
  begin();
  assert.deepEqual(look(unlit).light, [0, 0, 0]);
  assert.deepEqual(look(lit), { fn: undefined, color: [0, 0, 1], light: [0, 1, 0] });
  assert.equal(hits.alphaIssue(cutout, geometry), "custom-alpha");
});
