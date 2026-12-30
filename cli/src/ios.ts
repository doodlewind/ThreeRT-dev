// iOS: a .app per game.
//
// A ray traced game (renderer "hybrid") is its package in the player of ThreeRT
// for iPhone, built by iphone/game.ts with an Xcode project and signed for a team.
// It is always for a real device: the simulator's GPU has no ray queries.
//
// Any other is a script in the shell of ios/, built by ios/build.ts with clang,
// for the simulator or, with `--iphone`, for a device, signed with --identity
// and --profile (ios/README.md).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { iphone } from "../../iphone/native.ts";
import { bundle, REPO, stageIdentity } from "./bundle.ts";
import { beyond, packageProject } from "./package.ts";
import type { AppManifest } from "./manifest.ts";

export const label = "iOS Simulator";

export interface IosOptions {
  release?: boolean; iphone?: boolean; identity?: string; profile?: string; device?: string;
  /** Of a ray traced game: who signs, another bundle id for a test, an archive for the App Store, and scripts left to the interpreter. */
  team?: string; id?: string; archive?: boolean; interpreted?: boolean;
}

export function fileName(m: AppManifest, release: boolean) {
  return `${m.name.replace(/[^A-Za-z0-9]+/g, "") || "Game"}${release ? "" : "-dev"}.app`;
}

/** Bundles the game and builds its app. Returns the .app's path. */
export async function build(project: string, m: AppManifest, opts: IosOptions) {
  if (process.platform !== "darwin") throw new Error("iOS apps build on a Mac with Xcode.");
  if (paged(project, m)) return buildTraced(project, m, opts);
  if (opts.archive || opts.team || opts.id || opts.interpreted) throw new Error('--archive, --team, --bundle-id and --interpreted are for ray traced games (renderer "hybrid"). This one is signed with --identity and --profile');
  const release = !!opts.release;
  const staged = await bundle(project, m, { release });
  const app = join(project, "build", opts.iphone ? "iphone" : "ios", fileName(m, release));
  execFileSync("node", [join(REPO, "ios/build.ts"), "--app", staged.out, "--out", app, "--build-dir", join(project, ".threert", "ios"),
    ...(release ? ["--release"] : []),
    ...(opts.iphone ? ["--device", ...(opts.identity ? ["--identity", opts.identity] : []), ...(opts.profile ? ["--profile", opts.profile] : [])] : [])],
  { stdio: "inherit" });
  return app;
}

/** The most that one of these devices cools away, an iPad (iphone/ThreeRT/Page.swift tells each its own). */
export const WATTS = 8;

/** Whether the game is its package. Any other is a script in the shell of ios/, which has no document. */
export const paged = (_project: string, m: AppManifest) => m.renderer === "hybrid";

/** A ray traced game: always the release build, since a frame of it takes seconds without optimization. */
async function buildTraced(project: string, m: AppManifest, opts: IosOptions) {
  if (opts.identity || opts.profile) throw new Error("A ray traced game is signed by Xcode: give --team instead of --identity and --profile");
  const team = opts.team ?? process.env.THREERT_TEAM;
  if (!team) throw new Error(`An iPhone runs signed apps only: --team <your Apple team's id> or THREERT_TEAM in the environment (developer.apple.com › Membership)`);
  const staged = await packageProject(project, m, { out: join(project, ".threert", "bundle"), exclude: beyond(m, WATTS) });
  stageIdentity(project, m, staged.out);
  const name = fileName(m, true), app = join(project, "build/iphone", opts.archive ? name.replace(/app$/, "xcarchive") : name);
  execFileSync("node", [join(REPO, "iphone/game.ts"), "--app", staged.out, "--out", app, "--build-dir", join(project, ".threert", "iphone"),
    "--team", team, ...(opts.id ? ["--id", opts.id] : []), ...(opts.interpreted ? ["--interpreted"] : [])], { stdio: "inherit" });
  return app;
}

interface SimDevice { udid: string; name: string; state: string; isAvailable: boolean }

function simulators(): { runtime: string; device: SimDevice }[] {
  let raw: string;
  try { raw = execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], { encoding: "utf8" }); }
  catch { throw new Error("xcrun simctl is missing. Install Xcode and run xcode-select -s /Applications/Xcode.app."); }
  const { devices } = JSON.parse(raw) as { devices: Record<string, SimDevice[]> };
  return Object.entries(devices).filter(([runtime]) => runtime.includes("SimRuntime.iOS"))
    .flatMap(([runtime, list]) => list.map(device => ({ runtime, device })));
}

/** The simulator to use: the one asked for, else a booted one, else the newest iPhone (booted now). */
export function device(wanted?: string): string {
  const all = simulators();
  if (!all.length) throw new Error("No iOS simulators. Add an iOS runtime in Xcode › Settings › Components.");
  let pick = wanted ? all.find(s => s.device.udid === wanted || s.device.name === wanted) : undefined;
  if (wanted && !pick) throw new Error(`No simulator ${wanted}. Available: ${all.map(s => s.device.name).join(", ")}`);
  pick ??= all.find(s => s.device.state === "Booted");
  pick ??= all.filter(s => s.device.name.startsWith("iPhone")).sort((a, b) => b.runtime.localeCompare(a.runtime, "en", { numeric: true }))[0] ?? all[0];
  if (pick.device.state !== "Booted") {
    console.log(`Booting ${pick.device.name}`);
    execFileSync("xcrun", ["simctl", "boot", pick.device.udid], { stdio: "inherit" });
    try { execFileSync("open", ["-a", "Simulator"]); } catch { /* headless is fine */ }
  }
  return pick.device.udid;
}

export function install(udid: string, app: string) {
  console.log(`Installing ${app}`);
  execFileSync("xcrun", ["simctl", "install", udid, app], { stdio: "inherit" });
}

export function installed(udid: string, m: AppManifest) {
  try { execFileSync("xcrun", ["simctl", "get_app_container", udid, m.id], { stdio: "ignore" }); return true; }
  catch { return false; }
}

/** The simulator shares the Mac's network, so the dev server is reachable as is. */
export function forward(_udid: string, port: number) {
  return `http://127.0.0.1:${port}`;
}

let console_: ChildProcess | undefined;

/** Starts the app from scratch. With a TTY its output (and the game's console) follows. */
export function launch(udid: string, m: AppManifest, dev?: string) {
  const args = ["simctl", "launch", "--terminate-running-process", ...(process.stdout.isTTY ? ["--console-pty"] : []), udid, m.id,
    ...(dev ? ["-threertDev", dev] : [])];
  if (!process.stdout.isTTY) return void execFileSync("xcrun", args, { stdio: "inherit" });
  console_?.kill();
  console_ = spawn("xcrun", args, { stdio: ["ignore", "inherit", "inherit"] });
}

/** Output arrives through launch; nothing to start separately. */
export function logs(_udid: string) { return undefined; }

export function stopLogs() { console_?.kill(); console_ = undefined; }

export function unforward(_udid: string, _port: number) { /* nothing was forwarded */ }

export async function run(project: string, m: AppManifest, opts: IosOptions) {
  if (opts.archive) throw new Error("An archive is not run: threert build ios --archive");
  if (opts.iphone || paged(project, m)) {
    const udid = iphone(opts.device), app = await build(project, m, opts);
    execFileSync("xcrun", ["devicectl", "device", "install", "app", "--device", udid, app], { stdio: "inherit" });
    // With a TTY what the app writes follows.
    execFileSync("xcrun", ["devicectl", "device", "process", "launch", "--device", udid, "--terminate-existing", ...(process.stdout.isTTY ? ["--console"] : []), opts.id ?? m.id], { stdio: "inherit" });
    return;
  }
  const udid = device(opts.device);
  const app = await build(project, m, opts);
  install(udid, app);
  launch(udid, m);
  console.log(`Started ${m.name} in the simulator.`);
}
