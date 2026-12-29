// A prepared scene for a console, with all that its player needs of it (docs/PREPARE.md):
//
//   node console/still/make.ts <ps3 | vita | videocore> <prepared scene> <app.ts> <out> [step ...]
//
// The steps are fit, views, programs, pack and player; without any it takes all of them. The first four make <out>/files, what lies
// beside the program on the console, and the last one the program with the app's script in it. A device is a row of
// numbers here: what room it has, what it draws and how fast. Nothing knows which scene it is.
//
// It takes a checkout of threert-vc4 (THREERT_VC4, or beside this one) for the compiler of materials, bun, uv, a Rust toolchain
// and tsn. For the PS3 Docker and Cg, for the Vita vitasdk and Pocket Devkit, for the Pi zig: console/README.md.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

interface Device {
  /** Bytes that the geometry may have, of a vertex and of an index; how many triangles one body may have. */
  geometry: unknown; vertex: number; body: number;
  /** The least error that shows: metres at a metre's distance. Half the picture's width and height there. */
  radians: number; tan: readonly [number, number];
  /** What it has time for: triangles of a picture in dry weather, of one in a mirror, and of one in wet weather. */
  triangles: readonly [dry: number, mirror: number, wet: number];
  /** For `programs.ts`. */
  programs: string;
}
const DEVICES: Record<string, Device> = {
  // 256 MB for the GPU. Its SPUs find out by themselves which triangles show, so it needs a list only of those that throw shadows.
  ps3: { geometry: { vertices: 148_600_000, indices: 24_000_000 }, vertex: 40, body: 12000, radians: 0.00127, tan: [0.811, 0.456], triangles: [200_000, 33_333, 133_333], programs: "rsx" },
  // All vertices stay in memory, and lists come from the card.
  vita: { geometry: 150_000_000, vertex: 34, body: 8000, radians: 0.0024, tan: [0.805, 0.456], triangles: [90_000, 10_000, 48_000], programs: "sgx" },
  // Vertices come from the card too, in portions, so there may be far more of them than the 512 MB of a CM0 have room for.
  videocore: { geometry: 400_000_000, vertex: 34, body: 6000, radians: 0.0019, tan: [0.811, 0.456], triangles: [48_000, 9000, 40_000], programs: "qpu" },
};
const STEPS = ["fit", "views", "programs", "pack", "player"];
/** Bytes of a portion that is read from the card at once. */
const PORTION = 262144;
/** Metres around the eye in which the sun's shadows are drawn for every pixel. */
const CAST = 62;

const [name = "", prepared, source, to, ...wanted] = process.argv.slice(2), device = DEVICES[name];
if (!device || !to || wanted.some((step) => !STEPS.includes(step))) throw new Error(`make.ts <${Object.keys(DEVICES).join(" | ")}> <prepared scene> <app.ts> <out> [${STEPS.join(" | ")} ...]`);
const HERE = import.meta.dirname, ROOT = resolve(HERE, "../.."), OUT = resolve(to), FILES = join(OUT, "files"), out = (file: string) => join(OUT, file);
const VC4 = resolve(process.env.THREERT_VC4 ?? [join(ROOT, "../threert-vc4"), join(ROOT, "../../threert-vc4")].find((d) => existsSync(d)) ?? "../threert-vc4");
const does = (step: string) => !wanted.length || wanted.includes(step);

/** Runs something to its end, with the time that it took. */
function run(command: string, args: readonly string[], env: Record<string, string> = {}, cwd = ROOT) {
  const began = performance.now();
  return new Promise<void>((done, fail) => spawn(command, args, { cwd, stdio: "inherit", env: { ...process.env, THREERT_VC4: VC4, ...env } }).on("error", fail).on("close", (code) => {
    const what = [command, ...args].slice(0, 4).join(" ");
    if (code) return fail(new Error(`failed: ${what}`));
    console.log(`${((performance.now() - began) / 1000).toFixed(0)} s: ${what}`);
    done();
  }));
}
const python = (file: string, ...args: string[]) => run("uv", ["run", "-q", ...["numpy", "scipy", "pillow", "meshoptimizer"].flatMap((p) => ["--with", p]), "python", join(ROOT, file), ...args]);
const programs = (task: string, file: string, ...more: string[]) => run("bun", [join(HERE, "app/programs.ts"), task, out("app.json"), file, ...more]);
const look = (file: string, ...more: string[]) => run("cargo", ["run", "-q", "--release", "--locked", "--manifest-path", join(HERE, "look/Cargo.toml"), "--", out("share"), out(file), out("views.json"), ...more]);

mkdirSync(FILES, { recursive: true });
const ps3 = name === "ps3", layouts = out(ps3 ? "cg/layouts.json" : "layouts.json");
if (ps3) mkdirSync(out("cg"), { recursive: true });
if (does("fit")) {
  const { geometry, vertex, body, radians } = device;
  await run("node", ["packages/three/src/prepare/fit-file.ts", resolve(prepared!), out("share"), JSON.stringify({ geometry, vertex, index: 2.05, radians, body, light: ["sky", "sun", "sun-sent", "lamps"] })]);
}
await run("node", [join(HERE, "app/declare.ts"), resolve(source!), out("share"), OUT]);
await programs("layouts", layouts, ...(ps3 ? ["rsx"] : []));
const app = JSON.parse(readFileSync(out("app.json"), "utf8")) as { play?: string; hud?: string }, script = app.play ? ["--play", app.play] : [];
// Where a game with a HUD runs in the engine of that, the player beside it has none (app/apart.ts).
const apart = name === "videocore" && !!app.hud, entry = apart ? ["--app", join(HERE, "app/far.ts")] : script;

async function views() {
  await python("console/still/app/dress.py", "views", out("share"), out("app.json"), out("views.json"), String(device!.radians), ...device!.tan.map(String), ...device!.triangles.map(String), ...(name === "videocore" ? ["behind=0.5"] : []));
  await (ps3 ? look("casters", `cast=${CAST}`) : look("shown"));
}
async function player() {
  if (ps3) return run("python3", ["console/ps3/tools/native.py", "--out", OUT, ...script, "--appid", process.env.APPID ?? "TRTS00001", "--title", process.env.TITLE ?? "ThreeRT", "--data", FILES, "--pkg"]);
  if (name === "vita") {
    await python("console/still/app/library.py", ...script, "--out", out("lib"), "--vita");
    return run("bun", ["console/vita/tools/still.ts", "build", out("lib"), out("player")]);
  }
  // For the board, or with HERE=1 for this computer: threert-vc4 has the GPU in software.
  const here = !!process.env.HERE, target = "aarch64-unknown-linux-gnu";
  await python("console/still/app/library.py", ...entry, "--out", out("lib"), ...(here ? [] : ["--cc", "zig cc -target aarch64-linux-gnu", "--ar", "zig ar"]));
  await run("cargo", [here ? "build" : "zigbuild", "--release", ...(here ? [] : ["--target", `${target}.2.36`])], { AOT_APP: out("lib") }, VC4);
  copyFileSync(join(VC4, "target", here ? "" : target, "release/vc4rt"), out("vc4rt"));
}
async function pack() {
  if (ps3) return python("console/ps3/tools/title.py", out("share"), out("app.json"), OUT);
  if (name === "vita") return python("console/vita/tools/still.py", out("share"), out("shown"), out("app.json"), layouts, FILES);
  await python("console/still/app/dress.py", "pack", out("share"), out("app.json"), layouts, join(FILES, "scene"), String(PORTION), out("shown"));
  // A game with a HUD of its own runs beside the player, in the engine that is in vc4rt.
  if (apart) await run("node", ["--no-warnings", join(HERE, "app/script.ts"), out("app.json"), join(VC4, "pocket.host.json"), FILES]);
  const pictures = readdirSync(FILES).filter((file) => file.endsWith(".raw")).map((file) => join(FILES, file));
  await run("cargo", ["run", "-q", "--release", "--", "tex", "etc1", ...pictures], {}, VC4);
  for (const picture of pictures) rmSync(picture);
}
const translated = () => programs(device.programs, name === "videocore" ? join(FILES, "programs.qpu") : out(ps3 ? "cg" : "sgx.json"));

// What does not wait for each other at the same time. The PS3's program is packed with its files.
await Promise.all([does("views") && views(), does("programs") && translated(), !ps3 && does("player") && player()]);
if (does("pack")) await pack();
if (ps3 && does("player")) await player();
if (name === "vita") console.log(`The Vita compiles the programs itself, once:
  bun console/vita/tools/still.ts compiler ${out("compiler")} && bun console/vita/tools/still.ts boot ${out("compiler")}
  bun console/vita/tools/still.ts cg ${out("sgx.json")} ${join(FILES, "programs.bin")}
  bun console/vita/tools/still.ts files ${FILES} && bun console/vita/tools/still.ts boot ${out("player")}`);
