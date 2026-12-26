import type { Layout, Shape } from "./layout.ts";

export interface HudAction {
  label: string;
  /** An SVG path in a box of 24 × 24, drawn as a line. */
  icon?: string;
  run(): void;
  /** For something that is on or off: whether it is on. The game says so, whoever switched it. */
  pressed?(): boolean;
}

/** What a game shows and takes. The sticks stay where they are, and nothing goes away by itself. */
export interface Hud {
  /** The button above the left stick, and the one above the right stick. */
  left?: HudAction;
  right?: HudAction;
  /** Buttons along the top edge, and along the bottom edge between the sticks. */
  top?: HudAction[];
  bottom?: HudAction[];
  /** The words under the sticks. A stick with `false` is left out. */
  moveLabel?: string | false;
  lookLabel?: string | false;
  /** A button in the top left corner, on a host that has no way out of its own. */
  exit?: HudAction;
  /** Where the player is, or what there is to do. It is asked before every frame. */
  title?(): string;
  /** Another arrangement for some shapes of a screen than layout.ts has. */
  layouts?: Partial<Record<Shape, Layout>>;
}

/** An entry of `hud` in threert.json. */
export interface HudWay { id: string; needs: readonly string[] }

/** The first of a game's ways to show its HUD that this host can do: `way(manifest.hud)?.id`. */
export function way<W extends HudWay>(ways: readonly W[], has: (capability: string) => boolean = id => (globalThis as { ThreeRT?: { has(id: string): boolean } }).ThreeRT?.has(id) ?? id === "ui.html"): W | undefined {
  return ways.find(w => w.needs.every(has));
}
