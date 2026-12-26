import type { BufferGeometry } from "three/webgpu";
import { hitRecords, type HitRecords } from "./records.ts";

// Hit shaders address 16-byte records. A geometry can appear many times and
// in a different order each frame. Keep the live blocks in address order.
export type TriangleBlock = {
  geometry: BufferGeometry;
  offset: number;
  length: number;
  frame: number;
  dirty: boolean;
  moved?: boolean;
  /** Compute owns this range. Never cover it with a merged host upload. */
  deviceOnly?: boolean;
};

export abstract class TriangleTable<T extends TriangleBlock> {
  private data = new Uint32Array(0);
  private readonly blocks: T[] = [];
  private end = 0;
  private active = 0;
  private used = 0;
  private added = 0;
  private retry = false;
  protected frame = 0;
  buffer?: GPUBuffer;
  // GPU-updated ranges must be written again after a merged host edit.
  uploaded = false;
  /** Bytes that the buffer has from the start. */
  reserve = 0;

  get bytes() { return this.end * 16; }

  begin() {
    this.frame++;
    this.active = this.used = this.added = 0;
  }

  protected claim(cache: WeakMap<BufferGeometry, T>, geometry: BufferGeometry, length: number) {
    let block = cache.get(geometry);
    if (block?.frame === this.frame) return block;
    if (!block || block.frame !== this.frame - 1 || block.length !== length) {
      block = { geometry, length, offset: this.end, dirty: true } as T;
      cache.set(geometry, block);
      this.blocks.push(block);
      this.added++;
      this.end += length;
    }
    block.frame = this.frame;
    this.used++;
    this.active += length;
    return block;
  }

  // Drop invisible geometry without shifting its neighbours. Compact only
  // under memory pressure, before the instance rows read their addresses.
  layout(limit: number) {
    if (this.used !== this.blocks.length) {
      let keep = 0;
      for (const b of this.blocks) if (b.frame === this.frame) this.blocks[keep++] = b;
      this.blocks.length = keep;
      const tail = this.blocks[keep - 1];
      this.end = tail ? tail.offset + tail.length : 0;
    }
    if (this.added && this.end !== this.active) {
      // Place newcomers in the gaps left by departing geometry. One
      // forward scan, with no movement of any surviving record.
      const kept = this.blocks.length - this.added;
      let i = 0, cursor = 0, reorder = false;
      for (let j = kept; j < this.blocks.length; j++) {
        const b = this.blocks[j];
        while (i < kept && cursor + b.length > this.blocks[i].offset) {
          const prev = this.blocks[i++];
          cursor = prev.offset + prev.length;
        }
        if (i < kept) reorder = true;
        b.offset = cursor;
        cursor += b.length;
      }
      const tail = this.blocks[kept - 1];
      this.end = Math.max(cursor, tail ? tail.offset + tail.length : 0);
      if (reorder) this.blocks.sort((a, b) => a.offset - b.offset);
    }
    this.added = 0;
    if (this.end === this.active) return;
    // Bound slack to one third of the table. Don't let holes force a
    // larger buffer or a raster fallback when the active records fit.
    const capacity = this.buffer?.size ?? limit;
    const compact = (this.end > 1.5 * this.active && this.bytes > this.reserve) || this.bytes > limit ||
      (this.bytes > capacity && this.active * 16 <= capacity);
    if (!compact) return;
    this.end = 0;
    for (const b of this.blocks) {
      if (b.offset !== this.end) {
        if (!b.dirty && !b.deviceOnly) this.data.copyWithin(this.end * 4, b.offset * 4, (b.offset + b.length) * 4);
        b.offset = this.end;
        b.moved = true;
      }
      this.end += b.length;
    }
  }

  protected abstract encode(block: T, data: Uint32Array, records?: HitRecords): void;

  upload(device: GPUDevice) {
    this.uploaded = false;
    if (!this.bytes) return 0;
    const full = this.retry || !this.buffer || this.buffer.size < this.bytes;
    this.retry = true;
    if (!this.buffer || this.buffer.size < this.bytes) {
      // Leave room for new geometry without doubling a large city on
      // the first visibility change. The binding limit is still exact.
      const target = Math.max(this.bytes * 1.125, this.data.byteLength * 1.5, this.reserve);
      const capacity = Math.min(Math.ceil(target / 4096) * 4096,
        device.limits.maxStorageBufferBindingSize);
      this.buffer?.destroy();
      this.buffer = device.createBuffer({
        size: capacity, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
    }
    const buffer = this.buffer;
    if (this.data.byteLength < buffer.size) {
      const larger = new Uint32Array(buffer.size / 4);
      larger.set(this.data);
      this.data = larger;
    }
    // A canceled draw never consumes dirty data. Combine adjacent changes,
    // leaving clean ranges of at least 4 KiB out of the upload.
    let start = -1, end = 0, bytes = 0;
    const flush = () => {
      if (start < 0) return;
      device.queue.writeBuffer(buffer, start * 16, this.data, start * 4, (end - start) * 4);
      bytes += (end - start) * 16;
      start = -1;
    };
    const records = hitRecords(device);
    for (const b of this.blocks) {
      if (b.deviceOnly) {
        flush();
        b.dirty = b.moved = false;
        continue;
      }
      if (b.dirty) {
        this.encode(b, this.data, records);
        b.dirty = false;
      } else if (!full && !b.moved) continue;
      b.moved = false;
      if (b.offset - end >= 256) flush();
      if (start < 0) start = b.offset;
      end = b.offset + b.length;
    }
    flush();
    this.retry = false;
    this.uploaded = bytes > 0;
    return bytes;
  }

  dispose() {
    this.blocks.length = 0;
    this.buffer?.destroy();
    this.buffer = undefined;
    this.data = new Uint32Array(0);
    this.end = 0;
    this.frame++;
  }
}
