// USBHostFS companion HTTPS fetcher for tethered PS Vita (`host0:/threert-net/`).
// Watches `SHARE/threert-net/req/*.json`, fetches `https://*.meshy.art/...` on the host,
// stores immutable responses in `SHARE/threert-cache/<sha256>.bin` + `.meta` (which Vita
// automatically mirrors to `ux0:/data/threert-cache/` for offline play), and replies in `res/`.

import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export interface NetProxyHandle {
  stop: () => void;
  servedCount: () => number;
}

function atomicWrite(dst: string, data: string | Uint8Array): void {
  const tmp = `${dst}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, data);
  renameSync(tmp, dst);
}

function guessMime(url: string): string {
  const p = url.split("?")[0]!.toLowerCase();
  if (p.endsWith(".html") || p.endsWith("/")) return "text/html; charset=utf-8";
  if (p.endsWith(".js") || p.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (p.endsWith(".json")) return "application/json; charset=utf-8";
  if (p.endsWith(".glb")) return "model/gltf-binary";
  if (p.endsWith(".webp")) return "image/webp";
  if (p.endsWith(".png")) return "image/png";
  if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
  if (p.endsWith(".mp3")) return "audio/mpeg";
  if (p.endsWith(".wav")) return "audio/wav";
  if (p.endsWith(".flac")) return "audio/flac";
  return "application/octet-stream";
}

export function startNetProxy(shareDir: string, verbose = false): NetProxyHandle {
  const cacheDir = join(shareDir, "threert-cache");
  const reqDir = join(shareDir, "threert-net/req");
  const resDir = join(shareDir, "threert-net/res");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(reqDir, { recursive: true });
  mkdirSync(resDir, { recursive: true });

  const inFlight = new Set<string>();
  let served = 0;
  let running = true;

  async function handleReqFile(file: string) {
    if (!file.endsWith(".json") || inFlight.has(file)) return;
    inFlight.add(file);
    const reqPath = join(reqDir, file);
    try {
      if (!existsSync(reqPath)) return;
      const raw = readFileSync(reqPath, "utf8");
      rmSync(reqPath, { force: true });
      const req = JSON.parse(raw) as {
        id: number;
        url: string;
        method: string;
        key: string;
      };
      const resPath = join(resDir, `${req.id}.json`);
      const binPath = join(cacheDir, `${req.key}.bin`);
      const metaPath = join(cacheDir, `${req.key}.meta`);
      const headOnly = (req.method || "GET").toUpperCase() === "HEAD";

      if (existsSync(binPath) && existsSync(metaPath)) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8"));
        atomicWrite(
          resPath,
          JSON.stringify({
            status: meta.status ?? 200,
            mime: meta.mime ?? guessMime(req.url),
            cached: !headOnly,
          }),
        );
        served++;
        return;
      }

      const parsed = new URL(req.url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        atomicWrite(
          resPath,
          JSON.stringify({ status: 0, error: "Unsupported protocol" }),
        );
        return;
      }

      const resp = await fetch(req.url, { method: headOnly ? "HEAD" : "GET" });
      const mime = resp.headers.get("content-type") || guessMime(req.url);
      if (!headOnly && resp.ok) {
        const bytes = new Uint8Array(await resp.arrayBuffer());
        atomicWrite(binPath, bytes);
        atomicWrite(
          metaPath,
          JSON.stringify({ status: resp.status, mime, url: req.url }),
        );
        if (verbose) {
          console.log(
            `[vita-net] ${resp.status} ${req.url} (${(bytes.length / 1024).toFixed(1)} KiB)`,
          );
        }
        atomicWrite(
          resPath,
          JSON.stringify({ status: resp.status, mime, cached: true }),
        );
      } else {
        if (verbose) {
          console.log(`[vita-net] ${resp.status} (${req.method}) ${req.url}`);
        }
        atomicWrite(
          resPath,
          JSON.stringify({ status: resp.status, mime, cached: false }),
        );
      }
      served++;
    } catch (err: any) {
      const idMatch = /^(\d+)\.json$/.exec(file);
      if (idMatch) {
        atomicWrite(
          join(resDir, `${idMatch[1]}.json`),
          JSON.stringify({ status: 0, error: String(err?.message ?? err) }),
        );
      }
    } finally {
      inFlight.delete(file);
    }
  }

  const timer = setInterval(() => {
    if (!running) return;
    try {
      const files = readdirSync(reqDir);
      for (const f of files) {
        if (f.endsWith(".json")) {
          void handleReqFile(f);
        }
      }
    } catch {}
  }, 20);

  return {
    stop() {
      running = false;
      clearInterval(timer);
    },
    servedCount: () => served,
  };
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "../../..");
  const share = resolve(
    Bun.argv.find((a) => a.startsWith("--share="))?.slice("--share=".length) ??
      process.env.VITA_USB_SHARE ??
      resolve(root, "../pocket-devkit/.pocket-build/vita-usb/share"),
  );
  console.log(`[vita-net] Serving USBHostFS proxy at ${share}`);
  startNetProxy(share, true);
  await new Promise(() => {});
}
