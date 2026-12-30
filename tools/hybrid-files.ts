// What a module names beside itself, wherever it lies: `new URL("./table.bin", import.meta.url)`. The file goes into the
// package under an address of its own. A worker's script (`new Worker(new URL("./solver.ts", import.meta.url))`) goes there
// as one script with all it imports. Vite does the same for the projects that it builds.
import { build, transform, type BuildOptions, type Loader, type Plugin } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** By their path in the package: a file, or a script that was made of one. */
export type NamedFiles = Map<string, { file: string; script?: string }>;

/** `import.meta.url`, however it is spaced. */
export const USES_ADDRESS = /import\s*\.\s*meta\s*\.\s*url/;

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile();

/**
 * A module's source with its own address put in.
 *
 * @param address the module's address, if it has one in the project
 * @param otherwise what stands for the address of any other
 */
export async function withAddress(file: string, files: NamedFiles, address: string | undefined, otherwise: string) {
  const own = address ?? otherwise, loader = extname(file).replace(/^\.[cm]?/, "") as Loader;
  // (esbuild puts it in, so strings stay as they are. It also takes the comments out and writes every call the same way.)
  const { code } = await transform(readFileSync(file, "utf8"), {
    loader, sourcefile: file, target: "es2022", define: { "import.meta.url": JSON.stringify(own) },
  });
  const named = /(new (?:\w+\.)?Worker\()?new URL\(("(?:[^"\\]|\\.)*"), ("(?:[^"\\]|\\.)*")\)/g;
  let made = "", at = 0;
  for (const { 0: all, 1: worker = "", 2: name, 3: base, index } of code.matchAll(named)) {
    const path = resolve(dirname(file), decodeURI(JSON.parse(name).split(/[?#]/, 1)[0]));
    if (JSON.parse(base) !== own || /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(JSON.parse(name)) || !isFile(path)) continue;
    let to: string;
    if (worker) to = await workerScript(path, files);
    else if (address) {
      // It has its own address already.
      files.set(decodeURIComponent(new URL(JSON.parse(name), own).pathname), { file: path });
      continue;
    } else files.set(to = placed(path, basename(path)), { file: path });
    made += code.slice(at, index) + `${worker}new URL(${JSON.stringify(new URL(encodeURI(to), own))})`;
    at = index + all.length;
  }
  return made + code.slice(at);
}

/** An address in the package for a file from anywhere. */
const placed = (file: string, name: string) => `/_files/${createHash("sha256").update(file).digest("hex").slice(0, 8)}/${name}`;

/** Makes one script of a worker's module, and returns its path in the package. */
async function workerScript(file: string, files: NamedFiles) {
  const path = placed(file, basename(file, extname(file)) + ".js");
  // (A worker may start another one of itself.)
  if (files.has(path)) return path;
  files.set(path, { file });
  const own = "self.location.href";
  const plugin: Plugin = {
    name: "worker-files",
    setup(build) {
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async ({ path: module }) => {
        if (!USES_ADDRESS.test(readFileSync(module, "utf8"))) return;
        return { contents: await withAddress(module, files, undefined, "http://localhost" + path), loader: "js" };
      });
      // It draws nothing: this is three.js itself, without the renderer of the page.
      build.onResolve({ filter: /^three(\/webgpu|\/tsl)?$/ }, ({ path }) => ({ path: fileURLToPath(import.meta.resolve(path)) }));
    },
  };
  const options: BuildOptions = {
    entryPoints: [file], bundle: true, platform: "browser", target: "es2022", minify: true, legalComments: "none", write: false,
    logLevel: "silent", define: { "import.meta.url": own }, loader: { ".wasm": "binary", ".glb": "binary", ".wgsl": "text", ".glsl": "text" }, plugins: [plugin],
  };
  const script = async (format: "iife" | "esm") => (await build({ ...options, format })).outputFiles![0].text;
  // (The runtime takes a module in one piece as well, which is the only form for one that waits at its top level.)
  const text = await script("iife").catch(e => {
    if (!/top-level await/i.test(e.message)) throw e;
    return script("esm");
  });
  files.set(path, { file, script: text });
  return path;
}
