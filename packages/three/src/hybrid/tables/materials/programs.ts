import type { TSLMaterial } from "../../../tsl.ts";
import { spectral } from "./physical.ts";
import { tellRefused } from "../../graph/shader.ts";
import type { PathUse } from "../../shared/program.ts";

type Kernel = Pick<
  TSLMaterial,
  "name" | "code" | "helpers" | "afterLighting" | "directLighting" | "coverageCode" | "bindings"
>;
type Program = Kernel & { slot: number; decal: boolean };

/** What surfaces can ask of the shader that shades hits. All of a view share one, and most of them do without each of these,
 * so a shader that has more than a view asks for draws the same picture. */
export const traits = {
  /** Rays have to look at a surface before they stop, and at others than soft particles. */
  candidates: 1 << 0, solidCandidates: 1 << 1,
  layers: 1 << 2, decals: 1 << 3, tintedShadows: 1 << 4,
  /** The colours of a batch count as opacity too. */
  fades: 1 << 5,
  particles: 1 << 6, soft: 1 << 7,
  /** Other tests than those of an alpha: blending of its own, patterns in space, and programs of cut-outs that are no layer. */
  customBlending: 1 << 8, spatialCoverage: 1 << 9, solidCoverage: 1 << 10,
  /** The tables of the texture coordinates and colours, of other attributes, and of uv1 to uv3 among them. */
  corners: 1 << 11, attributes: 1 << 12, channels: 1 << 13,
  /** An instance has a row for each of its sections, and its objects with one section can have a record each. */
  groups: 1 << 14, runs: 1 << 15,
  /** A lamp projects something. */
  lampPictures: 1 << 16,
  /** Rays meet clusters of virtual meshes, whose triangles are in two buffers of their own. */
  clusters: 1 << 17,
};

/** What is asked of a shader, or what one has. */
export class Needs {
  traits = 0;
  /** The extensions of the common material (physical.ts) and the maps that are in use (inputs.ts). */
  physical = 0;
  maps = 0;
  /** So many storage buffers of materials. */
  words = 0;

  clear() { this.traits = this.physical = this.maps = this.words = 0; }

  add({ traits, physical, maps, words }: Readonly<Needs>) {
    this.traits |= traits;
    this.physical |= physical;
    this.maps |= maps;
    this.words = Math.max(this.words, words);
  }

  within(other: Readonly<Needs>) {
    return !(this.traits & ~other.traits | this.physical & ~other.physical | this.maps & ~other.maps) && this.words <= other.words;
  }

  has(trait: number) { return !!(this.traits & trait); }

  /** Without what gives the rays more passes, or other ones, and without buffers that only a few materials have. */
  get common() {
    const common = new Needs();
    common.add(this);
    common.traits &= ~traits.tintedShadows;
    common.physical &= ~spectral;
    common.words = 0;
    return common;
  }

  get key() { return `${this.traits},${this.physical},${this.maps},${this.words}`; }
}

/** What a view asks for: also the programs of its surfaces, those that decide whether a ray stops, and those of its lights. */
export interface Asked {
  readonly needs: Readonly<Needs>;
  readonly programs: Pick<SurfacePrograms, "used">;
  readonly masks: ReadonlySet<number>;
  readonly lights: ReadonlySet<number>;
}

/** What a view asks for and a shader does not have. */
export class Lack {
  /** The slots of programs. */
  readonly slots = new Set<number>();
  private readonly traits: number;
  private readonly physical: number;
  private readonly maps: number;
  private readonly words: number;

  constructor(asked: Readonly<Needs>, shader: Readonly<Needs>) {
    this.traits = asked.traits & ~shader.traits;
    this.physical = asked.physical & ~shader.physical;
    this.maps = asked.maps & ~shader.maps;
    this.words = asked.words > shader.words ? shader.words : Infinity;
  }

  /** How much it is, to tell which of two shaders is nearer. */
  get size() {
    let size = this.slots.size + Number(this.words < Infinity);
    for (const bits of [this.traits, this.physical, this.maps]) for (let left = bits; left; left &= left - 1) size++;
    return size;
  }

  /** Whether something with these traits needs some of it. */
  has(traits: number) { return !!(this.traits & traits); }

  /** Whether a surface does. */
  of(slot: number, traits: number, { physical, maps, words, traits: own }: Readonly<Needs>) {
    return this.slots.has(slot) || !!((traits | own) & this.traits | physical & this.physical | maps & this.maps) || words > this.words;
  }
}

// A compiled switch can stay in use while a newly visible surface compiles. Only keep immutable shader records here.
// Slot numbers alone are unsafe because a streamed program can reuse a slot from an older switch.
export class HitShader {
  readonly needs = new Needs();
  /** What has to be the same in the view: how deep its paths go, its textures, fog and volumes. */
  readonly layout: string;
  /** All the rest. */
  readonly content: string;
  /** What a ray needs to test the cut-outs and layers in its way, or nothing. */
  coverage = "";
  /** What lamps project, for a shader that has the coverage and shades nothing. Nothing without such lamps. */
  pictures = "";
  /** The same with the shading of what it hits. Shadows and occlusion alone have none. */
  paths?: (use: PathUse, queued?: boolean, solid?: boolean) => string;
  readonly programs: readonly Program[];
  /** Those of them that decide whether a ray stops. */
  readonly masks: ReadonlySet<number>;
  private readonly slots: ReadonlyMap<number, Program>;
  private readonly lights: ReadonlySet<number>;

  constructor(layout: string, needs: Readonly<Needs>, { programs, key }: { programs: Iterable<Program>; key: string }, masks: ReadonlySet<number>, lights: ReadonlySet<number>) {
    this.layout = layout;
    this.needs.add(needs);
    this.programs = [...programs];
    this.slots = new Map(this.programs.map(fn => [fn.slot, fn]));
    this.masks = new Set(masks);
    this.lights = new Set(lights);
    this.content = [this.needs.key, listed(masks), listed(lights), key].join("|");
  }

  get size() { return this.slots.size; }

  /** What a view asks for and this does not have, or nothing. */
  lack({ needs, programs, masks, lights }: Asked) {
    const lack = new Lack(needs, this.needs), { slots } = lack;
    for (const { slot, name, decal } of programs.used) {
      const own = this.slots.get(slot);
      if (own?.name !== name || (decal && !own.decal) || (masks.has(slot) && !this.masks.has(slot))) slots.add(slot);
    }
    for (const slot of lights) if (!this.lights.has(slot)) slots.add(slot);
    return lack.size ? lack : undefined;
  }
}

/** The slots in order, for a key. */
export const listed = (slots: ReadonlySet<number>) => slots.size > 1 ? [...slots].sort((a, b) => a - b).join(",") : [...slots].join();

// Share only shader text and binding requirements. A program must never
// capture a material's closures, parameters, textures or attribute sources.
// Reuse the last switch for permutations and subsets of the same programs.
// On a new variant retain only this frame's programs, bounding residency
// without a material count limit or an unbounded history of old scenes.
export class SurfacePrograms {
  private resident = new Map<string,Program>();
  private active = new Map<string,Program>();
  private readonly occupied = new Set<number>();
  private next = 1;
  private changed = false;
  /** Names all of them with their slots. */
  key = "";
  /** Programs that do not compile, by their names, with the error. Materials do without them. */
  readonly refused: Map<string, string>;

  // A compile preview must assign the same switch labels as the next
  // render without evicting any currently active program.
  constructor(previous?: SurfacePrograms) {
    this.refused = previous?.refused ?? new Map();
    if (previous) {
      this.resident = new Map(previous.resident);
      this.key = previous.key;
      for (const id of previous.occupied) this.occupied.add(id);
    }
  }

  begin() {
    this.active.clear();
    this.next = 1;
    this.changed = false;
  }

  get count() { return this.active.size; }
  get size() { return this.resident.size; }
  get programs() { return this.resident.values(); }
  get used() { return this.active.values(); }

  use(fn: Kernel, decal = false) {
    const { name, code, helpers, afterLighting, directLighting, coverageCode, bindings } = fn;
    let row = this.active.get(name) ?? this.resident.get(name);
    if (row && (row.code !== code || row.helpers !== helpers || row.afterLighting !== afterLighting ||
        row.directLighting !== directLighting || row.coverageCode !== coverageCode ||
        row.bindings?.fields !== bindings?.fields || row.bindings?.storage !== bindings?.storage)) {
      throw new Error("Different shader functions have the same program name: " + name);
    }
    if (!row || (decal && !row.decal)) {
      // Allocate around the currently resident switch. A long sequence of
      // streamed materials must never exhaust the exact float32 slot range.
      while (this.occupied.has(this.next)) this.next++;
      row = {
        name, code, helpers, afterLighting,
        ...(directLighting && { directLighting }),
        ...(coverageCode && { coverageCode }),
        ...(bindings && { bindings }),
        slot: row?.slot ?? this.next++,
        decal,
      };
      this.changed = true;
    }
    this.active.set(name,row);
    return row.slot;
  }

  finish() {
    if (this.changed || (!this.active.size && this.resident.size)) {
      const sorted = [...this.active.values()].sort((a,b)=>a.slot-b.slot);
      this.hold(sorted);
      this.occupied.clear();
      for (const item of sorted) this.occupied.add(item.slot);
    }
    return this.key;
  }

  private hold(programs: Program[]) {
    this.resident = new Map(programs.map(entry=>[entry.name,entry]));
    this.key = programs.map(p=>p.slot+"/"+p.name+(p.decal?"*":"")).join(",");
    this.changed = false;
  }

  /** The programs are cases of the same shaders, where one that does not compile takes all the others along. This finds
   * those to blame by halves. `errorOf` says what is wrong with a shader that has the programs which are here now.
   * Returns false if none of them is to blame. */
  refuse(errorOf: () => string | null) {
    const all = [...this.resident.values()], before = this.refused.size;
    const withFirst = (count: number) => { this.hold(all.slice(0, count)); return errorOf(); };
    // So many of them compile, from the first one on.
    let good = 0;
    if (withFirst(0) === null) {
      for (let error = withFirst(all.length); error !== null; error = withFirst(all.length)) {
        for (let bad = all.length; bad - good > 1;) {
          const middle = (good + bad) >> 1, found = withFirst(middle);
          if (found === null) good = middle;
          else { bad = middle; error = found; }
        }
        const [{ name }] = all.splice(good, 1);
        this.refused.set(name, error);
        this.active.delete(name);
        tellRefused(error);
      }
    }
    this.hold(all);
    return this.refused.size > before;
  }

  usesFields(subset?: ReadonlySet<number>) {
    return this.references("fields", subset);
  }

  usesStorage(subset?: ReadonlySet<number>) {
    return this.references("storage", subset);
  }

  private references(key: keyof NonNullable<Kernel["bindings"]>, subset?: ReadonlySet<number>) {
    for (const fn of this.active.values()) {
      const scope = fn.bindings?.[key];
      if (scope && (!subset || (scope === "surface" && subset.has(fn.slot)))) return true;
    }
    return false;
  }

  outputCases() {
    return Array.from(this.programs).filter(f=>f.afterLighting)
      .map(f=>"case " + f.slot + "u: {\n" + f.afterLighting + "\n}").join("\n");
  }

  directCases() {
    return Array.from(this.programs).filter(f=>f.directLighting)
      .map(f=>"case " + f.slot + "u: {\n" + f.directLighting + "\n}").join("\n");
  }

  cases(decals: boolean, subset?: ReadonlySet<number>, alphaOnly = false) {
    return Array.from(this.programs).filter(f=>(!decals || f.decal) && (!subset || subset.has(f.slot)))
      .map(f=>"case " + f.slot + "u: {\n" + (alphaOnly && f.coverageCode || f.code) + "\n}").join("\n");
  }
}
