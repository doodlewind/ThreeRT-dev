// threert dev android|ios: the game's code and files from a server on this
// computer, rebuilt and relaunched on every save.
//
// The app on the device is a development build of the game's own shell (same
// id, name, icon and input). Started with a dev server address it reads
// game.js, the page and every file from that server instead of from inside the
// app, so a change to them needs no reinstall. The shell itself is
// rebuilt only when what it bakes in changes: threert.json, the icon, the
// splash image or the ThreeRT checkout (or with --rebuild).
import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, watch as watchFiles, writeFileSync, mkdirSync, createReadStream, type FSWatcher } from "node:fs";
import { join, resolve, relative } from "node:path";
import { REPO, watch } from "./bundle.ts";
import { shellConfig, type AppManifest } from "./manifest.ts";
import { beyond, excluded, watchPackage, type Built } from "./package.ts";

export interface Target {
  label: string;
  /** The most that one of these devices cools away. */
  WATTS: number;
  /** Whether the game is its package here, and not a script alone. */
  paged(project: string, m: AppManifest): boolean;
  device(wanted?: string): string;
  build(project: string, m: AppManifest, opts: { release?: boolean }): Promise<string>;
  install(id: string, path: string): void;
  installed(id: string, m: AppManifest): boolean;
  forward(id: string, port: number): string;
  unforward(id: string, port: number): void;
  launch(id: string, m: AppManifest, project: string, dev?: string): void;
  logs(id: string): ChildProcess | undefined;
  stopLogs(): void;
}

/** At least what the apps know of their own files. A picture made of SVG, or a style sheet, is one only by its type. */
const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css", svg: "image/svg+xml", wasm: "application/wasm",
  js: "text/javascript", mjs: "text/javascript", json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  ktx2: "image/ktx2", glb: "model/gltf-binary", gltf: "model/gltf+json", bin: "application/octet-stream", hdr: "image/vnd.radiance",
  mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4", txt: "text/plain", woff2: "font/woff2", ttf: "font/ttf",
};

export const mimeOf = (file: string) => MIME[file.slice(file.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

/** What the dev server has: the last good build, and not the files that the device never reads. */
export interface Site extends Built { project: string; without: RegExp[] }

/** The file a dev-server path names: the build's first, then those of the folders, the last one's first. */
export function resolveDevPath({ project, out, folders, without }: Site, url: string): string | undefined {
  let path: string;
  try { path = decodeURIComponent(new URL(url, "http://x").pathname).replace(/^\/+/, ""); }
  catch { return undefined; }
  const parts = path.split("/");
  if (!path || parts.some(p => !p || p === "." || p === ".." || p.startsWith(".")) || path.includes("\\") || path.includes("\0")) return undefined;
  const candidates = [join(out, path)];
  for (const { from, at } of folders.toReversed()) {
    const dir = at.replace(/^\.\//, "").replace(/([^/])$/, "$1/");
    if (!path.startsWith(dir)) continue;
    const file = join(from, path.slice(dir.length)), name = relative(project, file).replaceAll("\\", "/");
    if (!without.some(is => is.test(name))) candidates.push(file);
  }
  return candidates.find(file => existsSync(file) && statSync(file).isFile());
}

export function serve(site: Site, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const file = req.method === "GET" || req.method === "HEAD" ? resolveDevPath(site, req.url ?? "/") : undefined;
    if (!file) {
      res.writeHead(404, { "content-type": "text/plain" }).end(`Not in the game: ${req.url}\n`);
      if (!req.url?.endsWith("favicon.ico")) console.log(`  404 ${req.url}`);
      return;
    }
    res.writeHead(200, { "content-type": mimeOf(file), "content-length": statSync(file).size, "cache-control": "no-store" });
    if (req.method === "HEAD") return void res.end();
    createReadStream(file).pipe(res);
  });
  return new Promise((ok, fail) => {
    server.once("error", (e: NodeJS.ErrnoException) => fail(e.code === "EADDRINUSE" ? new Error(`Port ${port} is busy. Pass --port <n>.`) : e));
    server.listen(port, "127.0.0.1", () => ok(server));
  });
}

/** What the installed development shell was built from. */
function shellStamp(project: string, m: AppManifest, platform: string, paged: boolean) {
  // A package's player is in the app, and so is three.js, with ray tracing or without.
  const hash = createHash("sha256").update(platform).update(JSON.stringify([shellConfig(m), paged && m.renderer === "hybrid" ? "hybrid" : paged]));
  if (m.icon) hash.update(readFileSync(resolve(project, m.icon)));
  if (typeof m.splash === "object" && m.splash.image) hash.update(readFileSync(resolve(project, m.splash.image)));
  try { hash.update(execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" })); } catch { /* not a checkout */ }
  return hash.digest("hex").slice(0, 16);
}

export async function dev(project: string, m: AppManifest, target: Target, opts: { device?: string; port: number; rebuild?: boolean }) {
  const id = target.device(opts.device);
  const platform = target.label.startsWith("iOS") ? "ios" : "android", paged = target.paged(project, m);
  const stampFile = join(project, ".threert", `${platform}-dev-shell.json`);
  const stamp = shellStamp(project, m, platform, paged);
  const previous = existsSync(stampFile) ? JSON.parse(readFileSync(stampFile, "utf8")) as Record<string, string> : {};
  if (opts.rebuild || previous[id] !== stamp || !target.installed(id, m)) {
    console.log(`Building the development app for ${target.label}`);
    target.install(id, await target.build(project, m, { release: false }));
    mkdirSync(join(project, ".threert"), { recursive: true });
    writeFileSync(stampFile, JSON.stringify({ ...previous, [id]: stamp }, null, 2) + "\n");
  } else console.log(`The development app on ${target.label} is current`);

  const out = join(project, ".threert", "dev");
  // (A script finds the assets where the project has them. Where a page does is known when it is built.)
  const site: Site = { project, out, without: paged ? excluded(beyond(m, target.WATTS)).map(({ is }) => is) : [],
    folders: !paged && m.assets ? [{ from: resolve(project, m.assets), at: m.assets }] : [] };
  const server = await serve(site, opts.port);
  const url = target.forward(id, opts.port);
  console.log(`Serving ${relative(process.cwd(), project) || "."} at http://127.0.0.1:${opts.port}`);
  const logs = target.logs(id);

  let timer: NodeJS.Timeout | undefined, launches = 0, builds = false;
  const reload = (why: string) => {
    clearTimeout(timer);
    // A build that failed leaves no script to start with. The game that runs goes on.
    if (!builds) return;
    timer = setTimeout(() => {
      console.log(launches++ ? `\n${why}: reloading ${m.name}` : `Starting ${m.name}`);
      try { target.launch(id, m, project, url); } catch (e) { console.error(`  could not launch: ${(e as Error).message}`); }
    }, 120);
  };
  const assets = new Map<string, FSWatcher>();
  const follow = () => {
    for (const { from } of site.folders) if (!assets.has(from)) assets.set(from, watchFiles(from, { recursive: true }, (_e, name) => {
      if (name && !String(name).split(/[\\/]/).some(p => p.startsWith("."))) reload(`${relative(project, from)}/${name} changed`);
    }));
  };
  follow();
  const built = (error?: string, build?: Built) => {
    builds = !error;
    if (error) console.error(`\nThe game does not build:\n${error}\n(waiting for the next save)`);
    if (build) { Object.assign(site, build); follow(); }
    reload("Code changed");
  };
  const ctx = await (paged ? watchPackage(project, m, out, built) : watch(project, m, out, built));
  // (A build that fails has said so above.)
  const page = paged && m.html ? watchFiles(resolve(project, m.html), () => { ctx.rebuild().catch(() => {}); }) : undefined;
  const manifest = watchFiles(join(project, "threert.json"), () =>
    console.log("\nthreert.json changed. Restart threert dev to rebuild the app with it."));

  console.log("Save a file to reload. Ctrl+C stops.");
  await new Promise<void>(done => process.once("SIGINT", () => done()));
  clearTimeout(timer);
  for (const watcher of assets.values()) watcher.close();
  page?.close(); manifest.close();
  logs?.kill();
  target.stopLogs();
  try { target.unforward(id, opts.port); } catch { /* the device went away */ }
  await ctx.dispose();
  server.close();
  process.exit(0);
}
