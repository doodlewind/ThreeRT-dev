// Windows development host. Use the JavaScriptCore C API in Playwright's
// WebKit build, with no browser process. Keep the DLLs and import library in
// ignored build output, not in the SDK or the system search path.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** The x64 MSVC tools' directory (dumpbin, lib), from the newest Visual Studio with the C++ tools. */
export function msvc() {
  const vswhere = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!existsSync(vswhere)) throw new Error("Install Visual Studio Build Tools with Desktop development with C++");
  const vs = execFileSync(vswhere, [
    "-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
    "-property", "installationPath",
  ], { encoding: "utf8" }).trim();
  const version = readFileSync(join(vs, "VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt"), "utf8").trim();
  return join(vs, "VC/Tools/MSVC", version, "bin/Hostx64/x64");
}

export function windowsJsc(root: string, out: string) {
  if (process.arch !== "x64") throw new Error("The Windows WebGPU sample requires x64 MSVC and x64 JavaScriptCore");
  const cache = join(root, "out/windows");
  const pw = join(root, "node_modules/playwright-core");
  const { browsers } = JSON.parse(readFileSync(join(pw, "browsers.json"), "utf8"));
  const revision = browsers.find((b: { name: string }) => b.name === "webkit").revision;
  const dir = process.env.THREERT_JSC_DIR ? resolve(process.env.THREERT_JSC_DIR) : join(cache, "webkit-" + revision);
  const dll = join(dir, "JavaScriptCore.dll");
  mkdirSync(cache, { recursive: true });
  if (!process.env.THREERT_JSC_DIR && !existsSync(dll)) {
    console.log("[build] Downloading Playwright WebKit for the Windows JavaScriptCore development runtime");
    execFileSync(process.execPath, [join(pw, "cli.js"), "install", "webkit"], {
      stdio: "inherit", env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache },
    });
  }
  const tools = msvc();
  const exports = execFileSync(join(tools, "dumpbin.exe"), ["/exports", dll], { encoding: "utf8" });
  const names = [...exports.matchAll(/\s(JS\w+)\s*$/gm)].map(m => m[1]);
  if (!names.includes("JSEvaluateScript")) throw new Error("Missing JavaScriptCore C exports in " + dll);
  // The engine's own run loop, which has no C function. See `chores` in runtime/crates/jsc.
  const cycle = exports.match(/\s(\?cycle@RunLoop@WTF@@\S+)/)?.[1];
  if (!cycle) throw new Error("Missing WTF::RunLoop::cycle in " + dll);
  names.push(cycle);
  const def = join(cache, "JavaScriptCore.def");
  const lib = join(cache, "JavaScriptCore.lib");
  const contents = ["LIBRARY JavaScriptCore.dll", "EXPORTS", ...names, ""].join("\n");
  if (!existsSync(lib) || !existsSync(def) || readFileSync(def, "utf8") !== contents) {
    writeFileSync(def, contents);
    execFileSync(join(tools, "lib.exe"), ["/nologo", "/machine:x64", "/def:" + def, "/out:" + lib]);
  }
  // The pinned pocket-guest-jsc exposes its C handles on Apple and via this
  // cfg on non-Apple hosts. Supply the Microsoft import library ourselves.
  const prior = process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? process.env.RUSTFLAGS?.split(/\s+/) ?? [];
  const flags = [...prior, "--cfg", "pocket_guest_jsc_linux", "-C", "link-arg=" + lib];
  for (const file of readdirSync(dir)) {
    if (/^(JavaScriptCore|icu(dt|in|uc)\d+)\.dll$/i.test(file)) copyFileSync(join(dir, file), join(out, file));
  }
  return { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") };
}
