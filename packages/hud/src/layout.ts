// Where a HUD's parts are on a screen of some size. Everything is in logical pixels, and x and y are middles.
import type { Hud, HudAction } from "./hud.ts";
import { theme } from "./theme.ts";

/** `wide`: a phone or handheld held in both hands, a desk's screen. `square`: a foldable that is open, a second screen. `tall`: a phone in one hand. */
export type Shape = "wide" | "square" | "tall";
export interface View {
  width: number;
  height: number;
  /** What a notch, a rounded corner or the host's own button takes from each side. */
  safe?: { left?: number; top?: number; right?: number; bottom?: number };
}
export interface PlacedStick { side: "left" | "right"; label: string; x: number; y: number; r: number }
export interface PlacedButton { action: HudAction; x: number; y: number; w: number; h: number }
export interface Placed {
  sticks: PlacedStick[];
  buttons: PlacedButton[];
  /** The left end of the title's line, or its middle. */
  title?: { x: number; y: number; align: "left" | "center" };
}
export type Layout = (hud: Hud, view: View) => Placed;

export function shapeOf({ width, height }: View): Shape {
  const ratio = width / height;
  return ratio < 0.8 || width < 480 ? "tall" : ratio > 1.3 ? "wide" : "square";
}

const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));
const { height: TALL, gap: GAP, icon: ICON } = theme.button;
/** Room under a stick for its word. */
const WORD = 20;

/** As wide as a label of semibold letters of 12 pixels needs. */
const widthOf = (a: HudAction) => Math.max(TALL + 12, Math.ceil(a.label.length * 7.1) + (a.icon ? ICON + 6 : 0) + 26);

/** Buttons of one width in rows, away from the edge they begin at. */
function rail(actions: readonly HudAction[], room: number, y: number, down: 1 | -1, from: { left: number } | { right: number } | { middle: number }): PlacedButton[] {
  if (!actions.length) return [];
  const w = Math.min(room, Math.max(...actions.map(widthOf))), columns = Math.max(1, Math.floor((room + GAP) / (w + GAP)));
  const rows = Math.ceil(actions.length / columns);
  return actions.map((action, n) => {
    const row = Math.floor(n / columns), across = row === rows - 1 ? actions.length - row * columns : columns, width = across * (w + GAP) - GAP;
    const left = "left" in from ? from.left : "right" in from ? from.right - width : from.middle - width / 2;
    return { action, w, h: TALL, x: left + n % columns * (w + GAP) + w / 2, y: y + down * row * (TALL + GAP) };
  });
}

/** The arrangement for every shape: the sticks where the thumbs are, the rails where the picture can spare the room. */
export const standard: Layout = (hud, view) => {
  const { width, height } = view, shape = shapeOf(view), safe = { left: 0, top: 0, right: 0, bottom: 0, ...view.safe };
  const side = clamp(width * (shape === "wide" ? 0.044 : 0.035), 12, 54), left = Math.max(side, safe.left), right = width - Math.max(side, safe.right);
  const floor = height - Math.max(shape === "tall" ? 24 : 14, safe.bottom), ceiling = Math.max(10, safe.top);
  const edge = [Math.max(12, safe.left), width - Math.max(12, safe.right)] as const;
  const r = clamp(Math.min(width * 0.3, height * 0.31), shape === "tall" ? 88 : 94, 146) / 2;
  // Hands hold an open foldable by its sides, and there the thumbs are higher.
  const y = shape === "square" ? Math.min(floor - WORD - r, height * 0.62) : floor - WORD - r;

  const sticks: PlacedStick[] = [];
  if (hud.moveLabel !== false) sticks.push({ side: "left", label: hud.moveLabel ?? "Move", x: left + r, y, r });
  if (hud.lookLabel !== false) sticks.push({ side: "right", label: hud.lookLabel ?? "Look", x: right - r, y, r });
  const buttons: PlacedButton[] = [];
  for (const [action, x] of [[hud.left, left + r], [hud.right, right - r]] as const) {
    if (action) buttons.push({ action, x, y: y - r - 8 - TALL / 2, w: widthOf(action), h: TALL });
  }

  const inside = [sticks.some(s => s.side === "left") ? left + 2 * r : edge[0], sticks.some(s => s.side === "right") ? right - 2 * r : edge[1]] as const;
  const below = shape === "square" && y + r + WORD < floor - TALL - GAP ? edge : [inside[0] + 10, inside[1] - 10] as const;
  buttons.push(...rail(hud.bottom ?? [], below[1] - below[0], floor - TALL / 2 - (shape === "tall" ? 0 : 6), -1, { middle: (below[0] + below[1]) / 2 }));

  let top = ceiling + TALL / 2, from: number = edge[0];
  if (hud.exit) {
    const w = widthOf(hud.exit);
    buttons.push({ action: hud.exit, x: edge[0] + w / 2, y: top, w, h: TALL });
    from += w + GAP;
  }
  const actions = hud.top ?? [], line = 24;
  let title: Placed["title"];
  if (shape === "tall") {
    // One hand reaches the second row more easily, and the first has the way out and the title.
    if (hud.title) title = { x: hud.exit ? from + 6 : width / 2, y: top, align: hud.exit ? "left" : "center" };
    if (hud.title || hud.exit) top += TALL + GAP;
    buttons.push(...rail(actions, edge[1] - edge[0], top, 1, { middle: width / 2 }));
  } else {
    const placed = rail(actions, edge[1] - from, top, 1, { right: edge[1] });
    buttons.push(...placed);
    // Under the way out, if the rail begins beside it.
    const start = Math.min(edge[1], ...placed.map(b => b.x - b.w / 2));
    if (hud.title) title = hud.exit && start - from < 170 ? { x: edge[0] + 4, y: ceiling + TALL + GAP + line / 2, align: "left" } : { x: from + 6, y: top, align: "left" };
  }
  return { sticks, buttons, ...title ? { title } : {} };
};

export const arrange: Layout = (hud, view) => (hud.layouts?.[shapeOf(view)] ?? standard)(hud, view);
