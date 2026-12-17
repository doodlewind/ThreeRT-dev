// The nodes of `@threert/three`: what an application's node materials (TSL) take from this package.
//
//   import { rayTraced } from "@threert/three/nodes";
//   water.colorNode = mix(deep, white, rayTraced(foamFromSceneDepth, foamFromHeight));
//
// This entry loads three.js's node system and nothing of this package's renderer: the same source is drawn by
// three.js's own `WebGPURenderer` (a preview in a browser) and path traced by `PathTracedRenderer`.
//
// Where a rasterizer evaluates a material there is a pixel: the scene's depth and colour behind it, derivatives
// across the screen. A ray's hit has none of them, and no node can be compiled from what is not there. What stands
// in for it is the material's to say, not the compiler's: `rayTraced(raster, traced)` is the first node in a
// rasterizer and the second in the path tracer.
//
// Which of the two it is is decided when the material is compiled, the way Unreal's RayTracingQualitySwitchReplace
// and Unity's Raytracing Quality keyword are a constant of the shader being built. The node not taken is not built:
// it costs nothing, and what it reads is not asked for.
//
// The fact read is the builder's: `builder.isRayTraced === true` where a material is compiled for the hits of rays.
// This package's compiler (`@threert/three/tsl`) says so; three.js's own builders have no such member. A function
// of an application's own can read it the same way:
//
//   const mine = Fn(([a, b], builder) => (builder.isRayTraced === true ? b : a));
import { Node } from "three/webgpu";
import type { NodeBuilder } from "three/webgpu";
import { nodeObject } from "three/tsl";

/** One node in a rasterizer, another in the path tracer: `rayTraced(raster, traced)`. */
export class RayTracedNode extends Node {
  static get type(): string { return "RayTracedNode"; }

  readonly isRayTracedNode = true;
  /** What a rasterizer builds (three.js's own renderers). */
  raster: Node;
  /** What the path tracer builds. */
  traced: Node;

  constructor(raster: Node, traced: Node) {
    super();
    this.raster = raster;
    this.traced = traced;
  }

  /** The node of the two for the material being built. */
  taken(builder: NodeBuilder): Node {
    return (builder as unknown as { isRayTraced?: boolean }).isRayTraced === true ? this.traced : this.raster;
  }

  // (The type is the taken node's: the other is not asked, it may be of what this builder does not have.)
  getNodeType(builder: NodeBuilder): string { return this.taken(builder).getNodeType(builder); }

  // (three.js builds what `setup` returns, through the stages that follow: the other node is never visited.)
  setup(builder: NodeBuilder): Node { return this.taken(builder); }
}

/**
 * `raster` where a rasterizer draws the material (three.js's `WebGPURenderer`), `traced` where the path tracer
 * does (`PathTracedRenderer`). Both are needed, and of the same type: where one of them has nothing to add, a value
 * that changes nothing (`float(0)`, `positionLocal`).
 *
 * For what a ray's hit does not have (the scene's depth and colour, `screenUV`, `dFdx` / `fwidth`): the compiler
 * leaves a slot that reads one of them to the standard material and says so; around the node that reads it, this
 * gives the path tracer one it can build. It is also how a material is made cheaper where every bounce runs it.
 */
export function rayTraced(raster: Node<"float"> | number, traced: Node<"float"> | number): Node<"float">;
export function rayTraced<TNodeType>(raster: Node<TNodeType>, traced: Node<TNodeType>): Node<TNodeType>;
export function rayTraced(raster: unknown, traced: unknown): unknown {
  if (raster === undefined || raster === null || traced === undefined || traced === null) {
    throw new Error("rayTraced(raster, traced): both nodes are needed (where one has nothing to add, a value that changes nothing)");
  }
  return nodeObject(new RayTracedNode(nodeObject(raster) as Node, nodeObject(traced) as Node));
}
