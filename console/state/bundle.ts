// A game's own modules as one script, for a console without a browser:
//
//   node console/state/bundle.ts <entry.ts> <out.js> [--state <state.ts>] [--rust <state.rs>] [--of <name>] [--iife]
//
// The entry imports what it needs of the game and calls the console. Nothing is stood in for: a module that wants three.js,
// a page or a package has no place in it, and the error says who asked. A game that keeps what happens apart from how it is
// shown needs nothing for that (docs/SIMULATION.md).
//
// `state.ts` has the game's state as its default export, as it is before the first frame. The entry then finds
// `threert:state`, which writes such a state as a row of numbers, and `--rust` writes the structs that read it. What never
// changes, such as the names of places, is not in the row: `state.ts` may export it as `facts`, and Rust has it as constants.
import { build, type Plugin } from "esbuild";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { constants, layout, rust, script, type Layout } from "./layout.ts";

export interface BundleOptions {
  /** What `threert:state` is made for. */
  state?: Layout | undefined;
  /** "esm" for tsn; "iife" for an engine that evaluates it. */
  format?: "esm" | "iife";
  /** Modules that the console itself has. */
  host?: string[];
  /** Modules made for this script, by name. */
  made?: Record<string, string>;
  /** Lines before the script. */
  banner?: string;
}
export interface Bundle { code: string; modules: string[] }

const PLAY = join(import.meta.dirname, "../../packages/three/src/prepare/play.ts");

export async function bundle(entry: string, { state, format = "esm", host = ["node:wasi"], made = {}, banner = "" }: BundleOptions = {}): Promise<Bundle> {
  const own: Record<string, string> = { ...made, ...(state ? { "threert:state": script(state) } : {}) };
  const alone: Plugin = {
    name: "alone",
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, ({ path, importer, kind }) => {
        if (kind === "entry-point") return;
        if (host.includes(path)) return { path, external: true };
        if (path in own) return { path, namespace: "made" };
        // What a script says to whoever draws it has nothing that draws in it.
        if (path === "@threert/three/play") return { path: PLAY };
        const by = relative(process.cwd(), importer);
        if (path === "threert:state") return { errors: [{ text: `${by} writes a state, and nobody said which: --state` }] };
        return { errors: [{ text: `${by} imports ${path}. A console's script has only the game's own modules: keep what draws apart from what happens` }] };
      });
      b.onLoad({ filter: /.*/, namespace: "made" }, ({ path }) => ({ contents: own[path]!, loader: "ts", resolveDir: dirname(resolve(entry)) }));
    },
  };
  const { outputFiles, metafile } = await build({
    entryPoints: [entry], bundle: true, write: false, metafile: true, format, target: "es2022", platform: "neutral", treeShaking: true, legalComments: "none", charset: "utf8", logLevel: "silent", plugins: [alone], banner: { js: banner },
  }).catch((e: { errors?: { text: string }[] }) => { throw new Error(e.errors?.map(m => m.text).join("\n") ?? String(e)); });
  const [out] = Object.values(metafile.outputs);
  return { code: outputFiles[0]!.text, modules: Object.entries(out!.inputs).filter(([, { bytesInOutput }]) => bytesInOutput).map(([path]) => path) };
}
/** The layout of the state that a module exports. */
export async function layoutOf(path: string): Promise<Layout> {
  const { default: state } = await import(pathToFileURL(resolve(path)).href) as { default?: unknown };
  if (state === undefined) throw new Error(`${path} has no default export: the state before the first frame`);
  return layout(state);
}
/** The constants of the `facts` that it exports as well, if it does. */
export async function factsOf(path: string): Promise<string> {
  const { facts } = await import(pathToFileURL(resolve(path)).href) as { facts?: Record<string, unknown> };
  return facts ? constants(facts) : "";
}
/** Writes a file, unless it says so already: a build that goes by its age then has nothing to do. */
export function put(path: string, text: string) {
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, text);
}

if (import.meta.main) {
  const { values: { state, rust: structs, of, iife }, positionals: [entry, out] } = parseArgs({ allowPositionals: true, options: { state: { type: "string" }, rust: { type: "string" }, of: { type: "string" }, iife: { type: "boolean" } } });
  if (!entry || !out || (structs && !state)) throw new Error("bundle.ts <entry.ts> <out.js> [--state <state.ts>] [--rust <state.rs>] [--of <name>] [--iife]");
  const made = state ? await layoutOf(state) : undefined, { code, modules } = await bundle(entry, { state: made, format: iife ? "iife" : "esm" });
  put(out, code);
  if (structs) put(structs, rust(made!, of ?? "the game") + await factsOf(state!));
  console.log(`${basename(out)}: ${(code.length / 1024).toFixed(0)} KB of ${modules.length} modules${made ? `, a state of ${made.length} numbers (${made.digest.toString(16)})` : ""}`);
}
