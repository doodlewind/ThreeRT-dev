import type { BufferGeometry } from "three/webgpu";
import { isStreamed } from "../../streaming/geometry.ts";
import { hitRecords, type HitRecords } from "../tables/records.ts";

// Hit shaders address 16-byte records. A geometry can appear many times and
// in a different order each frame. Keep the live blocks in address order.
export type TriangleBlock = {
  geometry: BufferGeometry;
  offset: number;
  length: number;
  /** From which up to which triangle it has records, and how many the geometry has. */
  first: number;
  end: number;
  total: number;
  /** What the last frame drew of them. */
  low: number;
  high: number;
  frame: number;
  dirty: boolean;
  /** Where the buffer has its records, once they are there. A block that has moved is copied by the GPU. */
  at?: number;
  /** Compute owns this range. Never write it from the host. */
  deviceOnly?: boolean;
  /** Its records came once, from the drive to the GPU. They stay for as long as the geometry lives. */
  held?: boolean;
};

/** What is drawn of a geometry: a part of its index, or of its vertices without one. */
export type DrawRange = Readonly<BufferGeometry["drawRange"]>;
const from = (total: number, drawn?: DrawRange) => drawn ? Math.min(total, Math.max(0, Math.floor(drawn.start / 3))) : 0;
const upTo = (total: number, drawn?: DrawRange) =>
  drawn ? Math.max(from(total, drawn), Math.min(total, Math.ceil((drawn.start + drawn.count) / 3))) : total;

const isLive = (g: BufferGeometry) => isStreamed(g) && g.live;

/** Words that one write takes at most, unless a single block is larger. */
const BATCH = 1 << 20;
/** A table that needs more room has half as much again, or so many bytes more if that is less: while its records move, the
 *  old one is there too. */
const GROWTH = 32 << 20;
/** Records on their way down in the same buffer pass through one of so many bytes. */
const BOUNCE = 8 << 20;

export abstract class TriangleTable<T extends TriangleBlock> {
  // The records are encoded here on their way. There is no copy of the
  // table on the host: a city's is some hundred megabytes.
  private scratch = new Uint32Array(0);
  private readonly blocks: T[] = [];
  /** Those that came in this frame. They stand at the end until `layout` finds their places. */
  private readonly fresh: T[] = [];
  private end = 0;
  private active = 0;
  private used = 0;
  protected frame = 0;
  buffer?: GPUBuffer;
  // GPU-updated ranges must be written again after a host edit.
  uploaded = false;
  /** Bytes that the buffer has from the start. */
  reserve = 0;
  /** Which part of a streamed geometry's records this table has. */
  protected abstract readonly part: "normals" | "corners" | undefined;

  get bytes() { return this.end * 16; }

  begin() {
    this.frame++;
    this.active = this.used = 0;
  }

  /** Whether this frame has the block already, with the records of what is drawn. */
  protected has(block: T | undefined, drawn?: DrawRange) {
    if (block?.frame !== this.frame) return false;
    const low = from(block.total, drawn), high = upTo(block.total, drawn);
    if (low < block.first || high > block.end) return false;
    block.low = Math.min(block.low, low);
    block.high = Math.max(block.high, high);
    return true;
  }

  /** The block of a geometry with `total` triangles, with `stride` records for each and `rest` that belong to none. Rays only
   * meet what is drawn, and levels of detail often share one long index: a block has the triangles of `drawn`, and few more. */
  protected claim(cache: WeakMap<BufferGeometry, T>, geometry: BufferGeometry, total: number, stride = 1, drawn?: DrawRange, rest = 0) {
    let block = cache.get(geometry);
    if (this.has(block, drawn)) return block!;
    const held = isStreamed(geometry), now = block?.frame === this.frame;
    // The records of a streamed geometry come in one piece.
    let low = held ? 0 : from(total, drawn), high = held ? total : upTo(total, drawn);
    if (block && now) {
      // Someone else draws another part. From the next frame on one block has both.
      low = Math.min(low, block.low);
      high = Math.max(high, block.high);
    }
    const alive = !!block && (now || block.frame === this.frame - 1 || !!block.held) && block.total === total &&
      block.length === (block.end - block.first) * stride + rest;
    if (!block || !alive || low < block.first || high > block.end || 2 * (block.high - block.low) < block.end - block.first) {
      let first = low, end = high;
      if (block && alive && !now && low < block.end && high > block.first) {
        // A range that has grown or moved on will do so again. With room ahead that does not take new records in every frame.
        const room = (high - low) >> 1;
        if (low < block.first) first = Math.max(0, low - room);
        if (high > block.end) end = Math.min(total, high + room);
      }
      const length = (end - first) * stride + rest;
      // The geometry has another one from now on.
      if (block) block.held = false;
      block = { geometry, length, first, end, total, offset: this.end, dirty: true, held } as T;
      cache.set(geometry, block);
      this.fresh.push(block);
      this.end += length;
    }
    block.low = low;
    block.high = high;
    block.frame = this.frame;
    this.used++;
    this.active += block.length;
    return block;
  }

  /** Whether a block is still in the table, and stays for this frame. */
  keep(block: TriangleBlock) {
    if (block.frame === this.frame) return true;
    if (block.frame !== this.frame - 1 && !block.held) return false;
    block.frame = this.frame;
    this.used++;
    this.active += block.length;
    return true;
  }

  // Drop invisible geometry without shifting its neighbours. Compact only
  // under memory pressure, before the instance rows read their addresses.
  layout(limit: number) {
    const { fresh } = this, capacity = this.buffer?.size ?? limit;
    let idle = 0;
    if (this.used !== this.blocks.length + fresh.length) {
      idle = this.sweep(false);
      // A frame that was given up can leave some that nothing asks for any more.
      let keep = 0;
      for (const b of fresh) if (b.frame === this.frame) fresh[keep++] = b; else b.held = false;
      fresh.length = keep;
    }
    if (fresh.length) {
      const before = idle ? this.blocks.slice() : undefined;
      this.place(fresh);
      if (before && this.bytes > capacity) {
        // What is not in the scene can come from the drive again. That costs less than a larger table does.
        this.blocks.splice(0, Infinity, ...before);
        idle = this.sweep(true);
        this.place(fresh);
      }
      fresh.length = 0;
    }
    const active = this.active + idle;
    if (this.end === active) return;
    // Bound slack to one third of the table. Don't let holes force a
    // larger buffer or a raster fallback when the active records fit.
    const compact = (this.end > 1.5 * active && this.bytes > this.reserve) || this.bytes > limit ||
      (this.bytes > capacity && active * 16 <= capacity);
    if (!compact) return;
    this.end = 0;
    for (const b of this.blocks) {
      b.offset = this.end;
      this.end += b.length;
    }
  }

  /** Lets go of blocks that are not used, and with `all` of those that are only held. Gives the length of what is held still. */
  private sweep(all: boolean) {
    let keep = 0, idle = 0;
    for (const b of this.blocks) {
      if (b.frame !== this.frame) {
        if (b.held && (all || !isLive(b.geometry))) b.held = false;
        if (!b.held) continue;
        idle += b.length;
      }
      this.blocks[keep++] = b;
    }
    this.blocks.length = keep;
    const tail = this.blocks[keep - 1];
    this.end = tail ? tail.offset + tail.length : 0;
    return idle;
  }

  // Each newcomer takes the smallest gap between departed geometry that holds
  // it, or the end of the table. No surviving record moves.
  private place(fresh: T[]) {
    const starts: number[] = [], sizes: number[] = [];
    let cursor = 0;
    for (const b of this.blocks) {
      if (b.offset > cursor) { starts.push(cursor); sizes.push(b.offset - cursor); }
      cursor = b.offset + b.length;
    }
    for (const b of fresh) {
      let best = -1;
      for (let i = 0; i < sizes.length; i++) if (sizes[i] >= b.length && (best < 0 || sizes[i] < sizes[best])) best = i;
      if (best < 0) {
        b.offset = cursor;
        cursor += b.length;
      } else {
        b.offset = starts[best];
        starts[best] += b.length;
        sizes[best] -= b.length;
      }
      this.blocks.push(b);
    }
    this.end = cursor;
    this.blocks.sort((a, b) => a.offset - b.offset);
  }

  /** Writes the records of a block from word `at` of `data`. */
  protected abstract encode(block: T, data: Uint32Array, at: number, records?: HitRecords): void;

  /** A buffer that holds the table, with the records that are already on the GPU at their places. */
  private settle(device: GPUDevice) {
    const old = this.buffer, grow = !old || old.size < this.bytes;
    const here = (b: T) => b.at !== undefined && !b.dirty;
    const moved = !!old && this.blocks.some(b => here(b) && b.at !== b.offset);
    if (!grow && !moved) return old;
    let next = old;
    if (grow) {
      const size = old?.size ?? 0;
      // Leave room for new geometry without doubling a large city on
      // the first visibility change. The binding limit is still exact.
      const target = Math.max(this.bytes * (this.bytes > GROWTH * 8 ? 1 : 1.125), Math.min(size * 1.5, size + GROWTH), this.reserve);
      next = device.createBuffer({
        label: "ThreeRT hit table", size: Math.min(Math.ceil(target / 4096) * 4096, device.limits.maxStorageBufferBindingSize),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      });
    }
    if (old) {
      // In the same buffer the blocks only move down, each before the one above it, so none is written over unread.
      const between = grow ? undefined : device.createBuffer({
        label: "ThreeRT hit table on its way", size: BOUNCE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      });
      let encoder: GPUCommandEncoder | undefined;
      let from = 0, to = 0, length = 0;
      const copy = () => {
        if (!length || (between && from === to)) { length = 0; return; }
        encoder ??= device.createCommandEncoder({ label: "ThreeRT hit table" });
        if (!between) encoder.copyBufferToBuffer(old, from * 16, next!, to * 16, length * 16);
        else for (let at = 0; at < length * 16; at += BOUNCE) {
          const bytes = Math.min(BOUNCE, length * 16 - at);
          encoder.copyBufferToBuffer(old, from * 16 + at, between, 0, bytes);
          encoder.copyBufferToBuffer(between, 0, old, to * 16 + at, bytes);
        }
        length = 0;
      };
      for (const b of this.blocks) {
        if (!here(b)) continue;
        if (b.at !== from + length || b.offset !== to + length) {
          copy();
          from = b.at!;
          to = b.offset;
        }
        length += b.length;
      }
      copy();
      if (encoder) device.queue.submit([encoder.finish()]);
      between?.destroy();
      if (grow) old.destroy();
    }
    for (const b of this.blocks) if (here(b)) b.at = b.offset;
    return this.buffer = next!;
  }

  upload(device: GPUDevice) {
    this.uploaded = false;
    if (!this.bytes) return 0;
    // Without a `layout` they stay at the end.
    if (this.fresh.length) this.blocks.push(...this.fresh.splice(0));
    const buffer = this.settle(device), records = hitRecords(device);
    // Encode adjacent changes into one write.
    const run: T[] = [], streamed: T[] = [];
    let encoder: GPUCommandEncoder | undefined;
    let length = 0, bytes = 0;
    const flush = () => {
      if (!length) return;
      const words = length * 4, first = run[0].offset;
      if (this.scratch.length < words) this.scratch = new Uint32Array(Math.max(words, Math.min(BATCH, this.scratch.length * 2)));
      for (const b of run) this.encode(b, this.scratch, (b.offset - first) * 4, records);
      device.queue.writeBuffer(buffer, first * 16, this.scratch, 0, words);
      // A write that was refused is due again.
      for (const b of run) {
        b.dirty = false;
        b.at = b.offset;
      }
      bytes += words * 4;
      run.length = length = 0;
    };
    for (const b of this.blocks) {
      if (b.deviceOnly) {
        b.dirty = false;
        b.at = b.offset;
        continue;
      }
      if (!b.dirty) continue;
      if (b.held && isStreamed(b.geometry)) {
        // It stays due while its records are on their way.
        const from = b.geometry.ask();
        if (!from) continue;
        (encoder ??= device.createCommandEncoder({ label: "ThreeRT streamed records" }))
          .copyBufferToBuffer(from.buffer, from[this.part!], buffer, b.offset * 16, b.length * 16);
        streamed.push(b);
        continue;
      }
      if (run.length && (b.offset !== run[0].offset + length || (length + b.length) * 4 > BATCH)) flush();
      run.push(b);
      length += b.length;
    }
    flush();
    if (encoder) device.queue.submit([encoder.finish()]);
    for (const b of streamed) {
      b.dirty = false;
      b.at = b.offset;
      if (isStreamed(b.geometry)) b.geometry.take(this.part!);
    }
    this.uploaded = bytes > 0 || !!encoder;
    return bytes;
  }

  dispose() {
    for (const b of this.blocks) b.held = false;
    this.blocks.length = this.fresh.length = 0;
    this.buffer?.destroy();
    this.buffer = undefined;
    this.scratch = new Uint32Array(0);
    this.end = 0;
    this.frame++;
  }
}
