// Shapes that rays meet and no camera draws, in numbers that a frame should not visit one by one as objects.
import * as THREE from "three/webgpu";

/** One shape of a `RayGroup`. Its geometry stays as it is for as long as the shape is there. */
export class RayShape {
  readonly geometry: THREE.BufferGeometry;
  /** From the geometry to the world. */
  readonly matrix: THREE.Matrix4;
  /** Whether rays meet it. All that they need of it is made ready before. */
  met = false;
  /** Its place in the ray scene, among those of the group. Another shape can have it later. */
  readonly id: number;
  /** @internal */ at: number;
  constructor(geometry: THREE.BufferGeometry, matrix: THREE.Matrix4, id: number, at: number) {
    this.geometry = geometry;
    this.matrix = matrix;
    this.id = id;
    this.at = at;
  }
}

/** Many shapes with one material, for rays alone: the coarse city around a camera, the crowns of its trees. The scene has one
 *  object for all, and a frame's work is in those that came, left or changed.
 *
 *  `layers` and `castShadow` of the group count as they do for a mesh. The material is opaque and does not move its
 *  vertices, and all geometries have the same attributes. Renderers without rays skip the group. */
export class RayGroup extends THREE.Object3D {
  readonly isRayGroup = true;
  /** In any order. */
  readonly shapes: readonly RayShape[] = [];
  /** What the material is looked up with. */
  readonly sample: THREE.Mesh;
  private readonly free: number[] = [];

  constructor(material: THREE.Material) {
    super();
    this.castShadow = true;
    this.matrixAutoUpdate = false;
    this.sample = new THREE.Mesh(undefined, material);
    this.sample.userData.threeRTTraced = "only";
  }

  get material() { return this.sample.material as THREE.Material; }

  /** Puts a shape into the scene. No ray meets it until `met` is set. */
  place(geometry: THREE.BufferGeometry, matrix: THREE.Matrix4): RayShape {
    const det = matrix.determinant(), shapes = this.shapes as RayShape[];
    if (!Number.isFinite(det) || det === 0) throw new RangeError("A shape of a RayGroup has no volume");
    const shape = new RayShape(geometry, matrix, this.free.pop() ?? shapes.length, shapes.length);
    shapes.push(shape);
    return shape;
  }

  /** Takes a shape out of the scene. The geometry is the caller's to dispose of. */
  withdraw(shape: RayShape) {
    const shapes = this.shapes as RayShape[], last = shapes[shapes.length - 1];
    if (shapes[shape.at] !== shape) return;
    shapes[last.at = shape.at] = last;
    shapes.length--;
    shape.at = -1;
    this.free.push(shape.id);
  }

  has(shape: RayShape) { return this.shapes[shape.at] === shape; }
}

export const isRayGroup = (o: THREE.Object3D): o is RayGroup => (o as RayGroup).isRayGroup === true;
