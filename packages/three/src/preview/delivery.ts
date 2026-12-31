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
  /** A different renderer can supply its own capability probe. */
  supports?: () => boolean | Promise<boolean>;
  sample?: () => DeliveryHint["sample"] | Promise<DeliveryHint["sample"]>;
  signal?: AbortSignal;
};

async function timing(image: HTMLImageElement, signal?: AbortSignal) {
  if (!image.complete) await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      image.removeEventListener("load", done);
      image.removeEventListener("error", done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, 1000);
    image.addEventListener("load", done);
    image.addEventListener("error", done);
    signal?.addEventListener("abort", done, { once: true });
  });
  if (image.naturalWidth) return performance.getEntriesByName?.(image.currentSrc || image.src, "resource").at(-1) as PerformanceResourceTiming | undefined;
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
    try { sample = options.sample ? await options.sample() : await timing(poster!, signal); }
    catch { /* Timing is optional. */ }
    signal?.throwIfAborted();
    if (preferStill(budget, { sample, budgetMs })) return still("transfer", true);
  }
  return { mode: "live", reason: "default", canStart: true };
}
