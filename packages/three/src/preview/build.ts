// Host-side counterpart of readBundle/loadAssets. Content-addressed so scenes can share streets and textures.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { constants, gzipSync, zstdCompressSync } from "node:zlib";
import type { Asset } from "./transfer.ts";

export function bundle(meta: unknown, sections: Map<string, Uint8Array>) {
  const json = Buffer.from(JSON.stringify({ version: 1, meta, sections: Array.from(sections, ([name, b]) => [name, b.byteLength]) }));
  if (json.length + 4 > 8 * 2 ** 20) throw new RangeError("Preview directory is too large");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length);
  const parts: Uint8Array[] = [header];
  for (const b of [json, ...sections.values()]) parts.push(b, Buffer.alloc((4 - b.length % 4) % 4));
  return Buffer.concat(parts);
}

export function writeAsset(folder: string, label: string, source: Uint8Array, codec: Asset["codec"] = "gzip"): Asset {
  if (!source.length) throw new RangeError("Empty preview asset");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(label)) throw new RangeError("Invalid asset name");
  const bytes = codec === "zstd" ? zstdCompressSync(source, { params: {
    [constants.ZSTD_c_compressionLevel]: 19, [constants.ZSTD_c_checksumFlag]: 1
  } }) : codec === "gzip" ? gzipSync(source, { level: 7 }) : source;
  const digest = createHash("sha256").update(bytes).digest("hex");
  const file = `${label}-${digest.slice(0, 20)}.vgb`;
  writeFileSync(join(folder, file), bytes);
  return { file, bytes: bytes.length, raw: source.length, codec, digest };
}

/** A logical section can span several independent CDN objects. Splitting before
 * compression bounds retry cost and the temporary storage needed to decode a single part. */
export function writeParts(folder: string, label: string, source: Uint8Array, partBytes = 12 * 2 ** 20, codec: Asset["codec"] = "gzip"): Asset[] {
  if (!Number.isSafeInteger(partBytes) || partBytes < 1 || !source.length) throw new RangeError("Invalid preview part size");
  const assets: Asset[] = [];
  for (let at = 0; at < source.length; at += partBytes) {
    const part = writeAsset(folder, label + "-" + assets.length, source.subarray(at, at + partBytes), codec);
    if (at) part.continuation = true;
    assets.push(part);
  }
  return assets;
}
export { publishPreviews, stagePreview, validatePreviews, type PreviewExport, type PreviewMedia, type PublishedPreview } from "./publish.ts";
