// What a document says of its elements where linkedom keeps the bare attribute or has nothing: live collections, full
// addresses, the parts of a link's address, and the properties that stand for an attribute. Which those are is read from
// the standard (standard.ts); how each kind of them reads and writes is below, as "Reflecting content attributes in IDL
// attributes" in the HTML standard says.
import { interfaces, shared } from "./standard.ts";

export interface Interface {
  above?: string;
  tags?: string;
  /** The words of the attribute, "" without one. `optional` ones are null then, `emptied` ones take null as "". */
  text?: string;
  optional?: string;
  emptied?: string;
  /** Whether the attribute is there. */
  flag?: string;
  /** The full address. */
  url?: string;
  /** A list of words. */
  tokens?: string;
  numbers?: Record<string, Numbers>;
}
export interface Numbers {
  type: "long" | "unsigned long" | "double";
  only?: "NonNegative" | "Positive" | "PositiveWithFallback";
  initial?: number;
  range?: [number, number];
}
interface Access { get(this: any): unknown; set?(this: any, value: any): void }

const define = (o: object, key: string, d: PropertyDescriptor) => Object.defineProperty(o, key, { configurable: true, enumerable: true, ...d });
const lower = (text: string) => text.replace(/[A-Z]+/g, (capitals) => capitals.toLowerCase());

/** A list that is always as the document is now. With `named`, its elements are there by id and name as well. */
export function live<V>(read: () => V[], tag: string, named = false): ArrayLike<V> & Iterable<V> {
  const byName = (key: string) => named && key ? read().find((el: any) => el.id === key || el.getAttribute("name") === key) : undefined;
  const list: any = {
    get length() { return read().length; },
    item: (i: number) => read()[i >>> 0] ?? null,
    [Symbol.iterator]: () => read()[Symbol.iterator](),
    [Symbol.toStringTag]: tag,
  };
  if (named) list.namedItem = (key: string) => byName(String(key)) ?? null;
  const at = (key: string | symbol) => typeof key !== "string" || key in list ? undefined : /^\d+$/.test(key) ? read()[+key] : byName(key);
  return new Proxy(list, {
    get: (own, key) => at(key) ?? Reflect.get(own, key),
    has: (own, key) => at(key) !== undefined || key in own,
    ownKeys: () => read().map((_, i) => String(i)),
    getOwnPropertyDescriptor(_, key) {
      const value = at(key);
      return value === undefined ? undefined : { value, enumerable: true, configurable: true };
    },
  });
}

/** The full address an attribute gives. What is none stays as it is written. */
export function fullAddress(el: Element, name: string): string {
  const said = el.getAttribute(name);
  if (said === null) return "";
  const base = el.ownerDocument.baseURI;
  return URL.canParse(said, base) ? new URL(said, base).href : said;
}

const text = (name: string): Access => ({
  get() { return this.getAttribute(name) ?? ""; },
  set(value) { this.setAttribute(name, `${value}`); },
});
const optional = (name: string): Access => ({
  get() { return this.getAttribute(name); },
  set(value) { if (value == null) this.removeAttribute(name); else this.setAttribute(name, `${value}`); },
});
const emptied = (name: string): Access => ({ get: text(name).get, set(value) { this.setAttribute(name, value === null ? "" : `${value}`); } });
const url = (name: string): Access => ({ get() { return fullAddress(this, name); }, set: text(name).set });
const flag = (name: string): Access => ({
  get() { return this.hasAttribute(name); },
  set(on) {
    if (!on) this.removeAttribute(name);
    // (What is so already is no change.)
    else if (this.getAttribute(name) !== "") this.setAttribute(name, "");
  },
});

const parseInteger = (said: string | null) => { const found = /^[ \t\n\f\r]*([+-]?\d+)/.exec(said ?? ""); return found ? Number(found[1]) || 0 : NaN; };
export const parseNumber = (said: string | null) => { const found = /^[ \t\n\f\r]*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(said ?? ""); return found ? Number(found[1]) || 0 : NaN; };
const MOST = 2 ** 31 - 1;
function number(name: string, { type, only, initial, range }: Numbers): Access {
  const least = range?.[0] ?? (only?.startsWith("Positive") ? 1 : type === "unsigned long" || only ? 0 : -(2 ** 31));
  const missing = initial ?? (only === "NonNegative" ? -1 : only === "PositiveWithFallback" ? 1 : 0);
  if (type === "double") return {
    get() {
      const value = parseNumber(this.getAttribute(name));
      return Number.isFinite(value) && (value > 0 || !only) ? value : missing;
    },
    set(value) {
      const said = Number(value);
      if (!Number.isFinite(said)) throw new TypeError(`Failed to set the '${name}' property: The provided double value is non-finite.`);
      if (said > 0 || !only) this.setAttribute(name, String(said));
    },
  };
  return {
    get() {
      const value = parseInteger(this.getAttribute(name));
      if (Number.isNaN(value)) return missing;
      if (range) return value < 0 ? missing : Math.max(range[0], Math.min(range[1], value));
      return value >= least && value <= MOST ? value : missing;
    },
    set(value) {
      let said = type === "long" ? value | 0 : value >>> 0;
      if (only === "NonNegative" && said < 0 || only === "Positive" && !said) {
        throw new DOMException(`The value provided (${said}) is ${said ? "negative" : "0, which is an invalid size"}.`, "IndexSizeError");
      }
      if (type === "unsigned long" && (said > MOST || only && said < 1)) said = missing;
      this.setAttribute(name, String(said));
    },
  };
}

/** A list of words in an attribute. `known` are those `supports` answers for. */
function tokens(name: string, known?: string): Access {
  const lists = new WeakMap<Element, any>();
  const make = (el: Element) => {
    const read = () => [...new Set((el.getAttribute(name) ?? "").split(/[ \t\n\f\r]+/).filter(Boolean))];
    const write = (words: Iterable<string>) => { const next = [...words].join(" "); if (next || el.hasAttribute(name)) el.setAttribute(name, next); };
    const word = (said: unknown) => {
      const one = `${said}`;
      if (!one) throw new DOMException("The token provided must not be empty.", "SyntaxError");
      if (/[ \t\n\f\r]/.test(one)) throw new DOMException(`The token provided ('${one}') contains HTML space characters, which are not valid in tokens.`, "InvalidCharacterError");
      return one;
    };
    const list: any = live(read, "DOMTokenList");
    define(list, "value", { get: () => el.getAttribute(name) ?? "", set: (value: any) => el.setAttribute(name, `${value}`) });
    return Object.assign(list, {
      contains: (said: string) => read().includes(`${said}`),
      add: (...said: string[]) => write(new Set([...read(), ...said.map(word)])),
      remove(...said: string[]) { const gone = said.map(word); write(read().filter((one) => !gone.includes(one))); },
      toggle(said: string, force?: boolean) {
        const one = word(said), there = read().includes(one), on = force === undefined ? !there : !!force;
        if (on !== there) write(on ? [...read(), one] : read().filter((other) => other !== one));
        return on;
      },
      replace(old: string, next: string) {
        const from = word(old), to = word(next), words = read(), there = words.includes(from);
        if (there) write(new Set(words.map((one) => one === from ? to : one)));
        return there;
      },
      supports(said: string) {
        if (!known) throw new TypeError("DOMTokenList has no supported tokens.");
        return known.split(" ").includes(lower(`${said}`));
      },
      forEach: (each: (value: string, key: number, list: any) => void, self?: any) => read().forEach((one, i) => each.call(self, one, i, list)),
      keys: () => read().keys(), values: () => read().values(), entries: () => read().entries(),
      toString: () => el.getAttribute(name) ?? "",
    });
  };
  return {
    get() {
      let list = lists.get(this);
      if (!list) lists.set(this, list = make(this));
      return list;
    },
    set(value) { this.setAttribute(name, `${value}`); },
  };
}
const LINK = "noreferrer noopener opener";
const KNOWN: Record<string, string> = {
  "HTMLLinkElement.relList": "alternate dns-prefetch icon manifest modulepreload next pingback preconnect prefetch preload search stylesheet",
  "HTMLAnchorElement.relList": LINK, "HTMLAreaElement.relList": LINK, "HTMLFormElement.relList": LINK,
  "HTMLIFrameElement.sandbox": "allow-downloads allow-forms allow-modals allow-orientation-lock allow-pointer-lock allow-popups " +
    "allow-popups-to-escape-sandbox allow-presentation allow-same-origin allow-scripts allow-top-navigation allow-top-navigation-by-user-activation " +
    "allow-top-navigation-to-custom-protocols",
  "HTMLLinkElement.blocking": "render", "HTMLScriptElement.blocking": "render", "HTMLStyleElement.blocking": "render",
};

const REFERRER = "no-referrer no-referrer-when-downgrade same-origin origin strict-origin origin-when-cross-origin strict-origin-when-cross-origin unsafe-url";
const FORM = "application/x-www-form-urlencoded", ENCODING = `${FORM} multipart/form-data text/plain`;
/**
 * Properties that only ever give one of a few words. The standard says so in its text, not in the data standard.ts is made
 * from. After the classes and the property: the words, what it is without the attribute, what it is with another word, and
 * words that mean one of the others.
 */
const words: [classes: string, property: string, words: string, missing: string | null, other: string | null, same?: Record<string, string>][] = [
  ["HTMLElement", "dir", "ltr rtl auto", "", ""],
  ["HTMLElement", "enterKeyHint", "enter done go next previous search send", "", ""],
  ["HTMLElement", "inputMode", "none text tel url email numeric decimal search", "", ""],
  ["HTMLLinkElement HTMLImageElement HTMLMediaElement HTMLScriptElement", "crossOrigin", "anonymous use-credentials", null, "anonymous", { "": "anonymous" }],
  ["HTMLLinkElement HTMLImageElement HTMLScriptElement HTMLAnchorElement HTMLAreaElement HTMLIFrameElement", "referrerPolicy", REFERRER, "", ""],
  ["HTMLLinkElement HTMLImageElement HTMLScriptElement", "fetchPriority", "high low auto", "auto", "auto"],
  ["HTMLLinkElement", "as", "fetch audio audioworklet document embed font frame iframe image json manifest object paintworklet report script serviceworker " +
    "sharedworker style track video webidentity worker xslt", "", ""],
  ["HTMLImageElement", "decoding", "sync async auto", "auto", "auto"],
  ["HTMLImageElement HTMLIFrameElement HTMLMediaElement", "loading", "lazy eager", "eager", "eager"],
  ["HTMLMediaElement", "preload", "none metadata auto", "metadata", "metadata", { "": "auto" }],
  ["HTMLTrackElement", "kind", "subtitles captions descriptions chapters metadata", "subtitles", "metadata"],
  ["HTMLTableCellElement", "scope", "row col rowgroup colgroup", "", ""],
  ["HTMLFormElement", "autocomplete", "on off", "on", "on"],
  ["HTMLFormElement", "enctype", ENCODING, FORM, FORM],
  ["HTMLFormElement", "encoding=enctype", ENCODING, FORM, FORM],
  ["HTMLFormElement", "method", "get post dialog", "get", "get"],
  ["HTMLInputElement HTMLButtonElement", "formEnctype", ENCODING, "", FORM],
  ["HTMLInputElement HTMLButtonElement", "formMethod", "get post dialog", "", "get"],
  ["HTMLInputElement", "colorSpace", "limited-srgb display-p3", "limited-srgb", "limited-srgb"],
  ["HTMLInputElement", "type", "hidden text search tel url email password date month week time datetime-local number range color checkbox radio file " +
    "submit image reset button", "text", "text"],
  ["HTMLButtonElement", "type", "submit reset button", "submit", "submit"],
  ["HTMLTemplateElement", "shadowRootMode", "open closed", "", ""],
];
function word(name: string, [, , list, missing, other, same]: (typeof words)[number]): Access {
  const all = new Map([...list.split(" ").map((one) => [one, one] as const), ...Object.entries(same ?? {})]);
  return {
    get() {
      const said = this.getAttribute(name);
      return said === null ? missing : all.get(lower(said)) ?? other;
    },
    set: (missing === null ? optional : text)(name).set,
  };
}

/** The answer of the nearest element at or above that has one. */
function inherited(el: Element | null, name: string, answers: Record<string, boolean>, otherwise: boolean) {
  for (; el; el = el.parentElement) {
    const answer = answers[lower(el.getAttribute(name) ?? "none")];
    if (answer !== undefined) return answer;
  }
  return otherwise;
}
const onOff = (name: string, on: string, off: string, read: (this: any) => boolean): Access =>
  ({ get: read, set(value) { this.setAttribute(name, value ? on : off); } });
const FOCUSED = "a,area,button,input,select,textarea,iframe,object,audio[controls],video,details > summary";
const action = (name: string): Access => ({ get() { return this.getAttribute(name) ? fullAddress(this, name) : this.ownerDocument.URL; }, set: text(name).set });
const hint = (name: string): Access => ({ get() { return lower(this.getAttribute(name) ?? "").trim().split(/\s+/).join(" "); }, set: text(name).set });
const gauge = (name: string, read: (el: any, said: (name: string, missing: number) => number) => number): Access => ({
  get() { return read(this, (attribute, missing) => { const value = parseNumber(this.getAttribute(attribute)); return Number.isFinite(value) ? value : missing; }); },
  set: number(name, { type: "double" }).set,
});
const clamp = (value: number, least: number, most: number) => Math.max(least, Math.min(most, value));

/** Properties whose answer takes more than the attribute. */
const special: Record<string, Record<string, Access>> = {
  HTMLElement: {
    hidden: {
      get() { const said = this.getAttribute("hidden"); return said !== null && lower(said) === "until-found" ? "until-found" : said !== null; },
      set(value) {
        if (typeof value === "string" && lower(value) === "until-found") this.setAttribute("hidden", "until-found");
        else flag("hidden").set!.call(this, value);
      },
    },
    tabIndex: {
      get() { const said = parseInteger(this.getAttribute("tabindex")); return Number.isNaN(said) ? this.matches(FOCUSED) ? 0 : -1 : said; },
      set: number("tabindex", { type: "long" }).set,
    },
    draggable: onOff("draggable", "true", "false", function () {
      const said = lower(this.getAttribute("draggable") ?? "");
      return said === "true" || said !== "false" && this.matches("img,a[href]");
    }),
    spellcheck: onOff("spellcheck", "true", "false", function () { return inherited(this, "spellcheck", { "": true, true: true, false: false }, true); }),
    translate: onOff("translate", "yes", "no", function () { return inherited(this, "translate", { "": true, yes: true, no: false }, true); }),
    // (Without a word of its own a control has that of its form for these two.)
    autocorrect: onOff("autocorrect", "on", "off", function () {
      const said = this.getAttribute("autocorrect");
      return !this.matches("[type=url i],[type=email i],[type=password i]") && (said === null ? this.form?.autocorrect ?? true : lower(said) !== "off");
    }),
    writingSuggestions: { get() { return String(inherited(this, "writingsuggestions", { "": true, true: true, false: false }, true)); }, set: text("writingsuggestions").set },
    autocapitalize: {
      get() {
        const said = this.getAttribute("autocapitalize");
        if (!said) return this.form?.autocapitalize ?? "";
        const one = lower(said);
        return one === "off" || one === "none" ? "none" : one === "words" || one === "characters" ? one : "sentences";
      },
      set: text("autocapitalize").set,
    },
    contentEditable: {
      get() {
        const said = lower(this.getAttribute("contenteditable") ?? "inherit");
        return said === "" ? "true" : /^(?:true|false|plaintext-only)$/.test(said) ? said : "inherit";
      },
      set(value) {
        const said = lower(`${value}`);
        if (said === "inherit") this.removeAttribute("contenteditable");
        else if (/^(?:true|false|plaintext-only)$/.test(said)) this.setAttribute("contenteditable", said);
        else throw new DOMException(`The value provided ('${value}') is not one of 'true', 'false', 'plaintext-only', or 'inherit'.`, "SyntaxError");
      },
    },
    isContentEditable: { get() { return inherited(this, "contenteditable", { "": true, true: true, "plaintext-only": true, false: false }, false); } },
  },
  HTMLBaseElement: { href: { get() { return this.hasAttribute("href") ? fullAddress(this, "href") : this.ownerDocument.URL; }, set: text("href").set } },
  HTMLAnchorElement: { href: url("href"), text: { get() { return this.textContent; }, set(value) { this.textContent = `${value}`; } } },
  HTMLAreaElement: { href: url("href") },
  HTMLFormElement: { action: action("action") },
  // (That a size is never 0 is in the text of the standard.)
  HTMLInputElement: { size: number("size", { type: "unsigned long", only: "Positive", initial: 20 }), autocomplete: hint("autocomplete"), formAction: action("formaction"), ...Object.fromEntries(["width", "height"].map((side) =>
    [side, { get(this: any) { const size = this.type === "image" ? this.getBoundingClientRect()[side] : 0; return Math.round(size); }, set: number(side, { type: "unsigned long" }).set }])) },
  HTMLButtonElement: { formAction: action("formaction") },
  HTMLScriptElement: { src: url("src") },
  HTMLSelectElement: { autocomplete: hint("autocomplete"), type: { get() { return this.multiple ? "select-multiple" : "select-one"; } } },
  HTMLTextAreaElement: { autocomplete: hint("autocomplete"), type: { get() { return "textarea"; } }, textLength: { get() { return this.value.length; } } },
  HTMLFieldSetElement: { type: { get() { return "fieldset"; } } },
  HTMLOutputElement: { type: { get() { return "output"; } } },
  HTMLProgressElement: {
    value: gauge("value", (el, said) => clamp(said("value", 0), 0, el.max)),
    position: { get() { return this.hasAttribute("value") ? this.value / this.max : -1; } },
  },
  HTMLMeterElement: {
    min: gauge("min", (_, said) => said("min", 0)),
    max: gauge("max", (el, said) => Math.max(el.min, said("max", 1))),
    value: gauge("value", (el, said) => clamp(said("value", 0), el.min, el.max)),
    low: gauge("low", (el, said) => clamp(said("low", el.min), el.min, el.max)),
    high: gauge("high", (el, said) => clamp(said("high", el.max), el.low, el.max)),
    optimum: gauge("optimum", (el, said) => clamp(said("optimum", (el.min + el.max) / 2), el.min, el.max)),
  },
};
for (const part of ["protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash", "origin"] as const) {
  special.HTMLAnchorElement[part] = special.HTMLAreaElement[part] = {
    get() { return URL.canParse(this.href) ? new URL(this.href)[part] : part === "protocol" ? ":" : ""; },
    set: part === "origin" ? undefined : function (value) {
      if (!URL.canParse(this.href)) return;
      const address = new URL(this.href);
      address[part] = value;
      this.href = address.href;
    },
  };
}

// A page looks for these to learn whether it can use what they belong to, which is not here: popovers, buttons that
// command another element, dialogs that close at a click beside them, and switches.
const ABSENT = new Set(["command", "closedBy", "switch"]);

/** `classes` are those of the elements by name, with Element and SVGElement. */
export function installReflection(doc: any, classes: Map<string, { prototype: object }>) {
  const collections = { scripts: "script", images: "img", forms: "form", links: "a[href],area[href]", anchors: "a[name]", embeds: "embed", plugins: "embed" };
  for (const [name, selector] of Object.entries(collections)) {
    const list = live(() => Array.from(doc.querySelectorAll(selector)), "HTMLCollection", true);
    define(doc, name, { get: () => list });
  }
  define(doc, "dir", { get: () => doc.documentElement?.dir ?? "", set: (value) => { doc.documentElement.dir = value; } });

  const kinds = { text, optional, emptied, flag, url };
  const put = (name: string, property: string, access: Access) => define(classes.get(name)!.prototype, property, access as PropertyDescriptor);
  for (const [name, said] of Object.entries({ ...interfaces, ...shared })) {
    const each = (entries: string, make: (attribute: string, property: string) => Access) => {
      for (const entry of entries.split(" ")) {
        const [property, attribute = property.toLowerCase()] = entry.split("=");
        if (!ABSENT.has(property)) put(name, property, make(attribute, property));
      }
    };
    for (const kind of Object.keys(kinds) as (keyof typeof kinds)[]) if (said[kind]) each(said[kind], kinds[kind]);
    if (said.tokens) each(said.tokens, (attribute, property) => tokens(attribute, KNOWN[`${name}.${property}`]));
    for (const [entry, how] of Object.entries(said.numbers ?? {})) each(entry, (attribute) => number(attribute, how));
  }
  for (const rule of words) {
    const [property, attribute = property.toLowerCase()] = rule[1].split("=");
    for (const name of rule[0].split(" ")) put(name, property, word(attribute, rule));
  }
  // (Linkedom has these two on one element as well, where they would hide those of all.)
  for (const name of Object.keys(interfaces)) if (name !== "HTMLElement") for (const property of ["autofocus", "title"]) delete (classes.get(name)!.prototype as any)[property];
  for (const [name, properties] of Object.entries(special)) for (const [property, access] of Object.entries(properties)) put(name, property, access);
}
