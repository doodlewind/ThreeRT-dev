// Select a complete surface for a bounded set of viewpoints. Every member of a replacement group
// and all its children evaluate the same group sphere. Never cull triangles by a single view.
import { CHUNK_FLOATS, CLUSTER_BYTES, VERTEX_BYTES, createPacked, readStep, type MeshRecord } from "./format.ts";
import { GRID, HEAD, LANES, type Slice } from "./slice.ts";

export type SliceOptions = {
  /** Error in the mesh's local units. */
  error: number;
  /** Retained signed bits per octahedral component. 16 preserves the baked normals exactly. */
  normalBits?: number;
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

export function sliceMesh(mesh: MeshRecord, source: Uint8Array, { error, allowance, normalBits = 16 }: SliceOptions): Slice {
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
  const data = new Uint8Array(refsAt + count * 5 + triangles * 3), floats = new Float32Array(p.bytes.buffer, p.bytes.byteOffset, p.words.length);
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
  return { record: { ...mesh, steps: [step], offset: 0, bytes: size }, data: data.slice(0, at) };
}
