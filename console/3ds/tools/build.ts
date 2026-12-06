// Build the ThreeRT Nintendo 3DS Console Runtime (.3dsx) and 4-demo Showcase bundle (.pkb).
// Automatically downscales canonical `console/showcase/assets/*.png` to Old-3DS-friendly POT sizes
// using sharp (keeping `helmet.mesh.bin` at full 15,452-triangle detail).
// Usage:
//   bun console/3ds/tools/build.ts [--app-only] [--runtime-only] [--pocketjs=/path/to/pocketjs]
import { copyFileSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";

const THREERT_ROOT = resolve(import.meta.dir, "../../..");
const args = Bun.argv.slice(2);
const pocketjsArg =
  args.find((a) => a.startsWith("--pocketjs="))?.slice("--pocketjs=".length) ??
  process.env.POCKETJS_ROOT ??
  resolve(THREERT_ROOT, "../pocketjs");
const POCKETJS_ROOT = resolve(pocketjsArg);

if (!existsSync(join(POCKETJS_ROOT, "tools/build/3ds/native.ts"))) {
  console.error(
    `PocketJS checkout not found at ${POCKETJS_ROOT}.\n` +
      `Set POCKETJS_ROOT or pass --pocketjs=/path/to/pocketjs.`,
  );
  process.exit(1);
}

const appOnly = args.includes("--app-only");
const runtimeOnly = args.includes("--runtime-only");

const [
  { POCKET_BINDING_GENERATION },
  { canonicalProfileJson, hashPocketProfile },
  { POCKET_PROFILES },
  { exportProfile },
  { containerPathFor, prepareNative3ds, runNative3dsMake },
] = await Promise.all([
  import(join(POCKETJS_ROOT, "contracts/spec/binding-generation.ts")),
  import(join(POCKETJS_ROOT, "framework/src/profile.ts")),
  import(join(POCKETJS_ROOT, "hosts/index.ts")),
  import(join(POCKETJS_ROOT, "tools/profile-export.ts")),
  import(join(POCKETJS_ROOT, "tools/build/3ds/native.ts")),
]);

const DIR_3DS = resolve(THREERT_ROOT, "console/3ds");
const PS3_ENGINE = resolve(THREERT_ROOT, "console/ps3/engine");
const SHOWCASE_ASSETS = resolve(THREERT_ROOT, "console/showcase/assets");
const OUT_DIR = resolve(THREERT_ROOT, "out/console-3ds");
const ASSETS_OUT = join(OUT_DIR, "assets");
const APP_OUT = join(OUT_DIR, "app");
const ROMFS_DIR = join(OUT_DIR, "romfs");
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

// Prepare Old-3DS-sized textures (power-of-two, fitting comfortably inside Old 3DS's 29 MB linear RAM)
const TEX_TARGETS: ReadonlyArray<readonly [string, number, number]> = [
  ["helmet.albedo.png", 256, 256],
  ["helmet.mrao.png", 256, 256],
  ["helmet.emissive.png", 256, 256],
  ["helmet.normal.png", 256, 256],
  ["helmet.env.png", 128, 64],
  ["env.sunset.png", 128, 64],
  ["env.studio.png", 128, 64],
  ["earth.day.png", 512, 256],
  ["earth.night.png", 512, 256],
  ["earth.brc.png", 256, 128],
  ["earth.normal.png", 256, 128],
  ["moon.albedo.png", 256, 128],
];

async function prepare3dsAssets(): Promise<void> {
  mkdirSync(ASSETS_OUT, { recursive: true });
  copyFileSync(join(SHOWCASE_ASSETS, "helmet.mesh.bin"), join(ASSETS_OUT, "helmet.mesh.bin"));
  await Promise.all(
    TEX_TARGETS.map(async ([name, w, h]) => {
      const dst = join(ASSETS_OUT, name);
      if (existsSync(dst)) return;
      await sharp(join(SHOWCASE_ASSETS, name))
        .resize(w, h, { fit: "fill", kernel: sharp.kernel.lanczos3 })
        .png()
        .toFile(dst);
    }),
  );
}

const pkbPath = join(APP_OUT, "threert-3ds.pkb");
if (!runtimeOnly) {
  console.log("ThreeRT 3DS: preparing Old-3DS-optimized POT showcase assets...");
  await prepare3dsAssets();
  console.log("ThreeRT 3DS: compiling console/3ds/app (5-demo showcase)...");
  mkdirSync(APP_OUT, { recursive: true });
  const proc = Bun.spawnSync(
    [
      process.execPath,
      join(POCKETJS_ROOT, "tools/pocket.ts"),
      "compile",
      "--config",
      join(DIR_3DS, "app/pocket.host.config.ts"),
      "--target",
      "3ds-runtime",
      "--outdir",
      APP_OUT,
    ],
    { cwd: POCKETJS_ROOT, stdout: "inherit", stderr: "inherit" },
  );
  if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);
  console.log(`ThreeRT 3DS: built bundle -> ${pkbPath}`);
}

if (!appOnly) {
  const profile = POCKET_PROFILES["3ds-runtime"];
  mkdirSync(RUNTIME_OUT, { recursive: true });
  mkdirSync(BUILD_DIR, { recursive: true });
  mkdirSync(ROMFS_DIR, { recursive: true });
  if (existsSync(pkbPath)) {
    copyFileSync(pkbPath, join(ROMFS_DIR, "app.pkb"));
  }

  exportProfile(
    {
      profile,
      profileHash: hashPocketProfile(profile),
      hostAbi: POCKET_BINDING_GENERATION,
      dependencies: [],
    },
    BUILD_DIR,
  );

  console.log("ThreeRT 3DS: building threert-3ds.3dsx via devkitpro/devkitarm...");
  const native = await prepareNative3ds({
    packageName: "pocket-native-program",
    archiveName: "libpocket_native_program.a",
    targetDirectory: join(POCKETJS_ROOT, ".pocket-build/native/3ds/minimal"),
    cargoArgs: ["--features", "host-backend,host-hooks"],
    roots: [DIR_3DS, PS3_ENGINE, RUNTIME_OUT, BUILD_DIR, ROMFS_DIR],
  });

  const out3dsx = join(RUNTIME_OUT, "threert-3ds.3dsx");
  rmSync(out3dsx, { force: true });

  const env: Record<string, string> = {
    POCKETJS_ROOT: containerPathFor(POCKETJS_ROOT, native.mounts),
    PS3_ENGINE: containerPathFor(PS3_ENGINE, native.mounts),
    POCKETJS_TARGET: profile.id,
    POCKETJS_HOST_ABI: String(POCKET_BINDING_GENERATION),
    POCKETJS_PROFILE_JSON: canonicalProfileJson(profile),
    POCKETJS_PROFILE_HASH: hashPocketProfile(profile),
    POCKETJS_RUNTIME_LIB: containerPathFor(native.library, native.mounts),
    POCKETJS_QUICKJS_DIR: containerPathFor(native.quickJsDirectory, native.mounts),
    POCKETJS_BUILD_DIR: containerPathFor(BUILD_DIR, native.mounts),
    POCKETJS_OUT_3DSX: containerPathFor(out3dsx, native.mounts),
  };
  if (existsSync(join(ROMFS_DIR, "app.pkb"))) {
    env.POCKETJS_ROMFS_DIR = containerPathFor(ROMFS_DIR, native.mounts);
  }

  await runNative3dsMake({
    directory: join(DIR_3DS, "runtime"),
    mounts: native.mounts,
    profile,
    environment: env,
  });
  console.log(`ThreeRT 3DS: built 3DSX -> ${out3dsx}`);
}
