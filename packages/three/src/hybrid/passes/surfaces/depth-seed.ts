import * as T from "three/webgpu";
import { ivec2, screenCoordinate, textureLoad, vec4 } from "three/tsl";
import { callsBack } from "../../scene/callbacks.ts";

// Both passes compute the same positions, see `invariant` in their contexts. The G-buffer stores them as floats and the
// target may round them to 24 bits.
const rounding = 2 ** -23;

/** The depth of the G-buffer, drawn first into the camera's own target. What lies behind another surface is then rejected
 * before its material runs. The target keeps its format, and what only the camera draws is tested as ever. */
export class DepthSeed {
  readonly mesh: T.Mesh;
  private readonly material = new T.NodeMaterial();
  private readonly depth = textureLoad(new T.DepthTexture(1, 1, T.FloatType), ivec2(screenCoordinate));
  private alike = true;

  constructor(reversed: boolean) {
    const m = this.material, geometry = new T.BufferGeometry(), found = this.depth.x;
    // One triangle over the whole picture.
    geometry.setAttribute("position", new T.Float32BufferAttribute([-1, 3, 0, -1, -1, 0, 3, -1, 0], 3));
    m.name = "ThreeRT depth seed";
    m.vertexNode = vec4(T.TSL.positionGeometry.xy, 0, 1);
    m.fragmentNode = vec4(0);
    m.depthNode = (reversed ? found.sub(rounding) : found.add(rounding)).clamp(0, 1);
    m.colorWrite = m.fog = m.lights = false;
    m.side = T.DoubleSide;
    this.mesh = new T.Mesh(geometry, m);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = -Infinity;
  }

  /** Before the G-buffer is drawn. */
  begin(scene: T.Scene) {
    this.alike = !callsBack(scene);
  }

  /** For everything in the picture. `discards` tells whether the camera leaves out pixels that the G-buffer has. */
  add(object: T.Object3D, material: T.Material, receives: boolean, discards: (material: T.Material) => boolean) {
    this.alike &&= receives ? drawsAlike(object, material) && !discards(material) : !material.stencilWrite;
  }

  /** Nothing if the camera leaves out or moves a surface that the G-buffer has. All that is behind it would be missing.
   * A compile prepares it anyway. */
  of(depth: T.DepthTexture, prepare = false): T.Mesh | undefined {
    if (!this.alike && !prepare) return;
    this.depth.value = depth;
    return this.mesh;
  }

  dispose() {
    this.material.dispose();
    this.mesh.geometry.dispose();
  }
}

/** Whether the camera draws a surface at the pixels and the depth that the G-buffer has for it. Render callbacks are
 * only for the camera and can change anything. An offset away from the camera is the only one that matters. */
export function drawsAlike(object: T.Object3D, m: T.Material) {
  return !callsBack(object) && m.onBeforeRender === T.Material.prototype.onBeforeRender && m.colorWrite && !m.stencilWrite &&
    (m.blending === T.NormalBlending || m.blending === T.NoBlending) &&
    (!m.depthTest || m.depthFunc === T.LessEqualDepth || m.depthFunc === T.LessDepth || m.depthFunc === T.AlwaysDepth) &&
    !(m.polygonOffset && (m.polygonOffsetFactor > 0 || m.polygonOffsetUnits > 0));
}
