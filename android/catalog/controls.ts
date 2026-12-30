// Android supplies normalized inputs. Synthesize standard DOM events for both hosts from
// declarative threert.json `controls` specs with zero per-game conditionals.
import { StandardPad } from "../../runtime/dom/gamepad.ts";
import type { AimSpec, CompanionSpec, ControlTarget, ControlsSpec, GamepadButton, TrialSpec } from "./manifest.ts";

// What a person does with a controller is theirs, as with a mouse. (In a browser, where bench/dev runs the reference, a
// script has only its own events and clicks.)
type Own = { _fire?(event: Event): boolean; _click?(): void };
const fire = (to: EventTarget & Own, event: Event) => to._fire ? to._fire(event) : to.dispatchEvent(event);
const press = (on: HTMLElement & Own) => on._click ? on._click() : on.click();

export type Button = GamepadButton;

export type PadEvent =
  | { type: "button"; code: Button; down: boolean }
  | { type: "axis"; lx: number; ly: number; rx: number; ry: number; lt?: number; rt?: number }
  | { type: "deck"; index: number; down: boolean }
  | { type: "cancel" };

export type Game = {
  roomRequired?: boolean;
  controlSpec?: ControlsSpec;
  companion?: CompanionSpec;
  controls?: Record<string, string>;
  trialSpec?: TrialSpec;
  guestTrial?: boolean;
};

export function visible(selector: string): HTMLElement | undefined {
  const e = document.querySelector<HTMLElement>(selector);
  if (!e || e.hidden || e.matches(":disabled") || e.closest("[hidden], .hidden")) return;
  if (e.offsetWidth === 0 && e.offsetHeight === 0) return;
  for (let p: HTMLElement | null = e; p; p = p.parentElement) {
    if (p.style?.display === "none" || p.style?.visibility === "hidden") return;
  }
  return e;
}

export function click(selector: string | readonly string[]) {
  const list = typeof selector === "string" ? [selector] : selector;
  for (const s of list) {
    const e = visible(s);
    if (e) {
      press(e);
      return true;
    }
  }
  return false;
}

function key(code: string, down: boolean, repeat = false) {
  const k = code === "Space" ? " " : code.startsWith("Key") ? code.slice(3).toLowerCase() : code;
  fire(typeof document.body?.dispatchEvent === "function" ? document.body : document, new KeyboardEvent(down ? "keydown" : "keyup", {
    bubbles: true, cancelable: true, key: k, code, repeat,
  }));
}

// A ramped key starts at this share of frames held down and reaches all of
// them after its ramp. Games that steer by holding a key smooth the pulses
// into a partial turn, so a tap nudges instead of swinging to full lock.
const RAMP_FLOOR = .25;
type Ramp = { start: number; seconds: number; due: number; on: boolean };

const normalized = (v: number) => Number.isFinite(v) ? Math.max(-1, Math.min(v, 1)) : 0;
// Pad.java has already cut its dead zone and rescaled what is left to 0..1;
// a second dead zone here made a half-tilted stick barely turn.
const curve = (v: number) => Math.sign(v) * Math.abs(normalized(v)) ** 1.5;
// Pointer-lock look in CSS px/s at full tilt. Web FPS cameras turn about
// 0.1° per px, so this is roughly 120°/s, and holding the stick at its rim
// ramps a further 70% for about-turns. Touch-zone aim keeps its drag speed.
const LOCKED_LOOK = [1200, 700] as const, TOUCH_LOOK = [540, 420] as const;
const RIM = .85, RIM_DELAY = .15, RIM_RAMP = .35, RIM_BOOST = .7;

type Contact = { target: HTMLElement; id: number; x: number; y: number };

// Synthetic PointerEvents do not establish browser capture. Track each
// contact separately so an aim drag can continue while an action button is held.
function touch(point: Contact, phase: "down" | "move" | "up" | "cancel", dx = 0, dy = 0) {
  const end = phase === "up" || phase === "cancel";
  point.x += dx;
  point.y += dy;
  fire(point.target, new PointerEvent("pointer" + phase, {
    pointerId: point.id, pointerType: "touch", isPrimary: point.id === 0x7401,
    clientX: point.x, clientY: point.y, screenX: point.x, screenY: point.y,
    movementX: dx, movementY: dy, button: phase === "move" ? -1 : 0,
    buttons: end ? 0 : 1, pressure: end ? 0 : .5, bubbles: true, cancelable: true, view: window,
  }));
  if (end && point.target.hasPointerCapture?.(point.id)) point.target.releasePointerCapture(point.id);
}

function normalizeControlSpec(game: Game): ControlsSpec {
  if (game.controlSpec) return game.controlSpec;
  const flat = game.controls ?? {};
  const bindings: Partial<Record<GamepadButton, ControlTarget>> = {};
  for (const [k, v] of Object.entries(flat)) {
    if (k === "stick" || k === "aim" || typeof v !== "string") continue;
    bindings[k as GamepadButton] = v;
  }
  return {
    stick: (flat.stick as ControlsSpec["stick"]) ?? undefined,
    aim: (flat.aim as AimSpec) ?? undefined,
    bindings,
  };
}

function targetKey(target: ControlTarget): string {
  if (typeof target === "string") return target;
  if ("key" in target) return target.key;
  if ("touch" in target) return "touch:" + target.touch;
  return "click:" + (Array.isArray(target.click) ? target.click.join("|") : target.click);
}

export class Controller {
  readonly game: Game;
  readonly spec: ControlsSpec;
  readonly standard?: StandardPad;
  private held = new Map<string, string>();
  private targets = new Map<string, ControlTarget>();
  private touchContacts = new Map<string, Contact>();
  private nextTouchId = 0x7402;
  private x = .5;
  private y = .4;
  private vx = 0;
  private vy = 0;
  private buttons = 0;
  private capture?: Element;
  private cursor?: HTMLElement;
  private raf = 0;
  private t = 0;
  private rim = 0;
  private ramps = new Map<string, Ramp>();
  private pulse = 0;
  private aim?: Contact;

  constructor(game: Game) {
    this.game = game;
    this.spec = normalizeControlSpec(game);
    if (this.spec.gamepad === "standard") this.standard = new StandardPad();
  }

  // One physical button, stick direction, trigger or trial track per source.
  hold(source: string, action: ControlTarget | undefined, down: boolean) {
    const previous = this.held.get(source);
    if (previous !== undefined) {
      if (down) return;
      this.held.delete(source);
      if (previous && !this.has(previous)) {
        const target = this.targets.get(previous) ?? previous;
        this.send(previous, target, false);
      }
    } else if (down && action) {
      const id = targetKey(action);
      this.targets.set(id, action);
      const duplicate = this.has(id);
      this.held.set(source, id);
      if (!duplicate) this.send(id, action, true);
    }
  }

  private has(id: string) {
    for (const v of this.held.values()) if (v === id) return true;
    return false;
  }

  private send(id: string, target: ControlTarget, down: boolean) {
    if (typeof target === "object") {
      if ("key" in target) {
        if (down) this.ramp(target.key, target.ramp);
        else this.release(target.key);
        return;
      }
      if ("click" in target) {
        if (down) click(target.click);
        return;
      }
      if ("touch" in target) {
        if (down) {
          const el = document.querySelector<HTMLElement>(target.touch);
          if (!el) return;
          const b = el.getBoundingClientRect?.();
          const fb = target.fallback ?? [.89, .89];
          const contact: Contact = {
            target: el,
            id: this.nextTouchId++,
            x: b?.width ? b.left + b.width / 2 : innerWidth * fb[0],
            y: b?.height ? b.top + b.height / 2 : innerHeight * fb[1],
          };
          this.touchContacts.set(id, contact);
          touch(contact, "down");
        } else {
          const contact = this.touchContacts.get(id);
          if (contact) {
            this.touchContacts.delete(id);
            touch(contact, "up");
          }
        }
        return;
      }
    }
    switch (target) {
      case "Mouse0": case "Mouse2":
        this.pointer(down ? "down" : "up", target === "Mouse0" ? 0 : 2);
        return;
      case "WheelUp": case "WheelDown":
        const canvas = document.querySelector("canvas");
        if (down && canvas) fire(canvas, new WheelEvent("wheel", {
          deltaY: target === "WheelUp" ? -100 : 100, bubbles: true, cancelable: true,
          clientX: innerWidth * this.x, clientY: innerHeight * this.y,
        }));
        return;
      default:
        if (down) key(target, true);
        else this.release(target);
    }
  }

  // The first pulse is a real press; the rest are marked as repeats, so a
  // menu that acts on a fresh press moves once while driving sees the pulses.
  private ramp(code: string, seconds: number) {
    if (this.ramps.has(code)) return;
    this.ramps.set(code, { start: performance.now(), seconds, due: 0, on: true });
    key(code, true);
    this.pulse ||= requestAnimationFrame(this.pulses);
  }

  private release(code: string) {
    const ramp = this.ramps.get(code);
    this.ramps.delete(code);
    if (!ramp || ramp.on) key(code, false);
  }

  private pulses = () => {
    this.pulse = 0;
    if (!this.ramps.size) return;
    const now = performance.now();
    for (const [code, ramp] of this.ramps) {
      const share = Math.min(1, RAMP_FLOOR + (1 - RAMP_FLOOR) * (now - ramp.start) / 1000 / ramp.seconds);
      ramp.due += share;
      const on = ramp.due >= 1;
      if (on) ramp.due -= 1;
      if (on !== ramp.on) {
        ramp.on = on;
        key(code, on, on);
      }
    }
    this.pulse = requestAnimationFrame(this.pulses);
  };

  // A pointer-lock game is in its menus whenever nothing holds the lock. A
  // held button or stick direction keeps the target it pressed, so the press
  // that starts or leaves play still releases the key it sent.
  private menu() {
    const menu = this.spec.menuBindings;
    return menu && this.spec.aim === "relative" && !document.pointerLockElement ? menu : undefined;
  }

  private bindings() {
    const menu = this.menu();
    return menu ? { ...this.spec.bindings, ...menu } : this.spec.bindings ?? {};
  }

  private menuConfirm() {
    return this.spec.menuConfirm?.length ? click(this.spec.menuConfirm) : false;
  }

  input(e: PadEvent) {
    if (e.type === "cancel") { this.reset(); return; }
    if (e.type === "deck") {
      if (Number.isInteger(e.index) && e.index >= 0) {
        this.hold("deck:" + e.index, this.game.companion?.deck?.[e.index]?.action, e.down);
      }
      return;
    }
    if (this.standard && (e.type === "axis" || !Object.hasOwn(this.spec.bindings ?? {}, e.code))) {
      this.standard.input(e);
      return;
    }
    if (e.type === "button") {
      const button = e.code;
      const bindings = this.bindings();
      if (!Object.hasOwn(bindings, button)) {
        if (!e.down) this.hold(button, undefined, false);
        return;
      }
      if (e.down && (button === "a" || button === "start") && !this.held.has(button) && this.menuConfirm()) {
        this.held.set(button, "");
        return;
      }
      this.hold(button, bindings[button], e.down);
      return;
    }

    if (this.spec.stick && this.spec.stick !== "pointer") {
      const arrow = this.spec.stick === "arrows";
      // In menus the stick steps like the D-pad's menu keys.
      const menu = this.menu();
      const code = (dpad: "up" | "down" | "left" | "right", play: string) => {
        const target = menu?.[dpad];
        return typeof target === "string" ? target : play;
      };
      this.direction("ls-up", code("up", arrow ? "ArrowUp" : "KeyW"), -e.ly);
      this.direction("ls-down", code("down", arrow ? "ArrowDown" : "KeyS"), e.ly);
      this.direction("ls-left", code("left", arrow ? "ArrowLeft" : "KeyA"), -e.lx);
      this.direction("ls-right", code("right", arrow ? "ArrowRight" : "KeyD"), e.lx);
    }
    if (this.spec.aim === "arrows") {
      this.direction("rs-up", "ArrowUp", -e.ry);
      this.direction("rs-down", "ArrowDown", e.ry);
      this.direction("rs-left", "ArrowLeft", -e.rx);
      this.direction("rs-right", "ArrowRight", e.rx);
      return;
    }
    this.vx = curve(e.rx) || (this.spec.stick === "pointer" ? curve(e.lx) : 0);
    this.vy = curve(e.ry) || (this.spec.stick === "pointer" ? curve(e.ly) : 0);
    if (Math.abs(this.vx) <= RIM) this.rim = 0;
    if (!this.vx && !this.vy && this.aim) this.stopAim();
    if ((this.vx || this.vy) && !this.raf) {
      this.t = performance.now();
      this.raf = requestAnimationFrame(this.advance);
    }
  }

  private direction(source: string, code: string, value: number) {
    this.hold(source, code, normalized(value) > (this.held.has(source) ? .26 : .46));
  }

  private isRelativeAim(): boolean {
    if (typeof this.spec.aim === "object" && this.spec.aim.mode === "touch-zone") return true;
    return this.spec.aim === "relative" && !!document.pointerLockElement;
  }

  private advance = () => {
    this.raf = 0;
    if (!this.vx && !this.vy) return;
    const t = performance.now();
    // A slow device still turns at the same rate; only a real stall is cut.
    const dt = Math.max(0, Math.min(100, t - this.t)) * .001;
    this.t = t;
    if (this.isRelativeAim()) {
      if (this.cursor) {
        this.cursor.remove();
        this.cursor = undefined;
      }
      const locked = this.spec.aim === "relative";
      this.rim = Math.abs(this.vx) > RIM ? this.rim + dt : 0;
      const boost = locked ? 1 + RIM_BOOST * Math.min(Math.max((this.rim - RIM_DELAY) / RIM_RAMP, 0), 1) : 1;
      const [sx, sy] = locked ? LOCKED_LOOK : TOUCH_LOOK;
      this.look(this.vx * dt * sx * boost, this.vy * dt * sy);
    } else {
      this.move(this.x + this.vx * dt * .75, this.y + this.vy * dt * .75 * innerWidth / innerHeight);
      this.showCursor();
    }
    this.raf = requestAnimationFrame(this.advance);
  };

  private showCursor() {
    if (!document.body) return;
    if (!this.cursor) {
      const e = document.createElement("div");
      e.setAttribute("aria-hidden", "true");
      e.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;width:12px;height:12px;" +
        "border:2px solid #fff;border-radius:50%;background:#0c1729aa;box-shadow:0 0 0 2px #13213799";
      document.body.appendChild(e);
      this.cursor = e;
    }
    this.cursor.style.left = (innerWidth * this.x - 8) + "px";
    this.cursor.style.top = (innerHeight * this.y - 8) + "px";
  }

  move(x: number, y: number) {
    const oldX = this.x, oldY = this.y;
    this.x = Math.max(0, Math.min(1 - 1 / innerWidth, x));
    this.y = Math.max(0, Math.min(1 - 1 / innerHeight, y));
    this.look((this.x - oldX) * innerWidth, (this.y - oldY) * innerHeight);
  }

  private stopAim(cancel = false) {
    if (this.aim) touch(this.aim, cancel ? "cancel" : "up");
    this.aim = undefined;
  }

  private look(dx: number, dy: number) {
    const aim = this.spec.aim;
    if (!aim || typeof aim === "string") return this.pointer("move", -1, dx, dy);
    const [xMin, yMin, xMax, yMax] = aim.bounds ?? [.46, .01, .98, .99];
    const [ox, oy] = aim.origin ?? [.72, .5];
    if (this.aim && (
      !this.aim.target.isConnected ||
      this.aim.x + dx < innerWidth * xMin ||
      this.aim.x + dx > innerWidth * xMax ||
      this.aim.y + dy < Math.max(5, innerHeight * yMin) ||
      this.aim.y + dy > Math.min(innerHeight - 5, innerHeight * yMax)
    )) {
      this.stopAim();
    }
    if (!this.aim) {
      const target = document.querySelector<HTMLElement>(aim.selector);
      if (!target) return;
      this.aim = { target, id: 0x7401, x: innerWidth * ox, y: innerHeight * oy };
      touch(this.aim, "down");
    }
    touch(this.aim, "move", dx, dy);
  }

  private pointer(kind: "down" | "move" | "up" | "cancel", button: number, dx = 0, dy = 0) {
    const clientX = this.x * innerWidth, clientY = this.y * innerHeight;
    const target = (document.pointerLockElement as Element | null) ?? this.capture ?? document.elementFromPoint?.(clientX, clientY) ?? document.querySelector("canvas");
    if (!target) return;
    const bit = button === 0 ? 1 : 2;
    if (kind === "down") {
      this.capture = target;
      this.buttons |= bit;
    } else if (kind === "up") this.buttons &= ~bit;
    else if (kind === "cancel") this.buttons = 0;
    const init = {
      view: window, clientX, clientY, movementX: dx, movementY: dy,
      button, buttons: this.buttons, bubbles: true, cancelable: true,
      pointerType: "mouse", isPrimary: true, pointerId: 1,
    };
    const allow = fire(target, new PointerEvent("pointer" + kind, init));
    if (kind !== "cancel" && allow) {
      fire(target, new MouseEvent("mouse" + kind, { ...init, button: Math.max(button, 0) }));
      if (kind === "up" && button === 0 && target === this.capture && target.localName !== "canvas") {
        fire(target, new MouseEvent("click", init));
      }
    }
    if (!this.buttons) this.capture = undefined;
  }

  reset() {
    this.standard?.reset();
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.pulse);
    this.raf = this.vx = this.vy = this.rim = this.pulse = 0;
    const ramped = new Set(this.ramps.keys());
    for (const code of ramped) this.release(code);
    this.cursor?.remove();
    this.cursor = undefined;
    if (this.capture) this.pointer("cancel", -1);
    this.stopAim(true);
    for (const contact of this.touchContacts.values()) touch(contact, "cancel");
    this.touchContacts.clear();
    for (const id of new Set(this.held.values())) {
      if (!id || ramped.has(id)) continue;
      const target = this.targets.get(id) ?? id;
      if (typeof target === "string" && !target.startsWith("Mouse")) this.send(id, target, false);
    }
    this.held.clear();
  }
}
