// threert doctor: what this machine has for building and running each platform.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { REPO } from "./bundle.ts";

type Check = [ok: boolean, what: string, fix?: string];

const read = (cmd: string, args: string[]) => {
  try { return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return undefined; }
};

function rustTargets() {
  return new Set((read("rustup", ["target", "list", "--installed"]) ?? "").split("\n").map(s => s.trim()).filter(Boolean));
}

export function checks(): Record<string, Check[]> {
  const [major, minor] = process.versions.node.split(".").map(Number);
  let esbuild = false;
  try { createRequire(join(REPO, "package.json")).resolve("esbuild"); esbuild = true; } catch { /* missing */ }
  const targets = rustTargets();
  const rust = !!read("cargo", ["--version"]);

  // The same locations android/build.ts reads.
  const cache = process.env.THREERT_ANDROID_HOME ?? join(homedir(), ".cache/threert-android");
  const sdk = process.env.ANDROID_HOME;
  const ndk = process.env.ANDROID_NDK_HOME ?? join(cache, "ndk");
  const tools = process.env.ANDROID_BUILD_TOOLS ?? (sdk ? join(sdk, "build-tools/35.0.0") : join(cache, "build-tools/android-15"));
  const jar = process.env.ANDROID_JAR ?? join(sdk ? join(sdk, "platforms") : join(cache, "platform"), "android-35/android.jar");
  const jdk = process.env.JAVA_HOME ?? join(cache, "jdk/Contents/Home");
  const jsc = process.env.THREERT_JSC_LIB_DIR ?? join(cache, "modern/oven-groups");
  const key = process.env.THREERT_ANDROID_KEY ?? join(cache, "dev-key.pk8");
  const cert = process.env.THREERT_ANDROID_CERT ?? join(cache, "dev-cert.pem");
  const devices = (read("adb", ["devices"]) ?? "").split("\n").slice(1).filter(l => /\tdevice$/.test(l)).map(l => l.split("\t")[0]);

  const mac = process.platform === "darwin";
  const simClang = mac && read("xcrun", ["-sdk", "iphonesimulator", "-f", "clang"]);
  const deviceSdk = mac && read("xcrun", ["-sdk", "iphoneos", "--show-sdk-path"]);
  const booted = mac ? (read("xcrun", ["simctl", "list", "devices", "booted"]) ?? "").split("\n").filter(l => /\(Booted\)/.test(l)).map(l => l.trim().replace(/ \(.*$/, "")) : [];
  const identities = mac ? (read("security", ["find-identity", "-v", "-p", "codesigning"]) ?? "").split("\n").filter(l => /Apple Development|iPhone Developer|Apple Distribution/.test(l)).length : 0;

  return {
    Common: [
      [major > 22 || (major === 22 && minor >= 18), `Node ${process.versions.node}`, "Node 22.18 or newer runs the CLI's TypeScript directly; Node 24 is what the repo uses"],
      [esbuild, "esbuild", "Run npm ci in the ThreeRT checkout"],
      [rust, "Rust (cargo)", "Install rustup; rust-toolchain.toml picks the version"],
    ],
    Android: [
      [!!sdk || existsSync(join(cache, "build-tools")), `Android SDK ${sdk ?? cache}`, "android/SETUP.md, or set ANDROID_HOME"],
      [existsSync(join(tools, "aapt2")), "Build tools 35 (aapt2, d8, apksigner)", "sdkmanager \"build-tools;35.0.0\""],
      [existsSync(jar), "Platform android-35", "sdkmanager \"platforms;android-35\""],
      [existsSync(join(ndk, "toolchains/llvm")), `NDK ${ndk}`, "sdkmanager \"ndk;27.1.12297006\" and set ANDROID_NDK_HOME"],
      [existsSync(join(jdk, "bin/javac")), `JDK ${jdk}`, "Install JDK 17 and set JAVA_HOME"],
      [existsSync(jsc) && readdirSync(jsc).length > 0, "JavaScriptCore for Android", "android/SETUP.md (THREERT_JSC_LIB_DIR)"],
      [existsSync(key) && existsSync(cert), "Signing key and certificate", "android/README.md: create the development key, or set THREERT_ANDROID_KEY and THREERT_ANDROID_CERT"],
      [targets.has("aarch64-linux-android"), "Rust target aarch64-linux-android", "rustup target add aarch64-linux-android"],
      [devices.length > 0, devices.length ? `adb devices: ${devices.join(", ")}` : "No Android device connected", "Connect a device with USB debugging on (only needed for run and dev)"],
    ],
    iOS: mac ? [
      [!!simClang, "Xcode with the iOS Simulator SDK", "Install Xcode, then xcode-select -s /Applications/Xcode.app"],
      [targets.has("aarch64-apple-ios-sim"), "Rust target aarch64-apple-ios-sim", "rustup target add aarch64-apple-ios-sim"],
      [booted.length > 0, booted.length ? `Booted simulator: ${booted.join(", ")}` : "No simulator booted (run and dev boot one)", undefined],
      [!!deviceSdk && targets.has("aarch64-apple-ios"), "iPhone builds (iOS SDK, aarch64-apple-ios)", "rustup target add aarch64-apple-ios (only for --iphone)"],
      [identities > 0, `${identities} Apple signing identit${identities === 1 ? "y" : "ies"}`, "Only for --iphone: sign in to Xcode with your Apple account"],
      [!!read("xcodegen", ["--version"]), "xcodegen", "brew install xcodegen (for games with a page or ray tracing)"],
    ] : [[false, "iOS needs a Mac with Xcode"]],
    macOS: mac ? [
      [!!read("xcrun", ["-sdk", "macosx", "-f", "swiftc"]), "Xcode's command line tools (swiftc)", "xcode-select --install"],
      [targets.has("aarch64-apple-darwin"), "Rust target aarch64-apple-darwin", "rustup target add aarch64-apple-darwin"],
    ] : [[false, "Widgets for the Mac need a Mac"]],
  };
}

export function doctor() {
  let missing = 0;
  for (const [platform, list] of Object.entries(checks())) {
    console.log(`\n${platform}`);
    for (const [ok, what, fix] of list) {
      const optional = !fix || /only/i.test(fix);
      if (!ok && !optional) missing++;
      console.log(`  ${ok ? "✓" : optional ? "·" : "✗"} ${what}${!ok && fix ? `\n      ${fix}` : ""}`);
    }
  }
  console.log(missing ? `\n${missing} thing${missing === 1 ? "" : "s"} to set up.` : "\nReady.");
}
