// Writes the mark everywhere it is needed, from brand/mark.ts.
//
//   node brand/build.ts           write
//   node brand/build.ts --check   say what is not as it would be written (brand/test does the same)
import { build } from "esbuild";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import sharp from "sharp";
import * as draw from "./draw.ts";
import * as native from "./native.ts";

export const ROOT = join(import.meta.dirname, "..");

const png = (svg: string, width: number, height = width) => sharp(Buffer.from(svg), { density: 600 }).resize(width, height).png({ compressionLevel: 9 }).toBuffer();
/** A Windows icon: PNG frames with alpha. */
async function ico(): Promise<Buffer> {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256], frames = await Promise.all(sizes.map((s) => png(s <= 40 ? draw.markSmall() : draw.mark(), s)));
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let at = head.length;
  sizes.forEach((s, i) => {
    const o = 6 + 16 * i;
    head[o] = head[o + 1] = s % 256;
    head.writeUInt16LE(1, o + 4);
    head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(frames[i].length, o + 8);
    head.writeUInt32LE(at, o + 12);
    at += frames[i].length;
  });
  return Buffer.concat([head, ...frames]);
}
export const frames = (icon: Buffer) => Array.from({ length: icon.readUInt16LE(4) }, (_, i) => { const o = 6 + 16 * i, at = icon.readUInt32LE(o + 12); return icon.subarray(at, at + icon.readUInt32LE(o + 8)); });

async function live(format: "esm" | "iife"): Promise<string> {
  const entry = format === "esm" ? `export { mark } from "./live.ts";` : `import { mark } from "./live.ts";\ntry { mark(); } catch (e) { console.error("mark:", e); }`;
  const out = await build({ stdin: { contents: entry, resolveDir: import.meta.dirname, loader: "ts" }, bundle: true, write: false, format, target: "es2022", charset: "utf8", legalComments: "none", banner: { js: `// ThreeRT's mark, live: it turns while the pointer is on it${format === "esm" ? "" : " (a classic script, which starts by itself)"}.\n// Written by brand/build.ts from brand/live.ts and brand/mark.ts: change it there.` } });
  return out.outputFiles[0].text;
}

/** Every file that holds the mark and is not in brand/. */
export const FILES: Record<string, () => string | Buffer | Promise<string | Buffer>> = {
  // For pages, documents and other repositories (brand/sync.ts).
  "site/brand/mark.svg": draw.mark,
  "site/brand/mark-light.svg": draw.markLight,
  "site/brand/mark-mono.svg": draw.markMono,
  "site/brand/mark-small.svg": draw.markSmall,
  "site/brand/mark-moving.svg": draw.markMoving,
  "site/brand/favicon.svg": draw.markSmall,
  "site/brand/avatar.svg": draw.avatar,
  "site/brand/app-icon.svg": () => draw.appIcon(),
  "site/brand/lockup.svg": () => draw.lockup(),
  "site/brand/mark.js": () => live("iife"),
  "site/js/mark.js": () => live("esm"),
  // For the native code.
  "android/app/src/dev/threert/play/MarkShape.java": native.java,
  "android/app/res/drawable/icon_foreground.xml": native.androidForeground,
  "android/app/res/drawable/icon_monochrome.xml": native.androidMonochrome,
  "ios/Shell/MarkShape.h": native.objc,
  "macos/ThreeRT/MarkShape.swift": native.swift,
  "windows/app/MarkShape.cs": native.csharp,
  "windows/app/ThreeRT.ico": ico,
  // (a canvas of 128 x 32 points, the lockup its top left 112 x 31)
  "macos/ThreeRT/Resources/brand/lockup@2x.png": () => png(draw.lockup(128, 32), 256, 64),
};
/** Files that hold it between two comments. */
export const PARTS: Record<string, () => string> = { "site/index.html": draw.closing };
const part = (text: string, fresh: string) => text.replace(/(<!-- brand\/build\.ts writes this mark -->\n)[\s\S]*?(\n\s*<!-- \/mark -->)/, (_, a, b) => `${a}  ${fresh}${b}`);

async function same(now: Buffer, fresh: Buffer): Promise<boolean> {
  if (now.equals(fresh)) return true;
  // Pictures: the same to the eye. Another version of the renderer rounds differently.
  const pictures = (b: Buffer) => (b.readUInt32BE(0) === 0x89504e47 ? [b] : b.readUInt32LE(0) === 0x10000 ? frames(b) : null), a = pictures(now), b = pictures(fresh);
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const [x, y] = await Promise.all([a[i], b[i]].map((p) => sharp(p).ensureAlpha().raw().toBuffer()));
    if (x.length !== y.length || x.reduce((s, v, k) => s + Math.abs(v - y[k]), 0) / x.length > 1) return false;
  }
  return true;
}

/** What is not as it would be written; `write` writes it. */
export async function stale(write = false): Promise<string[]> {
  const out: string[] = [], put = (f: string, b: Buffer) => { out.push(f); if (write) { mkdirSync(dirname(join(ROOT, f)), { recursive: true }); writeFileSync(join(ROOT, f), b); } };
  for (const [f, make] of Object.entries(FILES)) {
    const fresh = Buffer.from(await make());
    if (!existsSync(join(ROOT, f)) || !(await same(readFileSync(join(ROOT, f)), fresh))) put(f, fresh);
  }
  for (const [f, make] of Object.entries(PARTS)) {
    const now = readFileSync(join(ROOT, f), "utf8"), fresh = part(now, make());
    if (!now.includes("<!-- brand/build.ts writes this mark -->")) throw new Error(`${f} has no place for the mark`);
    if (now !== fresh) put(f, Buffer.from(fresh));
  }
  return out;
}

if (process.argv[1] === import.meta.filename) {
  const check = process.argv.includes("--check"), files = await stale(!check);
  console.log(files.length ? files.map((f) => `${check ? "not up to date" : "wrote"}: ${f}`).join("\n") : "The mark is up to date everywhere.");
  if (check && files.length) process.exit(1);
}
