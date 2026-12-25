/// <reference types="@webgpu/types" />
import type { Handle, RenderGraph, Resources } from "./hybrid-graph.ts";
import type { Kernel } from "./hybrid-shader.ts";
import type { ViewProgram } from "./hybrid-variant.ts";

// Missing half-rate receivers are identified by their spatial filter, before
// any colour history can hide them. Reuse the original ray pipelines with
// full-size outputs. The GPU packs work independently of scene or material.

export const coverageWGSL = /* wgsl */ `
struct CoverageList {
  groupsX: atomic<u32>, groupsY: atomic<u32>, count: atomic<u32>,
  pixels: array<u32>,
}
@group(0) var<storage,read_write> coverageList: CoverageList;

fn requestCoverage(p: vec2i, size: vec2u) {
  let index = atomicAdd(&coverageList.count,1u);
  if (index >= arrayLength(&coverageList.pixels)) { return; }
  coverageList.pixels[index] = u32(p.y)*size.x+u32(p.x);
  // One 8x8 workgroup per 64 requests. Keep both dimensions below
  // the WebGPU limit even for more than 4 million misses in a frame.
  if ((index & 63u)==0u) {
    let group = index / 64u;
    atomicMax(&coverageList.groupsX,min(group+1u,256u));
    atomicMax(&coverageList.groupsY,group/256u+1u);
  }
}

fn coverageIndex(id: vec3u) -> u32 {
  let group = id.x/8u + 256u*(id.y/8u);
  return group*64u + id.x%8u + (id.y%8u)*8u;
}
`;

/** The start of a pass with rays: `id`, the cell of the invocation `thread` in the texture `output`, and its `pixel`.
 * With a repair, the list of uncovered receivers can take the place of the grid. */
export function cellWGSL(output: string, { grid, coverageRepair }: Pick<ViewProgram, "grid" | "coverageRepair">, tiled = false) {
  const grouped = grid.mixed && !tiled;
  const cell = coverageRepair ? /* wgsl */ `// The queue is cleared before tracing and filled only by the resolve.
  // Mixed grids have full-sized scratch and cannot infer repair from extent.
  let repair = ${grid.mixed ? "atomicLoad(&coverageList.count) != 0u" : `all(textureDimensions(${output})==size) && any(size>vec2u(1u))`};
  var id = thread;
  if (repair) {
    let index = coverageIndex(thread);
    if (index >= min(atomicLoad(&coverageList.count),arrayLength(&coverageList.pixels))) { return; }
    let flat = coverageList.pixels[index];
    id = vec3u(flat%size.x,flat/size.x,0u);
  }${grouped ? " else { id = groupRayPhases(thread, size); }" : ""}
  if (any(id.xy >= textureDimensions(${output}))) { return; }
  let pixel = select(sourcePixel(vec2i(id.xy),size),vec2i(id.xy),repair);` :
    /* wgsl */ `if (any(thread.xy >= textureDimensions(${output}))) { return; }
  let id = ${grouped ? "groupRayPhases(thread, size)" : "thread"};
  let pixel = sourcePixel(vec2i(id.xy), size);`;
  return cell + (grid.mixed ? `
  let selected = ${coverageRepair ? "repair || " : ""}all(pixel == gridPixel(pixel / 2, size, 2));` : "");
}

/** Whether a cell has rays of an effect with this spacing. The sparse repair only replaces unsupported half-rate signals:
 * the full-rate samples and their filtered values stay intact. */
export const cellTraces = ({ grid, coverageRepair }: Pick<ViewProgram, "grid" | "coverageRepair">, spacing: 1 | 2) =>
  !grid.mixed ? "true" : spacing === 2 ? "selected" : coverageRepair ? "!repair" : "true";

export class CoverageRepair {
  private readonly device: GPUDevice;
  private list?: GPUBuffer;
  private args?: GPUBuffer;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  /** The empty list, for the pass that finds the receivers. */
  begin(graph: RenderGraph, width: number, height: number) {
    const { device } = this, { limits } = device;
    const size = Math.min((width * height + 3) * 4, limits.maxStorageBufferBindingSize, limits.maxBufferSize);
    if (this.list?.size !== size) {
      this.list?.destroy();
      this.list = device.createBuffer({ label: "Uncovered receivers", size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    }
    if (!this.args) {
      this.args = device.createBuffer({ label: "Coverage dispatch", size: 12, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(this.args, 0, new Uint32Array([0, 0, 1]));
    }
    const list = graph.import("uncovered receivers", this.list);
    graph.addClear(list, 0, 12);
    return list;
  }

  get bytes() {
    return this.list ? this.list.size + 12 : 0;
  }

  trace(graph: RenderGraph, list: Handle<GPUBuffer>, resources: Resources, ...kernels: (Kernel | undefined)[]) {
    // Argument buffers may not alias read/write storage in the same pass.
    const args = graph.import("coverage dispatch", this.args!);
    graph.addBufferCopy(list, 0, args, 8);
    for (const kernel of kernels) if (kernel) graph.addDispatchIndirect(kernel, resources, args);
  }

  dispose() {
    this.list?.destroy();
    this.args?.destroy();
    this.list = this.args = undefined;
  }
}
