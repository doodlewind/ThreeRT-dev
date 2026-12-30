// Builds one game as an iPhone app of its own (README.md, "One game as its own app"): the player of ThreeRT for iPhone
// without its library, and the game's package inside. It opens straight into the game.
//
//   node iphone/game.ts --app <package> --out <Name.app | Name.xcarchive>
//
//   --app <dir>          the game's package with app.json beside it, as `threert build ios` stages it
//   --out <path>         .app, or .xcarchive to send to App Store Connect from Xcode
//   --build-dir <dir>    where the Xcode project and all intermediate files go (default out/iphone)
//   --simulator          for the simulator instead of a device: not signed, and its scripts are not compiled ahead of time,
//                        since JavaScriptCore has its compiler there. For games without ray tracing
//   --dev                can play the game from a dev server on this Mac in place of its package (-threertDev <address>)
//   --interpreted        leaves the scripts to the iPhone's JavaScriptCore, which has no compiler and takes several times as
//                        long. Without it they are compiled ahead of time (tools/tsn/build.ts)
//   --wasm <dir>         the WebAssembly modules (*.wasm) that the game uses. They are compiled with its scripts
//   --id <bundle id>     instead of the game's own, for a test beside the published app
//   --team <id>          the Apple team that signs for a device (or THREERT_TEAM). THREERT_ASC_* as for build.ts
//   --skip-js --skip-cargo   take the page's scripts or the native page that the last build made
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { appIcon } from "../brand/draw.ts";
import { APP_ICON, APP_SPLASH } from "../cli/src/manifest.ts";
import { ascAuth, nativePage } from "./native.ts";

const here = import.meta.dirname, root = resolve(here, ".."), argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const option = (name: string) => { const i = argv.indexOf(name), v = argv[i + 1]; if (i >= 0 && (!v || v.startsWith("--"))) throw new Error(`${name} needs a value`); return i >= 0 ? v : undefined; };
const run = (cmd: string, args: string[], cwd = root) => execFileSync(cmd, args, { stdio: "inherit", cwd });

const from = resolve(option("--app") ?? ""), work = resolve(option("--build-dir") ?? join(root, "out/iphone"));
if (!option("--app") || !existsSync(join(from, "app.json")) || !existsSync(join(from, "files.json"))) throw new Error("--app <a game's package with app.json beside files.json>: threert build ios makes it");
const app = JSON.parse(readFileSync(join(from, "app.json"), "utf8")) as { name: string; id: string; version: string; build: number; splash?: { image?: string; background?: string; fit?: string } };
const files = JSON.parse(readFileSync(join(from, "files.json"), "utf8")) as { renderer: string };
const product = app.name.replace(/[^A-Za-z0-9]/g, "") || "Game", id = option("--id") ?? app.id;
const out = resolve(option("--out") ?? join(work, product + ".app")), archive = out.endsWith(".xcarchive");
const simulator = flag("--simulator"), team = option("--team") ?? process.env.THREERT_TEAM;
if (!simulator && !team) throw new Error("--team <the Apple team that signs it>");
if (simulator && (archive || files.renderer === "hybrid")) throw new Error(archive ? "An archive is for a device" : "The simulator's GPU has no ray queries: build a ray traced game for a device");
const compiled = !simulator && !flag("--interpreted");
mkdirSync(work, { recursive: true });

// 1. The page's scripts: those of the clients, but only what one package needs.
const page = join(work, "page"), three = files.renderer === "hybrid" ? "three-hybrid.js" : "three.js";
if (!flag("--skip-js")) {
  const js = join(work, "js"), stage = join(work, "stage");
  // Of the game android/build.ts reads the description and the script. The rest may be hundreds of megabytes.
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(dirname(join(stage, APP_SPLASH)), { recursive: true });
  for (const f of ["app.json", "files.json", "game.js", APP_SPLASH]) if (existsSync(join(from, f))) copyFileSync(join(from, f), join(stage, f));
  run("node", [join(root, "android/build.ts"), "--js-only", "--app", stage, "--build-dir", js, "--release"]);
  rmSync(page, { recursive: true, force: true });
  mkdirSync(page, { recursive: true });
  for (const f of ["runtime.js", three, "pad.js", "player.js", "hud.js"]) copyFileSync(join(js, "assets", f), join(page, f));
  cpSync(join(js, "assets/licenses"), join(page, "licenses"), { recursive: true });
}

// 2. The native page, with the scripts and the game as machine code.
const lib = join(work, "lib");
const modules = option("--wasm"), wasm = modules ? readdirSync(modules).filter(f => f.endsWith(".wasm")).sort().map(f => join(modules, f)) : [];
const linkArgs = await nativePage({ page, lib, device: !simulator, compiled: compiled ? { package: from, work: join(work, "compiled"), wasm } : undefined, network: true, skipCargo: flag("--skip-cargo") });

// 3. What the app carries: the game's files, its icon, the launch screen's colour, what it uses of the system.
const game = join(work, "game");
rmSync(game, { recursive: true, force: true });
// (A clone on APFS: a scene's gigabyte is not written twice.)
run("cp", ["-Rc", from, game]);
rmSync(join(game, APP_ICON), { force: true });
const assets = join(work, "Assets.xcassets"), info = { author: "threert", version: 1 };
rmSync(assets, { recursive: true, force: true });
for (const dir of ["AppIcon.appiconset", "LaunchBackground.colorset"]) mkdirSync(join(assets, dir), { recursive: true });
writeFileSync(join(assets, "Contents.json"), JSON.stringify({ info }));
const icon = join(from, APP_ICON), launch = app.splash ? app.splash.background ?? "#000000" : "#0A0D12";
await sharp(existsSync(icon) ? icon : Buffer.from(appIcon("bleed")), existsSync(icon) ? {} : { density: 300 }).resize(1024, 1024).flatten({ background: "#07080a" }).png().toFile(join(assets, "AppIcon.appiconset/AppIcon.png"));
writeFileSync(join(assets, "AppIcon.appiconset/Contents.json"), JSON.stringify({ images: [{ filename: "AppIcon.png", idiom: "universal", platform: "ios", size: "1024x1024" }], info }));
const [red, green, blue] = [1, 3, 5].map(i => (parseInt(launch.slice(i, i + 2), 16) / 255).toFixed(3));
writeFileSync(join(assets, "LaunchBackground.colorset/Contents.json"), JSON.stringify({ colors: [{ idiom: "universal", color: { "color-space": "srgb", components: { red, green, blue, alpha: "1.000" } } }], info }));

// 4. The Xcode project. It stays in the build folder: opened there, Run, Profile and Archive work as in any other.
const shared = ["Controls", "Hooks", "Input", "Launch", "MarkShape", "PackageFiles", "Preferences", "RayTracing", "Report", "Reports", "Resources", "Theme"].map(f => `../macos/ThreeRT/${f}.swift`);
const sideways = ["UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"];
const spec = {
  name: product,
  options: { deploymentTarget: { iOS: "17.0" }, createIntermediateGroups: true, bundleIdPrefix: "threert" },
  targets: { [product]: {
    type: "application", platform: "iOS",
    sources: [
      ...["GameApp.swift", "PrivacyInfo.xcprivacy"].map(f => ({ path: join(here, "Game", f), group: "Game" })),
      { path: join(root, "ios/Shell/Splash.m"), group: "Game", compilerFlags: ["-fobjc-arc"] },
      ...["ThreeRT/Page.swift", "ThreeRT/RunLog.swift", ...shared].map(f => ({ path: join(here, f), group: "Player" })),
      { path: page, type: "folder", buildPhase: "resources" },
      { path: game, type: "folder", buildPhase: "resources" },
      { path: assets },
    ],
    info: { path: join(work, "Info.plist"), properties: {
      CFBundleDisplayName: app.name, CFBundleName: app.name, CFBundleShortVersionString: app.version, CFBundleVersion: String(app.build),
      CFBundleExecutable: "$(EXECUTABLE_NAME)", CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
      LSRequiresIPhoneOS: true, LSApplicationCategoryType: "public.app-category.games", ITSAppUsesNonExemptEncryption: false,
      // Without TLS only in the local network (cli/README.md, "Network").
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      // Less work in the background while it runs, and steadier clocks. The second key is for iOS before 18.6.
      LSSupportsGameMode: true, GCSupportsGameMode: true,
      GCSupportsControllerUserInteraction: true, GCSupportedGameControllers: [{ ProfileName: "ExtendedGamepad" }],
      UILaunchScreen: { UIColorName: "LaunchBackground" }, UIRequiredDeviceCapabilities: ["arm64", "metal"],
      UIRequiresFullScreen: true, UIStatusBarHidden: true, UIUserInterfaceStyle: "Dark", UIApplicationSupportsIndirectInputEvents: true,
      UIApplicationSceneManifest: { UIApplicationSupportsMultipleScenes: false },
      UISupportedInterfaceOrientations: sideways, "UISupportedInterfaceOrientations~ipad": sideways,
      ThreeRTCompiled: compiled,
    } },
    // Ray tracing roughly doubles what a scene takes, past the default limit of an iPhone app: ask for the larger one.
    entitlements: { path: join(work, "Game.entitlements"), properties: { "com.apple.developer.kernel.increased-memory-limit": true } },
    settings: { base: {
      PRODUCT_NAME: product, PRODUCT_BUNDLE_IDENTIFIER: id, SWIFT_VERSION: "5.0", SWIFT_ACTIVE_COMPILATION_CONDITIONS: flag("--dev") ? "THREERT_GAME THREERT_DEV" : "THREERT_GAME",
      SWIFT_OBJC_BRIDGING_HEADER: join(here, "Game/Bridging-Header.h"), TARGETED_DEVICE_FAMILY: "1,2",
      ASSETCATALOG_COMPILER_APPICON_NAME: "AppIcon", ASSETCATALOG_COMPILER_GENERATE_SWIFT_ASSET_SYMBOL_EXTENSIONS: "NO",
      SUPPORTED_PLATFORMS: simulator ? "iphonesimulator" : "iphoneos", ARCHS: "arm64", LIBRARY_SEARCH_PATHS: lib,
      OTHER_LDFLAGS: ["-lthreert_android", "-lc++", "-liconv", "-lresolv", "-lcompression", ...linkArgs],
      DEAD_CODE_STRIPPING: "YES", ENABLE_USER_SCRIPT_SANDBOXING: "NO", CODE_SIGN_STYLE: "Automatic", ...(simulator ? { CODE_SIGNING_ALLOWED: "NO" } : { DEVELOPMENT_TEAM: team }),
    } },
    dependencies: ["Metal", "QuartzCore", "UIKit", "CoreGraphics", "CoreText", "ImageIO", "JavaScriptCore", "GameController", "WebKit", "Security",
      "SystemConfiguration", "CFNetwork", "IOSurface", "AudioToolbox", "CoreAudio", "AVFAudio"].map(name => ({ sdk: name + ".framework" })),
  } },
  // What Xcode's Run starts is what a player gets.
  schemes: { [product]: { build: { targets: { [product]: "all" } }, run: { config: "Release" }, archive: { config: "Release" } } },
};
const file = join(work, "project.json");
writeFileSync(file, JSON.stringify(spec, null, 1));
run("xcodegen", ["generate", "--spec", file, "--project", work, "--quiet"]);

const build = ["-project", join(work, product + ".xcodeproj"), "-scheme", product, "-configuration", "Release", "-derivedDataPath", join(work, "dd"), "-quiet",
  ...(simulator ? ["-destination", "generic/platform=iOS Simulator"] : ["-destination", "generic/platform=iOS", "-allowProvisioningUpdates", ...ascAuth()])];
rmSync(out, { recursive: true, force: true });
mkdirSync(dirname(out), { recursive: true });
if (archive) run("xcodebuild", [...build, "archive", "-archivePath", out]);
else {
  run("xcodebuild", [...build, "build"]);
  renameSync(join(work, `dd/Build/Products/Release-${simulator ? "iphonesimulator" : "iphoneos"}`, product + ".app"), out);
}
console.log(`${out} · ${app.name} ${app.version} (${app.build}) · ${id} · ${simulator ? "simulator" : compiled ? "compiled" : "interpreted"}\n${join(work, product + ".xcodeproj")}`);
