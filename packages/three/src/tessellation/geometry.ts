/// <reference types="@webgpu/types" />
// The triangles that the GPU makes of a cell. To three.js this is an ordinary indexed geometry, and to the ray tracer one
// whose records are ready: the camera and the rays meet the same triangles.
import * as THREE from "three/webgpu";
import { geometryManagers, nativeBackend } from "../three-compat.ts";
import { sized, StreamedGeometry } from "../streaming/geometry.ts";
import { FIXED, type Column } from "./topology.ts";
import { RECORD_BYTES } from "./kernels.ts";

/** Numbers of a vertex that leave with it, apart from its position. */
export const width = (stride: number) => stride - 4;
export const columnAt = (c: Column) => c.offset - FIXED + 3;

export class TessellatedGeometry extends StreamedGeometry {
  readonly isTessellatedGeometry = true;
  /** The history of the light at the surface goes on while its triangles change. */
  readonly surface: object;
  readonly capacity: number;
  readonly vertices: number;
  readonly positions: GPUBuffer;
  readonly values: GPUBuffer;
  readonly indices: GPUBuffer;
  readonly hits: GPUBuffer;
  readonly bytes: number;
  private readonly renderer: THREE.WebGPURenderer;

  constructor(renderer: THREE.WebGPURenderer, surface: object, capacity: number, vertices: number, stride: number, columns: Column[], sphere: THREE.Sphere) {
    const backend = nativeBackend(renderer) as unknown as { device: GPUDevice; get(a: object): { buffer?: GPUBuffer } }, { device } = backend;
    const make = (label: string, size: number, usage: number) => device.createBuffer({
      label: "ThreeRT tessellation " + label, size, usage: usage | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const positions = make("positions", vertices * 12, GPUBufferUsage.VERTEX), indices = make("indices", capacity * 12, GPUBufferUsage.INDEX);
    const values = make("values", vertices * width(stride) * 4, GPUBufferUsage.VERTEX), hits = make("records", capacity * RECORD_BYTES, 0);
    const position = sized(new Float32Array(3), 3, vertices), index = sized(new Uint32Array(1), 1, capacity * 3);
    super(position, index, [], () => {}, true);
    this.deleteAttribute("color");
    this.deleteAttribute("uv");
    const shared = new THREE.InterleavedBuffer(new Float32Array(width(stride)), width(stride));
    (shared as { count: number }).count = vertices;
    this.setAttribute("normal", new THREE.InterleavedBufferAttribute(shared, 3, 0));
    for (const c of columns) this.setAttribute(c.name, new THREE.InterleavedBufferAttribute(shared, c.size, columnAt(c)));
    // three.js creates a buffer only for an attribute that has none.
    backend.get(position).buffer = positions;
    backend.get(index).buffer = indices;
    backend.get(shared).buffer = values;
    this.renderer = renderer;
    this.surface = surface;
    this.capacity = capacity;
    this.vertices = vertices;
    this.positions = positions;
    this.values = values;
    this.indices = indices;
    this.hits = hits;
    this.bytes = positions.size + values.size + indices.size + hits.size;
    // A range of its own keeps it from pipelines that read the triangles on the CPU to make clusters (`MeshletDrawingPipeline`).
    this.setDrawRange(0, capacity * 3);
    this.boundingSphere = sphere.clone();
    this.boundingBox = sphere.getBoundingBox(new THREE.Box3());
  }

  /** The GPU has made other triangles, or will have by the time that anyone reads them. */
  changed() {
    const { _attributes } = geometryManagers(this.renderer);
    for (const a of [this.getAttribute("position") as THREE.BufferAttribute, this.index!]) {
      a.version++;
      // Its array has nothing to send.
      const sent = _attributes.has(a) ? _attributes.get(a) : undefined;
      if (sent?.version !== undefined) sent.version = a.version;
    }
  }

  override ask() { return this.live ? { buffer: this.hits, normals: 0, corners: this.capacity * 16 } : undefined; }
  override solid() { return this.live; }
  override built() {}
  override take() {}
  override dispose() {
    const { live } = this;
    super.dispose();
    if (live) for (const b of [this.positions, this.values, this.indices, this.hits]) b.destroy();
  }
}
