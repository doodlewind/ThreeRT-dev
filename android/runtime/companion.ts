// Guest half of the game menu (android/app/src/dev/threert/play/menu).
// Installed in every game realm the Activity launches (boot.companion). It
// turns menu input — the second screen's touchpad, keycaps on either host —
// into the DOM events a desktop page already handles: mouse-type pointer,
// mouse, wheel and keyboard events. It reports what the menu shows: console
// lines and pointer lock. A page needs no change. Nothing here runs per frame.
import { fire } from '../../runtime/js/core/fire.ts';

const g = globalThis as any;
const post = (m: object) => g.__androidPost(JSON.stringify({ type: 'companion', ...m }));

type Bridge = {
  pick(x: number, y: number): any;
  captures: Map<number, any>;
  clicked(el: any): void;
  keyed(event: any): void;
};
const bridge = (): Bridge | undefined => g.__domBridge;

/**
 * The page's DOM (dom.ts), or undefined where the document only makes
 * canvases: a local or packaged ThreeRT project and the built-in sample
 * (runtime/js). Such a page listens on the window, so the window is the
 * target of every event there.
 */
function dom(): any {
  const doc = g.document;
  return doc && typeof doc.querySelector === 'function' && doc.body ? doc : undefined;
}

const MOUSE = 1; // browsers give the mouse pointerId 1
const LOGICAL_W = 960, LOGICAL_H = 540;

// ---- Console -------------------------------------------------------------

function describe(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.stack && !String(v.stack).startsWith(String(v.message)) ? `${v.message}\n${v.stack}` : String(v.stack ?? v.message);
  if (v === null || v === undefined || typeof v !== 'object') return String(v);
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch {
    return Object.prototype.toString.call(v);
  }
}

function installConsole() {
  const pending: Array<[string, string]> = [];
  let dropped = 0, timer: unknown = 0;
  const flush = () => {
    timer = 0;
    if (!pending.length && !dropped) return;
    post({ console: pending.splice(0), dropped });
    dropped = 0;
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = g.console[level];
    if (typeof original !== 'function') continue;
    g.console[level] = (...args: unknown[]) => {
      original.apply(g.console, args);
      // Bounded: a page logging every frame costs one short array per 300 ms.
      if (pending.length >= 60) { dropped++; return; }
      let text = args.map(describe).join(' ');
      if (text.length > 400) text = text.slice(0, 400) + '…';
      pending.push([level, text]);
      if (!timer) timer = setTimeout(flush, 300);
    };
  }
}

// ---- Keyboard ------------------------------------------------------------

// A US layout's characters, unshifted and shifted.
const PUNCTUATION: Record<string, string> = {
  Minus: '-_', Equal: '=+', BracketLeft: '[{', BracketRight: ']}', Backslash: '\\|', Semicolon: ';:',
  Quote: '\'"', Comma: ',<', Period: '.>', Slash: '/?', Backquote: '`~',
};
const NAMED: Record<string, string> = {
  ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Control', ControlRight: 'Control',
  AltLeft: 'Alt', AltRight: 'Alt',
};

/** KeyboardEvent.key for a code, as a US keyboard types it. Other codes (Enter, ArrowUp, F1…) are their own key. */
export function keyOf(code: string, shift = false) {
  if (/^Key[A-Z]$/.test(code)) return shift ? code.slice(3) : code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return shift ? ')!@#$%^&*('[+code.slice(5)] : code.slice(5);
  if (code === 'Space') return ' ';
  const pair = PUNCTUATION[code];
  if (pair) return pair[shift ? 1 : 0];
  return NAMED[code] ?? code;
}

const held = new Set<string>();
const deck = new Set<number>();
let actionCount = 0;
function action(index: number, down: boolean) {
  // Only an index crosses the menu bridge. Resolve it in the loaded manifest.
  if (!Number.isInteger(index) || index < 0 || index >= actionCount || deck.has(index) === down) return;
  if (down) deck.add(index); else deck.delete(index);
  g.__pad?.({ type: 'deck', index, down });
}
const modifiers = () => ({
  shiftKey: held.has('ShiftLeft') || held.has('ShiftRight'),
  ctrlKey: held.has('ControlLeft') || held.has('ControlRight'),
  altKey: held.has('AltLeft') || held.has('AltRight'),
  metaKey: false,
});

function key(code: string, down: boolean) {
  if (typeof code !== 'string' || down === held.has(code)) return;
  if (down) held.add(code); else held.delete(code);
  const doc = dom();
  const target = doc ? (doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : doc.body) : g;
  const mods = modifiers();
  const init = { key: keyOf(code, mods.shiftKey), code, bubbles: true, cancelable: true, composed: true, view: g, ...mods };
  const event = new g.KeyboardEvent(down ? 'keydown' : 'keyup', init);
  fire(target, event);
  bridge()?.keyed(event);
}

// ---- Pointer -------------------------------------------------------------

let buttons = 0, hover: any, downTarget: any, downX = 0, downY = 0, travel = 0;
let lastClick = 0, lastClickX = 0, lastClickY = 0;

function scale(x: number, y: number) {
  const w = g.innerWidth || LOGICAL_W, h = g.innerHeight || LOGICAL_H;
  return { x: x * w / LOGICAL_W, y: y * h / LOGICAL_H };
}

function targetAt(x: number, y: number) {
  const doc = dom();
  if (!doc) return g;
  if (doc.pointerLockElement) return doc.pointerLockElement;
  const b = bridge();
  const captured = b?.captures.get(MOUSE);
  if (captured?.isConnected) return captured;
  return b?.pick(x, y) ?? doc.querySelector?.('canvas') ?? doc.body ?? g;
}

function point(target: any, type: string, x: number, y: number, extra: Record<string, unknown>) {
  const mouse = !type.startsWith('pointer');
  const Kind = type === 'wheel' ? g.WheelEvent : mouse ? g.MouseEvent : g.PointerEvent;
  const init = {
    clientX: x, clientY: y, screenX: x, screenY: y, pageX: x, pageY: y,
    bubbles: type !== 'pointerenter' && type !== 'pointerleave' && type !== 'mouseenter' && type !== 'mouseleave',
    cancelable: true, composed: true, view: g, buttons, pointerId: MOUSE, pointerType: 'mouse', isPrimary: true,
    ...modifiers(), ...extra,
  };
  const event = new Kind(type, init);
  const box = target?.getBoundingClientRect?.();
  if (box) { event.offsetX = x - box.left; event.offsetY = y - box.top; }
  return fire(target, event);
}

function hoverTo(target: any, x: number, y: number) {
  if (target === hover) return;
  const previous = hover;
  hover = target;
  if (previous?.isConnected) {
    point(previous, 'pointerout', x, y, { relatedTarget: target });
    point(previous, 'mouseout', x, y, { relatedTarget: target });
    point(previous, 'pointerleave', x, y, { relatedTarget: target });
  }
  if (target && target !== g) {
    point(target, 'pointerover', x, y, { relatedTarget: previous });
    point(target, 'mouseover', x, y, { relatedTarget: previous });
    point(target, 'pointerenter', x, y, { relatedTarget: previous });
  }
}

function pointer(e: any) {
  const { x, y } = scale(+e.x || 0, +e.y || 0);
  const locked = !!g.document?.pointerLockElement;
  buttons = e.buttons | 0;
  const button = e.button | 0;
  const target = targetAt(x, y);
  if (e.phase === 'move') {
    // Pointer lock reports motion only; the position stays where it locked.
    const extra = { button: -1, movementX: +e.dx || 0, movementY: +e.dy || 0 };
    if (!locked && !buttons) hoverTo(target, x, y);
    travel += Math.abs(+e.dx || 0) + Math.abs(+e.dy || 0);
    point(target, 'pointermove', x, y, extra);
    point(target, 'mousemove', x, y, extra);
    return;
  }
  if (e.phase === 'down') {
    if (!locked) hoverTo(target, x, y);
    downTarget = target; downX = x; downY = y; travel = 0;
    const wanted = point(target, 'pointerdown', x, y, { button });
    if (wanted) point(target, 'mousedown', x, y, { button });
    if (target?.focus && target.matches?.('input,select,textarea,button')) target.focus();
    return;
  }
  if (e.phase === 'up' || e.phase === 'cancel') {
    point(target, 'pointerup', x, y, { button });
    point(target, 'mouseup', x, y, { button });
    b0: {
      if (e.phase === 'cancel' || travel > 12 || Math.hypot(x - downX, y - downY) > 12) break b0;
      const same = downTarget === target || downTarget?.contains?.(target) || target?.contains?.(downTarget);
      if (!same) break b0;
      if (button === 2) { point(target, 'contextmenu', x, y, { button }); break b0; }
      if (button !== 0) break b0;
      if (point(target, 'click', x, y, { button, detail: 1 })) bridge()?.clicked(target);
      const now = performance.now();
      if (now - lastClick < 400 && Math.hypot(x - lastClickX, y - lastClickY) < 16) {
        point(target, 'dblclick', x, y, { button, detail: 2 });
        lastClick = 0;
      } else { lastClick = now; lastClickX = x; lastClickY = y; }
    }
    if (!buttons) downTarget = undefined;
    const captured = bridge()?.captures;
    if (!buttons && captured?.get(MOUSE)) captured.delete(MOUSE);
  }
}

function wheel(e: any) {
  const { x, y } = scale(+e.x || 0, +e.y || 0);
  const target = targetAt(x, y);
  point(target, 'wheel', x, y, { deltaX: +e.dx || 0, deltaY: +e.dy || 0, deltaMode: 0, ctrlKey: !!e.ctrl || modifiers().ctrlKey });
}

/** Releases everything the menu holds, as a window blur would. */
function release() {
  for (const index of Array.from(deck)) action(index, false);
  for (const code of Array.from(held)) key(code, false);
  if (buttons) {
    const t = downTarget ?? hover ?? g;
    buttons = 0;
    point(t, 'pointercancel', 0, 0, { button: 0 });
  }
  downTarget = undefined;
}

let locked = false;

export function installCompanion(): (() => void) | undefined {
  const boot = g.__boot, doc = g.document;
  if (!boot?.companion || !boot.game || !doc) return;
  locked = false;
  // player.ts removes __boot before the page runs. Capture only the
  // declared count here, not the setup object or the game's private state.
  actionCount = boot.game.companion?.deck?.length ?? 0;
  buttons = 0; hover = downTarget = undefined; held.clear(); deck.clear();
  installConsole();
  g.__companion = (e: any) => {
    switch (e.op) {
      case 'pointer': return pointer(e);
      case 'wheel': return wheel(e);
      case 'deck': return action(e.index, !!e.down);
      case 'key': return key(e.code, !!e.down);
    }
  };
  g.__companionRelease = release;
  // The second screen's touchpad turns into a look surface under pointer lock.
  const lock = () => {
    const now = !!doc.pointerLockElement;
    if (now !== locked) { locked = now; post({ pointerLock: now }); }
  };
  // Browsers release pointer lock on Escape themselves; so does the shell.
  const escape = (e: any) => { if (e.code === 'Escape' && doc.pointerLockElement) doc.exitPointerLock?.(); };
  doc.addEventListener('pointerlockchange', lock);
  doc.addEventListener('keydown', escape);
  return () => {
    doc.removeEventListener('pointerlockchange', lock);
    doc.removeEventListener('keydown', escape);
  };
}
