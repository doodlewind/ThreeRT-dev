// Desktop builds use the native WebGPU host. Keep project-relative source paths
// intact when invoking the repository's build script from another directory.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadManifest } from "./manifest.ts";
import { REPO } from "./bundle.ts";
import type { Args } from "../threert.ts";
import { hybridValueFlags } from "./hybrid-flags.ts";

export const desktopValueFlags = ["bundler", ...Object.keys(hybridValueFlags), "analyze-frame", "analyze-frames"];
const toggles = ["coverage-repair", "prewarm", "with-dlss", "with-fsr", "with-oidn", "debug", "js-only", "analyze"];

export function desktopArgs({ flags, _ }: Args) {
  const source = _[1] && /\.(?:[cm]?[jt]sx?|html?)$/i.test(_[1]) ? _[1] : undefined;
  if (_[0] !== "build" || _[1] && _[1] !== "desktop" && !source || _.length > 2 || flags.get("renderer") !== "hybrid") {
    throw new Error("Use threert build [desktop] --renderer hybrid for desktop WebGPURenderer projects");
  }
  const value = (key: string) => {
    const v = flags.get(key);
    if (v === undefined) return;
    if (typeof v !== "string" || !v) throw new Error("--" + key + " needs a value");
    return v;
  };
  const params = ["--renderer", "hybrid"];
  for (const key of flags.keys()) {
    if (toggles.includes(key)) {
      if (flags.get(key) !== true) throw new Error("--" + key + " takes no value");
      params.push("--" + key);
    } else if (desktopValueFlags.includes(key)) {
      params.push("--" + key, value(key)!);
    } else if (!["project", "renderer", "out", "entry", "html", "assets", "release"].includes(key)) {
      throw new Error("Unknown desktop build option --" + key);
    }
  }
  if (flags.has("debug") && flags.has("release")) throw new Error("Choose --debug or --release");
  const project = resolve(value("project") ?? ".");
  if (source && flags.has("entry")) throw new Error("Use either a positional source file or --entry");
  const explicit = value("entry") ?? source;
  // An explicit project keeps its settings even when the entry is overridden.
  const useProject = flags.has("project") || !explicit;
  const manifest = useProject && (existsSync(join(project, "threert.json")) || (!explicit && flags.has("project")))
    ? loadManifest(project) : undefined;
  const entry = explicit ?? manifest?.entry;
  const html = value("html");
  if (html && !entry) throw new Error("--html requires a desktop entry");
  const assets = value("assets") ?? manifest?.assets;
  const out = value("out");
  if (entry) {
    // Discover nested app packages unless the caller chose a project boundary.
    if (manifest) params.push("--project", project);
    else if (flags.has("project")) params.push("--base", project);
    params.push("--entry", resolve(project, entry));
    const vendor = flags.has("with-fsr") || flags.has("with-dlss") || flags.has("with-oidn") ||
      (!flags.has("js-only") && (value("upscaler") ?? manifest?.hybrid?.upscaler) === "fsr");
    params.push("--out", out ? resolve(out) : join(project, ".threert", vendor ? "desktop-vendor" : "desktop"));
  } else if (out) params.push("--out", resolve(out));
  if (assets) params.push("--assets", resolve(project, assets));
  if (html) params.push("--html", resolve(project, html));
  return params;
}

export function buildDesktop(args: Args) {
  const result = spawnSync(process.execPath, [join(REPO, "tools", "build.ts"), ...desktopArgs(args)], {
    cwd: REPO, stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Desktop build failed");
}
