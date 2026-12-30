// Builds the iOS app for one packaged game: the shell in ios/Shell, the native
// page (android/native, built as a static library for iOS) and the game's
// staged folder (threert bundle). No Xcode project: clang, codesign and the
// simulator tools that come with Xcode.
//
//   node ios/build.ts --app <staged dir> --out <Name.app> [--release] [--device]
//                     [--identity "Apple Development: …"] [--profile <file.mobileprovision>]
//
// Without --device the app is for the simulator (arm64) and signed ad hoc. With
// --device it is for an iPhone or iPad and needs a signing identity and a
// provisioning profile that covers the app's id. Development builds (not
// --release) can load the game from the CLI's dev server on localhost.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { APP_ICON, nativeHostDigest } from "../cli/src/manifest.ts";

const root = resolve(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const option = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const release = argv.includes("--release"), device = argv.includes("--device");
const appDir = option("--app");
if (!appDir) throw Error("ios/build.ts --app <staged dir> --out <Name.app>");
const app = JSON.parse(readFileSync(join(appDir, "app.json"), "utf8"));
const output = resolve(option("--out") ?? join(root, "out/ios", `${app.name}.app`));
const work = resolve(option("--build-dir") ?? join(root, "out/ios"));
const sdk = device ? "iphoneos" : "iphonesimulator";
const triple = device ? "aarch64-apple-ios" : "aarch64-apple-ios-sim";
const profile = release ? "release" : "device";
const minimum = "16.0";
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) => execFileSync(cmd, args, { stdio: "inherit", env });
const read = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8" }).trim();

// 1. The runtime and three.js bundles, exactly as the Android build makes them.
const js = join(work, "js");
run("node", [join(root, "android/build.ts"), "--js-only", "--app", resolve(appDir), "--build-dir", js, ...(release ? ["--release"] : [])]);

// 2. The native page as a static library.
const targetDir = process.env.THREERT_IOS_TARGET_DIR ?? join(root, "android/native/target");
run("cargo", ["rustc", "--locked", "--lib", "--crate-type", "staticlib", "--profile", profile, "--target", triple,
  "--manifest-path", join(root, "android/native/Cargo.toml"), "--features", "network"], { ...process.env, CARGO_TARGET_DIR: targetDir, IPHONEOS_DEPLOYMENT_TARGET: minimum });
const library = join(targetDir, triple, profile, "libthreert_android.a");

// 3. The app bundle.
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
const executable = (app.name as string).replace(/[^A-Za-z0-9]/g, "") || "Game";
const clang = read("xcrun", ["-sdk", sdk, "-f", "clang"]);
const sysroot = read("xcrun", ["-sdk", sdk, "--show-sdk-path"]);
run(clang, ["-isysroot", sysroot, "-target", `arm64-apple-ios${minimum}${device ? "" : "-simulator"}`, "-fobjc-arc", "-O2",
  ...(release ? [] : ["-DTHREERT_DEV=1"]), "-I", join(root, "ios/Shell"), join(root, "ios/Shell/Shell.m"), join(root, "ios/Shell/Splash.m"), library,
  ...["UIKit", "Foundation", "Metal", "QuartzCore", "GameController", "JavaScriptCore", "CoreGraphics", "CoreFoundation",
    "Security", "SystemConfiguration", "IOSurface", "CoreText", "ImageIO", "AudioToolbox", "CoreAudio", "AVFAudio"].flatMap(f => ["-framework", f]),
  "-lc++", "-liconv", "-lresolv", "-dead_strip", "-o", join(output, executable)]);
for (const file of ["runtime.js", "three.js"]) copyFileSync(join(js, "assets", file), join(output, file));
writeFileSync(join(output, "renderer.sha256"), await nativeHostDigest(triple + "-" + profile,
  [library, ...["Shell.m", "Splash.m", "MarkShape.h"].map(f => join(root, "ios/Shell", f))]));
cpSync(appDir, join(output, "app"), { recursive: true });
cpSync(join(js, "assets/licenses"), join(output, "licenses"), { recursive: true });

const icons: Record<string, string[]> = {};
const icon = join(appDir, APP_ICON);
if (existsSync(icon)) {
  for (const [name, px, idiom] of [["AppIcon60x60@2x", 120, ""], ["AppIcon60x60@3x", 180, ""], ["AppIcon76x76@2x~ipad", 152, "~ipad"], ["AppIcon83.5x83.5@2x~ipad", 167, "~ipad"]] as const) {
    execFileSync("sips", ["-z", String(px), String(px), icon, "--out", join(output, `${name}.png`)], { stdio: "ignore" });
    (icons[idiom] ??= []).push(name.replace(/@.*$/, ""));
  }
}
// The launch screen is the splash's colour (threert.json splash.background,
// else ThreeRT's dark under the mark), so nothing flashes before the splash.
const launch: string = typeof app.splash === "object" ? app.splash.background ?? "#000000" : "#0A0D12";
const catalog = join(work, "Assets.xcassets");
rmSync(catalog, { recursive: true, force: true });
mkdirSync(join(catalog, "LaunchBackground.colorset"), { recursive: true });
writeFileSync(join(catalog, "Contents.json"), JSON.stringify({ info: { author: "threert", version: 1 } }));
const [red, green, blue] = [1, 3, 5].map(i => (parseInt(launch.slice(i, i + 2), 16) / 255).toFixed(3));
writeFileSync(join(catalog, "LaunchBackground.colorset/Contents.json"), JSON.stringify({
  colors: [{ idiom: "universal", color: { "color-space": "srgb", components: { red, green, blue, alpha: "1.000" } } }],
  info: { author: "threert", version: 1 },
}));
execFileSync("xcrun", ["actool", catalog, "--compile", output, "--platform", sdk, "--minimum-deployment-target", minimum,
  "--target-device", "iphone", "--target-device", "ipad", "--output-partial-info-plist", join(work, "assets-info.plist")], { stdio: "pipe" });
const plist: Record<string, unknown> = {
  CFBundleDevelopmentRegion: "en",
  CFBundleExecutable: executable,
  CFBundleIdentifier: app.id,
  CFBundleInfoDictionaryVersion: "6.0",
  CFBundleName: app.name,
  CFBundleDisplayName: app.name,
  CFBundlePackageType: "APPL",
  CFBundleShortVersionString: app.version,
  CFBundleVersion: String(app.build),
  CFBundleSupportedPlatforms: [device ? "iPhoneOS" : "iPhoneSimulator"],
  DTPlatformName: sdk,
  LSRequiresIPhoneOS: true,
  MinimumOSVersion: minimum,
  UIDeviceFamily: [1, 2],
  UIRequiredDeviceCapabilities: ["arm64", "metal"],
  UISupportedInterfaceOrientations: ["UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"],
  "UISupportedInterfaceOrientations~ipad": ["UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"],
  UIRequiresFullScreen: true,
  UIStatusBarHidden: true,
  UILaunchScreen: { UIColorName: "LaunchBackground", UIImageRespectsSafeAreaInsets: false },
  UIApplicationSceneManifest: {
    UIApplicationSupportsMultipleScenes: false,
    UISceneConfigurations: { UIWindowSceneSessionRoleApplication: [{ UISceneConfigurationName: "Default", UISceneDelegateClassName: "SceneDelegate" }] },
  },
  ITSAppUsesNonExemptEncryption: false,
  ...(icons[""] ? { CFBundleIcons: { CFBundlePrimaryIcon: { CFBundleIconFiles: icons[""], CFBundleIconName: "AppIcon" } } } : {}),
  ...(icons["~ipad"] ? { "CFBundleIcons~ipad": { CFBundlePrimaryIcon: { CFBundleIconFiles: [...icons[""], ...icons["~ipad"]], CFBundleIconName: "AppIcon" } } } : {}),
  // Without TLS only in the local network (cli/README.md, "Network"), where the CLI's dev server is too.
  NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
};
const json = join(tmpdir(), `threert-info-${process.pid}.json`);
writeFileSync(json, JSON.stringify(plist));
run("plutil", ["-convert", "xml1", json, "-o", join(output, "Info.plist")]);
rmSync(json);
writeFileSync(join(output, "PkgInfo"), "APPL????");

// 4. Signing.
if (!device) {
  run("codesign", ["--force", "--sign", "-", "--timestamp=none", output]);
} else {
  const provision = option("--profile") ?? process.env.THREERT_IOS_PROFILE;
  const identity = option("--identity") ?? process.env.THREERT_IOS_IDENTITY;
  if (!provision || !identity) throw Error("A device build needs --identity and --profile (or THREERT_IOS_IDENTITY and THREERT_IOS_PROFILE).");
  copyFileSync(provision, join(output, "embedded.mobileprovision"));
  const decoded = join(tmpdir(), `threert-profile-${process.pid}.plist`);
  writeFileSync(decoded, execFileSync("security", ["cms", "-D", "-i", provision]));
  const entitlements = join(tmpdir(), `threert-entitlements-${process.pid}.plist`);
  writeFileSync(entitlements, execFileSync("plutil", ["-extract", "Entitlements", "xml1", "-o", "-", decoded]));
  const allowed = read("plutil", ["-extract", "Entitlements.application-identifier", "raw", "-o", "-", decoded]);
  const team = allowed.split(".")[0];
  if (allowed !== `${team}.${app.id}` && allowed !== `${team}.*`) throw Error(`The profile is for ${allowed}, not ${app.id}`);
  // A wildcard profile signs this app under its own id.
  if (allowed.endsWith(".*")) run("plutil", ["-replace", "application-identifier", "-string", `${team}.${app.id}`, entitlements]);
  run("codesign", ["--force", "--sign", identity, "--entitlements", entitlements, "--timestamp=none", output]);
  rmSync(decoded); rmSync(entitlements);
}
console.log(`${output} · ${basename(library)} ${profile} · ${sdk}`);
