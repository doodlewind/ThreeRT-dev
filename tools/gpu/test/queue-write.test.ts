import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

const script = buildSync({
  entryPoints: [join(import.meta.dirname, "../../../webgpu/js/webgpu.ts")],
  format: "iife", globalName: "bridge", bundle: true, write: false,
}).outputFiles[0].text;

test("batched writeBuffer snapshots partial float views without changing packed uniform bits", () => {
  const uploads: number[][] = [];
  const native = {
    writeBuffers(meta: Uint32Array, count: number, data: Uint8Array, bytes: number) {
      assert.deepEqual(Array.from(meta.subarray(0, count * 3)), [7, 8, 16]);
      uploads.push(Array.from(new Uint32Array(data.buffer, data.byteOffset, bytes / 4)));
    },
  };
  const rt = {} as { flushGpu(): void };
  const api = runInNewContext(script + "\nbridge", { __native: { gpu: native }, __rt: rt, Float32Array });
  api.installWebGPU();
  const queue = new api.GPUQueue();
  const target = new api.GPUBuffer(7, { usage: api.GPUBufferUsage.COPY_DST, size: 32 });
  // An inactive shadow slot (-1) and two distinct NaN encodings share the float view.
  const words = new Uint32Array([0, 0, 0xffffffff, 0x7f800001, 0xff800123, 0x80000000, 0]);
  const source = new Float32Array(words.buffer, 4, 6);
  queue.writeBuffer(target, 8, source, 1, 1);
  queue.writeBuffer(target, 12, source, 2, 3);
  words.fill(0);
  rt.flushGpu();
  assert.deepEqual(uploads, [[0xffffffff, 0x7f800001, 0xff800123, 0x80000000]]);

  // The integer can also follow ordinary floats, and those keep their bits too.
  words.set([0, 0x3dcccccd, 0x00000001, 0x80000000, 0xffffffff]);
  queue.writeBuffer(target, 8, source, 0, 4);
  words.fill(0);
  rt.flushGpu();
  assert.deepEqual(uploads[1], [0x3dcccccd, 0x00000001, 0x80000000, 0xffffffff]);
});
