// Many meshes in one file, and an index beside it.
import type { Built } from "./build.ts";
import type { PackIndex } from "./format.ts";

/** Sets the offsets of the meshes and returns the index and the file's parts, in order. */
export function packMeshes(file: string, meshes: Built[], user?: unknown): { index: PackIndex; parts: Uint8Array[] } {
  let at = 0;
  const parts: Uint8Array[] = [];
  for (const { record, bytes } of meshes) {
    record.offset = at;
    parts.push(bytes);
    at += bytes.byteLength;
  }
  return { index: { version: 1, file, meshes: meshes.map(m => m.record), user }, parts };
}
