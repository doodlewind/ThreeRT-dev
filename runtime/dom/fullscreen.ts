// The Fullscreen API. The host has one window: an element that asks makes the window fill the screen, and the page
// is told when it does. In a client (`whole`) the page has all the room it gets, and there is nothing to wait for.
import { fire } from "../js/core/fire.ts";

export interface FullscreenHost {
  /** Asks for the window to fill the screen, or not to. Missing: there is no window to change. */
  setFullscreen?(on: boolean): void;
  /** The window does as asked, or could not, or the player left. Its new size comes after this. */
  fullscreenChanged?(on: boolean): void;
  /** The page knows the window's new size. */
  fullscreenSettled?(): void;
}

/** How long after a key or a click a page may ask, as in browsers. */
const GESTURE = 5000;

export function installFullscreen(doc: any, element: any, host: FullscreenHost, whole = false) {
  // The element shown is the last; leaving it shows the one before.
  let shown: Element[] = [];
  const asked: { target: Element; resolve(): void; reject(error: Error): void }[] = [];
  const leaving: (() => void)[] = [];
  let changed: Element | undefined;
  let activation = -Infinity;
  const tell = (type: string, target: Element) =>
    fire(target.isConnected && target.ownerDocument === doc ? target : doc, new Event(type, { bubbles: true, composed: true }));
  // Pages expect their promise first, then the window's new size, then the event.
  const later = (target: Element) => setTimeout(() => tell("fullscreenchange", target), 0);
  function refuse(target: Element, message: string) {
    setTimeout(() => tell("fullscreenerror", target), 0);
    return new TypeError(message);
  }
  function show(target: Element) {
    shown = [...shown.filter(e => e !== target), target];
  }
  function leave() {
    if (!shown.length && !asked.length) return;
    if (host.setFullscreen) host.setFullscreen(false);
    else { host.fullscreenChanged!(false); host.fullscreenSettled!(); }
  }

  Object.defineProperties(doc, {
    fullscreenElement: { configurable: true, get: () => shown.at(-1) ?? null },
    fullscreenEnabled: { configurable: true, get: () => whole || !!host.setFullscreen },
    fullscreen: { configurable: true, get: () => shown.length > 0 },
  });
  element.requestFullscreen = async function (this: Element) {
    if (!this.isConnected || this.ownerDocument !== doc) throw refuse(this, "Element is not connected");
    if (!whole && !host.setFullscreen) throw refuse(this, "Fullscreen needs an interactive window");
    if (this === shown.at(-1)) return;
    if (!whole && performance.now() > activation) throw refuse(this, "Permissions check failed");
    activation = -Infinity;
    if (whole || shown.length) {
      show(this);
      later(this);
      return;
    }
    return new Promise<void>((resolve, reject) => {
      asked.push({ target: this, resolve, reject });
      if (asked.length === 1) host.setFullscreen!(true);
    });
  };
  doc.exitFullscreen = async () => {
    const top = shown.at(-1);
    if (!top) throw new TypeError("Failed to execute 'exitFullscreen' on 'Document': Document not active");
    if (whole || shown.length > 1) {
      shown.pop();
      later(top);
      return;
    }
    return new Promise<void>(resolve => { leaving.push(resolve); leave(); });
  };

  host.fullscreenChanged = on => {
    for (const resolve of leaving.splice(0)) resolve();
    if (on) {
      for (const { target, resolve } of asked.splice(0)) { show(target); changed = target; resolve(); }
      return;
    }
    for (const { target, reject } of asked.splice(0)) reject(refuse(target, "The window could not fill the screen"));
    changed = shown.at(-1);
    shown = [];
  };
  host.fullscreenSettled = () => {
    if (changed) later(changed);
    changed = undefined;
  };
  return {
    /** The player pressed something. Only a host's own input counts, never an event the page made. */
    activate() { activation = performance.now() + GESTURE; },
    /** An element that is taken out of the page is no longer shown. */
    check() {
      if (shown.length && !shown.at(-1)!.isConnected) leave();
    },
  };
}
