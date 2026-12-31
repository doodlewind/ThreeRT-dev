import type { ContentStore } from "./content-store.ts";

/** Optional, disposable data for an app which dedicates its store to an
 * immutable working set. This is not an installation or an offline guarantee.
 * Never pass an authenticated URL or user input as a key. */
export type BlockCache = {
  readonly limit: number;
  readonly closed: boolean;
  /** Sum of admitted payload sizes, including blocks kept from a previous visit.
   * Identical content under two keys is counted twice against the budget. */
  readonly bytes: number;
  /** Payload bytes served from storage during this visit. */
  readonly reused: number;
  /** Return a fresh buffer on every call. Source errors still reach the caller. */
  load(id: string, bytes: number, source: () => Promise<ArrayBuffer>): Promise<ArrayBuffer>;
  /** End the capture window and save any partial page. Later loads go to the source. */
  close(): Promise<void>;
  /** Close and discard this cache. False if another owner changed the store. */
  clear(): Promise<boolean>;
};

const format = "threert-block-cache-1";
const grouped = "threert-block-cache-2";
const valid = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9_./:-]{1,160}$/.test(s);
const digest = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

function serial() {
  let pending = Promise.resolve();
  return function run<T>(work: () => Promise<T>) {
    const result = pending.then(work);
    pending = result.then(() => {}, () => {});
    return result;
  };
}

type Part = [string, number];
type Page = { hash: string; parts: Part[]; size: number };
type Hit = { page: Page; start: number; size: number };

/** A single verified page can serve several reads. Never give its backing
 * storage to a caller. Limit retained pages, including pending reads. */
function pageReader(store: ContentStore) {
  const readers = [serial(), serial(), serial()];
  let next = 0, bytes = 0;
  const hot = new Map<Page, Promise<ArrayBuffer | null>>();
  function drop(page: Page) {
    if (hot.delete(page)) bytes -= page.size;
  }
  return {
    clear() { hot.clear(); bytes = 0; },
    async read({ page, start, size }: Hit) {
      const load = () => readers[next++ % readers.length](() => store.read(page.hash)).catch(() => null);
      if (page.parts.length === 1) return load();
      const pending = hot.get(page) ?? load();
      drop(page);
      hot.set(page, pending);
      bytes += page.size;
      while (hot.size > 16 || bytes > 16 * 1024 * 1024) drop(hot.keys().next().value!);
      const data = await pending;
      if (data?.byteLength === page.size) return data.slice(start, start + size);
      if (hot.get(page) === pending) drop(page);
      return null;
    },
  };
}

/** Open once per application launch. A key and its stored byte count must
 * identify immutable public data within a generation. Change the generation
 * when rebuilding it. Never share a store with a library or a second writer.
 * Missing capabilities and storage failures are ordinary cache misses.
 * Set pageBytes to combine small, related payloads into fewer files. */
export async function openBlockCache(store: ContentStore | undefined, generation: string, budget: number,
  options: { pageBytes?: number } = {}): Promise<BlockCache | undefined> {
  if (!store || !valid(generation) || !Number.isSafeInteger(budget) || budget <= 0) return;
  try {
    const status = await store.status();
    const { objects, text, maxBlock, maxBlocks, maxIndex } = status;
    const limit = Math.min(status.limit, budget);
    if (![limit, maxBlock, maxBlocks, maxIndex].every(n => Number.isSafeInteger(n) && n > 0)) return;
    const requested = options.pageBytes ?? 0;
    if (!Number.isSafeInteger(requested) || requested < 0) return;
    const target = Math.min(requested, maxBlock, limit);
    const entries = new Map<string, Hit>(), pages = new Set<Page>();
    let bytes = 0, reused = 0, revision = status.revision;
    function admit(page: Page) {
      pages.add(page);
      bytes += page.size;
      let start = 0;
      for (const [key, size] of page.parts) {
        entries.set(key, { page, start, size });
        start += size;
      }
    }
    if (text) {
      const old = JSON.parse(text);
      if ((old?.format !== format && old?.format !== grouped) || !valid(old.generation) || !Array.isArray(old.blocks)) return;
      for (const row of old.blocks) {
        if (!Array.isArray(row) || row.length !== 2 || !digest(row[1])) return;
        const [names, hash] = row, size = objects[hash];
        // A page is admitted as a unit. Never keep a partial page that
        // would count fewer bytes than it takes on disk.
        let parts: Part[];
        if (valid(names)) parts = [[names, size]];
        else {
          if (old.format !== grouped || !Array.isArray(names) || names.length < 2 ||
            names.some(p => !Array.isArray(p) || p.length !== 2 || !valid(p[0]) || !Number.isSafeInteger(p[1]) || p[1] < 1) ||
            new Set(names.map(p => p[0])).size !== names.length) return;
          parts = names;
          if (parts.reduce((a, p) => a + p[1], 0) !== size) continue;
        }
        if (old.generation !== generation || !Number.isSafeInteger(size) || size <= 0 || size > maxBlock ||
            bytes + size > limit || entries.size + parts.length > maxBlocks || parts.some(([k]) => entries.has(k))) continue;
        admit({ hash, size, parts });
      }
    } else if (status.bytes || Object.keys(objects).length) return;

    // Singletons retain the original [name, hash] encoding. For a shared
    // page replace the name with an ordered list of [name, length] pairs.
    const encode = () => JSON.stringify({
      format: pages.size === entries.size ? format : grouped, generation,
      blocks: Array.from(pages, p => [p.parts.length === 1 ? p.parts[0][0] : p.parts, p.hash]),
    });
    const keep = () => [...new Set(Array.from(pages, p => p.hash))];
    let indexBytes = encode().length, dirty = 0, writes = 0, closed = false, disabled = false;
    if (indexBytes > maxIndex) return;
    async function publish() {
      const head = encode();
      revision = await store!.commit({ revision, text: head, keep: keep() });
      indexBytes = head.length;
      dirty = writes = 0;
    }
    // Establish ownership before the first put and drop orphaned writes
    // from an interrupted capture. A foreign or unreadable index is never claimed.
    if (text !== encode() || Object.keys(objects).length !== keep().length) await publish();

    const write = serial(), reader = pageReader(store);
    const pending = new Map<string, Uint8Array>();
    let buffered = 0;
    async function checkpoint() {
      if (writes && !disabled) try { await publish(); } catch { disabled = true; }
    }
    // The sole writer owns the partial page. Never wait for a future load
    // to complete the current one. The last page drains on close.
    async function flush() {
      if (!buffered || disabled) return;
      try {
        const data = pending.size === 1 ? pending.values().next().value! : new Uint8Array(buffered);
        const parts: Part[] = [];
        let offset = 0;
        for (const [key, block] of pending) {
          if (block !== data) data.set(block, offset);
          offset += block.byteLength;
          parts.push([key, block.byteLength]);
        }
        const hash = await store!.put(data);
        if (!digest(hash)) throw new Error("Invalid block digest");
        admit({ hash, size: buffered, parts });
        dirty += buffered;
        writes += parts.length;
      } catch { disabled = true; }
      finally { pending.clear(); buffered = 0; }
      if (writes >= 64 || dirty >= 64 * 1024 * 1024) await checkpoint();
    }
    return {
      limit,
      get closed() { return closed; },
      get bytes() { return bytes + buffered; },
      get reused() { return reused; },
      async load(key, size, source) {
        if (closed || !valid(key) || !Number.isSafeInteger(size) || size < 1 || size > maxBlock || size > limit) return source();
        const staged = pending.get(key);
        if (staged?.byteLength === size) return staged.slice().buffer;
        const entry = entries.get(key);
        if (entry && entry.size === size) {
          const hit = await reader.read(entry);
          if (hit?.byteLength === size) {
            reused += size;
            return hit;
          }
        }
        const result = await source();
        if (!closed && !disabled && result.byteLength === size) await write(async () => {
          if (disabled || closed || entries.get(key) !== entry || pending.has(key)) return;
          if (entry && entry.size !== size) return;
          if (buffered && (entry || buffered + size > target)) await flush();
          if (disabled) return;
          if (entry) {
            // Discard the whole damaged page. Other members refetch on demand.
            pages.delete(entry.page);
            for (const [id] of entry.page.parts) entries.delete(id);
            bytes -= entry.page.size;
            indexBytes = encode().length;
          }
          if (bytes + buffered + size > limit || entries.size + pending.size >= maxBlocks) return;
          // A singleton needs its ASCII name, 64 digest characters and
          // eight delimiters. Sharing a digest can only reduce the cost.
          const extra = key.length + 72;
          if (indexBytes + extra > maxIndex) return;
          indexBytes += extra;
          // A returned buffer is owned by the caller. Only the direct
          // write may borrow it until put completes.
          pending.set(key, size >= target ? new Uint8Array(result) : new Uint8Array(result.slice(0)));
          buffered += size;
          if (buffered >= target || pending.size >= 64) await flush();
        });
        return result;
      },
      close() {
        closed = true;
        reader.clear();
        return write(async () => { await flush(); await checkpoint(); });
      },
      clear() {
        closed = true;
        reader.clear();
        return write(async () => {
          pending.clear();
          buffered = 0;
          try {
            revision = await store.commit({ revision, text: "", keep: [] });
            entries.clear();
            pages.clear();
            bytes = writes = dirty = 0;
            return true;
          } catch { return false; }
        });
      },
    };
  } catch { return; }
}
