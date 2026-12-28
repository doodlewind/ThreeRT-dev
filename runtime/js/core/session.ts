// One window's visit: its history, `location`, and what the next page is told of it. A page that navigates is
// replaced by its host with a new one, which starts from what `unload` returned (`__boot.visit`).
//
// There is one page in an application: every address on its own origin is that page, as on a server of a
// single-page application. It tells them apart by the query and the fragment.
import { DOMExceptionImpl as DOMException, Event, type EventTarget } from "./events.ts";
import { pack, unpack } from "./clone.ts";
import { structuredClone } from "./messages.ts";
import { URL } from "./web.ts";

interface Entry {
  url: string;
  state: unknown;
  /** Entries of one document have one number. Between these, nothing is loaded. */
  document: number;
  /** The address of the page that led here. */
  referrer: string;
}
interface Visit {
  entries: Entry[];
  at: number;
  type: "navigate" | "reload" | "back_forward";
  /** What `sessionStorage` keeps. */
  items: [string, string][];
}

const sys = __native.sys;
// (A state is any value `structuredClone` takes, and goes from page to page packed.)
const visit: Visit = __boot.visit ? JSON.parse(__boot.visit, (key, value) => key === "state" ? unpack(value) : value)
  : { entries: [{ url: __boot.url, state: null, document: 0, referrer: "" }], at: 0, type: "navigate", items: [] };
let { entries, at } = visit;
let current = new URL(entries[at].url);
let next: (() => Pick<Visit, "entries" | "at" | "type">) | undefined;
/** Where in the history `next` goes, if it only moves there. */
let bound: Entry | undefined;
/** The page is being told that it goes. What it asks for then is not done. */
let leaving = false;
let page: EventTarget;

export const navigationType = visit.type;
export const { referrer } = entries[at];
export const sessionItems = new Map(visit.items);

export function installSession(window: EventTarget) { page = window; }

class PopStateEvent extends Event {
  readonly state: unknown;
  constructor(type: string, init: { state?: unknown } = {}) { super(type, init as EventInit); this.state = init.state ?? null; }
}
class HashChangeEvent extends Event {
  readonly oldURL: string;
  readonly newURL: string;
  constructor(type: string, init: { oldURL?: string; newURL?: string } = {}) {
    super(type, init as EventInit);
    this.oldURL = init.oldURL ?? "";
    this.newURL = init.newURL ?? "";
  }
}
class PageTransitionEvent extends Event {
  /** Whether the page is kept, to be shown again. None is. */
  readonly persisted = false;
}
export const sessionEvents = { PopStateEvent, HashChangeEvent, PageTransitionEvent };

const bare = (url: string) => url.split("#", 1)[0];
/** The history with something else in the place that is shown. */
const swapped = (change: Partial<Entry>) => entries.map((e, i) => i === at ? { ...e, ...change } : e);

function resolve(to: unknown, what: string) {
  try { return new URL(String(to), current.href); } catch {
    throw new DOMException(`Failed to ${what}: '${to}' is not a valid URL.`, "SyntaxError");
  }
}

/** Asks the host for the next page. It comes after this turn, and the last to ask has it. */
function load(then: NonNullable<typeof next>, to?: Entry) {
  if (leaving) return;
  if (!sys.navigate) {
    console.warn("This host cannot load the page again");
    return;
  }
  // (There is nobody here to ask whether to stay.)
  leaving = true;
  page.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  leaving = false;
  next = then;
  bound = to;
  sys.navigate();
}
const reload = () => load(() => ({ entries: swapped({ referrer: bare(current.href) }), at, type: "reload" }));

function arrive(from: string) {
  page.dispatchEvent(new PopStateEvent("popstate", { state: entries[at].state }));
  const to = current.href;
  if (from !== to && bare(from) === bare(to)) {
    setTimeout(() => page.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: from, newURL: to })), 0);
  }
}

function navigate(to: unknown, what: string, replace = false, fragment = false) {
  const url = resolve(to, what), from = current.href;
  if (fragment || (String(to).includes("#") && bare(url.href) === bare(from))) {
    // (The address that is shown takes its own place, but setting the same `hash` does nothing.)
    if (fragment && url.href === from) return;
    const entry = { ...entries[at], url: url.href, state: null };
    if (replace || url.href === from) entries[at] = entry; else at = (entries = [...entries.slice(0, at + 1), entry]).length - 1;
    current = url;
    arrive(from);
    return;
  }
  if (url.origin !== current.origin) {
    console.warn(`navigation outside ${current.origin} blocked: ${url.href}`);
    return;
  }
  const file = /[^/]+\.html?$/i.exec(url.pathname)?.[0];
  if (file && file !== "index.html" && url.pathname !== current.pathname) {
    console.error(`${url.pathname} is another page. An application has the one it was built from.`);
    return;
  }
  // (As it will be then: the page's script goes on until its turn ends.)
  load(() => {
    const document = Math.max(...entries.map(e => e.document)) + 1, referrer = bare(current.href);
    // The address that is shown already takes its own place, with its state.
    if (url.href === from) return { entries: swapped({ document, referrer }), at, type: "navigate" };
    const entry = { url: url.href, state: null, document, referrer };
    if (replace) return { entries: swapped(entry), at, type: "navigate" };
    return { entries: [...entries.slice(0, at + 1), entry], at: at + 1, type: "navigate" };
  });
}

const part = (name: "pathname" | "search" | "hash", v: unknown) => {
  const url = new URL(current.href);
  url[name] = String(v);
  navigate(url.href, `set the '${name}' property on 'Location'`, false, name === "hash");
};
export const location = {
  get href() { return current.href; }, set href(v: string) { navigate(v, "set the 'href' property on 'Location'"); },
  get origin() { return current.origin; },
  get protocol() { return current.protocol; },
  get host() { return current.host; },
  get hostname() { return current.hostname; },
  get port() { return current.port; },
  get pathname() { return current.pathname; }, set pathname(v: string) { part("pathname", v); },
  get search() { return current.search; }, set search(v: string) { part("search", v); },
  get hash() { return current.hash; }, set hash(v: string) { part("hash", v); },
  assign(v: string) { navigate(v, "execute 'assign' on 'Location'"); },
  replace(v: string) { navigate(v, "execute 'replace' on 'Location'", true); },
  reload,
  toString() { return current.href; },
};

function traverse(by: number) {
  if (!by) return reload();
  setTimeout(() => {
    // A move goes on from where the one before it leads. Any other navigation has precedence.
    if (next && !bound) return;
    const place = (bound ? entries.indexOf(bound) : at) + by, to = entries[place];
    if (!to || to === entries[at]) return;
    if (to.document !== entries[at].document) {
      // (The page can still write to its history. An entry that is gone by then leads nowhere.)
      load(() => ({ entries, at: entries.includes(to) ? entries.indexOf(to) : at, type: "back_forward" }), to);
      return;
    }
    const from = current.href;
    at = place;
    current = new URL(to.url);
    arrive(from);
  }, 0);
}
function write(state: unknown, url: string | URL | null | undefined, what: string) {
  if (url != null) {
    const to = resolve(url, `execute '${what}' on 'History'`);
    if (to.origin !== current.origin) {
      throw new DOMException(`Failed to execute '${what}' on 'History': '${to.href}' is on another origin than '${current.href}'.`, "SecurityError");
    }
    current = to;
  }
  return { ...entries[at], url: current.href, state: structuredClone(state ?? null) };
}
export const history = {
  get length() { return entries.length; },
  get state() { return entries[at].state; },
  scrollRestoration: "auto",
  pushState(state: unknown, _title?: string, url?: string | URL | null) {
    const entry = write(state, url, "pushState");
    at = (entries = [...entries.slice(0, at + 1), entry]).length - 1;
  },
  replaceState(state: unknown, _title?: string, url?: string | URL | null) { entries[at] = write(state, url, "replaceState"); },
  back() { traverse(-1); },
  forward() { traverse(1); },
  go(by = 0) { traverse(Math.trunc(Number(by)) || 0); },
};

/** The page goes, and says so: many games save their progress then. Returns what the next one starts from. */
export function unload(hide: () => void) {
  leaving = true;
  if (!next) page.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  page.dispatchEvent(new PageTransitionEvent("pagehide"));
  hide();
  page.dispatchEvent(new Event("unload"));
  const visit: Visit = { ...(next?.() ?? { entries, at, type: "reload" }), items: [...sessionItems] };
  return JSON.stringify({ ...visit, entries: visit.entries.map(e => ({ ...e, state: pack(e.state) })) });
}
