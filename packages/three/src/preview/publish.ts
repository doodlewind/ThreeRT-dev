import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fits, type SceneBudget } from "./limits.ts";
import type { Asset } from "./transfer.ts";

export type PreviewExport = { key: string; budget: SceneBudget; resources: readonly Asset[] };
export type PreviewMedia = {
  /** Already encoded bytes. Projects choose their image processor. */
  poster: Uint8Array; thumb: Uint8Array; card: Uint8Array;
  /** WebP faces in panorama() order. Omit for a poster-only fallback. */
  faces?: Uint8Array[];
  /** Additional explicitly requested stills. Do not preload these. */
  variants?: { key: string; faces: Uint8Array[]; pitch?: number }[];
};
export type PublishedPreview<T> = T & {
  poster: string; thumb: string; card: string; faces: string[]; photoBytes: number;
  variants?: { key: string; faces: string[]; photoBytes: number; pitch?: number }[];
};
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** One interpretation of a resource across the entire selection. */
export function validatePreviews(scenes: readonly PreviewExport[], limit: SceneBudget) {
  if (!scenes.length) throw new RangeError("Empty preview selection");
  const keys = new Set<string>(), files = new Map<string, string>();
  for (const scene of scenes) {
    const { key, budget, resources } = scene;
    if (typeof key !== "string" || !/^[a-z0-9][a-z0-9-]{0,95}$/.test(key) || key === "assets" || keys.has(key)) {
      throw new Error("Invalid or duplicate preview key " + key);
    }
    keys.add(key);
    if (!fits(budget, limit)) throw new RangeError("Preview exceeds budget " + key);
    const seen = new Set<string>();
    if (!resources.length || resources[0].continuation) throw new Error("Missing first preview resource " + key);
    let transfer = 0, unpacked = 0;
    for (const a of resources) {
      const id = [a.digest, a.bytes, a.raw, a.codec].join("/");
      const lower = a.file.toLowerCase();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*\.vgb$/.test(a.file) || !/^[a-f0-9]{64}$/.test(a.digest) ||
          !a.file.endsWith(a.digest.slice(0, 20) + ".vgb") || !["raw", "gzip", "zstd"].includes(a.codec) ||
          (a.codec === "raw" && a.raw !== a.bytes) || (a.continuation !== undefined && a.continuation !== true) ||
          ![a.bytes, a.raw].every(n => Number.isSafeInteger(n) && n > 0) || seen.has(lower) ||
          (files.has(lower) && files.get(lower) !== a.file + "/" + id)) throw new Error("Invalid preview asset " + a.file);
      seen.add(lower);
      files.set(lower, a.file + "/" + id);
      transfer += a.bytes;
      unpacked += a.raw;
    }
    if (transfer !== budget.transfer || unpacked !== budget.unpacked) throw new Error("Inconsistent preview size " + key);
  }
}

/** Copy only the allowlisted subset. Every permalink has a static first
 * paint, including on hosts without server code or a route fallback. */
export async function publishPreviews<T extends PreviewExport>(options: {
  scenes: readonly T[]; limit: SceneBudget;
  root: string; source: string;
  /** Absolute pathname of this selection, ending in a slash. */
  prefix: string;
  media(scene: T): PreviewMedia | Promise<PreviewMedia>;
  page(scene: PublishedPreview<T>, selection: PublishedPreview<T>[]): string;
}) {
  const { scenes, limit, root, source, prefix, media, page } = options;
  validatePreviews(scenes, limit);
  if (!/^\/(?:[a-zA-Z0-9_-]+\/)*$/.test(prefix)) throw new Error("Invalid preview prefix");
  const assets = join(root, "assets"), copied = new Set<string>();
  mkdirSync(assets, { recursive: true });
  function put(name: string, b: Uint8Array, ext = "webp") {
    if (!b.byteLength) throw new Error("Empty preview image " + name);
    const file = name + "-" + sha(b).slice(0, 16) + "." + ext;
    writeFileSync(join(assets, file), b);
    return prefix + "assets/" + file;
  }
  const selection: PublishedPreview<T>[] = [];
  for (const scene of scenes) {
    for (const a of scene.resources) {
      if (copied.has(a.file)) continue;
      const input = join(source, a.file), info = lstatSync(input);
      if (!info.isFile() || info.size !== a.bytes) throw new Error("Invalid preview file " + a.file);
      const b = readFileSync(input);
      if (sha(b) !== a.digest) throw new Error("Corrupt preview file " + a.file);
      writeFileSync(join(assets, a.file), b);
      copied.add(a.file);
    }
    const { poster, thumb, card, faces = [], variants = [] } = await media(scene);
    if (faces.length !== 0 && faces.length !== 6) throw new Error("Incomplete panorama " + scene.key);
    if (variants.length && (faces.length !== 6 || variants.length > 24 || new Set(variants.map(v => v.key)).size !== variants.length)) {
      throw new Error("Invalid panorama selection " + scene.key);
    }
    const encode = (images: Uint8Array[]) => ({
      faces: images.map(b => put("view", b)), photoBytes: images.reduce((n, b) => n + b.byteLength, 0)
    });
    const extra = variants.map(({ key, faces, pitch }) => {
      if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(key) || typeof key !== "string" || faces.length !== 6 ||
          (pitch !== undefined && (!Number.isFinite(pitch) || Math.abs(pitch) > 80))) {
        throw new Error("Invalid panorama variant " + scene.key);
      }
      return { key, ...(pitch === undefined ? {} : { pitch }), ...encode(faces) };
    });
    selection.push({ ...scene, poster: put(scene.key, poster), thumb: put("thumb", thumb), card: put("card", card, "jpg"),
      ...encode(faces), ...(extra.length ? { variants: extra } : {}) });
  }
  for (const s of selection) {
    const path = join(root, s.key);
    mkdirSync(path, { recursive: true });
    const html = page(s, selection);
    writeFileSync(join(path, "index.html"), html);
    if (s === selection[0]) writeFileSync(join(root, "index.html"), html);
  }
  return selection;
}

/** Build beside the live directory. Keep the last known-good export on a failed build or rename. */
export async function stagePreview(output: string, build: (folder: string) => Promise<void>) {
  mkdirSync(dirname(output), { recursive: true });
  const stage = mkdtempSync(join(dirname(output), ".preview-"));
  const next = join(stage, "build"), last = join(stage, "previous");
  try {
    mkdirSync(next);
    await build(next);
    if (!lstatSync(join(next, "index.html")).isFile()) throw new Error("Missing preview entry");
    if (existsSync(output)) renameSync(output, last);
    try { renameSync(next, output); }
    catch (e) {
      if (existsSync(last)) renameSync(last, output);
      throw e;
    }
    rmSync(stage, { recursive: true });
  } catch (e) {
    if (!existsSync(last)) rmSync(stage, { recursive: true });
    throw e;
  }
}
