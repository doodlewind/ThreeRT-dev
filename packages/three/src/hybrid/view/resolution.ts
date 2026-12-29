import type { ViewTiming } from "../../three-compat.ts";
import type { HybridOptions, HybridStats } from "../settings/options.ts";

/** A scale is a ratio of lengths. The pixel ceiling is relative to this
 * view, never to the desktop or another render target. */
export function primarySize(w: number, h: number, scale: number, pixels?: number): [number, number] {
  if (pixels === undefined || Math.ceil(w * scale) * Math.ceil(h * scale) <= pixels)
    return [Math.ceil(w * scale), Math.ceil(h * scale)];
  const limit = Math.min(scale, Math.sqrt(pixels / (w * h)));
  const width = Math.max(1, Math.min(pixels, Math.floor(w * limit)));
  return [width, Math.max(1, Math.min(Math.floor(pixels / width), Math.floor(h * limit)))];
}

// Quantize changes to avoid reallocating history and native upscalers every
// frame. Require longer evidence for raising quality than for relieving load.
export class ViewBudget {
  private over = 0;
  private under = 0;
  private average = 0;
  private top = 1;
  private bottom = 0.5;
  private width = 0;
  private height = 0;
  level = 0;
  scale = 1;
  generation = 0;
  /** Milliseconds of a frame for the page's own passes. */
  reserved: number;
  /** Somebody else decides (ThreeRT.quality): a share of the finest scale. The time is still measured. */
  private held: number | null = null;
  private readonly options: HybridOptions;
  private readonly ceiling: number;
  constructor(options: HybridOptions, ceiling: number) {
    this.options = options;
    this.ceiling = ceiling;
    this.reserved = options.reservedGpuMs ?? 0;
  }

  reset() {
    this.width = this.height = 0;
    this.changed();
  }

  private changed() {
    this.generation++;
    this.over = this.under = this.average = 0;
  }

  /** Keeps the view at a share of its finest scale, or gives it back (null). */
  hold(share: number | null) {
    if (this.held === share) return;
    this.held = share;
    this.level = 0;
    this.scale = share === null ? this.top : this.shared(share);
    this.changed();
  }

  /** Not below the pixels that the options ask for at least. */
  private shared(share: number) {
    return Math.max(this.options.minRenderPixels ? this.bottom : 1 / 16, this.top * share);
  }

  resize(w: number, h: number) {
    if (this.width !== w || this.height !== h) {
      this.width = w;
      this.height = h;
      this.changed();
      const cap = this.options.maxRenderPixels;
      this.top = this.scale = cap ? Math.min(this.ceiling, Math.sqrt(cap / (w * h))) : this.ceiling;
      const floor = this.options.minRenderPixels;
      this.bottom = Math.min(this.top, floor ? Math.sqrt(floor / (w * h)) : 0.5);
      if (this.held === null) this.level = 0;
      else this.scale = this.shared(this.held);
    }
  }

  size() {
    return primarySize(this.width, this.height, this.scale, this.options.maxRenderPixels);
  }

  sample(ms: number, generation: number, adaptive: boolean) {
    const fps = this.options.targetFps;
    if (this.held !== null || !fps || generation !== this.generation || !(ms > 0 && ms < 1000)) return;
    // Leave room for the final composite and application postprocessing.
    const budget = Math.max(230 / fps, 920 / fps - this.reserved);
    this.average = this.average ? this.average * 0.6 + ms * 0.4 : ms;
    const load = this.average / budget;
    this.over = load > 1.05 ? this.over + 1 : 0;
    this.under = load < 0.79 ? this.under + 1 : 0;
    if (this.over >= 2) {
      if (this.scale > this.bottom) {
        const step = Math.floor(16 * this.scale / Math.sqrt(load)) / 16;
        this.scale = Math.max(this.bottom, step);
      } else if (adaptive && this.level < 2) this.level++;
      else return;
    } else if (this.under >= 5) {
      if (this.level) this.level--;
      else if (this.scale < this.top) this.scale = Math.min(this.top, this.scale + 1/16);
      else return;
    } else return;
    this.changed();
  }
}

export class ViewTimer {
  private pending = false;
  private closed = false;
  private interval = 0;
  private time: number | null = null;
  private epoch = -1;
  private adaptive = false;
  private readonly source: ViewTiming;

  constructor(source: ViewTiming) {
    this.source = source;
  }

  update(plan: ViewBudget, stats: HybridStats) {
    if (this.pending) {
      const ms = this.source.readMs();
      if (ms !== null) {
        this.pending = false;
        if (ms < 0) this.closed = true;
        if (this.epoch === plan.generation && ms > 0 && ms < 1000) {
          this.time = ms;
          plan.sample(ms, this.epoch, this.adaptive);
        }
      }
    }
    if (this.closed || this.epoch !== plan.generation) this.time = null;
    stats.dynamicResolution = !this.closed;
    stats.viewGpuMs = this.time;
    stats.rayBudgetLevel = plan.level;
  }

  begin(plan: ViewBudget) {
    if (this.closed || this.pending) return false;
    if (this.epoch !== plan.generation) {
      this.epoch = plan.generation;
      this.interval = 4; // skip compilation and cold lighting history
    }
    if (this.interval-- > 0) return false;
    const started = this.source.begin();
    if (started === false) this.closed = true;
    if (!started) return false;
    this.interval = 5;
    return true;
  }

  end(adaptive?: boolean) {
    this.source.end();
    this.pending = true;
    // Always close the scope after an exception, but reject its partial work.
    if (adaptive === undefined) this.epoch = -1;
    this.adaptive = !!adaptive;
  }
}
