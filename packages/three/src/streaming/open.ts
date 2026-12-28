// What a scene reads while it is shown.
//
// `fetch` with byte ranges reads parts of a file on every host: what arrives is a JavaScript array, which script unpacks
// and `writeBuffer` copies to the GPU. A ThreeRT host that has the program's files on a drive also has
// `GPUDevice.streaming` (webgpu/src/stream.rs): threads read the same bytes, unpack them and put them into a buffer that
// the GPU copies from, and script says where to. `ThreeRT.capabilities.streaming` has "direct" there. What uses this
// module does the same with either, so an application only names its files.
import type * as THREE from "three/webgpu";

/** Reads part of a file. One that `openFile` made knows its address, by which a host can read it by itself. */
export type ReadRange = ((offset: number, bytes: number) => Promise<Uint8Array> | Uint8Array) & { readonly url?: string };

/** A file to read parts of. `url` may be relative to the page. */
export function openFile(url: string): ReadRange {
  const file = new URL(url, globalThis.location?.href ?? "file:///").href;
  return Object.assign(async (offset: number, bytes: number) => {
    const r = await fetch(file, { headers: { Range: `bytes=${offset}-${offset + bytes - 1}` } });
    if (!r.ok) throw new Error(`${file}: ${r.status}`);
    const body = new Uint8Array(await r.arrayBuffer());
    // A server that knows no ranges sends the whole file.
    return body.byteLength === bytes ? body : body.subarray(offset, offset + bytes);
  }, { url: file });
}

/** `GPUDevice.streaming` of a ThreeRT host (webgpu/js/webgpu.ts). */
export type DirectStreaming = {
  open(url: string): number | undefined;
  mesh(file: number, offset: number, bytes: number, steps: Uint32Array, ranges: Uint32Array, errorScale: number, done: Streamed): number;
  shape(file: number, offset: number, bytes: number, counts: Uint32Array, bounds: Float64Array, tables: Float32Array, keep: boolean, done: Streamed): number;
  cancel(ticket: number): void;
  /** Calls `done` of the requests that have arrived. Once a frame, by everything that has any. */
  take(): void;
  readonly times: { bytes: number; read: number; unpack: number };
};
export type Streamed = (buffer: GPUBuffer | undefined, data: ArrayBuffer | string) => void;

/** Which files a device reads by itself, and the way to have it do so. */
export class Direct {
  readonly to: DirectStreaming;
  private readonly files = new Map<string, number | undefined>();
  private constructor(to: DirectStreaming) { this.to = to; }
  /** Undefined where the host cannot, and after `Direct.off = true`, with which one host can be compared with itself. */
  static of(device: GPUDevice): Direct | undefined {
    const { streaming } = device as GPUDevice & { streaming?: DirectStreaming };
    return streaming && !Direct.off ? new Direct(streaming) : undefined;
  }
  static off = false;
  file({ url }: ReadRange): number | undefined {
    if (!url) return undefined;
    if (!this.files.has(url)) this.files.set(url, this.to.open(url));
    return this.files.get(url);
  }
}

export const deviceOf = (renderer: THREE.WebGPURenderer) => (renderer.backend as unknown as { device: GPUDevice }).device;
