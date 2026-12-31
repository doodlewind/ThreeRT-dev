// A fixed cut of a virtual mesh for distribution. Ship just the clusters that will be drawn, once.
// Decode into the usual single-step layout so that culling, instancing and the GPU shaders stay the same.
import { CLUSTER_BYTES, CLUSTER_TRIANGLES, ROOT, VERTEX_BYTES, type MeshRecord } from "./format.ts";

export const GRID = 2048; // Local metres. Rounding changes an axis by at most 0.25 mm.
export const HEAD = 22; // bounds, cone, triangle count and reference count
export const LANES = 28; // position, oct-normal, uv and both material words
export type Slice = { record: MeshRecord & { slice?: "delta1" }; data: Uint8Array };

/** Rebuild a single-step pack. Check the counts before using them for allocation or as array indices. */
export function unpackSlice({ record, data }: Slice, surface?: (position: Float32Array, index: Uint32Array) => void): Uint8Array {
  if (record.slice !== undefined) {
    const n = data.length;
    if (record.slice !== "delta1" || data[n - 4] !== 83 || data[n - 3] !== 76 || data[n - 2] !== 67 || data[n - 1] !== 1)
      throw new Error("Unsupported virtual slice prediction");
    data = data.subarray(0, n - 4);
  }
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
  if (record.slice === "delta1") restoreVertices(out, heads);
  else for (let axis = 0; axis < 3; axis++) {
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

// Undo the optional transport transform directly in the final GPU buffer.
function restoreVertices(out: Uint8Array, heads: number) {
  const words = new Uint32Array(out.buffer), f = new Float32Array(out.buffer), h = new Uint16Array(out.buffer);
  const signed = (n: number) => (n >>> 1) ^ -(n & 1);
  let x = 0, y = 0, z = 0, nx = 0, ny = 0, u = 0, v = 0, r = 0, g = 0, b = 0;
  for (let i = 0; i < heads; i += VERTEX_BYTES) {
    const k = i / 4, j = i / 2;
    if (words[k] === 0xffffffff) {
      const ref = k - words[k + 1] * (VERTEX_BYTES / 4);
      if (ref < 0 || ref >= k || words[k + 2] !== 0) throw new RangeError("Invalid virtual position reference");
      x = f[ref] * GRID; y = f[ref + 1] * GRID; z = f[ref + 2] * GRID;
    } else {
      x += signed(words[k]); y += signed(words[k + 1]); z += signed(words[k + 2]);
    }
    f[k] = x / GRID; f[k + 1] = y / GRID; f[k + 2] = z / GRID;
    h[j + 6] = nx = (nx + h[j + 6]) & 65535;
    h[j + 7] = ny = (ny + h[j + 7]) & 65535;
    h[j + 8] = u = (u + signed(h[j + 8])) & 65535;
    h[j + 9] = v = (v + signed(h[j + 9])) & 65535;
    r += out[i + 20]; g += out[i + 21]; b += out[i + 22];
    out[i + 20] = r + g; out[i + 21] = g; out[i + 22] = b + g;
  }
}
