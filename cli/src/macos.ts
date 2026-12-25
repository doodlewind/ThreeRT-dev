// macOS: a project as a thing on the desktop, for the host macos-widget (hosts/macos-widget, docs/WIDGETS.md). An app of
// its own: the page (threert package), ThreeRT's scripts, its native library and macos/Widget (Swift). No Xcode project.
//
// The steps are exported for programs with a Swift part of their own around the kit (macos/Widget/README.md).
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as absolute } from "node:path";
import { availableParallelism, homedir } from "node:os";
import { resolve, explain, type Plan } from "../../contracts/resolve.ts";
import { REPO } from "./bundle.ts";
import { loadHost } from "./hosts.ts";
import type { AppManifest } from "./manifest.ts";
import { packageProject } from "./package.ts";

/** The oldest macOS an app of it runs on. */
export const MINIMUM = "14.0";
export const KIT = join(REPO, "macos/Widget/Kit");
const FRAMEWORKS = ["AppKit", "AudioToolbox", "CFNetwork", "CoreAudio", "CoreGraphics", "CoreText", "Foundation", "ImageIO", "IOKit", "IOSurface", "JavaScriptCore", "Metal", "QuartzCore",
  "Security", "SystemConfiguration", "UniformTypeIdentifiers", "WebKit"];

export interface MacOptions { release?: boolean; identity?: string }

/** Quiet unless it fails. */
export function run(what: string, cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const begun = Date.now();
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, cwd: opts.cwd, env: { ...process.env, PATH: `${join(homedir(), ".cargo/bin")}:${process.env.PATH}`, ...opts.env } });
  if (r.status !== 0) {
    const said = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ?? ""}`.split("\n"), errors = said.filter(l => /error/i.test(l));
    throw new Error(`${what} failed\n${(errors.length ? errors : said).slice(0, 40).join("\n")}`);
  }
  console.log(`${what} · ${((Date.now() - begun) / 1000).toFixed(1)} s`);
}
const fresh = (dir: string) => { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); return dir; };

/** runtime.js, three.js, player.js and hud.js for a packaged page, into `out`; the licences beside them. Returns the licences' folder. */
export function scripts(page: string, out: string, work: string, m: { name: string; id: string; version?: string; build?: number }): string {
  const staged = fresh(join(work, "staged"));
  cpSync(page, staged, { recursive: true });
  const { input } = JSON.parse(readFileSync(join(page, "files.json"), "utf8"));
  writeFileSync(join(staged, "app.json"), JSON.stringify({ name: m.name, id: m.id, version: m.version ?? "0.0.0", build: m.build ?? 1, input }));
  run("ThreeRT's scripts", "node", [join(REPO, "android/build.ts"), "--js-only", "--release", "--app", staged, "--build-dir", join(work, "js")]);
  fresh(out);
  for (const file of ["runtime.js", "three.js", "player.js", "hud.js"]) copyFileSync(join(work, "js/assets", file), join(out, file));
  const licences = join(work, "js/assets/licenses");
  copyFileSync(join(REPO, "LICENSE"), join(licences, "ThreeRT.txt"));
  return licences;
}

/** The native library (ios/Shell/threert.h) for this Mac's processors. */
export function library(): string {
  const target = process.env.THREERT_MAC_TARGET_DIR ?? join(REPO, "android/native/target");
  // (inside the checkout, where rustup finds the version it names)
  run("ThreeRT's native library", "cargo", ["rustc", "--locked", "--release", "--lib", "--crate-type", "staticlib", "--target", "aarch64-apple-darwin", "--manifest-path", "android/native/Cargo.toml"],
    { cwd: REPO, env: { CARGO_TARGET_DIR: target, MACOSX_DEPLOYMENT_TARGET: MINIMUM } });
  return join(target, "aarch64-apple-darwin/release/libthreert_android.a");
}

export interface MacApp {
  /** Name.app is made here. */
  out: string;
  work: string;
  name: string;
  id: string;
  version: string;
  build: number;
  /** Swift files; the kit is added. */
  sources: string[];
  /** Not optimised, which takes a few seconds: while you work on the program. */
  draft?: boolean;
  library: string;
  /** Files and folders for Contents/Resources, by their name there. */
  resources: Record<string, string>;
  /** A square PNG. */
  icon?: string;
  frameworks?: string[];
  plist?: Record<string, unknown>;
  /** A property list to sign with instead of the kit's (macos/Widget/Widget.entitlements). Keep its allow-jit: without it JavaScript is only interpreted. */
  entitlements?: string;
  /** A signing identity; without one it is signed for this Mac only. */
  identity?: string;
}

/** A project's name as the name of one file in one folder. */
export const fileName = (name: string) => name.replace(/[/\\:\u0000-\u001f]+/g, " ").replace(/^[\s.]+/, "").trim() || "App";

/** Compiles the program and puts its app together. Returns its path. */
export function macApp(a: MacApp): string {
  const app = join(a.out, `${fileName(a.name)}.app`), contents = join(app, "Contents"), executable = a.name.replace(/[^A-Za-z0-9]/g, "") || "App";
  rmSync(app, { recursive: true, force: true });
  for (const dir of ["MacOS", "Resources"]) mkdirSync(join(contents, dir), { recursive: true });
  const kit = readdirSync(KIT).filter(f => f.endsWith(".swift")).map(f => join(KIT, f));
  run("the program", "xcrun", ["swiftc", ...(a.draft ? ["-Onone", "-whole-module-optimization", "-num-threads", `${Math.min(8, availableParallelism())}`] : ["-O", "-whole-module-optimization"]), "-swift-version", "5", "-parse-as-library", "-enable-bare-slash-regex", "-module-name", `App${executable}`, "-target", `arm64-apple-macos${MINIMUM}`,
    "-import-objc-header", join(REPO, "ios/Shell/threert.h"), ...kit, ...a.sources, a.library,
    ...[...new Set([...FRAMEWORKS, ...a.frameworks ?? []])].flatMap(f => ["-framework", f]), "-lc++", "-liconv", "-lresolv", "-lcompression", "-Xlinker", "-dead_strip", "-o", join(contents, "MacOS", executable)]);
  for (const [name, from] of Object.entries(a.resources)) cpSync(from, join(contents, "Resources", name), { recursive: true });
  if (a.icon) {
    const set = fresh(join(a.work, "AppIcon.iconset"));
    for (const px of [16, 32, 128, 256, 512]) for (const k of [1, 2]) {
      execFileSync("sips", ["-z", `${px * k}`, `${px * k}`, a.icon, "--out", join(set, `icon_${px}x${px}${k > 1 ? "@2x" : ""}.png`)], { stdio: "ignore" });
    }
    execFileSync("iconutil", ["-c", "icns", set, "-o", join(contents, "Resources/AppIcon.icns")]);
  }
  const plist = {
    CFBundleDevelopmentRegion: "en", CFBundleExecutable: executable, CFBundleIdentifier: a.id, CFBundleInfoDictionaryVersion: "6.0", CFBundleName: a.name, CFBundleDisplayName: a.name,
    CFBundlePackageType: "APPL", CFBundleShortVersionString: a.version, CFBundleVersion: String(a.build), CFBundleSupportedPlatforms: ["MacOSX"], LSMinimumSystemVersion: MINIMUM,
    NSHighResolutionCapable: true, NSSupportsAutomaticGraphicsSwitching: true, ...(a.icon ? { CFBundleIconFile: "AppIcon" } : {}), ...a.plist,
  };
  const json = join(a.work, "Info.json");
  writeFileSync(json, JSON.stringify(plist));
  execFileSync("plutil", ["-convert", "xml1", json, "-o", join(contents, "Info.plist")]);
  writeFileSync(join(contents, "PkgInfo"), "APPL????");
  run("its signature", "codesign", ["--force", "--sign", a.identity ?? "-", ...(a.identity ? ["--options", "runtime", "--timestamp"] : ["--timestamp=none"]), "--entitlements", a.entitlements ?? join(KIT, "../Widget.entitlements"), app]);
  return app;
}

/** What the project becomes on `macos-widget`, or an error that says why it cannot. */
export async function plan(m: AppManifest): Promise<Plan> {
  const host = await loadHost("macos-widget"), r = resolve(m as unknown as Record<string, unknown>, host.contract, host.sections);
  if (!r.ok) throw new Error(`${m.name} does not fit macos-widget:\n  ${r.diagnostics.filter(d => d.level === "error").map(explain).join("\n  ")}`);
  for (const note of r.plan.notes) console.log(`note: ${explain(note)}`);
  return r.plan;
}

export async function build(project: string, m: AppManifest, opts: MacOptions): Promise<string> {
  if (process.platform !== "darwin") throw new Error("Mac apps build on a Mac with Xcode's command line tools.");
  const { viewport } = await plan(m);
  const work = join(project, ".threert/macos"), page = await packageProject(project, m, { out: join(work, "app") });
  // How large the page is in its own pixels, and whether it keeps that (macos/Widget/App/main.swift).
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "widget.json"), JSON.stringify({ size: viewport.size, fixed: viewport.fixed }));
  const licences = scripts(page.out, join(work, "page"), work, m);
  const app = macApp({
    out: mkdir(join(project, "build/macos")), work, name: m.name, id: m.id, version: m.version, build: m.build, identity: opts.identity,
    sources: [join(REPO, "macos/Widget/App/main.swift")], library: library(), icon: m.icon ? absolute(project, m.icon) : undefined,
    resources: { app: page.out, page: join(work, "page"), licenses: licences, "widget.json": join(work, "widget.json"), "threert.host.json": join(REPO, "hosts/macos-widget/threert.host.json") },
    // It is on the desktop, not in the Dock. Opened again, it comes to the front.
    plist: { LSUIElement: true },
  });
  return app;
}
const mkdir = (dir: string) => { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); return dir; };

export async function launch(project: string, m: AppManifest, opts: MacOptions) {
  const app = await build(project, m, opts);
  execFileSync("open", ["-n", app], { stdio: "inherit" });
  console.log(app);
}
