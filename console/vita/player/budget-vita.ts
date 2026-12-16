// PS Vita Generic O(N+M) Performance Budget & Closed-Loop Policy Solver (`VitaFrameBudget`).
// Mirrors ThreeRT Android's `DeviceProfile` + `FrameBudget` + `DrawLimits` architecture,
// calibrated for PS Vita hardware (`4x Cortex-A9 @ 444 MHz`, `SGX543MP4+ TBDR @ 222 MHz`,
// `90 MiB CDRAM`, `960x544 @ 60 Hz`).
//
// Never modifies simulation dt, game clock, physics, or gameplay logic.
// Separates QuickJS/CPU pressure from SGX543 GXM GPU pressure:
// - GPU-bound: steps internal 3D resolution along [272p, 360p, 408p, 454p, 544p] and bloom cadence.
// - CPU-bound: tightens native ARMv7 frustum/pixel-size culling (`detailPixels`, `instancePixels`)
//   and throttles DOM HUD projection cadence without unnecessarily blurring 3D resolution.

export type GraphicsPreference = "auto" | "quality" | "performance";

export interface VitaDrawLimits {
  detailPixels: number;
  instancePixels: number;
  localLights: number;
  particleLayers: number;
  hudSyncHz: number;
  maxTextureDim: number;
  omitDecorations?: readonly string[];
}

export interface VitaDeviceSpec {
  readonly id: "psvita-sgx543mp4";
  readonly cpuCores: 4;
  readonly cpuMhz: 444;
  readonly gpuMhz: 222;
  readonly isTBDR: true;
  readonly cdramBudgetBytes: number;
  readonly heights: readonly number[];
}

export const VITA_DEVICE_SPEC: VitaDeviceSpec = {
  id: "psvita-sgx543mp4",
  cpuCores: 4,
  cpuMhz: 444,
  gpuMhz: 222,
  isTBDR: true,
  cdramBudgetBytes: 80 * 1024 * 1024,
  heights: [272, 360, 408, 454, 544] as const,
};

export function widthForHeight(h: number): number {
  return (Math.round((h * 960) / 544) & ~1);
}

export interface BudgetSnapshot {
  preference: GraphicsPreference;
  targetFps: 30 | 60;
  width: number;
  height: number;
  bloomEnabled: boolean;
  detailPixels: number;
  instancePixels: number;
  hudSyncHz: number;
  maxTextureDim: number;
  cpu75Ms: number;
  gpu75Ms: number;
  frame75Ms: number;
  decision: string;
  windows: number;
}

function percentile75(buf: Float32Array, count: number): number {
  if (count <= 0) return 0;
  const slice = Array.from(buf.subarray(0, count)).sort((a, b) => a - b);
  return slice[Math.max(0, Math.floor((count * 3 - 1) / 4))]!;
}

export class VitaFrameBudget {
  private preference: GraphicsPreference;
  private baseLimits: VitaDrawLimits;
  private levelIndex: number;
  private floorIndex: number;
  private ceilingIndex: number;
  private normalMinIndex: number;
  private targetFps: 30 | 60;
  private bloomAllowed: boolean;
  private detailScale = 1.0;

  private readonly cpuSamples = new Float32Array(96);
  private readonly gpuSamples = new Float32Array(96);
  private readonly frameSamples = new Float32Array(96);
  private sampleCount = 0;
  private misses = 0;
  private windowStartMs = 0;
  private settleUntilMs = 0;
  private lastStampMs = 0;
  private upStreak = 0;
  private promoteStreak = 0;

  public cpu75Ms = 0;
  public gpu75Ms = 0;
  public frame75Ms = 0;
  public windows = 0;
  public decision = "start";

  constructor(
    preference: GraphicsPreference = "auto",
    customLimits?: Partial<VitaDrawLimits>,
  ) {
    this.preference = preference;
    this.baseLimits = this.defaultLimitsFor(preference, customLimits);
    const heights = VITA_DEVICE_SPEC.heights;
    this.ceilingIndex = heights.length - 1; // 544p

    if (preference === "quality") {
      this.targetFps = 30;
      this.levelIndex = 4; // 544p initial (steps to 454p/408p only if GPU > 30ms)
      this.normalMinIndex = 2; // 408p
      this.floorIndex = 1; // 360p
      this.bloomAllowed = true;
    } else if (preference === "performance") {
      this.targetFps = 30;
      this.levelIndex = 2; // 408p initial
      this.normalMinIndex = 1; // 360p
      this.floorIndex = 0; // 272p
      this.bloomAllowed = false;
    } else {
      // Auto: starts at 454p @ locked 30fps; promotes to 544p (and 60fps on light scenes) or steps down on heavy GPU load
      this.targetFps = 30;
      this.levelIndex = 3; // 454p
      this.normalMinIndex = 1; // 360p
      this.floorIndex = 0; // 272p
      this.bloomAllowed = true;
    }
  }

  private defaultLimitsFor(
    pref: GraphicsPreference,
    override?: Partial<VitaDrawLimits>,
  ): VitaDrawLimits {
    const base: VitaDrawLimits =
      pref === "quality"
        ? {
            detailPixels: 8,
            instancePixels: 12,
            localLights: 2,
            particleLayers: 1.5,
            hudSyncHz: 15,
            maxTextureDim: 512,
          }
        : pref === "performance"
          ? {
              detailPixels: 16,
              instancePixels: 22,
              localLights: 1,
              particleLayers: 0.8,
              hudSyncHz: 12,
              maxTextureDim: 256,
            }
          : {
              detailPixels: 11,
              instancePixels: 16,
              localLights: 1,
              particleLayers: 1.2,
              hudSyncHz: 15,
              maxTextureDim: 512,
            };
    return { ...base, ...override };
  }

  public setPreference(
    pref: GraphicsPreference,
    override?: Partial<VitaDrawLimits>,
  ): BudgetSnapshot {
    this.preference = pref;
    this.baseLimits = this.defaultLimitsFor(pref, override);
    this.detailScale = 1.0;
    if (pref === "quality") {
      this.targetFps = 30;
      this.levelIndex = 4;
      this.normalMinIndex = 2;
      this.floorIndex = 1;
      this.bloomAllowed = true;
    } else if (pref === "performance") {
      this.targetFps = 30;
      this.levelIndex = 2;
      this.normalMinIndex = 1;
      this.floorIndex = 0;
      this.bloomAllowed = false;
    } else {
      this.targetFps = 30;
      this.levelIndex = 3;
      this.normalMinIndex = 1;
      this.floorIndex = 0;
      this.bloomAllowed = true;
    }
    this.resetWindow("mode-" + pref);
    return this.snapshot();
  }

  public resetWindow(reason = "reset"): void {
    this.sampleCount = 0;
    this.misses = 0;
    this.windowStartMs = 0;
    this.settleUntilMs = 0;
    this.lastStampMs = 0;
    this.upStreak = 0;
    this.promoteStreak = 0;
    this.decision = reason;
  }

  public height(): number {
    return VITA_DEVICE_SPEC.heights[this.levelIndex]!;
  }

  public width(): number {
    return widthForHeight(this.height());
  }

  public snapshot(): BudgetSnapshot {
    const h = this.height();
    return {
      preference: this.preference,
      targetFps: this.targetFps,
      width: widthForHeight(h),
      height: h,
      bloomEnabled: this.bloomAllowed,
      detailPixels: +(this.baseLimits.detailPixels * this.detailScale).toFixed(1),
      instancePixels: +(this.baseLimits.instancePixels * this.detailScale).toFixed(1),
      hudSyncHz: this.detailScale > 1.25 ? 10 : this.baseLimits.hudSyncHz,
      maxTextureDim: this.baseLimits.maxTextureDim,
      cpu75Ms: +this.cpu75Ms.toFixed(2),
      gpu75Ms: +this.gpu75Ms.toFixed(2),
      frame75Ms: +this.frame75Ms.toFixed(2),
      decision: this.decision,
      windows: this.windows,
    };
  }

  /**
   * Observe one active 3D gameplay frame (do not call on idle 2D library menu frames).
   * Returns `true` when any native resolution / targetFps / cull-budget knob changed.
   */
  public observeFrame(
    nowMs: number,
    cpuMs: number,
    gpuMs: number,
    freeCdramBytes?: number,
  ): boolean {
    const gap = this.lastStampMs > 0 ? nowMs - this.lastStampMs : 0;
    if (this.lastStampMs === 0 || gap <= 0 || gap > 750) {
      this.lastStampMs = nowMs;
      this.windowStartMs = nowMs;
      this.sampleCount = 0;
      this.misses = 0;
      return false;
    }
    this.lastStampMs = nowMs;

    // Low CDRAM safeguard (< 10 MiB remaining): cap future decoded textures to 256px
    if (typeof freeCdramBytes === "number" && freeCdramBytes > 0 && freeCdramBytes < 10 * 1024 * 1024) {
      this.baseLimits.maxTextureDim = 256;
    }

    if (nowMs < this.settleUntilMs) return false;
    if (this.windowStartMs === 0) this.windowStartMs = nowMs;

    const periodMs = 1000 / this.targetFps;
    if (this.sampleCount < this.cpuSamples.length) {
      this.cpuSamples[this.sampleCount] = Math.max(0, cpuMs);
      this.gpuSamples[this.sampleCount] = Math.max(0, gpuMs);
      this.frameSamples[this.sampleCount] = gap;
      this.sampleCount++;
    }
    if (gap > periodMs * 1.18) {
      this.misses++;
    }

    const elapsed = nowMs - this.windowStartMs;
    if (elapsed < 850 || (this.sampleCount < 14 && elapsed < 1500)) {
      return false;
    }

    const count = this.sampleCount;
    const misses = this.misses;
    this.cpu75Ms = percentile75(this.cpuSamples, count);
    this.gpu75Ms = percentile75(this.gpuSamples, count);
    this.frame75Ms = percentile75(this.frameSamples, count);
    this.sampleCount = 0;
    this.misses = 0;
    this.windowStartMs = nowMs;
    this.windows++;

    const late = misses * 7 >= count;

    // 1. Demote 60 -> 30 fps if 60 fps is unsustainable
    if (this.targetFps === 60 && (late || this.cpu75Ms > 15.2 || this.gpu75Ms > 15.2)) {
      return this.commitChange(this.levelIndex, 30, this.detailScale, "sustain-30", nowMs);
    }

    const goalMs = periodMs * 0.84; // 28.0 ms @ 30fps, 14.0 ms @ 60fps
    const cpuHeavy = this.cpu75Ms > goalMs || (late && this.cpu75Ms >= this.gpu75Ms);
    const gpuHeavy = this.gpu75Ms > goalMs * 1.06 || (late && this.gpu75Ms > goalMs * 0.88);

    // 2. CPU-bound branch: tighten native culling & HUD cadence WITHOUT blurring resolution!
    if (cpuHeavy && !gpuHeavy && this.detailScale < 1.85) {
      const nextScale = Math.min(1.85, +(this.detailScale + 0.25).toFixed(2));
      return this.commitChange(this.levelIndex, this.targetFps, nextScale, "cpu-cull", nowMs);
    }

    // 3. GPU-bound branch: step internal resolution down cleanly using pixel-area prediction
    if (gpuHeavy) {
      const strained = this.levelIndex <= this.normalMinIndex && late && this.gpu75Ms > periodMs;
      const minIdx = strained ? this.floorIndex : Math.min(this.levelIndex, this.normalMinIndex);
      if (this.levelIndex > minIdx) {
        let next = this.levelIndex - 1;
        if (this.gpu75Ms > 0) {
          const wanted = this.height() * Math.sqrt(goalMs / this.gpu75Ms);
          while (next > minIdx && this.levelIndex - next < 2 && VITA_DEVICE_SPEC.heights[next]! > wanted) {
            next--;
          }
        }
        return this.commitChange(next, this.targetFps, this.detailScale, "gpu-scale", nowMs);
      }
      // At resolution floor and still GPU-heavy: shed bloom if enabled in Auto
      if (this.preference === "auto" && this.bloomAllowed) {
        this.bloomAllowed = false;
        return this.commitChange(this.levelIndex, this.targetFps, this.detailScale, "gpu-nobloom", nowMs);
      }
    }

    // 4. Headroom recovery: relax CPU culling or grow resolution / frame rate conservatively
    if (!late && this.frame75Ms <= periodMs * 1.06) {
      if (this.detailScale > 1.0 && this.cpu75Ms < goalMs * 0.72) {
        const nextScale = Math.max(1.0, +(this.detailScale - 0.2).toFixed(2));
        return this.commitChange(this.levelIndex, this.targetFps, nextScale, "cpu-detail", nowMs);
      }
      if (this.levelIndex < this.ceilingIndex && this.cpu75Ms < goalMs * 0.88) {
        const nextH = VITA_DEVICE_SPEC.heights[this.levelIndex + 1]!;
        const curH = this.height();
        const predictedGpu = this.gpu75Ms * ((nextH * nextH) / (curH * curH));
        if (predictedGpu < goalMs * 0.86) {
          if (++this.upStreak >= 2) {
            return this.commitChange(this.levelIndex + 1, this.targetFps, this.detailScale, "gpu-detail", nowMs);
          }
        } else {
          this.upStreak = 0;
        }
      } else {
        this.upStreak = 0;
      }

      // Promote to 60 fps in Auto/Performance ONLY when genuinely light (< 11.2 ms both CPU & GPU)
      if (
        this.targetFps === 30 &&
        this.preference !== "quality" &&
        this.levelIndex >= 2 &&
        this.cpu75Ms > 0 &&
        Math.max(this.cpu75Ms, this.gpu75Ms) < 11.2
      ) {
        if (++this.promoteStreak >= 3) {
          return this.commitChange(this.levelIndex, 60, this.detailScale, "promote-60", nowMs);
        }
      } else {
        this.promoteStreak = 0;
      }
    } else {
      this.upStreak = 0;
      this.promoteStreak = 0;
    }

    return false;
  }

  private commitChange(
    nextLevel: number,
    nextFps: 30 | 60,
    nextDetailScale: number,
    why: string,
    nowMs: number,
  ): boolean {
    this.levelIndex = nextLevel;
    this.targetFps = nextFps;
    this.detailScale = nextDetailScale;
    this.decision = why;
    this.upStreak = 0;
    this.promoteStreak = 0;
    this.settleUntilMs = nowMs + 320;
    return true;
  }
}
