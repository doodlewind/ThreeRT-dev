import * as T from "three/webgpu";
import { ivec2, screenCoordinate, textureLoad, vec4 } from "three/tsl";

// How far the seed lies behind what the G-buffer drew. The camera's draw computes the same positions in a program of its
// own, which may round them another way. In a standard buffer with a near plane at 0.1 m this is a millimetre at 10 m.
const slack = 1e-6;

/** The depth that the G-buffer has found, drawn first into the camera's own target. What lies behind another surface is
 * then rejected before its material runs. The target keeps its format, and what only the camera draws is tested as ever. */
export class DepthSeed {
  readonly mesh: T.Mesh;
  private readonly material = new T.NodeMaterial();

  constructor(depth: T.DepthTexture, reversed: boolean) {
    const m = this.material, geometry = new T.BufferGeometry();
    // One triangle over the whole picture.
    geometry.setAttribute("position", new T.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
    m.name = "ThreeRT depth seed";
    m.vertexNode = vec4(T.TSL.positionGeometry.xy, 0, 1);
    m.fragmentNode = vec4(0);
    const found = textureLoad(depth, ivec2(screenCoordinate)).x;
    m.depthNode = (reversed ? found.sub(slack) : found.add(slack)).clamp(0, 1);
    m.depthFunc = T.AlwaysDepth;
    m.colorWrite = m.fog = m.lights = false;
    m.side = T.DoubleSide;
    this.mesh = new T.Mesh(geometry, m);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = -Infinity;
  }

  dispose() {
    this.material.dispose();
    this.mesh.geometry.dispose();
  }
}
