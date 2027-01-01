import * as THREE from "three/webgpu";

// A ThreeRT host packs the hit tables' per-triangle records natively
// (webgpu/src/ray/pack.rs, GPUDevice.hitRecords) with the same arithmetic as
// the encoders here. Without a JIT (JavaScriptCore in an iPhone app) the
// encoders' accessor calls cost seconds per million triangles. Each packer
// returns 1 when it wrote the records and 0 when the encoder must.
type Index = Uint16Array | Uint32Array | null;
export type HitRecords = {
  normals(position: Float32Array, stride: number, offset: number, normal: Float32Array | null, normalStride: number,
    normalOffset: number, index: Index, count: number, table: Uint32Array, at: number): number;
  colors(color: Float32Array, stride: number, offset: number, itemSize: number, index: Index, count: number,
    table: Uint32Array, at: number, step: number): number;
  uv(position: Float32Array, stride: number, offset: number, uv: Float32Array, uvStride: number, uvOffset: number,
    base: Float32Array | null, baseStride: number, baseOffset: number, index: Index, count: number, table: Uint32Array,
    at: number, step: number): number;
};

export const hitRecords = (device: GPUDevice) => (device as GPUDevice & { hitRecords?: HitRecords }).hitRecords;

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
const plain = THREE.BufferAttribute.prototype, shared = THREE.InterleavedBufferAttribute.prototype;

/** The float array, stride and offset Three's own getX..getW read, for float attributes only. `first`: the vertex to begin
 * with. */
export function floats(a: Attribute, first = 0): [Float32Array, number, number] | undefined {
  if (a.normalized) return;
  if (a instanceof THREE.InterleavedBufferAttribute) {
    const array = a.data.array;
    if (!(array instanceof Float32Array) || a.getX !== shared.getX || a.getY !== shared.getY ||
        a.getZ !== shared.getZ || a.getW !== shared.getW) return;
    return [array, a.data.stride, a.offset + first * a.data.stride];
  }
  if (!(a.array instanceof Float32Array) || a.getX !== plain.getX || a.getY !== plain.getY ||
      a.getZ !== plain.getZ || a.getW !== plain.getW) return;
  return [a.array, a.itemSize, first * a.itemSize];
}

/** The part of the index array the encoders read (null without one), unless it is of another type. */
export function indices(g: THREE.BufferGeometry, from: number, to: number): Index | undefined {
  const index = g.index?.array;
  if (!index) return null;
  if (!(index instanceof Uint16Array || index instanceof Uint32Array)) return;
  return from || to < index.length ? index.subarray(from, to) : index;
}
