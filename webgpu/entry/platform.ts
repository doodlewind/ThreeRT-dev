// The application runs in JavaScriptCore. Only inert UI updates cross into
// the system view. The presentation canvas always uses the native swapchain.
import { CSS_EVENTS } from "../../runtime/dom/animations.ts";
import { installDocument } from "../../runtime/dom/document.ts";
import type { View } from "../../runtime/dom/layout.ts";
import { installFullscreen, type FullscreenHost } from "../../runtime/dom/fullscreen.ts";
import { installGamepads, type GamepadHost } from "../../runtime/dom/gamepad.ts";
import { runScripts } from "../../runtime/dom/scripts.ts";
import { fire } from "../../runtime/js/core/fire.ts";
import { initializeRayScale } from "./lighting.ts";
import { installPointerLock, type PointerLockHost } from "./pointer-lock.ts";

declare const __boot: { visit?: string };
declare const __native: { sys: PointerLockHost & FullscreenHost & GamepadHost & {
  userEntry: number; mode: string; rayScale: number; raySampling: string; reflectionMode: string; interactive: number; live: number;
  backgroundCompile?: number;
  frames: number; frameIndex?: number; analyze?: number; analyzeAll?: number; bounces?: 1 | 2 | 3 | 4;
  profileRenderer?(renderer: object): void;
  surfaces: typeof import("../../runtime/js/shared/surfaces.ts").surfaces;
  keepEscape?(on: boolean): void;
  html?: string; css?: string; documentURL?: string; platform?: string;
  files?: Record<string, [string, string]>;
  readAsset(id: string): Uint8Array;
  evaluate(source: string, url: string): void;
  loadPage(modules: () => Promise<unknown>): Promise<void>;
  documentReady(): void;
  check(): void;
  hudFlush(now: number, reset: boolean): object | undefined;
  hudEvent(event: any): void;
  /** Where the host can wait for the view. Opens it if it is not there yet, and says whether it is ready. */
  hudOpen?(): boolean;
  /** Tells the view something at once. With a number it waits for the answers, which come under that number. */
  hudSend?(message: string, turn?: number): string | undefined;
  key(code: string, key: string, down: number, repeat: number, modifiers: number): void;
  pointerMotion(dx: number, dy: number): void;
  pointer(type: string, x: number, y: number, button: number, buttons: number,
    dx: number, dy: number, modifiers: number): void;
} };

export const sys = __native.sys;
initializeRayScale();
sys.userEntry = 1;
if (sys.platform) Object.assign(navigator, { platform: sys.platform });
// (A page after the first has the address it was asked for.)
if (sys.documentURL && !__boot.visit) history.replaceState(null, "", sys.documentURL);
let update: object | undefined;
const hostDocument = document;
// The text of a file in the package.
function read(url: URL) {
  const file = url.origin === location.origin ? sys.files?.[decodeURIComponent(url.pathname)] : undefined;
  return file && new TextDecoder().decode(sys.readAsset(file[0]));
}
let turns = 0;
// (The host has these where it can wait.)
const view: View | undefined = sys.hudOpen && sys.hudSend && {
  open() {
    if (viewReady) return true;
    if (!sys.hudOpen!()) return false;
    begin();
    return true;
  },
  ask(message) {
    const said = sys.hudSend!(JSON.stringify({ ...focused(message), turn: ++turns }), turns);
    return said === undefined ? undefined : JSON.parse(said);
  },
  tell(message) { sys.hudSend!(JSON.stringify(focused(message))); },
};
const dom = installDocument(sys.html ?? "<html><head></head><body></body></html>", {
  surfaces: sys.surfaces, desktop: true, read, view, post(message) { update = message; },
});
const lock = installPointerLock(sys, dom.primary, dom.captures);
const fullscreen = installFullscreen(dom.doc, Element.prototype, sys);
// Only the native input bridges say that the player did something.
function activate() {
  lock.activate();
  fullscreen.activate();
}
installGamepads(sys, activate);
// Escape leaves the full screen, unless the page has asked for the key. (The others are always the page's.)
Object.assign(navigator, { keyboard: {
  async lock(codes?: string[]) { sys.keepEscape?.(!codes?.length || codes.includes("Escape")); },
  unlock() { sys.keepEscape?.(false); },
} });
sys.defineHandlers(document, ["pointerlockchange", "pointerlockerror", "fullscreenchange", "fullscreenerror", "visibilitychange", "readystatechange",
  "pointermove", "mousemove", "wheel", ...CSS_EVENTS]);
sys.defineHandlers(Element.prototype, ["fullscreenchange", "fullscreenerror", "wheel", "beforetoggle", ...CSS_EVENTS]);
dom.doc.hasFocus = () => hostDocument.hasFocus();
if (sys.css) {
  const sheet = document.createElement("style");
  sheet.textContent = sys.css;
  document.head.appendChild(sheet);
}

// Keep the original implicit canvas available to entries which never append
// it. An explicit element keeps its own identity, listeners and parent.
const stage = document.createElement("canvas");
stage.width = Math.round(innerWidth * devicePixelRatio);
stage.height = Math.round(innerHeight * devicePixelRatio);
const query = document.querySelector.bind(document);
dom.doc.querySelector = (selector: string) => query(selector) ??
  (selector === "canvas" ? dom.primary() ?? stage : null);
Object.assign(globalThis, { __threertGpuCanvas: stage, __pocketGpuCanvas: stage });

export function bindWindow(canvas: HTMLCanvasElement | OffscreenCanvas | undefined): HTMLCanvasElement {
  // Preserve implicit adoption of a canvas appended before renderer
  // construction. A texture or HUD canvas with an existing context is ineligible.
  const available = () => Array.from(document.querySelectorAll("canvas")).find(el => !(el as any)._context);
  return dom.bindWindow(canvas ?? dom.primary() ?? available() ?? stage);
}
export function unbindWindow(canvas: HTMLCanvasElement | OffscreenCanvas) {
  if (canvas === dom.primary()) lock.check(canvas);
  dom.unbindWindow(canvas);
}

// focus() must reach the native control so that editing, selection and IME
// stay with the browser. A native focus notification must never echo back.
// `asked` counts the requests. What the view says of the focus before it has heard the last of them is out of date.
let focusRequest: Element | null | undefined, asked = 0, still = false;
let viewReady = false;
/** Has the view show it. In the view the body always stands for nothing, also when it has the focus in the page. */
function ask(element: Element | null, stay = false) {
  focusRequest = element === document.body ? null : element;
  still = stay;
  if (focusRequest) dom.track(focusRequest);
  dom.forget();
}
/** The message, with what the view does not know of the focus. */
function focused(message: object | undefined) {
  if (focusRequest === undefined || !viewReady && !message) return message;
  const said = { ...message, focus: Number(focusRequest?.getAttribute("data-trt-id") ?? 0), asked, still };
  focusRequest = undefined;
  return said;
}
/** There is a new view. */
function begin() {
  viewReady = true;
  dom.reset();
  ask(dom.focused, true);
}
function focus(element: HTMLElement | null, request: boolean, stay = false) {
  const before: HTMLElement | null = dom.focused;
  const refused = (to: HTMLElement) => !to.isConnected || request && dom.barred(to);
  if (before === element || element && refused(element)) return;
  // Nothing has it while the listeners of the last element run. If one of them gives it to another, it stays there.
  dom.focused = null;
  if (before) {
    if (request) dom.leave(before);
    fire(before, new FocusEvent("blur", { relatedTarget: element, composed: true }));
    fire(before, new FocusEvent("focusout", { relatedTarget: dom.focused ? null : element, bubbles: true, composed: true }));
    if (dom.focused) return;
  }
  const after = element && !refused(element) ? element : null;
  if (request) {
    ask(after, stay);
    asked++;
  }
  if (!after) return;
  dom.focused = after;
  fire(after, new FocusEvent("focus", { relatedTarget: before, composed: true }));
  if (dom.focused === after) fire(after, new FocusEvent("focusin", { relatedTarget: before, bubbles: true, composed: true }));
}
HTMLElement.prototype.focus = function (options?: FocusOptions) { focus(this, true, !!options?.preventScroll); };
HTMLElement.prototype.blur = function () { if ((this.getRootNode() as Document | ShadowRoot).activeElement === this) focus(null, true); };
/** Where a key goes. */
const typing = () => dom.focused?.isConnected ? dom.focused : document.activeElement ?? document;

// An entry that is a page brings its own scripts. (The page of a script entry is only markup.)
sys.loadPage = modules => runScripts(dom.doc, {
  modules,
  evaluate: sys.evaluate,
  read,
});

sys.documentReady = () => {
  fire(document, new Event("DOMContentLoaded", { bubbles: true }));
  dom.doc.readyState = "complete";
  fire(document, new Event("readystatechange"));
  fire(window, new Event("load"));
  fire(window, new PageTransitionEvent("pageshow"));
};

// The host asks at each turn, with an overlay or without one.
sys.check = () => {
  lock.check();
  fullscreen.check();
};

// The host pulls at UI cadence, including while the scene is idle. A newly
// loaded or recreated view always gets a full snapshot, never a late patch.
sys.hudFlush = (now, reset) => {
  update = undefined;
  if (dom.focused && !dom.focused.isConnected) focus(null, false);
  if (reset) begin();
  dom.flush(now);
  // Focusing a canvas for keyboard input must keep a canvas-only window
  // on its direct path. The first real view will request focus on reset.
  return update = focused(update);
};

function flags(mask: number) {
  return { bubbles: true, cancelable: true, composed: true, shiftKey: !!(mask & 1), ctrlKey: !!(mask & 2),
    altKey: !!(mask & 4), metaKey: !!(mask & 8) };
}

const motionKeys: EventModifierInit = {};
function rememberKeys(event: EventModifierInit) {
  motionKeys.shiftKey = event.shiftKey;
  motionKeys.ctrlKey = event.ctrlKey;
  motionKeys.altKey = event.altKey;
  motionKeys.metaKey = event.metaKey;
}
sys.key = (code, key, down, repeat, modifiers) => {
  const type = down ? "keydown" : "keyup";
  if (down && !repeat) activate();
  const event = new KeyboardEvent(type, { ...flags(modifiers), code, key, repeat: !!repeat });
  rememberKeys(event);
  fire(typing(), event);
  dom.keyed(event);
};

/** An event from the view is the person's only if it was so there. */
const pass = (to: EventTarget, event: Event, trusted: boolean) => trusted ? fire(to, event) : to.dispatchEvent(event);

// Keep coordinates fixed at the last absolute sample. Device deltas are
// independent of the window scale and must never be added to that position.
const position = { clientX: 0, clientY: 0, screenX: 0, screenY: 0, pointerId: 1 };
let buttons = 0;
function mouse(target: Element, type: string, init: PointerEventInit & WheelEventInit, trusted = true) {
  const locked = document.pointerLockElement;
  rememberKeys(init);
  if (locked) {
    Object.assign(init, position);
  } else if ((init.pointerType === "mouse" && type.startsWith("pointer")) || type === "click") {
    position.clientX = init.clientX ?? 0;
    position.clientY = init.clientY ?? 0;
    position.screenX = init.screenX ?? 0;
    position.screenY = init.screenY ?? 0;
    if (init.pointerId && init.pointerId > 0) position.pointerId = init.pointerId;
  }
  if (type.startsWith("pointer")) buttons = init.buttons ?? 0;
  const { pointerId = 1, clientX = 0, clientY = 0 } = init;
  const hit = locked ?? dom.captures.get(pointerId) ?? target;
  const send = (event: MouseEvent) => {
    // (From inside its border, and only looked for if the page reads it.)
    const offset = (from: () => number) => ({ configurable: true, get: from });
    Object.defineProperties(event, {
      offsetX: offset(() => clientX - hit.getBoundingClientRect().left - hit.clientLeft),
      offsetY: offset(() => clientY - hit.getBoundingClientRect().top - hit.clientTop),
    });
    return pass(hit, event, trusted);
  };
  if (type === "wheel") return send(new WheelEvent(type, init));
  if (!type.startsWith("pointer")) {
    const allowed = send(new MouseEvent(type, init));
    if (allowed && type === "click") dom.clicked(hit);
    return allowed;
  }
  const allowed = send(new PointerEvent(type, init));
  if (type === "pointerup" || type === "pointercancel") dom.captures.delete(pointerId);
  if (allowed && type !== "pointercancel" && init.pointerType === "mouse") {
    send(new MouseEvent(type.replace("pointer", "mouse"), init));
  }
}

sys.pointerMotion = (movementX, movementY) => {
  const hit = document.pointerLockElement;
  if (hit) mouse(hit, "pointermove", { ...motionKeys, bubbles: true, cancelable: true, composed: true, view: window,
    pointerType: "mouse", isPrimary: true, button: -1, buttons, movementX, movementY });
};
addEventListener("blur", () => {
  buttons = 0;
  rememberKeys({});
  dom.captures.clear();
});

// winit handles direct canvas windows and the native smoke test. A visible
// WebView supplies the actual CSS hit, native click and form events instead.
sys.pointer = (type, x, y, button, buttons, dx, dy, modifiers) => {
  const canvas = dom.primary() ?? stage;
  if (type === "pointerdown" || type === "pointerup") activate();
  const init = { ...flags(modifiers), button, buttons, clientX: x, clientY: y, view: window,
    pointerId: 1, pointerType: "mouse", isPrimary: true };
  if (type === "wheel") mouse(canvas, type, { ...init, deltaX: dx, deltaY: dy });
  else mouse(canvas, type, { ...init, movementX: dx, movementY: dy });
  if (type === "pointerup") mouse(canvas, button === 0 ? "click" : button === 2 ? "contextmenu" : "auxclick", init);
};

sys.hudEvent = e => {
  const locked = document.pointerLockElement;
  if (locked && (e.type === "form" || e.type === "composition" ||
      (e.type === "pointer" && e.event === "pointermove"))) return;
  if (dom.input(e)) return;
  const node = locked && e.type === "pointer" ? locked : dom.target(e.target, e.node);
  if ((e.target || e.node) && !node?.isConnected && node !== locked) return;
  if (e.type === "pointer") {
    if (e.trusted && ["pointerdown", "pointerup", "click"].includes(e.event)) activate();
    mouse(node ?? dom.primary() ?? stage, e.event, { ...e.init, view: window, bubbles: true, cancelable: true, composed: true }, !!e.trusted);
  } else if (e.type === "key") {
    if (e.trusted && e.event === "keydown" && !e.init.repeat) activate();
    rememberKeys(e.init);
    const event = new KeyboardEvent(e.event, { ...e.init, bubbles: true, cancelable: true, composed: true });
    // (The focus is where the page has put it, also when the view does not know yet.)
    pass(typing(), event, e.trusted);
    dom.keyed(event);
  } else if (e.type === "composition" && node) {
    fire(node, new CompositionEvent(e.event, { data: e.data, bubbles: true, composed: true }));
  } else if (e.type === "focus" && node && (e.asked ?? 0) >= asked) {
    if (e.focused) focus(node, false);
    else if (node === dom.focused) focus(null, false);
  }
};
