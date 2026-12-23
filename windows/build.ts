// Builds ThreeRT for Windows (windows/README.md), on a Mac with a Windows machine over ssh, or on Windows itself:
//
//   1. the page's JavaScript: the Android client's bundles and catalog, the hybrid three.js (as macos/build.ts)
//   2. JavaScriptCore for Windows: Playwright's WebKit build (its DLLs, and an import library made here)
//   3. threert_android.dll: the native page (android/native), cross-compiled with cargo-xwin on a Mac, or built with
//      MSVC on Windows
//   4. DXC (Microsoft's DirectX shader compiler): shader model 6.5+, which ray queries need
//   5. the app: WinUI 3, `dotnet publish` (the XAML compiler runs on Windows only: over ssh from a Mac)
//   6. the downloads: the installer (Inno Setup), the portable zip, SHA-256 sums
//
//   node windows/build.ts [--version 0.6.0] [--remote thinktest] [--remote-dir C:/work/<name>] [--release]
//                         [--skip-js] [--skip-cargo] [--local-only]
//   node windows/build.ts --on-windows [--version 0.6.0] [--release] [--skip-js] [--skip-cargo]
//
// On Windows (--on-windows, or any run where Node is on Windows) every step runs here: it needs Node 24, Rust with
// Visual Studio's C++ tools, the .NET 8 SDK and Inno Setup 6 (.github/workflows/windows-client.yml is such a run).
// On a Mac, --local-only stops after 1–4 (windows/build/ThreeRT-stage: everything but the .NET app); the Windows
// machine over ssh needs the .NET 8 SDK and Inno Setup 6, and its user environment's HTTPS_PROXY is cleared per command.
// Outputs go to windows/dist: ThreeRT/ (the app's folder), ThreeRT-<version>-windows-x64-setup.exe, -windows-x64.zip,
// -SHA256SUMS.txt.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync, readdirSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { nativeThree } from "../android/tools/three-plugin.ts";
import { msvc } from "../tools/windows-jsc.ts";

const here = import.meta.dirname;
const root = resolve(here, "..");
const argv = process.argv.slice(2);
const option = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (name: string) => argv.includes(name);
const release = flag("--release");
const windows = process.platform === "win32";
if (flag("--on-windows") && !windows) throw new Error("--on-windows runs on Windows; on a Mac, use --remote <host>");
const version = option("--version") ?? "0.6.0";
const remote = option("--remote") ?? "thinktest";
const at = option("--remote-dir") ?? `C:/work/threert-windows-${version}-build`;
if (!/^C:\/work\/[a-zA-Z0-9._-]+$/.test(at)) throw new Error("--remote-dir must be a dedicated C:/work/<name> directory");
const out = join(here, "build");
const dist = join(here, "dist");
const stage = join(out, "ThreeRT-stage");
const R = join(stage, "Resources");
const target = "x86_64-pc-windows-msvc";
const run = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer } = {}) =>
  execFileSync(cmd, args, { stdio: opts.input ? ["pipe", "inherit", "inherit"] : "inherit", cwd: opts.cwd ?? root, env: opts.env ?? process.env, input: opts.input });
const read = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20 });
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const llvm = windows ? "" : ["/opt/homebrew/opt/llvm/bin", "/usr/local/opt/llvm/bin"].find(d => existsSync(join(d, "llvm-lib"))) ?? "";
// Visual Studio's x64 tools (dumpbin, lib) on Windows.
const vc = windows ? msvc() : "";
// Windows' own tar (bsdtar: it reads and writes zip archives), not one a Git or MSYS PATH may put first.
const tar = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
mkdirSync(out, { recursive: true });
rmSync(stage, { recursive: true, force: true });
mkdirSync(R, { recursive: true });

async function fetchPinned(url: string, file: string, digest?: string) {
  if (existsSync(file) && (!digest || sha(file) === digest)) return;
  console.log(`[windows] downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  if (digest && sha(file) !== digest) throw new Error(`${url}: unexpected sha256 ${sha(file)}`);
}

// 1. The page's JavaScript.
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
  // The catalog's covers as JPEG files: WebP needs a codec Windows does not always have.
  const catalog = JSON.parse(readFileSync(join(page, "catalog.json"), "utf8"));
  mkdirSync(join(page, "covers"), { recursive: true });
  for (const [slug, uri] of Object.entries(catalog.coverImages ?? {}) as [string, string][]) {
    const comma = uri.indexOf(",");
    if (!uri.startsWith("data:image/") || comma < 0 || !/^[a-z0-9-]+$/.test(slug)) continue;
    await sharp(Buffer.from(uri.slice(comma + 1), "base64")).jpeg({ quality: 88 }).toFile(join(page, "covers", slug + ".jpg"));
  }
}
if (!existsSync(join(page, "runtime.js"))) throw new Error(`${page} is missing: run without --skip-js`);
run("node", [join(root, "tools/check-package-compat.ts"), join(page, "three-hybrid.js")]);
cpSync(page, join(R, "page"), { recursive: true });
const shared = join(root, "macos/ThreeRT/Resources");
cpSync(join(shared, "fonts"), join(R, "fonts"), { recursive: true });
mkdirSync(join(R, "brand"), { recursive: true });
copyFileSync(join(shared, "brand/lockup@2x.png"), join(R, "brand/lockup@2x.png"));
mkdirSync(join(R, "featured"), { recursive: true });
await sharp(join(shared, "featured/edinburghrt.webp")).jpeg({ quality: 88 }).toFile(join(R, "featured/edinburghrt.jpg"));
copyFileSync(join(here, "app/ThreeRT.ico"), join(stage, "ThreeRT.ico"));

// 2. JavaScriptCore: Playwright's WebKit for Windows, the revision the repository's playwright-core pins.
const cache = join(out, "cache");
mkdirSync(cache, { recursive: true });
const browsers = JSON.parse(readFileSync(join(root, "node_modules/playwright-core/browsers.json"), "utf8")).browsers;
const revision = browsers.find((b: { name: string }) => b.name === "webkit").revision;
const webkit = join(cache, `webkit-${revision}`);
if (!existsSync(join(webkit, "JavaScriptCore.dll"))) {
  const zip = join(cache, `webkit-${revision}-win64.zip`);
  await fetchPinned(`https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/${revision}/webkit-win64.zip`, zip);
  rmSync(webkit, { recursive: true, force: true });
  mkdirSync(webkit);
  // (Windows' own tar is bsdtar, which reads zip archives.)
  if (windows) run(tar, ["-xf", zip, "-C", webkit]);
  else run("unzip", ["-q", zip, "-d", webkit]);
}
const jscLib = join(cache, `JavaScriptCore-${revision}.lib`);
if (!existsSync(jscLib)) {
  // The C API the page calls; the import library comes from the DLL's own export table.
  const exports = windows
    ? read(join(vc, "dumpbin.exe"), ["/exports", join(webkit, "JavaScriptCore.dll")])
    : read(join(llvm, "llvm-readobj"), ["--coff-exports", join(webkit, "JavaScriptCore.dll")]);
  const names = [...new Set([...exports.matchAll(windows ? /\s(JS\w+)\s*$/gm : /Name: (JS\w+)/g)].map(m => m[1]))].sort();
  if (!names.includes("JSEvaluateScript")) throw new Error("No JavaScriptCore C API in Playwright's WebKit");
  const def = join(cache, "JavaScriptCore.def");
  writeFileSync(def, ["LIBRARY JavaScriptCore.dll", "EXPORTS", ...names, ""].join("\n"));
  if (windows) run(join(vc, "lib.exe"), ["/nologo", "/machine:x64", `/def:${def}`, `/out:${jscLib}`]);
  else run(join(llvm, "llvm-lib"), ["/machine:x64", `/def:${def}`, `/out:${jscLib}`]);
}
// JavaScriptCore's own imports: ICU and the Visual C++ runtime it was built with, which threert_android.dll takes too
// (Skia's built library is linked against the DLLs, and one module has one runtime).
for (const f of readdirSync(webkit))
  if (/^(JavaScriptCore|icu(dt|in|uc)\d+|msvcp140(_\d)?|vcruntime140(_\d)?)\.dll$/i.test(f)) copyFileSync(join(webkit, f), join(stage, f));
mkdirSync(join(R, "licenses/webkit"), { recursive: true });
writeFileSync(join(R, "licenses/webkit/README.txt"), `JavaScriptCore.dll and the ICU and Visual C++ runtime DLLs beside it come unmodified from
Playwright's WebKit build for Windows, revision ${revision}
(https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/${revision}/webkit-win64.zip).

JavaScriptCore is part of WebKit (https://webkit.org), licensed under the GNU Lesser General Public
License 2.1 and BSD-style licenses: https://github.com/WebKit/WebKit/tree/main/Source/JavaScriptCore
(COPYING.LIB, LICENSE). Playwright's changes to WebKit: https://github.com/microsoft/playwright/tree/main/browser_patches/webkit.
ThreeRT loads the DLL dynamically; replacing it with a compatible build of JavaScriptCore is supported.
ICU is under the Unicode License: https://github.com/unicode-org/icu/blob/main/LICENSE.
The Visual C++ runtime DLLs are Microsoft's redistributable files.
`);

// 3. The native page.
const dll = join(root, `android/native/target/${target}/release/threert_android.dll`);
if (!flag("--skip-cargo")) {
  const rustflags = `--cfg pocket_guest_jsc_linux -C link-arg=${jscLib} -C link-arg=/ignore:4099`;
  const manifest = join(root, "android/native/Cargo.toml");
  if (windows) {
    run("cargo", ["build", "--locked", "--release", "--target", target, "--manifest-path", manifest], { env: { ...process.env, RUSTFLAGS: rustflags } });
  } else {
    const cargo = join(homedir(), ".cargo/bin");
    run(join(cargo, "cargo"), ["xwin", "build", "--locked", "--release", "--target", target, "--manifest-path", manifest], {
      env: { ...process.env, PATH: `${cargo}:${llvm}:${process.env.PATH}`, RUSTFLAGS: rustflags },
    });
  }
}
if (!existsSync(dll)) throw new Error(`${dll} is missing: run without --skip-cargo`);
copyFileSync(dll, join(stage, "threert_android.dll"));

// 4. DXC beside it: wgpu loads dxcompiler.dll when it finds one, and only with it do shaders get shader model 6.5+,
// which ray queries need (else FXC, and hybrid projects draw raster).
const DXC = { url: "https://github.com/microsoft/DirectXShaderCompiler/releases/download/v1.9.2609/dxc_2026_09_29.zip", sha256: "ad31b1fc8443175d204f77a611fdb3ef2ec42759bdc2f1167368de24a4a7e7f1" };
const dxcZip = join(cache, "dxc.zip");
await fetchPinned(DXC.url, dxcZip, DXC.sha256);
const dxcDir = join(cache, "dxc");
rmSync(dxcDir, { recursive: true, force: true });
mkdirSync(dxcDir);
run(tar, ["-xf", dxcZip, "-C", dxcDir]);
for (const f of ["dxcompiler.dll", "dxil.dll"]) {
  // (The archive's paths have backslashes: bsdtar on macOS keeps them in the name.)
  const from = [join(dxcDir, "bin", "x64", f), join(dxcDir, `bin\\x64\\${f}`)].find(existsSync);
  if (!from) throw new Error(`${f} is not in ${DXC.url}`);
  copyFileSync(from, join(stage, f));
}
mkdirSync(join(R, "licenses/dxc"), { recursive: true });
for (const f of ["LICENSE-MS.txt", "LICENSE-LLVM.txt", "LICENCE-MIT.txt"]) if (existsSync(join(dxcDir, f))) copyFileSync(join(dxcDir, f), join(R, "licenses/dxc", f));
writeFileSync(join(stage, "VERSION"), `${version}\n`);
console.log(`[windows] native parts staged in ${stage}`);
if (flag("--local-only")) process.exit(0);

const stem = `ThreeRT-${version}-windows-x64`;
const setup = `${stem}-setup.exe`;
function sums() {
  const artifacts = [setup, `${stem}.zip`].filter(f => existsSync(join(dist, f)));
  writeFileSync(join(dist, `${stem}-SHA256SUMS.txt`), artifacts.map(f => `${sha(join(dist, f))}  ${f}`).join("\n") + "\n");
  console.log(`\n${artifacts.map(f => join(dist, f)).join("\n")}\n(ThreeRT/ in ${dist} is the portable folder)`);
}

if (windows) {
  // 5–6 here: the app published beside the stage, then the zip, the installer and the sums.
  const publish = join(out, "publish");
  rmSync(publish, { recursive: true, force: true });
  run("dotnet", ["publish", join(here, "app/ThreeRT.csproj"), "-c", "Release", "-r", "win-x64", "-p:Platform=x64", "-p:UseSharedCompilation=false",
    `-p:ThreeRTVersion=${version}`, "-o", publish]);
  if (!existsSync(join(publish, "ThreeRT.exe"))) throw new Error("the publish has no ThreeRT.exe");
  mkdirSync(dist, { recursive: true });
  const final = join(dist, "ThreeRT");
  rmSync(final, { recursive: true, force: true });
  cpSync(publish, final, { recursive: true });
  cpSync(stage, final, { recursive: true });
  const zip = join(dist, `${stem}.zip`);
  rmSync(zip, { force: true });
  // bsdtar writes a zip archive for a .zip name with -a.
  run(tar, ["-a", "-c", "-f", zip, "ThreeRT"], { cwd: dist });
  rmSync(join(dist, setup), { force: true });
  run("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(here, "installer/build.ps1"),
    "-Version", version, "-Source", final, "-Output", dist]);
  if (!existsSync(join(dist, setup))) throw new Error(`Inno Setup made no ${setup}`);
  sums();
  process.exit(0);
}

// 5. The app, published on the Windows machine.
const ssh = ["-o", "IPQoS=none", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=8"];
const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";
function powershell(script: string) {
  // The box's user environment points HTTPS_PROXY at a proxy that is not there.
  const full = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $env:HTTPS_PROXY=''; $env:HTTP_PROXY=''; $env:ALL_PROXY=''; " + script;
  run("ssh", [...ssh, remote, `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(full, "utf16le").toString("base64")}`]);
}
const tarball = (dir: string, items: string[], exclude: string[] = []) =>
  execFileSync("tar", ["-C", dir, ...exclude.flatMap(e => ["--exclude", e]), "-czf", "-", ...items], { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 4 << 30 });
powershell(`New-Item -ItemType Directory -Force ${quote(at)} | Out-Null; if (Test-Path ${quote(at + "/app")}) { Remove-Item ${quote(at + "/app")} -Recurse -Force }`);
run("ssh", [...ssh, remote, `tar -xzf - -C ${at}`], { input: tarball(here, ["app"], ["bin", "obj", "check"]) });
powershell(`Set-Location ${quote(at + "/app")}; if (Test-Path ../out) { Remove-Item ../out -Recurse -Force }; & dotnet publish -c Release -r win-x64 -p:Platform=x64 -p:UseSharedCompilation=false -p:ThreeRTVersion=${version} -o ${quote(at + "/out")}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`);
const app = join(out, "ThreeRT");
rmSync(app, { recursive: true, force: true });
mkdirSync(app, { recursive: true });
execFileSync("sh", ["-c", `ssh ${ssh.join(" ")} ${remote} "tar -czf - -C ${at}/out ." | tar -xzf - -C '${app}'`], { stdio: "inherit" });
if (!existsSync(join(app, "ThreeRT.exe"))) throw new Error("the publish has no ThreeRT.exe");
cpSync(stage, app, { recursive: true });

// 6. The downloads.
mkdirSync(dist, { recursive: true });
const final = join(dist, "ThreeRT");
rmSync(final, { recursive: true, force: true });
renameSync(app, final);
const zip = join(dist, `${stem}.zip`);
rmSync(zip, { force: true });
run("zip", ["-qry", zip, "ThreeRT"], { cwd: dist });
const pkg = at + "/pkg";
powershell(`if (Test-Path ${quote(pkg)}) { Remove-Item ${quote(pkg)} -Recurse -Force }; New-Item -ItemType Directory -Force ${quote(pkg + "/windows/app")} | Out-Null`);
run("ssh", [...ssh, remote, `tar -xzf - -C ${pkg}`], { input: tarball(dist, ["ThreeRT"]) });
run("ssh", [...ssh, remote, `tar -xzf - -C ${pkg}/windows`], { input: tarball(here, ["installer", "app/ThreeRT.ico"]) });
powershell(`& ${quote(pkg + "/windows/installer/build.ps1")} -Version ${quote(version)} -Source ${quote(pkg + "/ThreeRT")} -Output ${quote(pkg)}; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`);
run("scp", ["-q", ...ssh, `${remote}:${pkg}/${setup}`, join(dist, setup)]);
sums();
