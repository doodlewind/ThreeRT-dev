// The HUD as a tree of components in the scene's own frame: for hosts with `ui.components`. PocketJS makes and draws the
// tree; a host's build compiles this file with PocketJS's compiler (console/README.md).
import { createSignal, For, onCleanup, Show } from "solid-js";
import { Image, Text, View } from "@pocketjs/framework/components";
import { createGesture } from "@pocketjs/framework/gesture";
import { getOps } from "@pocketjs/framework/host";
import { onFrame } from "@pocketjs/framework/lifecycle";
import { screen } from "@pocketjs/framework/modality";
import { registerTexture } from "@pocketjs/framework/renderer";
import type { Hud, HudAction } from "./hud.ts";
import { iconPixels } from "./icon.ts";
import { arrange, type PlacedButton, type PlacedStick } from "./layout.ts";
import { Pad } from "./pad.ts";
import { theme } from "./theme.ts";

type Rgb = readonly [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map(n => parseInt(hex.slice(n, n + 2), 16)) as unknown as Rgb;
const RGBA8 = 0;

/** Icons are made once, at two pixels to one: sharp up to that density, and small enough everywhere. */
const CELL = theme.button.icon * 2, SCALE = CELL / 24, made = new Set<string>();
function icon(d: string, colour: string): string {
  const key = `hud:${colour}:${d}`;
  if (!made.has(key)) {
    made.add(key);
    registerTexture(key, getOps().uploadTexture(iconPixels(d, CELL, SCALE, theme.button.stroke, rgb(colour)), CELL, CELL, RGBA8));
  }
  return key;
}
/** A disc or a ring in a square of `size` pixels, about two to one of the screen. `line` is the ring's width as a part of the radius. */
function round(key: string, size: 128 | 256, colour: string, fill: number, line: number, edge = colour, alpha = 1): string {
  if (made.has(key)) return key;
  made.add(key);
  const out = new Uint8Array(size * size * 4), r = size / 2 - 1, inner = r * (1 - line), a = rgb(colour), b = rgb(edge);
  for (let y = 0, n = 0; y < size; y++) for (let x = 0; x < size; x++, n += 4) {
    const away = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2), within = Math.min(1, Math.max(0, r - away + 0.5)), ring = line ? Math.min(1, Math.max(0, away - inner + 0.5)) : 0;
    for (let c = 0; c < 3; c++) out[n + c] = a[c]! + (b[c]! - a[c]!) * ring;
    out[n + 3] = Math.round(255 * within * (fill + (alpha - fill) * ring));
  }
  registerTexture(key, getOps().uploadTexture(out, size, size, RGBA8));
  return key;
}
const alpha = (hex: string) => parseInt(hex.slice(7), 16) / 255;

/** Words over the picture itself need an edge of their own. */
function Words(props: { class: string; shade: string; left: number; top: number; width: number; height: number; middle: boolean; children: string }) {
  const row = () => props.middle ? "absolute flex-row items-center justify-center" : "absolute flex-row items-center";
  return (
    <>
      <View class={row()} style={{ insetL: props.left + 0.5, insetT: props.top + 1, width: props.width, height: props.height }}><Text class={props.shade}>{props.children}</Text></View>
      <View class={row()} style={{ insetL: props.left, insetT: props.top, width: props.width, height: props.height }}><Text class={props.class}>{props.children}</Text></View>
    </>
  );
}

function Button(props: { at: PlacedButton; held: () => boolean; on: () => boolean }) {
  const { action, x, y, w, h } = props.at, lit = () => props.on() || props.held();
  return (
    <View
      class={lit() ? "absolute flex-row items-center justify-center gap-[6px] rounded-[22px] border border-[#ffd297] bg-[#ffd297]" : "absolute flex-row items-center justify-center gap-[6px] rounded-[22px] border border-[#ffffff40] bg-[#0e1319bd]"}
      style={{ insetL: x - w / 2, insetT: y - h / 2, width: w, height: h }}
    >
      <Show when={action.icon}>
        {path => <Image src={icon(path(), lit() ? theme.dark : theme.accent)} style={{ width: theme.button.icon, height: theme.button.icon }} />}
      </Show>
      <Text class={lit() ? "text-xs font-bold text-[#1d2025]" : "text-xs font-bold text-[#fff8ec]"}>{action.label}</Text>
    </View>
  );
}

function Stick(props: { at: PlacedStick; held: () => boolean; thumb: () => { x: number; y: number } }) {
  const { x, y, r, label } = props.at, small = r * theme.stick.knob, far = r * theme.stick.throw, line = theme.stick.border / r;
  const well = round("hud:well", 256, theme.well, alpha(theme.well), line, theme.ring, alpha(theme.ring)), taken = round("hud:taken", 256, theme.well, alpha(theme.well), line, theme.accent);
  const knob = round("hud:knob", 128, theme.knob, alpha(theme.knob), 0), held = round("hud:held", 128, theme.accent, 1, 0);
  return (
    <>
      <Image class="absolute" src={props.held() ? taken : well} style={{ insetL: x - r, insetT: y - r, width: 2 * r, height: 2 * r }} />
      <Image class="absolute" src={props.held() ? held : knob} style={{ insetL: x - small, insetT: y - small, width: 2 * small, height: 2 * small, translateX: props.thumb().x * far, translateY: props.thumb().y * far }} />
      <Words class="text-2xs font-bold tracking-wide text-[#fff8ec]" shade="text-2xs font-bold tracking-wide text-[#101319c0]" left={x - r} top={y + r + 5} width={2 * r} height={14} middle>{label.toUpperCase()}</Words>
    </>
  );
}

export interface HudProps {
  hud: Hud;
  pad: Pad;
  /** Whether sticks and buttons are there. Without it, where the screen takes fingers. */
  controls?: boolean;
  /** The screen it is on. A game with a second screen can have its controls there. */
  surface?: "primary" | "auxiliary";
}

export function HudView(props: HudProps) {
  const { hud, pad, surface = "primary" } = props, at = screen(surface)!, [width, height] = at.logical;
  const controls = props.controls ?? at.touch, placed = arrange(hud, { width, height });
  if (!controls) placed.sticks = [], placed.buttons = [];
  pad.place(placed);

  // Signals change when something changed, so a still HUD costs nothing.
  const actions = placed.buttons.map(b => b.action), lit = new Map<HudAction, ReturnType<typeof createSignal<boolean>>>(actions.map(a => [a, createSignal(!!a.pressed?.())]));
  const taken = new Map<unknown, ReturnType<typeof createSignal<boolean>>>([...actions, "left", "right"].map(k => [k, createSignal(false)]));
  const thumbs = { left: createSignal({ x: 0, y: 0 }), right: createSignal({ x: 0, y: 0 }) }, [title, setTitle] = createSignal(hud.title?.() ?? "");
  onFrame(() => {
    for (const [action, [, set]] of lit) set(!!action.pressed?.());
    for (const [what, [, set]] of taken) set(pad.holds(what as HudAction));
    for (const side of ["left", "right"] as const) {
      const [now, set] = thumbs[side], t = pad.thumbs[side];
      if (now().x !== t.x || now().y !== t.y) set({ x: t.x, y: t.y });
    }
    if (hud.title) setTitle(hud.title());
  });
  if (controls) {
    createGesture({
      surface,
      onDown: c => { pad.down(c.id, c.x, c.y); },
      onMove: c => pad.drag(c.id, c.x, c.y),
      onUp: c => pad.up(c.id, c.x, c.y),
      onCancel: c => pad.cancel(c.id),
    });
    onCleanup(() => pad.release());
  }
  const line = placed.title;
  return (
    <View class="absolute" style={{ insetL: 0, insetT: 0, width, height }}>
      <For each={placed.sticks}>{s => <Stick at={s} held={() => taken.get(s.side)![0]()} thumb={() => thumbs[s.side][0]()} />}</For>
      <For each={placed.buttons}>{b => <Button at={b} held={() => taken.get(b.action)![0]()} on={() => lit.get(b.action)![0]()} />}</For>
      <Show when={hud.title && line}>
        <Words class="text-base font-bold text-[#fff8ec]" shade="text-base font-bold text-[#101319c0]" left={line!.align === "left" ? line!.x : line!.x - 120} top={line!.y - 12} width={240} height={24} middle={line!.align === "center"}>{title()}</Words>
      </Show>
    </View>
  );
}
