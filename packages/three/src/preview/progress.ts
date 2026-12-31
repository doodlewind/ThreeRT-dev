/** The same progress record can be drawn in a document, forwarded from a worker, or shown by a native host.
 * Totals are measured within a phase. Weights are estimates of the shares of the complete job, never a timer. */
export type Work = { name: string; weight: number };
export type Progress = {
  stage: string; index: number; stages: number; completed: number; total: number;
  /** Verified network payload so far when this phase overlaps local work. */
  transfer?: { received: number; total: number };
  unit: string; fraction: number; elapsed: number; remaining?: number; ready: boolean;
};
export type Reporter = (step: Progress) => void;
export type ProgressView = {
  stage?: HTMLElement | null; bar?: HTMLElement | null; detail?: HTMLElement | null;
  describe?: (p: Progress) => string;
};

/** A page can present the same job on its HUD and on the host's loading screen,
 * even before the first GPU frame. In a browser or an older player only the HUD is needed. */
export function presentProgress(p: Progress, view: ProgressView = {}) {
  const host = (globalThis as { ThreeRT?: { loading?: Reporter } }).ThreeRT;
  host?.loading?.(p);
  const percent = Math.floor(p.fraction * 100) + "%";
  const { stage, bar, detail, describe } = view;
  if (stage && stage.textContent !== p.stage) stage.textContent = p.stage;
  if (bar && bar.style.width !== percent) bar.style.width = percent;
  if (detail) {
    const count = p.total ? p.unit === "bytes"
      ? (p.completed / 1e6).toFixed(1) + " / " + (p.total / 1e6).toFixed(1) + " MB"
      : p.completed + " / " + p.total + " " + p.unit : "";
    const text = describe ? describe(p) : percent + (count && !p.ready ? " · " + count : "");
    if (detail.textContent !== text) detail.textContent = text;
  }
}

/** Compose separately managed jobs into one progress bar. Counts and
 * estimates stay local to each phase. Only the last job signals readiness. */
export function progressRange(report: Reporter, start: number, end: number): Reporter {
  if (!(start >= 0 && start < end && end <= 1)) throw new RangeError("Invalid progress interval");
  return p => report({
    ...p, fraction: p.ready ? end : start + p.fraction * (end - start), ready: end === 1 && p.ready,
  });
}

export class Preparation {
  private readonly steps: readonly Work[];
  private readonly notify: Reporter;
  private readonly signal?: AbortSignal;
  private readonly weight: number;
  private first = performance.now();
  private since = this.first;
  private last = this.first;
  private at = -1;
  private done = 0;
  private fraction = 0;
  private ended = false;
  constructor(steps: readonly Work[], notify: Reporter, signal?: AbortSignal) {
    if (!steps.length || !steps.every(s => s.name.trim() && Number.isFinite(s.weight) && s.weight > 0)) throw new Error("Invalid preparation phases");
    this.steps = steps.map(s => ({ ...s }));
    this.notify = notify;
    this.signal = signal;
    this.weight = steps.reduce((sum, s) => sum + s.weight, 0);
    if (!Number.isFinite(this.weight)) throw new Error("Invalid preparation weights");
  }
  /** Announce the next phase before doing work which might occupy a frame. */
  next() {
    if (this.at + 1 >= this.steps.length) throw new RangeError("No more preparation phases");
    if (this.at >= 0) this.done += this.steps[this.at].weight;
    this.at++;
    this.since = performance.now();
    this.report();
  }
  report(completed = 0, total = 0, unit = "") {
    this.signal?.throwIfAborted();
    if (this.at < 0 || this.ended || !Number.isFinite(completed) || !Number.isFinite(total) || completed < 0 || completed > total) throw new RangeError("Invalid preparation progress");
    const step = this.steps[this.at], now = performance.now(), time = now - this.since, share = total ? completed / total : 0;
    // Completion belongs to the caller, after the first frame. An unknown amount of work has no ETA.
    this.fraction = Math.max(this.fraction, Math.min(0.99, (this.done + share * step.weight) / this.weight));
    this.notify({
      stage: step.name, index: this.at, stages: this.steps.length, completed, total, unit, fraction: this.fraction,
      elapsed: now - this.first, remaining: share > 0 && share < 1 && time > 700 ? time * (1 / share - 1) : undefined, ready: false,
    });
  }
  /** Let the host paint between chunks of CPU/GPU work. In a worker no animation callback is required. */
  async yield(budgetMs = 6) {
    this.signal?.throwIfAborted();
    if (performance.now() - this.last < budgetMs) return;
    await new Promise<void>(done => {
      // A hidden document may stop receiving frames after requesting one.
      if (typeof document === "undefined" || document.hidden || typeof requestAnimationFrame !== "function") { setTimeout(done, 0); return; }
      const frame = requestAnimationFrame(() => { clearTimeout(timer); done(); });
      const timer = setTimeout(() => { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame); done(); }, 80);
    });
    this.last = performance.now();
    this.signal?.throwIfAborted();
  }
  finish() {
    this.signal?.throwIfAborted();
    if (this.at !== this.steps.length - 1 || this.ended) throw new Error("Unfinished preparation");
    this.ended = true;
    this.notify({ stage: this.steps[this.at].name, index: this.at, stages: this.steps.length, completed: 1, total: 1, unit: "", fraction: 1, elapsed: performance.now() - this.first, ready: true });
  }
}
