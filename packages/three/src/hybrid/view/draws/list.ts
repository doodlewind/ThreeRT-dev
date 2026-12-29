// A list of triangles that the GPU has written, with one indirect call for the share of each mesh. What finds the triangles
// is in visible.ts and covered.ts.
import type * as T from "three/webgpu";
import type { RenderGraph } from "../../graph/graph.ts";
import type { CameraDraws } from "../camera-draws.ts";
import type { Chosen } from "./calls.ts";

/** What there is to draw. */
export interface Shown {
  receivers: CameraDraws["receivers"];
  /** The meshes with computed vertices. */
  deformed: { has(o: T.Object3D): boolean };
}

export abstract class TriangleList {
  /** Changes with the buffers a recorded draw refers to. */
  revision = 0;
  /** This view has a list. */
  protected on = false;

  /** Between the choice of what is drawn and its G-buffer. False leaves every mesh to its own draw. */
  abstract record(graph: RenderGraph, camera: T.Camera, width: number, height: number, shown: Shown): boolean;
  /** The number of a mesh whose triangles this view has in the list, or undefined. */
  abstract drawn(o: T.Object3D, geometry: T.BufferGeometry): number | undefined;
  /** How many triangles a mesh has here, where its geometry does not say it. */
  protected triangles(_: T.Object3D): number | undefined { return undefined; }
  abstract drawOffset(id: number): number;
  abstract get indexBuffer(): GPUBuffer;
  abstract get drawBuffer(): GPUBuffer;
  abstract dispose(): void;

  choose({ object, geometry }: { object: T.Object3D; geometry: T.BufferGeometry }): Chosen | undefined {
    const id = this.drawn(object, geometry);
    if (id !== undefined) return { calls: this.drawBuffer, offset: this.drawOffset(id), index: this.indexBuffer, triangles: this.triangles(object) };
  }

  /** The view is drawn. */
  end() { this.on = false; }
}
