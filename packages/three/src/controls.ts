// Walking about in a scene, by whatever the person has: keys, a mouse, a controller, two thumbs.
//
//   const controls = createWalkControls(renderer.domElement, { tap: (x, y) => pick(x, y) });
//   renderer.setAnimationLoop(() => {
//     const { move, rise, fast, look } = controls.read(seconds);
//     ...
//   });
//
// The page reads what is wanted, and never what it came from. Everything works on every device; how the page is played
// there (`ThreeRT.device.inputScheme`, android/INPUT.md) only decides whether the stick for the thumb is shown. A page
// that has these controls can declare all three ways in its `input`:
//
//              go                    turn             up, down       hurry        tap
//   keyboard   W A S D, arrows       drag             E, Q           Shift        click
//   touch      left thumb            right thumb      look and go    -            tap
//   gamepad    left stick            right stick      R2, L2         L1           the page's own
//
// `move` and `look` are what they are in @threert/gameplay (packages/gameplay/src/input.ts).
import { inputScheme, pads, type Scheme } from "./input.ts";

export { inputScheme, type Scheme };

export interface Wish {
  /** Where to go: x right, y forward, never longer than 1. */
  move: { x: number; y: number };
  /** Up is 1, down is -1. */
  rise: number;
  fast: boolean;
  /** How far to turn since the last time, radians: dx to the right, dy down. */
  look: { dx: number; dy: number };
}
export interface WalkControls {
  /** Once a frame, with the seconds since the last one. */
  read(seconds: number): Wish;
  dispose(): void;
}
export interface WalkOptions {
  /** A press that was no drag, in CSS pixels. */
  tap?(x: number, y: number): void;
  /** Dragging moves the picture along, like a photo (the default), or turns the head that way. */
  drag?: "picture" | "head";
  /** Radians for a CSS pixel of a drag. */
  turn?: number;
  /** Instead of what the host says. */
  scheme?: Scheme;
}

/** A thumb's way from the middle of the stick to its edge, CSS pixels. */
const REACH = 42, DEAD = 0.15;
const KEYS: Record<string, readonly [x: number, y: number, rise: number]> = {
  KeyW: [0, 1, 0], ArrowUp: [0, 1, 0], KeyS: [0, -1, 0], ArrowDown: [0, -1, 0], KeyA: [-1, 0, 0], ArrowLeft: [-1, 0, 0], KeyD: [1, 0, 0], ArrowRight: [1, 0, 0],
  KeyE: [0, 0, 1], KeyQ: [0, 0, -1],
};
/** Nothing near the middle, and all of it at the edge. */
export function stick(x: number, y: number): [x: number, y: number] {
  const l = Math.hypot(x, y), k = l < DEAD ? 0 : Math.min(1, (l - DEAD) / (1 - DEAD)) / l;
  return [x * k, y * k];
}

export function createWalkControls(surface: HTMLElement, o: WalkOptions = {}): WalkControls {
  const speed = (o.turn ?? 0.0032) * (o.drag === "head" ? 1 : -1), held = new Set<string>(), off: (() => void)[] = [];
  type Press = { x: number; y: number; fromX: number; fromY: number; far: boolean; walks: boolean; touch: boolean };
  const presses = new Map<number, Press>(), look = { dx: 0, dy: 0 };
  let thumb: Press | undefined;
  const ring = (o.scheme ?? inputScheme()) === "touch" ? draw() : undefined;

  const on = <E extends Event>(target: EventTarget, type: string, f: (e: E) => void) => {
    target.addEventListener(type, f as EventListener);
    off.push(() => target.removeEventListener(type, f as EventListener));
  };
  // What the page took for itself (preventDefault) is not meant for walking.
  on<KeyboardEvent>(globalThis as unknown as EventTarget, "keydown", e => { if (!e.defaultPrevented && !e.metaKey && !e.ctrlKey) held.add(e.code); });
  on<KeyboardEvent>(globalThis as unknown as EventTarget, "keyup", e => { held.delete(e.code); });
  on(globalThis as unknown as EventTarget, "blur", () => { held.clear(); presses.clear(); thumb = undefined; ring?.(); });

  surface.style.touchAction = "none";
  on<PointerEvent>(surface, "pointerdown", e => {
    if (e.defaultPrevented) return;
    const touch = e.pointerType === "touch";
    presses.set(e.pointerId, { x: e.clientX, y: e.clientY, fromX: e.clientX, fromY: e.clientY, far: false, touch, walks: touch && !thumb && e.clientX < surface.clientWidth / 2 });
  });
  on<PointerEvent>(globalThis as unknown as EventTarget, "pointermove", e => {
    const p = presses.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    // A finger is never quite still.
    if (!p.far && Math.hypot(e.clientX - p.fromX, e.clientY - p.fromY) <= (p.touch ? 10 : 4)) return;
    p.far = true;
    p.x = e.clientX;
    p.y = e.clientY;
    if (p.walks && (!thumb || thumb === p)) { thumb = p; ring?.(p); }
    else { look.dx += dx * speed; look.dy += dy * speed; }
  });
  const up = (e: PointerEvent) => {
    const p = presses.get(e.pointerId);
    presses.delete(e.pointerId);
    if (p && p === thumb) { thumb = undefined; ring?.(); }
    if (p && !p.far && e.type === "pointerup") o.tap?.(e.clientX, e.clientY);
  };
  on(globalThis as unknown as EventTarget, "pointerup", up);
  on(globalThis as unknown as EventTarget, "pointercancel", up);

  return {
    read(seconds) {
      let x = 0, y = 0, rise = 0, fast = held.has("ShiftLeft") || held.has("ShiftRight");
      for (const k of held) { const w = KEYS[k]; if (w) { x += w[0]; y += w[1]; rise += w[2]; } }
      if (thumb) { const [tx, ty] = stick((thumb.x - thumb.fromX) / REACH, (thumb.y - thumb.fromY) / REACH); x += tx; y -= ty; }
      const turn = { ...look };
      look.dx = look.dy = 0;
      for (const p of pads()) {
        const [lx, ly] = stick(p.axes[0]!, p.axes[1]!), [rx, ry] = stick(p.axes[2]!, p.axes[3]!);
        x += lx;
        y -= ly;
        turn.dx += rx * seconds * 2.4;
        turn.dy += ry * seconds * 1.8;
        rise += (p.buttons[7]?.value ?? 0) - (p.buttons[6]?.value ?? 0);
        fast ||= !!p.buttons[4]?.pressed;
      }
      const l = Math.max(1, Math.hypot(x, y));
      return { move: { x: x / l, y: y / l }, rise: Math.max(-1, Math.min(1, rise)), fast, look: turn };
    },
    dispose() {
      for (const f of off) f();
      ring?.(null);
    },
  };
}

/**
 * The stick: a ring with a knob, where the thumb came down. Without a thumb it waits in the lower left corner; a page
 * moves it with `.threert-stick { left: …; bottom: … }`. Returns what puts it at a press, back, or (null) away.
 */
function draw() {
  const ring = document.createElement("div"), knob = document.createElement("i"), R = REACH + 16, K = 22;
  ring.className = "threert-stick";
  ring.setAttribute("aria-hidden", "true");
  const style = document.createElement("style");
  // In a layer, so that any rule of the page comes before these.
  style.textContent = `@layer threert { .threert-stick { position: fixed; z-index: 1; left: calc(18px + env(safe-area-inset-left)); bottom: calc(18px + env(safe-area-inset-bottom)); width: ${2 * R}px; height: ${2 * R}px; box-sizing: border-box; border: 1px solid rgb(255 255 255 / .4); border-radius: 50%; background: rgb(0 0 0 / .22); pointer-events: none } .threert-stick i { position: absolute; left: 50%; top: 50%; width: ${2 * K}px; height: ${2 * K}px; margin: -${K}px; border-radius: 50%; background: rgb(255 255 255 / .55) } }`;
  ring.append(knob);
  document.head.append(style);
  document.body.append(ring);
  return (p?: { x: number; y: number; fromX: number; fromY: number } | null) => {
    if (p === null) { ring.remove(); style.remove(); return; }
    const l = p ? Math.max(1, Math.hypot(p.x - p.fromX, p.y - p.fromY) / REACH) : 1;
    ring.style.cssText = p ? `left: ${p.fromX - R}px; top: ${p.fromY - R}px; bottom: auto` : "";
    knob.style.transform = p ? `translate(${(p.x - p.fromX) / l}px, ${(p.y - p.fromY) / l}px)` : "";
  };
}
