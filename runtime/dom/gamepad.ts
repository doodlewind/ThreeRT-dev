// The Gamepad API over what a host reads from its controllers.
// Android and the phones have one logical pad (Pad.java), a computer one for each controller.
import { fire } from "../js/core/fire.ts";

/** The buttons of the standard layout, by their place in it. */
export const PAD_BUTTONS = [
  "a", "b", "x", "y", "l1", "r1", "l2", "r2", "select", "start", "l3", "r3", "up", "down", "left", "right", "home",
] as const;
export type PadButton = typeof PAD_BUTTONS[number];
export type PadInput =
  | { type: "button"; code: PadButton; down: boolean }
  | { type: "axis"; lx: number; ly: number; rx: number; ry: number; lt?: number; rt?: number }
  | { type: "deck" }
  | { type: "cancel" };

const slots = new Map<string, number>(PAD_BUTTONS.map((name, i) => [name, i]));

function unit(v: number) { return Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0; }

/** Opt in only for pages which poll it. */
export class StandardPad {
  private axes = [0, 0, 0, 0];
  private values = new Float32Array(PAD_BUTTONS.length);
  private down = 0;
  // A tap can start and finish between two game frames. Latch it for one
  // sample. Never latch across a focus change or a controller cancellation.
  private taps = 0;
  private releasedAt = new Float64Array(PAD_BUTTONS.length);
  private seen = false;
  private timestamp = 0;
  private snapshot?: Gamepad;
  private readonly is: { id: string; index: number; motor?: Actuator };

  constructor(is: { id: string; index: number; motor?: Actuator } = { id: "ThreeRT Controller", index: 0 }) { this.is = is; }

  input(e: PadInput) {
    if (e.type === "cancel") return this.reset();
    this.snapshot = undefined;
    this.timestamp = performance.now();
    if (e.type === "axis") {
      this.axes[0] = unit(e.lx);
      this.axes[1] = unit(e.ly);
      this.axes[2] = unit(e.rx);
      this.axes[3] = unit(e.ry);
      if (e.lt !== undefined) this.values[6] = Math.max(0, unit(e.lt));
      if (e.rt !== undefined) this.values[7] = Math.max(0, unit(e.rt));
      if (this.axes.some(v => v !== 0) || this.values[6] || this.values[7]) this.seen = true;
    } else if (e.type === "button" && slots.has(e.code)) {
      const i = slots.get(e.code)!, bit = 1 << i;
      if (e.down) {
        if (!(this.down & bit)) this.taps |= bit;
        this.seen = true;
        this.down |= bit;
      } else {
        this.down &= ~bit;
        if (this.taps & bit) this.releasedAt[i] = this.timestamp;
      }
    }
  }

  poll = (): (Gamepad | null)[] => {
    if (!this.seen) return [];
    if (!this.snapshot) {
      // Drop obsolete taps during a load or long shader compilation.
      const now = performance.now();
      let presses = this.down;
      for (let i = 0; i < this.values.length && this.taps; ++i) {
        if (this.taps & (1 << i) && now - this.releasedAt[i] < 250) presses |= 1 << i;
      }
      const sample = this.sample(presses);
      const released = presses & ~this.down;
      this.taps = 0;
      if (!released) this.snapshot = sample;
      return [sample];
    }
    return [this.snapshot];
  };

  sample(presses = this.down, connected = true) {
    const buttons = Array.from(this.values, (analog, i) => {
      const value = analog || ((presses >> i) & 1);
      return Object.freeze({ pressed: !!(presses & (1 << i)) || value >= .5, touched: value > 0, value });
    });
    return Object.freeze({
      id: this.is.id, index: this.is.index, connected, mapping: "standard",
      axes: Object.freeze(this.axes.slice()), buttons: Object.freeze(buttons),
      timestamp: this.timestamp, vibrationActuator: this.is.motor ?? (globalThis as { __rumble?: unknown }).__rumble ?? null,
    }) as unknown as Gamepad;
  }

  reset() {
    this.axes.fill(0);
    this.values.fill(0);
    this.down = this.taps = 0;
    this.seen = false;
    this.snapshot = undefined;
  }
}

/** The Gamepad specification's limit for one effect. */
const LONGEST = 5000;

/** A pad's `vibrationActuator`, over a motor that is told to run for a time, or not to. */
export class Actuator {
  readonly type = "dual-rumble";
  readonly effects = Object.freeze(["dual-rumble"]);
  private readonly run: (strong: number, weak: number, milliseconds: number) => void;
  private playing?: { end(result: string): void };
  constructor(run: (strong: number, weak: number, milliseconds: number) => void) { this.run = run; }

  playEffect(type: string, { duration = 0, startDelay = 0, strongMagnitude = 0, weakMagnitude = 0 }: GamepadEffectParameters = {}) {
    if (type !== "dual-rumble") return Promise.reject(new DOMException(`Cannot play a ${type}`, "NotSupportedError"));
    if (!(duration >= 0 && startDelay >= 0 && duration + startDelay <= LONGEST && [strongMagnitude, weakMagnitude].every(m => m >= 0 && m <= 1)))
      return Promise.reject(new TypeError("Invalid vibration parameters"));
    this.playing?.end("preempted");
    return new Promise<string>(resolve => {
      const start = () => this.run(strongMagnitude, weakMagnitude, duration);
      const timers = [setTimeout(() => effect.end("complete"), startDelay + duration)];
      if (startDelay) timers.push(setTimeout(start, startDelay)); else start();
      const effect = this.playing = { end: (result: string) => {
        timers.forEach(clearTimeout);
        if (this.playing === effect) this.playing = undefined;
        resolve(result);
      } };
    });
  }

  reset() {
    this.playing?.end("preempted");
    this.run(0, 0, 0);
    return Promise.resolve("complete");
  }
}

/** What a computer's host tells of its controllers, and does for them. */
export interface GamepadHost {
  defineHandlers(target: object, types: string[]): void;
  rumble?(index: number, strong: number, weak: number, milliseconds: number): void;
  /**
   * A controller's axes (left x, y, right x, y; down is positive) and then its buttons, in the standard layout: when
   * the player first uses it, and at each change. Nothing: it is gone.
   */
  gamepad(index: number, state?: ArrayLike<number>, id?: string, vibrates?: boolean): void;
}

/** `navigator.getGamepads` and its events, for as many controllers as there are. `used` hears of each new press. */
export function installGamepads(host: GamepadHost, used: () => void) {
  const g = globalThis as any;
  const pads: ({ pad: StandardPad; down: boolean[] } | undefined)[] = [];
  g.GamepadEvent ??= class GamepadEvent extends Event {
    readonly gamepad: Gamepad;
    constructor(type: string, init: GamepadEventInit) { super(type, init); this.gamepad = init.gamepad; }
  };
  host.defineHandlers(g, ["gamepadconnected", "gamepaddisconnected"]);
  // (Browsers answer with empty places too.)
  g.navigator.getGamepads = () => Array.from({ length: Math.max(4, pads.length) }, (_, i) => pads[i]?.pad.poll()[0] ?? null);
  host.gamepad = (index, state, id = "", vibrates) => {
    const before = pads[index];
    if (!state) {
      if (!before) return;
      pads[index] = undefined;
      before.pad.reset();
      fire(g, new g.GamepadEvent("gamepaddisconnected", { gamepad: before.pad.sample(0, false) }));
      return;
    }
    const motor = vibrates ? new Actuator((...effect) => host.rumble?.(index, ...effect)) : undefined;
    const { pad, down } = pads[index] ??= { pad: new StandardPad({ id, index, motor }), down: [] };
    const [lx, ly, rx, ry, ...values] = Array.from(state);
    let pressed = false;
    PAD_BUTTONS.forEach((code, i) => {
      const now = values[i] >= .5;
      if (now === !!down[i]) return;
      down[i] = now;
      pressed ||= now;
      if (code !== "l2" && code !== "r2") pad.input({ type: "button", code, down: now });
    });
    pad.input({ type: "axis", lx, ly, rx, ry, lt: values[6], rt: values[7] });
    if (pressed) used();
    if (!before) fire(g, new g.GamepadEvent("gamepadconnected", { gamepad: pad.sample() }));
  };
}
