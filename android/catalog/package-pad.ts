// Compatibility for ThreeRT mobile players predating package input profiles.
// The player owns the event sink when it supports this profile. Never replace
// a running controller, a browser's Gamepad API, or the desktop input path.
import { StandardPad } from "../../runtime/dom/gamepad.ts";
import type { PadEvent } from "./controls.ts";

const host = globalThis as typeof globalThis & {
  __inputEvent?: unknown;
  __pad?: (event: PadEvent) => void;
};

if (!host.__pad && typeof host.__inputEvent === "function" &&
    /\bThreeRT\//.test(host.navigator.userAgent) && /Android|iPhone|iPad/.test(host.navigator.userAgent)) {
  const pad = new StandardPad();
  const old = Object.getOwnPropertyDescriptor(host.navigator, "getGamepads");
  const receive = (e: PadEvent) => pad.input(e);
  const reset = () => pad.reset();
  Object.defineProperty(host.navigator, "getGamepads", { configurable: true, value: pad.poll });
  host.__pad = receive;
  host.addEventListener("blur", reset);
  host.addEventListener("pagehide", () => {
    reset();
    host.removeEventListener("blur", reset);
    if (host.__pad === receive) delete host.__pad;
    if (host.navigator.getGamepads !== pad.poll) return;
    if (old) Object.defineProperty(host.navigator, "getGamepads", old);
    else Reflect.deleteProperty(host.navigator, "getGamepads");
  }, { once: true });
}
