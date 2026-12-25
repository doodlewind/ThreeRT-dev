// What a title needs and what a device has (android/INPUT.md).
//
// A capability id names one behavior the shell gives a game: buttons it can
// read, contacts on the game's screen, a second screen. It never names a
// device model. A device reports the ids it provides (Capabilities.java
// detects them on Android); a title declares the ways it can be played
// (`input` in the catalog) and the ids each way needs. Admission is a pure
// function of the two, so the build, the library, the second screen and a
// command-line matrix (catalog/admit.ts) all reach the same answer before a
// title is opened. Admission.java applies the same rules on the device; both
// read catalog/test/admission.tsv.
//
// Every client is such a device: the Android handhelds and phones, ThreeRT
// for iPhone, Mac and Windows. A client reports only what it has, and it
// never draws controls of its own for a title: what a player sees comes from
// the title's declaration, through the scheme admission picks. A title that
// cannot be played in a way a device has says so in that device's library.
//
// These are the input ids of the registry in contracts/capabilities.ts, which
// also has what a page's host gives it besides (docs/HOSTS.md).
import type { KnownCapability } from "../../contracts/capabilities.ts";

export const CAPABILITIES = [
  // A D-pad, face buttons, shoulders and Start, normalized by Pad.java.
  "input.buttons",
  // Analog sticks. A D-pad does not count as a stick.
  "input.analog.left",
  "input.analog.right",
  // Contacts on the screen that shows the game.
  "input.touch",
  // Contacts on the second screen, where the menu's touchpad lives. Requires
  // display.auxiliary; it does not imply input.touch.
  "input.touch.auxiliary",
  // A real mouse or trackpad. A handheld's virtual mouse mode does not count.
  "input.pointer",
  // A hardware keyboard.
  "input.text",
  // A second screen beside the game, used by the menu.
  "display.auxiliary",
] as const satisfies readonly KnownCapability[];
export type Capability = typeof CAPABILITIES[number];

/** The ways to play a title. A device offers the schemes it has the capabilities for:
 * `gamepad` a controller, `touch` the screen, `keyboard` a keyboard and a mouse
 * (the desktop page as it was written). */
export const SCHEMES = ["gamepad", "touch", "keyboard"] as const;
export type Scheme = typeof SCHEMES[number];

/** What a page is told about its primary pointer: `(pointer: fine)` and
 * `(hover: hover)` with no touch points, or `(pointer: coarse)` and
 * `(hover: none)` with touch points. Pages show their touch controls on a
 * coarse pointer. */
export type PagePointer = "fine" | "coarse";

export interface GamepadInput {
  /** What the controller mapping (catalog/profiles.ts) needs. */
  needs: Capability[];
  /** The pointer the page sees while it is played with a controller. Absent,
   * `fine`: a desktop page, driven by the keys and mouse the profile
   * synthesizes. `coarse` when the profile plays through the page's own touch
   * controls, which then stay on screen. */
  pointer?: PagePointer;
}

export interface TouchInput {
  /** Usually `input.touch`. */
  needs: Capability[];
  /** `page`: the page shows its own touch controls on a coarse pointer.
   * `direct`: taps and drags on the scene are the game, and nothing appears. */
  controls: "page" | "direct";
}

/** The page as a desktop browser runs it: its own keys and mouse, a fine pointer. */
export interface KeyboardInput {
  /** `input.text`, `input.pointer` or both. */
  needs: Capability[];
}

/** A title's `input` in the catalog. An absent scheme cannot play the title. */
export interface TitleInput {
  gamepad?: GamepadInput;
  touch?: TouchInput;
  keyboard?: KeyboardInput;
}

export type Admission =
  | {
    ok: true;
    scheme: Scheme;
    /** The device's input mode the title was admitted in. */
    mode: Scheme;
    /** False when the title plays another way than the device's input mode. */
    preferred: boolean;
    /** The preferred scheme exists but needs hardware this device lacks. */
    missingPreferred?: Capability[];
    /** False for a title without an `input` declaration (a local project). */
    declared: boolean;
    pointer: PagePointer;
  }
  | { ok: false; mode: Scheme; misses: Partial<Record<Scheme, Capability[]>> };

const has = (caps: readonly string[], id: string) => caps.includes(id);

/** The capabilities in `needs` the device lacks, in declaration order. */
export function misses(needs: readonly string[], caps: readonly string[]): Capability[] {
  return needs.filter(id => !has(caps, id)) as Capability[];
}

/** The input modes a device can be put in, in this order: the controller with
 * buttons, touch with a touchscreen, the keyboard with a keyboard and a mouse.
 * Without a touchscreen a handheld is always a controller device; without
 * buttons a phone is always a touch device. */
export function inputModes(caps: readonly string[]): Scheme[] {
  const modes: Scheme[] = [];
  if (has(caps, "input.buttons")) modes.push("gamepad");
  if (has(caps, "input.touch")) modes.push("touch");
  if (has(caps, "input.text") && has(caps, "input.pointer")) modes.push("keyboard");
  return modes;
}

/** The mode in effect: the user's choice (or the client's, a desktop's
 * keyboard) when the device offers it, otherwise the first it offers. */
export function inputMode(caps: readonly string[], preference?: string): Scheme {
  const modes = inputModes(caps);
  if (modes.includes(preference as Scheme)) return preference as Scheme;
  return modes[0] ?? "gamepad";
}

/** What the page is told about its pointer under a scheme. */
export function pagePointer(input: TitleInput | undefined, scheme: Scheme): PagePointer {
  if (scheme === "touch") return "coarse";
  if (scheme === "keyboard") return "fine";
  return input?.gamepad?.pointer ?? "fine";
}

/**
 * Whether a device with `caps` in input mode `mode` can play a title, and
 * how. The mode's own scheme comes first; another scheme the device has wins
 * over refusing the title. A title without a declaration is admitted in the
 * device's mode: nothing about it is known before it runs.
 */
export function admit(input: TitleInput | undefined, caps: readonly string[], mode: Scheme): Admission {
  if (!input) return { ok: true, scheme: mode, mode, preferred: true, declared: false, pointer: pagePointer(undefined, mode) };
  const order: Scheme[] = [mode, ...SCHEMES.filter(s => s !== mode)];
  for (const scheme of order) {
    const spec = input[scheme];
    if (spec && misses(spec.needs, caps).length === 0) {
      const preferred = scheme === mode;
      return { ok: true, scheme, mode, preferred, declared: true, pointer: pagePointer(input, scheme),
        ...(!preferred && input[mode] ? { missingPreferred: misses(input[mode].needs, caps) } : {}),
      };
    }
  }
  const out: Partial<Record<Scheme, Capability[]>> = {};
  for (const scheme of SCHEMES) if (input[scheme]) out[scheme] = misses(input[scheme]!.needs, caps);
  return { ok: false, mode, misses: out };
}

const NAMES: Record<Capability, string> = {
  "input.buttons": "a controller",
  "input.analog.left": "a left stick",
  "input.analog.right": "a right stick",
  "input.touch": "a touchscreen",
  "input.touch.auxiliary": "a touch second screen",
  "input.pointer": "a mouse",
  "input.text": "a keyboard",
  "display.auxiliary": "a second screen",
};

/** One scheme's misses in words: "a touchscreen", "a controller with a right stick". */
export function need(scheme: Scheme, missing: readonly Capability[]): string {
  if (scheme === "gamepad" && !missing.includes("input.buttons")) {
    const sticks = missing.filter(id => id === "input.analog.left" || id === "input.analog.right");
    const rest = missing.filter(id => !(sticks as string[]).includes(id)).map(id => NAMES[id]);
    const stick = sticks.length === 2 ? "a controller with two sticks"
      : sticks.length ? "a controller with " + NAMES[sticks[0]] : "";
    return [stick, ...rest].filter(Boolean).join(" and ");
  }
  return missing.map(id => NAMES[id]).join(" and ");
}

/** Per scheme: the badge of a title that plays only that way, how it plays, the
 * sentence for a mode the title lacks, and the badge of a title that needs it. */
const WORDS: Record<Scheme, { only: string; plays: string; lacks: string; needs: string }> = {
  gamepad: { only: "Controller only", plays: "Plays with the controller", lacks: "This title has no controller support", needs: "Needs controller" },
  touch: { only: "Touch only", plays: "Plays by touch", lacks: "This title has no touch controls", needs: "Needs touch" },
  keyboard: { only: "Keyboard only", plays: "Plays with a keyboard and mouse", lacks: "This title has no keyboard controls", needs: "Needs keyboard" },
};

/** The words the library and the second screen show for a title. A short badge
 * for the tile, and a sentence for the hint line. Absent when there is nothing to say. */
export function notice(admission: Admission): { badge: string; detail: string } | undefined {
  if (admission.ok) {
    if (admission.preferred) return;
    if (admission.missingPreferred) {
      const labels = { gamepad: "Controller", touch: "Touch", keyboard: "Keyboard" };
      const needs = admission.missingPreferred.map(id => NAMES[id]).join(" and ");
      return { badge: labels[admission.scheme], detail: WORDS[admission.scheme].plays + " · " + labels[admission.mode] + " mode needs " + needs };
    }
    return { badge: WORDS[admission.scheme].only, detail: WORDS[admission.scheme].plays + " · " + WORDS[admission.mode].lacks };
  }
  const missed = SCHEMES.filter(s => admission.misses[s]);
  const needs = missed.map(s => need(s, admission.misses[s]!));
  return {
    badge: missed.length === 1 ? WORDS[missed[0]].needs : "Unavailable",
    detail: "Not available on this device · Needs " + needs.join(" or "),
  };
}

/** Problems with a catalog title's `input`, for the build (empty when valid). */
export function validateInput(input: unknown, where: string): string[] {
  const problems: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) return [`${where}: input must declare gamepad and/or touch`];
  const spec = input as Record<string, unknown>;
  for (const key of Object.keys(spec)) if (!(SCHEMES as readonly string[]).includes(key)) problems.push(`${where}: unknown scheme ${key}`);
  if (!SCHEMES.some(s => spec[s])) problems.push(`${where}: input declares no scheme`);
  for (const scheme of SCHEMES) {
    const value = spec[scheme] as Record<string, unknown> | undefined;
    if (value === undefined) continue;
    if (!value || typeof value !== "object" || !Array.isArray(value.needs)) { problems.push(`${where}: ${scheme}.needs must be a list`); continue; }
    for (const id of value.needs) {
      if (!(CAPABILITIES as readonly string[]).includes(id as string)) problems.push(`${where}: ${scheme} needs unknown capability ${id}`);
    }
    if (value.needs.includes("input.touch.auxiliary") && !value.needs.includes("display.auxiliary")) {
      problems.push(`${where}: ${scheme} needs input.touch.auxiliary without display.auxiliary`);
    }
    if (scheme === "gamepad") {
      if (!value.needs.includes("input.buttons")) problems.push(`${where}: gamepad needs input.buttons`);
      if (value.pointer !== undefined && value.pointer !== "fine" && value.pointer !== "coarse") problems.push(`${where}: gamepad.pointer must be fine or coarse`);
    } else if (scheme === "keyboard") {
      if (!value.needs.length || value.needs.some(id => id !== "input.text" && id !== "input.pointer")) {
        problems.push(`${where}: keyboard needs input.text, input.pointer or both`);
      }
    } else if (value.controls !== "page" && value.controls !== "direct") problems.push(`${where}: touch.controls must be page or direct`);
  }
  return problems;
}

/** Reference devices for the static matrix (catalog/devices.json). */
export interface DeviceProfile { id: string; name: string; capabilities: Capability[] }
