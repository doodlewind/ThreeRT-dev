// The game's own script and its HUD, for a device that runs both in one engine beside the compiled player (apart.ts):
//
//   node console/still/app/script.ts <app.json> <pocket.host.json> <out>
//
// <out> gets game.js, and hud.js and hud.pak that go with it. An app that has no HUD needs none of this: its script is compiled
// with the player (library.py --play).
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { compileHud, shareSource } from "../../../cli/src/hud.ts";
import { bundle } from "../../state/bundle.ts";

const [path, host, to] = process.argv.slice(2);
if (!to) throw new Error("script.ts <app.json> <pocket.host.json> <out>");
const { play, hud } = JSON.parse(readFileSync(path!, "utf8")) as { play?: string; hud?: string }, out = resolve(to);
if (!play || !hud) throw new Error("this app has no HUD: its script is compiled with the player");
const HERE = import.meta.dirname, ROOT = resolve(HERE, "../../.."), work = join(ROOT, "out/hud", `still-${basename(dirname(resolve(path!)))}`);
const made = await compileHud({ game: play, hud, host: host!, packages: ROOT, work });
// The HUD finds the game's modules as they are once the game is there.
const entry = join(work, "entry.ts");
writeFileSync(entry, `${shareSource(made.shared)}import { serve } from ${JSON.stringify(join(HERE, "apart.ts"))};\nimport play from ${JSON.stringify(play)};\nserve(play);\n`);
const { code, modules } = await bundle(entry, { format: "iife", host: [], made: { "node:wasi": `export * from ${JSON.stringify(join(HERE, "realm.ts"))};` } });
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "game.js"), code);
copyFileSync(made.script, join(out, "hud.js"));
copyFileSync(made.pak, join(out, "hud.pak"));
console.log(`game.js ${(code.length / 1024).toFixed(0)} KB of ${modules.length} modules, hud.js ${(readFileSync(made.script).length / 1024).toFixed(0)} KB, ${made.shared.length} modules in common`);
