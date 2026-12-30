// Requests originate in the application realm. The window thread confirms a
// grab before a game can see pointerLockElement or start consuming motion.
import { fire } from "../../runtime/js/core/fire.ts";

export interface PointerLockHost {
  setCursorGrab?(grab: boolean): void;
  pointerLockChanged(locked: boolean): void;
}

export function installPointerLock(host: PointerLockHost, primary: () => Element | undefined,
    captures: Map<number, Element>) {
  let locked: Element | null = null;
  let pending: { target: Element; resolve(): void; reject(error: DOMException): void } | undefined;
  let activation = -Infinity;
  let attached = false;
  const changed = () => fire(document, new Event("pointerlockchange"));
  function error(name: string, message: string) {
    const failure = new DOMException(message, name);
    queueMicrotask(() => fire(document, new Event("pointerlockerror")));
    return failure;
  }
  function cancel(name = "AbortError", message = "Pointer lock was cancelled") {
    const request = pending;
    pending = undefined;
    request?.reject(error(name, message));
  }
  function valid(el: Element) {
    // An implicit renderer canvas can own the window without being appended.
    return el.ownerDocument === document && (el.isConnected || (!attached && el === primary()));
  }
  function unlock() {
    if (locked) {
      locked = null;
      captures.clear();
      changed();
    }
  }
  function release() {
    activation = -Infinity;
    if (pending || locked) host.setCursorGrab?.(false);
    cancel();
    unlock();
  }
  Object.defineProperty(document, "pointerLockElement", { get: () => locked });
  document.exitPointerLock = release;
  Element.prototype.requestPointerLock = async function () {
    if (!host.setCursorGrab) throw error("NotSupportedError", "Pointer lock needs an interactive window");
    if (pending) throw error("InvalidStateError", "A pointer lock request is already pending");
    if (this === locked) return;
    if (this.ownerDocument !== document || (!this.isConnected && this !== primary())) {
      throw error("WrongDocumentError", "Pointer lock needs a live element");
    }
    if (locked) {
      attached = this.isConnected;
      locked = this;
      changed();
      return;
    }
    if (performance.now() > activation) throw error("NotAllowedError", "Pointer lock requires user input");
    activation = -Infinity;
    attached = this.isConnected;
    return new Promise<void>((resolve, reject) => {
      pending = { target: this, resolve, reject };
      host.setCursorGrab!(true);
    });
  };
  host.pointerLockChanged = active => {
    if (!active) {
      cancel("NotAllowedError", "The window could not capture the pointer");
      unlock();
      return;
    }
    if (!pending || !valid(pending.target)) {
      host.setCursorGrab?.(false);
      cancel();
      return;
    }
    const request = pending;
    pending = undefined;
    locked = request.target;
    captures.clear();
    request.resolve();
    changed();
  };
  addEventListener("blur", release);
  return {
    // Only the native input bridges grant activation. dispatchEvent() and
    // HTMLElement.click() in application code cannot trap the system cursor.
    activate() { if (!locked && !pending) activation = performance.now() + 1000; },
    check(unbound?: Element | OffscreenCanvas) {
      const target = locked ?? pending?.target;
      if (!target) return;
      if (target === unbound || !valid(target)) release();
      else if (target.isConnected) attached = true;
    },
  };
}
