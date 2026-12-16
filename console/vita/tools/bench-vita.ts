// Real-Hardware PS Vita Verification, Hot-Push & Multi-Game Benchmark Suite (`bench-vita.ts`).
// Drives Pocket Devkit (`P25BFE5E2`) over USBHostFS:
//   bun console/vita/tools/bench-vita.ts deploy
//   bun console/vita/tools/bench-vita.ts push [--pocketjs=/path/to/pocketjs]
//   bun console/vita/tools/bench-vita.ts verify [--slug=neon-coast-z2eikiyl4tnx] [--quality=auto] [--duration=12000]
//   bun console/vita/tools/bench-vita.ts capture --name=library

import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { PNG } from "pngjs";
import { VITA_CATALOG_GAMES } from "../catalog/generated-plans.ts";
import type { GraphicsPreference } from "../player/budget-vita.ts";

const THREERT_ROOT = resolve(import.meta.dir, "../../..");
const argv = Bun.argv.slice(2);
const cmd = argv.find((a) => !a.startsWith("--")) ?? "verify";
const defaultDevkit = existsSync(resolve(THREERT_ROOT, "../pocket-devkit/vita/tools/vita-dev.ts"))
  ? resolve(THREERT_ROOT, "../pocket-devkit")
  : resolve(THREERT_ROOT, "../../pocket-devkit");
const SHARE = resolve(
  argv.find((a) => a.startsWith("--share="))?.slice("--share=".length) ??
    process.env.VITA_USB_SHARE ??
    resolve(defaultDevkit, ".pocket-build/vita-usb/share"),
);
const TITLE_ID =
  argv.find((a) => a.startsWith("--title="))?.slice("--title=".length) ?? "P25BFE5E2";
const slugFilter = argv.find((a) => a.startsWith("--slug="))?.slice("--slug=".length);
const qualityArg = (argv.find((a) => a.startsWith("--quality="))?.slice("--quality=".length) ??
  "auto") as GraphicsPreference;
const durationMs = Number(
  argv.find((a) => a.startsWith("--duration="))?.slice("--duration=".length) ?? "12000",
);
const captureName =
  argv.find((a) => a.startsWith("--name="))?.slice("--name=".length) ?? "capture";

const DEV_DIR = join(SHARE, "pocket-vita", TITLE_ID);
const CTRL_DIR = join(SHARE, "vita-three");
const BUILD_DIR = resolve(THREERT_ROOT, "out/console-vita/build");
const DIST_DIR = resolve(THREERT_ROOT, "out/console-vita/dist");
const META_PATH = resolve(DIST_DIR, "vita-three-showcase.runtime.json");
const PKB_PATH = resolve(BUILD_DIR, "vita-three-showcase.pkb");
const OUT_DIR = resolve(THREERT_ROOT, "out/console-vita/captures");

function fnv1a64(bytes: Uint8Array): bigint {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]!);
    h = (h * prime) & mask;
  }
  return h;
}

function atomicWrite(dst: string, data: string | Uint8Array): void {
  mkdirSync(resolve(dst, ".."), { recursive: true });
  const tmp = `${dst}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, data);
  renameSync(tmp, dst);
}

function readSession(): string {
  const s = JSON.parse(readFileSync(join(DEV_DIR, "session.json"), "utf8"));
  return s.session;
}

function readKernel(): Record<string, any> | null {
  const p = join(DEV_DIR, "kernel.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

async function ensureCmdSlotFree(): Promise<void> {
  rmSync(join(DEV_DIR, "request.json"), { force: true });
  rmSync(join(DEV_DIR, "command.lock"), { recursive: true, force: true });
  const ks = readKernel();
  if (ks && ((ks.stateFlags ?? 0) & 2) !== 0) {
    const nextSession = randomBytes(16).toString("hex");
    console.log(`[bench-vita] Clearing busy kernel cmd slot via session rotation -> ${nextSession.slice(0, 8)}…`);
    atomicWrite(
      join(DEV_DIR, "session.json"),
      JSON.stringify({ version: 1, session: nextSession }) + "\n",
    );
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await Bun.sleep(100);
      const k2 = readKernel();
      const st = readFreshStatus();
      if (k2 && ((k2.stateFlags ?? 0) & 2) === 0 && st?.session === nextSession) {
        return;
      }
    }
  }
}

function readFreshStatus(): Record<string, any> | null {
  const p = join(DEV_DIR, "status.json");
  if (!existsSync(p)) return null;
  try {
    if (Date.now() - statSync(p).mtimeMs > 15_000) return null;
    const st = JSON.parse(readFileSync(p, "utf8"));
    if (st.session !== readSession() || st.titleId !== TITLE_ID) return null;
    return st;
  } catch {
    return null;
  }
}

async function waitForStatus(
  pred: (st: Record<string, any>) => boolean,
  timeoutMs = 30_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = readFreshStatus();
    if (st && pred(st)) return st;
    await Bun.sleep(150);
  }
  throw new Error("Timed out waiting for live PS Vita status over USB");
}

async function sendVitaOp(
  op: "status" | "capture" | "native" | "push" | "reload" | "menu",
  opts: { payload?: Uint8Array; build?: string } = {},
): Promise<{ ok: boolean; data?: Record<string, any>; error?: string; reqId: string }> {
  await ensureCmdSlotFree();
  const session = readSession();
  const id = randomBytes(16).toString("hex");
  const req: Record<string, any> = { version: 1, session, id, op };
  if (opts.payload) {
    req.size = opts.payload.length;
    req.hash = fnv1a64(opts.payload).toString(16).padStart(16, "0");
    atomicWrite(join(DEV_DIR, `${id}.payload`), opts.payload);
  }
  if (opts.build) {
    req.build = opts.build;
    req.title_id = TITLE_ID;
  }
  atomicWrite(join(DEV_DIR, "request.json"), JSON.stringify(req));

  const deadline = Date.now() + (op === "native" ? 90_000 : 35_000);
  try {
    while (Date.now() < deadline) {
      await Bun.sleep(140);
      const rp = join(DEV_DIR, `${id}.json`);
      if (existsSync(rp)) {
        try {
          const resp = JSON.parse(readFileSync(rp, "utf8"));
          if (resp.phase === "complete" && (op !== "native" || !resp.ok)) {
            rmSync(rp, { force: true });
            return { ok: resp.ok === true, data: resp.data, error: resp.error, reqId: id };
          }
        } catch {}
      }
      if (op === "native" && opts.build) {
        const st = readFreshStatus();
        if (st && st.nativeBuild === opts.build && st.frame > 2) {
          return st.error
            ? { ok: false, error: `replacement failed: ${st.error}`, data: st, reqId: id }
            : { ok: true, data: st, reqId: id };
        }
      }
    }
    throw new Error(`Vita USB command '${op}' timed out`);
  } finally {
    rmSync(join(DEV_DIR, "request.json"), { force: true });
    rmSync(join(DEV_DIR, `${id}.payload`), { force: true });
  }
}

async function capturePng(name: string): Promise<string> {
  const res = await sendVitaOp("capture");
  if (!res.ok) throw new Error(`capture ${name} failed: ${res.error}`);
  const rgbaPath = join(DEV_DIR, `${res.reqId}.rgba`);
  const raw = Buffer.from(readFileSync(rgbaPath));
  rmSync(rgbaPath, { force: true });
  if (raw.length !== 960 * 544 * 4) throw new Error(`bad capture size ${raw.length}`);
  for (let i = 3; i < raw.length; i += 4) raw[i] = 255;
  mkdirSync(OUT_DIR, { recursive: true });
  const png = new PNG({ width: 960, height: 544 });
  raw.copy(png.data);
  const out = join(OUT_DIR, `${name}.png`);
  writeFileSync(out, PNG.sync.write(png));
  writeFileSync(`${out}.json`, JSON.stringify(res.data, null, 2) + "\n");
  return out;
}

function sendControl(payload: Record<string, any>): void {
  atomicWrite(
    join(CTRL_DIR, "control.json"),
    JSON.stringify({ seq: Date.now(), ...payload }),
  );
}

function parseGuest(st: Record<string, any> | null): Record<string, any> | null {
  const raw = st?.engine?.guest;
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

async function ensureDeployed(): Promise<Record<string, any>> {
  const meta = JSON.parse(readFileSync(META_PATH, "utf8"));
  const selfPath = resolve(DIST_DIR, meta.self);
  const selfBytes = readFileSync(selfPath);
  if (createHash("sha256").update(selfBytes).digest("hex") !== meta.selfSha256) {
    throw new Error("SELF checksum mismatch");
  }
  let st = await waitForStatus(() => true, 20_000);
  if (st.nativeBuild !== meta.nativeBuild) {
    sendControl({ cmd: "library", quality: qualityArg });
    console.log(
      `[bench-vita] Deploying ${meta.self} (${(selfBytes.length / 1024 / 1024).toFixed(2)} MiB)...`,
    );
    const res = await sendVitaOp("native", { payload: selfBytes, build: meta.nativeBuild });
    if (!res.ok) throw new Error(`native deploy failed: ${res.error}`);
    console.log(`[bench-vita] Booted nativeBuild=${meta.nativeBuild}`);
    st = res.data ?? (await waitForStatus(() => true, 10_000));
  }
  if (st.menu === true) {
    await sendVitaOp("menu");
    await Bun.sleep(250);
  }
  return st;
}

async function hotPushBundle(): Promise<void> {
  const pocketjsArg =
    argv.find((a) => a.startsWith("--pocketjs="))?.slice("--pocketjs=".length) ??
    process.env.POCKETJS_ROOT ??
    resolve(THREERT_ROOT, "../pocketjs");
  const POCKETJS_ROOT = resolve(pocketjsArg);
  const APP_CONFIG = resolve(THREERT_ROOT, "console/vita/app/pocket.host.config.ts");

  console.log("[bench-vita] Recompiling .pkb bundle...");
  const proc = Bun.spawnSync(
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
  if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);

  const pkbBytes = readFileSync(PKB_PATH);
  await waitForStatus(() => true, 15_000);
  sendControl({ cmd: "library", quality: qualityArg });
  console.log(`[bench-vita] Pushing ${(pkbBytes.length / 1024).toFixed(1)} KiB .pkb over USB...`);
  const res = await sendVitaOp("push", { payload: pkbBytes });
  if (!res.ok) throw new Error(`push failed: ${res.error}`);
  console.log("[bench-vita] Hot-push succeeded!");
}

async function verifyCatalog(): Promise<void> {
  await ensureDeployed();

  // Capture Library view first if running full suite
  if (!slugFilter) {
    sendControl({ cmd: "library", quality: qualityArg });
    await waitForStatus((s) => parseGuest(s)?.mode === "library", 25_000);
    await Bun.sleep(500);
    const libPng = await capturePng(`00-library-${qualityArg}`);
    console.log(`[bench-vita] Captured Library -> ${libPng}`);
  }

  const targets = VITA_CATALOG_GAMES.filter((g) => !slugFilter || g.slug === slugFilter);
  if (targets.length === 0) {
    throw new Error(`No catalog game matched --slug=${slugFilter}`);
  }

  const results: Record<string, any>[] = [];

  for (const game of targets) {
    console.log(`\n=== Verifying ${game.title} (${game.slug}) [quality=${qualityArg}] ===`);
    try {
      // Return cleanly to Library in a fresh QuickJS VM between titles so every game gets 100% unfragmented RAM
      sendControl({ cmd: "library", quality: qualityArg });
      await sendVitaOp("reload");
      try {
        await waitForStatus((s) => parseGuest(s)?.mode === "library", 10_000);
      } catch {}
      await Bun.sleep(200);

      const tStart = Date.now();
      sendControl({
        cmd: "launch",
        slug: game.slug,
        quality: qualityArg,
        trial: !game.roomRequired,
        showPerf: true,
      });

      if (game.roomRequired) {
        const st = await waitForStatus((s) => {
          const guest = parseGuest(s);
          return guest?.slug === game.slug && guest?.phase === "room_required";
        }, 15_000);
        const png = await capturePng(`${game.trial}-room-notice`);
        const guest = parseGuest(st);
        console.log(`  [OK] Room notice verified in ${Date.now() - tStart}ms -> ${png}`);
        results.push({ slug: game.slug, title: game.title, status: "room_required", png, guest });
        continue;
      }

      // Wait for Trial to reach `active` (starting bootDeadline once guest acknowledges slug)
      let activeGuest: Record<string, any> | null = null;
      let ackedSlug = false;
      let bootDeadline = Date.now() + 30_000;
      let lastReason = "";
      while (Date.now() < bootDeadline) {
        const st = readFreshStatus();
        const guest = parseGuest(st);
        if (guest?.slug === game.slug) {
          if (!ackedSlug) {
            ackedSlug = true;
            bootDeadline = Date.now() + 240_000;
          }
          if (guest.phase === "error") {
            throw new Error(`Guest error in ${game.slug}: ${guest.error}`);
          }
          const reason = `${guest.phase} | ${guest.bootStage || ""} | trial=${guest.trial?.phase}:${guest.trial?.reason}`;
          if (reason !== lastReason) {
            lastReason = reason;
            console.log(`  [${((Date.now() - tStart) / 1000).toFixed(1)}s] ${reason}`);
          }
          if (guest.trial?.phase === "active") {
            activeGuest = guest;
            break;
          }
          if (guest.trial?.phase === "unavailable") {
            throw new Error(`Trial became unavailable in ${game.slug}: ${guest.trial.reason}`);
          }
        }
        await Bun.sleep(250);
      }

    if (!activeGuest) {
      const failPng = await capturePng(`${game.trial}-timeout`);
      throw new Error(
        `Timed out waiting for Trial 'active' in ${game.slug} (last=${lastReason}, capture=${failPng})`,
      );
    }

    const activeAtMs = Date.now() - tStart;
    console.log(
      `  [ACTIVE in ${(activeAtMs / 1000).toFixed(2)}s] ${activeGuest.trial?.reason} — Measuring for ${(durationMs / 1000).toFixed(1)}s...`,
    );

    const samples: Record<string, any>[] = [];
    let capturedPng = "";
    const measureStart = Date.now();
    while (Date.now() - measureStart < durationMs) {
      await Bun.sleep(500);
      const st = readFreshStatus();
      const guest = parseGuest(st);
      if (guest?.slug === game.slug) {
        samples.push({
          ...guest,
          freeCdramMb: st?.telemetry?.freeMemoryBytes?.cdram
            ? +(st.telemetry.freeMemoryBytes.cdram / 1048576).toFixed(1)
            : null,
          freeUserMb: st?.telemetry?.freeMemoryBytes?.user
            ? +(st.telemetry.freeMemoryBytes.user / 1048576).toFixed(1)
            : null,
        });
      }
      if (!capturedPng && Date.now() - measureStart >= Math.min(4500, durationMs * 0.5)) {
        capturedPng = await capturePng(`${game.trial}-${qualityArg}`);
        console.log(`  [CAPTURE] ${capturedPng}`);
      }
    }
    if (!capturedPng) {
      capturedPng = await capturePng(`${game.trial}-${qualityArg}`);
    }

    const latest = samples[samples.length - 1] ?? activeGuest;
    const avgFps =
      samples.length > 0
        ? +(samples.reduce((s, x) => s + (Number(x.fps) || 0), 0) / samples.length).toFixed(1)
        : latest.fps;
    console.log(
      `  [RESULT] avgFps=${avgFps} | res=${latest.res} | cpu75=${latest.cpu75}ms | gpu75=${latest.gpu75}ms | frame75=${latest.frame75}ms | draws=${latest.draws} | tris=${latest.tris} | culledC=${latest.culledC} | culledI=${latest.culledI} | vram=${latest.vramMb}MB | decision=${latest.decision}`,
    );
    results.push({
      slug: game.slug,
      title: game.title,
      status: "active",
      quality: qualityArg,
      bootToActiveMs: activeAtMs,
      avgFps,
      latest,
      samplesCount: samples.length,
      png: capturedPng,
    });
    } catch (err: any) {
      console.error(`  [ERROR in ${game.slug}]`, err?.message ?? err);
      results.push({
        slug: game.slug,
        title: game.title,
        status: "failed",
        quality: qualityArg,
        error: String(err?.message ?? err),
      });
    }
  }

  const reportPath = resolve(
    THREERT_ROOT,
    `out/console-vita/bench-${slugFilter || "all"}-${qualityArg}.json`,
  );
  writeFileSync(reportPath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2) + "\n");
  console.log(`\n[bench-vita] Saved benchmark report -> ${reportPath}`);
}

if (cmd === "deploy") {
  await ensureDeployed();
} else if (cmd === "push") {
  await hotPushBundle();
} else if (cmd === "capture") {
  const st = await waitForStatus(() => true, 15_000);
  if (st.menu === true) {
    await sendVitaOp("menu");
    await Bun.sleep(250);
  }
  const out = await capturePng(captureName);
  console.log(`[bench-vita] Captured -> ${out}`);
} else {
  await verifyCatalog();
}
