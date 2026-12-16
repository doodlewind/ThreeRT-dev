// ThreeRT for PlayStation Vita:
// - Unified Library for all Meshy Land catalog games + Orbit Foundry (Hardware GXM Showcase)
// - Closed-loop VitaFrameBudget (`Auto` / `Quality` / `Performance`)
// - Generic Linkedom -> PocketJS 2x Retina (`960x544`) HUD & Quick System Menu
// - Remote USB `control.json` automation for hardware benchmarking & GXM capture

import "../player/early-globals.ts";
import * as THREE from "three";
import { createSignal, For, Show } from "solid-js";
import { mount } from "@pocketjs/framework";
import { Text, View } from "@pocketjs/framework/components";
import { BTN, touches } from "@pocketjs/framework/input";
import { analogX, analogY, onFrame } from "@pocketjs/framework/lifecycle";
import { ConsoleRenderer } from "../../js/renderer.ts";
import { createHdriPresets, createShowcaseDemos } from "../../showcase/demos.ts";
import { VITA_CATALOG_GAMES } from "../catalog/generated-plans.ts";
import type { GraphicsPreference } from "../player/budget-vita.ts";
import { VitaGameRunner } from "../player/runner.ts";
import {
  DomHudOverlay,
  EMPTY_DOM_HUD,
  type ProjectedDomHud,
  sampleProjectedDomHud,
  sanitizeHudText,
} from "./dom-hud.tsx";

type AppMode = "library" | "game" | "showcase";

interface LibraryItem {
  readonly kind: "game" | "showcase";
  readonly slug: string;
  readonly title: string;
  readonly shortTitle: string;
  readonly author: string;
  readonly genre: string;
  readonly roomRequired: boolean;
  readonly hint: string;
  readonly start: string;
}

interface RemoteControlCommand {
  seq?: number;
  cmd?: "launch" | "library" | "showcase" | "quality" | "trial" | "hud";
  slug?: string;
  quality?: GraphicsPreference;
  mode?: GraphicsPreference;
  trial?: boolean;
  action?: "start" | "stop";
  showPerf?: boolean;
  visible?: boolean;
  demo?: number;
  hdri?: number;
  yaw?: number;
  pitch?: number;
  distance?: number;
  bloom?: boolean;
  mirror?: boolean;
  hud?: boolean;
  autoRotate?: boolean;
  simTime?: number;
}

/** Translate controller hints from Xbox labels into native PlayStation Vita button names. */
function toVitaControlText(text: string): string {
  return sanitizeHudText(
    text
      .replace(/\bRT\b/g, "R")
      .replace(/\bLT\b/g, "L")
      .replace(/\bRB\b/g, "Select+R")
      .replace(/\bLB\b/g, "Select+L")
      .replace(/\bPress A\b/g, "Press Cross")
      .replace(/\bHold A\b/g, "Hold Cross")
      .replace(/\bthen A\b/g, "then Cross")
      .replace(/\band A\b/g, "and Cross")
      .replace(/^A\b/g, "Cross")
      .replace(/-\s*A\b/g, "- Cross")
      .replace(/\bPress B\b/g, "Press Circle")
      .replace(/\sB pauses\b/g, " Circle pauses")
      .replace(/\bX\s+(drifts|toggles|restarts)\b/g, "Square $1")
      .replace(/\bX to\b/g, "Square to")
      .replace(/\bpress Y\b/gi, "press Triangle")
      .replace(/\bY\s+(boosts|for)\b/g, "Triangle $1"),
    180,
  );
}

const LIBRARY_ITEMS: readonly LibraryItem[] = [
  ...VITA_CATALOG_GAMES.map((g) => ({
    kind: "game" as const,
    slug: g.slug,
    title: sanitizeHudText(g.title, 44),
    shortTitle: sanitizeHudText(g.shortTitle, 24),
    author: sanitizeHudText(g.author, 24),
    genre: sanitizeHudText(g.genre, 18),
    roomRequired: !!g.roomRequired,
    hint: toVitaControlText(g.hint),
    start: toVitaControlText(g.start),
  })),
  {
    kind: "showcase",
    slug: "orbit-foundry-showcase",
    title: "Orbit Foundry - GXM Hardware Showcase",
    shortTitle: "Orbit Foundry",
    author: "ThreeRT",
    genre: "benchmark",
    roomRequired: false,
    hint: "L / R switches scenes - Left stick orbits - Triangle toggles Bloom - Circle cycles HDRI",
    start: "Five native SGX543MP4+ GXM & 3x Cortex-A9 scenes including DamagedHelmet, Marching Cubes Liquid Metal, and 16K Cosmos.",
  },
];

const GRAPHICS_MODES: readonly { id: GraphicsPreference; label: string }[] = [
  { id: "auto", label: "Auto" },
  { id: "quality", label: "Quality" },
  { id: "performance", label: "Performance" },
];

const LIBRARY_SKY = new Float32Array([
  0.03, 0.05, 0.11, 0,
  0.06, 0.10, 0.19, 0,
  0.02, 0.03, 0.06, 0,
  0.35, 0.45, -0.82, 0.0,
  0.20, 0.35, 0.60, 0,
]);
const IDENT_VP = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);
const ZERO_CAM = new Float32Array([0, 0, 0, 1]);

function App() {
  const gxm = (globalThis as any).__gxm3d;
  const runner = new VitaGameRunner();

  const [appMode, setAppMode] = createSignal<AppMode>("library");
  const [selectedIdx, setSelectedIdx] = createSignal(0);
  const [graphicsPref, setGraphicsPref] = createSignal<GraphicsPreference>("auto");
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [menuCursor, setMenuCursor] = createSignal(0);
  const [showPerf, setShowPerf] = createSignal(true);
  const [hudVisible, setHudVisible] = createSignal(true);

  // Live Game HUD signals
  const [domHud, setDomHud] = createSignal<ProjectedDomHud>(EMPTY_DOM_HUD);
  const [gamePhase, setGamePhase] = createSignal("idle");
  const [gameTitle, setGameTitle] = createSignal("");
  const [bootStage, setBootStage] = createSignal("");
  const [bootProgress, setBootProgress] = createSignal(0);
  const [errorMessage, setErrorMessage] = createSignal("");
  const [fps, setFps] = createSignal(30);
  const [resLabel, setResLabel] = createSignal("454p");
  const [gpuMs, setGpuMs] = createSignal(0);
  const [cpuMs, setCpuMs] = createSignal(0);
  const [draws, setDraws] = createSignal(0);
  const [triangles, setTriangles] = createSignal(0);
  const [vramMb, setVramMb] = createSignal("0.0");
  const [trialLabel, setTrialLabel] = createSignal("");

  // Showcase state (lazily created so games get 100% of CDRAM)
  let showcaseRenderer: ConsoleRenderer | null = null;
  let showcaseHdris: ReturnType<typeof createHdriPresets> | null = null;
  let showcaseDemos: ReturnType<typeof createShowcaseDemos> | null = null;
  const showcaseCamera = new THREE.PerspectiveCamera(46, 960 / 544, 0.15, 95);
  const [demoIndex, setDemoIndex] = createSignal(0);
  const [demoTitle, setDemoTitle] = createSignal("Orbit Foundry");
  const [bloomOn, setBloomOn] = createSignal(true);
  const [mirrorOn, setMirrorOn] = createSignal(true);
  const [autoRotate, setAutoRotate] = createSignal(true);
  const [spuMs, setSpuMs] = createSignal("0.0");
  const [pointsCount, setPointsCount] = createSignal(0);

  let activeDemoIdx = 0;
  let activeHdriIdx = 0;
  let yaw = 0.5;
  let pitch = 0.25;
  let distance = 4.5;
  let targetY = 0;
  let simTime = 0;
  let lastTouchId = -1;
  let lastTouchX = 0;
  let lastTouchY = 0;

  let prevShellButtons = 0;
  let stickNavCooldownMs = 0;
  let lastFrameMs = gxm?.nowMs ? gxm.nowMs() : Date.now();
  let lastHudSyncMs = 0;
  let lastDomFingerprint = "";
  let lastControlRaw = "";
  let hasLoadedGameInVm = false;
  let fpsCounter = 0;
  let fpsTimerMs = lastFrameMs;

  const ensureShowcase = () => {
    if (showcaseRenderer && showcaseDemos && showcaseHdris) return;
    gxm?.resetResources?.();
    gxm?.setTargetFps?.(30);
    gxm?.setRenderScale?.(960, 544);
    showcaseRenderer = new ConsoleRenderer();
    showcaseRenderer.toneMappingExposure = 1.06;
    showcaseHdris = createHdriPresets();
    showcaseDemos = createShowcaseDemos(showcaseRenderer, showcaseHdris);
    selectShowcaseDemo(0);
  };

  const teardownShowcase = () => {
    showcaseDemos = null;
    showcaseHdris = null;
    showcaseRenderer = null;
    gxm?.resetResources?.();
  };

  const selectShowcaseDemo = (next: number) => {
    if (!showcaseDemos || !showcaseHdris) return;
    activeDemoIdx = ((next % showcaseDemos.length) + showcaseDemos.length) % showcaseDemos.length;
    setDemoIndex(activeDemoIdx);
    const d = showcaseDemos[activeDemoIdx]!;
    setDemoTitle(
      d.id === "mercury"
        ? "3xA9 Liquid Metal (Marching Cubes)"
        : d.id === "galaxy"
          ? "Living Earth & 16K Cosmos"
          : d.title,
    );
    yaw = d.defaultYaw;
    pitch = d.defaultPitch;
    distance = d.defaultDistance;
    targetY = d.targetY;
    if (d.id === "mercury") {
      activeHdriIdx = 1;
      d.applyHdri?.(showcaseHdris[1]!);
    } else if (d.id === "helmet" || d.id === "matgrid") {
      activeHdriIdx = 0;
      d.applyHdri?.(showcaseHdris[0]!);
    }
  };

  const cycleGraphicsPref = (dir = 1) => {
    const idx = GRAPHICS_MODES.findIndex((m) => m.id === graphicsPref());
    const next = GRAPHICS_MODES[(idx + dir + GRAPHICS_MODES.length) % GRAPHICS_MODES.length]!.id;
    setGraphicsPref(next);
    runner.setPreference(next);
  };

  const setExplicitGraphicsPref = (next: GraphicsPreference) => {
    setGraphicsPref(next);
    runner.setPreference(next);
  };

  const launchItem = (item: LibraryItem, autoTrial = false) => {
    setMenuOpen(false);
    setMenuCursor(0);
    if (item.kind === "showcase") {
      if (hasLoadedGameInVm && gxm?.requestVmReboot) {
        gxm.requestVmReboot(
          JSON.stringify({
            preference: graphicsPref(),
            lastControlRaw,
            showPerf: showPerf(),
            hudVisible: hudVisible(),
            selectedIdx: selectedIdx(),
            openShowcase: true,
          }),
        );
        return;
      }
      runner.stopToLibrary();
      ensureShowcase();
      setAppMode("showcase");
      return;
    }
    if (hasLoadedGameInVm && gxm?.requestVmReboot) {
      gxm.requestVmReboot(
        JSON.stringify({
          preference: graphicsPref(),
          lastControlRaw,
          showPerf: showPerf(),
          hudVisible: hudVisible(),
          selectedIdx: selectedIdx(),
          launchSlug: item.slug,
          autoTrial,
        }),
      );
      return;
    }
    hasLoadedGameInVm = true;
    teardownShowcase();
    setDomHud(EMPTY_DOM_HUD);
    lastDomFingerprint = "";
    setGameTitle(item.title);
    setGamePhase("booting");
    setBootStage("Starting...");
    setBootProgress(0.05);
    setErrorMessage("");
    setTrialLabel(autoTrial ? "Trial: waiting" : "");
    setAppMode("game");
    void runner.launch(item.slug, {
      preference: graphicsPref(),
      autoTrial,
    });
  };

  const returnToLibrary = () => {
    setMenuOpen(false);
    if (hasLoadedGameInVm && gxm?.requestVmReboot) {
      gxm.requestVmReboot(
        JSON.stringify({
          preference: graphicsPref(),
          lastControlRaw,
          showPerf: showPerf(),
          hudVisible: hudVisible(),
          selectedIdx: selectedIdx(),
        }),
      );
      return;
    }
    teardownShowcase();
    runner.stopToLibrary();
    setDomHud(EMPTY_DOM_HUD);
    lastDomFingerprint = "";
    setTrialLabel("");
    setAppMode("library");
  };

  // Restore state across clean fresh-VM game isolation reboots (`requestVmReboot`)
  const bootStateRaw = gxm?.consumeVmBootState?.() as string | undefined;
  if (bootStateRaw) {
    try {
      const bs = JSON.parse(bootStateRaw);
      if (bs.preference) {
        setGraphicsPref(bs.preference);
        runner.setPreference(bs.preference);
      }
      if (typeof bs.lastControlRaw === "string") lastControlRaw = bs.lastControlRaw;
      if (typeof bs.showPerf === "boolean") setShowPerf(bs.showPerf);
      if (typeof bs.hudVisible === "boolean") setHudVisible(bs.hudVisible);
      if (typeof bs.selectedIdx === "number") setSelectedIdx(bs.selectedIdx);
      if (bs.openShowcase) {
        ensureShowcase();
        setAppMode("showcase");
      } else if (typeof bs.launchSlug === "string") {
        const idx = LIBRARY_ITEMS.findIndex((it) => it.slug === bs.launchSlug);
        if (idx >= 0) {
          setSelectedIdx(idx);
          launchItem(LIBRARY_ITEMS[idx]!, !!bs.autoTrial);
        }
      } else {
        runner.stopToLibrary();
      }
    } catch {}
  } else {
    runner.stopToLibrary();
  }

  const applyRemoteControl = (raw: string) => {
    if (!raw || raw === lastControlRaw) return;
    lastControlRaw = raw;
    try {
      const c = JSON.parse(raw) as RemoteControlCommand;
      if (c.quality) setExplicitGraphicsPref(c.quality);
      if (c.mode) setExplicitGraphicsPref(c.mode);
      if (typeof c.showPerf === "boolean") setShowPerf(c.showPerf);
      if (typeof c.visible === "boolean") setHudVisible(c.visible);
      if (typeof c.hud === "boolean") setHudVisible(c.hud);

      if (c.cmd === "library") {
        returnToLibrary();
        return;
      }
      if (c.cmd === "launch" && c.slug) {
        const foundIdx = LIBRARY_ITEMS.findIndex((it) => it.slug === c.slug);
        if (foundIdx >= 0) setSelectedIdx(foundIdx);
        const item = LIBRARY_ITEMS[foundIdx >= 0 ? foundIdx : 0];
        if (item && item.slug === c.slug) {
          launchItem(item, !!c.trial);
        }
        return;
      }
      if (c.cmd === "showcase" || (c.cmd === undefined && typeof c.demo === "number")) {
        if (appMode() !== "showcase") {
          runner.stopToLibrary();
          ensureShowcase();
          setAppMode("showcase");
        }
        if (typeof c.demo === "number") selectShowcaseDemo(c.demo);
      }
      if (c.cmd === "trial") {
        if (c.action === "stop") runner.stopTrial("Stopped via host control");
        else runner.startTrial();
        return;
      }

      if (appMode() === "showcase" && showcaseRenderer && showcaseDemos && showcaseHdris) {
        const d = showcaseDemos[activeDemoIdx]!;
        if (typeof c.hdri === "number" && d.supportsHdri && d.applyHdri) {
          activeHdriIdx = ((c.hdri % showcaseHdris.length) + showcaseHdris.length) % showcaseHdris.length;
          d.applyHdri(showcaseHdris[activeHdriIdx]!);
        }
        if (typeof c.yaw === "number") yaw = c.yaw;
        if (typeof c.pitch === "number") pitch = c.pitch;
        if (typeof c.distance === "number") distance = c.distance;
        if (typeof c.bloom === "boolean") {
          setBloomOn(c.bloom);
          showcaseRenderer.bloomEnabled = c.bloom;
        }
        if (typeof c.mirror === "boolean") {
          setMirrorOn(c.mirror);
          showcaseRenderer.mirrorEnabled = c.mirror;
        }
        if (typeof c.autoRotate === "boolean") setAutoRotate(c.autoRotate);
        if (typeof c.simTime === "number") simTime = c.simTime;
      }
    } catch {
      // Ignore partial host control writes
    }
  };

  const triggerQuickMenuAction = (index: number) => {
    if (index === 0) {
      setMenuOpen(false);
    } else if (index === 1) {
      cycleGraphicsPref(1);
    } else if (index === 2) {
      setShowPerf((v) => !v);
    } else if (index === 3) {
      if (appMode() === "game") {
        const st = runner.getState();
        if (st.trial && (st.trial.phase === "waiting" || st.trial.phase === "active")) {
          runner.stopTrial();
        } else {
          runner.startTrial();
        }
      } else {
        setAutoRotate((v) => !v);
      }
      setMenuOpen(false);
    } else if (index === 4) {
      if (appMode() === "game") {
        const active = runner.getActiveGame();
        if (active) {
          const item = LIBRARY_ITEMS.find((it) => it.slug === active.slug);
          if (item) launchItem(item, false);
        }
      } else {
        selectShowcaseDemo(activeDemoIdx);
        setMenuOpen(false);
      }
    } else if (index === 5) {
      returnToLibrary();
    }
  };

  onFrame((buttons: number) => {
    const now = gxm?.nowMs ? gxm.nowMs() : Date.now();
    const rawDtMs = now - lastFrameMs;
    lastFrameMs = now;
    const dt = rawDtMs > 0 && rawDtMs < 150 ? rawDtMs / 1000 : 1 / 30;

    const ctrlRaw = gxm?.getControl?.();
    if (ctrlRaw) applyRemoteControl(ctrlRaw);

    const shellPressed = buttons & ~prevShellButtons;
    prevShellButtons = buttons;

    const lx = analogX();
    const ly = analogY();
    const rs = gxm?.getRightStick ? (gxm.getRightStick() as [number, number]) : [0, 0];
    const rx = rs[0] ?? 0;
    const ry = rs[1] ?? 0;

    const mode = appMode();

    // 1. Quick System Menu Navigation (active over Game or Showcase)
    if (menuOpen() && mode !== "library") {
      if (shellPressed & (BTN.CIRCLE | BTN.SELECT | BTN.START)) {
        setMenuOpen(false);
      } else if (shellPressed & BTN.UP) {
        setMenuCursor((c) => (c + 5) % 6);
      } else if (shellPressed & BTN.DOWN) {
        setMenuCursor((c) => (c + 1) % 6);
      } else if ((shellPressed & (BTN.LEFT | BTN.RIGHT)) && menuCursor() === 1) {
        cycleGraphicsPref(shellPressed & BTN.LEFT ? -1 : 1);
      } else if (shellPressed & BTN.CROSS) {
        triggerQuickMenuAction(menuCursor());
      }
      if (mode === "game") {
        runner.stepFrame(now, 0, 0, 0, 0, 0, [], true);
      }
      return;
    }

    // 2. Library Mode
    if (mode === "library") {
      let navDir = 0;
      if (shellPressed & BTN.UP) navDir = -1;
      else if (shellPressed & BTN.DOWN) navDir = 1;
      else if (now >= stickNavCooldownMs && Math.abs(ly) > 0.55) {
        navDir = ly < 0 ? -1 : 1;
        stickNavCooldownMs = now + 170;
      }
      if (navDir !== 0) {
        setSelectedIdx((i) => (i + navDir + LIBRARY_ITEMS.length) % LIBRARY_ITEMS.length);
      }
      if (shellPressed & (BTN.TRIANGLE | BTN.LTRIGGER | BTN.RTRIGGER)) {
        cycleGraphicsPref(shellPressed & BTN.LTRIGGER ? -1 : 1);
      }
      if (shellPressed & BTN.CROSS) {
        launchItem(LIBRARY_ITEMS[selectedIdx()]!, false);
        return;
      }
      if (shellPressed & BTN.SQUARE) {
        const it = LIBRARY_ITEMS[selectedIdx()]!;
        if (it.kind === "game" && !it.roomRequired) {
          launchItem(it, true);
          return;
        }
      }

      // Smooth 60fps atmospheric GXM backdrop behind 2x Retina Library UI
      if (gxm?.beginFrame) {
        gxm.beginFrame(0.03, 0.05, 0.1, IDENT_VP, ZERO_CAM);
        gxm.drawSky?.(LIBRARY_SKY);
        gxm.endFrame?.();
      }
      return;
    }

    // 3. Game Session Mode
    if (mode === "game") {
      const ts = touches();
      const wantToggleMenu = runner.stepFrame(now, buttons, lx, ly, rx, ry, ts, false);
      if (wantToggleMenu) {
        setMenuCursor(0);
        setMenuOpen(true);
      }

      const st = runner.getState();
      if (st.phase === "room_required" || st.phase === "error") {
        if (shellPressed & (BTN.CIRCLE | BTN.CROSS)) {
          returnToLibrary();
          return;
        }
      }

      const syncIntervalMs = Math.round(1000 / Math.max(8, st.budget.hudSyncHz));
      if (now - lastHudSyncMs >= syncIntervalMs) {
        lastHudSyncMs = now;
        setGamePhase(st.phase);
        setBootStage(st.bootStage);
        setBootProgress(st.bootProgress);
        setErrorMessage(st.errorMessage);
        setFps(st.fps);
        setResLabel(`${st.budget.height}p`);
        setGpuMs(st.gpuMs);
        setCpuMs(st.cpuMs);
        setDraws(st.draws);
        setTriangles(st.triangles);
        setVramMb(st.vramMb.toFixed(1));
        if (st.trial && st.trial.reason !== "Not started") {
          setTrialLabel(`Trial: ${st.trial.phase}`);
        } else {
          setTrialLabel("");
        }

        if (st.phase === "running" || st.phase === "booting") {
          const projected = sampleProjectedDomHud();
          if (projected.fingerprint !== lastDomFingerprint) {
            lastDomFingerprint = projected.fingerprint;
            setDomHud(projected);
          }
        }
      }
      return;
    }

    // 4. Orbit Foundry Hardware Showcase Mode
    ensureShowcase();
    if (!showcaseRenderer || !showcaseDemos || !showcaseHdris) return;

    if (shellPressed & BTN.SELECT) {
      setMenuCursor(0);
      setMenuOpen(true);
      return;
    }
    if (shellPressed & (BTN.RTRIGGER | BTN.RIGHT)) selectShowcaseDemo(activeDemoIdx + 1);
    if (shellPressed & (BTN.LTRIGGER | BTN.LEFT)) selectShowcaseDemo(activeDemoIdx - 1);
    if (shellPressed & BTN.SQUARE) setAutoRotate((v) => !v);
    if (shellPressed & BTN.TRIANGLE) {
      const next = !bloomOn();
      setBloomOn(next);
      showcaseRenderer.bloomEnabled = next;
    }
    if (shellPressed & BTN.CIRCLE) {
      const d = showcaseDemos[activeDemoIdx]!;
      if (d.supportsHdri && d.applyHdri) {
        activeHdriIdx = (activeHdriIdx + 1) % showcaseHdris.length;
        d.applyHdri(showcaseHdris[activeHdriIdx]!);
      } else {
        const next = !mirrorOn();
        setMirrorOn(next);
        showcaseRenderer.mirrorEnabled = next;
      }
    }
    if (shellPressed & BTN.CROSS) {
      const d = showcaseDemos[activeDemoIdx]!;
      yaw = d.defaultYaw;
      pitch = d.defaultPitch;
      distance = d.defaultDistance;
    }

    if (buttons & BTN.UP) distance = Math.max(3.2, distance - dt * 3.5);
    if (buttons & BTN.DOWN) distance = Math.min(16.0, distance + dt * 3.5);
    if (Math.abs(lx) > 0.12) yaw += lx * dt * 1.9;
    if (Math.abs(ly) > 0.12) pitch = Math.max(-0.25, Math.min(1.25, pitch + ly * dt * 1.3));
    if (Math.abs(rx) > 0.12) yaw += rx * dt * 1.3;
    if (Math.abs(ry) > 0.12) distance = Math.max(3.2, Math.min(16.0, distance + ry * dt * 4.5));

    const ts = touches();
    if (ts.length > 0 && !ts[0]!.hit) {
      const t0 = ts[0]!;
      if (t0.id === lastTouchId) {
        yaw += (t0.x - lastTouchX) * 0.016;
        pitch = Math.max(-0.25, Math.min(1.25, pitch + (t0.y - lastTouchY) * 0.014));
      }
      lastTouchId = t0.id;
      lastTouchX = t0.x;
      lastTouchY = t0.y;
    } else {
      lastTouchId = -1;
    }

    if (autoRotate()) yaw += dt * 0.28;
    simTime += dt;

    const demo = showcaseDemos[activeDemoIdx]!;
    demo.update(simTime, dt);

    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    showcaseCamera.position.set(
      Math.sin(yaw) * cp * distance,
      targetY + sp * distance,
      Math.cos(yaw) * cp * distance,
    );
    showcaseCamera.lookAt(0, targetY, 0);

    showcaseRenderer.setSky(demo.sky);
    showcaseRenderer.setMirror(demo.mirror);
    showcaseRenderer.setBloom(demo.bloom);
    showcaseRenderer.render(demo.scene, showcaseCamera);

    fpsCounter++;
    const elapsed = now - fpsTimerMs;
    if (elapsed >= 450) {
      setFps(Math.max(1, Math.round((fpsCounter * 1000) / elapsed)));
      fpsCounter = 0;
      fpsTimerMs = now;
      const st = showcaseRenderer.getNativeStats();
      const spu = showcaseRenderer.getSpuStats();
      const rawStats = gxm?.getStats?.();
      setTriangles(st.triangles);
      setPointsCount(st.points);
      setDraws(st.drawCalls);
      setVramMb(((st.vramBytes ?? 0) / (1024 * 1024)).toFixed(1));
      setSpuMs((spu.lastMs ?? 0).toFixed(1));
      setGpuMs(rawStats?.renderMs ?? 0);
      setResLabel(`${rawStats?.tvHeight ?? 544}p`);
      gxm?.setGuestTelemetry?.(
        JSON.stringify({
          mode: "showcase",
          demo: demo.id,
          fps: fps(),
          draws: st.drawCalls,
          tris: st.triangles,
          gpuMs: +Number(rawStats?.renderMs ?? 0).toFixed(2),
          vramMb: +((st.vramBytes ?? 0) / (1024 * 1024)).toFixed(1),
        }),
      );
    }
  });

  const selectedItem = () => LIBRARY_ITEMS[selectedIdx()]!;
  const prefLabel = () => GRAPHICS_MODES.find((m) => m.id === graphicsPref())?.label ?? "Auto";

  return (
    <View class="w-full h-full">
      {/* 1. ThreeRT PS Vita Library Shell */}
      <Show when={appMode() === "library"}>
        <View class="w-full h-full flex-col justify-between p-[10px] gap-[8px]">
          {/* Header */}
          <View class="flex-row justify-between items-center bg-[#0b1324e6] border border-[#33415599] rounded-[7px] px-[10px] py-[6px]">
            <View class="flex-row items-center gap-[8px]">
              <Text class="text-[16px] font-bold text-[#f8fafc]">ThreeRT</Text>
              <Text class="text-[12px] text-[#94a3b8]">PlayStation Vita</Text>
            </View>
            <View class="flex-row items-center gap-[4px]">
              <Text class="text-[10px] text-[#94a3b8] mr-[3px]">Graphics</Text>
              <For each={GRAPHICS_MODES}>
                {(m) => (
                  <View
                    class={
                      graphicsPref() === m.id
                        ? "bg-[#38bdf8] rounded-[4px] px-[7px] py-[2px]"
                        : "bg-[#1e293bcc] rounded-[4px] px-[7px] py-[2px]"
                    }
                    onPress={() => setExplicitGraphicsPref(m.id)}
                  >
                    <Text
                      class={
                        graphicsPref() === m.id
                          ? "text-[10px] font-bold text-[#04101f]"
                          : "text-[10px] text-[#cbd5e1]"
                      }
                    >
                      {m.label}
                    </Text>
                  </View>
                )}
              </For>
            </View>
          </View>

          {/* Main Content: Catalog List + Detail Card */}
          <View class="flex-1 flex-row gap-[8px]">
            {/* Left Catalog List */}
            <View class="w-[208px] bg-[#0b1324d9] border border-[#33415580] rounded-[7px] p-[5px] flex-col justify-between">
              <For each={LIBRARY_ITEMS}>
                {(item, idx) => (
                  <View
                    class={
                      idx() === selectedIdx()
                        ? "bg-[#1e3a5f] border border-[#38bdf899] rounded-[5px] px-[8px] py-[3px] flex-row justify-between items-center"
                        : "rounded-[5px] px-[8px] py-[3px] flex-row justify-between items-center"
                    }
                    onPress={() => {
                      if (selectedIdx() === idx()) {
                        launchItem(item, false);
                      } else {
                        setSelectedIdx(idx());
                      }
                    }}
                  >
                    <Text
                      class={
                        idx() === selectedIdx()
                          ? "text-[12px] font-bold text-[#f8fafc]"
                          : "text-[12px] text-[#cbd5e1]"
                      }
                    >
                      {item.shortTitle}
                    </Text>
                    <Text class="text-[10px] text-[#64748b]">
                      {item.roomRequired ? "2P Room" : item.genre}
                    </Text>
                  </View>
                )}
              </For>
            </View>

            {/* Right Title Details & Controls */}
            <View class="w-[244px] bg-[#0b1324d9] border border-[#33415580] rounded-[7px] p-[10px] flex-col justify-between">
              <View class="w-[224px] flex-col gap-[5px]">
                <Text class="w-[224px] text-wrap text-[16px] font-bold text-[#f8fafc]">{selectedItem().title}</Text>
                <Text class="w-[224px] text-wrap text-[12px] text-[#7dd3fc]">
                  {`By ${selectedItem().author} - ${selectedItem().roomRequired ? "Online two-player room" : selectedItem().genre}`}
                </Text>
                <View class="w-[224px] h-[1px] bg-[#1e293b] my-[2px]" />
                <Text class="w-[224px] text-wrap text-[10px] text-[#e2e8f0]">{selectedItem().hint}</Text>
                <Text class="w-[224px] text-wrap text-[10px] text-[#94a3b8]">{selectedItem().start}</Text>
              </View>

              <View class="w-[224px] flex-row justify-between items-center pt-[4px]">
                <Text class="text-[10px] text-[#64748b]">Select: Menu</Text>
                <View class="flex-row gap-[5px] items-center">
                  <Show when={selectedItem().kind === "game" && !selectedItem().roomRequired}>
                    <View
                      class="bg-[#1e293b] border border-[#47556999] rounded-[5px] px-[6px] py-[4px]"
                      onPress={() => launchItem(selectedItem(), true)}
                    >
                      <Text class="text-[10px] text-[#cbd5e1]">Trial (Sq)</Text>
                    </View>
                  </Show>
                  <View
                    class="bg-[#38bdf8] rounded-[5px] px-[8px] py-[4px]"
                    onPress={() => launchItem(selectedItem(), false)}
                  >
                    <Text class="text-[10px] font-bold text-[#04101f]">
                      {selectedItem().roomRequired ? "Info" : "Play (Cross)"}
                    </Text>
                  </View>
                </View>
              </View>
            </View>
          </View>
        </View>
      </Show>

      {/* 2. Active Meshy Land Game HUD */}
      <Show when={appMode() === "game" && hudVisible()}>
        <DomHudOverlay
          hud={domHud()}
          gameTitle={gameTitle()}
          bootProgress={bootProgress()}
          bootStage={bootStage()}
          phase={gamePhase()}
          errorMessage={errorMessage()}
          fps={fps()}
          resLabel={resLabel()}
          gpuMs={gpuMs()}
          showPerf={showPerf()}
          trialLabel={trialLabel()}
          onOpenMenu={() => {
            setMenuCursor(0);
            setMenuOpen(true);
          }}
          onReturnLibrary={returnToLibrary}
        />
      </Show>

      {/* 3. Orbit Foundry Hardware Showcase HUD */}
      <Show when={appMode() === "showcase" && hudVisible()}>
        <View class="w-full h-full flex-col justify-between p-[8px]">
          <View class="flex-row justify-between items-start">
            <View class="bg-[#0b1324d9] border border-[#38bdf855] rounded-[6px] px-[9px] py-[5px] flex-col gap-[2px]">
              <Text class="text-[14px] font-bold text-[#f8fafc]">
                {demoTitle()}
              </Text>
              <Text class="text-[10px] text-[#94a3b8]">
                L / R switches scene - Triangle toggles Bloom - Circle cycles HDRI
              </Text>
            </View>

            <View class="flex-row gap-[5px] items-center">
              <Show when={showPerf()}>
                <View class="bg-[#0b1324d9] border border-[#33415599] rounded-[5px] px-[7px] py-[4px] flex-row gap-[8px] items-center">
                  <Text class="text-[12px] font-bold text-[#34d399]">{`${fps()} fps`}</Text>
                  <Text class="text-[10px] text-[#38bdf8]">
                    {pointsCount() > 1000 ? `${(pointsCount() / 1000).toFixed(1)}k pts` : `${triangles()} tris`}
                  </Text>
                  <Text class="text-[10px] text-[#cbd5e1]">{`${draws()} draws`}</Text>
                  <Text class="text-[10px] text-[#94a3b8]">{`${vramMb()} MB`}</Text>
                </View>
              </Show>
              <View
                class="bg-[#0f172ae6] border border-[#475569b3] rounded-[5px] px-[8px] py-[4px]"
                onPress={() => {
                  setMenuCursor(0);
                  setMenuOpen(true);
                }}
              >
                <Text class="text-[12px] font-bold text-[#f1f5f9]">Menu</Text>
              </View>
            </View>
          </View>

          <View class="flex-row justify-between items-end">
            <View class="bg-[#0b1324cc] border border-[#33415580] rounded-[5px] px-[8px] py-[3px] flex-row gap-[6px]">
              <Text class="text-[10px] text-[#cbd5e1]">
                {`Bloom ${bloomOn() ? "On" : "Off"} - ${spuMs()} ms compute`}
              </Text>
            </View>
            <View
              class="bg-[#0f172ae6] border border-[#475569b3] rounded-[5px] px-[9px] py-[4px]"
              onPress={returnToLibrary}
            >
              <Text class="text-[10px] text-[#e2e8f0]">Back to Library</Text>
            </View>
          </View>
        </View>
      </Show>

      {/* 4. Quick System Menu Modal (`Select` or Top-Right `Menu` Tap) */}
      <Show when={menuOpen() && appMode() !== "library"}>
        <View class="absolute inset-0 bg-[#030712b8] items-center justify-center">
          <View class="w-[264px] bg-[#0b1324f7] border border-[#38bdf866] rounded-[8px] p-[10px] flex-col gap-[4px]">
            <View class="flex-row justify-between items-center mb-[3px]">
              <Text class="text-[14px] font-bold text-[#f8fafc]">System Menu</Text>
              <Text class="text-[10px] text-[#94a3b8]">
                {`${fps()} fps - ${resLabel()} - CPU ${cpuMs().toFixed(1)} / GPU ${gpuMs().toFixed(1)} ms`}
              </Text>
            </View>

            <For
              each={[
                "Resume",
                `Graphics: ${prefLabel()}`,
                `Performance Readout: ${showPerf() ? "Shown" : "Hidden"}`,
                appMode() === "game"
                  ? trialLabel()
                    ? "Stop Auto Trial"
                    : "Run Auto Trial"
                  : `Auto Orbit: ${autoRotate() ? "On" : "Off"}`,
                appMode() === "game" ? "Restart Title" : "Reset Camera",
                "Return to Library",
              ]}
            >
              {(label, idx) => (
                <View
                  class={
                    menuCursor() === idx()
                      ? "bg-[#38bdf8] rounded-[5px] px-[9px] py-[4px]"
                      : "bg-[#1e293b99] rounded-[5px] px-[9px] py-[4px]"
                  }
                  onPress={() => {
                    setMenuCursor(idx());
                    triggerQuickMenuAction(idx());
                  }}
                >
                  <Text
                    class={
                      menuCursor() === idx()
                        ? "text-[12px] font-bold text-[#04101f]"
                        : "text-[12px] text-[#e2e8f0]"
                    }
                  >
                    {label}
                  </Text>
                </View>
              )}
            </For>
          </View>
        </View>
      </Show>
    </View>
  );
}

mount(App);
