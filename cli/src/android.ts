// Android: an APK per game, built by android/build.ts --app, installed and
// launched over adb. The shell's activity keeps its class name; only the
// application id, label, version and icon are the game's.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { isPage, viteProject } from "../../tools/hybrid-vite.ts";
import { bundle, REPO, stageIdentity } from "./bundle.ts";
import { beyond, packageProject } from "./package.ts";
import type { AppManifest } from "./manifest.ts";

export const ACTIVITY = "dev.threert.play.MainActivity";
export const label = "Android";

export function fileName(m: AppManifest, release: boolean) {
  return `${m.name.replace(/[^A-Za-z0-9]+/g, "") || "Game"}${release ? "" : "-dev"}.apk`;
}

/** The most that one of these devices cools away, a handheld with a fan (HybridProfile.java tells each its own). */
export const WATTS = 10;

/**
 * Whether the game is its package (docs/PROJECTS.md), which the APK plays as the library plays a project: with a
 * document, and what the page shows over the canvas. A project of Vite has a page. Any other is a script alone.
 */
export const paged = (project: string, m: AppManifest) =>
  m.renderer === "hybrid" || !!m.html || isPage(m.entry) || !!viteProject(resolve(project, m.entry), project);

/** Bundles the game and builds its APK. Returns the APK's path. */
export async function build(project: string, m: AppManifest, opts: { release?: boolean }) {
  const release = !!opts.release, page = paged(project, m);
  const staged = page ? await packageProject(project, m, { release, out: join(project, ".threert", "bundle"), exclude: beyond(m, WATTS) })
    : await bundle(project, m, { release });
  if (page) stageIdentity(project, m, staged.out);
  const apk = join(project, "build", "android", fileName(m, release));
  execFileSync("node", [join(REPO, "android/build.ts"), "--app", staged.out, "--out", apk, "--build-dir", join(project, ".threert", "android"),
    ...(release ? ["--release"] : [])], { stdio: "inherit" });
  return apk;
}

/** The adb serial to use: the one asked for, or the only device connected. */
export function device(wanted?: string): string {
  let out: string;
  try { out = execFileSync("adb", ["devices"], { encoding: "utf8" }); }
  catch { throw new Error("adb is not on PATH. Install the Android platform tools (android/SETUP.md)."); }
  const ready = out.split("\n").slice(1).map(l => l.trim().split(/\s+/)).filter(([id, state]) => id && state === "device").map(([id]) => id);
  if (wanted) {
    if (!ready.includes(wanted)) throw new Error(`No ready adb device ${wanted}. Connected: ${ready.join(", ") || "none"}`);
    return wanted;
  }
  if (ready.length === 1) return ready[0];
  if (!ready.length) throw new Error("No Android device. Connect one with USB debugging on, or start an emulator (arm64).");
  throw new Error(`Several Android devices (${ready.join(", ")}). Choose one with --device.`);
}

const adb = (serial: string, ...args: string[]) => execFileSync("adb", ["-s", serial, ...args], { encoding: "utf8" });

export function install(serial: string, apk: string) {
  console.log(`Installing ${apk} on ${serial}`);
  execFileSync("adb", ["-s", serial, "install", "-r", apk], { stdio: "inherit" });
}

/** Starts the app from scratch, optionally pointed at a dev server on the device's loopback. */
export function launch(serial: string, m: AppManifest, dev?: string) {
  adb(serial, "shell", "am", "start", "-S", "-n", `${m.id}/${ACTIVITY}`, ...(dev ? ["--es", "dev", dev] : []));
}

/** Lets the device reach the dev server at 127.0.0.1:port. */
export function forward(serial: string, port: number) {
  adb(serial, "reverse", `tcp:${port}`, `tcp:${port}`);
  return `http://127.0.0.1:${port}`;
}

export function unforward(serial: string, port: number) {
  adb(serial, "reverse", "--remove", `tcp:${port}`);
}

export function installed(serial: string, m: AppManifest) {
  return adb(serial, "shell", "pm", "path", m.id).includes("package:");
}

/** The shell's log lines (and the game's console) until Ctrl+C. */
export function logs(serial: string) {
  spawnSync("adb", ["-s", serial, "logcat", "-c"]);
  return spawn("adb", ["-s", serial, "logcat", "-v", "time", "-s", "ThreeRT:V", "AndroidRuntime:E"], { stdio: ["ignore", "inherit", "inherit"] });
}

export function stopLogs() { /* logs() returns its process */ }

export async function run(project: string, m: AppManifest, opts: { release?: boolean; device?: string }) {
  const serial = device(opts.device);
  const apk = await build(project, m, opts);
  install(serial, apk);
  launch(serial, m);
  console.log(`Started ${m.name} on ${serial}.`);
  if (process.stdout.isTTY) { console.log("Logs follow; Ctrl+C stops watching (the app keeps running)."); logs(serial); }
}
