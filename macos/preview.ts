/** Open a trusted local package in an isolated copy of the installed library.
 * No registration, system URL handler, remote catalog, publisher token or upload.
 * Only packages served from a reserved .invalid origin are accepted. */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { join, resolve, sep } from "node:path";

type Item = { bytes: number; sha256: string };
type Index = { format: number; id: string; version: string; files: Record<string, Item> };
export type LocalPreview = { project: string; pack: string; repo: string; data: string; entry?: string };

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function checkedFile(root: string, name: string) {
  const path = join(root, name);
  if (name.split("/").some(s => !s || s === "." || s === "..") || name.includes("\\") ||
      !lstatSync(path).isFile() || !realpathSync(path).startsWith(root + sep)) throw Error("Invalid package path");
  return path;
}

// Replacing the file, rather than following a destination symlink, keeps
// successive trial builds private even in a damaged preview folder.
function atomic(path: string, data: string | Uint8Array) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, data, { flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function prepare({ project, pack, repo, data, entry }: LocalPreview) {
  if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(repo) ||
      (entry && !/^[a-z0-9][a-z0-9-]{0,47}(\/[a-z0-9][a-z0-9-]{0,47}){0,3}$/.test(entry)))
    throw Error("Invalid repository or entry");
  const manifest = JSON.parse(readFileSync(join(project, "threert.json"), "utf8"));
  const address = new URL(manifest.package);
  if (address.href !== manifest.package || !/^https:\/\/[a-z0-9.-]+\.invalid\/([\w.-]+\/)*$/.test(address.href)) throw Error("Use a local .invalid package origin");
  const root = realpathSync(pack);
  const index = readFileSync(checkedFile(root, "files.json"));
  const { id, version, files, format } = JSON.parse(index.toString()) as Index;
  if (format !== 1 || !files || !id || !version || id !== manifest.id || version !== manifest.version || !files["game.js"] || !files["index.html"])
    throw Error("Project and package do not match");

  const profile = resolve(data);
  mkdirSync(profile, { recursive: true });
  const marker = join(profile, ".threert-preview"), owner = JSON.stringify({ repo, id, origin: address.href });
  if (!lstatSync(profile).isDirectory()) throw Error("Expected a dedicated test folder");
  if (readdirSync(profile).length === 0) writeFileSync(marker, owner, { flag: "wx" });
  if (!existsSync(marker) || !lstatSync(marker).isFile() || readFileSync(marker, "utf8") !== owner) throw Error("Select an empty test folder for this project");
  const support = join(profile, "support"), blobs = join(support, "Blobs"), packages = join(support, "packages");
  for (const dir of [support, blobs, packages]) {
    mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw Error("Expected an isolated library");
  }
  let total = 0;
  for (const [name, item] of Object.entries(files)) {
    const bytes = readFileSync(checkedFile(root, name));
    if (bytes.length !== item.bytes || sha(bytes) !== item.sha256) throw Error("Mismatched file " + name);
    const dest = join(blobs, item.sha256);
    if (!existsSync(dest)) writeFileSync(dest, bytes, { flag: "wx" });
    else if (!lstatSync(dest).isFile() || sha(readFileSync(dest)) !== item.sha256) throw Error("Damaged test library");
    total += bytes.length;
  }
  const title = {
    repo, name: manifest.name ?? id, summary: manifest.description ?? "", version, input: manifest.input,
    renderer: typeof manifest.renderer === "string" ? manifest.renderer : "webgpu", resolution: manifest.resolution,
    package: address.href, installed: sha(index), installedURL: new URL("files.json", address).href,
    installedVersion: version, bytes: total, featured: false
  };
  atomic(join(packages, repo.replace("/", "__") + ".files.json"), index);
  atomic(join(support, "projects.json"), JSON.stringify([title]));
  const link = "threert://github.com/" + repo + (entry ? "/open/" + entry : "");
  return { profile, root, prefix: address.pathname, link };
}

/** Serve optional digest-named files exclusively on this project's package path.
 * Never expose the work tree or accept commands over HTTP. */
export function optionalFiles(root: string, prefix: string): RequestListener {
  return (req, res) => {
    try {
      if (!req.url?.startsWith(prefix) || !["GET", "HEAD"].includes(req.method ?? "")) throw Error();
      const rel = req.url.slice(prefix.length);
      if (!/^(?:[a-z0-9_-]+\/){0,5}[a-f0-9]{64}\.(bin|json)$/.test(rel)) throw Error();
      const path = checkedFile(root, rel);
      // Only local requests from the client can reach optional objects.
      if (!req.headers.host?.match(/^127[.]0[.]0[.]1:[0-9]+$/) || req.headers.origin) throw Error();
      res.writeHead(200, {
        "Content-Length": lstatSync(path).size, "Cache-Control": "no-store",
        "Content-Type": rel.endsWith(".json") ? "application/json" : "application/octet-stream"
      });
      if (req.method === "HEAD") res.end();
      else createReadStream(path).on("error", () => res.destroy()).pipe(res);
    } catch { res.writeHead(404).end(); }
  };
}

export async function launch(options: LocalPreview, fixture?: RequestListener) {
  const { root, prefix, profile, link } = prepare(options);
  const app = join(import.meta.dirname, "build/ThreeRT.app/Contents/MacOS/threert-client");
  if (!existsSync(app)) throw Error("Build the macOS client first with node macos/build.ts");
  const server = createServer(fixture ?? optionalFiles(root, prefix));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No local port");
    console.log("Opening", link, "with a private library in", profile);
    const env = { ...process.env, THREERT_DATA: profile, THREERT_INSTALLED: "1",
      THREERT_OPEN: link, THREERT_TEST_PORT: String(address.port) };
    const child = spawn(app, [], { env, stdio: "inherit" });
    const stop = () => { child.kill(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const [code, signal] = await once(child, "exit");
      if (code && !signal) throw Error("Client exited with " + code);
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

if (import.meta.main) {
  const [project, pack, repo, data, entry] = process.argv.slice(2);
  if (!data) throw Error("Usage: node macos/preview.ts PROJECT PACKAGE OWNER/REPO TEST_FOLDER [ENTRY]");
  await launch({ project, pack, repo, data, entry });
}
