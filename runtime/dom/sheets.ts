// The style sheets of a page: `document.styleSheets` and the `sheet` of each `<style>` and `<link>`. What a script does
// to their rules goes to the HUD's view, and the fonts they name to the realm's canvases.
import * as rules from "./css-rules.ts";
import { CSSStyleSheet, moved } from "./css-rules.ts";
import { live } from "./reflect.ts";
import { SHEETS } from "./changes.ts";
import type { FontSheet } from "../js/shared/surfaces.ts";

const g = globalThis as any;

export interface SheetHost {
  /** The text of a file in the package, where the host can read one at once. */
  read?(url: URL): string | undefined;
  /** A script has changed the sheet of this element. */
  changed(el: Element): void;
}

/** A linked file. */
interface File {
  /** Its text. None: it is still on its way. Null: it could not be had. */ css?: string | null;
  /** Whether it is there at all, if that much could be learnt. */ there?: boolean;
  done: Promise<string | null>;
}

export function installSheets(doc: any, { read, changed }: SheetHost) {
  const { CSSStyleSheet: _, ...kinds } = rules;
  for (const [name, kind] of Object.entries({ CSSStyleSheet, ...kinds })) {
    if (!/^(?:CSS[A-Z]|MediaList)/.test(name) || name === "CSSStyleDeclaration") continue;
    // (The build shortens the names of classes, and a page may look at them.)
    Object.defineProperty(kind, "name", { value: name, configurable: true });
    g[name] = kind;
  }

  const files = new Map<string, File>();
  function load(url: string): File {
    const known = files.get(url);
    if (known) return known;
    const text = read?.(new URL(url));
    const file = { css: text, there: text === undefined ? undefined : true } as File;
    file.done = text !== undefined ? Promise.resolve(text) : (async () => {
      const response = await g.fetch(url);
      file.there = response.ok;
      return response.ok ? await response.text() as string : null;
    })().catch(() => null).then((css) => file.css = css);
    files.set(url, file);
    return file;
  }
  const isCSS = (el: Element) => /^(?:text\/css)?$/i.test(el.getAttribute("type") ?? "");
  /** The address of a link to a sheet that is in use. */
  function address(el: Element) {
    const href = el.getAttribute("href")?.trim();
    if (!href || el.hasAttribute("disabled") || !el.matches(SHEETS) || !isCSS(el) || !URL.canParse(href, doc.baseURI)) return;
    return new URL(href, doc.baseURI);
  }

  const made = new WeakMap<Element, { key: string | File; sheet: CSSStyleSheet }>();
  function sheetOf(el: Element): CSSStyleSheet | null {
    if (!el.isConnected) return null;
    let key: string | File, text: () => string | null, href: string | null = null;
    if (el.localName === "style") {
      if (!isCSS(el)) return null;
      const css = key = el.textContent ?? "";
      text = () => css;
    } else {
      const url = address(el), file = url && load(url.href);
      // (A sheet is there once it has been loaded.)
      if (!file || file.css === undefined) return null;
      const open = url.origin === g.location.origin || url.protocol === "data:" || el.hasAttribute("crossorigin");
      key = file;
      href = url.href;
      // (As Chromium has it, a sheet that is missing is an empty one.)
      text = () => open ? file.css ?? "" : null;
    }
    const known = made.get(el);
    if (known?.key === key) return known.sheet;
    if (known) known.sheet.ownerNode = null;
    const sheet = new CSSStyleSheet(el, href, text, () => changed(el));
    made.set(el, { key, sheet });
    return sheet;
  }
  /** The sheet of an element where a script has done something to it. */
  function touched(el: Element) {
    if (!made.has(el)) return;
    const sheet = sheetOf(el);
    return sheet && (sheet._version || sheet.disabled || sheet._media !== undefined) ? sheet : undefined;
  }

  /** The last load of each link. */
  const loads = new WeakMap<Element, object>();
  const kindsOf = ["style", "link"].map((tag) => Object.getPrototypeOf(doc.createElement(tag)));
  let mirroring = false;
  for (const proto of kindsOf) {
    Object.defineProperty(proto, "sheet", { configurable: true, enumerable: true, get(this: Element) { return sheetOf(this); } });
    // linkedom writes markup with this, whatever the element is in.
    const own = proto.toString;
    proto.toString = function (this: Element) { return mirroring && touched(this) ? markup(this, touched(this)!) : own.call(this); };
  }
  /** The element as it would have to be written for its sheet to be as it is now. */
  function markup(el: Element, sheet: CSSStyleSheet) {
    const css = sheet._version > 0, out = doc.createElement(css ? "style" : el.localName);
    for (const { name, value } of el.attributes) if (!css || !/^(?:href|rel|type|crossorigin|integrity)$/.test(name)) out.setAttribute(name, value);
    const media = sheet.disabled ? "not all" : sheet._media;
    if (media !== undefined) out.setAttribute("media", media);
    if (el.localName === "style" || css) out.textContent = (css ? textOf(el, sheet) : el.textContent!).replace(/<\/(?=style)/gi, "<\\/");
    const before = mirroring;
    mirroring = false;
    try { return out.toString(); } finally { mirroring = before; }
  }
  /** (In the page itself, the addresses of a linked sheet start from somewhere else.) */
  function textOf(el: Element, sheet: CSSStyleSheet) {
    if (el.localName === "style") return sheet._text();
    return moved(sheet._text(), (url) => {
      if (/^(?:#|data:)/i.test(url) || !URL.canParse(url, sheet.href!)) return url;
      const { origin, href } = new URL(url, sheet.href!);
      return origin === g.location.origin ? href.slice(origin.length) : href;
    });
  }

  const elements = (): Element[] => Array.from(doc.querySelectorAll(SHEETS));
  const styleSheets = live(() => elements().map(sheetOf).filter((sheet) => sheet !== null), "StyleSheetList");
  Object.defineProperty(doc, "styleSheets", { configurable: true, enumerable: true, get: () => styleSheets });

  return {
    /** A link has come into the page, or its attributes have changed. `then` learns whether what it names is there,
     * unless the link has left or has begun again by then. */
    linked(el: Element, then: (ok: boolean) => void) {
      const url = address(el), now = {};
      loads.set(el, now);
      const tell = (ok: boolean) => { if (loads.get(el) === now && el.isConnected) then(ok); };
      // (A preload is only told of. A link of another kind, such as an icon, says nothing.)
      const early = !url && el.hasAttribute("href") && /(?:^|\s)(?:preload|modulepreload|prefetch)(?:\s|$)/i.test(el.getAttribute("rel") ?? "");
      if (early || url && !read && !g.fetch) queueMicrotask(() => tell(true));
      if (!url || !read && !g.fetch) return;
      // (Another link to a file that was missing looks for it again.)
      if (files.get(url.href)?.css === null) files.delete(url.href);
      const file = load(url.href);
      // (The view may be able to load from another origin what the realm may not even ask for.)
      file.done.then(() => tell(file.there ?? (url.origin !== g.location.origin && !el.hasAttribute("crossorigin"))));
    },
    /** When all the linked sheets are there, or are known not to be. */
    settled: () => Promise.all(elements().map((el) => el.localName === "link" ? address(el) : undefined).map((url) => url && load(url.href).done)),
    fonts: () => elements().flatMap((el): FontSheet[] => {
      const sheet = touched(el);
      if (sheet?.disabled) return [];
      if (el.localName === "style") {
        const css = sheet?._version ? sheet._text() : el.textContent ?? "";
        return [{ owner: el, key: css, base: doc.baseURI, css }];
      }
      const url = address(el)?.href;
      if (!url) return [];
      const file = load(url);
      return [{ owner: el, key: `${url} ${sheet?._version ?? 0}`, base: url, css: sheet?._version ? sheet._text() : file.css ?? file.done }];
    }),
    /** Markup that is made meanwhile has the sheets as scripts have left them. */
    mirror<R>(write: () => R): R {
      mirroring = true;
      try { return write(); } finally { mirroring = false; }
    },
  };
}
