export type Bounds = readonly [minX: number, minZ: number, maxX: number, maxZ: number];
export type Reach = { x: number; z: number; distance: number; state: "inside" | "near" | "blocked" };

/** Restrict the authoritative position after collision and input processing, including gamepad and scripted motion. */
export function confine(bounds: Bounds, x: number, z: number, warning = 4): Reach {
  const [left, top, right, bottom] = bounds;
  if (!(left < right && top < bottom && warning >= 0) || ![...bounds, x, z, warning].every(Number.isFinite)) throw new RangeError("Invalid preview boundary");
  const distance = Math.min(x - left, z - top, right - x, bottom - z);
  return { x: Math.min(right, Math.max(left, x)), z: Math.min(bottom, Math.max(top, z)), distance: Math.max(0, distance),
    state: distance <= 0 ? "blocked" : distance < warning ? "near" : "inside" };
}

/** A delivery decision changes reach, never fidelity. An unsupported scene stays behind the cover. */
export type SceneBudget = { transfer: number; unpacked: number; gpu: number };
export function fits(scene: SceneBudget, budget: SceneBudget) {
  return (["transfer", "unpacked", "gpu"] as const).every(k => Number.isSafeInteger(scene[k]) && scene[k] >= 0 && Number.isSafeInteger(budget[k]) && scene[k] <= budget[k]);
}

/** Use a recently transferred same-origin asset, e.g. the poster already
 * needed for the first paint. No speed test, no browser-specific probe. */
export type DeliveryHint = {
  connection?: { saveData?: boolean; effectiveType?: string };
  sample?: Pick<PerformanceResourceTiming, "transferSize" | "encodedBodySize" | "responseStart" | "responseEnd">;
  /** Maximum projected body transfer time. Omitting it disables estimation. */
  budgetMs?: number;
  /** Ignore shorter samples, which can be dominated by scheduling noise. Default 200 ms. */
  minSampleMs?: number;
};

/** Select a lightweight presentation before starting a live visit. The
 * application can offer a manual override without changing mesh quality. */
export function preferStill(scene: SceneBudget, { connection, sample, budgetMs, minSampleMs = 200 }: DeliveryHint = {}) {
  if (connection?.saveData || ["slow-2g", "2g", "3g"].includes(connection?.effectiveType ?? "")) return true;
  if (!sample || !budgetMs || budgetMs <= 0) return false;
  const { transferSize, encodedBodySize, responseStart, responseEnd } = sample;
  // Ignore cached or very short transfers, blocked timing data and latency
  // before the first response byte. A single tiny response is a poor signal.
  const ms = responseEnd - responseStart;
  return transferSize > 0 && encodedBodySize >= 32768 && responseStart > 0 && ms >= Math.max(40, minSampleMs)
    && Number.isFinite(ms) && scene.transfer * ms > encodedBodySize * budgetMs;
}
