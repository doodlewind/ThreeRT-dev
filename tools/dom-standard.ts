// Writes runtime/dom/standard.ts: which class each HTML element is of, and which of its properties stand for an
// attribute. Both are read from the standards as W3C publishes them for programs (@webref), never typed by hand.
//   node tools/dom-standard.ts          writes the file
//   node tools/dom-standard.ts --check  fails when it is not what the standards say
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parse } from "webidl2";

const require = createRequire(import.meta.url);
const file = new URL("../runtime/dom/standard.ts", import.meta.url);
const read = (path: string) => readFileSync(require.resolve(path), "utf8");

/** How a property stands for its attribute. (The names are explained in runtime/dom/reflect.ts.) */
const TEXT: Record<string, string> = { "DOMString": "text", "USVString": "text", "DOMString?": "optional", "boolean": "flag", "DOMTokenList": "tokens" };
const NUMBERS = ["long", "unsigned long", "double"];

const specs = ["html", "SVG", "wai-aria"].map((name) => parse(read(`@webref/idl/${name}.idl`)));
const all: any[] = specs.flat();
const tags: { name: string; interface: string }[] = JSON.parse(read("@webref/elements/html.json")).elements;

function attributes(name: string) {
  const own = all.filter((d) => /^interface/.test(d.type) && d.name === name);
  const mixed = all.filter((d) => d.type === "includes" && d.target === name).flatMap((d) => all.filter((m) => m.name === d.includes));
  const kinds: Record<string, string[]> = {}, numbers: Record<string, object> = {};
  for (const member of [...own, ...mixed].flatMap((d) => d.members)) {
    if (member.type !== "attribute") continue;
    const marks = new Map<string, any>(member.extAttrs.map((e: any) => [e.name, e.rhs]));
    const how = [...marks.keys()].find((mark) => mark === "Reflect" || /^Reflect(URL|Setter|NonNegative|Positive|PositiveWithFallback)$/.test(mark));
    if (!how) continue;
    const { idlType, nullable } = member.idlType;
    const type = idlType + (nullable ? "?" : "");
    const said = marks.get(how)?.value;
    const attribute = said ? JSON.parse(said) : member.name.toLowerCase();
    const entry = attribute === member.name.toLowerCase() ? member.name : `${member.name}=${attribute}`;
    if (NUMBERS.includes(type)) {
      const range = marks.get("ReflectRange")?.value.map((v: any) => Number(v.value));
      const initial = marks.get("ReflectDefault")?.value;
      numbers[entry] = {
        type,
        ...(how === "Reflect" || how === "ReflectSetter" ? {} : { only: how.slice(7) }),
        ...(initial === undefined ? {} : { initial: Number(initial) }),
        ...(range ? { range } : {}),
      };
      continue;
    }
    const kind = how === "ReflectURL" ? "url" : member.idlType.extAttrs.some((e: any) => e.name === "LegacyNullToEmptyString") ? "emptied" : TEXT[type];
    // What is left names other elements (`popoverTargetElement`).
    if (kind) (kinds[kind] ??= []).push(entry);
  }
  return { ...Object.fromEntries(Object.entries(kinds).map(([kind, names]) => [kind, names.join(" ")])), ...(Object.keys(numbers).length ? { numbers } : {}) };
}

const parent = (name: string) => all.find((d) => d.type === "interface" && d.name === name && !d.partial)?.inheritance;
const classes = new Map<string, object>();
function add(name: string) {
  if (classes.has(name)) return;
  const above = parent(name);
  if (name !== "HTMLElement") add(above);
  const names = tags.filter((t) => t.interface === name && name !== "HTMLElement").map((t) => t.name);
  classes.set(name, { ...(name === "HTMLElement" ? {} : { above }), ...(names.length ? { tags: names.join(" ") } : {}), ...attributes(name) });
}
for (const tag of tags) add(tag.interface);

const plain = tags.filter((t) => t.interface === "HTMLElement").map((t) => t.name).join(" ");
const literal = (value: any): string => typeof value !== "object" ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(literal).join(", ")}]` :
  `{ ${Object.entries(value).map(([k, v]) => `${/^\w+$/.test(k) ? k : JSON.stringify(k)}: ${literal(v)}`).join(", ")} }`;
const text = `// Written by tools/dom-standard.ts from the HTML and WAI-ARIA standards. Do not edit.
import type { Interface } from "./reflect.ts";

/** The class of each element, what it is a kind of, and its properties that stand for an attribute: \`name\`, or \`name=attribute\`. */
export const interfaces: Record<string, Interface> = {
${[...classes].map(([name, value]) => `  ${name}: ${literal(value)},`).join("\n")}
};
/** What every element has, and what those of SVG share with those of HTML. */
export const shared: Record<string, Interface> = {
${["Element", "SVGElement"].map((name) => `  ${name}: ${literal(attributes(name))},`).join("\n")}
};
/** Elements with no class of their own. */
export const plain = ${JSON.stringify(plain)};
`;
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== text) {
    console.error("runtime/dom/standard.ts is not what the standards say. Run: node tools/dom-standard.ts");
    process.exit(1);
  }
} else writeFileSync(file, text);
