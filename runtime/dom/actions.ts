// What a click and a key do when no listener prevents it, as the HTML standard has it: links, forms, details and dialogs.
// The page alone decides it. The view does none of this by itself, and shows what the page has open (hud.ts).
import type { Controls } from "./controls.ts";

const ACTING = "a[href],button,input,select,textarea,label,summary";
const BUTTON = /^(?:submit|image|reset|button)$/;
const summary = (el: any) => el.localName === "summary" && el.parentElement?.localName === "details" &&
  Array.from(el.parentElement.children as any[]).find((child) => child.localName === "summary") === el;

const FOCUSABLE = "a[href],button,input,select,textarea,summary,[tabindex],[contenteditable],video[controls],audio[controls]";
/** Whether it is of a kind that can have the focus. (That of a scrolling box, which only the view knows, needs a tabindex.) */
const focusable = (el: any) => el.localName === "dialog" && el.open || !!el.matches?.(FOCUSABLE) && (/^\s*[+-]?\d/.test(el.getAttribute("tabindex") ?? "") ||
  (el.localName === "summary" ? summary(el) : el.localName === "input" ? el.type !== "hidden" : el.matches("a[href],button,select,textarea,video,audio,[contenteditable]:not([contenteditable=false i])")));

const above = (el: any) => el.parentElement ?? el.getRootNode?.().host;
/** Whether an element is this one or in it, also in a shadow tree. */
export const within = (top: any, el: any): boolean => { while (el && el !== top) el = above(el); return !!el; };

/** What has the focus in a document. (Its `activeElement` is the body also when nothing has it.) */
export function holder(doc: any): any {
  const at = doc.activeElement;
  return at === doc.body && !at?.matches(":focus") ? null : at;
}

/** The element that a click on this one sets off: a link, the button of a form or the summary of details. */
export function target(clicked: any): any {
  let control = false;
  for (let el = clicked.closest?.(ACTING); el; el = el.parentElement?.closest(ACTING)) {
    if (el.localName === "a") return el;
    if (el.localName === "summary") { if (!control && summary(el)) return el; }
    // (The view does what a label does, and clicks its control.)
    else if (el.localName === "label") return;
    else if (/^(?:submit|image|reset)$/.test(el.type) && el.form) return el;
    else control = true;
  }
}
/** What Enter or the space bar does to the element that has the focus. */
export function pressed(el: any, key: string): "click" | "enter" | undefined {
  const type = el?.localName === "input" ? el.type : "", button = el?.localName === "button" || BUTTON.test(type) || !!el && summary(el);
  if (key === " ") return button || /^(?:checkbox|radio)$/.test(type) ? "click" : undefined;
  if (key !== "Enter") return;
  return button || el?.matches?.("a[href]") ? "click" : type && !/^(?:file|color)$/.test(type) ? "enter" : undefined;
}

export interface Actions {
  /** A click has gone through the page, and nothing prevented it. */
  clicked(el: any): void;
  /** A key has gone through the page. */
  keyed(event: any): void;
  /** The modal dialogs that are open, the lowest first. */
  modals(): any[];
  /** Whether it cannot have the focus: it is of another kind, disabled or inert, or a modal dialog is open that it is not in. */
  barred(el: any): boolean;
}
const g = globalThis as any;
const refused = (call: string, why: string) => new DOMException(`Failed to execute '${call}' on 'HTMLDialogElement': ${why}`, "InvalidStateError");

/** `gone` says whether an element has the focus only in the page, because its styles hide it. */
export function installActions(doc: any, classes: Map<string, { prototype: any }>, controls: Controls, gone: (el: any) => boolean): Actions {
  /** What has the focus, also inside a shadow tree. */
  const focused = () => { let el = holder(doc); while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; return el; };

  // Changes of one turn are told together, with the state before the first of them.
  const telling = new WeakMap<object, { from: string; timer: any }>();
  function toggled(el: any, was: boolean) {
    const last = telling.get(el), from = last?.from ?? (was ? "open" : "closed");
    clearTimeout(last?.timer);
    telling.set(el, { from, timer: setTimeout(() => {
      telling.delete(el);
      el.dispatchEvent(new ToggleEvent("toggle", { oldState: from, newState: el.open ? "open" : "closed" }));
    }, 0) });
  }

  const details = classes.get("HTMLDetailsElement")!.prototype;
  for (const name of ["setAttribute", "removeAttribute"]) {
    const own = details[name];
    Object.defineProperty(details, name, { configurable: true, value(this: any, ...said: any[]) {
      const was = this.open;
      own.apply(this, said);
      if (this.open === was) return;
      toggled(this, was);
      if (was || !this.name) return;
      for (const other of this.getRootNode().querySelectorAll("details[open]")) if (other !== this && other.name === this.name) other.open = false;
    } });
  }

  let stack: any[] = [];
  const modals = () => stack = stack.filter((el) => el.isConnected && el.open);
  const returns = new WeakMap<object, any>(), values = new WeakMap<object, string>();
  const barred = (el: any) => {
    if (!focusable(el) || el.matches(":disabled")) return true;
    const top = modals().at(-1);
    for (; el; el = above(el)) {
      if (el === top) return false;
      if (el.hasAttribute("inert")) return true;
    }
    return !!top;
  };
  // (As far as the page can tell: the view says where the focus went if its styles hide this one.)
  const hidden = (el: any, top: any) => {
    for (let inner; el && el !== top; inner = el, el = above(el)) {
      if (el.hidden || el.style?.display === "none" || el.localName === "dialog" && !el.open) return true;
      if (el.localName === "details" && !el.open && !(inner && summary(inner))) return true;
    }
    return false;
  };
  function show(dialog: any, call: "show" | "showModal") {
    const modal = call === "showModal";
    if (dialog.open) {
      if (modals().includes(dialog) === modal) return;
      throw refused(call, modal ? "The dialog is already open as non-modal, and therefore cannot be opened as modal." : "The dialog is already open as modal, and therefore cannot be opened as non-modal.");
    }
    if (modal && !dialog.isConnected) throw refused(call, "The element is not in a Document.");
    if (!dialog.dispatchEvent(new ToggleEvent("beforetoggle", { cancelable: true, oldState: "closed", newState: "open" }))) return;
    if (dialog.open || modal && !dialog.isConnected) return;
    toggled(dialog, false);
    dialog.open = true;
    if (modal) stack.push(dialog);
    returns.set(dialog, focused());
    const all = [dialog, ...dialog.querySelectorAll(FOCUSABLE)].filter((el) => el === dialog || !barred(el) && !hidden(el, dialog));
    (all.find((el) => el.hasAttribute("autofocus")) ?? all[1] ?? dialog).focus();
  }
  function close(dialog: any, value?: unknown) {
    if (!dialog.open) return;
    dialog.dispatchEvent(new ToggleEvent("beforetoggle", { oldState: "open", newState: "closed" }));
    if (!dialog.open) return;
    const modal = modals().includes(dialog), before = returns.get(dialog);
    dialog.open = false;
    stack = stack.filter((el) => el !== dialog);
    returns.delete(dialog);
    if (value !== undefined) dialog.returnValue = value;
    const inside = () => within(dialog, focused());
    if (!before) { if (inside()) focused().blur(); }
    else if (modal || inside()) before.focus();
    setTimeout(() => dialog.dispatchEvent(new Event("close")), 0);
    toggled(dialog, true);
    // (What was focused before may not take it any more.)
    setTimeout(() => { if (!dialog.open && inside()) focused().blur(); }, 0);
  }
  function ask(dialog: any, value?: unknown) {
    if (dialog.open && dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) close(dialog, value);
  }
  Object.defineProperties(classes.get("HTMLDialogElement")!.prototype, Object.fromEntries(Object.entries({
    show: { value(this: any) { show(this, "show"); } },
    showModal: { value(this: any) { show(this, "showModal"); } },
    close: { value(this: any, value?: unknown) { close(this, value); } },
    requestClose: { value(this: any, value?: unknown) { ask(this, value); } },
    returnValue: { get(this: any) { return values.get(this) ?? ""; }, set(this: any, value: unknown) { values.set(this, `${value}`); } },
  }).map(([name, how]) => [name, { configurable: true, enumerable: true, ...how }])));

  /** The button that the space bar holds down. */
  let held: any;
  return {
    modals, barred,
    clicked(el) {
      const on = target(el);
      if (!on || on.matches(":disabled")) return;
      if (on.localName === "summary") on.parentElement.open = !on.parentElement.open;
      else if (on.localName !== "a") controls.act(on);
      else if (!on.hasAttribute("download") && !/^\s*javascript:/i.test(on.getAttribute("href"))) {
        const frame = on.getAttribute("target");
        if (frame && !["_self", "_top", "_parent"].includes(frame)) g.open(on.getAttribute("href"));
        else g.location.assign(on.getAttribute("href"));
      }
    },
    keyed(e) {
      // (A listener may have moved the focus. What the key does is done where it is now.)
      const at = focused(), el = at && gone(at) ? null : at, done = e.defaultPrevented || e.isComposing || e.keyCode === 229;
      if (e.type === "keyup") {
        if (e.key !== " ") return;
        const was = held;
        held = undefined;
        if (was === el && !done) el?.click();
      } else if (done) return;
      else if (e.key === "Escape") { const top = modals().at(-1); if (top) ask(top); }
      else if (e.key === " ") { if (pressed(el, " ")) held = el; }
      else if (!e.ctrlKey && !e.altKey && !e.metaKey) {
        const what = pressed(el, e.key);
        if (what === "click") el.click();
        else if (what) controls.enter(el);
      }
    },
  };
}
