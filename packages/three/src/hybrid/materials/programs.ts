import type { TSLMaterial } from "../../tsl.ts";
import { tellRefused } from "../graph/shader.ts";

type Kernel = Pick<
  TSLMaterial,
  "name" | "code" | "helpers" | "afterLighting" | "directLighting" | "coverageCode" | "bindings" | "textureSamples"
>;
type Program = Kernel & { slot: number; decal: boolean };

// A compiled switch can stay in use while a newly visible surface compiles.
// Only keep immutable shader records here. Slot numbers alone are unsafe
// because a streamed program can reuse a slot from an older switch.
export class SurfaceDispatch {
  readonly layout: string;
  private readonly slots = new Map<number, Program>();
  private readonly coverage: ReadonlySet<number>;

  constructor(layout: string, programs: SurfacePrograms, coverage: ReadonlySet<number>) {
    this.layout = layout;
    for (const fn of programs.programs) this.slots.set(fn.slot, fn);
    this.coverage = new Set(coverage);
  }

  missing(programs: SurfacePrograms, coverage: ReadonlySet<number>) {
    let missing: Set<number> | undefined;
    for (const fn of programs.used) {
      if (this.slots.get(fn.slot) !== fn || this.coverage.has(fn.slot) !== coverage.has(fn.slot)) {
        (missing ??= new Set()).add(fn.slot);
      }
    }
    return missing;
  }
}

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
  private heavy = false;
  private key = "";
  /** Programs that do not compile, by their names, with the error. Materials do without them. */
  readonly refused: Map<string, string>;

  // A compile preview must assign the same switch labels as the next
  // render without evicting any currently active program.
  constructor(previous?: SurfacePrograms) {
    this.refused = previous?.refused ?? new Map();
    if (previous) {
      this.resident = new Map(previous.resident);
      this.key = previous.key;
      this.heavy = previous.heavy;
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
  get textureHeavy() { return this.heavy; }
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
        ...(fn.textureSamples && { textureSamples: fn.textureSamples }),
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
      // Sorting incurs traffic even on misses. Restrict automatic use to
      // diverse, texture-heavy switches. Count sample sites rather than
      // bound images and cap each case so a lone complex graph cannot
      // dominate. Keep the decision stable for subsets of the same switch.
      let textured = 0, sites = 0;
      for (const item of sorted) {
        this.occupied.add(item.slot);
        if (item.textureSamples) {
          textured++;
          sites += Math.min(item.textureSamples, 8);
        }
      }
      this.heavy = textured >= 16 && sites >= 96;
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
