// Compiles materials.ts for a console, with the compiler of a threert-vc4 checkout (THREERT_VC4, beside this repository by
// default):
//
//   bun console/still/app/programs.ts layouts <light> <layouts.json> [rsx]   how the packers write a vertex, for a console that has
//                                                                        the sun in every pixel
//   bun console/still/app/programs.ts rsx <light> <folder>               Cg for the PS3's shaders.py, and programs.json
//   bun console/still/app/programs.ts sgx <light> <programs.json>        Cg for the Vita's own compiler
//   bun console/still/app/programs.ts qpu <light> <programs.qpu>         code for VideoCore IV
//
// <light> is what a vertex knows of it: the app.json that declare.ts wrote, or just how many moments.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { BODIES, bodies, hud, layouts, LETTERS, letters, materials, MIRRORED, SHADOW, softened, type Lit } from "./materials.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const VC4 = resolve(process.env.THREERT_VC4 ?? [join(ROOT, "../threert-vc4"), join(ROOT, "../../threert-vc4")].find((d) => existsSync(join(d, "compiler/src/tsl.ts"))) ?? "../threert-vc4");
/** For the QPUs a search finds the order of a program's instructions: TRIALS of it, each program in a process of its own, which gets
 *  the name of that alone. */
const [target, light = "", out, only] = process.argv.slice(2);
if (!out) throw new Error("programs.ts <layouts | rsx | sgx | qpu> <app.json, or how many moments> <out>");
const app = (Number(light) ? { light: { moments: Number(light) } } : JSON.parse(readFileSync(light, "utf8"))) as { light: Lit }, lit = app.light;

if (target === "layouts") writeFileSync(out, JSON.stringify({ ...layouts(lit, only === "rsx"), ...BODIES, letters: LETTERS }, null, 1));
else {
  const { adopt, material } = await import(join(VC4, "compiler/src/tsl.ts"));
  // These nodes come from this repository's copy of three.
  adopt(await import("three/tsl"));
  // The PS3's renderer has a program of its own for words, and one for all hours: its RSX has eight units for vertices. The Pi has a
  // touch screen and no pad: there it is the app's HUD, and the statistics.
  const all = [...materials(lit, { short: target !== "rsx", wide: target !== "qpu", fine: target === "rsx" }), ...bodies(lit, target === "rsx"), ...softened(), ...(target === "rsx" ? [] : [target === "sgx" ? letters() : hud()])];
  // On the Pi a program writes the depth itself, and one that blends leaves it. That reads what is there: of the picture's four
  // samples, or as `.one` in a picture that has one.
  const made = (target === "qpu" ? all.flatMap((m) => {
    const it = { ...m, depth: !m.blend && m.depth !== false }, one = { ...it, samples: 1 as const };
    return m.blend && (m.perspective || m.clip) ? [it, { ...one, name: `${m.name}.one` }] : [one];
  }) : all).map((m) => material(m));
  if (target === "rsx") {
    const { compileRsx } = await import(join(VC4, "compiler/src/cg.ts"));
    mkdirSync(out, { recursive: true });
    const SHEETS = new Set(softened().map((m) => m.name)), programs = made.map((m) => {
      const name = m.name.split(".")[0]!, shadow = m.name.endsWith(SHADOW) || name === "shade";
      return compileRsx(m, SHEETS.has(name) ? "sheet" : name === "sky" ? "sky" : shadow ? "shadow" : name in BODIES ? "node" : "part", m.name.endsWith(MIRRORED));
    });
    for (const p of programs) for (const [kind, text] of [["v", p.vertex], ["f", p.fragment]] as const) if (text) writeFileSync(join(out, `${p.name}.${kind}.cg`), text);
    writeFileSync(join(out, "programs.json"), JSON.stringify(programs.map(({ vertex, fragment, ...rest }) => rest), null, 1));
    for (const p of programs) console.log(`${p.name.padEnd(12)} ${p.stride} bytes a vertex, ${p.cost.vertex} and ${p.cost.fragment} operations, ${p.params.join(" ")}`);
  } else if (target === "sgx") {
    const { compileCg } = await import(join(VC4, "compiler/src/cg.ts"));
    writeFileSync(out, JSON.stringify(made.map((m) => compileCg(m))));
  } else if (target === "qpu") {
    const { bundle, compileMaterial } = await import(join(VC4, "compiler/src/material.ts"));
    if (only) {
      writeFileSync(out, JSON.stringify(compileMaterial(made.find(({ name }) => name === only), { trials: Number(process.env.TRIALS ?? 1000) })));
      process.exit(0);
    }
    const waiting = made.map(({ name }) => name), at = new Map(waiting.map((name) => [name, `${out}.${name}.json`]));
    await Promise.all(Array.from({ length: Math.max(1, cpus().length - 2) }, async () => {
      for (let name = waiting.shift(); name; name = waiting.shift()) {
        const code = await new Promise((done) => spawn(process.execPath, [import.meta.filename, target, light, at.get(name)!, name!], { stdio: "inherit" }).on("exit", done));
        if (code) throw new Error(`${name} does not compile`);
      }
    }));
    const programs = [...at.values()].map((file) => JSON.parse(readFileSync(file, "utf8")));
    for (const file of at.values()) rmSync(file);
    writeFileSync(out, bundle(programs));
    for (const p of programs) console.log(`${p.name.padEnd(12)} fragment ${p.fs.length} (${p.fs.estimate} cycles, ${p.fs.threaded ? 2 : 1} threads, ${p.fs.varyings.length} varyings), vertex ${p.vs.length}, coordinate ${p.cs.length}`);
  } else throw new Error(`no console ${target}`);
}
