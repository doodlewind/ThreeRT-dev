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
  /** End the capture window. Later loads go straight to the source. */
  close(): Promise<void>;
  /** Close and discard this cache. False if another owner changed the store. */
  clear(): Promise<boolean>;
};

const format = "threert-block-cache-1";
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

/** Open once per application launch. A key and its stored byte count must
 * identify immutable public data within a generation. Change the generation
 * when rebuilding it. Never share a store with a library or a second writer.
 * Missing capabilities and storage failures are ordinary cache misses. */
export async function openBlockCache(store: ContentStore | undefined, generation: string, budget: number): Promise<BlockCache | undefined> {
  if (!store || !valid(generation) || !Number.isSafeInteger(budget) || budget <= 0) return;
  try {
    const status = await store.status();
    const { objects, text, maxBlock, maxBlocks, maxIndex } = status;
    const limit = Math.min(status.limit, budget);
    if (![limit, maxBlock, maxBlocks, maxIndex].every(n => Number.isSafeInteger(n) && n > 0)) return;
    const entries = new Map<string, string>();
    let bytes = 0, reused = 0, revision = status.revision;
    if (text) {
      const old = JSON.parse(text);
      if (old?.format !== format || !valid(old.generation) || !Array.isArray(old.blocks)) return;
      for (const row of old.blocks) {
        if (!Array.isArray(row) || row.length !== 2 || !valid(row[0]) || !digest(row[1])) return;
        const [key, hash] = row, n = objects[hash];
        if (old.generation !== generation || !Number.isSafeInteger(n) || n <= 0 || n > maxBlock ||
            bytes + n > limit || entries.size >= maxBlocks || entries.has(key)) continue;
        entries.set(key, hash);
        bytes += n;
      }
    } else if (status.bytes || Object.keys(objects).length) return;

    // All index fields are ASCII. Limit growth before writing a new object.
    const encode = () => JSON.stringify({ format, generation, blocks: [...entries] });
    let indexBytes = encode().length, dirty = 0, writes = 0, closed = false, disabled = false;
    if (indexBytes > maxIndex) return;
    async function publish() {
      const head = encode();
      revision = await store!.commit({ revision, text: head, keep: [...new Set(entries.values())] });
      indexBytes = head.length;
      dirty = writes = 0;
    }
    // Establish ownership before the first put and drop orphaned writes
    // from an interrupted capture. A foreign or unreadable index is never claimed.
    if (text !== encode() || Object.keys(objects).length !== new Set(entries.values()).size) await publish();

    // One writer owns the index. Pipeline a few immutable reads so each
    // small hit need not wait for a separate round trip through the host.
    // Network requests never hold a slot or borrow the caller's buffer.
    const write = serial(), readers = [serial(), serial(), serial()];
    let next = 0;
    async function checkpoint() {
      if (writes && !disabled) try { await publish(); } catch { disabled = true; }
    }
    return {
      limit,
      get closed() { return closed; },
      get bytes() { return bytes; },
      get reused() { return reused; },
      async load(key, size, source) {
        if (closed || !valid(key) || !Number.isSafeInteger(size) || size < 1 || size > maxBlock || size > limit) return source();
        const hash = entries.get(key);
        if (hash && objects[hash] === size) {
          const hit = await readers[next++ % readers.length](() => store.read(hash)).catch(() => null);
          if (hit?.byteLength === size) {
            reused += size;
            return hit;
          }
        }
        const result = await source();
        if (!closed && !disabled && result.byteLength === size) await write(async () => {
          if (disabled || closed || entries.get(key) !== hash) return;
          const total = bytes + size - (hash ? objects[hash] : 0);
          const extra = key.length + 72;
          if (total > limit || (!hash && (entries.size >= maxBlocks || indexBytes + extra > maxIndex))) return;
          try {
            const value = await store.put(new Uint8Array(result));
            if (!digest(value)) throw new Error("Invalid block digest");
            entries.set(key, value);
            objects[value] = size;
            if (!hash) indexBytes += extra;
            bytes = total;
            dirty += size;
            if (++writes >= 64 || dirty >= 64 * 1024 * 1024) await checkpoint();
          } catch { disabled = true; }
        });
        return result;
      },
      close() {
        closed = true;
        return write(checkpoint);
      },
      clear() {
        closed = true;
        return write(async () => {
          try {
            revision = await store.commit({ revision, text: "", keep: [] });
            entries.clear();
            bytes = writes = dirty = 0;
            return true;
          } catch { return false; }
        });
      },
    };
  } catch { return; }
}
