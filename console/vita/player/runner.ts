// Generic ThreeRT PlayStation Vita Game Session Runner (`VitaGameRunner`).
// Loads any verified `VITA_CATALOG_GAMES` title into QuickJS + Linkedom + hardware GXM,
// translates PS Vita buttons/sticks/triggers/touch into `Controller` (`android/catalog/controls.ts`),
// supports automated `Trial` gameplay verification (`android/catalog/trial.ts`), and drives
// `VitaFrameBudget` (`Auto` / `Quality` / `Performance`) closed-loop hardware policy.

import { BTN } from "@pocketjs/framework/input";
import { Controller } from "../../../android/catalog/controls.ts";
import { Trial, type TrialStatus } from "../../../android/catalog/trial.ts";
import { moduleLoader, type Modules, withEdits } from "../../../android/runtime/modules.ts";
import {
  VITA_CATALOG_GAMES,
  VITA_MODULE_PLANS,
} from "../catalog/generated-plans.ts";
import { resolveVitaTuning, type VitaSceneTuning } from "../tuning/profiles.ts";
import {
  type BudgetSnapshot,
  type GraphicsPreference,
  VitaFrameBudget,
} from "./budget-vita.ts";
import { installVitaThreeHooks, resetVitaThreeHooks } from "./vita-three.ts";
import {
  dispatchVitaCanvasTouch,
  installGameDom,
  installVitaBasePolyfills,
  isDomElementVisible,
  resetVitaWebSession,
  tickVitaWebSession,
  utf8Decode,
  vitaNowMs,
} from "./web-env.ts";

export type VitaCatalogEntry = (typeof VITA_CATALOG_GAMES)[number];

export type SessionPhase =
  | "idle"
  | "booting"
  | "running"
  | "room_required"
  | "error";

export interface VitaSessionState {
  phase: SessionPhase;
  slug: string;
  title: string;
  bootStage: string;
  bootProgress: number;
  errorMessage: string;
  fps: number;
  cpuMs: number;
  gpuMs: number;
  frameMs: number;
  draws: number;
  triangles: number;
  culledClusters: number;
  culledInstances: number;
  vramMb: number;
  budget: BudgetSnapshot;
  trial: TrialStatus | null;
}

export interface VitaTouchPoint {
  id: number;
  x: number;
  y: number;
  hit?: number;
}

const g = globalThis as any;

export class VitaGameRunner {
  private epoch = 0;
  private activeGame: VitaCatalogEntry | null = null;
  private phase: SessionPhase = "idle";
  private bootStage = "";
  private bootProgress = 0;
  private errorMessage = "";

  private preference: GraphicsPreference = "auto";
  private budget = new VitaFrameBudget("auto");
  private tuning: VitaSceneTuning | undefined = undefined;

  private animLoop: ((timeMs: number) => void) | null = null;
  private controller: Controller | null = null;
  private trial: Trial | null = null;

  private prevButtons = 0;
  private syncButtonsNextFrame = true;
  private selectChordUsed = false;
  private prevTouches = new Map<number, { x: number; y: number }>();
  private loadingCleared = false;

  private fps = 30;
  private fpsFrames = 0;
  private fpsWindowStartMs = 0;
  private lastCpuMs = 0;
  private lastGpuMs = 0;
  private lastFrameMs = 33.3;
  private lastDraws = 0;
  private lastTriangles = 0;
  private lastCulledClusters = 0;
  private lastCulledInstances = 0;
  private lastVramMb = 0;
  private telemetryCounter = 0;

  public getPreference(): GraphicsPreference {
    return this.preference;
  }

  public getActiveGame(): VitaCatalogEntry | null {
    return this.activeGame;
  }

  public getPhase(): SessionPhase {
    return this.phase;
  }

  public setPreference(next: GraphicsPreference): BudgetSnapshot {
    this.preference = next;
    this.tuning = resolveVitaTuning(this.activeGame?.entrySha256, next);
    const snap = this.budget.setPreference(next, this.tuning?.drawLimits);
    this.applyHardwareBudget(snap);
    return snap;
  }

  private applyHardwareBudget(snap: BudgetSnapshot): void {
    const gxm = g.__gxm3d;
    if (!gxm) return;
    gxm.setTargetFps?.(snap.targetFps);
    gxm.setRenderScale?.(snap.width, snap.height);
    gxm.setCullBudget?.(snap.detailPixels, snap.instancePixels);
    const b = this.tuning?.bloom;
    if (b && snap.bloomEnabled && b.enabled) {
      gxm.setBloom?.(true, b.threshold, b.intensity);
    } else if (!snap.bloomEnabled || (b && !b.enabled)) {
      gxm.setBloom?.(false, b?.threshold ?? 0.72, 0.0);
    }
  }

  public stopToLibrary(): void {
    this.epoch++;
    this.teardownActiveSession();
    this.activeGame = null;
    this.phase = "idle";
    this.bootStage = "";
    this.bootProgress = 0;
    this.errorMessage = "";
    const gxm = g.__gxm3d;
    gxm?.setTargetFps?.(60);
    gxm?.setRenderScale?.(960, 544);
    gxm?.setGuestTelemetry?.(
      JSON.stringify({
        mode: "library",
        preference: this.preference,
      }),
    );
  }

  private teardownActiveSession(): void {
    try {
      this.trial?.stop("Session ended");
    } catch {}
    this.trial = null;
    try {
      this.controller?.reset();
    } catch {}
    this.controller = null;
    this.animLoop = null;
    this.prevButtons = 0;
    this.syncButtonsNextFrame = true;
    this.selectChordUsed = false;
    this.prevTouches.clear();
    this.loadingCleared = false;
    resetVitaThreeHooks();
    resetVitaWebSession();
    g.__gxm3d?.resetResources?.();
    g.__gxm3d?.gc?.();
  }

  public startTrial(): TrialStatus | null {
    if (!this.trial) return null;
    return this.trial.start();
  }

  public stopTrial(reason = "Stopped by player"): void {
    this.trial?.stop(reason);
  }

  public async launch(
    slug: string,
    opts: { preference?: GraphicsPreference; autoTrial?: boolean } = {},
  ): Promise<void> {
    const myEpoch = ++this.epoch;
    this.teardownActiveSession();

    const game = VITA_CATALOG_GAMES.find((entry) => entry.slug === slug) ?? null;
    if (!game) {
      this.activeGame = null;
      this.phase = "error";
      this.errorMessage = `Unknown catalog title: ${slug}`;
      return;
    }

    if (opts.preference) {
      this.preference = opts.preference;
    }
    this.activeGame = game;
    this.errorMessage = "";
    this.bootStage = "Preparing hardware context";
    this.bootProgress = 0.08;
    this.fps = 30;
    this.fpsFrames = 0;
    this.fpsWindowStartMs = vitaNowMs();

    if (game.roomRequired) {
      this.phase = "room_required";
      this.bootStage = "Two-player online room required";
      this.bootProgress = 1;
      this.publishTelemetry();
      return;
    }

    this.phase = "booting";
    this.tuning = resolveVitaTuning(game.entrySha256, this.preference);
    this.budget = new VitaFrameBudget(this.preference, this.tuning?.drawLimits);
    const initialSnap = this.budget.snapshot();
    this.applyHardwareBudget(initialSnap);

    installVitaBasePolyfills();
    installVitaThreeHooks({
      onAnimationLoop: (cb) => {
        if (this.epoch === myEpoch) {
          this.animLoop = cb;
        }
      },
      getMaxTextureDim: () => this.budget.snapshot().maxTextureDim,
      getTuning: () => this.tuning,
      isBloomAllowed: () => this.budget.snapshot().bloomEnabled,
    });

    try {
      this.bootStage = "Loading index document";
      this.bootProgress = 0.18;
      this.publishTelemetry();
      const htmlResp = await g.fetch(game.playUrl);
      if (this.epoch !== myEpoch) return;
      if (!htmlResp.ok) {
        throw new Error(`HTTP ${htmlResp.status} fetching ${game.playUrl}`);
      }
      const htmlText = await htmlResp.text();
      if (this.epoch !== myEpoch) return;

      this.bootStage = "Initializing DOM & controls";
      this.bootProgress = 0.35;
      const doc = installGameDom(
        htmlText,
        game.playUrl,
        game.slug,
        () => this.budget.snapshot().maxTextureDim,
      );

      this.controller = new Controller(game as any);
      this.trial = new Trial(this.controller);

      const basePlans = VITA_MODULE_PLANS[game.slug];
      if (!basePlans) {
        throw new Error(`Missing verified module plan for ${game.slug}`);
      }
      let plans: Modules = basePlans;
      if (this.tuning?.moduleEdits) {
        const merged: Modules = { ...basePlans };
        for (const [modPath, extra] of Object.entries(this.tuning.moduleEdits)) {
          if (merged[modPath] && extra.length > 0) {
            merged[modPath] = withEdits(merged[modPath]!, [...extra]);
          }
        }
        plans = merged;
      }

      this.bootStage = "Compiling & evaluating Three.js module";
      this.bootProgress = 0.55;
      this.publishTelemetry();
      g.__gxm3d?.gc?.();
      const loader = moduleLoader(game.playUrl, plans, async (url: string, expectedSha: string) => {
        let resp: any = await g.fetch(url);
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status} loading module ${url}`);
        }
        let bytes: Uint8Array | null = await resp.bytes();
        resp = null;
        if (expectedSha && g.__gxm3d?.sha256Hex) {
          const actualSha = g.__gxm3d.sha256Hex(bytes) as string;
          if (actualSha !== expectedSha) {
            throw new Error(`SHA-256 mismatch for ${url}`);
          }
        }
        const decoded = g.__gxm3d?.utf8Decode
          ? (g.__gxm3d.utf8Decode(bytes!) as string)
          : utf8Decode(bytes!);
        bytes = null;
        this.bootStage = `Evaluating ${url.split("/").pop() ?? "module"}`;
        this.publishTelemetry();
        return decoded;
      });

      await loader(game.entry);
      g.__gxm3d?.gc?.();
      if (this.epoch !== myEpoch) return;

      (doc as any).readyState = "complete";
      doc.dispatchEvent(new g.Event("DOMContentLoaded", { bubbles: true }));
      g.dispatchEvent(new g.Event("load"));

      this.phase = "running";
      this.bootStage = "Ready";
      this.bootProgress = 1.0;

      if (opts.autoTrial && this.trial) {
        this.trial.start();
      }
      this.publishTelemetry();
    } catch (err: any) {
      if (this.epoch !== myEpoch) return;
      const msg = err?.stack || err?.message || String(err);
      console.error(`[VitaGameRunner] Launch error in ${game.slug}:`, msg);
      this.phase = "error";
      this.errorMessage = String(err?.message ?? err).slice(0, 260);
      this.publishTelemetry();
    }
  }

  /**
   * Steps one hardware frame while a title is booting or running.
   * Returns `true` if the player requested toggling the Quick System Menu (short `SELECT` press).
   */
  public stepFrame(
    nowMs: number,
    buttons: number,
    lx: number,
    ly: number,
    rx: number,
    ry: number,
    touches: readonly VitaTouchPoint[],
    menuOpen: boolean,
  ): boolean {
    const gxm = g.__gxm3d;
    if (this.syncButtonsNextFrame) {
      this.prevButtons = buttons;
      this.syncButtonsNextFrame = false;
    }
    const pressed = buttons & ~this.prevButtons;
    const released = ~buttons & this.prevButtons;
    const prevBtn = this.prevButtons;
    this.prevButtons = buttons;

    let toggleMenu = false;

    // Detect `SELECT` chord vs short tap:
    // - Holding `SELECT + L` / `SELECT + R` triggers secondary shoulder `l1`/`r1` without opening menu.
    // - Releasing `SELECT` cleanly (without chord) or pressing `START + SELECT` toggles Quick Menu.
    if (pressed & BTN.SELECT) {
      this.selectChordUsed = false;
    }
    if ((buttons & BTN.SELECT) && (pressed & (BTN.LTRIGGER | BTN.RTRIGGER | BTN.START))) {
      this.selectChordUsed = true;
      if (pressed & BTN.START) {
        toggleMenu = true;
      }
    }
    if ((released & BTN.SELECT) && !this.selectChordUsed) {
      toggleMenu = true;
    }

    if (this.phase === "idle" || this.phase === "room_required") {
      return toggleMenu;
    }

    if (!menuOpen && this.controller && this.activeGame) {
      this.forwardInputs(buttons, prevBtn, lx, ly, rx, ry, touches);
    }

    // Read loading progress from `#loading` only until `#loading` clears after boot
    let loadingVisible = false;
    if (!this.loadingCleared) {
      const loadingEl = g.document?.getElementById?.("loading");
      if (loadingEl && isDomElementVisible(loadingEl)) {
        loadingVisible = true;
        const pRaw = loadingEl.style?.getPropertyValue?.("--progress");
        const pNum = pRaw ? Number(pRaw) : NaN;
        if (Number.isFinite(pNum) && pNum > 0) {
          this.bootProgress = Math.max(this.bootProgress, Math.min(0.99, pNum));
        }
        const stg =
          loadingEl.dataset?.stage ||
          loadingEl.querySelector?.("p, [data-text], .loading-text")?.textContent?.trim() ||
          "Loading assets";
        if (stg) {
          this.bootStage = String(stg).replace(/\s+/g, " ").slice(0, 64);
        }
      } else if (this.phase === "running") {
        this.loadingCleared = true;
      }
    }

    // Advance timers, fetches, textures, rAF, and `renderer.setAnimationLoop`
    const t0 = vitaNowMs();
    tickVitaWebSession(nowMs, menuOpen ? null : this.animLoop);
    const jsCpuMs = Math.max(0, vitaNowMs() - t0);
    this.lastCpuMs = jsCpuMs;

    // Read native GXM frame timing & geometry/culling counters
    const timing = gxm?.getFrameTiming?.() as
      | {
          advanceUs?: number;
          renderUs?: number;
          gpuWaitUs?: number;
          frameUs?: number;
          freeCdramBytes?: number;
          freeUserBytes?: number;
        }
      | undefined;
    const stats = gxm?.getStats?.() as
      | {
          triangles: number;
          drawCalls: number;
          vramBytes: number;
          renderMs?: number;
          tvWidth?: number;
          tvHeight?: number;
          culledClusters?: number;
          culledInstances?: number;
        }
      | undefined;

    if (stats) {
      this.lastDraws = stats.drawCalls ?? 0;
      this.lastTriangles = stats.triangles ?? 0;
      this.lastCulledClusters = stats.culledClusters ?? 0;
      this.lastCulledInstances = stats.culledInstances ?? 0;
      this.lastVramMb = +((stats.vramBytes ?? 0) / (1024 * 1024)).toFixed(1);
      if (typeof stats.renderMs === "number") {
        this.lastGpuMs = stats.renderMs;
      }
    }
    if (timing && typeof timing.frameUs === "number" && timing.frameUs > 0) {
      this.lastFrameMs = timing.frameUs / 1000;
    }

    this.fpsFrames++;
    const winElapsed = nowMs - this.fpsWindowStartMs;
    if (winElapsed >= 500) {
      this.fps = Math.max(1, Math.min(60, Math.round((this.fpsFrames * 1000) / winElapsed)));
      this.fpsFrames = 0;
      this.fpsWindowStartMs = nowMs;
    }

    // Feed closed-loop VitaFrameBudget during active gameplay once `#loading` has cleared!
    const gameplayReady =
      this.phase === "running" &&
      !menuOpen &&
      !loadingVisible &&
      (this.lastDraws > 0 || this.animLoop !== null);

    if (gameplayReady) {
      const freeCdram =
        typeof timing?.freeCdramBytes === "number"
          ? timing.freeCdramBytes
          : stats
            ? Math.max(0, 84 * 1024 * 1024 - (stats.vramBytes ?? 0))
            : undefined;
      if (this.budget.observeFrame(nowMs, jsCpuMs, this.lastGpuMs, freeCdram)) {
        this.applyHardwareBudget(this.budget.snapshot());
      }
    }

    this.telemetryCounter++;
    if (this.telemetryCounter >= 18) {
      this.telemetryCounter = 0;
      this.publishTelemetry();
    }

    return toggleMenu;
  }

  private forwardInputs(
    buttons: number,
    prevButtons: number,
    lx: number,
    ly: number,
    rx: number,
    ry: number,
    touches: readonly VitaTouchPoint[],
  ): void {
    const ctrl = this.controller!;
    const controls = this.activeGame!.controls as Record<string, any>;
    const changed = buttons ^ prevButtons;

    // Intentional face/menu button press (or large physical stick deflection) stops Trial cleanly;
    // ignore virtual D-pad bits (`UP/DOWN/LEFT/RIGHT`) from Vita resting analog stick drift.
    const manualMask = BTN.CROSS | BTN.CIRCLE | BTN.SQUARE | BTN.TRIANGLE | BTN.START;
    if (this.trial?.running) {
      if ((buttons & ~prevButtons & manualMask) !== 0) {
        this.trial.stop("Manual gamepad input");
      } else if (Math.hypot(lx, ly) > 0.65 || Math.hypot(rx, ry) > 0.65) {
        this.trial.stop("Manual stick input");
      }
    }

    const emitBtn = (mask: number, code: any) => {
      if (changed & mask) {
        ctrl.input({ type: "button", code, down: (buttons & mask) !== 0 });
      }
    };

    emitBtn(BTN.CROSS, "a");
    emitBtn(BTN.CIRCLE, "b");
    emitBtn(BTN.SQUARE, "x");
    emitBtn(BTN.TRIANGLE, "y");
    emitBtn(BTN.UP, "up");
    emitBtn(BTN.DOWN, "down");
    emitBtn(BTN.LEFT, "left");
    emitBtn(BTN.RIGHT, "right");
    emitBtn(BTN.START, "start");

    // Smart Vita L/R shoulder mapping:
    // Primary L/R binds to `l2`/`r2` when present (Gas/Brake/Throw/Orbit), otherwise `l1`/`r1`.
    // Holding `SELECT + L/R` triggers secondary `l1`/`r1` (PrevCar/NextCar/Zoom).
    const selectHeld = (buttons & BTN.SELECT) !== 0;
    const primaryL = "l2" in controls ? "l2" : "l1";
    const primaryR = "r2" in controls ? "r2" : "r1";
    if (changed & BTN.LTRIGGER) {
      const down = (buttons & BTN.LTRIGGER) !== 0;
      const code = selectHeld && "l1" in controls ? "l1" : primaryL;
      ctrl.input({ type: "button", code: code as any, down });
      if (!down && primaryL !== "l1" && "l1" in controls) {
        ctrl.input({ type: "button", code: "l1", down: false });
      }
    }
    if (changed & BTN.RTRIGGER) {
      const down = (buttons & BTN.RTRIGGER) !== 0;
      const code = selectHeld && "r1" in controls ? "r1" : primaryR;
      ctrl.input({ type: "button", code: code as any, down });
      if (!down && primaryR !== "r1" && "r1" in controls) {
        ctrl.input({ type: "button", code: "r1", down: false });
      }
    }

    if (!this.trial?.running || Math.hypot(lx, ly) > 0.45 || Math.hypot(rx, ry) > 0.45) {
      ctrl.input({
        type: "axis",
        lx,
        ly,
        rx,
        ry,
      });
    }

    // Forward front touchscreen contacts not claimed by PocketJS HUD buttons (`!t.hit`).
    // PocketJS touch coordinates are logical 480x272; web canvas coordinates are 960x544 (2x Retina).
    const currentIds = new Set<number>();
    for (let i = 0; i < touches.length; i++) {
      const t = touches[i]!;
      if (t.hit) continue;
      const cx = Math.max(0, Math.min(959, Math.round(t.x * 2)));
      const cy = Math.max(0, Math.min(543, Math.round(t.y * 2)));
      currentIds.add(t.id);
      const prev = this.prevTouches.get(t.id);
      if (!prev) {
        if (this.trial?.running) this.trial.stop("Manual touch input");
        this.prevTouches.set(t.id, { x: cx, y: cy });
        dispatchVitaCanvasTouch("down", t.id, cx, cy);
      } else if (Math.abs(cx - prev.x) >= 1 || Math.abs(cy - prev.y) >= 1) {
        prev.x = cx;
        prev.y = cy;
        dispatchVitaCanvasTouch("move", t.id, cx, cy);
      }
    }
    for (const [id, pos] of [...this.prevTouches.entries()]) {
      if (!currentIds.has(id)) {
        this.prevTouches.delete(id);
        dispatchVitaCanvasTouch("up", id, pos.x, pos.y);
      }
    }
  }

  public getState(): VitaSessionState {
    return {
      phase: this.phase,
      slug: this.activeGame?.slug ?? "",
      title: this.activeGame?.title ?? "",
      bootStage: this.bootStage,
      bootProgress: this.bootProgress,
      errorMessage: this.errorMessage,
      fps: this.fps,
      cpuMs: +this.lastCpuMs.toFixed(2),
      gpuMs: +this.lastGpuMs.toFixed(2),
      frameMs: +this.lastFrameMs.toFixed(2),
      draws: this.lastDraws,
      triangles: this.lastTriangles,
      culledClusters: this.lastCulledClusters,
      culledInstances: this.lastCulledInstances,
      vramMb: this.lastVramMb,
      budget: this.budget.snapshot(),
      trial: this.trial ? { ...this.trial.status } : null,
    };
  }

  public publishTelemetry(): void {
    const st = this.getState();
    g.__gxm3d?.setGuestTelemetry?.(
      JSON.stringify({
        mode: "game",
        phase: st.phase,
        slug: st.slug,
        bootStage: st.bootStage,
        error: st.errorMessage || undefined,
        fps: st.fps,
        cpuMs: st.cpuMs,
        gpuMs: st.gpuMs,
        frameMs: st.frameMs,
        draws: st.draws,
        tris: st.triangles,
        culledC: st.culledClusters,
        culledI: st.culledInstances,
        vramMb: st.vramMb,
        res: `${st.budget.width}x${st.budget.height}`,
        pref: st.budget.preference,
        targetFps: st.budget.targetFps,
        cpu75: st.budget.cpu75Ms,
        gpu75: st.budget.gpu75Ms,
        frame75: st.budget.frame75Ms,
        decision: st.budget.decision,
        trial: st.trial
          ? {
              phase: st.trial.phase,
              reason: st.trial.reason,
              rounds: st.trial.rounds,
              activity: st.trial.activity,
            }
          : undefined,
      }),
    );
  }
}
