// Builds an app for the VideoCore IV backend into out/console-vc4, or into
// out/console-vc4-<name> for one that is not app/hud.tsx:
//   bun console/vc4/tools/build.ts [app.ts | app.tsx] [--demos=6] [--trials=300]
// A .tsx is a HUD of components over the scenes of the main.ts beside it, which it
// imports as ./main.js; PocketJS compiles it in the checkout of threert-vc4.
// 1. bundles the script and unpacks its assets, 2. runs it for some frames with
// `vc4rt record`, which lists the programs it draws with and cooks its textures,
// 3. compiles those programs from TSL to QPU code, one process each.
// THREERT_VC4 is a checkout of threert-vc4, beside this repository by default.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import ts from "typescript";

const HERE = resolve(import.meta.dir, ".."), ROOT = resolve(HERE, "../..");
const VC4 = resolve(process.env.THREERT_VC4 ?? [join(ROOT, "../threert-vc4"), join(ROOT, "../../threert-vc4")].find((d) => existsSync(join(d, "compiler/src/tsl.ts"))) ?? "../threert-vc4");
const app = resolve(process.argv.slice(2).find((a) => !a.startsWith("--")) ?? join(HERE, "app/hud.tsx"));
const parts = extname(app) === ".tsx", OUT = join(ROOT, app === join(HERE, "app/hud.tsx") ? "out/console-vc4" : `out/console-vc4-${basename(app, extname(app))}`), CACHE = join(ROOT, "out/console-vc4-programs");
const COMPILER = join(VC4, "compiler/src");
const { bundle, compileMaterial } = await import(join(COMPILER, "material.ts"));
const { adopt, material } = await import(join(COMPILER, "tsl.ts"));
const option = (name: string) => process.argv.find((a) => a.startsWith(`--${name}`))?.split("=")[1] ?? (process.argv.includes(`--${name}`) ? "" : undefined);

/** Schedules the compiler tries per program; fewer build faster. */
const trials = Number(option("trials") ?? 300);
/** A worker of `programs`: one name in, one compiled program out. */
const one = option("program");
if (one !== undefined) {
  const { digestIn, nodes } = await import("../materials.ts");
  // The checkout of threert-vc4 has a copy of three as well; these nodes come
  // from the one of this repository.
  adopt(await import("three/tsl"));
  const digest = digestIn(one), own = digest && JSON.parse(readFileSync(join(OUT, `nodes/${digest}.json`), "utf8"));
  await Bun.write(option("to")!, JSON.stringify(compileMaterial(material(nodes(one, own)), { trials })));
  process.exit(0);
}

/** The bytes of an 8-bit PNG without interlacing. */
function png(file: Buffer): Uint8Array {
  const width = file.readUInt32BE(16), height = file.readUInt32BE(20), channels = { 0: 1, 2: 3, 6: 4 }[file[25]!];
  if (file[24] !== 8 || file[28] !== 0 || !channels) throw new Error("only 8-bit grey, rgb and rgba PNGs");
  const parts: Buffer[] = [];
  for (let at = 8; at < file.length; ) {
    const size = file.readUInt32BE(at);
    if (file.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(file.subarray(at + 8, at + 8 + size));
    at += 12 + size;
  }
  const raw = inflateSync(Buffer.concat(parts)), row = width * channels, out = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (row + 1)]!, from = y * (row + 1) + 1, to = y * row;
    for (let x = 0; x < row; x++) {
      const a = x >= channels ? out[to + x - channels]! : 0, b = y ? out[to + x - row]! : 0, c = x >= channels && y ? out[to + x - row - channels]! : 0;
      const p = a + b - c, [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      out[to + x] = raw[from + x]! + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]!;
    }
  }
  return out;
}

const run = async (command: string[], cwd = ROOT): Promise<void> => {
  const p = Bun.spawn(command, { cwd, stdout: "inherit", stderr: "inherit" });
  if (await p.exited) throw new Error(command.join(" "));
};

mkdirSync(join(OUT, "assets"), { recursive: true });
mkdirSync(CACHE, { recursive: true });
const built = await Bun.build({
  entrypoints: [parts ? join(dirname(app), "main.ts") : app], target: "browser", format: parts ? "esm" : "iife", minify: { syntax: true, whitespace: true },
  plugins: [{
    name: "showcase",
    setup(b) {
      b.onResolve({ filter: /^@pocketjs\/framework\/pak$/ }, () => ({ path: join(HERE, "app/assets.ts") }));
      // `NodeMaterials` lowers nodes with the compiler's front end, which has to
      // take them from the copy of three that made them.
      b.onResolve({ filter: /^threert-vc4\/tsl$/ }, () => ({ path: join(COMPILER, "tsl.ts") }));
      b.onResolve({ filter: /^three(\/|$)/ }, (a) => ({ path: Bun.resolveSync(a.path, HERE) }));
      b.onResolve({ filter: /^\.\/textures\.ts$/ }, (a) => (a.importer.endsWith("showcase/demos.ts") ? { path: join(HERE, "app/textures.ts") } : undefined));
    },
  }],
});
if (!built.success) throw new AggregateError(built.logs);
if (parts) {
  const { compile } = await import(join(VC4, "tools/app.ts")), name = basename(OUT), work = join(VC4, "out/apps", name);
  mkdirSync(work, { recursive: true });
  copyFileSync(app, join(work, "app.tsx"));
  await Bun.write(join(work, "main.js"), built.outputs[0]!);
  // The compiler checks types, and finds those of the scenes by what main.ts writes on its exports.
  const scenes = join(dirname(app), "main.ts"), types = ts.transpileDeclaration(readFileSync(scenes, "utf8"), { fileName: scenes, reportDiagnostics: true });
  if (types.diagnostics?.length) throw new Error(ts.flattenDiagnosticMessageText(types.diagnostics[0]!.messageText, "\n"));
  await Bun.write(join(work, "main.d.ts"), types.outputText);
  await Bun.write(join(work, "pocket.host.config.ts"), `import { defineHostConfig } from "@pocketjs/framework/host-config";
export default defineHostConfig({
  hosts: ["../../../pocket.host.json"],
  app: {
    id: "dev.threert.${name}", title: "ThreeRT", version: "1.0.0", entry: "app.tsx", output: "main", framework: "solid",
    viewport: { fixed: { logical: [[640, 360]], presentation: "native" } }, tickHz: 30, features: ["input.touch", "text.glyphs.baked"],
  },
});
`);
  await compile(join(work, "pocket.host.config.ts"), "main", OUT, ROOT);
} else {
  await Bun.write(join(OUT, "main.js"), built.outputs[0]!);
  rmSync(join(OUT, "main.pak"), { force: true });
}
const assets = join(ROOT, "console/showcase/assets");
await Promise.all(readdirSync(assets).map(async (name) => {
  const to = join(OUT, "assets", basename(name).replace(/\.(png|bin)$/, ""));
  if (existsSync(to)) return;
  const bytes = readFileSync(join(assets, name));
  await Bun.write(to, name.endsWith(".png") ? png(bytes) : bytes);
}));

rmSync(join(OUT, "nodes"), { recursive: true, force: true });
await run(["cargo", "build", "--release", "--quiet"], VC4);
await run([join(VC4, "target/release/vc4rt"), "record", OUT, option("demos") ?? "6"]);

const names = readFileSync(join(OUT, "programs.txt"), "utf8").trim().split("\n");
const version = createHash("sha256").update(`${trials}`);
for (const file of [join(HERE, "materials.ts"), join(HERE, "layout.ts"), ...readdirSync(COMPILER).sort().map((f) => join(COMPILER, f))]) version.update(readFileSync(file));
const key = version.digest("hex").slice(0, 16);
const files = names.map((name) => join(CACHE, `${name.replaceAll(" ", "_")}.${key}.json`));
const waiting = names.map((name, n) => ({ name, file: files[n]! })).filter(({ file }) => !existsSync(file));
const start = performance.now(), made = waiting.length;
await Promise.all(Array.from({ length: Math.max(2, navigator.hardwareConcurrency >> 1) }, async () => {
  for (let job = waiting.shift(); job; job = waiting.shift()) await run([process.execPath, import.meta.path, app, `--program=${job.name}`, `--to=${job.file}`, `--trials=${trials}`]);
}));
const programs = files.map((file) => JSON.parse(readFileSync(file, "utf8")));
await Bun.write(join(OUT, "programs.qpu"), bundle(programs));
for (const p of programs) console.log(`${p.name.padEnd(52)} fragment ${String(p.fs.length).padStart(3)} (${p.fs.estimate} cycles, ${p.fs.threaded ? 2 : 1} threads, ${p.fs.varyings.length} varyings)  vertex ${p.vs.length}  coordinate ${p.cs.length}`);
console.log(`${made} of ${names.length} programs compiled in ${((performance.now() - start) / 1000).toFixed(1)} s; ${dirname(OUT) && OUT}`);
