// One ray structure for many effects. The emitters of a fire or an explosion stand in the same place, and a ray enters
// every structure whose box it crosses, also one that only asks for shadows. In a structure of their own the same
// triangles are sorted by where they are. Each effect has a section of the vertices and a hit record.
import type { ParticleBatch } from "./particles.ts";

/** After so many frames without a change, effects no longer share a structure with those that move, which is built again
 * for each frame. */
const REST = 30;
const MAX_TRIANGLES = 1 << 22;
/** Away from the keys of scene objects and of the chunks. */
const FIRST_KEY = 0x18_0000_0000_0000;

export class ParticleSet {
  readonly key: number;
  /** The mask of the instance. */
  readonly mask: number;
  /** The space of the vertices: the world, or that of the only effect in here. */
  readonly world: boolean;
  readonly members: ParticleBatch[] = [];
  vertices = 0;
  /** First vertex, number of vertices, and whether rays test the triangles, for each effect. A new array when it changes. */
  sections = new Uint32Array(0);
  revision = 0;
  buffer?: GPUBuffer;
  private readonly built: { batch: ParticleBatch; revision: number }[] = [];

  constructor(key: number, mask: number, world: boolean) {
    this.key = key;
    this.mask = mask;
    this.world = world;
  }

  add(batch: ParticleBatch) {
    this.members.push(batch);
    this.vertices += batch.vertices;
  }

  /** Gives each effect its place. */
  arrange(device: GPUDevice, limit: number) {
    const { members, built } = this, bytes = this.vertices * 12;
    if (!this.buffer || this.buffer.size < bytes || this.buffer.size > 4 * bytes) {
      // Room for a few more, unless this is the first time: most effects never grow.
      const size = this.buffer ? Math.min(limit, bytes + 12 * (this.vertices >> 1)) : bytes;
      this.buffer?.destroy();
      this.buffer = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX });
    }
    let changed = built.length !== members.length, moved = changed, first = 0;
    built.length = members.length;
    for (const [i, batch] of members.entries()) {
      const { vertices } = batch;
      batch.place(this.buffer, first, this.world);
      moved ||= this.sections[3 * i] !== first || this.sections[3 * i + 1] !== vertices;
      const last = built[i] ??= { batch, revision: -1 };
      if (last.batch !== batch || last.revision !== batch.revision) {
        last.batch = batch;
        last.revision = batch.revision;
        changed = true;
      }
      first += vertices;
    }
    if (moved) {
      let first = 0;
      this.sections = new Uint32Array(members.flatMap(batch => [(first += batch.vertices) - batch.vertices, batch.vertices, 1]));
    }
    if (changed || moved) this.revision++;
  }

  dispose() { this.buffer?.destroy(); }
}

export class ParticleSets {
  /** By their masks: of the effects that move, and of those that rest while others move. */
  private readonly shared = new Map<number, [ParticleSet[], ParticleSet[]]>();
  private readonly single = new Map<ParticleBatch, ParticleSet>();
  /** The effects of this frame that share structures, by their masks. */
  private readonly effects = new Map<number, ParticleBatch[]>();
  private readonly resting = new WeakSet<ParticleBatch>();
  private key = FIRST_KEY;
  private limit = Infinity;

  begin(limits?: GPUSupportedLimits) {
    if (limits) this.limit = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
    for (const set of this.all()) set.members.length = set.vertices = 0;
    this.effects.clear();
  }

  /** `apart`: its hits need the space of the object, so that it cannot share a structure. */
  add(batch: ParticleBatch, mask: number, apart: boolean) {
    if (!apart) {
      const list = this.effects.get(mask);
      if (list) list.push(batch);
      else this.effects.set(mask, [batch]);
      return;
    }
    let set = this.single.get(batch);
    if (set?.mask !== mask) {
      set?.dispose();
      this.single.set(batch, set = new ParticleSet(batch.mesh.id * 0x100000, mask, false));
    }
    set.add(batch);
  }

  /** The structures of this frame. */
  *arrange(device: GPUDevice) {
    const most = Math.min(3 * MAX_TRIANGLES, this.limit / 12), { resting } = this;
    for (const [mask, batches] of this.effects) {
      let kinds = this.shared.get(mask);
      if (!kinds) this.shared.set(mask, kinds = [[], []]);
      const busy = batches.some(batch => !batch.rested);
      for (const batch of batches) {
        if (batch.rested < REST) resting.delete(batch);
        else if (busy) resting.add(batch);
        const sets = kinds[Number(resting.has(batch))];
        let set = sets.find(s => !s.vertices || s.vertices + batch.vertices <= most);
        if (!set) sets.push(set = new ParticleSet(this.key++, mask, true));
        set.add(batch);
      }
    }
    for (const [batch, set] of this.single) if (!set.vertices) {
      set.dispose();
      this.single.delete(batch);
    }
    for (const [mask, kinds] of this.shared) {
      for (const sets of kinds) for (let i = sets.length; i--;) if (!sets[i].vertices) sets.splice(i, 1)[0].dispose();
      if (!kinds.some(sets => sets.length)) this.shared.delete(mask);
    }
    for (const set of this.all()) {
      set.arrange(device, this.limit);
      yield set;
    }
  }

  *all() {
    yield* this.single.values();
    for (const kinds of this.shared.values()) for (const sets of kinds) yield* sets;
  }

  dispose() {
    for (const set of this.all()) set.dispose();
    this.single.clear();
    this.shared.clear();
  }
}
