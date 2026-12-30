// threert build web: the project as a page for a browser, in a folder for any web server.
//
//   index.html    the project's page, or an empty one
//   game.js       the game with three.js and everything else it imports, as one ES module
//   hud/          a HUD of components, where that is the one this host draws (docs/HUD.md)
//   <assets>/     the asset folder, under the same path from the site root
import { build, type Plugin } from "esbuild";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join, relative, resolve } from "node:path";
import { explain, resolve as resolveHost } from "../../contracts/resolve.ts";
import { FILES, formatErrors, REPO } from "./bundle.ts";
import { mimeOf } from "./dev.ts";
import { loadHost } from "./hosts.ts";
import { compileHud, shareSource } from "./hud.ts";
import { scriptEntry, type AppManifest } from "./manifest.ts";
import { blankPage, mounts, stageAssets } from "./package.ts";

const HOST = join(REPO, "hosts/browser"), POCKET = join(REPO, "node_modules/@pocketjs/framework/platforms/web");

/** `three` and `@threert/*` are the project's own where it has them, else this checkout's. */
const FALLBACK = [join(REPO, "node_modules")];

export async function buildWeb(project: string, m: AppManifest, opts: { out?: string; release?: boolean } = {}) {
  const { contract } = await loadHost("browser"), found = resolveHost(m, contract), entry = scriptEntry(project, m);
  if (!found.ok) throw new Error(`${m.name} does not run in a browser: ${found.diagnostics.filter(d => d.level === "error").map(explain).join("; ")}`);
  const out = resolve(opts.out ?? join(project, ".threert", "web")), { hud } = found.plan, page = hud && /\.html?$/i.test(hud) ? hud : m.html;
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "hud"), { recursive: true });

  let start = `import ${JSON.stringify(entry)};\n`;
  const plugins: Plugin[] = [];
  if (hud && page !== hud) {
    const made = await compileHud({ game: entry, hud: resolve(project, hud), host: join(HOST, "pocket.host.json"), packages: REPO, work: join(REPO, "out/hud", `${m.id}-web`) });
    copyFileSync(made.pak, join(out, "hud/hud.pak"));
    copyFileSync(join(POCKET, "pocketjs.wasm"), join(out, "hud/pocketjs.wasm"));
    // The game first: its HUD shows what is there.
    start = `${shareSource(made.shared)}${start}import { showHud } from ${JSON.stringify(join(HOST, "hud.ts"))};\nimport hud from "threert:hud";\nshowHud(hud, new URL("hud/", document.baseURI));\n`;
    plugins.push({
      name: "threert-hud",
      setup(b) {
        b.onResolve({ filter: /^threert:hud$/ }, () => ({ path: made.script, namespace: "threert-hud" }));
        b.onLoad({ filter: /.*/, namespace: "threert-hud" }, () => ({ contents: `export default function () {\n${readFileSync(made.script, "utf8")}\n}`, loader: "js" }));
        b.onResolve({ filter: /^pocketjs-web\// }, args => ({ path: join(POCKET, args.path.slice("pocketjs-web/".length)) }));
      },
    });
  } else rmSync(join(out, "hud"), { recursive: true });

  try {
    await build({
      stdin: { contents: start, resolveDir: project, sourcefile: "threert-web.ts", loader: "ts" },
      outfile: join(out, "game.js"), bundle: true, format: "esm", platform: "browser", target: "es2022",
      minify: !!opts.release, keepNames: !opts.release, legalComments: opts.release ? "eof" : "inline", logLevel: "silent",
      loader: Object.fromEntries(FILES.map(ext => [ext, "file"])), assetNames: "_imports/[name]-[hash]",
      define: { "process.env.NODE_ENV": opts.release ? '"production"' : '"development"', "__THREERT__": "false" },
      nodePaths: FALLBACK, plugins, absWorkingDir: project,
      // Before the game runs: `start()` of @threert/three/start tells it by this name that its HUD is there.
      ...plugins.length ? { banner: { js: "globalThis.__threertGame = [];" } } : {},
    });
  } catch (e) { throw new Error(formatErrors(e)); }
  const html = page ? readFileSync(resolve(project, page), "utf8") : blankPage(m.name), script = '<script type="module" src="game.js"></script>\n';
  const end = html.search(/<\/body\s*>/i);
  writeFileSync(join(out, "index.html"), end < 0 ? html + script : html.slice(0, end) + script + html.slice(end));
  stageAssets(project, mounts(project, m), out);
  return { out, hud, script: statSync(join(out, "game.js")).size, files: (readdirSync(out, { recursive: true, withFileTypes: true })).filter(f => f.isFile()).length };
}

/** A folder on this computer's port. */
export function serveFolder(out: string, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    let path = "/";
    try { path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname); } catch { /* not found below */ }
    const file = join(out, path.endsWith("/") ? path + "index.html" : path);
    if (relative(out, file).startsWith("..") || !existsSync(file) || !statSync(file).isFile()) return void res.writeHead(404, { "content-type": "text/plain" }).end(`Not in the game: ${path}\n`);
    res.writeHead(200, { "content-type": mimeOf(file), "content-length": statSync(file).size, "cache-control": "no-store" });
    if (req.method === "HEAD") res.end(); else createReadStream(file).pipe(res);
  });
  return new Promise((ok, fail) => {
    server.once("error", (e: NodeJS.ErrnoException) => fail(e.code === "EADDRINUSE" ? new Error(`Port ${port} is busy. Pass --port <n>.`) : e));
    server.listen(port, "127.0.0.1", () => ok(server));
  });
}
