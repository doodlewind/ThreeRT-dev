// The native page as a static library, for both iPhone apps: ThreeRT with its library (build.ts) and one game as an app of
// its own (game.ts).
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildPage, targetFlags } from "../tools/tsn/build.ts";
import { clientUnits } from "./units.ts";

const root = resolve(import.meta.dirname, "..");

export interface NativePage {
  /** The folder of the page's scripts (runtime.js, three-hybrid.js, …). */
  page: string;
  /** Where the libraries go. */
  lib: string;
  device: boolean;
  /** Makes the page's scripts and the modules of a built package machine code, with the WebAssembly modules (files) that they use. `work`: where; the next build uses its objects again. */
  compiled?: { package: string; work: string; wasm?: string[] };
  /** Lets the page reach the network by itself: a game that is an app of its own. The library's shell answers its pages. */
  network?: boolean;
  /** Takes the native page that is in `lib` already. */
  skipCargo?: boolean;
}

export const triple = (device: boolean) => device ? "aarch64-apple-ios" : "aarch64-apple-ios-sim";

/** Builds it into `lib` and returns the linker's flags for what goes with it. */
export async function nativePage({ page, lib, device, compiled, network, skipCargo }: NativePage): Promise<string[]> {
  // An iPhone's JavaScriptCore only interprets: with `compiled`, the scripts the client evaluates (ThreeRT/Page.swift) and the
  // package's modules are a static library of their own, and the native page runs those.
  const linkArgs: string[] = [], features = network ? ["--features", "network"] : [], env: Record<string, string> = {}, target = triple(device);
  mkdirSync(lib, { recursive: true });
  if (compiled) {
    const built = await buildPage({ out: compiled.work, units: clientUnits(page, compiled.package), wasm: compiled.wasm, target, log: line => console.log(`[compiled] ${line}`) });
    copyFileSync(built.library, join(lib, "libthreert_page.a"));
    cpSync(built.notices, join(page, "licenses/tsn"), { recursive: true });
    linkArgs.push("-lthreert_page", ...built.linkArgs);
    features.push("--features", "tsn");
    Object.assign(env, { THREERT_TSN_PAGE: compiled.work }, targetFlags(built));
  }
  if (!skipCargo) {
    const out = process.env.THREERT_IOS_TARGET_DIR ?? join(root, "android/native/target");
    execFileSync("cargo", ["rustc", "--locked", "--release", "--lib", "--crate-type", "staticlib", "--target", target,
      "--manifest-path", join(root, "android/native/Cargo.toml"), ...features],
    { stdio: "inherit", cwd: root, env: { ...process.env, ...env, CARGO_TARGET_DIR: out, IPHONEOS_DEPLOYMENT_TARGET: "17.0" } });
    copyFileSync(join(out, target, "release/libthreert_android.a"), join(lib, "libthreert_android.a"));
  }
  if (!existsSync(join(lib, "libthreert_android.a"))) throw new Error(`${lib}/libthreert_android.a is missing: run without --skip-cargo`);
  return linkArgs;
}

/** What signs for the team: an App Store Connect key in the environment, or else the account Xcode is signed in with. */
export const ascAuth = () => process.env.THREERT_ASC_KEY && process.env.THREERT_ASC_KEY_ID && process.env.THREERT_ASC_ISSUER
  ? ["-authenticationKeyPath", process.env.THREERT_ASC_KEY, "-authenticationKeyID", process.env.THREERT_ASC_KEY_ID, "-authenticationKeyIssuerID", process.env.THREERT_ASC_ISSUER]
  : [];

/** The iPhone to install on: the one asked for by UDID or name, else the only one there is. */
export function iphone(wanted?: string): string {
  const raw = execFileSync("xcrun", ["devicectl", "list", "devices", "--json-output", "/dev/stdout", "--quiet"], { encoding: "utf8" });
  type Device = { hardwareProperties?: { reality?: string; deviceType?: string; udid?: string }; deviceProperties?: { name?: string } };
  const all = (JSON.parse(raw.slice(raw.indexOf("{"))).result.devices as Device[])
    .filter(d => d.hardwareProperties?.reality === "physical" && /^(iPhone|iPad)$/.test(d.hardwareProperties.deviceType ?? ""))
    .map(d => ({ udid: d.hardwareProperties!.udid!, name: d.deviceProperties?.name ?? "" }));
  const pick = wanted ? all.filter(d => d.udid === wanted || d.name === wanted) : all;
  if (pick.length === 1) return pick[0].udid;
  throw new Error(!all.length ? "No iPhone. Connect one, unlock it and trust this Mac." : `${wanted ? `No iPhone ${wanted}` : "Several devices"}: choose one with --device <${all.map(d => d.name || d.udid).join(" | ")}>`);
}
