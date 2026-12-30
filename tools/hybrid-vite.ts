// Run the application's own Vite in production mode. Leave Three.js imports
// for the native linker so the game, its addons and the pass share classes.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
import { stripVTControlCharacters } from "node:util";

export type EntryBundler = "auto" | "esbuild" | "vite";
export interface ViteEntry {
  dist: string;
  entry: string;
  publicDir?: string;
  html?: string;
  /** The built page, when the entry is one. Its scripts run and it links its own styles. */
  page?: string;
  css?: string;
  /** The files of `css`, by their paths in `dist`. */
  styles: string[];
}
/** What a build and what a watching build take. */
export interface ViteOptions {
  /** The imports that the host brings itself, besides three.js. They stay in the code. */
  external?: string[];
  /** Where the temporary folder is made, and what is not to be overwritten from it. */
  out?: string;
  stageApp?: boolean;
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
  build: { outDir: string };
}
interface UserConfig {
  build?: { rolldownOptions?: BundleOptions; rollupOptions?: BundleOptions };
}
type Built = { type: "asset"; fileName: string } | { type: "chunk"; fileName: string; isEntry: boolean };
interface Watcher {
  on(event: "event", listener: (event: { code: string; error?: Error }) => void): void;
}
interface Logger {
  error(message: string, options?: unknown): void;
}
interface ProjectVite {
  version: string;
  normalizePath(path: string): string;
  createLogger(level: string): Logger;
  build(options: Record<string, unknown>): Promise<unknown>;
}
/** What the process that runs the project's Vite is told. */
interface Job {
  entry: string;
  stage: string;
  vite: string;
  config?: string;
  external: string[];
  stageApp?: boolean;
  watch?: boolean;
}
/** What a watching one says. Told of a start, the parent answers when the files of the build before are free. */
type Said = { said: "started" | "built" } | { said: "failed"; error: string };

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

/** A page is built by the project's Vite alone, and is the markup already. */
export function checkPage(entry: string, project?: string, html?: string) {
  if (!isPage(entry)) return;
  if (html) throw new Error("The entry is a page already. Leave out html, or name the script as the entry");
  if (!project) throw new Error("A page is built by its project's Vite. Declare vite in package.json, or name the script as the entry");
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

/** The temporary folder and the process that builds into it. */
function prepare(project: string, entry: string, { external = [], out, stageApp }: ViteOptions, watch = false) {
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
  const job: Job = { entry, stage, vite: vitePath, config, external, stageApp, watch };
  return {
    stage,
    args: [import.meta.filename, JSON.stringify(job)],
    // Config files and build hooks expect cwd to be the project. A separate
    // process also keeps Vite's NODE_ENV, env files and plugin state local.
    how: { cwd: project, windowsHide: true, env: { ...process.env, NODE_ENV: "production" } },
    clean: () => rmSync(stage, { recursive: true, force: true, maxRetries: 3 }),
  };
}

/** A folder that Vite found, as a path in the project. (Vite works in the real path of a linked one.) */
function inProject(project: string, dir: string) {
  const at = relative(realpathSync(project), dir);
  return isAbsolute(at) || at.startsWith("..") ? resolve(dir) : resolve(project, at);
}

function readEntry(project: string, stage: string): ViteEntry {
  const { publicDir: shown, file, page, root, styles } = JSON.parse(readFileSync(join(stage, "result.json"), "utf8"));
  const publicDir = shown && existsSync(shown) ? inProject(project, shown) : undefined;
  const dist = join(stage, "dist");
  const bundle = resolve(dist, file);
  if (!lstatSync(dist).isDirectory() || !lstatSync(bundle).isFile())
    throw new Error("Expected a regular Vite output directory and entry");
  requireInside(dist, bundle);
  requireInside(project, root);
  if (page) {
    const built = resolve(dist, page);
    requireInside(dist, built);
    return { dist, entry: bundle, publicDir, page: built, html: readFileSync(built, "utf8"), styles };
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
  return { dist, entry: bundle, publicDir, html, css, styles };
}

export async function withViteEntry<T>(
  project: string,
  entry: string,
  options: ViteOptions,
  link: (app: ViteEntry) => Promise<T>
) {
  const { stage, args, how, clean } = prepare(project, entry, options);
  try {
    const run = spawnSync(process.execPath, args, { ...how, stdio: "inherit" });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error("Project Vite build failed in " + project);
    return await link(readEntry(project, stage));
  } finally {
    clean();
  }
}

/**
 * Builds again at every change to what the entry imports. `link` takes each build that worked, and `done` hears when it
 * has, or what went wrong. The files of a build are there until `link` is through.
 */
export function watchViteEntry(
  project: string,
  entry: string,
  options: ViteOptions,
  link: (app: ViteEntry) => Promise<void>,
  done: (error?: string) => void
) {
  const { stage, args, how, clean } = prepare(project, entry, options, true);
  const vite = spawn(process.execPath, args, { ...how, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  let ready = false,
    closed = false,
    linking = Promise.resolve();
  async function relink() {
    if (!ready) return;
    let error: string | undefined;
    try {
      await link(readEntry(project, stage));
    } catch (e) {
      error = (e as Error).message;
    }
    // (Where the next build has begun, that is the one to hear about.)
    if (ready && !closed) done(error);
  }
  vite.on("message", async (message: Said) => {
    ready = message.said === "built";
    if (ready) linking = linking.then(relink);
    else if (message.said === "failed") done(message.error);
    else {
      await linking;
      if (vite.connected) vite.send("go");
    }
  });
  const gone = new Promise<void>(end => {
    vite.on("error", e => {
      done(e.message);
      end();
    });
    vite.on("exit", (code, signal) => {
      ready = false;
      if (!closed) done("The project's Vite stopped (" + (code ?? signal) + "). Start again when it can build the project.");
      end();
    });
  });
  return {
    /** Links the last build again, for a change that Vite does not see. */
    rebuild() {
      return (linking = linking.then(relink));
    },
    async dispose() {
      closed = true;
      vite.kill();
      await gone;
      clean();
    },
  };
}

async function buildProject({ entry, stage, vite: vitePath, config: configFile, external, stageApp, watch }: Job) {
  if (watch) process.on("disconnect", () => process.exit());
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
  /** A worker's script is one chunk as well: the engine takes scripts, and loads no modules for them. */
  const workers = rolldown ? { rolldownOptions: { output: { codeSplitting: false } } } : { rollupOptions: { output: { inlineDynamicImports: true } } };
  let root = process.cwd(),
    publicDir: string | undefined,
    files: Built[] = [];
  const native = {
    name: "threert:native-entry",
    enforce: "pre",
    config: {
      // After the project's plugins have had their say. The app is one page and
      // one script, whatever the site has. The other options stay as they are.
      order: "post",
      handler(config: UserConfig) {
        const build = (config.build ??= {});
        const options = build.rolldownOptions ?? build.rollupOptions;
        const current = Array.isArray(options?.output) ? options.output[0] : options?.output;
        build[rolldown ? "rolldownOptions" : "rollupOptions"] = {
          ...options,
          input,
          output: { assetFileNames: current?.assetFileNames, ...output },
        };
      },
    },
    resolveId(id: string) {
      // Vite's alias plugin runs first, including a project's alias from
      // "three" to "three/webgpu". Other aliases and addons stay with Vite.
      if (/^three(?:\/(?:webgpu|tsl))?$/.test(id) || external.includes(id)) return { id, external: true };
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
    },
    async buildStart(this: { addWatchFile(file: string): void }) {
      if (!watch) return;
      say({ said: "started" });
      await once(process, "message");
      // (Vite empties the folder before the first of several builds only.)
      rmSync(outDir, { recursive: true, force: true, maxRetries: 3 });
      // The markup of a script (readEntry), which does not import it.
      const index = join(root, "index.html");
      if (!isPage(entry) && existsSync(index)) this.addWatchFile(index);
    },
    writeBundle(_: unknown, bundle: Record<string, Built>) {
      files = Object.values(bundle);
    },
  };

  const say = (message: Said) => process.send!(message);

  /** Says what was built, for readEntry(). */
  function report() {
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
  }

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
    // A watching build tells its parent of an error, and Vite need not write it as well.
    const customLogger = watch ? Object.assign(vite.createLogger("warn"), { error() {} }) : undefined;
    const result = await vite.build({
      configFile: configFile || false,
      mode: "production",
      base: "/",
      logLevel: "warn",
      ...(customLogger && { customLogger }),
      clearScreen: false,
      plugins: [native],
      worker: workers,
      build: {
        outDir,
        emptyOutDir: false,
        copyPublicDir: false,
        write: true,
        watch: watch ? {} : null,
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
      },
    });
    if (!watch) return report();
    // (A build that fails has an end as well.)
    let failed = false;
    (result as Watcher).on("event", ({ code, error }) => {
      if (code === "START") failed = false;
      else if (code === "ERROR") {
        failed = true;
        say({ said: "failed", error: stripVTControlCharacters(error!.message).trim() });
      } else if (code === "END" && !failed) {
        try {
          report();
          say({ said: "built" });
        } catch (e) {
          say({ said: "failed", error: (e as Error).message });
        }
      }
    });
  } finally {
    paths?.deregister();
  }
}

if (import.meta.main) await buildProject(JSON.parse(process.argv[2]));
