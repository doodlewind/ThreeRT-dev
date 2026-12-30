// threert package: what the desktop clients (ThreeRT for macOS and Windows)
// download to play a project from GitHub (docs/PROJECTS.md).
//
//   index.html    the page's markup and styles (threert.json html, or an empty page)
//   game.js       the entry and everything it imports, as one ES module: three.js
//                 comes from the client (THREE, TSL; for renderer "hybrid" with
//                 ThreeRT's ray tracing), top-level await works
//   game.css      the styles that the code imports, where it does. The page links them.
//   <assets>/     the asset folder, under the same path from the site root
//   files.json    every file above with its size and SHA-256, and the page's
//                 module plan; the clients check each file against it
//
// Publish the folder anywhere on https (one origin) and name it in threert.json
// "package". The folder is the site root to the page: "/scene/a.bin" in the
// game reads <package>/scene/a.bin, as on a web server whose root is threert.json
// "root" (default: the project).
import { build, context, type BuildContext, type BuildOptions, type BuildResult, type Plugin } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { formatErrors, REPO, threeGlobals } from "./bundle.ts";
import { projectControls, rendererRequirements } from "../../android/catalog/manifest.ts";
import { packageHybrid } from "../../android/catalog/hybrid-package.ts";
import { rendererCheck } from "../../tools/renderer-entry.ts";
import { projectInput, scriptEntry, type AppManifest } from "./manifest.ts";

const FILES = [".png", ".jpg", ".jpeg", ".webp", ".ktx2", ".glb", ".gltf", ".bin", ".hdr", ".mp3", ".ogg", ".wav", ".m4a", ".txt", ".woff2", ".ttf"];
/** The page reads one script of up to this size. */
const MAX_SCRIPT = 32 << 20;

export interface PackageOptions {
  out?: string; release?: boolean;
  /** Files of the asset folder to leave out, by their path in the project; `*` stands for any part of a name. */
  exclude?: string[];
}

/** The page of a project that has none. */
export const blankPage = (name: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${name.replace(/[<&]/g, c => c === "<" ? "&lt;" : "&amp;")}</title>
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}canvas{display:block}</style>
</head>
<body></body>
</html>
`;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) walk(path, out); else if (e.isFile()) out.push(path);
  }
  return out;
}

/** What made the package, for a client's compatibility report. It never selects a code path (docs/HYBRID-PACKAGES.md). */
function builtWith() {
  const version = (file: string) => JSON.parse(readFileSync(file, "utf8")).version as string;
  // three exports no package.json: it is beside the build folder its entry is in.
  const three = createRequire(join(REPO, "package.json")).resolve("three");
  return { sdk: version(join(REPO, "package.json")), three: version(resolve(three, "../../package.json")) };
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** The files that no device reads which can cool away so much (`needs` in threert.json, docs/STATS.md). */
export const beyond = (m: AppManifest, watts: number) => Object.entries(m.needs ?? {}).filter(([, need]) => need.watts > watts).map(([path]) => path);

/** Which files of the project `PackageOptions.exclude` names. */
export const excluded = (exclude: string[]) => exclude.map(path => ({ path, used: false, is: new RegExp("^" + path.replace(/^\.\//, "").split("*").map(s => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$") }));

/** Where the page finds the asset folder: its place below `root`, the site root. */
export function assetsAt(project: string, m: AppManifest) {
  const at = relative(resolve(project, m.root ?? "."), resolve(project, m.assets!)).split(sep).join("/");
  if (at.startsWith("..")) throw new Error("assets must be inside root");
  return at;
}

/** Copies the asset folder to where the page finds it. */
export function stageAssets(project: string, m: AppManifest, out: string, exclude: string[] = []) {
  if (!m.assets) return;
  const from = resolve(project, m.assets), at = assetsAt(project, m), left = excluded(exclude);
  cpSync(from, join(out, at), { recursive: true, dereference: true, filter(src) {
    if (src.split(/[\\/]/).pop()!.startsWith(".")) return false;
    const found = left.find(({ is }) => is.test(relative(project, src).split(sep).join("/")));
    if (found) found.used = true;
    return !found;
  } });
  // A name that is no longer there would let its successor into the app unnoticed.
  const stale = left.filter(({ used }) => !used);
  if (stale.length) throw new Error(`Nothing in ${m.assets} to exclude at ${stale.map(({ path }) => path).join(", ")}`);
}

// Packages run in the browser-shaped native page. A standalone app
// may instead receive raw Pocket events, so keep this default local.
const pageInput = (m: AppManifest) => projectInput(m, projectControls(m.input, m.controls));

/** How the entry and everything it imports become game.js. */
async function options(project: string, m: AppManifest, out: string, release: boolean, plugins: Plugin[] = []): Promise<BuildOptions> {
  const entry = scriptEntry(project, m), input = pageInput(m), requirements = rendererRequirements(m);
  // The player awaits the whole module. Place a self-contained check before
  // all bundled dependencies while keeping the entry's exports inspectable.
  const guard = requirements && await build({
    stdin: { contents: rendererCheck(requirements, "raster"), resolveDir: project },
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
    minify: release, logLevel: "silent", plugins: [threeGlobals()],
  });
  return {
    metafile: true,
    banner: guard && { js: "await (async () => {\n" + guard.outputFiles[0].text + "\n})();" },
    entryPoints: [entry],
    outfile: join(out, "game.js"),
    bundle: true,
    // An ES module without imports: the page evaluates it as an async function body.
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: release,
    keepNames: !release,
    legalComments: release ? "eof" : "inline",
    logLevel: "silent",
    loader: Object.fromEntries(FILES.map(ext => [ext, "file"])),
    assetNames: "_imports/[name]-[hash]",
    define: { "process.env.NODE_ENV": release ? '"production"' : '"development"', "__THREERT__": "true" },
    plugins: [threeGlobals(), ...plugins],
    // Older mobile players forward hardware events but do not install a
    // pad for packages. Supply the same poller only for self-managed pads.
    inject: input.controls?.gamepad === "standard" && !input.controls.bindings
      ? [join(import.meta.dirname, "../../android/catalog/package-pad.ts")] : [],
    absWorkingDir: project,
  };
}

/** The project's page, with the styles that its code imports, as Vite links them: last in the head. */
export function pageOf(project: string, m: AppManifest, styles: boolean) {
  const html = m.html ? readFileSync(resolve(project, m.html), "utf8") : blankPage(m.name);
  if (!styles) return html;
  const end = html.search(/<\/head\s*>/i), at = end >= 0 ? end : /^\s*(<!doctype[^>]*>)?\s*(<html[^>]*>)?\s*(<head[^>]*>)?/i.exec(html)![0].length;
  return html.slice(0, at) + '<link rel="stylesheet" href="game.css">\n' + html.slice(at);
}

/** Writes index.html and files.json beside the script that was built, and says what is there. */
function describe(project: string, m: AppManifest, out: string, result: BuildResult) {
  const code = readFileSync(join(out, "game.js"), "utf8");
  // The page evaluates the module as a function body: an entry that exports is a library, not a game.
  const exports = Object.values(result.metafile!.outputs).flatMap(o => o.entryPoint ? o.exports : []);
  if (exports.length) throw new Error(`${m.entry} exports ${exports.slice(0, 3).join(", ")}: the entry must be the game itself`);
  if (Buffer.byteLength(code) > MAX_SCRIPT) throw new Error(`game.js is ${(Buffer.byteLength(code) / 1048576).toFixed(1)} MiB; keep it under ${MAX_SCRIPT >> 20} MiB and fetch data from the assets folder`);
  writeFileSync(join(out, "index.html"), pageOf(project, m, existsSync(join(out, "game.css"))));

  const requirements = rendererRequirements(m), files: Record<string, { bytes: number; sha256: string }> = {};
  for (const path of walk(out)) {
    const name = relative(out, path).split(sep).join("/"), data = readFileSync(path);
    if (name !== "files.json") files[name] = { bytes: data.length, sha256: sha256(data) };
  }
  const plan = {
    format: 1,
    name: m.name,
    id: m.id,
    version: m.version,
    build: m.build,
    builtWith: builtWith(),
    ...pageInput(m),
    renderer: typeof m.renderer === "string" ? m.renderer : "webgpu",
    ...(requirements ? { rendererRequirements: requirements } : {}),
    entry: "game.js",
    html: "index.html",
    resolution: m.resolution,
    ...(m.hybrid ? packageHybrid(m.hybrid) : {}),
    // android/runtime/modules.ts: the length is in UTF-16 code units, as the page's strings count.
    modules: { "game.js": { sha256: files["game.js"].sha256, length: code.length, edits: [] } },
    files,
  };
  writeFileSync(join(out, "files.json"), JSON.stringify(plan, null, 1) + "\n");
  const total = Object.values(files).reduce((n, f) => n + f.bytes, 0);
  return { out, files: Object.keys(files).length, bytes: total, script: Buffer.byteLength(code) };
}

export async function packageProject(project: string, m: AppManifest, opts: PackageOptions = {}) {
  const out = resolve(opts.out ?? join(project, ".threert", "package"));
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const how = await options(project, m, out, opts.release ?? true);
  let result: BuildResult;
  try { result = await build(how); } catch (e) { throw new Error(formatErrors(e)); }
  stageAssets(project, m, out, opts.exclude);
  return describe(project, m, out, result);
}

/** Rebuilds on every change to the code (and calls back), for the dev server, which reads the asset folder where it lies. */
export async function watchPackage(project: string, m: AppManifest, out: string, changed: (error?: string) => void): Promise<BuildContext> {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const report: Plugin = {
    name: "threert-report",
    setup(b) {
      b.onEnd(result => {
        if (result.errors.length) return changed(formatErrors({ errors: result.errors }));
        try { describe(project, m, out, result); changed(); }
        catch (e) { changed((e as Error).message); }
      });
    },
  };
  const ctx = await context(await options(project, m, out, false, [report]));
  await ctx.watch();
  return ctx;
}
