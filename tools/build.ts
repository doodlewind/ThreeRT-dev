// Unified ThreeRT build CLI.
//   node tools/build.ts --renderer webgpu [--debug] [--js-only]
//   node tools/build.ts --renderer hybrid [--entry app.ts] [--html index.html] [--bundler auto|vite|esbuild] [--debug] [--js-only]
//   node tools/build.ts --renderer path   [--debug] [--js-only]
//   node tools/build.ts --renderer pixi   [--entry app.ts] [--debug] [--js-only]
//
// `--renderer webgpu` builds the clean native runtime + WebGPU renderer (linking zero path-tracer code).
// `--renderer hybrid` adds ray queries, a Three.js pass and an interactive sample to that host.
// `--renderer path`   builds the hardware path tracer (`renderer/` + native Three.js host `path/`).
// `--renderer pixi`   builds the PixiJS 3D host (`pixi/`: both of the above on one device) and a page for it
//                     (`--entry`, else `pixi/demo`), as out/pixi/{runtime,demo}.js.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { bundleHybridEntry, reconstructionHint, type HybridBuildDefaults } from "./hybrid-entry.ts";
import type { EntryBundler } from "./hybrid-vite.ts";
import { windowsJsc } from "./windows-jsc.ts";
import { buildPixiPage } from "./lib/pixi.ts";
import { hybridChoices, hybridSettingError } from "../packages/three/src/hybrid-settings.ts";
import { hybridValueFlags } from "../cli/src/hybrid-flags.ts";
import { loadManifest, stagedApp, type AppManifest } from "../cli/src/manifest.ts";
import { rendererRequirements } from "../android/catalog/manifest.ts";

const root = join(import.meta.dirname, "..");

type BuildOptions = {
  app?: AppManifest;
  entry?: string;
  html?: string;
  bundler?: EntryBundler;
  out?: string;
  assets?: string;
  base?: string;
  defaults: HybridBuildDefaults;
  analyze?: number;
  analyzeAll?: boolean;
  dlss: boolean;
  fsr: boolean;
  oidn: boolean;
  v8: boolean;
};
function parseArgs(argv: string[]) {
  let renderer: "path" | "webgpu" | "hybrid" | "pixi" = "path";
  let debug = false;
  let jsOnly = false;
  let project: string | undefined;
  const opts: BuildOptions = { defaults: {}, fsr: false, dlss: false, oidn: false, v8: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = a.slice(2).split("=")[0];
    if (a === "--renderer" || a.startsWith("--renderer=")) {
      const v = a === "--renderer" ? argv[++i] : a.slice("--renderer=".length);
      if (v !== "path" && v !== "webgpu" && v !== "hybrid" && v !== "pixi") {
        throw new Error(`unknown --renderer value: ${v} (expected "path", "webgpu", "hybrid" or "pixi")`);
      }
      renderer = v;
    } else if (a === "--project") {
      const dir = argv[++i];
      if (!dir || dir.startsWith("-")) throw new Error("--project requires a project directory");
      project = resolve(dir);
    } else if (a === "--coverage-repair") {
      opts.defaults.coverageRepair = true;
    } else if (a === "--prewarm") {
      opts.defaults.prewarm = true;
    } else if (a === "--entry" || a.startsWith("--entry=")) {
      opts.entry = a === "--entry" ? argv[++i] : a.slice(8);
      if (!opts.entry || opts.entry.startsWith("-")) throw new Error("--entry requires an application source file");
    } else if (a === "--bundler" || a.startsWith("--bundler=")) {
      const v = a === "--bundler" ? argv[++i] : a.slice(10);
      if (v !== "auto" && v !== "vite" && v !== "esbuild") throw new Error("Expected --bundler auto|vite|esbuild");
      opts.bundler = v;
    } else if (a.startsWith("--") && (Object.hasOwn(hybridValueFlags, flag) || ["out", "assets", "html", "base"].includes(flag))) {
      const v = a.includes("=") ? a.slice(a.indexOf("=")+1) : argv[++i];
      if (!v || v.startsWith("--")) throw new Error("--" + flag + " needs a value");
      if (flag === "out" || flag === "html" || flag === "assets" || flag === "base") opts[flag] = resolve(v);
      else {
        const key = hybridValueFlags[flag as keyof typeof hybridValueFlags];
        const value = Object.hasOwn(hybridChoices, key) ? v : Number(v);
        const error = hybridSettingError(key, value, "--" + flag);
        if (error) throw new Error(error);
        Object.assign(opts.defaults, { [key]: value });
      }
    } else if (a === "--analyze") {
      opts.analyze ??= 1;
    } else if (/^--analyze-frames?(?:=|$)/.test(a)) {
      const flag = a.split("=")[0];
      const all = flag === "--analyze-frames";
      if (opts.analyzeAll !== undefined && all !== opts.analyzeAll) {
        throw new Error("Choose either --analyze-frame or --analyze-frames");
      }
      const v = a === flag ? argv[++i] : a.slice(flag.length+1);
      if (!v || !/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 0xffff_ffff) {
        throw new Error(flag+" requires a positive frame number");
      }
      opts.analyze = Number(v);
      opts.analyzeAll = all;
    } else if (a === "--with-fsr") {
      opts.fsr = true;
    } else if (a === "--with-dlss" || a === "--with-oidn") {
      if (a === "--with-dlss") opts.dlss = true;
      else opts.oidn = true;
    } else if (a === "--v8") {
      opts.v8 = true;
    } else if (a === "--debug") {
      debug = true;
    } else if (a === "--js-only") {
      jsOnly = true;
    } else if (a === "-h" || a === "--help") {
      console.log("Usage: node tools/build.ts --renderer <path|webgpu|hybrid|pixi> [--entry app.ts] [--html index.html] [--bundler auto|vite|esbuild] [--analyze] [--analyze-frame N | --analyze-frames N] [--assets dir] [--out dir] [--quality low|medium|high|ultra] [--upscaler auto|off|temporal|fsr|dlss|metalfx] [--denoiser auto|off|spatial|temporal|oidn|dlss-rr|metalfx-denoised] [--effects marked|world] [--ray-sampling sobol|adaptive] [--reflection-samples 0..64] [--diffuse-bounces 1..4] [--shadow-lights 1..11] [--bounces 1..4] [--transparent-layers 1..16] [--transmission-crossings 1..16] [--reflection-mode hardware|screen-first|hit-reuse] [--render-scale value] [--target-fps N] [--max-render-pixels N] [--ray-scale 0.5|1] [--shadow-ray-scale 0.5|1] [--diffuse-ray-scale 0.5|1] [--reflection-ray-scale 0.5|1] [--coverage-repair] [--prewarm] [--with-dlss] [--with-fsr] [--with-oidn] [--debug] [--js-only]");
      console.log("--bundler auto|vite|esbuild runs project Vite config and plugins for declared Vite projects by default. Select esbuild to bypass them.");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (project) {
    if (opts.base) throw new Error("Choose --project or --base");
    const manifest = loadManifest(project);
    opts.app = manifest;
    // Files are addressed from the project, URLs from the declared site root.
    opts.base = resolve(project, manifest.root ?? ".");
    opts.entry ??= resolve(project, manifest.entry);
    if (manifest.assets) opts.assets ??= resolve(project, manifest.assets);
    opts.defaults = { ...manifest.hybrid, ...opts.defaults };
  }
  if (!jsOnly && opts.defaults.upscaler === "fsr") opts.fsr = true;
  if (renderer !== "hybrid" && ((opts.entry && renderer !== "pixi") || opts.html || opts.assets || opts.out || opts.base || opts.fsr || opts.dlss || opts.oidn || Object.keys(opts.defaults).length)) {
    throw new Error("Application and ray tracing options require --renderer hybrid");
  }
  if (opts.analyze && !opts.entry) throw new Error("--analyze requires --entry or a project manifest");
  if (opts.html && !opts.entry) throw new Error("--html requires --entry");
  if (opts.assets && !opts.entry) throw new Error("--assets requires --entry");
  if (opts.bundler && !opts.entry) throw new Error("--bundler requires --entry");
  return { renderer, debug, jsOnly, ...opts };
}

function run(cmd: string, args: string[], cwd: string, env = process.env) {
  const res = spawnSync(cmd, args, { cwd, env, stdio: "inherit" });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function bundleWebGpuJs(renderer: "webgpu" | "hybrid", opts: BuildOptions) {
  const { app, entry, defaults, assets, html, base } = opts;
  const name = entry ? "hybrid-app" : renderer;
  const outDir = opts.out ?? join(root, "out", name + (opts.fsr || opts.dlss || opts.oidn ? "-vendor" : ""));
  mkdirSync(outDir, { recursive: true });

  const rtRes = await build({
    entryPoints: [join(root, "webgpu", "js", "index.ts")],
    bundle: true,
    format: "iife",
    platform: "neutral",
    target: "es2022",
    minify: true,
    legalComments: "none",
    write: false,
    logLevel: "warning",
  });
  const rtPath = join(outDir, "runtime.js");

  const hudPath = join(outDir, "hud.js");
  let hud: Uint8Array | undefined;
  if (renderer === "hybrid") {
    // Trusted, application-independent presentation code. Also package it
    // with the demo host, which accepts separately bundled --script entries.
    const overlay = await build({
      entryPoints: [join(root, "webgpu/entry/hud.ts")],
      bundle: true, format: "iife", platform: "browser", target: "es2020",
      minify: true, legalComments: "none", write: false,
    });
    hud = overlay.outputFiles[0].contents;
  }
  if (entry) {
    const sample = join(outDir, "sample.js");
    const appPath = join(outDir, "app.json");
    for (const target of [rtPath, sample, hudPath, ...(app ? [appPath] : [])]) {
      const existing = lstatSync(target, { throwIfNoEntry: false });
      if (existing && (!existing.isFile() || existing.nlink > 1 || realpathSync(target) === realpathSync(entry))) {
        throw new Error("Choose a dedicated output directory. Refusing to overwrite " + target);
      }
    }
    const source = await bundleHybridEntry(entry, {
      defaults, assets, html, base, out: outDir, bundler: opts.bundler,
      stageApp: !!app, renderer: app && rendererRequirements(app),
    });
    // Publish the matching runtime and application only after the project
    // build, native linking and asset checks have all succeeded.
    writeFileSync(rtPath, rtRes.outputFiles[0].text);
    if (hud) writeFileSync(hudPath, hud);
    writeFileSync(sample, source);
    if (app) {
      const platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : process.platform;
      writeFileSync(appPath, JSON.stringify({ ...stagedApp(app, source), platform }, null, 2) + "\n");
    }
    console.log("[build] Native WebGPURenderer entry " + entry + " -> " + outDir);
    return outDir;
  }

  writeFileSync(rtPath, rtRes.outputFiles[0].text);
  if (hud) writeFileSync(hudPath, hud);
  const sampleRes = await build({
    entryPoints: [join(root, "webgpu", "sample", renderer === "hybrid" ? "hybrid.ts" : "scene.ts")],
    loader: { ".glb": "binary" },
    define: { __THREERT_HYBRID_OPTIONS__: JSON.stringify(defaults) },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    mainFields: ["module", "main"],
    minify: true,
    legalComments: "none",
    write: false,
    logLevel: "warning",
  });
  const samplePath = join(outDir, "sample.js");
  writeFileSync(samplePath, sampleRes.outputFiles[0].text + (renderer === "hybrid" ? reconstructionHint(defaults, "demo") : ""));

  console.log(
    `[build --renderer ${renderer}] JS bundles: runtime.js (${(rtRes.outputFiles[0].contents.length / 1024).toFixed(1)} KiB), ` +
      `sample.js (${(sampleRes.outputFiles[0].contents.length / 1024).toFixed(1)} KiB)`
  );
  return outDir;
}

function targetDir(workspace: string) {
  return resolve(root, workspace, process.env.CARGO_TARGET_DIR || "target");
}

// Stage local development runtimes only when explicitly selected. Portable
// builds never assume that a vendor SDK is installed on the build machine.
function stageVendors(opts: BuildOptions, out: string) {
  if (process.platform !== "win32") return;
  if (opts.fsr) {
    const kit = join(process.env.FSR_SDK!, "Kits/FidelityFX");
    for (const file of ["amd_fidelityfx_loader_vk.dll", "amd_fidelityfx_upscaler_vk.dll"]) {
      copyFileSync(join(kit, "signedbin", file), join(out, file));
    }
    copyFileSync(join(kit, "docs/license.md"), join(out, "FSR-LICENSE.md"));
  }
  if (opts.dlss) {
    const root = process.env.DLSS_SDK!;
    for (const f of ["nvngx_dlss.dll","nvngx_dlssd.dll"]) {
      copyFileSync(join(root, "lib/Windows_x86_64/rel", f), join(out, f));
    }
    copyFileSync(join(root, "LICENSE.txt"), join(out, "DLSS-LICENSE.txt"));
  }
  if (opts.oidn) {
    const root = process.env.OIDN_DIR!;
    const source = join(root, "bin");
    for (const f of readdirSync(source)) if (f.endsWith(".dll")) copyFileSync(join(source, f), join(out, f));
    if (existsSync(join(root,"doc"))) cpSync(join(root, "doc"), join(out, "oidn-notices"), { recursive: true });
  }
}

async function buildWebGpu(renderer: "webgpu" | "hybrid", debug: boolean, jsOnly: boolean, opts: BuildOptions) {
  const out = await bundleWebGpuJs(renderer, opts);
  if (jsOnly) {
    if (opts.analyze) (await import("./hybrid-report.ts")).analyzeHybrid(out, opts.analyze, opts.analyzeAll);
    return;
  }

  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error(`unsupported desktop platform: ${process.platform}`);
  }
  if (opts.fsr && (!windows || process.arch !== "x64" || !process.env.FSR_SDK || !process.env.VULKAN_SDK))
    throw new Error("--with-fsr requires Windows x64, FSR_SDK (2.4) and VULKAN_SDK");
  if (opts.dlss && (!process.env.DLSS_SDK || !process.env.VULKAN_SDK)) throw new Error("--with-dlss requires DLSS_SDK and VULKAN_SDK");
  if (opts.oidn && !process.env.OIDN_DIR) throw new Error("--with-oidn requires OIDN_DIR");
  const env = windows && !opts.v8 ? windowsJsc(root, out) : process.env;
  const cargoArgs = ["build", "--locked"];
  if (renderer === "hybrid") {
    cargoArgs.push("-p", "threert-webgpu-sample");
    if (opts.v8) cargoArgs.push("--no-default-features");
    cargoArgs.push("--features", [
      "hybrid", "audio", opts.fsr && "fsr", opts.dlss && "dlss", opts.oidn && "oidn", opts.v8 && "v8",
    ].filter(Boolean).join(","));
  } else {
    cargoArgs.push("--workspace");
    if (opts.v8) cargoArgs.push("--no-default-features", "--features", "v8");
  }
  if (!debug) cargoArgs.push("--release");
  run("cargo", cargoArgs, join(root, "webgpu"), env);

  const profileDir = debug ? "debug" : "release";
  const suffix = windows ? ".exe" : "";
  const sampleBin = join(targetDir("webgpu"), profileDir, "threert-webgpu-sample" + suffix);
  const shotBin = join(targetDir("webgpu"), profileDir, "webgpu-shot" + suffix);
  // Cargo replaces the same sample binary when the feature set changes.
  // Keep the two hosts alongside their own bundles for subsequent runs.
  const bin = join(out, "threert-" + renderer + suffix);
  copyFileSync(sampleBin, bin);
  console.log(`[build] ${bin} (${formatMiB(statSync(bin).size)})`);
  if (renderer === "hybrid") {
    stageVendors(opts, out);
    if (opts.analyze) (await import("./hybrid-report.ts")).analyzeHybrid(out, opts.analyze, opts.analyzeAll);
    return;
  }
  if (windows) copyFileSync(shotBin, join(out, "webgpu-shot" + suffix));
  console.log(
    `[build --renderer webgpu] binaries (${profileDir}): ` +
      `threert-webgpu-sample=${formatMiB(statSync(sampleBin).size)}, ` +
      `webgpu-shot=${formatMiB(statSync(shotBin).size)}`
  );
}

async function bundlePathJs() {
  const outDir = join(root, "out", "path");
  mkdirSync(outDir, { recursive: true });

  const rtRes = await build({
    entryPoints: [join(root, "path", "js", "index.ts")],
    bundle: true,
    format: "iife",
    platform: "neutral",
    target: "es2022",
    minify: true,
    legalComments: "none",
    write: false,
    logLevel: "warning",
  });
  const rtPath = join(outDir, "runtime.js");
  writeFileSync(rtPath, rtRes.outputFiles[0].text);

  const sampleRes = await build({
    entryPoints: [join(root, "path", "sample", "scene.ts")],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    mainFields: ["module", "main"],
    minify: true,
    legalComments: "none",
    write: false,
    logLevel: "warning",
  });
  const samplePath = join(outDir, "sample.js");
  writeFileSync(samplePath, sampleRes.outputFiles[0].text);

  console.log(
    `[build --renderer path] JS bundles: runtime.js (${(rtRes.outputFiles[0].contents.length / 1024).toFixed(1)} KiB), ` +
      `sample.js (${(sampleRes.outputFiles[0].contents.length / 1024).toFixed(1)} KiB)`
  );
}

async function buildPath(debug: boolean, jsOnly: boolean) {
  await bundlePathJs();
  if (jsOnly) return;

  run("node", [join(root, "tools", "build-runtime.ts")], root);
  const cargoArgs = ["build", "--locked"];
  if (!debug) cargoArgs.push("--release");
  run("cargo", cargoArgs, join(root, "renderer"));

  const profileDir = debug ? "debug" : "release";
  const bin = join(targetDir("renderer"), profileDir, process.platform === "win32" ? "threert-render.exe" : "threert-render");
  console.log(`[build --renderer path] binary (${profileDir}): threert-render=${formatMiB(statSync(bin).size)}`);

  if (process.platform === "darwin" || process.platform === "linux" || process.platform === "win32") {
    const windows = process.platform === "win32";
    const folder = join(root, "out", "path");
    const pathArgs = ["build", "--workspace", "--locked"];
    if (!debug) pathArgs.push("--release");
    run("cargo", pathArgs, join(root, "path"), windows ? windowsJsc(root, folder) : process.env);
    const pathSampleBin = join(targetDir("path"), profileDir, windows ? "threert-path-sample.exe" : "threert-path-sample");
    if (windows) copyFileSync(pathSampleBin, join(folder, "threert-path-sample.exe"));
    console.log(`[build --renderer path] host binary (${profileDir}): threert-path-sample=${formatMiB(statSync(pathSampleBin).size)}`);
  }
}

async function buildPixi(debug: boolean, jsOnly: boolean, entry?: string) {
  const outDir = join(root, "out", "pixi");
  mkdirSync(outDir, { recursive: true });
  await buildPixiPage(join(root, "pixi", "js", "index.ts"), join(outDir, "runtime.js"));
  await buildPixiPage(entry ? resolve(entry) : join(root, "pixi", "demo", "main.ts"), join(outDir, "demo.js"));
  console.log(`[build --renderer pixi] JS bundles: runtime.js (${formatMiB(statSync(join(outDir, "runtime.js")).size)}), demo.js (${formatMiB(statSync(join(outDir, "demo.js")).size)})`);
  if (jsOnly) return;
  run("cargo", ["build", "--locked", ...(debug ? [] : ["--release"])], join(root, "pixi"));
  const profileDir = debug ? "debug" : "release";
  console.log(`[build --renderer pixi] host binary (${profileDir}): threert-pixi=${formatMiB(statSync(join(targetDir("pixi"), profileDir, "threert-pixi")).size)}`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.renderer === "pixi") {
  await buildPixi(opts.debug, opts.jsOnly, opts.entry);
} else if (opts.renderer !== "path") {
  await buildWebGpu(opts.renderer, opts.debug, opts.jsOnly, opts);
} else {
  await buildPath(opts.debug, opts.jsOnly);
}
