// The JS/native boundary transmits only changes. A slot survives reordering,
// and its number also addresses the surface table in the hit shader.
export const RAY_STRIDE = 21;
export const RAY_REBOUND = 1 << 30;
const REMOVE = 0x8000_0000;
const DEFORMING = 1 << 29;
const POSED = 1 << 28;
/** `skin`: it bends, and its triangles stay beside each other. Its tree is built again less often. */
export type Deforming = boolean | "skin";
type BuildResult = readonly [commands: number, refits: number, live: number, qualityRebuilds: number, retainedUpdates: number];
const MAX = 1 << 20;

// Ownership is established after a successful build. A batch visit covers
// all of its live slots without writing a stamp for each copy.
interface BoundBatch {
  id: number;
  live: number;
  highest: number;
  frame: number;
  individual: number;
  valid: boolean;
  stale: boolean;
}

function sameWords(a: Uint32Array, b: Uint32Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class RayUpdates {
  private readonly batches = new WeakMap<Int32Array, BoundBatch>();
  private readonly owners: (BoundBatch | undefined)[] = [];
  private readonly moving: BoundBatch[] = [];
  /** Slots of retained groups whose copies are gone in this frame. */
  private readonly left = new Set<number>();
  private batchIds = new Uint32Array(16);
  private readonly slots = new Map<number, number>();
  /** The key of each slot that has one. (A key can be negative.) A frame that lost something looks through it. */
  private readonly keys: (number | undefined)[] = [];
  private readonly free: number[] = [];
  // New keys are provisional until the native scene accepts this build.
  private readonly added: number[] = [];
  private committedHigh = 0;
  private previous = new Uint32Array(32 * RAY_STRIDE);
  private seen = new Uint32Array(32);
  private words = new Uint32Array(32 * RAY_STRIDE);
  private floats = new Float32Array(this.words.buffer);
  // Additional ranges are present only for changed grouped, clipped or
  // alpha-tested meshes. A triple is (first element, element count, flags).
  private readonly layouts = new Map<number, Uint32Array>();
  private readonly changed = new Map<number, Uint32Array>();
  private sectionScratch = new Uint32Array(0);
  private count = 0;
  private high = 0;
  private frame = 0;
  private visited = 0;
  version = 0;
  changes = 0;
  refits = 0;
  qualityRebuilds = 0;
  live = 0;

  abort() {
    // Rewind both allocation sources in reverse order, including slots
    // recycled from a previous build. Existing keys never moved.
    for (let i = this.added.length - 1; i >= 0; i--) {
      const key = this.added[i];
      const slot = this.slots.get(key)!;
      this.slots.delete(key);
      this.keys[slot] = undefined;
      if (slot < this.committedHigh) this.free.push(slot);
    }
    this.high = this.committedHigh;
    this.added.length = 0;
    this.count = this.visited = this.moving.length = 0;
    this.changed.clear();
    this.left.clear();
  }

  begin() {
    if (this.added.length) this.abort();
    this.count = this.visited = this.moving.length = 0;
    this.changed.clear();
    this.left.clear();
    if (++this.frame === 0xffff_ffff) {
      this.seen.fill(0);
      for (const owner of this.owners) if (owner) owner.frame = owner.individual = 0;
      this.frame = 1;
    }
  }

  /** How many more there can be before the next build. What goes in this frame keeps its slots until then. */
  get room() { return MAX - this.high + this.free.length; }

  // Called only after native validation of the slot mapping. Do not keep
  // the source array alive after the owning mesh leaves the scene.
  bindBatch(id: number, slots: Int32Array, count: number): boolean {
    if (count > slots.length) return false;
    const group: BoundBatch = { id, live: 0, highest: -1, frame: 0, individual: 0, valid: true, stale: false };
    for (let i = 0; i < count; i++) {
      const slot = slots[i];
      if (slot === -1) continue;
      if (!this.previous[slot * RAY_STRIDE + 1]) return false;
      const prior = this.owners[slot];
      if (prior) {
        prior.valid = false;
        group.stale ||= prior.stale;
      }
      this.owners[slot] = group;
      group.live++;
      if (slot > group.highest) group.highest = slot;
    }
    this.batches.set(slots, group);
    return group.valid;
  }

  /** The same when only these copies have come or gone. Those that `leave` are not in the group any more. */
  rebindBatch(id: number, slots: Int32Array, copies: readonly number[]): boolean {
    const group = this.batches.get(slots);
    if (!group?.valid || group.id !== id) return false;
    for (const copy of copies) {
      const slot = slots[copy];
      if (slot === -1 || this.owners[slot] === group) continue;
      if (this.owners[slot] || !this.previous[slot * RAY_STRIDE + 1]) return false;
      this.owners[slot] = group;
      group.live++;
      if (slot > group.highest) group.highest = slot;
    }
    return true;
  }

  /** Whether nothing but the batch itself has touched its slots since they were bound. */
  holds(id: number, slots: Int32Array) {
    const group = this.batches.get(slots);
    return !!group?.valid && group.id === id;
  }

  /** The copy at `slot` is gone, and the others of its retained batch are not. */
  leave(slot: number) {
    if (this.owners[slot]?.frame !== this.frame || this.left.has(slot)) throw new Error("Not a copy of a retained batch");
    this.left.add(slot);
    this.visited--;
  }

  retainBatch(id: number, slots: Int32Array, moved: boolean): number | undefined {
    const group = this.batches.get(slots);
    if (!group?.valid || group.id !== id) return;
    if (group.frame === this.frame || group.individual === this.frame) throw new Error("Duplicate ray instance");
    group.frame = this.frame;
    this.visited += group.live;
    if (moved) {
      if (this.moving.length === this.batchIds.length) {
        const ids = new Uint32Array(this.batchIds.length * 2);
        ids.set(this.batchIds);
        this.batchIds = ids;
      }
      this.batchIds[this.moving.length] = id;
      this.moving.push(group);
    }
    return group.highest;
  }

  private visit(slot: number) {
    const owner = this.owners[slot];
    if (this.seen[slot] === this.frame || owner?.frame === this.frame) throw new Error("Duplicate ray instance");
    if (owner) owner.individual = this.frame;
    this.seen[slot] = this.frame;
    this.visited++;
  }

  // Only a slot from the last successful build may be carried forward.
  // Membership still matters when a different object leaves the scene.
  retain(slot: number) {
    if (!this.previous[slot * RAY_STRIDE + 1]) throw new Error("Uncommitted ray instance");
    this.visit(slot);
  }

  // Runs are contiguous in the source mesh, not necessarily in the TLAS.
  // Keep the same membership and duplicate checks as individual visits.
  // The highest visited slot also bounds the unchanged surface rows.
  retainRange(slots: Int32Array, start: number, end: number) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > slots.length)
      throw new RangeError("Invalid ray instance range");
    const prev = this.previous;
    let highest = -1;
    for (let i = start; i < end; i++) {
      const slot = slots[i];
      if (!prev[slot * RAY_STRIDE + 1]) throw new Error("Uncommitted ray instance");
      this.visit(slot);
      if (slot > highest) highest = slot;
    }
    return highest;
  }

  private reserve() {
    if (this.count === this.words.length) {
      const words = new Uint32Array(this.words.length * 2);
      words.set(this.words);
      this.words = words;
      this.floats = new Float32Array(words.buffer);
    }
  }

  add(key: number, position: number, vertices: number, positionVersion: number,
      index: number, indices: number, indexSize: number, indexVersion: number,
      mask: number, world: ArrayLike<number>, sections?: Uint32Array, deforming: Deforming = false): number {
    return this.append(key, position, vertices, positionVersion, index, indices, indexSize, indexVersion,
      mask, world, undefined, sections, deforming);
  }

  /** Fast path when the caller already has a row-major 3×4 transform in `world3x4[offset..offset+12]`. */
  addRowMajor(key: number, position: number, vertices: number, positionVersion: number,
      index: number, indices: number, indexSize: number, indexVersion: number,
      mask: number, world3x4: Float32Array, offset: number, sections?: Uint32Array, deforming: Deforming = false): number {
    return this.append(key, position, vertices, positionVersion, index, indices, indexSize, indexVersion,
      mask, world3x4, offset, sections, deforming);
  }

  // Both matrix layouts must share slot allocation, section diffs and transaction handling.
  private append(key: number, position: number, vertices: number, positionVersion: number,
      index: number, indices: number, indexSize: number, indexVersion: number,
      mask: number, world: ArrayLike<number>, rowOffset: number | undefined,
      sections: Uint32Array | undefined, deforming: Deforming): number {
    let slot = this.slots.get(key);
    if (slot === undefined) {
      if (this.high >= MAX && !this.free.length) throw new RangeError("Ray scene too large");
      slot = this.free.pop() ?? this.high++;
      this.slots.set(key, slot);
      this.keys[slot] = key;
      this.added.push(key);
      if (slot === this.seen.length) {
        const prior = new Uint32Array(this.previous.length * 2);
        prior.set(this.previous);
        this.previous = prior;
        const seen = new Uint32Array(this.seen.length * 2);
        seen.set(this.seen);
        this.seen = seen;
      }
    }
    this.visit(slot);

    this.reserve();
    const i = this.count, w = this.words;
    w[i] = deforming ? slot | DEFORMING | (deforming === "skin" ? POSED : 0) : slot;
    w[i + 1] = position; w[i + 2] = vertices; w[i + 3] = positionVersion;
    w[i + 4] = index; w[i + 5] = indices; w[i + 6] = indexSize; w[i + 7] = indexVersion;
    w[i + 8] = mask;
    if (rowOffset === undefined) {
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 4; col++) this.floats[i + 9 + row * 4 + col] = world[col * 4 + row];
      }
    } else {
      for (let k = 0; k < 12; k++) this.floats[i + 9 + k] = world[rowOffset + k];
    }
    const base = slot * RAY_STRIDE;
    const layout = sections?.length ? sections : undefined;
    const old = this.layouts.size ? this.layouts.get(slot) : undefined;
    // A direct move left the JS transform shadow behind. Force a refresh
    // on fallback even if the new transform equals that old shadow.
    let dirty = this.owners[slot]?.stale === true || this.previous[base] !== w[i] ||
      old !== layout && (!old || !layout || !sameWords(old, layout));
    for (let j = 1; !dirty && j < RAY_STRIDE; j++) dirty = this.previous[base + j] !== w[i + j];
    if (dirty) {
      if (layout) {
        if (layout.length % 3) throw new Error("Expected complete ray sections");
        this.changed.set(slot, layout.slice());
      }
      this.count += RAY_STRIDE;
    }
    return slot;
  }

  private sections() {
    if (!this.changed.size) return;
    let length = 0;
    for (const values of this.changed.values()) length += values.length + 2;
    if (length > this.sectionScratch.length) {
      let cap = Math.max(64, this.sectionScratch.length);
      while (cap < length) cap *= 2;
      this.sectionScratch = new Uint32Array(cap);
    }
    const detail = this.sectionScratch;
    let pos = 0;
    for (const [slot, values] of this.changed) {
      detail[pos++] = slot;
      detail[pos++] = values.length / 3;
      detail.set(values, pos);
      pos += values.length;
    }
    return detail.subarray(0, length);
  }

  build(send: (data: Uint32Array, length: number, sections?: Uint32Array, batches?: Uint32Array) => BuildResult): number {
    // Publish changes only when the native build succeeds. An abandoned
    // gather or a rejected transaction must be retried in full next frame.
    const writes = this.count;
    const removed: number[] = [], { left } = this;
    const remove = (slot: number) => {
      removed.push(this.keys[slot]!);
      if (!this.previous[slot * RAY_STRIDE + 1]) return;
      this.reserve();
      this.words.fill(0, this.count, this.count + RAY_STRIDE);
      this.words[this.count] = slot | REMOVE;
      this.count += RAY_STRIDE;
    };
    if (this.slots.size - this.visited === left.size) left.forEach(remove);
    else for (let slot = 0; slot < this.high; slot++) {
      if (this.keys[slot] === undefined || this.seen[slot] === this.frame) continue;
      if (this.owners[slot]?.frame !== this.frame || left.has(slot)) remove(slot);
    }
    const pending = this.count > 0 || this.moving.length > 0;
    let report: BuildResult | undefined;
    try {
      const batches = this.moving.length ? this.batchIds.subarray(0, this.moving.length) : undefined;
      if (pending) report = send(this.words, this.count, this.sections(), batches);
    } catch (error) {
      // A direct retry regenerates removal records. A fresh begin instead
      // rolls the new keys back and recollects the whole scene.
      this.count = writes;
      throw error;
    }
    this.committedHigh = this.high;
    this.added.length = 0;
    for (const group of this.moving) group.stale = true;
    this.moving.length = 0;
    const [result, refits, live, qualityRebuilds, retainedUpdates] = report ?? [0, 0, this.live, 0, 0];
    this.changes = this.count / RAY_STRIDE + retainedUpdates;
    this.refits = refits;
    this.qualityRebuilds = qualityRebuilds;
    this.live = live;
    for (let i = 0; i < this.count; i += RAY_STRIDE) {
      const slot = this.words[i] & (MAX - 1);
      const base = slot * RAY_STRIDE;
      const owner = this.owners[slot];
      if (owner) {
        if (left.has(slot)) owner.live--;
        else owner.valid = false;
        this.owners[slot] = undefined;
      }
      const layout = this.changed.get(slot);
      if (layout) this.layouts.set(slot, layout);
      else if (this.layouts.size) this.layouts.delete(slot);
      for (let j = 0; j < RAY_STRIDE; j++) this.previous[base + j] = this.words[i + j];
    }
    for (const key of removed) {
      const slot = this.slots.get(key)!;
      this.free.push(slot);
      this.keys[slot] = undefined;
      this.slots.delete(key);
    }
    left.clear();
    if (result & RAY_REBOUND) this.version++;
    return pending ? result & ~RAY_REBOUND : -1;
  }
}
