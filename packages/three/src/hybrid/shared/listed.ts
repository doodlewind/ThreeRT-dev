// Draws a mesh's share of a list of triangles that the GPU has written, in place of its own index: one indirect call for
// each. What finds the triangles is in visible.ts and covered.ts.
import * as T from "three/webgpu";

export type Pass = {
  drawIndexed(...args: number[]): void;
  draw(...args: number[]): void;
};
type Sets = { index: unknown };
type Info = { render: { triangles: number } };
type RenderObject = { object: T.Object3D; group: unknown; geometry: T.BufferGeometry; camera: T.Camera };
type Backend = { _draw?(ro: RenderObject, ...rest: unknown[]): void };

export abstract class ListedTriangles {
  /** Changes with the buffers a recorded draw refers to. */
  revision = 0;
  readonly supported: boolean = false;
  private readonly passes = new WeakMap<object, Pass>();
  private offset = 0;
  private sets?: Sets;

  constructor(renderer: T.WebGPURenderer) {
    // The one place where r188 turns a render object into a draw call.
    const backend = renderer.backend as unknown as Backend, draw = backend._draw;
    if (typeof draw !== "function") return;
    backend._draw = (ro, ...rest) => {
      const id = ro.group ? undefined : this.drawn(ro.object, ro.geometry, ro.camera);
      if (id === undefined) return draw.call(backend, ro, ...rest);
      // info, context data, pipeline, bindings, vertex buffers, parameters, pass, state
      this.offset = this.drawOffset(id);
      this.sets = rest[7] as Sets;
      rest[6] = this.indirect(rest[6] as Pass);
      const { render } = rest[0] as Info, before = render.triangles, chosen = this.triangles(ro.object);
      draw.call(backend, ro, ...rest);
      if (chosen !== undefined && render.triangles !== before) render.triangles = before + chosen;
    };
    this.supported = true;
  }

  /** The number of a mesh whose triangles this view has in the list, or undefined. */
  abstract drawn(o: T.Object3D, geometry: T.BufferGeometry, camera: T.Camera): number | undefined;
  /** How many triangles a mesh has here, where its geometry does not say it. */
  protected triangles(_: T.Object3D): number | undefined { return undefined; }
  abstract drawOffset(id: number): number;
  abstract get indexBuffer(): GPUBuffer;
  abstract get drawBuffer(): GPUBuffer;
  /** The view is drawn. */
  abstract end(): void;
  abstract dispose(): void;

  private indirect(pass: Pass) {
    let p = this.passes.get(pass);
    if (!p) {
      const target = pass as unknown as GPURenderPassEncoder;
      const draw = () => {
        target.setIndexBuffer(this.indexBuffer, "uint32");
        target.drawIndexedIndirect(this.drawBuffer, this.offset);
        this.sets!.index = null;
      };
      p = Object.create(pass) as Pass;
      p.draw = p.drawIndexed = draw;
      this.passes.set(pass, p);
    }
    return p;
  }
}
