// A fixed cut of a virtual mesh for distribution. Ship just the clusters that will be drawn, once.
// Decode into the usual single-step layout so that culling, instancing and the GPU shaders stay the same.
import { CLUSTER_BYTES, CLUSTER_TRIANGLES, ROOT, VERTEX_BYTES, type MeshRecord } from "./format.ts";

export const GRID = 2048; // Local metres. Rounding changes an axis by at most 0.25 mm.
export const HEAD = 22; // bounds, cone, triangle count and reference count
export const LANES = 28; // position, oct-normal, uv and both material words
export type Slice = { record: MeshRecord; data: Uint8Array };

/** Rebuild a single-step pack. Check the counts before using them for allocation or as array indices. */
export function unpackSlice({ record, data }: Slice, surface?: (position: Float32Array, index: Uint32Array) => void): Uint8Array {
  const step = record.steps[0], { vertices, clusters, triangles, refs, bytes } = step;
  const heads = vertices * VERTEX_BYTES, list = heads + clusters * CLUSTER_BYTES, indices = list + refs * 4;
  const first = vertices * LANES, refsAt = first + clusters * HEAD, end = data.length - triangles * 3;
  if (record.steps.length !== 1 || step.offset !== 0 || ![vertices, clusters, triangles, refs, bytes].every(n => Number.isSafeInteger(n) && n > 0)
      || bytes !== record.bytes || bytes !== Math.ceil((indices + triangles * 3) / 4) * 4 || bytes > 512 * 2 ** 20 || refsAt + refs > end) {
    throw new RangeError("Invalid virtual slice size");
  }
  const out = new Uint8Array(bytes), f = new Float32Array(out.buffer), words = new Uint32Array(out.buffer);
  // Each lane holds one byte of all vertices. The positions are deltas on a shared grid.
  for (let lane = 0; lane < LANES; lane++) {
    let from = lane * vertices;
    for (let i = lane; i < heads; i += VERTEX_BYTES) out[i] = data[from++];
  }
  for (let axis = 0; axis < 3; axis++) {
    let last = 0;
    for (let k = axis; k < heads / 4; k += 8) {
      const n = words[k];
      last += (n >>> 1) ^ -(n & 1);
      f[k] = last / GRID;
    }
  }
  // Optionally share the exact same cut with collision and raster shadow passes.
  const index = surface && new Uint32Array(triangles * 3);
  let at = refsAt, next = 0, ref = list / 4, corner = indices, j = end;
  for (let c = 0; c < clusters; c++) {
    const src = first + c * HEAD, dst = heads + c * CLUSTER_BYTES, h = dst / 4;
    const used = data[src + 20], count = data[src + 21];
    if (!used || used > CLUSTER_TRIANGLES || !count || ref + count > indices / 4 || j + used * 3 > data.length) throw new RangeError("Invalid virtual cluster");
    out.set(data.subarray(src, src + 20), dst);
    f[h + 3] += 1 / GRID;
    for (let k = 0; k < 4; k++) f[h + 5 + k] = f[h + 9 + k] = f[h + k];
    f[h + 14] = ROOT;
    words[h + 15] = used | (count << 8);
    for (let i = 0; i < count; i++) {
      let n = 0, scale = 1;
      for (;;) {
        if (at >= end || scale > 2 ** 28) throw new RangeError("Invalid virtual reference");
        const byte = data[at++];
        n += (byte & 127) * scale;
        if (byte < 128) break;
        scale *= 128;
      }
      const v = n === 0 ? next++ : next - n;
      if (v < 0 || v >= vertices) throw new RangeError("Invalid virtual vertex");
      words[ref++] = v;
    }
    for (let i = 0; i < used * 3; i++) {
      const a = data[j++];
      if (a >= count) throw new RangeError("Invalid virtual triangle");
      if (index) index[corner - indices] = words[ref - count + a];
      out[corner++] = a;
    }
  }
  if (at !== end || j !== data.length || ref !== indices / 4 || next !== vertices) throw new RangeError("Incomplete virtual slice");
  if (surface && index) {
    const position = new Float32Array(vertices * 3);
    for (let k = 0; k < vertices; k++) {
      position[k * 3] = f[k * 8];
      position[k * 3 + 1] = f[k * 8 + 1];
      position[k * 3 + 2] = f[k * 8 + 2];
    }
    surface(position, index);
  }
  return out;
}
