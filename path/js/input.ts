// The host's input as DOM events on the window's canvas, the document and the window.
import { Event, type EventTarget } from "../../runtime/js/core/events.ts";
import { viewport } from "../../runtime/js/core/window.ts";

const g = globalThis as Record<string, any>;

/** Defines `__pathInput`, which the native window calls (`OrbitControls`, keyboard, pointer, wheel, resize). */
export function installInput(windowCanvas: EventTarget): void {
  g.__pathInput = (kind: string, payload: Record<string, any>) => {
    if (kind === "resize") {
      viewport.width = payload.width ?? viewport.width;
      viewport.height = payload.height ?? viewport.height;
      viewport.dpr = payload.dpr ?? viewport.dpr;
      g.dispatchEvent(new Event("resize"));
      return;
    }
    if (kind === "pointerdown" || kind === "pointermove" || kind === "pointerup") {
      const P = g.PointerEvent;
      const M = g.MouseEvent;
      const init = {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        clientX: payload.x ?? 0,
        clientY: payload.y ?? 0,
        pageX: payload.x ?? 0,
        pageY: payload.y ?? 0,
        offsetX: payload.x ?? 0,
        offsetY: payload.y ?? 0,
        movementX: payload.dx ?? 0,
        movementY: payload.dy ?? 0,
        button: payload.button ?? 0,
        buttons: payload.buttons ?? 0,
        ctrlKey: Boolean(payload.ctrlKey),
        shiftKey: Boolean(payload.shiftKey),
        altKey: Boolean(payload.altKey),
        metaKey: Boolean(payload.metaKey),
      };
      windowCanvas.dispatchEvent(new P(kind, init));
      g.document.dispatchEvent(new P(kind, init));
      const mouseType = kind === "pointerdown" ? "mousedown" : kind === "pointermove" ? "mousemove" : "mouseup";
      windowCanvas.dispatchEvent(new M(mouseType, init));
      g.document.dispatchEvent(new M(mouseType, init));
      if (kind === "pointerdown" && payload.button === 2) {
        windowCanvas.dispatchEvent(new M("contextmenu", init));
      }
      return;
    }
    if (kind === "wheel") {
      const W = g.WheelEvent;
      const init = {
        bubbles: true,
        cancelable: true,
        clientX: payload.x ?? 0,
        clientY: payload.y ?? 0,
        deltaX: payload.dx ?? 0,
        deltaY: payload.dy ?? 0,
        deltaMode: payload.mode ?? 0,
      };
      windowCanvas.dispatchEvent(new W("wheel", init));
      return;
    }
    if (kind === "keydown" || kind === "keyup") {
      const K = g.KeyboardEvent;
      const init = {
        bubbles: true,
        cancelable: true,
        key: payload.key ?? "",
        code: payload.code ?? "",
        ctrlKey: Boolean(payload.ctrlKey),
        shiftKey: Boolean(payload.shiftKey),
        altKey: Boolean(payload.altKey),
        metaKey: Boolean(payload.metaKey),
      };
      g.dispatchEvent(new K(kind, init));
      g.document.dispatchEvent(new K(kind, init));
    }
  };
}
