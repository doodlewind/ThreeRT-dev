// Style sheets as objects (CSSOM): a sheet, its rules and their declarations. The rules are read as CSS Syntax Level 3
// says, from css-tree's tokens. (Its own parser takes a nested rule for one only when it begins with "&".)
//
// The HUD's view draws from the text of these sheets. A rule keeps the words it was written in until a script changes
// it, so nothing is lost on the way that is not known here.
/// <reference path="./css-tree.d.ts" />
import { tokenize, tokenTypes as T } from "css-tree/tokenizer";

const CLOSES: Record<number, [type: number, text: string]> = {
  [T.Function]: [T.RightParenthesis, ")"], [T.LeftParenthesis]: [T.RightParenthesis, ")"],
  [T.LeftSquareBracket]: [T.RightSquareBracket, "]"], [T.LeftCurlyBracket]: [T.RightCurlyBracket, "}"],
};
const blank = (type: number) => type === T.WhiteSpace || type === T.Comment || type === T.CDO || type === T.CDC;

/** The text with everything closed that is still open at its end, where a browser closes it. */
export function closed(css: string): string {
  const open: [number, string][] = [];
  let end = "";
  tokenize(css, (type, from, to) => {
    if (type === open[open.length - 1]?.[0]) open.pop();
    else if (CLOSES[type]) open.push(CLOSES[type]);
    if (to < css.length) return;
    const text = css.slice(from, to);
    if (type === T.String && !/^(["'])(?:\\[^]|[^\\])*\1$/.test(text)) end = text[0];
    else if (type === T.Comment && !/^\/\*[^]*\*\/$/.test(text)) end = "*/";
    else if (type === T.Url && !text.endsWith(")")) end = ")";
  });
  return css + end + open.reverse().map(([, text]) => text).join("");
}

interface Declared { name: string; value: string; important: boolean }
interface Written {
  /** The name of an at-rule. None: it is a style rule. */ at: string;
  prelude: string;
  /** What is in its braces, if it has them. */ body: string | null;
  source: string;
}

/** The rules of a sheet, or what is in the braces of a rule. Everything in the text is closed. */
function contents(css: string, inside: boolean) {
  const declarations: Declared[] = [], rules: Written[] = [];
  const types: number[] = [], starts: number[] = [];
  tokenize(css, (type, from) => { types.push(type); starts.push(from); });
  const count = types.length;
  starts.push(css.length);
  const text = (from: number, to: number) => css.slice(starts[from], starts[to]);
  /** Behind the token, or behind the end of what it opens. */
  function behind(i: number): number {
    const close = CLOSES[types[i++]]?.[0];
    if (close === undefined) return i;
    while (i < count && types[i] !== close) i = behind(i);
    return Math.min(i + 1, count);
  }
  /** The next of these, not looking into brackets. */
  function next(i: number, ...wanted: number[]) {
    while (i < count && !wanted.includes(types[i])) i = behind(i);
    return i;
  }
  function add(at: string, from: number, prelude: number, open: number) {
    const block = types[open] === T.LeftCurlyBracket, end = Math.min(block ? behind(open) : open, count);
    rules.push({ at, prelude: text(prelude, open).trim(), body: block ? text(open + 1, end - 1) : null, source: text(from, end) + (block ? "" : ";") });
    return block ? end : end + 1;
  }
  function declare(name: string, from: number, to: number) {
    const said: number[] = [];
    for (let i = from; i < to; i++) {
      if (types[i] === T.BadString || types[i] === T.BadUrl) return;
      if (types[i] !== T.Comment) said.push(i);
    }
    const word = (i: number | undefined) => i === undefined ? "" : text(i, i + 1).toLowerCase();
    const [last, mark] = said.filter((i) => types[i] !== T.WhiteSpace).reverse();
    const important = word(last) === "important" && word(mark) === "!";
    if (important) said.splice(said.indexOf(mark));
    const value = said.map((i) => text(i, i + 1)).join("").trim();
    if (value || name.startsWith("--")) declarations.push({ name, value, important });
  }
  for (let i = 0; i < count;) {
    if (blank(types[i]) || inside && types[i] === T.Semicolon) { i++; continue; }
    if (types[i] === T.AtKeyword) {
      i = add(text(i, i + 1).slice(1).toLowerCase(), i, i + 1, next(i + 1, T.Semicolon, T.LeftCurlyBracket));
      continue;
    }
    if (inside && types[i] === T.Ident) {
      let colon = i + 1;
      while (blank(types[colon])) colon++;
      if (types[colon] === T.Colon) {
        const name = text(i, i + 1), custom = name.startsWith("--");
        // (A brace says that this was the selector of a rule, as in `a:hover {`.)
        const end = custom ? next(colon + 1, T.Semicolon) : next(colon + 1, T.Semicolon, T.LeftCurlyBracket);
        if (types[end] !== T.LeftCurlyBracket) {
          declare(custom ? name : name.toLowerCase(), colon + 1, end);
          i = end + 1;
          continue;
        }
      }
    }
    const open = inside ? next(i, T.LeftCurlyBracket, T.Semicolon) : next(i, T.LeftCurlyBracket);
    if (types[open] !== T.LeftCurlyBracket) { i = open + 1; continue; }
    // (What is left over from a mistake before it makes the whole rule one.)
    const spoilt = types.slice(i, open).some((type) => type === T.Semicolon || type === T.RightCurlyBracket);
    if (spoilt) i = behind(open);
    else i = add("", i, i, open);
  }
  return { declarations, rules };
}

/** A selector or a condition the way browsers write it. */
function tidy(css: string) {
  let out = "", gap = false;
  const inside: string[] = [];
  tokenize(css, (type, from, to) => {
    let text = css.slice(from, to);
    const where = inside[inside.length - 1] ?? "", first = !out || out.endsWith("(");
    if (type === T.Comment) return;
    if (type === T.WhiteSpace) { gap = !first; return; }
    if (type === T.Comma || type === T.Colon && where === "(") { out += text; gap = true; return; }
    const compares = where === "(" && /^[<>=]$/.test(text);
    if (compares || type === T.Delim && /^[>+~]$/.test(text) && where !== "[" && !where.startsWith(":nth")) {
      out += !first && !(compares && /[<>]$/.test(out)) ? " " + text : text;
      gap = true;
      return;
    }
    if (type === T.RightParenthesis || type === T.RightSquareBracket) inside.pop();
    else if (gap) out += " ";
    gap = false;
    if (type === T.String && text[0] === "'" && !text.includes('"') || type === T.Ident && where === "[" && out.endsWith("=")) text = `"${text.replace(/^'|'$/g, "")}"`;
    if (CLOSES[type]) inside.push(type === T.Function && out.endsWith(":") ? ":" + text.toLowerCase() : text);
    out += text;
  });
  return out;
}

/** A value with its numbers the way browsers write them. */
function numbers(css: string, name: string) {
  if (name.startsWith("--") || !css.includes(".")) return css;
  let out = "";
  tokenize(css, (type, from, to) => {
    const text = css.slice(from, to);
    out += type === T.Number || type === T.Dimension || type === T.Percentage ? text.replace(/^([+-]?)\./, "$10.") : text;
  });
  return out;
}

const property = (key: string) => key === "cssFloat" ? "float" : key.replace(/^(?:webkit|moz|ms)(?=[A-Z])/, "-$&").replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
const named = (name: unknown) => String(name).startsWith("--") ? String(name) : String(name).toLowerCase();

/** The declarations of a rule. (An element's are linkedom's.) */
export class CSSStyleDeclaration {
  [name: string]: any;
  readonly parentRule: CSSRule;
  /** @internal */ readonly _list: Declared[];
  constructor(rule: CSSRule, declared: Declared[]) {
    this.parentRule = rule;
    this._list = declared;
    return new Proxy(this, {
      // (A custom property is had by `getPropertyValue` alone. By such a key, a script finds what it put there itself.)
      get: (own, key) => typeof key !== "string" || key in own || key.startsWith("--") ? Reflect.get(own, key) : /^\d+$/.test(key) ? own.item(+key) || undefined : own.getPropertyValue(property(key)),
      set(own, key, value) {
        if (key === "cssText") own.cssText = value;
        else if (typeof key !== "string" || key.startsWith("--")) Object.defineProperty(own, key, { value, writable: true, enumerable: true, configurable: true });
        else if (!(key in own)) own.setProperty(property(key), value);
        return true;
      },
    });
  }
  /** @internal */ get _names() { return [...new Set(this._list.map((d) => d.name))]; }
  // (Of several, the last. Those before it are for browsers that do not know its value.)
  private last(name: unknown) { return this._list.filter((d) => d.name === named(name)).pop(); }
  get length() { return this._names.length; }
  item(i: number) { return this._names[i] ?? ""; }
  [Symbol.iterator]() { return this._names[Symbol.iterator](); }
  getPropertyValue(name: string) { return numbers(this.last(name)?.value ?? "", named(name)); }
  getPropertyPriority(name: string) { return this.last(name)?.important ? "important" : ""; }
  setProperty(name: string, value: unknown, priority = "") {
    const text = String(value ?? "").trim();
    if (!text) { this.removeProperty(name); return; }
    if (!/^(?:important)?$/i.test(priority ?? "")) return;
    const { declarations: [one, ...more], rules } = contents(closed(`${named(name)}:${text}`), true);
    if (!one || one.important || more.length || rules.length) return;
    one.important = !!priority;
    const before = this.last(name);
    if (!before) this._list.push(one);
    else {
      this._list[this._list.indexOf(before)] = one;
      this.drop((d) => d.name === one.name && d !== one);
    }
    this.parentRule._touch();
  }
  removeProperty(name: string) {
    const value = this.getPropertyValue(name);
    if (this.drop((d) => d.name === named(name))) this.parentRule._touch();
    return value;
  }
  private drop(which: (d: Declared) => boolean) {
    const rest = this._list.filter((d) => !which(d)), found = rest.length < this._list.length;
    if (found) this._list.splice(0, Infinity, ...rest);
    return found;
  }
  get cssText() { return this._list.map((d) => `${d.name}: ${d.value}${d.important ? " !important" : ""};`).join(" "); }
  set cssText(text: string) {
    this._list.splice(0, Infinity, ...contents(closed(String(text)), true).declarations);
    this.parentRule._touch();
  }
}

export class CSSRuleList extends Array<CSSRule> {
  static get [Symbol.species]() { return Array; }
  item(i: number) { return this[i] ?? null; }
}

type Owner = CSSRule | CSSStyleSheet | null;

export class CSSRule {
  static readonly STYLE_RULE = 1; static readonly CHARSET_RULE = 2; static readonly IMPORT_RULE = 3; static readonly MEDIA_RULE = 4;
  static readonly FONT_FACE_RULE = 5; static readonly PAGE_RULE = 6; static readonly KEYFRAMES_RULE = 7; static readonly KEYFRAME_RULE = 8;
  static readonly NAMESPACE_RULE = 10; static readonly COUNTER_STYLE_RULE = 11; static readonly SUPPORTS_RULE = 12;
  /** @internal The words it was written in, while they still say what it is. */ _source?: string;
  /** @internal */ _at: string;
  /** @internal */ _prelude: string;
  /** @internal */ _owner: Owner;
  private body: string | null;
  private read?: { style: CSSStyleDeclaration; rules: CSSRuleList };

  constructor(written: Written, owner: Owner) {
    this._owner = owner;
    this._source = written.source;
    this._at = written.at;
    this._prelude = written.prelude;
    this.body = written.body;
  }
  get type() { return 0; }
  get parentRule(): CSSRule | null { return this._owner instanceof CSSRule ? this._owner : null; }
  get parentStyleSheet(): CSSStyleSheet | null { return this._owner instanceof CSSRule ? this._owner.parentStyleSheet : this._owner; }
  /** @internal What is in its braces, read when it is first asked for. */
  get _inside() {
    if (!this.read) {
      const { declarations, rules } = contents(this.body ?? "", true);
      this.read = { style: new CSSStyleDeclaration(this, declarations), rules: list(rules, this) };
    }
    return this.read;
  }
  get cssText() { return this.write(this._heading(), (rule) => rule.cssText); }
  set cssText(_: string) { /* a browser ignores it as well */ }
  /** @internal */ _heading() { return tidy(this._prelude); }
  /** @internal The rule for the HUD's view. */
  _text(): string { return this._source ?? this.write(this._prelude, (rule) => rule._text()); }
  private write(prelude: string, one: (rule: CSSRule) => string) {
    const head = this._at ? `@${this._at} ${prelude}`.trimEnd() : prelude;
    if (this.body === null) return head + ";";
    const { style, rules } = this._inside;
    if (!rules.length) return `${head} { ${style.cssText}${style.length ? " " : ""}}`;
    return `${head} {\n  ${[style.cssText, ...Array.from(rules, one)].filter(Boolean).join("\n  ")}\n}`;
  }
  /** @internal */ _touch() {
    this._source = undefined;
    this._owner?._touch();
  }
  /** @internal */ _rename(prelude: unknown) {
    const text = String(prelude).trim();
    const { rules } = contents(closed(text + "{}"), false);
    if (!text || rules.length !== 1 || rules[0].prelude !== text) return;
    this._prelude = text;
    this._touch();
  }
}

const styled = (kind: { prototype: object }) => Object.defineProperty(kind.prototype, "style", {
  configurable: true, enumerable: true,
  get(this: CSSRule) { return this._inside.style; },
  set(this: CSSRule, text: string) { this._inside.style.cssText = text; },
});

export class CSSGroupingRule extends CSSRule {
  get cssRules() { return this._inside.rules; }
  insertRule(rule: string, index = 0) { return insert(this, this.cssRules, rule, index, "CSSGroupingRule"); }
  deleteRule(index: number) { remove(this, this.cssRules, index, "CSSGroupingRule"); }
}
export class CSSStyleRule extends CSSGroupingRule {
  declare style: CSSStyleDeclaration;
  override get type() { return CSSRule.STYLE_RULE; }
  get selectorText() { return this._heading(); }
  set selectorText(text: string) { this._rename(text); }
}
export class CSSConditionRule extends CSSGroupingRule {
  get conditionText() { return this._heading(); }
}
export class CSSMediaRule extends CSSConditionRule {
  private list?: MediaList;
  override get type() { return CSSRule.MEDIA_RULE; }
  get media() { return this.list ??= new MediaList(() => this.conditionText, (text) => this._rename(text)); }
}
export class CSSSupportsRule extends CSSConditionRule { override get type() { return CSSRule.SUPPORTS_RULE; } }
export class CSSContainerRule extends CSSConditionRule {
  get containerName() { return /^(?!(?:not|style|scroll-state)\b)[^\s()]+(?=\s|$)/i.exec(this.conditionText)?.[0] ?? ""; }
  get containerQuery() { return this.conditionText.slice(this.containerName.length).trim(); }
}
export class CSSLayerBlockRule extends CSSGroupingRule { get name() { return this._heading(); } }
export class CSSLayerStatementRule extends CSSRule { get nameList() { return this._heading().split(", "); } }
export class CSSScopeRule extends CSSGroupingRule {}
export class CSSStartingStyleRule extends CSSGroupingRule {}
export class CSSImportRule extends CSSRule {
  override get type() { return CSSRule.IMPORT_RULE; }
  get href() { return addresses(this._prelude)[0]?.url ?? ""; }
  get media() { return new MediaList(() => this._heading().replace(/^(?:url\([^)]*\)|"[^"]*"|'[^']*')\s*(?:layer\b(?:\([^)]*\))?\s*)?/i, ""), () => {}); }
  /** The sheet it names is the view's alone. */ readonly styleSheet = null;
}
export class CSSFontFaceRule extends CSSRule {
  declare style: CSSStyleDeclaration;
  override get type() { return CSSRule.FONT_FACE_RULE; }
}
export class CSSPageRule extends CSSGroupingRule {
  declare style: CSSStyleDeclaration;
  override get type() { return CSSRule.PAGE_RULE; }
  get selectorText() { return this._heading(); }
  set selectorText(text: string) { this._rename(text); }
}
export class CSSPropertyRule extends CSSRule {
  get name() { return this._heading(); }
  get syntax() { return this._inside.style.getPropertyValue("syntax").slice(1, -1); }
  get inherits() { return this._inside.style.getPropertyValue("inherits") === "true"; }
  get initialValue() { return this._inside.style.getPropertyValue("initial-value") || null; }
}
const stops = (key: string) => tidy(key).replace(/\bfrom\b/gi, "0%").replace(/\bto\b/gi, "100%");
export class CSSKeyframeRule extends CSSRule {
  declare style: CSSStyleDeclaration;
  override get type() { return CSSRule.KEYFRAME_RULE; }
  /** @internal */ override _heading() { return stops(this._prelude); }
  get keyText() { return this._heading(); }
  set keyText(text: string) { this._rename(text); }
}
export class CSSKeyframesRule extends CSSRule {
  override get type() { return CSSRule.KEYFRAMES_RULE; }
  get name() { return this._heading().replace(/^(["'])(.*)\1$/, "$2"); }
  set name(text: string) { this._rename(text); }
  get cssRules() { return this._inside.rules; }
  get length() { return this.cssRules.length; }
  private at(key: string) {
    const wanted = stops(String(key));
    return this.cssRules.map((rule) => (rule as CSSKeyframeRule).keyText).lastIndexOf(wanted);
  }
  findRule(key: string) { return this.cssRules[this.at(key)] ?? null; }
  appendRule(rule: string) {
    try { insert(this, this.cssRules, rule, this.length, "CSSKeyframesRule"); } catch { /* it says nothing */ }
  }
  deleteRule(key: string) { if (this.findRule(key)) remove(this, this.cssRules, this.at(key), "CSSKeyframesRule"); }
}
for (const kind of [CSSStyleRule, CSSFontFaceRule, CSSPageRule, CSSKeyframeRule]) styled(kind);

type Kind = new (written: Written, owner: Owner) => CSSRule;
const KINDS: Record<string, Kind> = {
  media: CSSMediaRule, supports: CSSSupportsRule, container: CSSContainerRule, scope: CSSScopeRule, "starting-style": CSSStartingStyleRule,
  import: CSSImportRule, "font-face": CSSFontFaceRule, page: CSSPageRule, property: CSSPropertyRule,
  keyframes: CSSKeyframesRule, "-webkit-keyframes": CSSKeyframesRule,
};
function list(written: Written[], owner: Owner) {
  const rules = new CSSRuleList();
  for (const one of written) {
    if (one.at === "charset") continue;
    const kind = !one.at ? owner instanceof CSSKeyframesRule ? CSSKeyframeRule : CSSStyleRule
      : one.at === "layer" ? one.body === null ? CSSLayerStatementRule : CSSLayerBlockRule : KINDS[one.at] ?? CSSRule;
    rules.push(new kind(one, owner));
  }
  return rules;
}

function insert(owner: CSSRule | CSSStyleSheet, rules: CSSRuleList, text: string, index: number, on: string) {
  index = Number(index) >>> 0;
  if (index > rules.length)
    throw new DOMException(`Failed to execute 'insertRule' on '${on}': The index provided (${index}) is larger than the maximum index (${rules.length}).`, "IndexSizeError");
  const made = list(contents(closed(String(text)), false).rules, owner);
  if (made.length !== 1) throw new DOMException(`Failed to execute 'insertRule' on '${on}': Failed to parse the rule '${text}'.`, "SyntaxError");
  rules.splice(index, 0, made[0]);
  owner._touch();
  return index;
}
function remove(owner: CSSRule | CSSStyleSheet, rules: CSSRuleList, index: number, on: string) {
  index = Number(index) >>> 0;
  if (index >= rules.length)
    throw new DOMException(`Failed to execute 'deleteRule' on '${on}': The index provided (${index}) is larger than the maximum index (${rules.length - 1}).`, "IndexSizeError");
  rules[index]._owner = null;
  rules.splice(index, 1);
  owner._touch();
}

export class MediaList {
  private readonly get: () => string;
  private readonly put: (text: string) => void;
  constructor(get: () => string, put: (text: string) => void) {
    this.get = get;
    this.put = put;
  }
  get mediaText() { return this.get(); }
  set mediaText(text: string) { this.put(String(text)); }
  /** @internal */ get _list() { return this.mediaText.split(/,\s*(?![^(]*\))/).filter(Boolean); }
  get length() { return this._list.length; }
  item(i: number) { return this._list[i] ?? null; }
  [Symbol.iterator]() { return this._list[Symbol.iterator](); }
  appendMedium(medium: string) { this.mediaText = [...this._list.filter((m) => m !== medium), medium].join(", "); }
  deleteMedium(medium: string) { this.mediaText = this._list.filter((m) => m !== medium).join(", "); }
  toString() { return this.mediaText; }
}

export class CSSStyleSheet {
  readonly type = "text/css";
  readonly parentStyleSheet = null;
  readonly ownerRule = null;
  /** @internal Counts what a script did to it. */ _version = 0;
  private rules?: CSSRuleList;
  private text?: string;
  private off = false;
  private list?: MediaList;
  private said?: string;

  ownerNode: Element | null;
  readonly href: string | null;
  private readonly read: () => string | null;
  private readonly changed: () => void;
  /** `read` gives its text, or null where a page may not see it. */
  constructor(owner: Element | null = null, href: string | null = null, read: () => string | null = () => "", changed = () => {}) {
    this.ownerNode = owner;
    this.href = href;
    this.read = read;
    this.changed = changed;
  }
  get title() { return this.ownerNode?.getAttribute("title") || null; }
  get media() {
    return this.list ??= new MediaList(() => this._media ?? this.ownerNode?.getAttribute("media") ?? "", (text) => { this.said = text; this.changed(); });
  }
  /** @internal What a script set. */ get _media() { return this.said; }
  get disabled() { return this.off; }
  set disabled(value: boolean) {
    if (this.off === !!value) return;
    this.off = !!value;
    this.changed();
  }
  get cssRules() {
    if (this.rules) return this.rules;
    const css = this.read();
    if (css === null) throw new DOMException("Failed to read the 'cssRules' property from 'CSSStyleSheet': Cannot access rules", "SecurityError");
    return this.rules = list(contents(closed(css), false).rules, this);
  }
  insertRule(rule: string, index = 0) { return insert(this, this.cssRules, rule, index, "CSSStyleSheet"); }
  deleteRule(index: number) { remove(this, this.cssRules, index, "CSSStyleSheet"); }
  /** @internal */ _touch() {
    this._version++;
    this.text = undefined;
    this.changed();
  }
  /** @internal The sheet as it is after what a script did to it. */
  _text() { return this.text ??= this.cssRules.map((rule) => rule._text()).join("\n"); }
}

/** The addresses in a text of CSS, and where they stand. */
function addresses(css: string) {
  const found: { url: string; from: number; to: number }[] = [];
  let before = "";
  tokenize(css, (type, from, to) => {
    const text = css.slice(from, to);
    if (type === T.Url) found.push({ url: text.replace(/^url\(\s*|\s*\)$/gi, ""), from, to });
    else if (type === T.String && (!before || /^(?:url\(|@import)$/i.test(before))) found.push({ url: text.slice(1, -1), from, to });
    if (!blank(type)) before = text;
  });
  return found;
}

/** The text with its addresses as `from` has them, for a place that is somewhere else. */
export function moved(css: string, resolve: (url: string) => string) {
  let out = "", at = 0;
  for (const { url, from, to } of addresses(css)) {
    const text = `"${resolve(url).replace(/["\\\n]/g, (c) => "\\" + c.charCodeAt(0).toString(16) + " ")}"`;
    out += css.slice(at, from) + (css[from] === "u" || css[from] === "U" ? `url(${text})` : text);
    at = to;
  }
  return out + css.slice(at);
}
