// Shadow rays that can meet a cut-out surface have to run its material for each
// candidate hit. The code for that makes the whole dispatch slow on a mobile
// GPU, five times on an Adreno 740, even for rays that never meet one. Trace the
// solid surfaces with the fixed-function test alone and note the ray cells where
// a cut-out is in the way of the light. A second, indirect dispatch with the full
// test then writes those again.
/// <reference types="@webgpu/types" />
import type { Handle, RenderGraph, Resources } from "../../graph/graph.ts";
import type { Kernel } from "../../graph/shader.ts";
import { lampDistanceWGSL } from "./alpha.ts";

/** An instance with cut-out casters. Paths take the bit for what is solid once they have been through enough glass, so it is free where
 * there are none, and where they pass all glass. */
export const cutoutMask = 16;

export const cutoutCellsWGSL = /* wgsl */ `
struct CutoutCells {
  groupsX: atomic<u32>, groupsY: atomic<u32>, count: atomic<u32>,
  cells: array<u32>,
}
@group(0) var<storage,read_write> cutoutCells: CutoutCells;

fn testAgain(cell: vec2u, width: u32) {
  let index = atomicAdd(&cutoutCells.count, 1u);
  if (index >= arrayLength(&cutoutCells.cells)) { return; }
  cutoutCells.cells[index] = cell.y * width + cell.x;
  // One 8x8 workgroup per 64 cells. Keep both dimensions below
  // the WebGPU limit even for more than 4 million cells in a frame.
  if ((index & 63u) == 0u) {
    let group = index / 64u;
    atomicMax(&cutoutCells.groupsX, min(group + 1u, 256u));
    atomicMax(&cutoutCells.groupsY, group / 256u + 1u);
  }
}
`;

export const findCutoutsWGSL = (sides = "0u") => /* wgsl */ `
${lampDistanceWGSL}
${cutoutCellsWGSL}
var<private> cutoutMet: bool;
fn lightVisibility(origin: vec3f, direction: vec3f, distance: f32, casterMask: u32) -> vec3f {
  var query: ray_query;
  // Terminate on the first hit, skip what is not opaque.
  rayQueryInitialize(&query, scene, RayDesc(0x84u | ${sides}, casterMask, 0.0, distance, origin, direction));
  rayQueryProceed(&query);
  if (rayQueryGetCommittedIntersection(&query).kind != 0u) { return vec3f(0); }
  // Any triangle of a cut-out, whether there is something of it at the hit or not. (A query for candidates alone, left at the first one, hangs
  // an Adreno 740.)
  var other: ray_query;
  rayQueryInitialize(&other, scene, RayDesc(5u, ${cutoutMask}u, 0.0, distance, origin, direction));
  rayQueryProceed(&other);
  cutoutMet = cutoutMet || rayQueryGetCommittedIntersection(&other).kind != 0u;
  return vec3f(1);
}
`;

export const requestCutoutsWGSL = "if (cutoutMet) { testAgain(id.xy, textureDimensions(visibility).x); }";

export const cutoutStartWGSL = /* wgsl */ `
  let index = (thread.x / 8u + 256u * (thread.y / 8u)) * 64u + thread.x % 8u + (thread.y % 8u) * 8u;
  if (index >= min(atomicLoad(&cutoutCells.count), arrayLength(&cutoutCells.cells))) { return; }
  let cell = cutoutCells.cells[index];
  let width = textureDimensions(visibility).x;
  let id = vec3u(cell % width, cell / width, 0u);
  let pixel = sourcePixel(vec2i(id.xy), size);`;

/** The cells that the second dispatch tests again. */
export class CutoutCells {
  private readonly device: GPUDevice;
  private list?: GPUBuffer;
  private args?: GPUBuffer;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  /** The empty list, for the pass that finds them. */
  begin(graph: RenderGraph, width: number, height: number) {
    const { device } = this, { limits } = device;
    const size = Math.min((width * height + 3) * 4, limits.maxStorageBufferBindingSize, limits.maxBufferSize);
    if (this.list?.size !== size) {
      this.list?.destroy();
      this.list = device.createBuffer({ label: "Cells behind cut-outs", size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    }
    if (!this.args) {
      this.args = device.createBuffer({ label: "Cut-out dispatch", size: 12, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(this.args, 0, new Uint32Array([0, 0, 1]));
    }
    const list = graph.import("cells behind cut-outs", this.list);
    graph.addClear(list, 0, 12);
    return list;
  }

  trace(graph: RenderGraph, list: Handle<GPUBuffer>, resources: Resources, kernel: Kernel) {
    // Argument buffers may not alias read/write storage in the same pass.
    const args = graph.import("cut-out dispatch", this.args!);
    graph.addBufferCopy(list, 0, args, 8);
    graph.addDispatchIndirect(kernel, resources, args);
  }

  dispose() {
    this.list?.destroy();
    this.args?.destroy();
    this.list = this.args = undefined;
  }
}
