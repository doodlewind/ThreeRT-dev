// The one place that changes a draw call of three.js: a mesh gets one indirect call that the GPU has written, for the part
// of it that can be in the picture. Who chooses that part is known by the camera. Every other draw stays as it is.
import type * as T from "three/webgpu";

export type RenderObject = {
  object: T.Object3D; material: T.Material; geometry: T.BufferGeometry; camera: T.Camera; group: unknown;
  getIndex(): T.BufferAttribute | null;
  getNodeBuilderState(): { vertexShader: string };
};
/** What a slot of the vertex stage reads. */
export type Values = (T.BufferAttribute | T.InterleavedBuffer) & {
  isInstancedBufferAttribute?: boolean; isInterleavedBuffer?: boolean; isInstancedInterleavedBuffer?: boolean;
  isStorageInstancedBufferAttribute?: boolean;
};
export type Range = { vertexCount: number; firstVertex: number; instanceCount: number };
export type Pass = GPURenderPassEncoder | GPURenderBundleEncoder;

/** What is drawn of a mesh. */
export interface Chosen {
  /** The buffer with the indirect call, and where in it, in bytes. */
  calls: GPUBuffer;
  offset: number;
  /** A list of triangles in place of the index of the mesh. */
  index?: GPUBuffer;
  /** Slots of the vertex stage that read from here and not from the mesh. */
  values?: readonly { slot: number; buffer: GPUBuffer; offset: number; size: number }[];
  /** How many triangles, where the geometry does not say it. */
  triangles?: number;
}
/** Says for a draw what of it can be in the picture. Nothing leaves the draw as it is. */
export type Choose = (ro: RenderObject, values: readonly Values[], range: Range, pass: Pass) => Chosen | undefined;

type Sets = { attributes: (Values | undefined)[]; index: unknown };
type Info = { render: { triangles: number } };
type Draw = (ro: RenderObject, info: Info, data: unknown, pipeline: unknown, groups: unknown, values: Values[], range: Range,
  pass: Pass, sets: Sets, slot?: number) => void;
type Backend = { _draw?: Draw };

const cameras = new WeakMap<Backend, Map<T.Camera, Choose>>();

/** Who chooses for each camera, for as long as it is in here. Undefined if this renderer has no such place. */
export function choosers(renderer: T.WebGPURenderer) {
  const backend = renderer.backend as unknown as Backend, draw = backend._draw;
  const known = cameras.get(backend);
  if (known || typeof draw !== "function") return known;
  const all = new Map<T.Camera, Choose>(), passes = new WeakMap<Pass, Pass>();
  let chosen: Chosen;
  const indirect = (pass: Pass) => {
    let p = passes.get(pass);
    if (!p) {
      passes.set(pass, p = Object.create(pass) as Pass);
      p.drawIndexed = () => {
        if (chosen.index) pass.setIndexBuffer(chosen.index, "uint32");
        pass.drawIndexedIndirect(chosen.calls, chosen.offset);
      };
      p.draw = () => {
        if (chosen.index) p!.drawIndexed(0);
        else pass.drawIndirect(chosen.calls, chosen.offset);
      };
    }
    return p;
  };
  // The one place where r188 turns a render object into a draw call.
  backend._draw = (ro, info, data, pipeline, groups, values, range, pass, sets, slot) => {
    const part = all.get(ro.camera)?.(ro, values, range, pass);
    if (!part) return draw.call(backend, ro, info, data, pipeline, groups, values, range, pass, sets, slot);
    const { render } = info, before = render.triangles;
    chosen = part;
    // Three.js sets only what is not set yet, so it leaves these alone here, and sets its own again for the next draw.
    part.values?.forEach(({ slot, buffer, offset, size }) => {
      pass.setVertexBuffer(slot, buffer, offset, size);
      sets.attributes[slot] = values[slot];
    });
    draw.call(backend, ro, info, data, pipeline, groups, values, range, indirect(pass), sets, slot);
    part.values?.forEach(({ slot }) => { sets.attributes[slot] = undefined; });
    if (part.index) sets.index = null;
    if (part.triangles !== undefined && render.triangles !== before) render.triangles = before + part.triangles;
  };
  cameras.set(backend, all);
  return all;
}
