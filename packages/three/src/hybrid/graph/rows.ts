/// <reference types="@webgpu/types" />

// Keep nearby edits in one write. For ordered rows (especially motion),
// skip untouched gaps of at least 4 KiB rather than uploading the whole table.
const GAP_WORDS = 4096 / Float32Array.BYTES_PER_ELEMENT;

// A canceled frame keeps pending edits until the next upload.
export class Rows {
  readonly stride: number;
  private data: Float32Array<ArrayBuffer>;
  private dirty = Infinity;
  private end = 0;
  private readonly gaps: number[] = [];
  private count = 0;
  buffer?: GPUBuffer;
  /** Bytes after all rows that only the GPU writes. */
  tail = 0;
  private readonly sparse: boolean;
  constructor(stride: number, sparse = false) {
    this.sparse = sparse;
    this.stride = stride;
    this.data = new Float32Array(32 * stride);
  }
  // Keep the allocation and pending edits. The binding limit applies to
  // the slots referenced by this draw, even after a larger view was skipped.
  begin() { this.count = this.tail = 0; }
  // The row is already in the table. Include it in this draw's binding size.
  retain(slot: number) { this.count = Math.max(this.count, (slot + 1) * this.stride); }
  set(slot: number, row: Float32Array) {
    const start = slot * this.stride;
    const end = start + this.stride;
    if (end > this.data.length) {
      const bigger = new Float32Array(Math.max(this.data.length * 2, end));
      bigger.set(this.data);
      this.data = bigger;
    }
    this.count = Math.max(this.count, end);
    for (let j = 0; j < this.stride; j++) {
      if (this.data[start + j] === row[j]) continue;
      // Large property records often change by one uniform. WebGPU permits
      // word-aligned copies, so keep the unchanged prefix and suffix on GPU.
      const from = this.sparse ? start+j : start;
      let until = end;
      if (this.sparse) while (until > from+1 && this.data[until-1] === row[until-start-1]) until--;
      this.data.set(row, start);
      // Out-of-order edits may land in any earlier gap. Coalesce the prefix
      // conservatively, including dirty rows left by an abandoned gather.
      if (from < this.end) this.gaps.length = 0;
      else if (this.end && from - this.end >= GAP_WORDS) this.gaps.push(this.end, from);
      this.dirty = Math.min(this.dirty, from);
      this.end = Math.max(this.end, until);
      break;
    }
  }
  get bytes() { return this.count * 4; }
  /** The rows that fit before the tail, whether in use or not. */
  get capacity() { return this.data.length / this.stride; }
  get extent() { return this.tail ? this.data.byteLength + this.tail : this.bytes; }
  get changed() { return this.dirty < this.count; }
  upload(device: GPUDevice) {
    if (!this.buffer || this.buffer.size < this.extent) {
      this.buffer?.destroy();
      this.buffer = device.createBuffer({
        size: Math.min(this.data.byteLength + this.tail, device.limits.maxStorageBufferBindingSize),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.dirty = 0;
      this.end = Math.max(this.count, this.end);
      this.gaps.length = 0;
    }
    // A previously rejected view may have dirty rows above this device's
    // binding limit. If the buffer ever grows we upload its full contents.
    const end = Math.min(this.end, this.data.length, this.buffer.size / 4);
    let start = this.dirty, words = 0;
    for (let i = 0; start < end; i += 2) {
      const stop = Math.min(this.gaps[i] ?? end, end);
      device.queue.writeBuffer(this.buffer, start * 4, this.data, start, stop - start);
      words += stop - start;
      if (stop === end) break;
      start = this.gaps[i + 1];
    }
    this.gaps.length = 0;
    this.dirty = Infinity;
    this.end = 0;
    return words * 4;
  }
}
