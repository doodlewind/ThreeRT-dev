// Timers and animation frames. The host wakes the page at the earliest deadline (`__native.sys.wakeAt`)
// and calls `runTimers(now)` until nothing is due; frames arrive through `runFrame(now)` while callbacks are pending.
import { reportError } from "./events.ts";

const sys = __native.sys;

interface Timer { id: number; at: number; fn: any; args: any[]; every: number }
const timers = new Map<number, Timer>();
let nextId = 1;
let scheduled = Infinity;

function reschedule() {
  let min = Infinity;
  for (const t of timers.values()) if (t.at < min) min = t.at;
  if (min !== scheduled) { scheduled = min; sys.wakeAt(min); }
}

function addTimer(fn: any, ms: any, args: any[], repeat: boolean) {
  const id = nextId++;
  const delay = Math.max(0, Number(ms) || 0), at = sys.now() + delay;
  timers.set(id, { id, at, fn, args, every: repeat ? Math.max(delay, 1) : 0 });
  if (at < scheduled) sys.wakeAt(scheduled = at);
  return id;
}

export function setTimeout(fn: any, ms?: any, ...args: any[]) { return addTimer(fn, ms, args, false); }
export function setInterval(fn: any, ms?: any, ...args: any[]) { return addTimer(fn, ms, args, true); }
export function clearTimeout(id: any) { if (timers.delete(Number(id))) reschedule(); }
export const clearInterval = clearTimeout;
/** Nothing runs any more, nor what was already due. */
export function cancelTimers() { timers.clear(); reschedule(); }

let due: Timer[] = [];
const skipCleared = () => { while (due.length && !timers.has(due[0].id)) due.shift(); };

/** Runs one callback that is due, and says whether another is: what the first left for later (a promise) runs before the
 *  next, which has a turn of its own, so the host calls again. Timers added meanwhile wait for the next wake. */
export function runTimers(now: number): boolean {
  if (!due.length) due = [...timers.values()].filter((t) => t.at <= now + 0.5).sort((a, b) => a.at - b.at || a.id - b.id);
  // (Also what the one before left for later can have cleared some.)
  skipCleared();
  const t = due.shift();
  if (t) {
    if (t.every) t.at = Math.max(t.at + t.every, now); else timers.delete(t.id);
    try {
      if (typeof t.fn === "function") t.fn(...t.args);
      else if (typeof t.fn === "string") (0, eval)(t.fn);
    } catch (e) { reportError(e); }
  }
  skipCleared();
  // (The host has forgotten when it was to wake.)
  if (due.length) sys.wakeAt(scheduled = due[0].at);
  else { scheduled = NaN; reschedule(); }
  return due.length > 0;
}

let frameCallbacks = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;

export function requestAnimationFrame(cb: FrameRequestCallback) {
  const id = nextFrameId++;
  frameCallbacks.set(id, cb);
  sys.requestFrame();
  return id;
}
export function cancelAnimationFrame(id: number) { frameCallbacks.delete(id); }
/** Callbacks waiting for the next frame. 0: a frame now would draw nothing (the page asked and
 *  cancelled, or the host wakes for its own reasons), so a host may skip it, drawable and all.
 *  (A runtime module that wants frames without a callback must count itself in here.) */
export function pendingFrames() { return frameCallbacks.size; }

let run = 0, asked = false;
/** So many frames in a row, with this one, were asked for during the one before. A page that draws again and again counts up. */
export function frameRun() { return run; }

const frameHooks: ((now: number) => void)[] = [];
/** Runtime modules that need a turn every frame after the page's callbacks (DOM commit …). */
export function onFrameEnd(f: (now: number) => void) { frameHooks.push(f); }

export function runFrame(now: number) {
  const cbs = frameCallbacks;
  frameCallbacks = new Map();
  run = asked ? run + 1 : 1;
  for (const cb of cbs.values()) {
    try { cb(now); } catch (e) { reportError(e); }
  }
  for (const h of frameHooks) {
    try { h(now); } catch (e) { reportError(e); }
  }
  asked = frameCallbacks.size > 0;
}

export function queueMicrotask(fn: () => void) {
  Promise.resolve().then(() => { try { fn(); } catch (e) { reportError(e); } });
}
