// Builds ThreeRT for macOS (macos/README.md): the page's JavaScript as the
// Android client has it, the native page (android/native) as a static
// library, then the SwiftUI app with xcodegen and xcodebuild.
//
//   node macos/build.ts [--version 0.6.0] [--build 6] [--skip-cargo] [--skip-js]
//   node macos/build.ts --release --version 0.6.0 [--notes "…"] [--site <ThreeRT site dir>]
//
// --release signs with the Developer ID (hardened runtime, allow-jit for
// JavaScriptCore), notarizes and staples the app and its disk image, and
// writes releases/appcast.xml (Sparkle, EdDSA key in the login keychain,
// account "threert") and the macOS entry of releases/latest.json into the
// site directory. Notarization reads THREERT_ASC_KEY / _KEY_ID / _ISSUER
// when set, else the keychain profile THREERT_NOTARY.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { nativeThree } from "../android/tools/three-plugin.ts";
import { appIcon } from "../brand/draw.ts";

const here = import.meta.dirname;
const root = resolve(here, "..");
const argv = process.argv.slice(2);
const option = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (name: string) => argv.includes(name);
const release = flag("--release");
const version = option("--version") ?? "0.6.0";
// CFBundleVersion is the version too, as in earlier releases (Sparkle compares it).
const buildNumber = option("--build") ?? version;
const out = join(here, "build");
const run = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  execFileSync(cmd, args, { stdio: "inherit", cwd: opts.cwd ?? root, env: opts.env ?? process.env });
const read = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
mkdirSync(out, { recursive: true });

// 1. The page's JavaScript: the Android client's bundles and catalog, the hybrid three.js.
const page = join(out, "page");
if (!flag("--skip-js")) {
  const js = join(out, "js");
  run("node", [join(root, "android/build.ts"), "--js-only", "--build-dir", js, ...(release ? ["--release"] : [])]);
  rmSync(page, { recursive: true, force: true });
  mkdirSync(page, { recursive: true });
  for (const f of ["runtime.js", "three.js", "pad.js", "player.js", "hud.js", "catalog.json"]) copyFileSync(join(js, "assets", f), join(page, f));
  cpSync(join(js, "assets/plans"), join(page, "plans"), { recursive: true });
  if (existsSync(join(js, "assets/licenses"))) cpSync(join(js, "assets/licenses"), join(page, "licenses"), { recursive: true });
  await build({
    entryPoints: [join(root, "android/runtime/three-hybrid.ts")], outfile: join(page, "three-hybrid.js"), bundle: true,
    legalComments: "external", minify: release, target: "es2020", format: "iife", platform: "browser",
    define: { __ANDROID_HOST__: "true", __DEVELOPMENT__: String(!release), "process.env.NODE_ENV": '"production"' },
    plugins: [nativeThree()],
  });
}

run("node", [join(root, "tools/check-package-compat.ts"), join(page, "three-hybrid.js")]);

// 2. The native page: a static library for Apple silicon.
const lib = join(out, "lib");
if (!flag("--skip-cargo")) {
  const target = process.env.THREERT_MAC_TARGET_DIR ?? join(root, "android/native/target");
  run("cargo", ["rustc", "--locked", "--release", "--lib", "--crate-type", "staticlib", "--target", "aarch64-apple-darwin",
    "--manifest-path", join(root, "android/native/Cargo.toml")], { env: { ...process.env, CARGO_TARGET_DIR: target, MACOSX_DEPLOYMENT_TARGET: "14.0" } });
  mkdirSync(lib, { recursive: true });
  copyFileSync(join(target, "aarch64-apple-darwin/release/libthreert_android.a"), join(lib, "libthreert_android.a"));
}

// 3. The icon.
const icns = join(out, "AppIcon.icns");
{
  const set = join(out, "AppIcon.iconset");
  rmSync(set, { recursive: true, force: true });
  mkdirSync(set);
  const png = join(out, "AppIcon-1024.png");
  await sharp(Buffer.from(appIcon("mac")), { density: 144 }).resize(1024, 1024).png().toFile(png);
  for (const px of [16, 32, 128, 256, 512]) {
    execFileSync("sips", ["-z", String(px), String(px), png, "--out", join(set, `icon_${px}x${px}.png`)], { stdio: "ignore" });
    execFileSync("sips", ["-z", String(px * 2), String(px * 2), png, "--out", join(set, `icon_${px}x${px}@2x.png`)], { stdio: "ignore" });
  }
  run("iconutil", ["-c", "icns", set, "-o", icns]);
}

// 4. The app.
// The clients' admission (macos/ThreeRT/Input.swift) against the fixtures every implementation reads (android/INPUT.md).
run("swiftc", ["-parse-as-library", "macos/ThreeRT/Input.swift", "macos/tests/admission.swift", "-o", join(out, "admission-test")]);
run(join(out, "admission-test"), ["android/catalog/test/admission.tsv"]);
run("swiftc", ["-parse-as-library", "macos/ThreeRT/PackageFiles.swift", "macos/tests/packages.swift", "-o", join(out, "package-test")]);
run(join(out, "package-test"), []);
run("swiftc", ["-parse-as-library", "macos/ThreeRT/PackageFiles.swift", "macos/ThreeRT/Published.swift", "macos/tests/content.swift", "-o", join(out, "content-test")]);
run(join(out, "content-test"), []);
run("swiftc", ["-parse-as-library", "macos/ThreeRT/Report.swift", "macos/tests/reports.swift", "-o", join(out, "report-test")]);
run(join(out, "report-test"), []);
run("xcodegen", ["generate", "--spec", join(here, "project.yml"), "--project", here], { cwd: here });
const derived = join(out, "dd");
const env = { ...process.env, THREERT_VERSION: version, THREERT_BUILD: buildNumber };
run("xcodebuild", ["-project", join(here, "ThreeRT.xcodeproj"), "-scheme", "ThreeRT", "-configuration", "Release",
  "-derivedDataPath", derived, "-destination", "platform=macOS,arch=arm64", "THREERT_VERSION=" + version, "THREERT_BUILD=" + buildNumber, "build", "-quiet"], { cwd: here, env });
const built = join(derived, "Build/Products/Release/ThreeRT.app");
const app = join(out, "ThreeRT.app");
rmSync(app, { recursive: true, force: true });
run("ditto", [built, app]);
console.log(`\n${app}  ${version} (${buildNumber})`);
if (!release) process.exit(0);

// ---- Release ------------------------------------------------------------------------------------------------------

const sign = process.env.THREERT_SIGN ?? "Developer ID Application: TypeSafe Limited (9FDAZCRAN3)";
const entitlements = join(here, "ThreeRT/ThreeRT.entitlements");
const sparkle = join(app, "Contents/Frameworks/Sparkle.framework");
// Inside out: Sparkle's helpers keep their own entitlements, then the framework, then the app.
for (const [f, extra] of [
  [join(sparkle, "Versions/B/XPCServices/Installer.xpc"), []],
  [join(sparkle, "Versions/B/XPCServices/Downloader.xpc"), ["--preserve-metadata=entitlements"]],
  [join(sparkle, "Versions/B/Autoupdate"), []],
  [join(sparkle, "Versions/B/Updater.app"), []],
  [sparkle, []],
] as [string, string[]][]) {
  if (existsSync(f)) run("codesign", ["--force", "--options", "runtime", "--timestamp", ...extra, "--sign", sign, f]);
}
run("codesign", ["--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", sign, app]);
run("codesign", ["--verify", "--strict", "--deep", app]);

function notaryAuth(): string[] {
  const key = process.env.THREERT_ASC_KEY, id = process.env.THREERT_ASC_KEY_ID, issuer = process.env.THREERT_ASC_ISSUER;
  if (key && id && issuer) return ["--key", key, "--key-id", id, "--issuer", issuer];
  return ["--keychain-profile", process.env.THREERT_NOTARY_PROFILE ?? "THREERT_NOTARY"];
}
const zip = join(tmpdir(), `ThreeRT-${version}-notarize.zip`);
rmSync(zip, { force: true });
run("ditto", ["-c", "-k", "--keepParent", app, zip]);
run("xcrun", ["notarytool", "submit", zip, ...notaryAuth(), "--wait"]);
run("xcrun", ["stapler", "staple", app]);
rmSync(zip, { force: true });

const dmgName = `ThreeRT-${version}-macos-arm64.dmg`;
const dmg = join(out, dmgName);
const stage = join(out, "dmg");
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage);
run("ditto", [app, join(stage, "ThreeRT.app")]);
run("ln", ["-s", "/Applications", join(stage, "Applications")]);
rmSync(dmg, { force: true });
run("hdiutil", ["create", "-volname", "ThreeRT", "-srcfolder", stage, "-fs", "HFS+", "-format", "ULMO", "-ov", dmg]);
run("codesign", ["--force", "--timestamp", "--sign", sign, dmg]);
run("xcrun", ["notarytool", "submit", dmg, ...notaryAuth(), "--wait"]);
run("xcrun", ["stapler", "staple", dmg]);
run("spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", "-v", dmg]);

// The update feed and the Download page's entry.
const site = resolve(option("--site") ?? join(root, "site"));
const releases = join(site, "releases");
mkdirSync(releases, { recursive: true });
copyFileSync(dmg, join(releases, dmgName));
const bytes = readFileSync(dmg);
const seed = Buffer.from(read("security", ["find-generic-password", "-s", "https://sparkle-project.org", "-a", "threert", "-w"]), "base64");
const { createPrivateKey, sign: edSign } = await import("node:crypto");
// An Ed25519 private key from its 32-byte seed (PKCS#8 DER prefix).
const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed.subarray(0, 32)]), format: "der", type: "pkcs8" });
const signature = edSign(null, bytes, key).toString("base64");
const url = `https://threert.dev/releases/${dmgName}`; // (latest.json says null: the site serves its own file)
const notes = option("--notes") ?? "";
const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
writeFileSync(join(releases, "appcast.xml"), `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>ThreeRT for macOS</title>
    <link>https://threert.dev/download/</link>
    <language>en</language>
    <item>
      <title>ThreeRT ${version}</title>
      <pubDate>${new Date().toUTCString()}</pubDate>
      <sparkle:version>${buildNumber}</sparkle:version>
      <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>
${notes ? `      <description><![CDATA[${notes}]]></description>\n` : ""}      <enclosure url="${escape(url)}" length="${bytes.length}" type="application/octet-stream" sparkle:edSignature="${signature}"/>
    </item>
  </channel>
</rss>
`);
const latestFile = join(releases, "latest.json");
const latest = existsSync(latestFile) ? JSON.parse(readFileSync(latestFile, "utf8")) : {};
const date = new Date().toISOString().slice(0, 10);
latest.version = version;
latest.date = date;
latest.macos = { version, date, file: dmgName, url: null, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), minOS: "14.0", arch: "arm64", signed: "developer-id", notarized: true };
writeFileSync(latestFile, JSON.stringify(latest, null, 2) + "\n");
console.log(`\n${dmg} (${(statSync(dmg).size / 1048576).toFixed(1)} MiB), appcast.xml and latest.json in ${releases}`);
