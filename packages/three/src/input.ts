// How a page is played in a browser: ThreeRT's input contract (android/INPUT.md), with the browser as one more client.
//
// A page lists the ways it can be played and what each needs. The device says what it has. The first way that fits is
// taken, the device's own before the others. No model, maker or browser is asked for by name.

export type Scheme = "gamepad" | "touch" | "keyboard";
/** `input` of a threert.json. A way that is left out cannot play the page. */
export interface PageInput {
  gamepad?: { needs: readonly string[]; pointer?: string };
  /** `controls`: "page" shows touch controls (controls.ts has some), "direct" takes taps and drags on the scene as they are. */
  touch?: { needs: readonly string[]; controls: string };
  keyboard?: { needs: readonly string[] };
}
const SCHEMES: readonly Scheme[] = ["gamepad", "touch", "keyboard"];

const matches = (query: string) => typeof matchMedia === "function" && matchMedia(query).matches;
/** Controllers in the standard layout that somebody has used on this page: a browser shows none before. */
export const pads = () => [...(navigator.getGamepads?.() ?? [])].filter(p => p?.connected && p.mapping === "standard") as Gamepad[];

/** What this browser delivers to a page, by the ids of contracts/capabilities.ts. */
export function detect(): string[] {
  return [
    ...matches("(any-pointer: coarse)") ? ["input.touch"] : [],
    // No browser tells of a keyboard. Where there is a mouse or a trackpad there is one.
    ...matches("(any-hover: hover)") && matches("(any-pointer: fine)") ? ["input.pointer", "input.text"] : [],
    ...pads().length ? ["input.buttons", "input.analog.left", "input.analog.right"] : [],
  ];
}
/** The way the device is used first: by what its main pointer is. */
export const mode = (): Scheme => matches("(pointer: coarse)") ? "touch" : "keyboard";

/** The way a page is played on a device, or undefined if it has none of the page's. */
export function admit(input: PageInput | undefined, capabilities: readonly string[], mode: Scheme): Scheme | undefined {
  if (!input) return mode;
  return [mode, ...SCHEMES.filter(s => s !== mode)].find(s => input[s]?.needs.every(id => capabilities.includes(id)));
}

/** How this page is played here: what its host says, or what the browser has. */
export function inputScheme(): Scheme {
  return (globalThis as { ThreeRT?: { device?: { inputScheme?: Scheme } } }).ThreeRT?.device?.inputScheme ?? mode();
}
