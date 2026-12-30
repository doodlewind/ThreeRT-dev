// What is in a control now. Its attributes only say what it starts with: once a script or a person has given it something
// else, `value` and `checked` are the control's own, and `defaultValue` and `defaultChecked` stay as the page wrote them
// (the "dirty value flag" and "dirty checkedness flag" of the HTML standard).
import { live, parseNumber } from "./reflect.ts";
import { fire } from "../js/core/fire.ts";

type Direction = "forward" | "backward" | "none";
type Selection = [start: number, end: number, direction: Direction];
/** `turn` counts what scripts have put in. The view says with an entry which of them it had seen. */
export interface State { value?: string; checked?: boolean; selection?: Selection; turn?: number }
/** `before` is the text a person began to change. The `change` event comes at the end of that, if the text is another then. */
interface Kept extends State { before?: string }
export interface Controls {
  /** Takes over what a person did in the view. Without an answer of `true` it came too late to count. */
  entered(el: any, said: State & { event?: string }): boolean;
  /** What a click does to a box before its listeners run. The answer ends it: with `false` it is undone. */
  press(el: any): (allowed: boolean) => void;
  /** What the control has that its attributes do not say. */
  state(el: any): Readonly<State> | undefined;
  /** What the button of a form does. */
  act(button: any): void;
  /** What Enter does in a field: it ends the entry and sends the form. */
  enter(el: any): void;
  /** The focus is about to go: that ends the entry too. */
  leave(el: any): void;
}

const define = (o: object, key: string, d: { value?: (this: any, ...said: any[]) => void; get?(this: any): unknown; set?(this: any, value: any): void }) => Object.defineProperty(o, key, { configurable: true, enumerable: true, ...(d.value ? { writable: true } : {}), ...d });
const BOX = /^(?:checkbox|radio)$/, FIXED = /^(?:hidden|submit|image|reset|button)$/, TYPED = /^(?:text|search|url|tel|password)$/;
const wrong = (name: string, message: string) => new DOMException(message, name);

function limits(el: any) {
  const said = (name: string) => parseNumber(el.getAttribute(name));
  const range = el.type === "range";
  const min = Number.isFinite(said("min")) ? said("min") : range ? 0 : -Infinity;
  let max = Number.isFinite(said("max")) ? said("max") : range ? 100 : Infinity;
  if (range && max < min) max = min;
  const any = /^any$/i.test(el.getAttribute("step") ?? ""), step = said("step");
  const start = Number.isFinite(said("min")) ? min : Number.isFinite(said("value")) ? said("value") : 0;
  return { min, max, start, step: any ? 0 : step > 0 ? step : 1 };
}
/** The number on the control's steps that is nearest, and never past its end. */
function onStep(value: number, { min, max, start, step }: ReturnType<typeof limits>, to: (steps: number) => number = (steps) => Math.floor(steps + 0.5)) {
  if (!step) return value;
  // (Decimal steps are not exact in binary: 0.1 * 3.)
  const digits = Math.max(...[step, start].map((n) => { const [, part = "", power = "0"] = /(?:\.(\d+))?(?:e([-+]\d+))?$/.exec(String(n))!; return Math.max(0, part.length - Number(power)); }));
  const near = (steps: number) => Number((start + steps * step).toFixed(Math.min(100, digits)));
  const steps = Number(((value - start) / step).toPrecision(15));
  let at = to(steps);
  if (near(at) > max) at = Math.floor(Number(((max - start) / step).toPrecision(15)));
  if (near(at) < min) at = Math.ceil(Number(((min - start) / step).toPrecision(15)));
  return near(at);
}

/** What a control of this type makes of a value: the "value sanitization algorithm". */
function clean(el: any, value: string): string {
  const line = () => value.replace(/[\r\n]/g, "");
  switch (el.type) {
    case "text": case "search": case "tel": case "password": return line();
    case "url": return line().trim();
    case "email": return el.multiple ? value.split(",").map((one) => one.trim()).join(",") : line().trim();
    case "color": {
      const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
      return (short ? `#${short.slice(1).map((digit) => digit + digit).join("")}` : /^#[0-9a-f]{6}$/i.test(value) ? value : "#000000").toLowerCase();
    }
    case "number": return /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value)) ? value : "";
    case "range": {
      const known = limits(el), good = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value));
      const said = good ? Number(value) : known.min + (known.max - known.min) / 2;
      const next = onStep(Math.max(known.min, Math.min(known.max, said)), known);
      return good && next === said ? value : String(next);
    }
    default: return value;
  }
}

/** `changed` hears what a script did to a control in the page, for the view to do as well. */
export function installControls(doc: any, classes: Map<string, { prototype: any }>, changed: (el: any, what: "control" | "selection") => void,
  resetSelect: (el: any) => void): Controls {
  const states = new WeakMap<object, Kept>();
  const of = (el: object) => { let state = states.get(el); if (!state) states.set(el, state = {}); return state; };
  const tell = (el: any, what: "control" | "selection") => {
    if (what === "control") { const state = of(el); state.turn = (state.turn ?? 0) + 1; }
    if (el.isConnected) changed(el, what);
  };
  const input = classes.get("HTMLInputElement")!.prototype, area = classes.get("HTMLTextAreaElement")!.prototype;

  const written = (el: any): string => el.localName === "textarea" ? el.defaultValue : el.getAttribute("value") ?? "";
  // (A text area takes every line end as one character.)
  const tidy = (el: any, value: string) => el.localName === "textarea" ? value.replace(/\r\n?/g, "\n") : clean(el, value);
  const current = (el: any): string => tidy(el, states.get(el)?.value ?? written(el));
  const typing = (el: any) => el.localName === "textarea" || el.localName === "input" && !BOX.test(el.type) && !FIXED.test(el.type) && !/^(?:file|color|range)$/.test(el.type);
  function commit(el: any) {
    const before = states.get(el)?.before;
    if (before !== undefined) delete of(el).before;
    return before !== undefined && before !== current(el);
  }
  function put(el: any, value: string) {
    const before = current(el), state = of(el);
    state.value = tidy(el, value);
    if (state.value === before) return false;
    state.selection = [state.value.length, state.value.length, "forward"];
    return true;
  }
  function write(el: any, value: string) {
    const state = of(el), same = state.before === current(el);
    if (!put(el, value)) return;
    // (What a script writes into a text that a person has changed is told as theirs.)
    if (same) delete state.before;
    tell(el, "control");
  }
  define(input, "value", {
    get() {
      if (BOX.test(this.type)) return this.getAttribute("value") ?? "on";
      if (this.type === "file") return "";
      return FIXED.test(this.type) ? this.getAttribute("value") ?? "" : current(this);
    },
    set(value: unknown) {
      const said = value === null ? "" : `${value}`;
      if (BOX.test(this.type) || FIXED.test(this.type)) this.setAttribute("value", said);
      else if (this.type === "file") { if (said) throw wrong("InvalidStateError", "This input element accepts a filename, which may only be programmatically set to the empty string."); }
      else write(this, said);
    },
  });
  define(area, "defaultValue", { get() { return this.textContent; }, set(value: unknown) { this.textContent = `${value}`; } });
  define(area, "value", { get() { return current(this); }, set(value: unknown) { write(this, value === null ? "" : `${value}`); } });
  define(input, "valueAsNumber", {
    get() { return /^(?:number|range)$/.test(this.type) && this.value ? Number(this.value) : NaN; },
    set(value: number) {
      if (!/^(?:number|range)$/.test(this.type)) throw wrong("InvalidStateError", "This input element does not support Number values.");
      if (value === Infinity || value === -Infinity) throw new TypeError("The value provided is infinite.");
      this.value = Number.isNaN(+value) ? "" : String(+value);
    },
  });
  for (const [name, way] of [["stepUp", 1], ["stepDown", -1]] as const) define(input, name, {
    value(this: any, times = 1) {
      if (!/^(?:number|range)$/.test(this.type)) throw wrong("InvalidStateError", "This form element is not steppable.");
      const known = limits(this);
      if (!known.step) throw wrong("InvalidStateError", "This form element does not have an allowed value step.");
      if (known.min > known.max || !times) return;
      const value = this.valueAsNumber || 0, up = way * times > 0;
      const aligned = onStep(value, known);
      const next = aligned !== value && value >= known.min && value <= known.max ? onStep(value, known, up ? Math.ceil : Math.floor) : onStep(value + way * times * known.step, known);
      if (up ? next >= value : next <= value) this.value = String(next);
    },
  });

  // Of the boxes that go together only one is on.
  const group = (el: any): any[] => !el.name ? [] : Array.from(el.getRootNode().querySelectorAll?.("input") ?? [])
    .filter((other: any) => other !== el && other.type === "radio" && other.name === el.name && other.form === el.form) as any[];
  const checked = (el: any): boolean => {
    const own = states.get(el)?.checked ?? el.hasAttribute("checked");
    // (Of several that the page has on, the last one is.)
    return own && el.type === "radio" && states.get(el)?.checked === undefined ? !group(el).some((other) => states.get(other)?.checked ??
      (other.hasAttribute("checked") && !!(el.compareDocumentPosition(other) & 4))) : own;
  };
  function check(el: any, on: boolean) {
    const before = checked(el);
    of(el).checked = on;
    if (on && el.type === "radio") for (const other of group(el)) of(other).checked = false;
    return before !== on;
  }
  define(input, "checked", { get() { return checked(this); }, set(on: unknown) { if (check(this, !!on)) tell(this, "control"); } });

  const typed = (el: any) => el.localName === "textarea" || TYPED.test(el.type);
  const selection = (el: any): Selection => {
    const all = el.value.length, [start, end, direction] = states.get(el)?.selection ?? [0, 0, "forward"];
    return [Math.min(start, all), Math.min(end, all), direction];
  };
  const none = (el: any, call: string) => wrong("InvalidStateError", `Failed to execute '${call}': The input element's type ('${el.type}') does not support selection.`);
  for (const [proto, name] of [[input, "HTMLInputElement"], [area, "HTMLTextAreaElement"]] as const) {
    ["selectionStart", "selectionEnd", "selectionDirection"].forEach((property, i) => define(proto, property, {
      get() { return typed(this) ? selection(this)[i] : null; },
      set(value: any) {
        if (!typed(this)) throw none(this, property);
        const now = selection(this);
        if (i === 0) this.setSelectionRange(value, Math.max(value >>> 0, now[1]), now[2]);
        else if (i === 1) this.setSelectionRange(now[0], value, now[2]);
        else this.setSelectionRange(now[0], now[1], value);
      },
    }));
    define(proto, "setSelectionRange", {
      value(this: any, start: number, end: number, direction?: string) {
        if (arguments.length < 2) throw new TypeError(`Failed to execute 'setSelectionRange' on '${name}': 2 arguments required, but only ${arguments.length} present.`);
        if (!typed(this)) throw none(this, "setSelectionRange");
        const all = this.value.length, last = Math.min(end >>> 0, all);
        of(this).selection = [Math.min(start >>> 0, last), last, direction === "backward" ? direction : "forward"];
        tell(this, "selection");
      },
    });
    // (The standard leaves the focus as it is, browsers do not.)
    define(proto, "select", { value(this: any) { if (typed(this)) this.setSelectionRange(0, this.value.length); this.focus(); } });
    define(proto, "setRangeText", {
      value(this: any, said: string, start?: number, end?: number, mode = "preserve") {
        if (!typed(this)) throw none(this, "setRangeText");
        const text = `${said}`, value: string = this.value, now = selection(this);
        const from = Math.min(start === undefined ? now[0] : start >>> 0, value.length), to = Math.min(end === undefined ? now[1] : end >>> 0, value.length);
        if (from > to) throw wrong("IndexSizeError", `The provided start value (${from}) is larger than the provided end value (${to}).`);
        this.value = value.slice(0, from) + text + value.slice(to);
        const after = from + text.length, moved = text.length - (to - from);
        const kept = (at: number, inside: number) => at > to ? at + moved : at > from ? inside : at;
        this.setSelectionRange(...(mode === "select" ? [from, after] : mode === "start" ? [from, from] : mode === "end" ? [after, after] :
          [kept(now[0], from), kept(now[1], after)]) as [number, number]);
      },
    });
  }

  const owner = (el: any) => {
    const id = el.getAttribute("form"), named = id === null ? el.closest("form") : id ? doc.getElementById(id) : null;
    return named?.localName === "form" ? named : null;
  };
  for (const name of ["HTMLInputElement", "HTMLTextAreaElement", "HTMLSelectElement", "HTMLButtonElement", "HTMLFieldSetElement", "HTMLOutputElement"]) {
    define(classes.get(name)!.prototype, "form", { get() { return owner(this); } });
  }
  const form = classes.get("HTMLFormElement")!.prototype, lists = new WeakMap<object, any>();
  const owned = (el: any): any[] => Array.from(el.getRootNode().querySelectorAll("button,fieldset,input,object,output,select,textarea") as any[])
    .filter((one) => owner(one) === el && one.type !== "image");
  define(form, "elements", {
    get() {
      let list = lists.get(this);
      if (!list) lists.set(this, list = live(() => owned(this), "HTMLFormControlsCollection", true));
      return list;
    },
  });
  define(form, "length", { get() { return owned(this).length; } });
  define(form, "reset", {
    value(this: any) {
      if (!fire(this, new Event("reset", { bubbles: true, cancelable: true }))) return;
      for (const el of owned(this)) {
        if (!/^(?:input|textarea|select)$/.test(el.localName)) continue;
        if (el.localName === "select") { resetSelect(el); continue; }
        states.set(el, { turn: states.get(el)?.turn });
        tell(el, "control");
      }
    },
  });

  const SUBMITS = "button,input[type=submit i],input[type=image i]", submits = (el: any) => !!el?.matches?.(SUBMITS) && /^(?:submit|image)$/.test(el.type);
  const sending = new WeakSet<object>();
  function submit(el: any, button: any) {
    if (!el.isConnected || sending.has(el)) return;
    sending.add(el);
    const wanted = fire(el, new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button }));
    sending.delete(el);
    if (wanted) send(el, button);
  }
  // An application has one page and no server of its own: a form that no listener takes goes nowhere, but it can close its dialog.
  function send(el: any, button: any) {
    if ((button?.hasAttribute("formmethod") ? button.formMethod : el.method) !== "dialog") console.warn("A form was not sent. Listen for its submit event.");
    else el.closest("dialog")?.close(button?.getAttribute("value") ?? undefined);
  }
  define(form, "submit", { value(this: any) { if (this.isConnected) send(this, null); } });
  define(form, "requestSubmit", {
    value(this: any, button: any = null) {
      if (button !== null) {
        const failed = "Failed to execute 'requestSubmit' on 'HTMLFormElement': ";
        if (!submits(button)) throw new TypeError(`${failed}The specified element is not a submit button.`);
        if (owner(button) !== this) throw wrong("NotFoundError", `${failed}The specified element is not owned by this form element.`);
      }
      submit(this, button);
    },
  });

  const leave = (el: any) => { if (typing(el) && commit(el)) fire(el, new Event("change", { bubbles: true })); };
  return {
    leave,
    act(button) {
      const to = owner(button);
      if (submits(button)) submit(to, button);
      else if (button.type === "reset") to.reset();
    },
    enter(el) {
      leave(el);
      const to = owner(el);
      if (!to) return;
      const button = Array.from(to.getRootNode().querySelectorAll(SUBMITS) as any[]).find((one) => submits(one) && owner(one) === to);
      if (button) button._click();
      else if (owned(to).filter((one) => one.localName === "input" && typing(one)).length < 2) submit(to, null);
    },
    entered(el, said) {
      const late = (said.turn ?? 0) !== (states.get(el)?.turn ?? 0);
      // Text that was typed into what a script has replaced since: a chat line, say, that is emptied at Enter.
      if (late && typed(el)) return false;
      if (el.localName === "input" && BOX.test(el.type)) { if (said.checked !== undefined) check(el, said.checked); }
      else if (said.value !== undefined && el.type !== "file") {
        if (typing(el)) of(el).before ??= current(el);
        put(el, said.value);
      }
      if (said.selection && typed(el)) of(el).selection = said.selection;
      // A slider or a box goes where the person has put it, and the view is about to hear otherwise.
      if (late) tell(el, "control");
      // (The page may have told it already, at Enter.)
      return said.event !== "change" || !typing(el) || commit(el);
    },
    press(el) {
      if (el.localName !== "input" || !BOX.test(el.type)) return () => {};
      const before = [el, ...group(el)].map((one) => [one, checked(one)] as const);
      if (!check(el, el.type === "radio" || !checked(el))) return () => {};
      return (allowed) => {
        if (!allowed) { for (const [one, on] of before) of(one).checked = on; return; }
        tell(el, "control");
        for (const type of ["input", "change"]) fire(el, new Event(type, { bubbles: true, composed: type === "input" }));
      };
    },
    state: (el) => states.get(el),
  };
}
