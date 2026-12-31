/** Application-defined groups of immutable resources. The guest chooses a
 * reviewed revision and supplies code for a bounded, deterministic transform.
 * A group, its identity, and what a resource means are private to the caller. */
import type { ContentStatus, ContentStore } from "./content-store.ts";
import { Preparation, type Reporter } from "./preview/progress.ts";
export type { ContentStatus, ContentStore } from "./content-store.ts";
export { openBlockCache, type BlockCache } from "./content-cache.ts";

export type Source = { sha256: string; bytes: number };
export type ContentGroup<T> = {
  id: string;
  version: number;
  digest: string;
  /** Include the options in this key if they affect an output. */
  recipe: string;
  sources: Source[];
  data: T;
};
export type InstalledGroup<T> = ContentGroup<T> & { outputs: string[] };
type Checkpoint = { recipe: string; pairs: [source: string, output: string][] };
export type ContentLibrary<T> = {
  status: ContentStatus;
  groups: InstalledGroup<T>[];
  /** Resumable transforms are private working data. Only groups can be opened. */
  pending: Checkpoint[];
};
export type InstallOptions = {
  /** Return only the bytes of the requested block. The store checks its digest before use. */
  fetch(input: Source, signal?: AbortSignal): Promise<Uint8Array>;
  /** A pure transform of a single block. A changed transform requires a new recipe key. */
  bake?(input: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
  /** Bounded parallelism for independent reads and for a trusted compiler pool. */
  downloads?: number;
  compilers?: number;
  /** Start each local transform as soon as its source is verified and durable. */
  pipeline?: boolean;
  signal?: AbortSignal;
  report?: Reporter;
};

const hash = /^[0-9a-f]{64}$/;
function check<T>(group: ContentGroup<T>, status: ContentStatus) {
  if (!group || typeof group.id !== "string" || !group.id.trim() || typeof group.recipe !== "string" ||
    !group.recipe.trim() || typeof group.digest !== "string" || !hash.test(group.digest) ||
    !Number.isSafeInteger(group.version) || group.version <= 0 ||
    !Array.isArray(group.sources) || !group.sources.length || group.sources.length > status.maxBlocks) throw new Error("Invalid resource group");
  const seen = new Set<string>();
  for (const input of group.sources) {
    if (!input || typeof input.sha256 !== "string" || !hash.test(input.sha256) || seen.has(input.sha256) || !Number.isSafeInteger(input.bytes) ||
      input.bytes <= 0 || input.bytes > status.maxBlock) throw new RangeError("Invalid content source");
    seen.add(input.sha256);
  }
}

export async function library<T>(store: ContentStore): Promise<ContentLibrary<T>> {
  const status = await store.status();
  const data = status.text ? JSON.parse(status.text) : { version: 1, groups: [] };
  if (data?.version !== 1 || !Array.isArray(data.groups)) throw new Error("Unrecognized content library");
  const ids = new Set<string>();
  for (const group of data.groups) {
    check(group, status);
    if (ids.has(group.id) || !Array.isArray(group.outputs) || group.outputs.length !== group.sources.length ||
        !group.outputs.every((key: unknown) => typeof key === "string" && hash.test(key))) throw new Error("Invalid installed group");
    ids.add(group.id);
  }
  const pending: Checkpoint[] = data.pending ?? [];
  if (!Array.isArray(pending) || pending.some(c => !c || typeof c.recipe !== "string" || !c.recipe.trim() ||
      !Array.isArray(c.pairs) || c.pairs.some(p => !Array.isArray(p) || p.length !== 2 ||
        p.some(s => typeof s !== "string" || !hash.test(s))))) throw Error("Invalid preparation checkpoint");
  return { status, groups: data.groups, pending };
}

function encode<T>(groups: InstalledGroup<T>[], pending: Checkpoint[]) {
  return JSON.stringify({ version: 1, groups, pending: pending.length ? pending : undefined });
}

/** Remember only complete blocks, while leaving every installed group unchanged.
 * Wait for all writers in this batch before taking inventory. A crash leaves
 * either side of this checkpoint usable. A competing edit loses the CAS. */
async function remember<T>(store: ContentStore, lib: ContentLibrary<T>, recipe: string, done: Checkpoint["pairs"]) {
  const { groups, status } = lib;
  const { objects } = await store.status();
  const pending = lib.pending.filter(c => c.recipe !== recipe);
  const entries = new Map(lib.pending.find(c => c.recipe === recipe)?.pairs);
  for (const [source, output] of done) entries.set(source, output);
  pending.push({ recipe, pairs: [...entries] });
  // Retain indexed outputs even when another operation uses the same
  // bytes as a source. Prepared inputs no longer need double storage.
  const consumed = new Set(done.map(([source]) => source));
  const keep = new Set(Object.keys(objects).filter(k => !consumed.has(k)));
  for (const group of groups) for (const key of group.outputs) if (objects[key]) keep.add(key);
  for (const c of pending) for (const [, output] of c.pairs) if (objects[output]) keep.add(output);
  for (const [, output] of done) keep.add(output);
  const text = encode(groups, pending);
  const revision = await store.commit({ revision: status.revision, text, keep: Array.from(keep) });
  for (const key of consumed) if (!keep.has(key)) delete objects[key];
  lib.status = { ...status, revision, text, objects, bytes: Object.values(objects).reduce((a,b) => a+b,0) };
  lib.pending = pending;
}

async function activate<T>(store: ContentStore, { status, groups: current, pending }: ContentLibrary<T>,
                           groups: InstalledGroup<T>[], installed?: InstalledGroup<T>, clear = false) {
  const keep = new Set<string>();
  // A missing file in another pack makes it repairable. Requiring it here
  // would prevent repair when two packs have both lost data.
  for (const group of groups) for (const key of group.outputs) {
    if (group === installed || status.objects[key]) keep.add(key);
  }
  const rest: Checkpoint[] = [];
  if (!clear) {
    const consumed = new Set(installed?.sources.map(s => s.sha256));
    for (const c of pending) {
      const pairs = c.pairs.filter(([source, output]) =>
        status.objects[output] && (installed?.recipe !== c.recipe || !consumed.has(source)));
      if (pairs.length) rest.push({ recipe: c.recipe, pairs });
    }
    // Retain unclaimed downloads for other jobs. Only an explicit cleanup,
    // or consuming a staged block, should discard interrupted work.
    const claimed = new Set(current.flatMap(g => g.outputs));
    for (const c of pending) for (const [, output] of c.pairs) claimed.add(output);
    for (const c of rest) for (const [, output] of c.pairs) keep.add(output);
    for (const s of installed?.sources ?? []) claimed.add(s.sha256);
    for (const key in status.objects) if (!claimed.has(key)) keep.add(key);
  }
  await store.commit({
    revision: status.revision, text: encode(groups, rest), keep: Array.from(keep)
  });
}

const busy = new WeakSet<ContentStore>();
async function changing<T>(store: ContentStore, edit: () => Promise<T>) {
  if (busy.has(store)) throw new Error("Content library is busy");
  busy.add(store);
  try { return await edit(); } finally { busy.delete(store); }
}

/** With no id, release only interrupted downloads. Shared blocks survive. */
export function removeGroup(store: ContentStore, id?: string) {
  return changing(store, async () => {
    const lib = await library(store);
    await activate(store, lib, lib.groups.filter(g => g.id !== id), undefined, id === undefined);
  });
}

/** Independent stages can share a bounded window. A failure stops waiting
 * callers. All in-flight work settles before a checkpoint takes inventory. */
function stage(width: number) {
  const waiting: (() => void)[] = [];
  let busy = 0, failure: { reason: unknown } | undefined;
  return async function run<V>(f: () => Promise<V>): Promise<V> {
    if (busy < width) busy++;
    else await new Promise<void>(resume => waiting.push(resume));
    try {
      if (failure) throw failure.reason;
      return await f();
    } catch (e) {
      failure ??= { reason: e };
      throw e;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else busy--;
    }
  };
}

/** Check a revision, resume its downloads from disk, prepare the blocks and
 * activate once. Partial results cannot replace a playable version. */
export function installGroup<T>(store: ContentStore, group: ContentGroup<T>, options: InstallOptions) {
  return changing(store, async () => {
    const { fetch, bake, signal } = options;
    const pipeline = !!(options.pipeline && bake);
    const network = options.downloads ?? 1, workers = options.compilers ?? 1;
    let received = 0, prepared = 0, total = 0, inputBytes = 0, preparedBytes = 0;
    const prepare: number[] = [];
    const work = pipeline
      ? [{ name: "Downloading and preparing", weight: 94 }]
      : [{ name: "Downloading content", weight: 47 }, { name: "Preparing local data", weight: 47 }];
    const job = new Preparation([
      { name: "Checking installed content", weight: 4 }, ...work, { name: "Saving content", weight: 2 }
    ], p => {
      // The bar and ETA count actual verified and transformed source bytes.
      // Expose both counters separately so the UI never calls bake work traffic.
      options.report?.(pipeline && p.index === 1
        ? { ...p, stage: total ? p.stage : "Preparing local data", completed: prepared,
            total: prepare.length, unit: "blocks", transfer: { received, total } }
        : p);
    });
    const checkAbort = () => signal?.throwIfAborted();
    for (const n of [network, workers]) {
      if (!Number.isInteger(n) || n < 1 || n > 4) throw new RangeError("Invalid installation concurrency");
    }
    async function tasks<V>(items: V[], width: number, f: (item: V, slot: number) => Promise<void>) {
      let next = 0, stopped = false;
      const results = await Promise.allSettled(Array.from({ length: Math.min(width, items.length) }, async () => {
        while (!stopped && next < items.length) {
          const i = next++;
          try { checkAbort(); await f(items[i], i); }
          catch (e) { stopped = true; throw e; }
        }
      }));
      const failed = results.find(r => r.status === "rejected");
      if (failed) throw failed.reason;
    }
    checkAbort();
    job.next();
    const lib = await library<T>(store);
    const { status, groups } = lib;
    check(group, status);
    const previous = groups.find(g => g.id === group.id);
    if (previous && (previous.version > group.version || previous.version === group.version && previous.digest !== group.digest)) {
      throw new Error("Stale or conflicting content revision");
    }
    const cache = new Map(lib.pending.find(c => c.recipe === group.recipe)?.pairs);
    for (const g of groups) if (g.recipe === group.recipe) {
      g.sources.forEach((s, i) => { if (!cache.has(s.sha256)) cache.set(s.sha256, g.outputs[i]); });
    }
    const outputs: string[] = [], download: Source[] = [];
    let reused = 0;
    const hits = group.sources.map(s => cache.get(s.sha256));
    async function verify(keys: (string | undefined)[]) {
      const pending = [...new Set(keys.filter((key): key is string => !!key && !!status.objects[key]))];
      if (pending.length && store.verify) return new Set(await store.verify(pending));
      const valid = new Set<string>();
      await tasks(pending, 4, async key => {
        try { if (await store.read(key)) valid.add(key); } catch { /* repair */ }
      });
      return valid;
    }
    // Keep checks bounded so that a large repair can still be interrupted.
    for (let start = 0; start < group.sources.length; start += 32) {
      checkAbort();
      const part = group.sources.slice(start, start + 32);
      const candidates = hits.slice(start, start + 32);
      const saved = candidates.some(Boolean) ? await verify(candidates) : new Set<string>();
      const needed = part.map((s, i) => (!candidates[i] || !saved.has(candidates[i]!)) &&
        status.objects[s.sha256] === s.bytes ? s.sha256 : undefined);
      const staged = needed.some(Boolean) ? await verify(needed) : new Set<string>();
      for (const [j, s] of part.entries()) {
        const i = start + j, hit = hits[i];
        if (hit && saved.has(hit)) { outputs[i] = hit; reused++; }
        else {
          if (!staged.has(s.sha256)) download.push(s);
          if (bake) prepare.push(i);
          else outputs[i] = s.sha256;
        }
      }
      job.report(start + part.length, group.sources.length, "blocks");
    }
    checkAbort();
    total = download.reduce((v, s) => v + s.bytes, 0);
    const replaced = download.reduce((v, s) => v + (status.objects[s.sha256] ?? 0), 0);
    const count = Object.keys(status.objects).length + download.filter(s => !(s.sha256 in status.objects)).length;
    if (count > status.maxBlocks || total + status.bytes - replaced > status.limit) throw new Error("Not enough space to stage content");
    const neededDownloads = new Set(download.map(s => s.sha256));
    const receive = stage(network), compile = stage(workers);
    inputBytes = prepare.reduce((n, i) => n + group.sources[i].bytes, 0);
    const progress = () => job.report(received + preparedBytes, total + inputBytes, "bytes");
    const get = async (s: Source) => {
      checkAbort();
      const fetched = await fetch(s, signal);
      checkAbort();
      if (fetched.byteLength !== s.bytes) throw new Error("Incomplete content block");
      // The caller can reuse its buffer. Only pass a private, verified copy to the compiler.
      const bytes = pipeline ? new Uint8Array(fetched) : fetched;
      await store.put(bytes, s.sha256);
      received += s.bytes;
      if (pipeline) progress();
      else job.report(received, total, "bytes");
      return bytes;
    };
    job.next();
    if (!pipeline) {
      await tasks(download, network, async s => { await get(s); });
      job.next();
    }
    for (let first = 0; first < prepare.length; first += 32) {
      const batch = prepare.slice(first, first + 32);
      const done: Checkpoint["pairs"] = [];
      let complete = false;
      try {
        // Start larger items first within this checkpoint. Positions in the
        // final output always follow the declaration, independent of timing.
        if (pipeline) batch.sort((a, b) => group.sources[b].bytes - group.sources[a].bytes);
        const transform = async (i: number, bytes?: Uint8Array) => {
          checkAbort();
          const s = group.sources[i], key = s.sha256;
          const input = bytes ?? await store.read(key);
          if (!input) throw new Error("Missing downloaded block");
          checkAbort();
          const output = await bake!(input instanceof Uint8Array ? input : new Uint8Array(input), signal);
          checkAbort();
          outputs[i] = await store.put(output);
          done.push([key, outputs[i]]);
          prepared++;
          if (pipeline) { preparedBytes += s.bytes; progress(); }
          else job.report(prepared, prepare.length, "blocks");
          await job.yield();
        };
        // Each lane owns at most one store operation. Leave excess work on
        // disk and never queue an entire collection in memory.
        await tasks(batch, pipeline ? Math.min(6, workers + network) : workers, async i => {
          if (!pipeline) return transform(i);
          const source = group.sources[i];
          const bytes = neededDownloads.has(source.sha256) ? await receive(() => get(source)) : undefined;
          await compile(() => transform(i, bytes));
        });
        checkAbort();
        complete = first + batch.length === prepare.length;
      } finally {
        if (!complete && done.length) await remember(store, lib, group.recipe, done);
      }
    }
    job.next();
    const installed = { ...group, outputs };
    checkAbort();
    await activate(store, lib, [...groups.filter(g => g.id !== group.id), installed], installed);
    job.finish();
    return { installed, received, reused, prepared };
  });
}
