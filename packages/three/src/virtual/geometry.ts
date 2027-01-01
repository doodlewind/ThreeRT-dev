// A mesh whose triangles are streamed. To three.js, to the ray scene and to application code it is a small ordinary
// BufferGeometry, the coarse cut it was baked with. The virtual pipeline draws it from the pool instead.
import * as THREE from "three/webgpu";
import type { MeshData, MeshRecord } from "./format.ts";
import type { Range, VirtualPool } from "./pool.ts";

/** The clusters of a mesh that are on the GPU, in the terms of three.js r188's meshlet pipeline. */
export type Resident = {
  virtual: true;
  /** Steps of the file that are loaded. */
  steps: number;
  /** The error in metres of the finest triangles loaded. */
  error: number;
  /** Where its vertices are. */
  vertices: Range[];
  clusterBase: number;
  triangleBase: number;
  chunkArray: Float32Array;
  /** The error of each cluster in the file. In `chunkArray` it is 0 for the finest ones loaded. */
  errors: Float32Array;
  chunkCount: number;
  lodOffsetValues: THREE.Vector4[];
  lodCount: number;
  hierarchy: true;
  maxChunks: number;
  instancedAttributes: { name: string; itemSize: number }[];
  attributeLayout: Map<string, { offset: number; itemSize: number }>;
  layoutKey: string;
  geometry: VirtualGeometry;
  /** Has its vertices and triangles. */
  pool?: VirtualPool;
  /** What its errors count for. */
  errorScale?: number;
  boundingSphere: THREE.Sphere;
  boundingBox: THREE.Box3;
};

/** Attributes with a value for each instance (`InstancedBufferAttribute`) are set before the geometry is first drawn. */
export class VirtualGeometry extends THREE.BufferGeometry {
  readonly isVirtualGeometry = true;
  readonly record: MeshRecord;
  /** What is drawn. Undefined until the first step has arrived. */
  resident?: Resident;

  /** `proxy` is the cut that rays meet. Its attributes carry the names the material reads, and `color`. */
  constructor(record: MeshRecord, proxy: MeshData & { color?: Float32Array }) {
    super();
    this.name = record.name;
    this.record = record;
    this.setAttribute("position", new THREE.BufferAttribute(proxy.position, 3));
    this.setAttribute("normal", new THREE.BufferAttribute(proxy.normal, 3));
    if (proxy.color) this.setAttribute("color", new THREE.BufferAttribute(proxy.color, 3));
    if (proxy.uv) this.setAttribute("uv", new THREE.BufferAttribute(proxy.uv, 2));
    if (proxy.surf) this.setAttribute("surf", new THREE.BufferAttribute(proxy.surf, 4, true));
    if (proxy.paint) this.setAttribute("paint", new THREE.BufferAttribute(proxy.paint, 4, true));
    const count = proxy.position.length / 3;
    this.setIndex(new THREE.BufferAttribute(count < 65536 ? Uint16Array.from(proxy.index) : proxy.index, 1));
    this.boundingSphere = new THREE.Sphere(new THREE.Vector3(...record.center), record.radius);
    const half = new THREE.Vector3(...record.size).multiplyScalar(0.5), center = new THREE.Vector3(...record.center);
    this.boundingBox = new THREE.Box3(center.clone().sub(half), center.clone().add(half));
  }
}

export const isVirtual = (g: THREE.BufferGeometry): g is VirtualGeometry => (g as VirtualGeometry).isVirtualGeometry === true;
