// Deploy `vita-three-showcase.self` over USB into Pocket Devkit (P25BFE5E2) and capture all 4 Showcase demos.
// Usage:
//   bun console/vita/tools/deploy.ts [all|deploy|capture] [--share=/path/to/usbhostfs/share] [--title=P25BFE5E2]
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

const THREERT_ROOT = resolve(import.meta.dir, "../../..");
const argv = Bun.argv.slice(2);
const mode = argv.find((a) => !a.startsWith("--")) ?? "all";
const SHARE = resolve(
  argv.find((a) => a.startsWith("--share="))?.slice("--share=".length) ??
    process.env.VITA_USB_SHARE ??
    resolve(THREERT_ROOT, "../pocket-devkit/.pocket-build/vita-usb/share"),
);
const TITLE_ID =
  argv.find((a) => a.startsWith("--title="))?.slice("--title=".length) ?? "P25BFE5E2";
const DEV_DIR = join(SHARE, "pocket-vita", TITLE_ID);
const CTRL_DIR = join(SHARE, "vita-three");
const DIST_DIR = resolve(THREERT_ROOT, "out/console-vita/dist");
const META_PATH = resolve(DIST_DIR, "vita-three-showcase.runtime.json");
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

function atomicWrite(path: string, data: string | Uint8Array): void {
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

function readSession(): string {
  const s = JSON.parse(readFileSync(join(DEV_DIR, "session.json"), "utf8"));
  return s.session;
}

function readFreshStatus(): Record<string, any> | null {
  const p = join(DEV_DIR, "status.json");
  if (!existsSync(p)) return null;
  try {
    if (Date.now() - statSync(p).mtimeMs > 4000) return null;
    const st = JSON.parse(readFileSync(p, "utf8"));
    if (st.session !== readSession() || st.titleId !== TITLE_ID) return null;
    return st;
  } catch {
    return null;
  }
}

async function waitForStatus(pred: (st: Record<string, any>) => boolean, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = readFreshStatus();
    if (st && pred(st)) return st;
    await Bun.sleep(150);
  }
  throw new Error("Timed out waiting for live PS Vita status over USB");
}

async function sendCommand(
  op: "status" | "capture" | "native" | "reload",
  opts: { payload?: Uint8Array; build?: string } = {},
): Promise<{ ok: boolean; data?: Record<string, any>; error?: string; reqId: string }> {
  const session = readSession();
  const id = randomBytes(16).toString("hex");
  const cmd: Record<string, any> = { version: 1, session, id, op };
  if (opts.payload) {
    cmd.size = opts.payload.length;
    cmd.hash = fnv1a64(opts.payload).toString(16).padStart(16, "0");
    atomicWrite(join(DEV_DIR, `${id}.payload`), opts.payload);
  }
  if (opts.build) {
    cmd.build = opts.build;
    cmd.title_id = TITLE_ID;
  }
  atomicWrite(join(DEV_DIR, "request.json"), JSON.stringify(cmd));

  const deadline = Date.now() + (op === "native" ? 90_000 : 30_000);
  try {
    while (Date.now() < deadline) {
      await Bun.sleep(150);
      const rp = join(DEV_DIR, `${id}.json`);
      if (existsSync(rp)) {
        try {
          const resp = JSON.parse(readFileSync(rp, "utf8"));
          if (resp.phase === "complete" && (op !== "native" || !resp.ok)) {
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
  const res = await sendCommand("capture");
  if (!res.ok) throw new Error(`capture ${name} failed: ${res.error}`);
  const rgbaPath = join(DEV_DIR, `${res.reqId}.rgba`);
  const raw = Buffer.from(readFileSync(rgbaPath));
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

async function main() {
  const meta = JSON.parse(readFileSync(META_PATH, "utf8"));
  const selfPath = resolve(DIST_DIR, meta.self);
  const selfBytes = readFileSync(selfPath);
  if (createHash("sha256").update(selfBytes).digest("hex") !== meta.selfSha256) {
    throw new Error("SELF checksum mismatch");
  }

  console.log(`Waiting for live PS Vita USB connection (${TITLE_ID})...`);
  const before = await waitForStatus(() => true, 15_000);
  console.log("Connected:", {
    app: before.app,
    nativeSlot: before.nativeSlot,
    nativeBuild: before.nativeBuild,
    frame: before.frame,
    battery: before.telemetry?.batteryPercent,
  });

  if (mode === "all" || mode === "deploy") {
    if (before.nativeBuild !== meta.nativeBuild) {
      console.log(`Deploying ${meta.self} (${(selfBytes.length / 1024 / 1024).toFixed(2)} MiB)...`);
      const res = await sendCommand("native", { payload: selfBytes, build: meta.nativeBuild });
      if (!res.ok) throw new Error(`native deploy failed: ${res.error}`);
      console.log("Replacement booted! engine =", JSON.stringify(res.data?.engine));
    } else {
      console.log("Target nativeBuild already running:", meta.nativeBuild);
    }
  }

  if (mode === "all" || mode === "capture") {
    mkdirSync(CTRL_DIR, { recursive: true });
    const shots = [
      { name: "01-helmet", ctrl: { demo: 0, hdri: 0, autoRotate: false, yaw: -1.08, pitch: 0.34, distance: 5.35, bloom: true, hud: true } },
      { name: "02-mercury", ctrl: { demo: 1, hdri: 1, autoRotate: false, yaw: 0.55, pitch: 0.24, distance: 7.4, bloom: true, mirror: true, hud: true } },
      { name: "03-earth", ctrl: { demo: 2, autoRotate: false, yaw: -0.18, pitch: 0.10, distance: 7.35, bloom: true, hud: true } },
      { name: "04-wave", ctrl: { demo: 3, autoRotate: false, yaw: 0.68, pitch: 0.42, distance: 12.0, bloom: true, hud: true } },
    ];
    for (const shot of shots) {
      atomicWrite(join(CTRL_DIR, "control.json"), JSON.stringify(shot.ctrl));
      await Bun.sleep(1600);
      const st = readFreshStatus();
      const png = await capturePng(shot.name);
      console.log(`Captured ${shot.name} -> ${png}`, st?.engine?.stats ?? "");
    }
  }
}

await main();
