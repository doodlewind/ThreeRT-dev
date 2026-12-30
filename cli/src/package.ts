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
// A project of Vite is built by its own Vite, with its config and plugins (tools/hybrid-vite.ts). The package then has
// what that build has: its page, its files, and those of its public folder at the site root. game.js is made of its script.
//
// Publish the folder anywhere on https (one origin) and name it in threert.json
// "package". The folder is the site root to the page: "/scene/a.bin" in the
// game reads <package>/scene/a.bin, as on a web server whose root is threert.json
// "root" (default: the project).
import { build, context, type BuildOptions, type BuildResult, type Plugin } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { formatErrors, REPO, threeGlobals } from "./bundle.ts";
import { projectControls, rendererRequirements } from "../../android/catalog/manifest.ts";
import { packageHybrid } from "../../android/catalog/hybrid-package.ts";
import { scriptKind, type ScriptElement } from "../../runtime/dom/script-kind.ts";
import { classicModule } from "../../tools/tsn/classic.ts";
import { checkPage, isPage, viteProject, watchViteEntry, withViteEntry, type ViteEntry } from "../../tools/hybrid-vite.ts";
import { rendererCheck } from "../../tools/renderer-entry.ts";
import { parseHTML } from "linkedom";
import { projectInput, type AppManifest } from "./manifest.ts";

const FILES = [".png", ".jpg", ".jpeg", ".webp", ".ktx2", ".glb", ".gltf", ".bin", ".hdr", ".mp3", ".ogg", ".wav", ".m4a", ".txt", ".woff2", ".ttf"];
/** The page reads one script of up to this size. */
const MAX_SCRIPT = 32 << 20;

export interface PackageOptions {
  out?: string; release?: boolean;
  /** Files of the asset folder to leave out, by their path in the project; `*` stands for any part of a name. */
  exclude?: string[];
  /** For a player that compiles the game before (iphone/README.md) and can evaluate no script: the page's own are in game.js. */
  compiled?: boolean;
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

/** A folder of the project, and where the page finds it: a path from the site root. */
export interface Mount { from: string; at: string }

/** The asset folder, and Vite's public folder at the site root, whose files come first. */
export function mounts(project: string, m: AppManifest, publicDir?: string): Mount[] {
  const found: Mount[] = [];
  if (m.assets) {
    const from = resolve(project, m.assets), at = publicDir && relative(publicDir, from);
    // (What is in the public folder has its place already.)
    if (at === undefined || at === ".." || at.startsWith(".." + sep) || isAbsolute(at)) found.push({ from, at: assetsAt(project, m) });
  }
  if (publicDir) found.push({ from: publicDir, at: "" });
  return found;
}

/** Copies the folders to where the page finds them. */
export function stageAssets(project: string, folders: Mount[], out: string, exclude: string[] = []) {
  const left = excluded(exclude);
  for (const { from, at } of folders) cpSync(from, join(out, at), { recursive: true, dereference: true, filter(src) {
    if (src !== from && basename(src).startsWith(".")) return false;
    const found = left.find(({ is }) => is.test(relative(project, src).split(sep).join("/")));
    if (found) found.used = true;
    return !found;
  } });
  // A name that is no longer there would let its successor into the app unnoticed.
  const stale = left.filter(({ used }) => !used), names = folders.map(({ from }) => relative(project, from).split(sep).join("/"));
  if (stale.length) throw new Error(`Nothing in ${names.join(" or ") || "the project's assets"} to exclude at ${stale.map(({ path }) => path).join(", ")}`);
}

/**
 * Whether the app of a game is its package, which it plays as the library plays a project: with a document, and what the page
 * shows over the canvas. A project of Vite has a page. Any other game is a script alone.
 */
export const paged = (project: string, m: AppManifest) =>
  m.renderer === "hybrid" || !!m.html || isPage(m.entry) || !!viteProject(resolve(project, m.entry), project);

// Packages run in the browser-shaped native page. A standalone app
// may instead receive raw Pocket events, so keep this default local.
const pageInput = (m: AppManifest) => projectInput(m, projectControls(m.input, m.controls));

/** The project's Vite, where that builds the entry. */
function viteOf(project: string, m: AppManifest) {
  const entry = resolve(project, m.entry), vite = viteProject(entry, project);
  checkPage(entry, vite, m.html);
  return vite;
}

/** A classic script of the page: its place among the page's scripts, and its `src` where it is a file of the package. */
interface PageScript { at: number; src: string | null; text(): string }

function pageScripts(html: string, folders: Mount[]): PageScript[] {
  const root = "http://package.invalid";
  const all: (ScriptElement & { textContent: string | null })[] = Array.from(parseHTML(html).document.querySelectorAll("script"));
  return all.flatMap((script, at): PageScript[] => {
    if (!["classic", "deferred"].includes(scriptKind(script))) return [];
    const src = script.getAttribute("src");
    if (src === null) return [{ at, src, text: () => script.textContent ?? "" }];
    if (!URL.canParse(src, root) || new URL(src, root).origin !== root) return [];
    const path = decodeURIComponent(new URL(src, root).pathname);
    const file = folders.map(({ from, at }) => ({ from, inside: relative("/" + at, path) })).filter(({ inside }) => !inside.startsWith(".."))
      .map(({ from, inside }) => join(from, inside)).find(file => existsSync(file));
    return file ? [{ at, src, text: () => readFileSync(file, "utf8") }] : [];
  });
}

/** The module that runs them (android/catalog/package-scripts.ts). */
function scriptsModule(scripts: PageScript[], compiled: boolean): Plugin {
  const runner = JSON.stringify(join(import.meta.dirname, "../../android/catalog/package-scripts.ts"));
  return {
    name: "threert-page-scripts",
    setup(b) {
      b.onResolve({ filter: /^threert:page-scripts(\/\d+)?$/ }, ({ path }) => ({ path, namespace: "page-scripts" }));
      b.onLoad({ filter: /.*/, namespace: "page-scripts" }, ({ path }) => {
        const one = scripts.find(({ at }) => path.endsWith("/" + at));
        let contents = compiled
          ? `import { callScripts } from ${runner};\n${scripts.map(({ at }) => `import s${at} from "threert:page-scripts/${at}";\n`).join("")}callScripts({ ${scripts.map(({ at }) => `${at}: s${at}`).join(", ")} });`
          : `import { evaluateScripts } from ${runner};\nawait evaluateScripts(${JSON.stringify(scripts.flatMap(({ src }) => src ?? []))});`;
        if (one) {
          // One that fails does not stop the next.
          try { contents = classicModule(one.text()); } catch (e) {
            const why = `The page's script ${one.src ?? "at " + one.at} cannot be compiled: ${(e as Error).message.split("\n").find(line => line.includes("ERROR"))?.replace(/^.*ERROR:\s*/, "") ?? (e as Error).message}`;
            console.warn(why);
            contents = `export default function () { throw new SyntaxError(${JSON.stringify(why)}); }`;
          }
        }
        return { contents, loader: "js", resolveDir: import.meta.dirname };
      });
    },
  };
}

/** How the entry and everything it imports become game.js. */
async function options(project: string, m: AppManifest, out: string, release: boolean, plugins: Plugin[] = [], vite?: ViteEntry, compiled = false): Promise<BuildOptions> {
  const input = pageInput(m), requirements = rendererRequirements(m);
  if (vite?.page) plugins = [...plugins, scriptsModule(pageScripts(vite.html!, [...mounts(project, m, vite.publicDir), { from: vite.dist, at: "" }]), compiled)];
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
    // A page runs its own scripts before its modules.
    ...(vite?.page ? {
      stdin: {
        contents: ["threert:page-scripts", vite.entry].map(file => `import ${JSON.stringify(file)};\n`).join(""),
        resolveDir: vite.dist, sourcefile: "page.js",
      },
    } : { entryPoints: [vite?.entry ?? resolve(project, m.entry)] }),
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
    define: {
      "process.env.NODE_ENV": release ? '"production"' : '"development"', "__THREERT__": "true",
      // Vite has already applied glob, env and hot. The rest is of the one module that the page evaluates, which has it by
      // this name (android/runtime/modules.ts).
      ...(vite && { "import.meta": "__trtMeta" }),
    },
    plugins: [threeGlobals(), ...plugins],
    // Older mobile players forward hardware events but do not install a
    // pad for packages. Supply the same poller only for self-managed pads.
    inject: input.controls?.gamepad === "standard" && !input.controls.bindings
      ? [join(import.meta.dirname, "../../android/catalog/package-pad.ts")] : [],
    absWorkingDir: project,
  };
}

/** The project's page, with the styles that its code imports, as Vite links them: last in the head. */
function pageOf(project: string, m: AppManifest, styles: string[], vite?: ViteEntry) {
  // (The page that Vite has built links them itself.)
  if (vite?.page) return vite.html!;
  const html = m.html ? readFileSync(resolve(project, m.html), "utf8") : vite?.html ?? blankPage(m.name);
  const end = html.search(/<\/head\s*>/i), at = end >= 0 ? end : /^\s*(<!doctype[^>]*>)?\s*(<html[^>]*>)?\s*(<head[^>]*>)?/i.exec(html)![0].length;
  return html.slice(0, at) + styles.map(path => `<link rel="stylesheet" href="${path}">\n`).join("") + html.slice(at);
}

/** Writes index.html and files.json beside the script that was built, and says what is there. */
function describe(project: string, m: AppManifest, out: string, result: BuildResult, vite?: ViteEntry) {
  const code = readFileSync(join(out, "game.js"), "utf8");
  // The page evaluates the module as a function body: an entry that exports is a library, not a game.
  const exports = Object.values(result.metafile!.outputs).flatMap(o => o.entryPoint ? o.exports : []);
  if (exports.length) throw new Error(`${m.entry} exports ${exports.slice(0, 3).join(", ")}: the entry must be the game itself`);
  if (Buffer.byteLength(code) > MAX_SCRIPT) throw new Error(`game.js is ${(Buffer.byteLength(code) / 1048576).toFixed(1)} MiB; keep it under ${MAX_SCRIPT >> 20} MiB and fetch data from the assets folder`);
  const styles = vite ? vite.styles : existsSync(join(out, "game.css")) ? ["game.css"] : [];
  writeFileSync(join(out, "index.html"), pageOf(project, m, styles, vite));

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

/** Empties the folder. */
function fresh(out: string) {
  rmSync(out, { recursive: true, force: true, maxRetries: 3 });
  mkdirSync(out, { recursive: true });
}

/** Adds what is built to the assets that are staged in `out`, if any are. */
async function make(project: string, m: AppManifest, out: string, release: boolean, vite?: ViteEntry, compiled?: boolean) {
  if (vite) {
    if (vite.page && dirname(vite.page) !== vite.dist) throw new Error(`${m.entry} is not in the root folder of its Vite project, where a package has its page. Set "root" in the Vite config`);
    cpSync(vite.dist, out, { recursive: true, filter: src => src !== vite.entry && src !== vite.page && !basename(src).startsWith(".") });
  }
  let result: BuildResult;
  try { result = await build({ ...await options(project, m, out, release, [], vite, compiled), write: false }); } catch (e) { throw new Error(formatErrors(e)); }
  const names = [...result.outputFiles!.map(file => file.path), join(out, "files.json")].filter(file => existsSync(file)).map(file => relative(out, file));
  if (names.length) throw new Error(`The game has ${names.join(" and ")} at its site root, and so has every package. Rename the game's`);
  for (const { path, contents } of result.outputFiles!) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return describe(project, m, out, result, vite);
}

export async function packageProject(project: string, m: AppManifest, opts: PackageOptions = {}) {
  const out = resolve(opts.out ?? join(project, ".threert", "package")), release = opts.release ?? true, vite = viteOf(project, m);
  fresh(out);
  const all = (built?: ViteEntry) => {
    stageAssets(project, mounts(project, m, built?.publicDir), out, opts.exclude);
    return make(project, m, out, release, built, opts.compiled);
  };
  return vite ? withViteEntry(vite, resolve(project, m.entry), {}, all) : all();
}

/** A build that follows the code. */
export interface Watching {
  /** Builds again, for a change that it does not see. */
  rebuild(): Promise<unknown>;
  dispose(): Promise<void>;
}

/** Where the dev server finds a game: what is built in `out`, and the project's other files where they lie. */
export interface Built { out: string; folders: Mount[] }

/** Rebuilds in `dir` on every change to the code, and calls back with what went wrong or with the build. */
export async function watchPackage(project: string, m: AppManifest, dir: string, changed: (error?: string, built?: Built) => void): Promise<Watching> {
  const vite = viteOf(project, m);
  fresh(dir);
  if (vite) {
    // The game that runs still reads files of its build while the next is made, and after one that fails: they take turns
    // in two folders.
    let last: Built | undefined;
    return watchViteEntry(vite, resolve(project, m.entry), {}, async app => {
      const out = join(dir, last?.out === join(dir, "a") ? "b" : "a");
      fresh(out);
      await make(project, m, out, false, app);
      last = { out, folders: mounts(project, m, app.publicDir) };
    }, error => changed(error, error ? undefined : last));
  }
  const report: Plugin = {
    name: "threert-report",
    setup(b) {
      b.onEnd(result => {
        if (result.errors.length) return changed(formatErrors({ errors: result.errors }));
        try { describe(project, m, dir, result); changed(undefined, { out: dir, folders: mounts(project, m) }); }
        catch (e) { changed((e as Error).message); }
      });
    },
  };
  const ctx = await context(await options(project, m, dir, false, [report]));
  await ctx.watch();
  return ctx;
}
