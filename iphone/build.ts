// Builds ThreeRT for iPhone (iphone/README.md): the page's JavaScript as the Android client has it, the native page
// (android/native) as a static library for the SDK, the asset catalog, then the SwiftUI app with xcodegen and
// xcodebuild.
//
//   node iphone/build.ts [--version 0.6.0] [--build 7]                 simulator app (no signing) -> build/ThreeRT-sim.app
//   node iphone/build.ts --run [--simulator <udid or name>]            … installed and launched on a simulator
//   node iphone/build.ts --device [--install [<udid>]] [--launch]      signed for the team's devices -> build/ThreeRT.app,
//                                                                      installed on a connected iPhone (opened with --launch)
//   node iphone/build.ts --device --archive <path.xcarchive>           the signed archive (iphone/testflight.ts uploads it)
//   [--skip-js] [--skip-cargo]                                         reuse build/page or the static library
//
//   THREERT_TEAM        the signing team (default 9FDAZCRAN3, TypeSafe Limited)
//   THREERT_BUNDLE_ID   the bundle id (default dev.threert.ios, the app on TestFlight; a personal team needs its own)
//   THREERT_ASC_KEY / THREERT_ASC_KEY_ID / THREERT_ASC_ISSUER   an App Store Connect API key (Admin): xcodebuild signs
//                       through it, registering devices and making certificates and profiles as needed
//   THREERT_IOS_TARGET_DIR   cargo's target directory (default android/native/target)
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { nativeThree } from "../android/tools/three-plugin.ts";
import { appIcon } from "../brand/draw.ts";

const here = import.meta.dirname;
const root = resolve(here, "..");
const argv = process.argv.slice(2);
const option = (name: string) => { const i = argv.indexOf(name); return i >= 0 && !argv[i + 1]?.startsWith("--") ? argv[i + 1] : undefined; };
const flag = (name: string) => argv.includes(name);
const device = flag("--device");
const archive = option("--archive");
if (flag("--archive") && (!device || !archive)) throw new Error("--archive <path.xcarchive> goes with --device");
const version = option("--version") ?? "0.6.0";
const buildNumber = option("--build") ?? "1";
const team = process.env.THREERT_TEAM ?? "9FDAZCRAN3";
const bundleId = process.env.THREERT_BUNDLE_ID ?? "dev.threert.ios";
const out = join(here, "build");
const run = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  execFileSync(cmd, args, { stdio: "inherit", cwd: opts.cwd ?? root, env: opts.env ?? process.env });
const read = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const ascAuth = process.env.THREERT_ASC_KEY && process.env.THREERT_ASC_KEY_ID && process.env.THREERT_ASC_ISSUER
  ? ["-authenticationKeyPath", process.env.THREERT_ASC_KEY, "-authenticationKeyID", process.env.THREERT_ASC_KEY_ID, "-authenticationKeyIssuerID", process.env.THREERT_ASC_ISSUER]
  : [];
mkdirSync(out, { recursive: true });

// 1. The page's JavaScript: the Android client's bundles and catalog, the hybrid three.js (as macos/build.ts).
const page = join(out, "page");
if (!flag("--skip-js")) {
  const js = join(out, "js");
  run("node", [join(root, "android/build.ts"), "--js-only", "--build-dir", js, "--release"]);
  rmSync(page, { recursive: true, force: true });
  mkdirSync(page, { recursive: true });
  for (const f of ["runtime.js", "three.js", "pad.js", "player.js", "hud.js", "catalog.json"]) copyFileSync(join(js, "assets", f), join(page, f));
  cpSync(join(js, "assets/plans"), join(page, "plans"), { recursive: true });
  if (existsSync(join(js, "assets/licenses"))) cpSync(join(js, "assets/licenses"), join(page, "licenses"), { recursive: true });
  await build({
    entryPoints: [join(root, "android/runtime/three-hybrid.ts")], outfile: join(page, "three-hybrid.js"), bundle: true,
    legalComments: "external", minify: true, target: "es2020", format: "iife", platform: "browser",
    define: { __ANDROID_HOST__: "true", __DEVELOPMENT__: "false", "process.env.NODE_ENV": '"production"' },
    plugins: [nativeThree()],
  });
}
if (!existsSync(join(page, "runtime.js"))) throw new Error(`${page} is missing: run without --skip-js`);
run("node", [join(root, "tools/check-package-compat.ts"), join(page, "three-hybrid.js")]);

// 2. The native page: a static library for the device or the simulator.
const triple = device ? "aarch64-apple-ios" : "aarch64-apple-ios-sim";
const lib = join(out, device ? "device" : "sim");
if (!flag("--skip-cargo")) {
  const target = process.env.THREERT_IOS_TARGET_DIR ?? join(root, "android/native/target");
  run("cargo", ["rustc", "--locked", "--release", "--lib", "--crate-type", "staticlib", "--target", triple,
    "--manifest-path", join(root, "android/native/Cargo.toml")], { env: { ...process.env, CARGO_TARGET_DIR: target, IPHONEOS_DEPLOYMENT_TARGET: "17.0" } });
  mkdirSync(lib, { recursive: true });
  copyFileSync(join(target, triple, "release/libthreert_android.a"), join(lib, "libthreert_android.a"));
}
if (!existsSync(join(lib, "libthreert_android.a"))) throw new Error(`${lib}/libthreert_android.a is missing: run without --skip-cargo`);

// 3. The asset catalog: the app icon (the brand's, full bleed: iOS masks the corners) and the launch screen's ink.
const assets = join(out, "Assets.xcassets");
rmSync(assets, { recursive: true, force: true });
mkdirSync(join(assets, "AppIcon.appiconset"), { recursive: true });
mkdirSync(join(assets, "LaunchBackground.colorset"), { recursive: true });
const info = { author: "xcode", version: 1 };
writeFileSync(join(assets, "Contents.json"), JSON.stringify({ info }));
writeFileSync(join(assets, "AppIcon.appiconset/Contents.json"), JSON.stringify({ images: [{ filename: "AppIcon-1024.png", idiom: "universal", platform: "ios", size: "1024x1024" }], info }, null, 2));
await sharp(Buffer.from(appIcon("bleed")), { density: 300 }).resize(1024, 1024).flatten({ background: "#07080a" }).png().toFile(join(assets, "AppIcon.appiconset/AppIcon-1024.png"));
writeFileSync(join(assets, "LaunchBackground.colorset/Contents.json"), JSON.stringify({
  colors: [{ idiom: "universal", color: { "color-space": "srgb", components: { red: "0.024", green: "0.027", blue: "0.035", alpha: "1.000" } } }], info,
}, null, 2));

// 4. The app.
const env = { ...process.env, THREERT_VERSION: version, THREERT_BUILD: buildNumber, THREERT_TEAM: device ? team : "", THREERT_BUNDLE_ID: bundleId };
// The clients' admission (macos/ThreeRT/Input.swift) against the fixtures every implementation reads (android/INPUT.md).
run("swiftc", ["-parse-as-library", "macos/ThreeRT/Input.swift", "macos/tests/admission.swift", "-o", join(out, "admission-test")]);
run(join(out, "admission-test"), ["android/catalog/test/admission.tsv"]);
run("swiftc", ["-parse-as-library", "macos/ThreeRT/PackageFiles.swift", "macos/tests/packages.swift", "-o", join(out, "package-test")]);
run(join(out, "package-test"), []);
run("swiftc", ["-parse-as-library", "macos/ThreeRT/PackageFiles.swift", "macos/ThreeRT/Published.swift", "macos/tests/content.swift", "-o", join(out, "content-test")]);
run(join(out, "content-test"), []);
run("swiftc", ["-parse-as-library", "macos/ThreeRT/Report.swift", "macos/tests/reports.swift", "-o", join(out, "report-test")]);
run(join(out, "report-test"), []);
run("xcodegen", ["generate", "--spec", join(here, "project.yml"), "--project", here, "--quiet"], { cwd: here, env });
const derived = join(out, "dd");
const common = ["-project", join(here, "ThreeRT.xcodeproj"), "-scheme", "ThreeRT", "-configuration", "Release", "-derivedDataPath", derived,
  "THREERT_VERSION=" + version, "THREERT_BUILD=" + buildNumber, "-quiet"];
if (!device) {
  run("xcodebuild", [...common, "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator", "CODE_SIGNING_ALLOWED=NO", "build"], { cwd: here, env });
  const app = join(out, "ThreeRT-sim.app");
  rmSync(app, { recursive: true, force: true });
  run("ditto", [join(derived, "Build/Products/Release-iphonesimulator/ThreeRT.app"), app]);
  console.log(`\n${app}  ${version} (${buildNumber}) · simulator`);
  if (flag("--run")) {
    const wanted = option("--simulator") ?? "iPhone 17 Pro Max";
    const list = JSON.parse(read("xcrun", ["simctl", "list", "devices", "available", "-j"])).devices as Record<string, { udid: string; name: string; state: string }[]>;
    const all = Object.values(list).flat();
    const sim = all.find(d => d.udid === wanted) ?? all.find(d => d.name === wanted && d.state === "Booted") ?? all.find(d => d.name === wanted);
    if (!sim) throw new Error(`no simulator ${wanted}: pass --simulator <udid or name>`);
    if (sim.state !== "Booted") run("xcrun", ["simctl", "boot", sim.udid]);
    run("xcrun", ["simctl", "install", sim.udid, app]);
    run("xcrun", ["simctl", "launch", sim.udid, bundleId]);
  }
  process.exit(0);
}
if (archive) {
  run("xcodebuild", [...common, "-destination", "generic/platform=iOS", "-allowProvisioningUpdates", ...ascAuth, "archive", "-archivePath", resolve(archive)], { cwd: here, env });
  console.log(`\n${resolve(archive)}  ${version} (${buildNumber})`);
  process.exit(0);
}
run("xcodebuild", [...common, "-destination", "generic/platform=iOS", "-allowProvisioningUpdates", ...ascAuth, "build"], { cwd: here, env });
const app = join(out, "ThreeRT.app");
rmSync(app, { recursive: true, force: true });
run("ditto", [join(derived, "Build/Products/Release-iphoneos/ThreeRT.app"), app]);
console.log(`\n${app}  ${version} (${buildNumber}) · ${bundleId} · team ${team}`);
if (flag("--install")) {
  const udid = option("--install") ?? (JSON.parse(read("xcrun", ["devicectl", "list", "devices", "--json-output", "/dev/stdout", "--quiet"])).result.devices as any[])
    .find(d => d.hardwareProperties?.reality === "physical" && d.hardwareProperties?.deviceType === "iPhone")?.hardwareProperties?.udid;
  if (!udid) throw new Error("no iPhone: connect one or pass --install <udid>");
  run("xcrun", ["devicectl", "device", "install", "app", "--device", udid, app]);
  // Opening it takes over the phone's screen: only when asked.
  if (flag("--launch")) run("xcrun", ["devicectl", "device", "process", "launch", "--device", udid, "--terminate-existing", bundleId]);
}
