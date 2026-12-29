/// <reference types="@webgpu/types" />
import { RenderGraph } from "../src/hybrid/graph/graph.ts";
import { unchecked } from "../src/hybrid/graph/shader.ts";
import { VisibilityPipelines } from "../src/hybrid/passes/pipelines.ts";

/** Records passes and runs them at once. */
export function runPasses(device: GPUDevice, record: (graph: RenderGraph) => void) {
  const graph = new RenderGraph(device);
  graph.beginRecording(0);
  record(graph);
  graph.endRecordingAndExecute();
}

/** The programs of a view on a device that has no queue for its shaders. */
export function pipelinesOf(device: GPUDevice) {
  return new VisibilityPipelines(device, async shader => device.createShaderModule(shader), unchecked);
}

/** What a ray scene has on every host, for a device that only counts. */
export const rayScene = (device: { createShaderModule(shader: { code: string; label: string }): unknown }) => ({
  changes: 0, blasCount: 0, blasRefits: 0, blasQualityRebuilds: 0,
  // It takes no batches, so that every copy comes on its own.
  world: { beginFrame: () => 1, commitFrame() {}, upsertMesh: () => 0 },
  errorOf(make: () => void) { make(); return null; },
  prepareShader: async (shader: { code: string; label: string }) => device.createShaderModule(shader),
  abort() {}, retain() {}, build: () => 0, destroy() {},
});

/** Everything that can go on without the device has gone on. */
export const settled = () => new Promise<void>(resolve => setImmediate(resolve));
