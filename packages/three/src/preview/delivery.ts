import { canDrawPreview } from "./host.ts";
import { fits, preferStill, type DeliveryHint, type SceneBudget } from "./limits.ts";

export type PreviewChoice = {
  mode: "live" | "panorama" | "poster";
  reason: "default" | "requested" | "connection" | "transfer" | "capacity" | "graphics";
  /** Whether to offer a button which starts the full live visit. */
  canStart: boolean;
};

export type PreviewDelivery = {
  budget: SceneBudget;
  limit: SceneBudget;
  panorama: boolean;
  request?: "auto" | "live" | "still";
  /** Use the first image which the page already needs. No bandwidth test. */
  poster?: HTMLImageElement;
  connection?: DeliveryHint["connection"];
  budgetMs?: number;
  minSampleMs?: number;
  /** Opt into a short-lived, tab-local timing hint for a cached poster. */
  remember?: PreviewMemory;
  /** When positive, use a still if the poster remains in flight after this many milliseconds. */
  posterTimeoutMs?: number;
  /** A different renderer can supply its own capability probe. */
  supports?: () => boolean | Promise<boolean>;
  sample?: () => DeliveryHint["sample"] | Promise<DeliveryHint["sample"]>;
  signal?: AbortSignal;
};

async function timing(image: HTMLImageElement, timeout: number, signal?: AbortSignal) {
  if (!image.complete) await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      image.removeEventListener("load", done);
      image.removeEventListener("error", done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, timeout);
    image.addEventListener("load", done);
    image.addEventListener("error", done);
    signal?.addEventListener("abort", done, { once: true });
  });
  if (!image.complete) return "pending" as const;
  if (image.naturalWidth) return performance.getEntriesByName?.(image.currentSrc || image.src, "resource").at(-1) as PerformanceResourceTiming | undefined;
}

export type PreviewMemory = boolean | Pick<Storage, "getItem" | "setItem">;
const key = "threert.preview.transfer.1";
const lifetime = 90000;

/** Retain just duration, body size and age. A hit in the HTTP cache provides
 * no estimate of the speed at which a new geometry bundle will arrive. */
function recent(sample: DeliveryHint["sample"], memory?: PreviewMemory) {
  if (!memory) return sample;
  try {
    const store = memory === true ? globalThis.sessionStorage : memory;
    const now = Date.now();
    if (sample && sample.transferSize > 0 && sample.responseStart > 0) {
      const bytes = sample.encodedBodySize, ms = sample.responseEnd - sample.responseStart;
      if (bytes >= 32768 && Number.isSafeInteger(bytes) && ms > 0 && Number.isFinite(ms)) {
        store.setItem(key, JSON.stringify([now, bytes, ms]));
      }
      return sample;
    }
    const entry: unknown = JSON.parse(store.getItem(key) ?? "null");
    if (Array.isArray(entry) && entry.length === 3 && entry.every(Number.isFinite)) {
      const [time, bytes, ms] = entry;
      if (time <= now && time > now - lifetime && Number.isSafeInteger(bytes) && bytes >= 32768 && ms > 0)
        return { transferSize: bytes, encodedBodySize: bytes, responseStart: 1, responseEnd: ms + 1 };
    }
  } catch { /* Storage and timing are optional on restricted origins. */ }
  return sample;
}

/** Optionally sample an existing gallery image before a visitor chooses a
 * walk. Reuse that transfer without a probe, cookie, URL or persistent ID. */
export async function rememberPoster(poster: HTMLImageElement, signal?: AbortSignal) {
  if (signal?.aborted) return;
  try {
    const sample = await timing(poster, 5000, signal);
    if (sample && sample !== "pending" && !signal?.aborted) recent(sample, true);
  } catch { /* An optional hint must not block links. */ }
}

/** Decide once, before importing a renderer or requesting geometry.
 * Explicit live requests override data saving only. Unusable geometry
 * never replaces a cover with an under-budget fallback mesh. */
export async function choosePreview(options: PreviewDelivery): Promise<PreviewChoice> {
  const { budget, limit, poster, panorama, request = "auto", signal, budgetMs = 35000 } = options;
  signal?.throwIfAborted();
  const still = (reason: PreviewChoice["reason"], canStart: boolean): PreviewChoice =>
    ({ mode: panorama ? "panorama" : "poster", reason, canStart });
  if (!fits(budget, limit)) return still("capacity", false);
  let supported = false;
  try {
    supported = await (options.supports ? options.supports() : globalThis.isSecureContext && canDrawPreview(navigator.gpu));
  } catch { /* A failed probe has the same fallback as a missing adapter. */ }
  signal?.throwIfAborted();
  if (!supported) return still("graphics", false);
  if (request === "live") return { mode: "live", reason: "requested", canStart: true };
  if (request === "still") return still("requested", true);
  const connection = options.connection ?? (globalThis.navigator as { connection?: DeliveryHint["connection"] } | undefined)?.connection;
  if (preferStill(budget, { connection })) return still("connection", true);
  if (budgetMs > 0 && (poster || options.sample)) {
    let sample;
    const wait = options.posterTimeoutMs;
    try { sample = options.sample ? await options.sample() : await timing(poster!, wait && wait > 0 ? wait : 1000, signal); }
    catch { /* Timing is optional. */ }
    signal?.throwIfAborted();
    if (sample === "pending") {
      if (wait && wait > 0) return still("transfer", true);
    } else if (preferStill(budget, { sample: recent(sample, options.remember), budgetMs, minSampleMs: options.minSampleMs })) return still("transfer", true);
  }
  return { mode: "live", reason: "default", canStart: true };
}
