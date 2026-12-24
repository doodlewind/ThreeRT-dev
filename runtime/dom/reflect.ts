// What a document says of its elements where linkedom keeps the bare attribute or has nothing: live collections, full
// addresses, and the parts of a link's address.
const define = (o: object, key: string, d: PropertyDescriptor) => Object.defineProperty(o, key, { configurable: true, enumerable: true, ...d });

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

export function installReflection(doc: any) {
  const collections = { scripts: "script", images: "img", forms: "form", links: "a[href],area[href]", anchors: "a[name]", embeds: "embed", plugins: "embed" };
  for (const [name, selector] of Object.entries(collections)) {
    const list = live(() => Array.from(doc.querySelectorAll(selector)), "HTMLCollection", true);
    define(doc, name, { get: () => list });
  }

  const proto = (tag: string) => Object.getPrototypeOf(doc.createElement(tag));
  // (Tags that have a class of their own in linkedom. An image also loads what it is given: document.ts.)
  const addresses = { a: "href", link: "href", script: "src", iframe: "src", source: "src" };
  for (const [tag, name] of Object.entries(addresses)) {
    define(proto(tag), name, {
      get(this: Element) { return fullAddress(this, name); },
      set(this: Element, value: string) { this.setAttribute(name, String(value)); },
    });
  }
  for (const part of ["protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash", "origin"] as const) {
    define(proto("a"), part, {
      get(this: HTMLAnchorElement) { return URL.canParse(this.href) ? new URL(this.href)[part] : part === "protocol" ? ":" : ""; },
      set: part === "origin" ? undefined : function (this: HTMLAnchorElement, value: string) {
        if (!URL.canParse(this.href)) return;
        const url = new URL(this.href);
        url[part] = value;
        this.href = url.href;
      },
    });
  }
  define(proto("script"), "noModule", {
    get(this: Element) { return this.hasAttribute("nomodule"); },
    set(this: Element, on: boolean) { this.toggleAttribute("nomodule", !!on); },
  });
}
