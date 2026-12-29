// A mesh for rays whose triangles never were in a JavaScript array.
import * as THREE from "three/webgpu";

/** Hit records (hybrid/tables/normals.ts and surface.ts) in a buffer that they are to be copied from: where those of the
 *  corner normals and those of colour and uv begin, in bytes. */
export type StreamedRecords = { buffer: GPUBuffer; normals: number; corners: number };

/** `ShapeStream` makes these where the host streams directly. The buffers of its positions and indices are filled by the
 *  GPU, and go once the ray scene is built from them, unless it was loaded with `keep`. Its attributes only have their size. It is for meshes that rays alone meet (`userData.threeRTTraced`, or a
 *  layer that no camera draws), with a material that takes vertex colours and uv: nothing else has them.
 *
 *  The hybrid renderer copies the records into its tables once and keeps them there until `dispose`, also while the mesh
 *  is out of the scene. */
export class StreamedGeometry extends THREE.BufferGeometry {
  readonly isStreamedGeometry = true;
  /** Until the tables have them. */
  records?: StreamedRecords;
  /** False from `dispose` on: the tables let go of it. */
  live = true;
  private taken = 0;
  private asked = false;
  /** Which of the two is to come once more. */
  private wanted = { records: false, buffers: false };
  private buffers: GPUBuffer[];
  private readonly gone: GPUBuffer[] = [];
  private readonly kept: boolean;
  private readonly again: (to: StreamedGeometry) => void;

  /** `again` reads it once more: a renderer that is set up anew has new tables and a new ray scene. */
  constructor(position: THREE.BufferAttribute, index: THREE.BufferAttribute, buffers: GPUBuffer[], again: (to: StreamedGeometry) => void, kept = false) {
    super();
    this.buffers = buffers;
    this.again = again;
    this.kept = kept;
    this.setAttribute("position", position);
    this.setAttribute("color", sized(new Float32Array(3), 3, position.count));
    this.setAttribute("uv", sized(new Float32Array(2), 2, position.count));
    this.setIndex(index);
  }

  /** The records for a table, or undefined while they are on their way. */
  ask(): StreamedRecords | undefined {
    if (!this.records) this.want("records");
    return this.records;
  }
  /** Whether its positions and indices are on the GPU, or on their way there in a command that the queue has. */
  solid(): boolean {
    if (!this.buffers.length) this.want("buffers");
    return this.buffers.length > 0;
  }
  /** The ray scene has been built from its positions and indices. It does not read them again while it has the mesh. */
  built() {
    if (this.kept || !this.live) return;
    for (const b of this.buffers) b.destroy();
    // The scene tells meshes apart by the numbers of their buffers, which go to others once these are collected.
    this.gone.push(...this.buffers);
    this.buffers = [];
  }
  private want(what: "records" | "buffers") {
    if (!this.live) return;
    this.wanted[what] = true;
    if (!this.asked) { this.asked = true; this.again(this); }
  }

  arrive(records: StreamedRecords) {
    if (!this.live) { records.buffer.destroy(); return; }
    this.wanted.records = false;
    this.taken = 0;
    this.records = records;
  }
  /** It has been read once more, or could not be. `fill` gives new buffers for its attributes. Says whether the records
   *  were taken: if not, nothing needs them. */
  returned(records: StreamedRecords | undefined, fill: () => GPUBuffer[]) {
    const { records: missing, buffers } = this.wanted;
    this.asked = false;
    if (!records || !this.live) return false;
    if (buffers) { this.wanted.buffers = false; this.buffers = fill(); }
    if (missing) this.arrive(records);
    return missing;
  }
  /** A table has copied its part, in a command that the queue has. With both parts gone the buffer is of no more use. */
  take(part: "normals" | "corners") {
    this.taken |= part === "normals" ? 1 : 2;
    if (this.taken !== 3) return;
    this.records?.buffer.destroy();
    this.records = undefined;
  }

  override dispose() {
    super.dispose();
    if (!this.live) return;
    this.live = false;
    this.records?.buffer.destroy();
    this.records = undefined;
    for (const b of this.buffers) b.destroy();
    this.buffers = [];
  }
}

/** An attribute of `count` vertices with an array that is shorter: the values are not in script. */
export function sized(array: THREE.TypedArray, itemSize: number, count: number) {
  const a = new THREE.BufferAttribute(array, itemSize);
  (a as { count: number }).count = count;
  return a;
}

export const isStreamed = (g: THREE.BufferGeometry): g is StreamedGeometry => (g as StreamedGeometry).isStreamedGeometry === true;
