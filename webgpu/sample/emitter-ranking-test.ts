// Read the shortlist back from the device. Repeated fixtures put many of the
// brightest regions on one compute lane, where a partial reduction drops them.
import * as T from "three/webgpu";
import { EmitterFeedback, type EmitterShape } from "../../packages/three/src/hybrid/passes/reflections/emitter-feedback.ts";
import { RenderGraph } from "../../packages/three/src/hybrid/graph/graph.ts";
import { ViewParams, emitterCapacity } from "../../packages/three/src/hybrid/shared/view.ts";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };

const tiles = 8, pickWords = 8, scoreWords = 5;

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  await renderer.init();
  const { device } = renderer.backend as unknown as { device: GPUDevice };
  const size = tiles * emitterCapacity * pickWords * 4;
  // The feedback buffer is not a copy source.
  const pipeline = device.createComputePipeline({
    layout: "auto",
    compute: { entryPoint: "copy", module: device.createShaderModule({ code: /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> src: array<u32>;
@group(0) @binding(1) var<storage, read_write> dst: array<u32>;
@compute @workgroup_size(64) fn copy(@builtin(global_invocation_id) id: vec3u) { dst[id.x] = src[id.x]; }
` }) },
  });
  const graph = new RenderGraph(device);
  let recording = 0;
  const copied = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

  // One lit region per fixture, or every region lit.
  async function check(fixtures: number, regions: number, dense = false) {
    const feedback = new EmitterFeedback();
    const params = ViewParams.create();
    const shape: EmitterShape = {
      regions: Array.from({ length: regions }, (_, i) => ({ sphere: new T.Sphere(new T.Vector3(i, 0, 0), 0.25), fill: 1 })),
      triangles: Uint16Array.from({ length: regions }, (_, i) => i),
    };
    const matrix = new T.Matrix4();
    const frame = async (scores?: Uint32Array<ArrayBuffer>) => {
      feedback.begin();
      for (let i = 0; i < fixtures; i++) feedback.track(i, 1, i, shape, matrix.makeTranslation(i * regions, 0, 0), 1);
      feedback.end();
      feedback.prepare(device, params);
      const { buffer } = feedback;
      if (!buffer) throw Error("missing feedback");
      if (scores) device.queue.writeBuffer(buffer, buffer.size - scores.byteLength, scores);
      const encoder = device.createCommandEncoder();
      graph.beginRecording(recording++);
      feedback.record(graph, false);
      graph.endRecordingAndExecute(encoder);
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer } }, { binding: 1, resource: { buffer: copied } }],
      }));
      pass.dispatchWorkgroups(size / 256);
      pass.end();
      encoder.copyBufferToBuffer(copied, 0, read, 0, size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const result = new Float32Array(read.getMappedRange().slice(0));
      read.unmap();
      return result;
    };
    if ((await frame()).some(Boolean)) throw Error("stale shortlist");

    // Scores grow downwards from the end, one record per tile and region.
    const count = fixtures * regions;
    const lit = Array.from({ length: dense ? count : fixtures }, (_, i) => dense ? i : i * regions);
    const scores = new Uint32Array(count * tiles * scoreWords);
    const expected = Array.from({ length: tiles }, (_, tile) => {
      // A different permutation per tile, with masses apart by more than
      // the precision of the packed key.
      const order = lit.map((id, i) => ({ id, rank: (i * 7 + tile * 3) % lit.length }));
      if (new Set(order.map(o => o.rank)).size !== lit.length) throw Error("bad permutation");
      for (const { id, rank } of order) {
        const mass = Math.max(1, Math.floor(8e6 * 0.8 ** rank));
        const at = scores.length - ((id + 1) * tiles - tile) * scoreWords;
        // A centred disk, so that the refined bounds keep the region centre.
        scores.set([mass, mass * 127.5, mass * 127.5, mass * 127.5, mass * 127.5], at);
      }
      return order.sort((a, b) => a.rank - b.rank).slice(0, emitterCapacity).map(o => o.id);
    });
    const picks = await frame(scores);
    for (let tile = 0; tile < tiles; tile++) {
      const ids = expected[tile].map((_, i) => Math.round(picks[(tile * emitterCapacity + i) * pickWords]));
      if (ids.join() !== expected[tile].join())
        throw Error(`${fixtures}x${regions} tile ${tile}: ${ids} instead of ${expected[tile]}`);
    }
    feedback.dispose();
  }
  await check(40, 1);
  await check(40, 64);
  await check(20, 256); // Every candidate on the same lane.
  await check(5, 300, true);
  console.log("emitter ranking checks passed");
  __native.sys.exit(0);
}
main().catch(e => {
  console.error(String(e), e.stack);
  __native.sys.exit(1);
});
