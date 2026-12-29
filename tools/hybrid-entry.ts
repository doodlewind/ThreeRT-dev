// Opt-in adaptation of a source entry using the r188 three/webgpu export.
// Resolve the app and the pass against the same Three.js instance, even
// when the supplied source tree is outside this workspace.
import { build, transform, type Loader } from "esbuild";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, constants, copyFileSync, linkSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rayTracingOptions, type RayTracingOptions } from "../packages/three/src/hybrid/settings/options.ts";
import type { HybridSetting } from "../packages/three/src/hybrid/settings/settings.ts";
import type { RendererPreference } from "../runtime/js/core/capabilities.ts";
import { checkScriptOutput, entryRoot, isPage, viteProject, withViteEntry, type EntryBundler, type ViteEntry } from "./hybrid-vite.ts";
import { rendererEntry } from "./renderer-entry.ts";

export type HybridBuildDefaults = Pick<RayTracingOptions, HybridSetting | "retainedPrepass">;

// Vulkan extensions are negotiated before the host can run the script.
// Keep the two launch defaults with the bundle when it is copied or renamed.
export function reconstructionHint(defaults: HybridBuildDefaults = {}, source: "entry" | "demo" = "entry") {
  const upscaler = defaults.upscaler ?? rayTracingOptions().upscaler;
  // Only the built-in demo switches to a reference capture when neither
  // the build nor the launch names a profile or upscaler. See resolveLighting.
  const referenceStill = source === "demo" && defaults.quality === undefined && defaults.upscaler === undefined;
  return "\n// threert:reconstruction " + JSON.stringify({ upscaler, denoiser: defaults.denoiser, referenceStill: referenceStill || undefined }) + "\n";
}

interface EntryOptions {
  bundler?: EntryBundler;
  /** The caller will also write app.json beside the linked script. */
  stageApp?: boolean;
  renderer?: RendererPreference;
  base?: string;
  html?: string;
  assets?: string;
  out?: string;
  defaults?: HybridBuildDefaults;
}

const types: Record<string, string> = {
  css: "text/css", svg: "image/svg+xml", gif: "image/gif", avif: "image/avif",
  ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", ktx2: "image/ktx2",
  json: "application/json", glb: "model/gltf-binary", gltf: "model/gltf+json", wasm: "application/wasm",
  wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", txt: "text/plain",
  html: "text/html", mp4: "video/mp4", webm: "video/webm",
};

function inside(base: string, file: string) {
  const path = relative(base, file);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

function localPath(base: string, file: string) {
  if (!inside(base, file)) throw new Error("Entry and assets must be inside the project " + base);
  return "/" + relative(base, file).split(sep).join("/");
}

function moduleURL(base: string, file: string) {
  const encoded = localPath(base, file).split("/").map(encodeURIComponent).join("/");
  return new URL(encoded, "http://localhost/").href;
}

// Loose esbuild scripts retain project-relative asset URLs even when the
// parent workspace owns package.json. Never widen a known package boundary.
function scriptRoot(entry: string, assets?: string, html?: string) {
  if (!assets && !html) return dirname(entry);
  const boundary = entryRoot(entry);
  const inputs = [assets, html].filter((file): file is string => !!file).map(file => dirname(resolve(file)));
  if (boundary && inputs.some(dir => !inside(boundary, dir))) return boundary;
  let dir = dirname(entry);
  while (dirname(dir) !== dir) {
    if (inputs.every(path => inside(dir, path))) return dir;
    dir = dirname(dir);
  }
  throw new Error("Entry, HTML and assets need a shared project directory");
}

/** Bytes from which an asset is linked into the output, not copied. */
const LINKED = 32 << 20;

function collectAssets(base: string, options: EntryOptions, vite?: ViteEntry) {
  const files: Record<string, [string,string]> = {};
  const out = options.out && join(options.out, "_assets");
  const existingDir = out && lstatSync(out, { throwIfNoEntry: false });
  if (existingDir && !existingDir.isDirectory()) throw new Error("Expected a dedicated _assets output directory");
  const written = new Set<string>();
  function collect(directory: string, roots: string[]) {
    for (const f of readdirSync(directory, { withFileTypes: true })) {
      // Keep Vite's browser manifest, env files and plugin bookkeeping out
      // of the offline game. Its runtime manifest only maps asset URLs.
      if (vite && (f.name.startsWith(".") || f.name === "node_modules")) continue;
      const file = join(directory, f.name);
      if (f.isSymbolicLink()) throw new Error("Asset links are not bundled: " + file);
      if (f.isDirectory()) collect(file, roots);
      else if (f.isFile() && file !== vite?.entry) {
        if (!out) throw new Error("Bundled assets require an output directory");
        const type = types[extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";
        const info = statSync(file);
        if (info.size >= LINKED) {
          // Packs that a page streams can be larger than memory. They are named by where and when they were written,
          // and linked: a build neither reads nor copies them.
          const id = createHash("sha256").update(`${realpathSync(file)}\n${info.size}\n${info.mtimeMs}`).digest("hex"), target = join(out, id);
          if (!written.has(id)) {
            if (!written.size) mkdirSync(out, { recursive: true });
            if (!lstatSync(target, { throwIfNoEntry: false })) try { linkSync(file, target); } catch { copyFileSync(file, target, constants.COPYFILE_FICLONE); }
            written.add(id);
          }
          for (const root of roots) files[localPath(root, file)] = [id, type];
          continue;
        }
        const bytes = readFileSync(file);
        const id = createHash("sha256").update(bytes).digest("hex");
        if (!written.has(id)) {
          if (!written.size) mkdirSync(out, { recursive: true });
          const target = join(out, id);
          const existing = lstatSync(target, { throwIfNoEntry: false });
          if (existing && !existing.isFile()) throw new Error("Expected a regular asset output file: " + target);
          // Rebuilds may share immutable content-addressed files by hard link.
          if (!existing) writeFileSync(target, bytes, { flag: "wx" });
          else if (!readFileSync(target).equals(bytes)) throw new Error("Damaged asset in output directory: " + target);
          written.add(id);
        }
        for (const root of roots) files[localPath(root, file)] = [id, type];
      }
    }
  }
  const assets = options.assets && resolve(options.assets);
  const publicDir = vite?.publicDir && existsSync(vite.publicDir) ? resolve(vite.publicDir) : undefined;
  const inputs = [...new Set([assets, publicDir])].filter((dir): dir is string => !!dir);
  // Validate every input before writing any content-addressed files. A
  // junction in the output path must never route writes into a source tree.
  for (const dir of inputs) {
    if (!out) throw new Error("Bundled assets require an output directory");
    const source = realpathSync(dir);
    if (localPath(base, dir) === "/" || localPath(realpathSync(base), source) === "/") {
      throw new Error("Choose a dedicated asset folder inside the project");
    }
    if (!lstatSync(dir).isDirectory()) throw new Error("Expected an asset directory");
    mkdirSync(dirname(out), { recursive: true });
    const parent = realpathSync(dirname(out));
    if (inside(source, parent) || inside(join(parent, "_assets"), source)) throw new Error("Output must be outside the asset folder");
  }
  for (const dir of inputs) {
    // Vite mounts publicDir at the site root. Keep the original project URL
    // too when the user explicitly passed that folder to --assets.
    collect(dir, dir === publicDir ? (dir === assets ? [dir, base] : [dir]) : [base]);
  }
  // Emitted assets and files copied by plugins take precedence over public/.
  if (vite) collect(vite.dist, [vite.dist]);
  return files;
}

export async function bundleHybridEntry(entry: string, opts: EntryOptions = {}) {
  const path = resolve(entry);
  // An explicit asset mount may be several levels below the package. It
  // must not select a build config or exclude the application's source.
  const explicit = opts.base ? resolve(opts.base) : undefined;
  const project = viteProject(path, explicit, opts.bundler);
  const base = explicit ?? project ?? scriptRoot(path, opts.assets, opts.html);
  localPath(base, path);
  localPath(realpathSync(base), realpathSync(path));
  if (isPage(path)) {
    if (opts.html) throw new Error("The entry is a page already. Leave out html, or name the script as the entry");
    if (!project) throw new Error("A page is built by its project's Vite. Declare vite in package.json, or name the script as the entry");
  }
  if (project) return withViteEntry(project, path, opts.out, vite => linkEntry(vite.entry, base, opts, vite), opts.stageApp);
  return linkEntry(path, base, opts);
}

async function linkEntry(path: string, base: string, opts: EntryOptions, vite?: ViteEntry) {
  const root = join(import.meta.dirname, "..");
  const entryURL = moduleURL(vite?.dist ?? base, path);
  let html = vite?.html;
  let documentURL = vite?.page ? moduleURL(vite.dist, vite.page)
    : html === undefined ? undefined : moduleURL(base, join(base, "index.html"));
  if (opts.html) {
    const page = resolve(opts.html);
    documentURL = moduleURL(base, page);
    localPath(realpathSync(base), realpathSync(page));
    html = readFileSync(page, "utf8");
  }
  if (html !== undefined && !/<html[\s>]/i.test(html)) {
    html = /<(head|body)[\s>]/i.test(html) ? `<html>${html}</html>` : `<html><head></head><body>${html}</body></html>`;
  }
  const shim = join(root, "webgpu/entry/renderer.ts");
  const run = opts.renderer
    ? "async()=>{" + rendererEntry(path, opts.renderer, "webgpu") + "}"
    : "()=>import(" + JSON.stringify(path) + ")";
  const reservedGlobals =
    "window,self,top,parent,frames,origin,closed,name,open,close,stop,focus,blur," +
    "scrollX,scrollY,pageXOffset,pageYOffset,screenX,screenY,innerWidth,innerHeight," +
    "outerWidth,outerHeight,devicePixelRatio,isSecureContext,location,history," +
    "navigator,screen,localStorage,sessionStorage,Storage,performance,console," +
    "document,alert,confirm,prompt,postMessage,matchMedia,print,scrollTo,scroll,scrollBy";
  const bundle = await build({
    // Keep Three.js, platform, and renderer declarations at top-level script
    // scope rather than wrapping the entire bundle in an async IIFE (which
    // puts every module binding into a giant V8 FunctionContext and blocks
    // constant folding). Loading the entry via import() preserves top-level
    // await support in both JSC and V8 classic script evaluation.
    stdin: {
      contents:
        "if(!globalThis)__native.sys._r(" + reservedGlobals + ");\n" +
        "import " + JSON.stringify(join(root, "webgpu/entry/platform.ts")) + ";\n" +
        "__native.sys._run=" + run + ";",
      resolveDir: dirname(path),
    },
    bundle: true, format: "esm", platform: "browser", target: "es2022",
    outfile: "sample.js", minify: true, write: false, metafile: true,
    loader: { ".glb": "binary", ".png": "dataurl", ".jpg": "dataurl", ".jpeg": "dataurl", ".webp": "dataurl",
      ".svg": "dataurl", ".gif": "dataurl", ".avif": "dataurl", ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl", ".otf": "dataurl" },
    nodePaths: [join(root, "node_modules")],
    define: {
      // Vite has already applied glob, env and hot. Native scripts run in
      // JavaScriptCore's script context, without a browser module resolver.
      ...(vite && { "import.meta": JSON.stringify({ url: entryURL }), "import.meta.resolve": "undefined" }),
      "import.meta.url": JSON.stringify(entryURL), __THREERT_HYBRID_OPTIONS__: JSON.stringify(opts.defaults ?? {}),
    },
    plugins: [{
      name: "native-three-webgpu",
      setup(build) {
        // Linkedom's optional Node canvas package has native bindings. Use its
        // bundled element shim and the same ThreeRT contexts as the mobile host.
        build.onResolve({ filter: /^canvas$/ }, ({ importer }) => {
          if (importer.endsWith(join("linkedom", "commonjs", "canvas.cjs"))) {
            return { path: join(dirname(importer), "canvas-shim.cjs") };
          }
        });
        // Each source module resolves its own URLs, even after bundling.
        // Let esbuild do the substitution so strings and comments stay intact.
        build.onLoad({ filter: /\.(?:[cm]?[jt]sx?|json)$/ }, async ({ path: file }) => {
          if (opts.out) checkScriptOutput(file, opts.out, opts.stageApp);
          if (file.endsWith(".json")) return;
          const rel = relative(base, file);
          if (file === path || isAbsolute(rel) || rel.startsWith(".." + sep) || rel.split(sep).includes("node_modules")) return;
          const source = readFileSync(file, "utf8");
          if (!/import\s*\.\s*meta\s*\.\s*url/.test(source)) return;
          const loader = extname(file).replace(/^\.[cm]?/, "") as Loader;
          const js = await transform(source, {
            loader, sourcefile: file, target: "es2022",
            define: { "import.meta.url": JSON.stringify(moduleURL(base, file)) },
          });
          return { contents: js.code, loader: "js" };
        });
        // Explicit and legacy entry points share the same native window and pass.
        build.onResolve({ filter: /^@threert\/three\/hybrid$/ }, ({ importer }) => {
          if (!importer.startsWith(join(root, "webgpu/entry") + sep)) return { path: join(root, "webgpu/entry/hybrid.ts") };
        });
        build.onResolve({ filter: /^three(\/webgpu|\/tsl)?$/ }, ({ path, importer }) => {
          // The renderer builds on these itself (packages/three/src/hybrid/passes/camera/lamps.ts). With the shim they would go round.
          const under = /[\\/]Clustered(Lighting|LightsNode)\.js$/.test(importer);
          if (path === "three/webgpu" && importer !== shim && !under && !importer.startsWith(join(root, "packages/three/src"))) {
            return { path: shim };
          }
          return { path: fileURLToPath(import.meta.resolve(path)) };
        });
      },
    }],
  });
  const output = bundle.metafile.outputs["sample.js"];
  // The diagnostic also imports Three.js addons. Follow only the application's
  // imports so the probe cannot satisfy the native renderer check on its own.
  const entry = [path, realpathSync(path)];
  const graph = bundle.metafile.inputs;
  const sources = new Set(Object.keys(graph).filter(name => entry.includes(resolve(name))));
  for (const name of sources) {
    for (const dep of graph[name].imports) if (!dep.external) sources.add(dep.path);
  }
  if (![...sources].some(name => resolve(name) === shim && output.inputs[name]?.bytesInOutput > 0)) {
    throw new Error("Expected a source entry importing WebGPURenderer or HybridRenderer");
  }
  const css = bundle.outputFiles.find(file => file.path.endsWith(".css"))?.text;
  if (output.imports.length || output.exports.length || bundle.outputFiles.length !== (css !== undefined ? 2 : 1)) {
    throw new Error("The native entry must bundle into a single JavaScript module");
  }
  const page = { files: collectAssets(base, opts, vite), html, css: vite?.css ?? css, documentURL };
  const source = bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text;
  const start = vite?.page ? "__native.sys.loadPage(__native.sys._run)" : "__native.sys._run()";
  return "Object.assign(__native.sys," + JSON.stringify(page) + ");\n" + source +
    "\n" + start + ".then(()=>{ __native.sys.documentReady(); },e=>{ console.error('native entry failed', e, e.stack); __native.sys.exit(1); });" +
    reconstructionHint(opts.defaults);
}
