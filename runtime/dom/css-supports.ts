// `CSS.supports` (CSS Conditional Rules Level 4), from css-tree's grammar of every property. The view that draws the
// HUD is a browser of the day, and so is what is said to be there.
/// <reference path="./css-tree.d.ts" />
import { lexer, parse, walk, type CssNode } from "css-tree";
import { CSSStyleSheet, type CSSStyleRule } from "./css-rules.ts";

// What a selector may ask for: MDN's list, and what WebKit and Chromium have besides. With "()", it takes arguments.
const PSEUDO_CLASSES = new Set(`active active-view-transition active-view-transition-type() any-link autofill buffering checked current default
  defined dir() disabled empty enabled first-child first-of-type focus focus-visible focus-within fullscreen future has() host host() host-context()
  hover in-range indeterminate invalid is() lang() last-child last-of-type link modal muted not() nth-child() nth-last-child() nth-last-of-type()
  nth-of-type() only-child only-of-type open optional out-of-range past paused picture-in-picture placeholder-shown playing popover-open read-only
  read-write required root scope seeking stalled state() target target-current user-invalid user-valid valid visited volume-locked where()
  -webkit-any() -webkit-any-link -webkit-autofill -webkit-full-screen after before first-letter first-line`.split(/\s+/));
const PSEUDO_ELEMENTS = new Set(`after backdrop before checkmark cue cue() details-content file-selector-button first-letter first-line
  grammar-error highlight() marker part() picker() picker-icon placeholder scroll-marker scroll-marker-group selection slotted() spelling-error
  target-text view-transition view-transition-group() view-transition-image-pair() view-transition-new() view-transition-old()`.split(/\s+/));
/** What stands in the brackets of those css-tree does not know: names. */
const NAMES = /^\s*(?:\*|[a-z_-][\w-]*(?:[\s,]+[a-z_-][\w-]*)*)\s*$/i;
const AT_RULES = /^@(?:charset|container|counter-style|font-face|font-feature-values|font-palette-values|import|keyframes|layer|media|namespace|page|property|scope|starting-style|supports|view-transition|-webkit-keyframes)$/;
const FONT_FORMATS = /^(?:collection|opentype|truetype|woff2?)$/;
const FONT_TECHS = /^(?:features-(?:opentype|aat)|variations|palettes|incremental|color-(?:colrv[01]|svg|sbix|cbdt))$/;

function read(source: string, context: string): CssNode | undefined {
  try { return parse(source, { context, onParseError(error) { throw error; } }); } catch { return; }
}

function declaration(name: string, value: string): boolean {
  if (name.startsWith("--")) {
    // (Anything goes that ends where the declaration does.)
    const { cssRules: [rule] } = new CSSStyleSheet(null, null, () => `a{${name}:${value}}`);
    return name.length > 2 && (rule as CSSStyleRule).style.getPropertyValue(name) === value.trim();
  }
  if (/^-(?!webkit-)/.test(name) || !lexer.getProperty(name)) return false;
  const tree = read(value, "value");
  if (!tree || !value.trim()) return false;
  // (What stands in for a variable is only known later.)
  return /\b(?:var|env|attr)\(/i.test(value) && !/!/.test(value) || !lexer.matchProperty(name, tree).error;
}

function selector(source: string): boolean {
  const tree = read(source, "selectorList");
  if (!tree) return false;
  let known = true;
  // What `:has()` looks for may begin with how it stands to the element, and nothing else may.
  const relative = new Set<CssNode>();
  walk(tree, (node) => {
    if (node.type === "PseudoClassSelector" && node.name.toLowerCase() === "has")
      for (const list of node.children ?? []) for (const one of list.children ?? []) relative.add(one);
    if (node.type === "Selector") {
      const joins = [...node.children ?? []].map((part) => part.type === "Combinator");
      known &&= joins.length > 0 && (!joins[0] || relative.has(node)) && joins.every((join, i) => !join || joins[i + 1] === false);
    }
    else if (node.type === "Percentage") known = false;
    else if (node.type === "PseudoClassSelector" || node.type === "PseudoElementSelector") {
      const given = node.children && [...node.children], name = node.name.toLowerCase() + (given ? "()" : "");
      known &&= node.type === "PseudoClassSelector" ? PSEUDO_CLASSES.has(name) : name.startsWith("-webkit-") || PSEUDO_ELEMENTS.has(name);
      known &&= !given || given.length > 0 && given.every((one) => one.type !== "Raw" || NAMES.test(one.value));
    }
  });
  return known;
}

/** `text` cut where it has none of its brackets open, at spaces and behind closing ones. */
function words(text: string): string[] | undefined {
  const found: string[] = [];
  let depth = 0, word = "", quote = "";
  for (const c of text) {
    if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth < 0) return;
    if (!depth && !quote && /\s/.test(c)) { if (word) found.push(word); word = ""; } else word += c;
  }
  if (word) found.push(word);
  return depth || quote ? undefined : found;
}

/** Whether a condition holds. None: it is not one. */
function condition(text: string): boolean | undefined {
  const parts = words(text);
  if (!parts?.length) return;
  if (parts[0].toLowerCase() === "not") {
    const holds = parts.length === 2 ? term(parts[1]) : undefined;
    return holds === undefined ? undefined : !holds;
  }
  const joint = parts[1]?.toLowerCase();
  if (parts.length % 2 === 0 || parts.length > 1 && joint !== "and" && joint !== "or") return;
  if (parts.some((part, i) => i % 2 === 1 && part.toLowerCase() !== joint)) return;
  const held = parts.filter((_, i) => i % 2 === 0).map(term);
  if (held.includes(undefined)) return;
  return joint === "or" ? held.some(Boolean) : held.every(Boolean);
}
function term(part: string): boolean | undefined {
  const [, name, inside] = /^([\w-]*)\(([^]*)\)$/.exec(part) ?? [];
  if (inside === undefined) return;
  const said = inside.trim();
  switch (name.toLowerCase()) {
    case "": {
      const nested = condition(said);
      if (nested !== undefined) return nested;
      const [, property, value] = /^\s*([\w-]+)\s*:([^]*)$/.exec(said) ?? [];
      return property !== undefined && declaration(property.startsWith("--") ? property : property.toLowerCase(), value.replace(/!\s*important\s*$/i, ""));
    }
    case "selector": return selector(said);
    case "font-format": return FONT_FORMATS.test(said.toLowerCase());
    case "font-tech": return FONT_TECHS.test(said.toLowerCase());
    case "at-rule": return AT_RULES.test(said.toLowerCase());
    // (Something newer, which is allowed there and does not hold.)
    default: return false;
  }
}

export function supports(...said: string[]): boolean {
  const [first, value] = said.map(String);
  if (said.length > 1) return declaration(first.startsWith("--") ? first : first.toLowerCase(), value);
  return condition(first) ?? condition(`(${first})`) ?? false;
}
