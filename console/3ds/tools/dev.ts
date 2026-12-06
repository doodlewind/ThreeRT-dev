// Nintendo 3DS remote deploy & Wi-Fi DevShell debug loop tool.
// Usage:
//   bun console/3ds/tools/dev.ts ftp-deploy [--host=192.168.8.160] [--ftp-port=5000]
//   bun console/3ds/tools/dev.ts status     [--host=192.168.8.160] [--port=9333]
//   bun console/3ds/tools/dev.ts push [pkb] [--host=192.168.8.160]
//   bun console/3ds/tools/dev.ts shot [top|bottom|both] [out-dir]
//   bun console/3ds/tools/dev.ts control '<json>'
//   bun console/3ds/tools/dev.ts log
//   bun console/3ds/tools/dev.ts upload <local> <sdmc_rel_path>
//   bun console/3ds/tools/dev.ts exit
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { PNG } from "pngjs";

const THREERT_ROOT = resolve(import.meta.dir, "../../..");
const argv = Bun.argv.slice(2);
const positional = argv.filter((a) => !a.startsWith("--"));
const cmd = positional[0] ?? "status";

const opt = (name: string, fallback: string) =>
  argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

const HOST = opt("host", process.env.THREERT_3DS_HOST ?? "192.168.8.160");
const PORT = Number(opt("port", process.env.THREERT_3DS_PORT ?? "9333"));
const FTP_PORT = Number(opt("ftp-port", process.env.THREERT_3DS_FTP_PORT ?? "5000"));

const DEFAULT_3DSX = resolve(THREERT_ROOT, "out/console-3ds/runtime/threert-3ds.3dsx");
const DEFAULT_PKB = resolve(THREERT_ROOT, "out/console-3ds/app/threert-3ds.pkb");
const DEFAULT_SHOTS = resolve(THREERT_ROOT, "out/console-3ds/captures");

function tcpExchange(
  headerLine: string,
  payload?: Uint8Array,
  timeoutMs = 20_000,
): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    const sock = createConnection({ host: HOST, port: PORT }, () => {
      sock.write(headerLine + "\n");
      if (payload && payload.length > 0) {
        sock.write(payload);
      }
    });
    sock.setTimeout(timeoutMs, () => {
      sock.destroy(new Error(`TCP timeout after ${timeoutMs}ms (${HOST}:${PORT})`));
    });
    sock.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    sock.on("error", reject);
    sock.on("end", () => resolvePromise(Buffer.concat(chunks)));
  });
}

function ftpUpload(localPath: string, remotePath: string): void {
  if (!existsSync(localPath)) {
    throw new Error(`Missing local file: ${localPath}`);
  }
  const url = `ftp://${HOST}:${FTP_PORT}/${remotePath.replace(/^\/+/, "")}`;
  console.log(`FTP upload: ${localPath} -> ${url}`);
  const proc = Bun.spawnSync(
    ["curl", "-f", "-sS", "--connect-timeout", "8", "--ftp-create-dirs", "-T", localPath, url],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`FTP upload failed (exit ${proc.exitCode}) — is FTPD open on ${HOST}:${FTP_PORT}?`);
  }
}

function decode3dsRotatedBgr8ToPng(raw: Buffer, w: number, h: number): Buffer {
  // 3DS GX_TRANSFER_FMT_RGB8 stores BGR8 in 90-degree CCW rotated layout:
  // column x (0..w-1, left-to-right), row y (0..h-1, top-to-bottom) lives at (x * h + (h - 1 - y)) * 3.
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const src = (x * h + (h - 1 - y)) * 3;
      const dst = (y * w + x) * 4;
      png.data[dst] = raw[src + 2]!;     // R
      png.data[dst + 1] = raw[src + 1]!; // G
      png.data[dst + 2] = raw[src]!;     // B
      png.data[dst + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

async function captureScreen(screen: "top" | "bottom", outPath: string): Promise<void> {
  const buf = await tcpExchange(`SHOT ${screen}`);
  if (buf.length < 20 || buf.subarray(0, 4).toString("ascii") !== "3DSB") {
    throw new Error(`SHOT ${screen} failed: ${buf.toString("utf8").trim()}`);
  }
  const w = buf.readUInt32BE(4);
  const h = buf.readUInt32BE(8);
  const byteLen = buf.readUInt32BE(16);
  const pixels = buf.subarray(20, 20 + byteLen);
  if (pixels.length < w * h * 3) {
    throw new Error(`Truncated SHOT ${screen}: got ${pixels.length}, expected ${w * h * 3}`);
  }
  const png = decode3dsRotatedBgr8ToPng(pixels, w, h);
  writeFileSync(outPath, png);
  console.log(`Captured ${screen} (${w}x${h}) -> ${outPath}`);
}

async function main() {
  switch (cmd) {
    case "ftp-deploy": {
      ftpUpload(DEFAULT_3DSX, "3ds/threert-3ds.3dsx");
      if (existsSync(DEFAULT_PKB)) {
        ftpUpload(DEFAULT_PKB, "threert/app.pkb");
      }
      console.log("FTP deploy complete! Launch /3ds/threert-3ds.3dsx from Homebrew Launcher.");
      break;
    }
    case "3dslink": {
      if (!existsSync(DEFAULT_3DSX)) throw new Error(`Missing ${DEFAULT_3DSX}`);
      console.log(`Sending ${DEFAULT_3DSX} via 3dslink -> ${HOST}...`);
      const proc = Bun.spawnSync(
        [
          "docker",
          "run",
          "--rm",
          "-v",
          `${resolve(DEFAULT_3DSX, "..")}:/in:ro`,
          "devkitpro/devkitarm@sha256:116afba8df8453961de2936ffab20dd441edf4d682856c1ec8b0e53d7ed0bbf5",
          "/opt/devkitpro/tools/bin/3dslink",
          "-a",
          HOST,
          "/in/threert-3ds.3dsx",
        ],
        { stdout: "inherit", stderr: "inherit" },
      );
      if (proc.exitCode !== 0) {
        throw new Error(`3dslink failed (exit ${proc.exitCode}) — press Y in Homebrew Launcher first`);
      }
      break;
    }
    case "status": {
      const res = await tcpExchange("STATUS");
      console.log(res.toString("utf8").trim());
      break;
    }
    case "push": {
      const pkb = resolve(positional[1] ?? DEFAULT_PKB);
      const bytes = readFileSync(pkb);
      console.log(`Pushing ${pkb} (${(bytes.length / 1024).toFixed(1)} KiB) to ${HOST}:${PORT}...`);
      const res = await tcpExchange(`RELOAD ${bytes.length}`, bytes, 180_000);
      console.log(res.toString("utf8").trim());
      break;
    }
    case "shot": {
      const which = (positional[1] ?? "both") as "top" | "bottom" | "both";
      const outDir = resolve(positional[2] ?? DEFAULT_SHOTS);
      mkdirSync(outDir, { recursive: true });
      if (which === "both" || which === "top") {
        await captureScreen("top", join(outDir, "top.png"));
      }
      if (which === "both" || which === "bottom") {
        await captureScreen("bottom", join(outDir, "bottom.png"));
      }
      break;
    }
    case "control": {
      const json = positional[1] ?? "{}";
      const res = await tcpExchange(`CONTROL ${json}`);
      console.log(res.toString("utf8").trim());
      break;
    }
    case "log": {
      const res = await tcpExchange("LOG");
      const text = res.toString("utf8");
      const nl = text.indexOf("\n");
      console.log(nl >= 0 ? text.slice(nl + 1) : text);
      break;
    }
    case "upload": {
      const local = resolve(positional[1] ?? "");
      const remote = positional[2];
      if (!local || !remote) throw new Error("usage: upload <local> <sdmc_rel_path>");
      const bytes = readFileSync(local);
      const res = await tcpExchange(`UPLOAD ${bytes.length} ${remote}`, bytes, 60_000);
      console.log(res.toString("utf8").trim());
      break;
    }
    case "exit": {
      const res = await tcpExchange("EXIT");
      console.log(res.toString("utf8").trim());
      break;
    }
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

await main();
