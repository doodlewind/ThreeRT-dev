/** A finite list of immutable whole objects. Sizes are those on the wire before transport encoding.
 * Compressed objects use a private extension, without a Content-Encoding header, for portable byte progress. */
export type Asset = { file: string; bytes: number; raw: number; codec: "raw" | "gzip" | "zstd"; digest: string; continuation?: true };
export type TransferOptions = {
  signal?: AbortSignal; concurrency?: number; timeoutMs?: number; retries?: number;
  maxBytes: number; maxRaw: number;
  report?: (received: number, total: number) => void;
  fetch?: typeof fetch;
};

async function exact(stream: ReadableStream<Uint8Array>, expected: number, report?: (n: number) => void, result = new Uint8Array(expected), signal?: AbortSignal) {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  let n = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (n + value.length > expected) throw new Error("Preview data exceeds its declared size");
      result.set(value, n);
      n += value.length;
      report?.(n);
    }
    if (n !== expected) throw new Error(`Incomplete preview data (${n} of ${expected} bytes)`);
    return result;
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally { signal?.removeEventListener("abort", cancel); reader.releaseLock(); }
}

// Keep compression code out of the entry page and of projects using
// only Gzip. The worker shares a single decoder between independent parts.
async function decoder() {
  const { ZSTDDecoder } = await import("three/addons/libs/zstddec.module.js");
  const zstd = new ZSTDDecoder();
  await zstd.init();
  return zstd;
}
let ready: ReturnType<typeof decoder> | undefined;

async function receive(url: string, asset: Asset, o: TransferOptions, signal: AbortSignal, progress: (n: number) => void, target: Uint8Array<ArrayBuffer>, retry: boolean) {
  const request = new AbortController(), kill = () => request.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener("abort", kill, { once: true });
  // A slow connection still making progress is not a failed transfer.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => request.abort(new Error("Preview transfer stalled")), o.timeoutMs ?? 20000);
  };
  try {
    reset();
    const response = await (o.fetch ?? fetch)(url, { signal: request.signal, cache: retry ? "reload" : "default" });
    if (response.status !== 200 || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Cannot open ${asset.file} (${response.status})`);
    }
    const body = await exact(response.body, asset.bytes, n => { reset(); progress(n); }, asset.codec === "raw" ? target : undefined, request.signal);
    clearTimeout(timer);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
    if (Array.from(hash, b => b.toString(16).padStart(2, "0")).join("") !== asset.digest) throw new Error(`Damaged preview data: ${asset.file}`);
    signal.throwIfAborted();
    if (asset.codec === "raw") return body;
    if (asset.codec === "zstd") {
      const zstd = await (ready ??= decoder());
      signal.throwIfAborted();
      const data = zstd.decode(body, asset.raw);
      if (data.length !== asset.raw) throw new Error("Incomplete Zstandard part");
      target.set(data);
      return target;
    }
    return await exact(new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip")), asset.raw, undefined, target, signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", kill);
  }
}

export async function loadAssets(base: string, assets: readonly Asset[], options: TransferOptions): Promise<Uint8Array[]> {
  if (!assets.length) throw new RangeError("Empty preview");
  let total = 0, raw = 0;
  const { concurrency = 3, retries = 1, signal } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1 || !Number.isInteger(retries) || retries < 0 || retries > 5 ||
      ![options.maxBytes, options.maxRaw].every(n => Number.isSafeInteger(n) && n > 0) ||
      (options.timeoutMs !== undefined && !(options.timeoutMs > 0 && Number.isFinite(options.timeoutMs)))) throw new RangeError("Invalid preview transfer policy");
  signal?.throwIfAborted();
  const sizes: number[] = [];
  for (const a of assets) {
    if (a.continuation === undefined) sizes.push(0);
    else if (!sizes.length || a.continuation !== true) throw new Error("Invalid asset continuation");
    if (typeof a.file !== "string" || typeof a.digest !== "string" || !["gzip", "raw", "zstd"].includes(a.codec) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(a.file) || !/^[0-9a-f]{64}$/.test(a.digest)
        || ![a.bytes, a.raw].every(n => Number.isSafeInteger(n) && n > 0) || a.codec === "raw" && a.bytes !== a.raw) throw new Error("Invalid preview asset");
    total += a.bytes;
    raw += a.raw;
    sizes[sizes.length - 1] += a.raw;
  }
  if (total > options.maxBytes || raw > options.maxRaw) throw new RangeError("Scene exceeds the preview budget");
  const out = sizes.map(n => new Uint8Array(n)), loaded = assets.map(() => 0);
  let id = -1, start = 0;
  const targets = assets.map(a => {
    if (!a.continuation) { id++; start = 0; }
    const view = out[id].subarray(start, start + a.raw);
    start += a.raw;
    return view;
  });
  const group = new AbortController(), cancel = () => group.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  let next = 0, received = 0;
  async function worker() {
    while (next < assets.length) {
      const index = next++, a = assets[index];
      for (let attempt = 0; ; attempt++) {
        group.signal.throwIfAborted();
        try {
          await receive(new URL(a.file, base).href, a, options, group.signal, n => {
            if (n <= loaded[index] || group.signal.aborted) return;
            received += n - loaded[index];
            loaded[index] = n;
            options.report?.(received, total);
          }, targets[index], attempt > 0);
          group.signal.throwIfAborted();
          break;
        } catch (error) {
          group.signal.throwIfAborted();
          if (attempt >= retries) throw error;
        }
      }
    }
  }
  try {
    options.report?.(0, total);
    await Promise.all(Array.from({ length: Math.min(concurrency, assets.length) }, worker));
    signal?.throwIfAborted();
    return out;
  } catch (e) {
    group.abort(e);
    throw e;
  } finally { signal?.removeEventListener("abort", cancel); }
}

/** A length-prefixed JSON directory and aligned binary sections. Views share one allocation. */
export function readBundle<T>(bytes: Uint8Array): { meta: T; get(name: string): Uint8Array } {
  if (bytes.byteLength < 4) throw new RangeError("Missing bundle directory");
  const end = 4 + new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0, true);
  if (end > bytes.length || end > 8 * 2 ** 20) throw new Error("Invalid bundle directory");
  const { version, meta, sections } = JSON.parse(new TextDecoder().decode(bytes.subarray(4, end))) as {
    version: number; meta: T; sections: [string, number][];
  };
  if (version !== 1 || !Array.isArray(sections)) throw new Error("Unsupported bundle format");
  let off = Math.ceil(end / 4) * 4;
  const entries = new Map<string, Uint8Array>();
  for (const entry of sections) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new RangeError("Invalid bundle entry");
    const [key, n] = entry;
    if (typeof key !== "string" || entries.has(key) || !Number.isSafeInteger(n) || n < 0 || off + n > bytes.length) throw new RangeError("Invalid bundle entry");
    entries.set(key, bytes.subarray(off, off + n));
    off += Math.ceil(n / 4) * 4;
  }
  if (off !== bytes.length) throw new RangeError("Incomplete preview bundle");
  return { meta, get(name) {
    const b = entries.get(name);
    if (!b) throw new Error(`Missing preview entry: ${name}`);
    return b;
  } };
}
