// What a vertex hands to its fragments, without what they can work out themselves. A view of visible triangles
// (view/draws/visible.ts) has more triangles than pixels in places, and a GPU sets up every value for every triangle. Three
// r188 passes the position three times and the normal twice. The fragments below need the position in view space, the
// normal and the texture coordinates: 8.6 instead of 10 ms for a street at 720x405 on an Adreno 740.
import * as T from "three/webgpu";
import {
  cameraViewMatrix, normalViewGeometry, normalWorldGeometry, positionPrevious, positionView, positionViewDirection,
  renderGroup, uniform, velocity, vec3, vec4,
} from "three/tsl";
import type { Builder } from "../../../three-compat.ts";

type Matrix = T.Node<"mat4">;
/** The fields of Three's VelocityNode, which are missing in its declarations. */
type Velocity = T.Node<"vec2"> & {
  currentProjectionMatrix: Matrix;
  previousProjectionMatrix: Matrix & { value: T.Matrix4 };
  previousCameraViewMatrix: Matrix & { value: T.Matrix4 };
  previousModelWorldMatrix: Matrix & { value: T.Matrix4 };
  setup(builder: T.NodeBuilder): T.Node;
  update(frame: T.NodeFrame): void;
};
const source = velocity as unknown as Velocity;
type Drawn = T.Mesh & { isBatchedMesh?: boolean; isInstancedMesh?: boolean; isSkinnedMesh?: boolean; count?: number };

/** Whether the vertices of a draw only move with their object. */
function rigid({ object, material }: Builder) {
  const o = object as Drawn, m = material as T.NodeMaterial & { displacementMap?: unknown; geometryNode?: unknown };
  return !o.isSkinnedMesh && !o.isInstancedMesh && !o.isBatchedMesh && !((o.count ?? 1) > 1) &&
    !o.geometry.morphAttributes.position && !m.positionNode && !m.geometryNode && !m.displacementMap;
}

const IDENTITY = new T.Matrix4();

/** Three's velocity, from the position in view space. */
class LeanVelocity extends T.Node<"vec2"> {
  static get type() { return "LeanVelocity"; }
  /** From this frame's view to the clip space of the frame before. */
  private readonly before = uniform(new T.Matrix4()).setGroup(renderGroup);
  /** What the object moved since, within this frame's view. It stays the same for everything that stands still. */
  private readonly moved = uniform(new T.Matrix4());
  private frame = -1;
  private camera?: T.Camera;

  constructor() {
    super("vec2");
    this.updateType = T.NodeUpdateType.OBJECT;
  }

  override update(frame: T.NodeFrame): undefined {
    source.update(frame);
    const object = frame.object!, camera = frame.camera!, { previousModelWorldMatrix: { value: old } } = source;
    if (this.frame !== frame.frameId || this.camera !== camera) {
      this.frame = frame.frameId;
      this.camera = camera;
      this.before.value.multiplyMatrices(source.previousCameraViewMatrix.value, camera.matrixWorld)
        .premultiply(source.previousProjectionMatrix.value);
    }
    if (old.equals(object.matrixWorld)) this.moved.value.copy(IDENTITY);
    else {
      this.moved.value.copy(object.matrixWorld).invert().premultiply(old)
        .premultiply(camera.matrixWorldInverse).multiply(camera.matrixWorld);
    }
  }

  override setup(builder: T.NodeBuilder) {
    const b = builder as unknown as Builder, place = vec4(positionView, 1);
    const now = source.currentProjectionMatrix.mul(place) as T.Node<"vec4">;
    const then = (rigid(b) ? this.before.mul(this.moved.mul(place)) :
      source.previousProjectionMatrix.mul(source.previousCameraViewMatrix.mul(source.previousModelWorldMatrix)).mul(positionPrevious)
        .toVarying()) as T.Node<"vec4">;
    return now.xy.div(now.w).sub(then.xy.div(then.w));
  }
}

const motion = new LeanVelocity();
const direction = positionView.negate().normalize().toVar();
const normal = (vec4(normalViewGeometry, 0) as T.Node<"vec4">).mul(cameraViewMatrix).xyz.normalize().toVar();

/** A sprite places its vertices in a way of its own, and a vertex node any way it likes. */
function plain({ object, material }: Builder) {
  return !!(object as T.Mesh).isMesh && !(material as T.NodeMaterial).vertexNode;
}

/** Replacements for nodes of Three with the same value. */
export const leanVaryings: ReadonlyMap<T.Node, (builder: Builder) => T.Node> = new Map<T.Node, (builder: Builder) => T.Node>([
  [positionViewDirection, b => plain(b) && !(b.camera as T.OrthographicCamera).isOrthographicCamera ? direction : positionViewDirection],
  [normalWorldGeometry, b => plain(b) && !(b as unknown as { isFlatShading(): boolean }).isFlatShading() ? normal : normalWorldGeometry],
  [velocity as unknown as T.Node, b => (plain(b) ? motion : velocity) as unknown as T.Node],
]);
