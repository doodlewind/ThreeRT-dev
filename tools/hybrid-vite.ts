// Run the application's own Vite in production mode. Leave Three.js imports
// for the native linker so the game, its addons and the pass share classes.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export type EntryBundler = "auto" | "esbuild" | "vite";
export interface ViteEntry {
  dist: string;
  entry: string;
  publicDir?: string;
  html?: string;
  /** The built page, when the entry is one. Its scripts run and it links its own styles. */
  page?: string;
  css?: string;
}

export const isPage = (entry: string) => /\.html?$/i.test(entry);

// The project's Vite provides these hooks at run time. Keep the contract
// local so an esbuild-only install does not need Vite or a particular major.
type OutputOptions = { assetFileNames?: unknown; format?: string; entryFileNames?: string };
interface BundleOptions {
  input?: unknown;
  output?: OutputOptions | OutputOptions[];
}
interface ProjectConfig {
  root: string;
  publicDir: string | false;
  build: { outDir: string; rolldownOptions?: BundleOptions; rollupOptions?: BundleOptions };
}
interface BuildResult {
  output: Array<{ type: "asset"; fileName: string } | { type: "chunk"; fileName: string; isEntry: boolean }>;
}
interface ProjectVite {
  version: string;
  normalizePath(path: string): string;
  build(options: Record<string, unknown>): Promise<BuildResult | BuildResult[]>;
}

const configs = ["js", "mjs", "ts", "cjs", "mts", "cts"].map(ext => "vite.config." + ext);
function requireInside(base: string, path: string) {
  const rel = relative(realpathSync(base), realpathSync(path));
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
    throw new Error("Expected " + path + " to stay inside " + base);
  }
}

function projectConfig(project: string) {
  return configs.map(name => join(project, name)).find(file => lstatSync(file, { throwIfNoEntry: false })?.isFile());
}

export function entryRoot(entry: string, bundler: EntryBundler = "auto") {
  let dir = dirname(entry);
  while (!existsSync(join(dir, "package.json"))) {
    if (bundler === "vite" && projectConfig(dir)) return dir;
    if (dirname(dir) === dir) return;
    dir = dirname(dir);
  }
  return dir;
}

// Never pick up a config above an explicit project or across a package
// boundary. A stray config file alone does not opt a project into running it.
export function viteProject(entry: string, base?: string, bundler: EntryBundler = "auto") {
  if (bundler === "esbuild") return;
  const dir = base ?? entryRoot(entry, bundler);
  if (bundler === "vite") return dir ?? dirname(entry);
  if (!dir) return;
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest) || lstatSync(manifest).isSymbolicLink()) return;
  const pkg = JSON.parse(readFileSync(manifest, "utf8").replace(/^\uFEFF/, ""));
  if (!pkg.devDependencies?.vite && !pkg.dependencies?.vite) return;
  if (projectConfig(dir) || /\bvite\s+build\b/.test(pkg.scripts?.build ?? "")) return dir;
}

// Check source IDs before each bundler erases their names. An imported file
// may be a sibling of the entry or be reached through a directory junction.
export function checkScriptOutput(id: string, out: string, stageApp = false) {
  if (!isAbsolute(id)) return;
  if (!/[\\/](?:runtime|sample|hud)\.js(?:\?|$)/i.test(id) && !(stageApp && /[\\/]app\.json(?:\?|$)/i.test(id))) return;
  const file = id.split("?", 1)[0];
  const target = join(out, basename(file).toLowerCase());
  if (existsSync(target) && existsSync(file) && realpathSync(target) === realpathSync(file)) {
    throw new Error("Choose a dedicated output directory. Refusing to overwrite imported source " + file);
  }
}

export async function withViteEntry<T>(
  project: string,
  entry: string,
  out: string | undefined,
  link: (app: ViteEntry) => Promise<T>,
  stageApp = false
) {
  // Config files and build hooks expect cwd to be the project. A separate
  // process also keeps Vite's NODE_ENV, env files and plugin state local.
  let vitePath: string;
  try {
    vitePath = createRequire(join(project, "package.json")).resolve("vite");
  } catch {
    throw new Error("Vite is missing in " + project + ". Install the project dependencies before building.");
  }
  const config = projectConfig(project);
  if (config) console.log("[build] Running Vite config and plugins from " + config);
  else console.log("[build] No vite.config.* found in " + project + ". Using Vite production defaults.");
  const parent = resolve(out ?? tmpdir());
  mkdirSync(parent, { recursive: true });
  const stage = mkdtempSync(join(parent, ".threert-vite-"));
  try {
    const args = [import.meta.filename, entry, stage, vitePath, config ?? ""];
    if (stageApp) args.push("--app");
    const run = spawnSync(process.execPath, args, {
      cwd: project,
      stdio: "inherit",
      windowsHide: true,
      env: { ...process.env, NODE_ENV: "production" },
    });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error("Project Vite build failed in " + project);
    const { publicDir, file, page, root, styles } = JSON.parse(readFileSync(join(stage, "result.json"), "utf8"));
    const dist = join(stage, "dist");
    const bundle = resolve(dist, file);
    if (!lstatSync(dist).isDirectory() || !lstatSync(bundle).isFile())
      throw new Error("Expected a regular Vite output directory and entry");
    requireInside(dist, bundle);
    requireInside(project, root);
    if (page) {
      const built = resolve(dist, page);
      requireInside(dist, built);
      return await link({ dist, entry: bundle, publicDir, page: built, html: readFileSync(built, "utf8") });
    }
    const index = join(root, "index.html");
    const html = lstatSync(index, { throwIfNoEntry: false })?.isFile() ? readFileSync(index, "utf8") : undefined;
    const css =
      styles
        .map((name: string) => {
          const sheet = resolve(dist, name);
          requireInside(dist, sheet);
          return readFileSync(sheet, "utf8");
        })
        .join("\n") || undefined;
    return await link({ dist, entry: bundle, publicDir, html, css });
  } finally {
    if (dirname(stage) === parent) rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function buildProject(entry: string, stage: string, vitePath: string, configFile: string, stageApp: boolean) {
  const mod = await import(pathToFileURL(vitePath).href);
  const vite: ProjectVite = mod.build ? mod : mod.default;
  const rolldown = parseInt(vite.version, 10) >= 8;
  const input = vite.normalizePath(entry);
  const outDir = join(stage, "dist");
  const output = {
    format: "es",
    entryFileNames: "assets/entry.js",
    ...(rolldown ? { codeSplitting: false } : { inlineDynamicImports: true }),
  };
  let root = process.cwd(),
    publicDir: string | undefined;
  const native = {
    name: "threert:native-entry",
    enforce: "pre",
    resolveId(id: string) {
      // Vite's alias plugin runs first, including a project's alias from
      // "three" to "three/webgpu". Other aliases and addons stay with Vite.
      if (/^three(?:\/(?:webgpu|tsl))?$/.test(id) || id === "@threert/three/hybrid") return { id, external: true };
      const dist = /\/node_modules\/three\/build\/three\.(module|webgpu|tsl)(?:\.min)?\.js$/.exec(
        vite.normalizePath(id)
      );
      if (dist) return { id: dist[1] === "module" ? "three" : "three/" + dist[1], external: true };
    },
    transform: {
      order: "pre",
      handler(code: string, id: string) {
        checkScriptOutput(id, dirname(stage), stageApp);
        // Keep source transforms independent of git's Windows checkout mode.
        if (
          process.platform === "win32" &&
          /\.[cm]?[jt]sx?$/.test(id) &&
          !id.includes("/node_modules/") &&
          code.includes("\r\n")
        ) {
          return { code: code.replaceAll("\r\n", "\n"), map: null };
        }
      },
    },
    configResolved(config: ProjectConfig) {
      if (resolve(config.root, config.build.outDir) !== outDir)
        throw new Error("Vite must use the isolated native output directory");
      root = config.root;
      requireInside(process.cwd(), root);
      publicDir = config.publicDir || undefined;
      if (publicDir && existsSync(publicDir)) requireInside(process.cwd(), publicDir);
      // Replace browser multi-page inputs and chunk layout after config
      // merging. Retain the project's plugins, resolver and other options.
      const options = config.build.rolldownOptions ?? config.build.rollupOptions;
      if (!options) throw new Error("Vite did not provide build options for the native entry");
      const current = Array.isArray(options.output) ? options.output[0] : options.output;
      options.input = input;
      options.output = { assetFileNames: current?.assetFileNames, ...output };
    },
  };

  // Vite module IDs always use forward slashes. A project plugin may compare
  // them with paths calculated by fileURLToPath in its bundled ESM config.
  // Scope the adapter to that config, never to Vite itself or to game code.
  const adapter = import.meta.resolve("./hybrid-vite-url.ts");
  const paths =
    process.platform === "win32"
      ? registerHooks({
          resolve(specifier, context, next) {
            if (
              (specifier === "node:url" || specifier === "url") &&
              /\/vite\.config\.[cm]?[jt]s(?:\.timestamp-[^/]+\.mjs)?$/.test(context.parentURL ?? "")
            ) {
              return { shortCircuit: true, url: adapter };
            }
            return next(specifier, context);
          },
        })
      : undefined;
  try {
    const result = await vite.build({
      configFile: configFile || false,
      mode: "production",
      base: "/",
      logLevel: "warn",
      clearScreen: false,
      plugins: [native],
      build: {
        outDir,
        emptyOutDir: false,
        copyPublicDir: false,
        write: true,
        watch: null,
        manifest: false,
        ssrManifest: false,
        ssr: false,
        lib: false,
        cssCodeSplit: false,
        minify: false,
        modulePreload: false,
        reportCompressedSize: false,
        sourcemap: false,
        target: "esnext",
        [rolldown ? "rolldownOptions" : "rollupOptions"]: { input, output },
      },
    });
    const files = [result].flat().flatMap(build => build.output);
    const chunks = files.filter(item => item.type === "chunk");
    const styles = files
      .filter(item => item.type === "asset" && item.fileName.endsWith(".css"))
      .map(item => item.fileName);
    // Vite writes a page under its path from the root, beside pages that plugins may add.
    const page = isPage(entry) ? vite.normalizePath(relative(realpathSync(root), realpathSync(entry))) : undefined;
    if (page && !files.some(item => item.type === "asset" && item.fileName === page))
      throw new Error("Vite did not build the page " + entry + ". It must be inside the Vite root " + root);
    if (page && !chunks.length) throw new Error("Expected a module script in the page " + entry);
    if (chunks.length !== 1 || !chunks[0].isEntry)
      throw new Error("The native Vite entry must produce a single JavaScript chunk");
    writeFileSync(join(stage, "result.json"), JSON.stringify({ root, publicDir, styles, page, file: chunks[0].fileName }));
  } finally {
    paths?.deregister();
  }
}

if (import.meta.main) await buildProject(process.argv[2], process.argv[3], process.argv[4], process.argv[5], process.argv[6] === "--app");
