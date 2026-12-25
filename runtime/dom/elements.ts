// The class of each element. Linkedom has one of its own for some tags and makes the rest plain HTMLElements, so that
// `instanceof` fails and nothing can be given to a dialog alone. Here every tag has the class the standard says.
import { DOMParser } from "linkedom";
import { interfaces, plain } from "./standard.ts";

type Class = { new (...args: any[]): any; prototype: any };
const capital = /[A-Z]/;
const small = (name: string) => { name = `${name}`; return capital.test(name) ? name.toLowerCase() : name; };
let classes: Map<string, Class> | undefined;

/** The classes by name. The first call makes them, and every document parsed after it uses them. */
export function elementClasses(): Map<string, Class> {
  if (classes) return classes;
  const blank: any = new DOMParser().parseFromString("", "text/html");
  const HTMLElement: Class = Object.getPrototypeOf(blank.createElement("div")).constructor;
  classes = new Map([["HTMLElement", HTMLElement]]);
  const named = new Map<string, Class>(plain.split(" ").map((tag) => [tag, HTMLElement]));
  // (A class comes after the one above it.)
  for (const [name, { above, tags }] of Object.entries(interfaces)) {
    if (!above) continue;
    const list = tags?.split(" ") ?? [];
    const own = list.map((tag) => blank.createElement(tag).constructor).find((made) => made !== HTMLElement);
    const Above = classes.get(above)!;
    const made = own ?? { [name]: class extends Above {} }[name];
    classes.set(name, made);
    for (const tag of list) named.set(tag, made);
  }
  // (A bundler gives a class another name where two have the same.)
  for (const [name, made] of classes) Object.defineProperty(made, "name", { value: name, configurable: true });
  const Unknown = classes.get("HTMLUnknownElement")!;
  const page = Object.getPrototypeOf(blank), { createElement: create, createElementNS: createNS, createAttribute } = page;
  // An HTML element has no capitals in its names. (The parser makes an element and then its attributes, and those of SVG
  // keep theirs: `viewBox`.)
  let drawing = false;
  page.createElementNS = function (this: Document, space: string, ...said: unknown[]) {
    const made = createNS.call(this, space, ...said);
    drawing = space === "http://www.w3.org/2000/svg";
    return made;
  };
  page.createAttribute = function (this: Document, name: string) { return createAttribute.call(this, drawing ? name : small(name)); };
  for (const method of ["getAttribute", "getAttributeNode", "setAttribute", "removeAttribute"]) {
    const own = HTMLElement.prototype[method];
    HTMLElement.prototype[method] = function (this: Element, name: string, value?: string) { return own.call(this, small(name), value); };
  }
  page.createElement = function (this: Document, tag: string, options?: ElementCreationOptions) {
    drawing = false;
    const name = small(tag);
    // What has a hyphen can be an element of the page's own. (Linkedom makes one without a name for itself.)
    const Made = options?.is ? undefined : named.get(name) ?? (!name || name.includes("-") ? undefined : Unknown);
    return Made ? new Made(this, name) : create.call(this, name, options);
  };
  return classes;
}
