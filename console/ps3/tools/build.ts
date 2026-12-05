// Build the ThreeRT PlayStation 3 Console Runtime (Cell PPU + 6x SPU + RSX NV40) and apps.
// Usage:
//   bun console/ps3/tools/build.ts [--apps-only] [--runtime-only] [--pocketjs=/path/to/pocketjs]
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const THREERT_ROOT = resolve(import.meta.dir, "../../..");
const args = Bun.argv.slice(2);
const pocketjsArg =
  args.find((a) => a.startsWith("--pocketjs="))?.slice("--pocketjs=".length) ??
  process.env.POCKETJS_ROOT ??
  resolve(THREERT_ROOT, "../pocketjs");
const POCKETJS_ROOT = resolve(pocketjsArg);

if (!existsSync(join(POCKETJS_ROOT, "tools/build/ps3/native.ts"))) {
  console.error(
    `PocketJS checkout not found at ${POCKETJS_ROOT}.\n` +
      `Set POCKETJS_ROOT or pass --pocketjs=/path/to/pocketjs.`,
  );
  process.exit(1);
}

const appsOnly = args.includes("--apps-only");
const runtimeOnly = args.includes("--runtime-only");

const [
  { POCKET_BINDING_GENERATION },
  { canonicalProfileJson, hashPocketProfile },
  { POCKET_PROFILES },
  { exportProfile },
  { containerPathFor, prepareNativePs3, runNativePs3Make },
] = await Promise.all([
  import(join(POCKETJS_ROOT, "contracts/spec/binding-generation.ts")),
  import(join(POCKETJS_ROOT, "framework/src/profile.ts")),
  import(join(POCKETJS_ROOT, "hosts/index.ts")),
  import(join(POCKETJS_ROOT, "tools/profile-export.ts")),
  import(join(POCKETJS_ROOT, "tools/build/ps3/native.ts")),
]);

const PS3_DIR = resolve(THREERT_ROOT, "console/ps3");
const OUT_DIR = resolve(THREERT_ROOT, "out/console-ps3");
const RUNTIME_OUT = join(OUT_DIR, "runtime");
const BUILD_DIR = join(OUT_DIR, "native");

mkdirSync(OUT_DIR, { recursive: true });

// Link `@pocketjs/framework` and `solid-js` into `console/node_modules/` for PocketJS bundler.
const consoleNodeModules = resolve(THREERT_ROOT, "console/node_modules");
for (const [pkg, target] of [
  ["@pocketjs/framework", POCKETJS_ROOT],
  ["solid-js", join(POCKETJS_ROOT, "node_modules/solid-js")],
] as const) {
  if (!existsSync(target)) {
    throw new Error(`Missing ${target}; run 'bun install' inside ${POCKETJS_ROOT}`);
  }
  const link = join(consoleNodeModules, pkg);
  mkdirSync(dirname(link), { recursive: true });
  rmSync(link, { recursive: true, force: true });
  symlinkSync(target, link, "dir");
}

if (!runtimeOnly) {
  for (const app of ["showcase", "threert-scenes"] as const) {
    console.log(`ThreeRT PS3: compiling console/ps3/apps/${app}...`);
    const out = join(OUT_DIR, app);
    mkdirSync(out, { recursive: true });
    const proc = Bun.spawnSync(
      [
        process.execPath,
        join(POCKETJS_ROOT, "tools/pocket.ts"),
        "compile",
        "--config",
        join(PS3_DIR, "apps", app, "pocket.host.config.ts"),
        "--target",
        "ps3-runtime",
        "--outdir",
        out,
      ],
      { cwd: POCKETJS_ROOT, stdout: "inherit", stderr: "inherit" },
    );
    if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);
  }
}

if (!appsOnly) {
  const profile = POCKET_PROFILES["ps3-runtime"];
  mkdirSync(RUNTIME_OUT, { recursive: true });
  mkdirSync(BUILD_DIR, { recursive: true });
  exportProfile(
    {
      profile,
      profileHash: hashPocketProfile(profile),
      hostAbi: POCKET_BINDING_GENERATION,
      dependencies: [],
    },
    BUILD_DIR,
  );

  console.log("ThreeRT PS3: building EBOOT.BIN & PKG via hldtux/ps3dev...");
  const native = await prepareNativePs3({
    packageName: "pocket-native-program",
    archiveName: "libpocket_native_program.a",
    targetDirectory: join(POCKETJS_ROOT, ".pocket-build/native/ps3"),
    cargoArgs: ["--features", "host-backend,host-hooks"],
    roots: [PS3_DIR, RUNTIME_OUT, BUILD_DIR],
  });

  const outEboot = join(RUNTIME_OUT, "EBOOT.BIN");
  const outPkg = join(RUNTIME_OUT, "threert-ps3.pkg");
  rmSync(outEboot, { force: true });
  rmSync(outPkg, { force: true });

  await runNativePs3Make({
    directory: join(PS3_DIR, "runtime"),
    mounts: native.mounts,
    profile,
    environment: {
      POCKETJS_ROOT: containerPathFor(POCKETJS_ROOT, native.mounts),
      POCKETJS_TARGET: profile.id,
      POCKETJS_HOST_ABI: String(POCKET_BINDING_GENERATION),
      POCKETJS_PROFILE_JSON: canonicalProfileJson(profile),
      POCKETJS_PROFILE_HASH: hashPocketProfile(profile),
      POCKETJS_RUNTIME_LIB: containerPathFor(native.library, native.mounts),
      POCKETJS_QUICKJS_DIR: containerPathFor(native.quickJsDirectory, native.mounts),
      POCKETJS_BUILD_DIR: containerPathFor(BUILD_DIR, native.mounts),
      POCKETJS_OUT_EBOOT: containerPathFor(outEboot, native.mounts),
      POCKETJS_OUT_PKG: containerPathFor(outPkg, native.mounts),
    },
  });
  console.log(`ThreeRT PS3: built EBOOT -> ${outEboot}`);
  console.log(`ThreeRT PS3: built PKG   -> ${outPkg}`);
}
