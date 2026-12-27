// Trusted presentation script for the system WebView. No application code,
// native bindings, disk paths or GPU handles are installed in this realm.
import { installHUD } from "../../runtime/dom/hud.ts";
import { patchKey } from "../../runtime/dom/changes.ts";
import { pressed } from "../../runtime/dom/actions.ts";

declare const ipc: { postMessage(data: string): void };
declare const chrome: { webview?: EventTarget } | undefined;
const send = (message: object) => ipc.postMessage(JSON.stringify(message));
const target = (e: Event) => {
  const el = e.target as Element;
  return {
    target: Number(el.getAttribute?.("data-trt-id")),
    node: Number(el.getAttribute?.(patchKey)),
  };
};
function modifiers(e: MouseEvent | KeyboardEvent) {
  return { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey };
}

const hud = installHUD(send);
// WKWebView owns the cursor over its subview. Keep the HUD visible while
// locked, but don't let a click at the frozen position operate a control.
const grabStyle = document.createElement("style");
grabStyle.textContent = ":root, :root * { cursor: none !important } " +
  ":root body, :root body * { pointer-events: none !important }";
let locked = false;
Object.assign(window, { setCursorGrab(on: boolean) {
  locked = on;
  if (on) document.head.appendChild(grabStyle);
  else grabStyle.remove();
} });
for (const event of ["pointerdown", "pointerup", "pointermove", "pointercancel", "click", "dblclick", "auxclick", "contextmenu", "wheel"]) {
  document.addEventListener(event, raw => {
    const e = raw as PointerEvent & WheelEvent;
    if (locked && event === "pointermove") return;
    if (locked || event === "contextmenu") e.preventDefault();
    if (!locked && event === "pointerdown" && e.isTrusted && (e.target as Element).hasAttribute("data-trt-surface")) {
      (e.target as Element).setPointerCapture(e.pointerId);
    }
    send({ type: "pointer", event, trusted: e.isTrusted, ...target(e), init: {
      ...modifiers(e), clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY,
      movementX: e.movementX, movementY: e.movementY, button: e.button, buttons: e.buttons, detail: e.detail,
      pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary, pressure: e.pressure,
      deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode,
    } });
  }, { capture: true, passive: false });
}
for (const event of ["keydown", "keyup"] as const) {
  document.addEventListener(event, e => {
    const composing = e.isComposing || e.keyCode === 229;
    // The game has these keys, not the view. So it has those that press a button or send a form.
    if (locked || /^(?:Escape|F\d+)$/.test(e.code) || !composing && pressed(e.composedPath()[0], e.key)) e.preventDefault();
    send({ type: "key", event, trusted: e.isTrusted, ...target(e), init: {
      ...modifiers(e), code: e.code, key: e.key, repeat: e.repeat, isComposing: e.isComposing, location: e.location, keyCode: e.keyCode,
    } });
  }, true);
}
for (const event of ["focusin", "focusout"]) {
  document.addEventListener(event, e => { if (!hud.applying()) send({ type: "focus", ...target(e), focused: event === "focusin", asked: hud.asked() }); }, true);
}
for (const event of ["compositionstart", "compositionupdate", "compositionend"] as const) {
  document.addEventListener(event, e => {
    send({ type: "composition", event, ...target(e), data: e.data.slice(0, 16384) });
  }, true);
}
for (const event of ["dragstart", "dragover", "drop"]) document.addEventListener(event, e => e.preventDefault(), true);
// Where the host can wait for an answer it sends everything this way, so that the order stays.
if (typeof chrome === "object") chrome.webview?.addEventListener("message", (e) => {
  const message = JSON.parse((e as MessageEvent<string>).data);
  try { (window as any).applyHUD(message); }
  finally { if (message.ask) hud.answer!(message.ask, message.fonts, (answers) => ipc.postMessage(`=${message.turn} ${JSON.stringify(answers)}`)); }
});
send({ type: "hud-ready" });
