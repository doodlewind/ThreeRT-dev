// iOS: a .app per game, for the simulator or, with `--iphone`, for a device.
//
// A game with a page, or with ray tracing (renderer "hybrid"), is its package in
// the player of ThreeRT for iPhone, built by iphone/game.ts with an Xcode project.
// Xcode signs it for a team where it is for a device. A ray traced game always is:
// the simulator's GPU has no ray queries.
//
// Any other is a script in the shell of ios/, built by ios/build.ts with clang and
// signed for a device with --identity and --profile (ios/README.md).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { iphone } from "../../iphone/native.ts";
import { bundle, REPO, stageIdentity } from "./bundle.ts";
import { beyond, packageProject, paged } from "./package.ts";
import type { AppManifest } from "./manifest.ts";

export { paged };

export const label = "iOS Simulator";

export interface IosOptions {
  release?: boolean; iphone?: boolean; identity?: string; profile?: string; device?: string;
  /** Of a game that is its package: who signs, another bundle id for a test, an archive for the App Store, and scripts left to the interpreter. */
  team?: string; id?: string; archive?: boolean; interpreted?: boolean;
}

export function fileName(m: AppManifest, release: boolean) {
  return `${m.name.replace(/[^A-Za-z0-9]+/g, "") || "Game"}${release ? "" : "-dev"}.app`;
}

/** Bundles the game and builds its app. Returns the .app's path. */
export async function build(project: string, m: AppManifest, opts: IosOptions) {
  if (process.platform !== "darwin") throw new Error("iOS apps build on a Mac with Xcode.");
  if (paged(project, m)) return buildPackage(project, m, opts);
  if (opts.archive || opts.team || opts.id || opts.interpreted) throw new Error('--archive, --team, --bundle-id and --interpreted are for games with a page or ray tracing. This one is signed with --identity and --profile');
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

/**
 * Where a project keeps the WebAssembly modules that its game uses, for the build that compiles them (tools/tsn/build.ts).
 * The simulator writes each one here when the game loads it: what a script makes one of is nowhere to be read.
 */
const WASM = "threert-wasm";

/** Whether the app is for a real iPhone. */
const forDevice = (m: AppManifest, opts: IosOptions) => m.renderer === "hybrid" || !!opts.iphone || !!opts.archive;

/** A game that is its package. For a device it is always the release build. */
async function buildPackage(project: string, m: AppManifest, opts: IosOptions) {
  if (opts.identity || opts.profile) throw new Error("A game with a page or ray tracing is signed by Xcode: give --team instead of --identity and --profile");
  const device = forDevice(m, opts), release = device || !!opts.release, team = opts.team ?? process.env.THREERT_TEAM;
  if (!device && (opts.team || opts.id || opts.interpreted)) throw new Error("--team, --bundle-id and --interpreted are for a real iPhone: add --iphone");
  if (device && !team) throw new Error(`An iPhone runs signed apps only: --team <your Apple team's id> or THREERT_TEAM in the environment (developer.apple.com › Membership)`);
  const compiled = device && !opts.interpreted;
  const staged = await packageProject(project, m, { release, compiled, out: join(project, ".threert", "bundle"), exclude: beyond(m, WATTS) });
  stageIdentity(project, m, staged.out);
  const wasm = join(project, WASM);
  const name = fileName(m, release), app = join(project, "build", device ? "iphone" : "ios", opts.archive ? name.replace(/app$/, "xcarchive") : name);
  execFileSync("node", [join(REPO, "iphone/game.ts"), "--app", staged.out, "--out", app, "--build-dir", join(project, ".threert", device ? "iphone" : "simulator"),
    ...(device ? ["--team", team!, ...(opts.id ? ["--id", opts.id] : []), ...(!compiled ? ["--interpreted"] : existsSync(wasm) ? ["--wasm", wasm] : [])] : ["--simulator", ...(release ? [] : ["--dev"])])], { stdio: "inherit" });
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
export function launch(udid: string, m: AppManifest, project: string, dev?: string) {
  // (simctl hands these on without their prefix. The compiled game has no SIMD: a library that asks gets the same answer
  // here, and loads the module it will load there.)
  const env = { ...process.env, SIMCTL_CHILD_THREERT_WASM: join(project, WASM), SIMCTL_CHILD_JSC_useWasmSIMD: "0" };
  const args = ["simctl", "launch", "--terminate-running-process", ...(process.stdout.isTTY ? ["--console-pty"] : []), udid, m.id,
    ...(dev ? ["-threertDev", dev] : [])];
  if (!process.stdout.isTTY) return void execFileSync("xcrun", args, { stdio: "inherit", env });
  console_?.kill();
  console_ = spawn("xcrun", args, { stdio: ["ignore", "inherit", "inherit"], env });
}

/** Output arrives through launch; nothing to start separately. */
export function logs(_udid: string) { return undefined; }

export function stopLogs() { console_?.kill(); console_ = undefined; }

export function unforward(_udid: string, _port: number) { /* nothing was forwarded */ }

export async function run(project: string, m: AppManifest, opts: IosOptions) {
  if (opts.archive) throw new Error("An archive is not run: threert build ios --archive");
  if (forDevice(m, opts)) {
    const udid = iphone(opts.device), app = await build(project, m, opts);
    execFileSync("xcrun", ["devicectl", "device", "install", "app", "--device", udid, app], { stdio: "inherit" });
    // With a TTY what the app writes follows.
    execFileSync("xcrun", ["devicectl", "device", "process", "launch", "--device", udid, "--terminate-existing", ...(process.stdout.isTTY ? ["--console"] : []), opts.id ?? m.id], { stdio: "inherit" });
    return;
  }
  const udid = device(opts.device);
  const app = await build(project, m, opts);
  install(udid, app);
  launch(udid, m, project);
  console.log(`Started ${m.name} in the simulator.`);
}
