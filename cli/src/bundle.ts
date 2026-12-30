// Turns a game project into what the shells load: one classic script plus the
// project's files, staged as
//
//   game.js       the entry and everything it imports, as one IIFE
//   app.json      the validated manifest fields the shells read at launch
//   threert-app/  the app icon and the splash image, when the manifest names them
//   <assets>/     the manifest's asset folder, copied under the same path
//   _imports/     files the code imports directly (import url from "./x.png")
//
// The shells serve that folder at https://app.threert.local/, so a game reads
// its files with relative URLs exactly as it would on a web server.
//
// three.js is not bundled. The runtime already carries r188 (THREE, TSL and the
// native WebGPURenderer), so imports of three, three/webgpu and three/tsl read
// those globals. Addons (three/addons/..., three/examples/jsm/...) are bundled
// from this repository's own three package, the same release as the runtime.
import { build, context, type Plugin, type BuildOptions, type BuildContext } from "esbuild";
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { rendererRequirements } from "../../android/catalog/manifest.ts";
import { rendererEntry } from "../../tools/renderer-entry.ts";
import { APP_ICON, APP_SPLASH, scriptEntry, stagedApp, type AppManifest } from "./manifest.ts";

export const REPO = resolve(import.meta.dirname, "../..");
/** The single script the shells evaluate. Android reads assets of up to 24 MiB. */
export const MAX_SCRIPT = 16 << 20;
const GLOBALS: Record<string, string> = { "three": "THREE", "three/webgpu": "THREE", "three/tsl": "TSL" };
export const FILES = [".png", ".jpg", ".jpeg", ".webp", ".ktx2", ".glb", ".gltf", ".bin", ".hdr", ".mp3", ".ogg", ".wav", ".m4a", ".json5", ".txt", ".woff2", ".ttf"];

/** Maps three.js imports onto the runtime's globals and its own addons. */
export function threeGlobals({ allowHostSources = false }: { allowHostSources?: boolean } = {}): Plugin {
  const repoThree = createRequire(join(REPO, "package.json"));
  return {
    name: "threert-three",
    setup(b) {
      b.onResolve({ filter: /^three(\/.*)?$/ }, args => {
        const global = GLOBALS[args.path];
        if (global) return { path: global, namespace: "threert-global" };
        // The catalog player's own geometry utilities import private Three.js modules.
        if (allowHostSources && args.path.startsWith("three/src/")) return;
        const addon = /^three\/(?:addons|examples\/jsm)\/(.+)$/.exec(args.path);
        if (!addon) return { errors: [{ text: `Import three.js as "three", "three/webgpu", "three/tsl" or "three/addons/…", not "${args.path}". The runtime provides three.js r188.` }] };
        try {
          const file = addon[1].endsWith(".js") ? addon[1] : addon[1] + ".js";
          return { path: repoThree.resolve(`three/examples/jsm/${file}`) };
        } catch {
          return { errors: [{ text: `three.js r188 has no addon ${addon[1]}` }] };
        }
      });
      b.onLoad({ filter: /.*/, namespace: "threert-global" }, args => ({
        contents: `if (!globalThis.${args.path}) throw new Error("This game needs the ThreeRT runtime: globalThis.${args.path} is missing");\nmodule.exports = globalThis.${args.path};`,
        loader: "js",
      }));
    },
  };
}

export interface BundleOptions {
  /** Minified. */
  release?: boolean;
  /** Where to stage; default <project>/.threert/bundle. */
  out?: string;
}

function options(root: string, m: AppManifest, out: string, release: boolean, plugins: Plugin[] = []): BuildOptions {
  const renderer = rendererRequirements(m);
  const entry = scriptEntry(root, m);
  return {
    // Link guarded games as modules so the deferred import can await the
    // game's top-level initialization. Both shells evaluate a classic script.
    ...(renderer ? {
      stdin: { contents: rendererEntry(entry, renderer, "raster"), resolveDir: root },
      format: "esm",
      banner: { js: "(() => {" },
      footer: { js: "})();" },
    } : { entryPoints: [entry], format: "iife" }),
    outfile: join(out, "game.js"),
    bundle: true,
    platform: "browser",
    target: "es2022",
    minify: release,
    legalComments: release ? "none" : "inline",
    logLevel: "silent",
    loader: Object.fromEntries(FILES.map(ext => [ext, "file"])),
    assetNames: "_imports/[name]-[hash]",
    // (One script has no address but the page's. three.js's loaders for DRACO and KTX2 ask for it when they are imported.)
    define: { "process.env.NODE_ENV": release ? '"production"' : '"development"', "__THREERT__": "true", "import.meta.url": "location.href",
      ...(renderer && { "import.meta": "{}" }) },
    plugins: [threeGlobals(), ...plugins],
    absWorkingDir: root,
  };
}

function stageManifest(m: AppManifest, out: string) {
  const app = stagedApp(m, readFileSync(join(out, "game.js")));
  writeFileSync(join(out, "app.json"), JSON.stringify(app, null, 2) + "\n");
}

function stageStatic(root: string, m: AppManifest, out: string) {
  stageIdentity(root, m, out);
  if (m.assets) cpSync(resolve(root, m.assets), join(out, m.assets), { recursive: true, filter: src => !src.split(/[\\/]/).pop()!.startsWith(".") });
}

/** What a shell needs to know of the app itself: app.json, the icon and the splash image. */
export function stageIdentity(root: string, m: AppManifest, out: string) {
  if (existsSync(join(out, "app.json"))) throw new Error("The game has an app.json, and so has every app at the same place. Rename the game's");
  stageManifest(m, out);
  const pictures = [[m.icon, APP_ICON], [typeof m.splash === "object" ? m.splash.image : undefined, APP_SPLASH]] as const;
  for (const [from, to] of pictures) {
    if (!from) continue;
    mkdirSync(dirname(join(out, to)), { recursive: true });
    copyFileSync(resolve(root, from), join(out, to));
  }
}

function checkSize(out: string) {
  const size = statSync(join(out, "game.js")).size;
  if (size > MAX_SCRIPT) throw new Error(`game.js is ${(size / 1048576).toFixed(1)} MiB; the shells load scripts up to ${MAX_SCRIPT >> 20} MiB. Move data into the assets folder and fetch it.`);
  return size;
}

/** Bundles the project once and stages it. Returns the staging folder. */
export async function bundle(root: string, m: AppManifest, opts: BundleOptions = {}) {
  // esbuild resolves paths from the project. Resolve --out at the CLI's cwd
  // first so the script and its digest always land in the same folder.
  const out = resolve(opts.out ?? join(root, ".threert", "bundle"));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  try {
    await build(options(root, m, out, !!opts.release));
  } catch (e) {
    throw new Error(formatErrors(e));
  }
  stageStatic(root, m, out);
  return { out, size: checkSize(out), files: count(out) };
}

/** Rebuilds on every change to the code (and calls back), for the dev server. */
export async function watch(root: string, m: AppManifest, out: string, changed: (error?: string) => void): Promise<BuildContext> {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const report: Plugin = {
    name: "threert-report",
    setup(b) {
      b.onEnd(result => {
        if (result.errors.length) return changed(formatErrors({ errors: result.errors }));
        try { stageManifest(m, out); checkSize(out); changed(); }
        catch (e) { changed((e as Error).message); }
      });
    },
  };
  const ctx = await context(options(root, m, out, false, [report]));
  await ctx.watch();
  return ctx;
}

function count(dir: string): number {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) n += entry.isDirectory() ? count(join(dir, entry.name)) : 1;
  return n;
}

export function formatErrors(e: unknown): string {
  const errors = (e as { errors?: { text: string; location?: { file: string; line: number; column: number } | null }[] }).errors;
  if (!errors?.length) return String((e as Error)?.message ?? e);
  return errors.map(x => x.location ? `${x.location.file}:${x.location.line}:${x.location.column}: ${x.text}` : x.text).join("\n");
}

