// Build the ThreeRT PlayStation Vita Hardware GXM Showcase (`console/vita/runtime`).
// Usage:
//   bun console/vita/tools/build.ts [--title=P25BFE5E2] [--debug] [--pocketjs=/path/to/pocketjs]
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const THREERT_ROOT = resolve(import.meta.dir, "../../..");
const args = Bun.argv.slice(2);
const pocketjsArg =
  args.find((a) => a.startsWith("--pocketjs="))?.slice("--pocketjs=".length) ??
  process.env.POCKETJS_ROOT ??
  resolve(THREERT_ROOT, "../pocketjs");
const POCKETJS_ROOT = resolve(pocketjsArg);

if (!existsSync(join(POCKETJS_ROOT, "tools/vita.ts"))) {
  console.error(
    `PocketJS checkout not found at ${POCKETJS_ROOT}.\n` +
      `Set POCKETJS_ROOT or pass --pocketjs=/path/to/pocketjs.`,
  );
  process.exit(1);
}

const [
  { POCKET_BINDING_GENERATION },
  { hashPocketProfile },
  { buildVitaProgram },
  { POCKET_PROFILES },
  { prepareApplication },
] = await Promise.all([
  import(join(POCKETJS_ROOT, "contracts/spec/binding-generation.ts")),
  import(join(POCKETJS_ROOT, "framework/src/profile.ts")),
  import(join(POCKETJS_ROOT, "tools/vita.ts")),
  import(join(POCKETJS_ROOT, "hosts/index.ts")),
  import(join(POCKETJS_ROOT, "tools/build/inputs.ts")),
]);

const APP_CONFIG = resolve(THREERT_ROOT, "console/vita/app/pocket.host.config.ts");
const PROGRAM_DIR = resolve(THREERT_ROOT, "console/vita/runtime");
const BUILD_DIR = resolve(THREERT_ROOT, "out/console-vita/build");
const DIST_DIR = resolve(THREERT_ROOT, "out/console-vita/dist");

const titleArg =
  args.find((a) => a.startsWith("--title="))?.slice("--title=".length) ?? "P25BFE5E2";
const release = !args.includes("--debug");
const cargoArgs = release ? ["--release"] : [];

const profile = POCKET_PROFILES["vita"];
mkdirSync(BUILD_DIR, { recursive: true });
mkdirSync(DIST_DIR, { recursive: true });

// Ensure `console/node_modules/` symlinks `@pocketjs/framework` and `solid-js` into
// the PocketJS checkout so the PocketJS compiler resolves them without adding
// PocketJS-specific dependencies to ThreeRT's root package.json.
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

// 1. Compile the Vita JS + PAK bundle through the canonical PocketJS compiler.
console.log("ThreeRT Vita: compiling console/vita/app bundle...");
const compileProc = Bun.spawnSync(
  [
    process.execPath,
    join(POCKETJS_ROOT, "tools/pocket.ts"),
    "compile",
    "--config",
    APP_CONFIG,
    "--target",
    "vita",
    "--outdir",
    BUILD_DIR,
  ],
  { cwd: POCKETJS_ROOT, stdout: "inherit", stderr: "inherit" },
);
if (compileProc.exitCode !== 0) {
  process.exit(compileProc.exitCode ?? 1);
}

const bundlePath = join(BUILD_DIR, "vita-three-showcase.pkb");
const application = prepareApplication(
  {
    profile,
    profileHash: hashPocketProfile(profile),
    hostAbi: POCKET_BINDING_GENERATION,
    dependencies: [],
  },
  bundlePath,
  BUILD_DIR,
);

const nativeBuild = createHash("sha256")
  .update("threert-vita-console:")
  .update(String(Date.now()))
  .digest("hex")
  .slice(0, 32);

const built = await buildVitaProgram({
  program: {
    directory: PROGRAM_DIR,
    package: "threert-vita-console",
    unsafe: true,
    env: {
      POCKETJS_VITA_PLAN: application.planPath,
      POCKETJS_VITA_TITLE_ID: titleArg,
      POCKETJS_NATIVE_BUILD: nativeBuild,
    },
  },
  profile,
  application,
  projectRoot: POCKETJS_ROOT,
  titleId: titleArg,
  cargoArgs,
  outputDirectory: BUILD_DIR,
  packageDirectory: DIST_DIR,
});

const selfBytes = readFileSync(built.self);
const selfSha256 = createHash("sha256").update(selfBytes).digest("hex");
const runtimeJson = {
  titleId: built.titleId,
  output: built.output,
  nativeBuild,
  self: `${built.output}.self`,
  selfSha256,
  selfBytes: selfBytes.length,
  profileHash: built.profileHash,
  projectRoot: THREERT_ROOT,
  plan: JSON.parse(readFileSync(application.planPath, "utf8")),
};
const metaPath = join(DIST_DIR, `${built.output}.runtime.json`);
writeFileSync(metaPath, JSON.stringify(runtimeJson, null, 2) + "\n");
console.log(
  `ThreeRT Vita: built SELF (${(selfBytes.length / 1024 / 1024).toFixed(2)} MiB) -> ${built.self}`,
);
console.log(`ThreeRT Vita: runtime metadata -> ${metaPath}`);
