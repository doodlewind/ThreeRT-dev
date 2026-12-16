// Generic Linkedom -> PocketJS 2x Retina (`480x272` logical -> `960x544` physical) HUD projector.
// Zero game-slug branching: inspects standard HTML5 / semantic DOM structures at `hudSyncHz`
// with fingerprint dirty-checking so unchanged frames incur zero SolidJS reactive updates.

import { For, Show } from "solid-js";
import { Text, View } from "@pocketjs/framework/components";
import { isDomElementVisible } from "../player/web-env.ts";

export interface HudActionItem {
  id: number;
  label: string;
  primary: boolean;
  el: any;
}

export interface HudMetricItem {
  label: string;
  value: string;
}

export interface ProjectedDomHud {
  fingerprint: string;
  loading: boolean;
  headline: string;
  subline: string;
  actions: HudActionItem[];
  metrics: HudMetricItem[];
}

export const EMPTY_DOM_HUD: ProjectedDomHud = {
  fingerprint: "",
  loading: false,
  headline: "",
  subline: "",
  actions: [],
  metrics: [],
};

/** Normalize arbitrary Unicode text into crisp baked ASCII glyphs (`0x20..0x7E`). */
export function sanitizeHudText(raw: string | null | undefined, maxLen = 48): string {
  if (!raw) return "";
  let s = String(raw)
    .replace(/▶/g, "Play ")
    .replace(/⏸|❚❚/g, "Pause ")
    .replace(/↺|↻/g, "Retry ")
    .replace(/⚙/g, "")
    .replace(/[—–]/g, "-")
    .replace(/[·•]/g, " - ")
    .replace(/…/g, "...")
    .replace(/[✕✖×]/g, "x")
    .replace(/[\u00A0\s]+/g, " ");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x20 && c <= 0x7e) {
      out += s[i]!;
    }
  }
  out = out.replace(/\s+/g, " ").trim();
  return out.length > maxLen ? out.slice(0, maxLen - 3).trimEnd() + "..." : out;
}

function isVirtualTouchPadElement(el: any): boolean {
  for (let p: any = el; p && p.nodeType === 1; p = p.parentElement) {
    const id = String(p.id || "");
    if (id === "touch" || id === "sb-touch" || id === "langs" || id === "langs2") {
      return true;
    }
    const cls = p.classList;
    if (cls?.contains?.("touch") || cls?.contains?.("touch-turn") || cls?.contains?.("langs")) {
      return true;
    }
  }
  return false;
}

const METRIC_SELECTORS: ReadonlyArray<readonly [label: string, selector: string]> = [
  ["Time", "#clock"],
  ["Time", "#sb-timer"],
  ["Time", "[data-time]"],
  ["Time", ".race .total"],
  ["Time", ".nd-timing .nd-value"],
  ["Time", ".tl .row2"],
  ["Time", ".clock"],
  ["Lap", "[data-lap]"],
  ["Lap", ".race .lap"],
  ["Speed", "[data-speed]"],
  ["Speed", ".speed b"],
  ["Speed", "#speed-val"],
  ["Score", "[data-score]"],
  ["Score", "#score"],
  ["Score", "#sb-score"],
  ["Score", ".hud .timer"],
];

export function sampleProjectedDomHud(): ProjectedDomHud {
  const doc = (globalThis as any).document;
  if (!doc?.body) return EMPTY_DOM_HUD;

  const loadingEl = doc.getElementById?.("loading");
  if (loadingEl && isDomElementVisible(loadingEl)) {
    const stage = sanitizeHudText(
      loadingEl.dataset?.stage || loadingEl.querySelector?.("p")?.textContent || "Loading assets",
      56,
    );
    const fp = `L|${stage}`;
    return {
      fingerprint: fp,
      loading: true,
      headline: "",
      subline: stage,
      actions: [],
      metrics: [],
    };
  }

  // 1. Collect visible interactive DOM buttons (excluding virtual touch d-pads & language switchers)
  const rawButtons = doc.querySelectorAll?.("button") ?? [];
  const actions: HudActionItem[] = [];
  const seenLabels = new Set<string>();
  for (let i = 0; i < rawButtons.length && actions.length < 6; i++) {
    const btn = rawButtons[i];
    if (!btn || btn.disabled || !isDomElementVisible(btn) || isVirtualTouchPadElement(btn)) {
      continue;
    }
    const id = String(btn.id || "");
    if (id === "mute" || id === "mute2" || id === "sb-set") continue;
    let label = sanitizeHudText(btn.textContent || btn.getAttribute?.("aria-label") || id, 24);
    if (!label) {
      if (id === "car-prev") label = "Prev";
      else if (id === "car-next") label = "Next";
      else continue;
    }
    if (label.length === 1 && !/[<>+\-0-9A-Za-z]/.test(label)) continue;
    const dedupKey = `${id}:${label}`;
    if (seenLabels.has(dedupKey)) continue;
    seenLabels.add(dedupKey);
    const cls = String(btn.className || "");
    const primary =
      id === "play" ||
      id === "start" ||
      id === "sb-go" ||
      id === "resume" ||
      id === "retry" ||
      btn.hasAttribute?.("data-go") ||
      /\b(go|primary|start|play)\b/i.test(cls) ||
      actions.length === 0;
    actions.push({
      id: i,
      label,
      primary,
      el: btn,
    });
  }

  // 2. Collect visible modal/menu headline & summary when a menu/result card is open
  let headline = "";
  let subline = "";
  const headings = doc.querySelectorAll?.("h1, h2, [data-caption], .result .score, .result h3") ?? [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    if (!h || !isDomElementVisible(h) || isVirtualTouchPadElement(h)) continue;
    const txt = sanitizeHudText(h.textContent, 52);
    if (!txt) continue;
    if (!headline && (h.localName === "h1" || h.localName === "h2")) {
      headline = txt;
    } else if (!subline && txt !== headline) {
      subline = txt;
    }
    if (headline && subline) break;
  }

  // 3. Collect live gameplay HUD readouts (up to 4 distinct labels)
  const metrics: HudMetricItem[] = [];
  const usedLabels = new Set<string>();
  for (let i = 0; i < METRIC_SELECTORS.length && metrics.length < 4; i++) {
    const [label, sel] = METRIC_SELECTORS[i]!;
    if (usedLabels.has(label)) continue;
    const el = doc.querySelector?.(sel);
    if (!el || !isDomElementVisible(el)) continue;
    const val = sanitizeHudText(el.textContent, 22);
    if (!val) continue;
    usedLabels.add(label);
    metrics.push({ label, value: val });
  }

  const fp =
    `R|${headline}|${subline}|` +
    actions.map((a) => a.label).join(",") +
    "|" +
    metrics.map((m) => `${m.label}=${m.value}`).join(",");

  return {
    fingerprint: fp,
    loading: false,
    headline,
    subline,
    actions,
    metrics,
  };
}

export function DomHudOverlay(props: {
  hud: ProjectedDomHud;
  gameTitle: string;
  bootProgress: number;
  bootStage: string;
  phase: string;
  errorMessage: string;
  fps: number;
  resLabel: string;
  gpuMs: number;
  showPerf: boolean;
  trialLabel: string;
  onOpenMenu: () => void;
  onReturnLibrary: () => void;
}) {
  return (
    <View class="w-full h-full flex-col justify-between p-[8px]">
      {/* Top Edge: Live Gameplay Readouts (left) + Compact Performance & Menu Trigger (right) */}
      <View class="flex-row justify-between items-start">
        <Show
          when={props.hud.metrics.length > 0 && !props.hud.loading && props.phase === "running"}
          fallback={<View />}
        >
          <View class="bg-[#09111fd8] border border-[#33415599] rounded-[6px] px-[8px] py-[4px] flex-row gap-[10px] items-center">
            <For each={props.hud.metrics}>
              {(m) => (
                <View class="flex-row items-center gap-[4px]">
                  <Text class="text-[10px] text-[#94a3b8]">{m.label}</Text>
                  <Text class="text-[12px] font-bold text-[#f8fafc]">{m.value}</Text>
                </View>
              )}
            </For>
          </View>
        </Show>

        <View class="flex-row items-center gap-[5px]">
          <Show when={props.trialLabel.length > 0}>
            <View class="bg-[#0f172ae0] border border-[#38bdf866] rounded-[5px] px-[6px] py-[3px]">
              <Text class="text-[10px] text-[#7dd3fc]">{props.trialLabel}</Text>
            </View>
          </Show>
          <Show when={props.showPerf}>
            <View class="bg-[#09111fd8] border border-[#33415599] rounded-[5px] px-[6px] py-[3px] flex-row gap-[6px] items-center">
              <Text class="text-[12px] font-bold text-[#34d399]">{`${props.fps} fps`}</Text>
              <Text class="text-[10px] text-[#cbd5e1]">{props.resLabel}</Text>
              <Text class="text-[10px] text-[#94a3b8]">{`${props.gpuMs.toFixed(1)} ms`}</Text>
            </View>
          </Show>
          <View
            class="bg-[#0f172ae6] border border-[#475569b3] rounded-[5px] px-[8px] py-[3px]"
            onPress={props.onOpenMenu}
          >
            <Text class="text-[12px] font-bold text-[#f1f5f9]">Menu</Text>
          </View>
        </View>
      </View>

      {/* Center Stage: Boot / Loading Card, Room Notice, Error Notice, or In-Game Menu Card */}
      <Show when={props.phase === "booting" || props.hud.loading}>
        <View class="w-full items-center justify-center">
          <View class="w-[270px] bg-[#0b1324f2] border border-[#38bdf855] rounded-[8px] px-[14px] py-[12px] flex-col gap-[6px]">
            <Text class="text-[14px] font-bold text-[#f8fafc]">{props.gameTitle}</Text>
            <Text class="text-[12px] text-[#94a3b8]">
              {props.hud.subline || sanitizeHudText(props.bootStage, 52) || "Loading scene..."}
            </Text>
            <View class="w-full h-[5px] bg-[#1e293b] rounded-[3px] overflow-hidden">
              <View
                class="h-full bg-[#38bdf8] rounded-[3px]"
                style={{ width: Math.max(12, Math.round(props.bootProgress * 242)) }}
              />
            </View>
          </View>
        </View>
      </Show>

      <Show when={props.phase === "room_required"}>
        <View class="w-full items-center justify-center">
          <View class="w-[300px] bg-[#0b1324f2] border border-[#f59e0b66] rounded-[8px] px-[14px] py-[12px] flex-col gap-[6px]">
            <Text class="w-[272px] text-wrap text-[14px] font-bold text-[#f8fafc]">{props.gameTitle}</Text>
            <Text class="w-[272px] text-wrap text-[12px] text-[#cbd5e1]">
              This multiplayer game requires two players connected to an online Meshy Land room and does not include a solo offline mode.
            </Text>
            <View class="flex-row justify-end mt-[4px]">
              <View
                class="bg-[#38bdf8] rounded-[5px] px-[10px] py-[4px]"
                onPress={props.onReturnLibrary}
              >
                <Text class="text-[12px] font-bold text-[#04101f]">Back to Library</Text>
              </View>
            </View>
          </View>
        </View>
      </Show>

      <Show when={props.phase === "error"}>
        <View class="w-full items-center justify-center">
          <View class="w-[310px] bg-[#180d14f2] border border-[#f43f5e80] rounded-[8px] px-[14px] py-[12px] flex-col gap-[6px]">
            <Text class="w-[282px] text-wrap text-[14px] font-bold text-[#fda4af]">{props.gameTitle}</Text>
            <Text class="w-[282px] text-wrap text-[12px] text-[#fecdd3]">
              {sanitizeHudText(props.errorMessage, 120) || "Unable to load title"}
            </Text>
            <View class="flex-row justify-end mt-[4px]">
              <View
                class="bg-[#f43f5e] rounded-[5px] px-[10px] py-[4px]"
                onPress={props.onReturnLibrary}
              >
                <Text class="text-[12px] font-bold text-white">Back to Library</Text>
              </View>
            </View>
          </View>
        </View>
      </Show>

      {/* Bottom Edge: Interactive Tappable DOM Buttons when a Game Menu / Overlay / Timeline is Visible */}
      <Show
        when={
          props.phase === "running" &&
          !props.hud.loading &&
          (props.hud.actions.length > 0 || props.hud.headline.length > 0)
        }
        fallback={<View />}
      >
        <View class="flex-row justify-between items-end">
          <Show when={props.hud.headline.length > 0 || props.hud.subline.length > 0} fallback={<View />}>
            <View class="bg-[#09111fe0] border border-[#33415599] rounded-[6px] px-[9px] py-[5px] flex-col gap-[2px] max-w-[210px]">
              <Show when={props.hud.headline.length > 0}>
                <Text class="text-[12px] font-bold text-[#f8fafc]">{props.hud.headline}</Text>
              </Show>
              <Show when={props.hud.subline.length > 0}>
                <Text class="text-[10px] text-[#94a3b8]">{props.hud.subline}</Text>
              </Show>
            </View>
          </Show>

          <Show when={props.hud.actions.length > 0}>
            <View class="flex-row gap-[5px] items-center">
              <For each={props.hud.actions}>
                {(act) => (
                  <View
                    class={
                      act.primary
                        ? "bg-[#38bdf8] rounded-[5px] px-[10px] py-[5px]"
                        : "bg-[#0f172ae6] border border-[#475569b3] rounded-[5px] px-[8px] py-[5px]"
                    }
                    onPress={() => {
                      try {
                        act.el.click?.();
                      } catch {}
                    }}
                  >
                    <Text
                      class={
                        act.primary
                          ? "text-[12px] font-bold text-[#04101f]"
                          : "text-[12px] text-[#e2e8f0]"
                      }
                    >
                      {act.label}
                    </Text>
                  </View>
                )}
              </For>
            </View>
          </Show>
        </View>
      </Show>
    </View>
  );
}
