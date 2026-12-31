// Select a complete surface for a bounded set of viewpoints. Every member of a replacement group
// and all its children evaluate the same group sphere. Never cull triangles by a single view.
import { CHUNK_FLOATS, CLUSTER_BYTES, VERTEX_BYTES, createPacked, readStep, type MeshRecord } from "./format.ts";
import { GRID, HEAD, LANES, type Slice } from "./slice.ts";

export type SliceOptions = {
  /** Error in the mesh's local units. */
  error: number;
  /** Retained signed bits per octahedral component. 16 preserves the baked normals exactly. */
  normalBits?: number;
  /** Reversible byte prediction before transport compression. Requires a delta1 reader. */
  predict?: boolean;
  /** A distance allowance for a static mesh. The same sphere must always return the same result. */
  allowance?: (x: number, y: number, z: number, radius: number) => number;
};

/** Prefix that contains every cluster needed by sliceMesh for this minimum allowance. */
export function slicePrefix(mesh: MeshRecord, error: number) {
  if (!(error >= 0 && Number.isFinite(error)) || !mesh.steps.length) throw new RangeError("Invalid slice threshold");
  const i = mesh.steps.findIndex(s => s.error <= error);
  const steps = i < 0 ? mesh.steps.length : i + 1, end = mesh.steps[steps - 1];
  return { steps, bytes: end.offset + end.bytes };
}

export function sliceMesh(mesh: MeshRecord, source: Uint8Array, { error, allowance, normalBits = 16, predict = false }: SliceOptions): Slice {
  if (!Number.isInteger(normalBits) || normalBits < 8 || normalBits > 16) throw new RangeError("Invalid normal precision");
  const { steps, bytes } = slicePrefix(mesh, error);
  if (source.length < bytes) throw new RangeError(`Truncated mesh ${mesh.name}`);
  const p = createPacked(mesh, steps, source.byteOffset % 4 ? Uint8Array.from(source) : source);
  const last = mesh.steps[steps - 1], min = Math.max(error, last.error);
  const locations = new Uint32Array(last.vertices);
  let n = 0;
  for (let i = 0; i < steps; i++) {
    readStep(mesh, i, p);
    const s = mesh.steps[i];
    for (let k = s.offset; n < s.vertices; k += VERTEX_BYTES) locations[n++] = k;
  }
  const { chunks, refs, span, used, words, corners } = p;
  const threshold = (i: number) => {
    if (!allowance) return min;
    const e = allowance(chunks[i], chunks[i + 1], chunks[i + 2], chunks[i + 3]);
    if (!Number.isFinite(e) || e < 0) throw new RangeError("Invalid distance allowance");
    return Math.max(min, e);
  };
  const order = new Int32Array(last.vertices).fill(-1), selected: number[] = [];
  let triangles = 0, count = 0, vertices = 0, worst = 0;
  for (let c = 0; c < p.clusters; c++) {
    const h = c * CHUNK_FLOATS;
    if (chunks[h + 16] > threshold(h + 8) || chunks[h + 17] <= threshold(h + 12)) continue;
    selected.push(c);
    triangles += used[c];
    count += span[c];
    worst = Math.max(worst, chunks[h + 16]);
    if (span[c] > 255) throw new RangeError("Too many vertices in a cluster");
    for (let i = refs[c]; i < refs[c] + span[c]; i++) {
      const v = words[i];
      if (order[v] < 0) order[v] = vertices++;
    }
  }
  if (!vertices) throw new RangeError(`Empty virtual cut of ${mesh.name}`);
  const clusters = selected.length, refsAt = vertices * LANES + clusters * HEAD;
  const data = new Uint8Array(refsAt + count * 5 + triangles * 3 + (predict ? 4 : 0)), floats = new Float32Array(p.bytes.buffer, p.bytes.byteOffset, p.words.length);
  const prev = [0, 0, 0];
  const normal = new Int16Array(p.bytes.buffer, p.bytes.byteOffset, p.words.length * 2);
  const quantum = 1 << (16 - normalBits);
  let next = 0, at = refsAt;
  const write = (k: number) => {
    const pos = locations[k], id = order[k];
    for (let axis = 0; axis < 3; axis++) {
      const x = Math.round(floats[pos / 4 + axis] * GRID), delta = x - prev[axis];
      if (!Number.isSafeInteger(x) || Math.abs(delta) > 0x7fffffff) throw new RangeError("Mesh needs local coordinates");
      prev[axis] = x;
      const bits = (delta << 1) ^ (delta >> 31);
      for (let j = 0; j < 4; j++) data[(axis * 4 + j) * vertices + id] = bits >>> (j * 8);
    }
    for (let j = 12; j < 16; j += 2) {
      const n = normal[(pos + j) / 2];
      const rounded = Math.min(32767, Math.round(n / quantum) * quantum);
      data[j * vertices + id] = rounded;
      data[(j + 1) * vertices + id] = rounded >> 8;
    }
    for (let j = 16; j < LANES; j++) data[j * vertices + id] = p.bytes[pos + j];
  };
  let head = vertices * LANES;
  const f = new Float32Array(4), bounds = new Uint8Array(f.buffer);
  for (const c of selected) {
    const h = c * CHUNK_FLOATS;
    f.set(chunks.subarray(h, h + 4));
    data.set(bounds, head);
    for (let j = 0; j < 4; j++) data[head + 16 + j] = Math.round(chunks[h + 4 + j] * 127);
    data[head + 20] = used[c];
    data[head + 21] = span[c];
    head += HEAD;
    for (let i = refs[c]; i < refs[c] + span[c]; i++) {
      const k = words[i];
      let delta = next - order[k];
      if (!delta) { write(k); next++; }
      while (delta >= 128) { data[at++] = (delta & 127) | 128; delta >>>= 7; }
      data[at++] = delta;
    }
  }
  for (const c of selected) {
    const len = used[c] * 3;
    data.set(p.bytes.subarray(corners[c], corners[c] + len), at);
    at += len;
  }
  const size = Math.ceil((vertices * VERTEX_BYTES + clusters * CLUSTER_BYTES + count * 4 + triangles * 3) / 4) * 4;
  const step = { vertices, clusters, refs: count, triangles, offset: 0, bytes: size, error: worst };
  const record: Slice["record"] = { ...mesh, steps: [step], offset: 0, bytes: size };
  if (predict) {
    predictVertices(data, vertices);
    record.slice = "delta1";
    // A legacy reader must reject this stream by its unexpected length.
    data.set([83, 76, 67, 1], at);
    at += 4;
  }
  return { record, data: data.slice(0, at) };
}

// Same topology, grid and attribute precision. Predict each material channel
// from its neighbour and the preceding vertex. Arithmetic wraps to the lane width.
function predictVertices(data: Uint8Array, v: number) {
  for (let lane = 12; lane < 20; lane += 2) {
    let prev = 0;
    for (let i = lane * v; i < (lane + 1) * v; i++) {
      const value = data[i] | data[i + v] << 8;
      const delta = (value - prev) << 16 >> 16;
      prev = value;
      const code = lane < 16 ? delta : (delta << 1) ^ (delta >> 31);
      data[i] = code;
      data[i + v] = code >>> 8;
    }
  }
  let r = 0, g = 0, b = 0;
  for (let i = v * 20; i < v * 21; i++) {
    const green = data[i + v], red = data[i] - green, blue = data[i + v * 2] - green;
    data[i] = red - r;
    data[i + v] = green - g;
    data[i + v * 2] = blue - b;
    r = red; g = green; b = blue;
  }
  // Seams duplicate positions with distinct UVs or colors. A bounded table
  // finds exact recent matches. A hash collision only misses a reference.
  if (v < 128) return;
  const slots = 1 << Math.ceil(Math.log2(Math.min(v, 16384)));
  const cache = new Float64Array(slots * 4), refs = new Uint32Array(v);
  const delta = (i: number) => {
    const n = data[i] | data[i + v] << 8 | data[i + v * 2] << 16 | data[i + v * 3] << 24;
    return (n >>> 1) ^ -(n & 1);
  };
  let x = 0, y = 0, z = 0, matches = 0;
  for (let i = 0; i < v; i++) {
    x += delta(i); y += delta(i + 4 * v); z += delta(i + 8 * v);
    const slot = 4 * ((Math.imul(x, 7907) ^ Math.imul(y, 25321) ^ Math.imul(z, 74653)) & (slots - 1));
    if (cache[slot] && x === cache[slot + 1] && y === cache[slot + 2] && z === cache[slot + 3]) {
      refs[i] = i + 1 - cache[slot];
      matches++;
    }
    cache[slot] = i + 1; cache[slot + 1] = x; cache[slot + 2] = y; cache[slot + 3] = z;
  }
  // Sparse matches usually cost more than residuals after compression.
  if (matches < v * 0.42) return;
  for (let i = 0; i < v; i++) if (refs[i]) {
    for (let j = 0; j < 4; j++) {
      data[i + j * v] = 255; // 0xffffffff is outside the valid grid delta range.
      data[i + (4 + j) * v] = refs[i] >>> (j * 8);
      data[i + (8 + j) * v] = 0;
    }
  }
}
