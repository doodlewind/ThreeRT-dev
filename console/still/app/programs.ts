// Compiles materials.ts for a console, with the compiler of a threert-vc4 checkout (THREERT_VC4, beside this repository by
// default):
//
//   bun console/still/app/programs.ts layouts <light> <layouts.json>     how the packers write a vertex
//   bun console/still/app/programs.ts rsx <light> <folder>               Cg for the PS3's shaders.py, and programs.json
//   bun console/still/app/programs.ts sgx <light> <programs.json>        Cg for the Vita's own compiler
//   bun console/still/app/programs.ts qpu <light> <programs.qpu>         code for VideoCore IV
//
// <light> is what a vertex knows of it: the app.json that declare.ts wrote, or just how many moments.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BODIES, bodies, hud, layouts, LETTERS, letters, materials, MIRRORED, SHADOW, type Lit } from "./materials.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const VC4 = resolve(process.env.THREERT_VC4 ?? [join(ROOT, "../threert-vc4"), join(ROOT, "../../threert-vc4")].find((d) => existsSync(join(d, "compiler/src/tsl.ts"))) ?? "../threert-vc4");
const [target, light = "", out] = process.argv.slice(2);
if (!out) throw new Error("programs.ts <layouts | rsx | sgx | qpu> <app.json, or how many moments> <out>");
const app = (Number(light) ? { light: { moments: Number(light) } } : JSON.parse(readFileSync(light, "utf8"))) as { light: Lit; hud?: string }, lit = app.light;

if (target === "layouts") writeFileSync(out, JSON.stringify({ ...layouts(lit), ...BODIES, letters: LETTERS }, null, 1));
else {
  const { adopt, material } = await import(join(VC4, "compiler/src/tsl.ts"));
  // These nodes come from this repository's copy of three.
  adopt(await import("three/tsl"));
  // The PS3's renderer has a program of its own for words. The Pi has no pad but a touch screen, and there the app's HUD.
  const all = [...materials(lit), ...bodies(lit), ...(target === "sgx" ? [letters()] : target === "qpu" && app.hud ? [hud()] : [])];
  // On the Pi a program writes the depth itself, and one that blends leaves it. That reads what is there: of the picture's four
  // samples, or as `.one` in a picture that has one.
  const made = (target === "qpu" ? all.flatMap((m) => {
    const it = { ...m, depth: !m.blend && m.depth !== false }, one = { ...it, samples: 1 as const };
    return m.blend && (m.perspective || m.clip) ? [it, { ...one, name: `${m.name}.one` }] : [one];
  }) : all).map((m) => material(m));
  if (target === "rsx") {
    const { compileRsx } = await import(join(VC4, "compiler/src/cg.ts"));
    mkdirSync(out, { recursive: true });
    const programs = made.map((m) => {
      const name = m.name.split(".")[0]!, shadow = m.name.endsWith(SHADOW) || name === "shade";
      return compileRsx(m, name === "sky" ? "sky" : shadow ? "shadow" : name in BODIES ? "node" : "part", m.name.endsWith(MIRRORED));
    });
    for (const p of programs) for (const [kind, text] of [["v", p.vertex], ["f", p.fragment]] as const) writeFileSync(join(out, `${p.name}.${kind}.cg`), text);
    writeFileSync(join(out, "programs.json"), JSON.stringify(programs.map(({ vertex, fragment, ...rest }) => rest), null, 1));
    for (const p of programs) console.log(`${p.name.padEnd(12)} ${p.stride} bytes a vertex, ${p.cost.vertex} and ${p.cost.fragment} operations, ${p.params.join(" ")}`);
  } else if (target === "sgx") {
    const { compileCg } = await import(join(VC4, "compiler/src/cg.ts"));
    writeFileSync(out, JSON.stringify(made.map((m) => compileCg(m))));
  } else if (target === "qpu") {
    const { bundle, compileMaterial } = await import(join(VC4, "compiler/src/material.ts"));
    const programs = made.map((m) => compileMaterial(m, { trials: Number(process.env.TRIALS ?? 300) }));
    writeFileSync(out, bundle(programs));
    for (const p of programs) console.log(`${p.name.padEnd(12)} fragment ${p.fs.length} (${p.fs.estimate} cycles, ${p.fs.threaded ? 2 : 1} threads, ${p.fs.varyings.length} varyings), vertex ${p.vs.length}, coordinate ${p.cs.length}`);
  } else throw new Error(`no console ${target}`);
}
