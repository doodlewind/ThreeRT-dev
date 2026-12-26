// What fingers do on a HUD. A finger belongs to what it came down on until it lifts, wherever it goes.
import type { HudAction } from "./hud.ts";
import type { Placed, PlacedStick } from "./layout.ts";
import { theme } from "./theme.ts";

export interface Point { x: number; y: number }
/** How far around a stick and around a button a finger still counts. */
const AROUND = { stick: 14, button: 3 };
/** Of a stick's throw: what a resting thumb may move. */
const QUIET = 0.075;

type Held = { stick: "left" | "right" } | { action: HudAction };

export class Pad {
  /** -1 to 1 right and down, never longer than 1. The objects stay the same. */
  readonly move: Point = { x: 0, y: 0 };
  readonly look: Point = { x: 0, y: 0 };
  /** Where the thumbs are on their sticks, as `move` and `look`, without the quiet middle: for drawing. */
  readonly thumbs = { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } };
  private held = new Map<number, Held>();
  private placed: Placed = { sticks: [], buttons: [] };

  /** New places. Fingers that are down let go. */
  place(placed: Placed) {
    this.release();
    this.placed = placed;
  }
  /** Whether the HUD takes this finger. The scene can have the others. */
  down(id: number, x: number, y: number): boolean {
    const button = this.placed.buttons.find(b => inside(b, x, y, AROUND.button));
    if (button) {
      this.held.set(id, { action: button.action });
      return true;
    }
    const stick = this.placed.sticks.find(s => Math.hypot(x - s.x, y - s.y) < s.r + AROUND.stick);
    if (!stick || this.holds(stick.side)) return false;
    this.held.set(id, { stick: stick.side });
    this.steer(stick, x, y);
    return true;
  }
  drag(id: number, x: number, y: number) {
    const held = this.held.get(id);
    if (held && "stick" in held) this.steer(this.placed.sticks.find(s => s.side === held.stick)!, x, y);
  }
  /** A button runs when the finger leaves it on the button. */
  up(id: number, x: number, y: number) {
    const held = this.held.get(id);
    this.cancel(id);
    if (held && "action" in held && this.placed.buttons.some(b => b.action === held.action && inside(b, x, y, AROUND.button * 4))) held.action.run();
  }
  cancel(id: number) {
    const held = this.held.get(id);
    this.held.delete(id);
    if (held && "stick" in held) this.set(held.stick, 0, 0);
  }
  release() {
    for (const id of [...this.held.keys()]) this.cancel(id);
  }
  holds(what: "left" | "right" | HudAction): boolean {
    for (const h of this.held.values()) if ("stick" in h ? h.stick === what : h.action === what) return true;
    return false;
  }
  private steer(s: PlacedStick, x: number, y: number) {
    const far = s.r * theme.stick.throw;
    this.set(s.side, (x - s.x) / far, (y - s.y) / far);
  }
  private set(side: "left" | "right", x: number, y: number) {
    const long = Math.hypot(x, y), thumb = this.thumbs[side], value = side === "left" ? this.move : this.look;
    const reach = long > 1 ? 1 / long : 1, k = long > QUIET ? Math.min(1, (long - QUIET) / (1 - QUIET)) / long : 0;
    thumb.x = x * reach, thumb.y = y * reach;
    value.x = x * k, value.y = y * k;
  }
}
const inside = (b: { x: number; y: number; w: number; h: number }, x: number, y: number, more: number) => Math.abs(x - b.x) <= b.w / 2 + more && Math.abs(y - b.y) <= b.h / 2 + more;
