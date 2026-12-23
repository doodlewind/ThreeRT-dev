// The `@font-face` rules of a style sheet, and what their descriptors say (CSS Fonts Level 4, section 11).

const COMMENT_OR_STRING = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?/g;
const STRING_OR_URL = /"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|url\(\s*[^"'\s)][^)]*\)/gi;
/** `css` with what is quoted, or an unquoted address, crossed out: the same length, for finding where things end. */
const outline = (css: string) => css.replace(STRING_OR_URL, (m) => "_".repeat(m.length));

const unescape = (s: string) => s.replace(/\\(?:([0-9a-f]{1,6})\s?|\n|([\s\S]))/gi, (_, hex, c) => hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : c ?? "");
export const unquote = (s: string) => {
  s = s.trim();
  return unescape(/^(["'])[\s\S]*\1$/.test(s) ? s.slice(1, -1) : s);
};

/** `s` cut at each `at` that is in no string, address or parentheses. */
function cut(s: string, at: string): string[] {
  const parts: string[] = [];
  const shape = outline(s);
  let depth = 0, from = 0;
  for (let i = 0; i < shape.length; i++) {
    const c = shape[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === at && depth <= 0) { parts.push(s.slice(from, i)); from = i + 1; }
  }
  parts.push(s.slice(from));
  return parts.map((p) => p.trim()).filter(Boolean);
}

export interface FontRules {
  /** the descriptors of each `@font-face`, by name */
  faces: Record<string, string>[];
  imports: string[];
  /** what is left of the sheet */
  rest: string;
}

/** The `@font-face` and `@import` rules of a style sheet, wherever they stand in it. */
export function fontRules(css: string): FontRules {
  css = css.replace(COMMENT_OR_STRING, (m) => m[0] === "/" ? " " : m);
  const shape = outline(css);
  const faces: Record<string, string>[] = [], imports: string[] = [];
  let rest = "", from = 0;
  for (const m of shape.matchAll(/@font-face\s*\{([^}]*)(?:\}|$)|@import\b([^;]*)(?:;|$)/gi)) {
    const end = m.index + m[0].length;
    rest += css.slice(from, m.index);
    from = end;
    if (m[2] !== undefined) {
      const at = /^\s*(?:url\(\s*("[^"]*"|'[^']*'|[^)]*)\s*\)|("[^"]*"|'[^']*'))/i.exec(css.slice(m.index + "@import".length, end));
      if (at) imports.push(unquote(at[1] ?? at[2]));
      continue;
    }
    const open = m.index + m[0].indexOf("{") + 1;
    const face: Record<string, string> = {};
    for (const line of cut(css.slice(open, open + m[1].length), ";")) {
      const colon = line.indexOf(":");
      if (colon > 0) face[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    if (face["font-family"] && face.src) faces.push(face);
  }
  return { faces, imports, rest: rest + css.slice(from) };
}

type Source = { local: string } | { url: string };
const FORMATS = /^(?:woff2?|truetype|opentype|collection)(?:-variations)?$/i;

/** The places a `src` descriptor names that a font can be had from, in order. None: it is not one. */
export function fontSources(src: string): Source[] {
  const found: Source[] = [];
  for (const part of cut(src, ",")) {
    const local = /^local\(([\s\S]*)\)$/i.exec(part);
    if (local) { found.push({ local: unquote(local[1]) }); continue; }
    const url = /^url\(\s*("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^)]*)\s*\)([\s\S]*)$/i.exec(part);
    if (!url) continue;
    const format = /format\(\s*["']?([^"')\s]+)/i.exec(url[2]);
    if (!format || FORMATS.test(format[1])) found.push({ url: unquote(url[1]) });
  }
  return found;
}

/** `unicode-range` as first and last code points; null when it is not one. Empty: every character. */
export function codeRanges(v: string): number[] | null {
  const out: number[] = [];
  for (const part of v.split(",")) {
    const m = /^\s*u\+([0-9a-f]{0,6})(\?{0,6})(?:-([0-9a-f]{1,6}))?\s*$/i.exec(part);
    if (!m || !(m[1] + m[2]) || (m[2] && m[3])) return null;
    const first = parseInt(m[1] + m[2].replace(/\?/g, "0"), 16);
    const last = m[3] ? parseInt(m[3], 16) : parseInt(m[1] + m[2].replace(/\?/g, "f"), 16);
    if (last < first || last > 0x10ffff) return null;
    out.push(first, last);
  }
  return out.length === 2 && out[0] === 0 && out[1] === 0x10ffff ? [] : out;
}

/** A descriptor of one value or two, as numbers from the smaller. */
function span(v: string, one: (s: string) => number): [number, number] | null {
  const n = v.trim().toLowerCase().split(/\s+/).map(one);
  if (!n.length || n.length > 2 || n.some((x) => !(x >= 0))) return null;
  return [Math.min(...n), Math.max(...n)];
}
const WIDTHS: Record<string, number> = {
  "ultra-condensed": 50, "extra-condensed": 62.5, condensed: 75, "semi-condensed": 87.5, normal: 100, auto: 100,
  "semi-expanded": 112.5, expanded: 125, "extra-expanded": 150, "ultra-expanded": 200,
};
export const weights = (v: string) => span(v, (s) => s === "normal" || s === "auto" ? 400 : s === "bold" ? 700 : +s);
export const widths = (v: string) => span(v, (s) => WIDTHS[s] ?? (s.endsWith("%") ? +s.slice(0, -1) : NaN));
