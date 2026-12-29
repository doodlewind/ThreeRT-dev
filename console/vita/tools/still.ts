// The player of prepared scenes (console/vita/still): builds it, has the Vita compile its programs, and sends it there.
//
//   bun console/vita/tools/still.ts build <libapp.a's folder> <out>      the player with a compiled script
//   bun console/vita/tools/still.ts compiler <out>                       the guest that compiles Cg
//   bun console/vita/tools/still.ts boot <out>                           starts what `build` or `compiler` made
//   bun console/vita/tools/still.ts cg <programs.json> <programs.bin>    `programs.ts sgx`'s sources, while the compiler runs
//   bun console/vita/tools/still.ts programs <programs.bin> <folder>... Cg files of console/ps3's kind, while the compiler runs
//   bun console/vita/tools/still.ts files <folder>                       a scene's files, those that changed
//   bun console/vita/tools/still.ts card <folder> [begins with]          the same for the player of pieces: the driver writes them itself
//   bun console/vita/tools/still.ts test '{"skip":20,"hold":true}'       what the pad does (still/src/usb.rs)
//   bun console/vita/tools/still.ts shot <out.rgba> | log <out.txt> | status
//
// A Vita with Pocket Devkit's container is on USB, and `bun run vita serve` of that checkout runs. POCKET_DEVKIT_ROOT is the
// checkout, THREERT_VC4 one of threert-vc4.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const HERE = import.meta.dirname, ROOT = resolve(HERE, "../../..");
const beside = (name: string, holds: string) => {
  const found = [process.env[{ "pocket-devkit": "POCKET_DEVKIT_ROOT", "threert-vc4": "THREERT_VC4" }[name]!], join(ROOT, "..", name), join(ROOT, "../..", name)].find((d) => d && existsSync(join(d, holds)));
  if (!found) throw new Error(`no checkout of ${name}`);
  return resolve(found);
};
const TITLE = "P25BFE5E2", GUEST = "still.self";
// PLAYER=areas has the player of worlds in pieces (console/vita/areas) in the place of that of still scenes.
const GUEST_OF = process.env.PLAYER ?? "still", TEST = GUEST_OF === "areas" ? "area-test.json" : "still-test.json";
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** The Vita on USB, for one client at a time. */
async function connect(wait = 90000, alone = true) {
  const devkit = beside("pocket-devkit", "vita/tools/vita-dev.ts");
  const { guardDeviceCommand } = await import(join(devkit, "vendor/pocketjs/tools/device-lease.ts"));
  const { VitaUsbClient } = await import(join(devkit, "vita/tools/vita-dev-client.ts"));
  if (alone) await guardDeviceCommand("vita:usb");
  return new VitaUsbClient(join(devkit, ".pocket-build/vita-usb/share"), TITLE, wait);
}

async function build(out: string, app?: string) {
  const devkit = beside("pocket-devkit", "vita/tools/vita-dev.ts"), pocket = join(devkit, "vendor/pocketjs");
  const { POCKET_PROFILES } = await import(join(pocket, "hosts/index.ts"));
  const { buildVitaProgram } = await import(join(pocket, "tools/vita.ts"));
  const usb = await (await import(join(devkit, "vita/tools/vita-usb.ts"))).prepareVitaUsb();
  const id = randomBytes(16).toString("hex");
  mkdirSync(out, { recursive: true });
  const scratch = mkdtempSync(join(out, "build-"));
  // The compiler has no script, but the linker wants one.
  if (!app) {
    const cc = join(process.env.VITASDK ?? `${process.env.HOME}/vitasdk`, "bin/arm-vita-eabi-");
    writeFileSync(join(scratch, "none.c"), "int none;");
    for (const c of [["gcc", "-c", "none.c", "-o", "none.o"], ["ar", "rcs", "libapp.a", "none.o"]]) execFileSync(cc + c[0], c.slice(1), { cwd: scratch, stdio: "inherit" });
  }
  try {
    const program = await buildVitaProgram({
      program: {
        directory: join(HERE, "..", GUEST_OF), package: `threert-vita-${GUEST_OF}`, unsafe: true,
        env: { AOT_APP: app ? resolve(app) : scratch, POCKET_DEVKIT_ROOT: devkit, POCKETJS_VITA_TITLE_ID: TITLE, POCKETJS_NATIVE_BUILD: id, POCKETJS_VITA_USB_STUB_DIR: usb.stubDir },
      },
      profile: POCKET_PROFILES.vita, projectRoot: pocket, titleId: TITLE,
      cargoArgs: ["--release", "--locked", ...(app ? [] : ["--features", "compiler"])], outputDirectory: scratch, packageDirectory: scratch,
    });
    copyFileSync(program.self, join(out, GUEST));
    writeFileSync(join(out, "still.json"), JSON.stringify({ build: id, sha256: sha256(readFileSync(program.self)), stage: app ? "walking" : "compiler" }, null, 1));
    console.log(id, readFileSync(program.self).length >> 10, "KiB");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function boot(out: string) {
  const info = JSON.parse(readFileSync(join(out, "still.json"), "utf8")), payload = readFileSync(join(out, GUEST));
  if (sha256(payload) !== info.sha256) throw new Error("the guest is not that of still.json");
  const client = await connect();
  // The container ignores a build that runs already.
  if (client.status().nativeBuild !== info.build) await client.command("native", { payload, build: info.build });
  const status = await client.waitFor((s: Record<string, any>) => s.nativeBuild === info.build && (s.error || s.engine?.stage === info.stage));
  if (status.error) throw new Error(status.error);
  console.log("runs", info.build);
}

type Source = { name: string; stage: "vertex" | "fragment"; source: string };
/** Has the compiler guest turn Cg into programs, or takes those it made before. */
async function compile(list: Source[], cache: string) {
  const key = (s: Source) => join(cache, sha256(`${s.stage}\0${s.source}`));
  mkdirSync(cache, { recursive: true });
  const missing = list.filter((s, n) => !existsSync(key(s)) && list.findIndex((o) => key(o) === key(s)) === n);
  if (missing.length) {
    const client = await connect(60000);
    if (client.status().engine?.stage !== "compiler") throw new Error("the compiler does not run: still.ts compiler, then boot");
    const word = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
    let failed = 0;
    // The guest has 30 seconds to answer, and eight programs take about three.
    for (let first = 0; first < missing.length; first += 8) {
      const some = missing.slice(first, first + 8);
      const text = some.flatMap((s) => { const [n, c] = [Buffer.from(s.name), Buffer.from(s.source)]; return [word(s.stage === "vertex" ? 0 : 1), word(n.length), word(c.length), n, c]; });
      const reply = await client.command("stage", { name: "still-cg.bin", into: "card", payload: Buffer.concat([word(some.length), ...text]) });
      const path = join(client.directory, `${reply.requestId}.rgba`), bytes = readFileSync(path);
      let at = 0;
      for (const s of some) {
        const [size, told] = [bytes.readUInt32LE(at), bytes.readUInt32LE(at + 4)], end = at + 8 + size;
        if (size) writeFileSync(key(s), bytes.subarray(at + 8, end));
        else console.error(`${s.name} (${s.stage})\n${bytes.toString("utf8", end, end + told)}`);
        at = end + told;
      }
      rmSync(path);
      failed += reply.failed;
    }
    if (failed) throw new Error(`${failed} programs do not compile`);
  }
  return list.map((s) => new Uint8Array(readFileSync(key(s))));
}

const [task, ...rest] = process.argv.slice(2);
if (task === "build") await build(resolve(rest[1]!), rest[0]!);
else if (task === "compiler") await build(resolve(rest[0]!));
else if (task === "boot") await boot(resolve(rest[0]!));
else if (task === "cg") {
  const { bundleCg } = await import(join(beside("threert-vc4", "compiler/src/cg.ts"), "compiler/src/cg.ts"));
  // JSON has null for a number that no value of the material fills.
  const materials: any[] = JSON.parse(readFileSync(rest[0]!, "utf8"), (_, v) => v ?? undefined);
  const list = materials.flatMap((m) => (["vertex", "fragment"] as const).map((stage) => ({ name: m.name, stage, source: m[stage].source })));
  const made = await compile(list, join(resolve(rest[1]!, ".."), "gxp"));
  writeFileSync(rest[1]!, bundleCg(materials.map((material, n) => ({ material, vertex: made[2 * n], fragment: made[2 * n + 1] }))));
  console.log(`${materials.length} materials, ${readFileSync(rest[1]!).length} bytes`);
} else if (task === "programs") {
  // Cg files as console/ps3 has them, for the player of worlds in pieces: `NAME.v.cg` and `NAME.f.cg` of these folders, the first that has a name.
  const [file, ...folders] = rest as [string, ...string[]], seen = new Map<string, string>();
  for (const d of folders) for (const n of readdirSync(d)) if (n.endsWith(".cg") && !seen.has(n)) seen.set(n, readFileSync(join(d, n), "utf8"));
  const open = (n: string, had = new Set<string>()): string => {
    if (had.has(n)) return "";
    had.add(n);
    const text = seen.get(n);
    if (text === undefined) throw new Error(`no ${n}`);
    return text.replace(/^#include "(.+)"$/gm, (_, inner) => open(inner, had));
  };
  const only = process.env.ONLY?.split(","), list = [...seen.keys()].filter((n) => /\.[vf]\.cg$/.test(n) && (!only || only.includes(n.split(".")[0]!))).sort().map((n) => {
    const at: [number, string][] = [];
    // The console numbers attributes as it likes: their names say which is which.
    const source = open(n).replace(/(\w+)\s*:\s*ATTR(\d+)/g, (_, name, k) => (at.push([+k, name]), name));
    return { name: n.slice(0, -5), stage: n.endsWith(".v.cg") ? "vertex" as const : "fragment" as const, source, at };
  });
  const made = await compile(list, join(resolve(file, ".."), "gxp")), out: Buffer[] = [];
  const word = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }, text = (t: string) => { const b = Buffer.alloc(16); b.write(t, 0, 15); return b; };
  out.push(word(list.length));
  list.forEach((s, i) => {
    out.push(text(s.name), word(s.stage === "vertex" ? 0 : 1), word(s.at.length));
    for (const [k, name] of s.at) out.push(word(k), text(name));
    out.push(word(made[i]!.length), Buffer.from(made[i]!), Buffer.alloc((4 - (made[i]!.length % 4)) % 4));
  });
  writeFileSync(file, Buffer.concat(out));
  console.log(`${list.length} programs, ${readFileSync(file).length >> 10} KiB`);
} else if (task === "files") {
  // What the card has is written down beside the files, so that only what changed goes there.
  const folder = resolve(rest[0]!), note = join(folder, ".sent.json"), sent = existsSync(note) ? JSON.parse(readFileSync(note, "utf8")) : {};
  const client = await connect();
  for (const name of readdirSync(folder).filter((n) => /\.(bin|map)$/.test(n)).sort()) {
    const payload = readFileSync(join(folder, name)), hash = sha256(payload);
    if (sent[name] === hash) continue;
    await client.command("stage", { name: `still-${name}`, into: "card", payload });
    writeFileSync(note, JSON.stringify({ ...Object.assign(sent, { [name]: hash }) }, null, 1));
    console.log(name, payload.length >> 10, "KiB");
  }
} else if (task === "card") {
  // A world has more bytes than the player has memory. The folder is linked into what Pocket Devkit shares, and the player asks for its files.
  const folder = resolve(rest[0]!), note = join(folder, ".sent.json"), sent = existsSync(note) ? JSON.parse(readFileSync(note, "utf8")) : {};
  const client = await connect(), share = `areas-${createHash("sha256").update(folder).digest("hex").slice(0, 8)}`, link = join(client.directory, "../..", share);
  if (!existsSync(link)) symlinkSync(folder, link);
  const names = readdirSync(folder).filter((n) => !n.startsWith(".") && (!rest[1] || rest[1].split(",").some((b) => n.startsWith(b)))).sort();
  const hashes = names.map((n) => { const s = statSync(join(folder, n)); return `${s.size} ${Math.round(s.mtimeMs)}`; });
  const list = names.filter((n, i) => sent[n] !== hashes[i]);
  let at = 0, still = Date.now(), before = -1;
  const id = randomBytes(4).readUInt32LE(), until = Date.now() + 1000 * +(process.env.WAIT ?? 100);
  if (list.length) await client.command("stage", { name: TEST, into: "card", payload: Buffer.from(JSON.stringify({ fetch: [share, list, id] })) });
  while (at < list.length && Date.now() < until) {
    await Bun.sleep(500);
    // While the driver takes a large file nobody else gets a word in.
    const f = (() => { try { return client.status()?.engine?.fetch; } catch { return undefined; } })();
    if (f?.id !== id) continue;
    for (; at < f.done; at++) sent[list[at]!] = hashes[names.indexOf(list[at]!)];
    if (at !== before) { before = at; still = Date.now(); writeFileSync(note, JSON.stringify(sent, null, 1)); }
    if (f.error) throw new Error(f.error);
    if (Date.now() - still > 60000) throw new Error(`nothing for a minute, after ${at} of ${list.length}`);
    if (at === list.length) console.log(`${f.mib} MiB at ${f.mibPerS.toFixed(1)} MiB/s`);
  }
  console.log(`${at} of ${list.length} files`);
} else if (task === "test") console.log(await (await connect()).command("stage", { name: TEST, into: "card", payload: Buffer.from(rest[0]!) }));
else if (task === "shot" || task === "log") {
  const client = await connect();
  if (task === "log") await client.command("stage", { payload: Buffer.from('{"log":true}'), name: TEST, into: "card" });
  const reply = await client.command("capture");
  copyFileSync(join(client.directory, `${reply.requestId}.rgba`), rest[0]!);
  rmSync(join(client.directory, `${reply.requestId}.rgba`));
  console.log(task === "log" ? `${reply.bytes} bytes` : `${reply.width}x${reply.height}`);
} else if (task === "status") console.log(JSON.stringify((await connect(5000, false)).status()));
else throw new Error("still.ts <build | compiler | boot | cg | programs | files | card | test | shot | log | status>");
