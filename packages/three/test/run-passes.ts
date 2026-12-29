/// <reference types="@webgpu/types" />
import { RenderGraph } from "../src/hybrid/graph/graph.ts";

/** Records passes and runs them at once. */
export function runPasses(device: GPUDevice, record: (graph: RenderGraph) => void) {
  const graph = new RenderGraph(device);
  graph.beginRecording(0);
  record(graph);
  graph.endRecordingAndExecute();
}
