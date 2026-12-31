import { Preparation, type Reporter, type Work } from "./progress.ts";
import { loadAssets, type Asset, type TransferOptions } from "./transfer.ts";
import { fits, type SceneBudget } from "./limits.ts";

/** Publisher-supplied requirements, plus the independent limits of this host. */
export type Preview = { resources: readonly Asset[]; budget: SceneBudget };
export type PreviewPolicy = {
  limit: SceneBudget;
  transfer?: Pick<TransferOptions, "concurrency" | "retries" | "timeoutMs" | "fetch">;
  /** Shares of the *estimated* duration, not fictitious bytes. */
  weights?: { check?: number; download?: number; present?: number };
};

export type PreparationPlan<T> = {
  /** Decide whether this presentation is possible before spending the download budget. */
  check: (progress: Preparation) => Promise<void>;
  stages: Work[];
  /** Call next() for each of stages. The last stage must leave the full scene resident. */
  prepare: (data: Uint8Array[], progress: Preparation) => Promise<T>;
  /** Resolve after submission and validation of the first complete frame. */
  present: (scene: T, progress: Preparation) => Promise<void>;
};

/** A single visit. There is no timer which can turn a failed or unfinished visit into a playable one. */
export async function preparePreview<T>(
  base: string, scene: Preview, policy: PreviewPolicy, plan: PreparationPlan<T>, report: Reporter, signal?: AbortSignal
): Promise<T> {
  const { limit, transfer, weights } = policy;
  if (!fits(scene.budget, limit)) throw new RangeError("Scene exceeds the preview budget");
  const sum = (key: "bytes" | "raw") => scene.resources.reduce((n, a) => n + a[key], 0);
  if (!scene.resources.length || sum("bytes") !== scene.budget.transfer || sum("raw") !== scene.budget.unpacked) {
    throw new RangeError("Incomplete preview manifest");
  }
  const progress = new Preparation([
    { name: "check", weight: weights?.check ?? 2 },
    { name: "download", weight: weights?.download ?? 65 },
    ...plan.stages,
    { name: "present", weight: weights?.present ?? 12 }
  ], report, signal);
  progress.next();
  await plan.check(progress);
  progress.next();
  const data = await loadAssets(base, scene.resources, {
    ...transfer, signal, maxBytes: limit.transfer, maxRaw: limit.unpacked,
    report: (n, total) => progress.report(n, total, "bytes")
  });
  let result: T;
  try {
    signal?.throwIfAborted();
    result = await plan.prepare(data, progress);
  } finally {
    // A visit must copy or consume each resource in its prepare step.
    data.length = 0;
  }
  progress.next();
  await plan.present(result, progress);
  progress.finish();
  return result;
}
