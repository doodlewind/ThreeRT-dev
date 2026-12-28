// Canvas 2D over Skia (crates/canvas2d): CanvasRenderingContext2D, CanvasGradient,
// CanvasPattern, Path2D, ImageData, TextMetrics, ImageBitmap / createImageBitmap, OffscreenCanvas,
// plus the image loader and canvas.toDataURL used by the DOM (see shared/surfaces.ts).
//
// Drawing state lives natively; this side keeps a mirror for the getters (with Chrome's
// serializations) and forwards each call. Colors are parsed here (cached) and sent as numbers.
import { svgPath } from "./core/path-data.ts";
import { cloneable } from "./core/clone.ts";
import { installFonts, pageFonts } from "./fonts.ts";
import { surfaces, type CanvasHost, type ImageHost } from "./shared/surfaces.ts";

const g = globalThis as any;
let c2d: any;

function domError(message: string, name: string): Error {
  const D = g.DOMException;
  return D ? new D(message, name) : Object.assign(new Error(message), { name });
}

// ---------------------------------------------------------------------------------------- colors

type RGBA = { r: number; g: number; b: number; a: number; css: string };

const NAMED: Record<string, number> = {
  aliceblue: 0xf0f8ff, antiquewhite: 0xfaebd7, aqua: 0x00ffff, aquamarine: 0x7fffd4, azure: 0xf0ffff, beige: 0xf5f5dc, bisque: 0xffe4c4, black: 0x000000,
  blanchedalmond: 0xffebcd, blue: 0x0000ff, blueviolet: 0x8a2be2, brown: 0xa52a2a, burlywood: 0xdeb887, cadetblue: 0x5f9ea0, chartreuse: 0x7fff00,
  chocolate: 0xd2691e, coral: 0xff7f50, cornflowerblue: 0x6495ed, cornsilk: 0xfff8dc, crimson: 0xdc143c, cyan: 0x00ffff, darkblue: 0x00008b,
  darkcyan: 0x008b8b, darkgoldenrod: 0xb8860b, darkgray: 0xa9a9a9, darkgreen: 0x006400, darkgrey: 0xa9a9a9, darkkhaki: 0xbdb76b, darkmagenta: 0x8b008b,
  darkolivegreen: 0x556b2f, darkorange: 0xff8c00, darkorchid: 0x9932cc, darkred: 0x8b0000, darksalmon: 0xe9967a, darkseagreen: 0x8fbc8f,
  darkslateblue: 0x483d8b, darkslategray: 0x2f4f4f, darkslategrey: 0x2f4f4f, darkturquoise: 0x00ced1, darkviolet: 0x9400d3, deeppink: 0xff1493,
  deepskyblue: 0x00bfff, dimgray: 0x696969, dimgrey: 0x696969, dodgerblue: 0x1e90ff, firebrick: 0xb22222, floralwhite: 0xfffaf0, forestgreen: 0x228b22,
  fuchsia: 0xff00ff, gainsboro: 0xdcdcdc, ghostwhite: 0xf8f8ff, gold: 0xffd700, goldenrod: 0xdaa520, gray: 0x808080, green: 0x008000,
  greenyellow: 0xadff2f, grey: 0x808080, honeydew: 0xf0fff0, hotpink: 0xff69b4, indianred: 0xcd5c5c, indigo: 0x4b0082, ivory: 0xfffff0, khaki: 0xf0e68c,
  lavender: 0xe6e6fa, lavenderblush: 0xfff0f5, lawngreen: 0x7cfc00, lemonchiffon: 0xfffacd, lightblue: 0xadd8e6, lightcoral: 0xf08080,
  lightcyan: 0xe0ffff, lightgoldenrodyellow: 0xfafad2, lightgray: 0xd3d3d3, lightgreen: 0x90ee90, lightgrey: 0xd3d3d3, lightpink: 0xffb6c1,
  lightsalmon: 0xffa07a, lightseagreen: 0x20b2aa, lightskyblue: 0x87cefa, lightslategray: 0x778899, lightslategrey: 0x778899, lightsteelblue: 0xb0c4de,
  lightyellow: 0xffffe0, lime: 0x00ff00, limegreen: 0x32cd32, linen: 0xfaf0e6, magenta: 0xff00ff, maroon: 0x800000, mediumaquamarine: 0x66cdaa,
  mediumblue: 0x0000cd, mediumorchid: 0xba55d3, mediumpurple: 0x9370db, mediumseagreen: 0x3cb371, mediumslateblue: 0x7b68ee, mediumspringgreen: 0x00fa9a,
  mediumturquoise: 0x48d1cc, mediumvioletred: 0xc71585, midnightblue: 0x191970, mintcream: 0xf5fffa, mistyrose: 0xffe4e1, moccasin: 0xffe4b5,
  navajowhite: 0xffdead, navy: 0x000080, oldlace: 0xfdf5e6, olive: 0x808000, olivedrab: 0x6b8e23, orange: 0xffa500, orangered: 0xff4500, orchid: 0xda70d6,
  palegoldenrod: 0xeee8aa, palegreen: 0x98fb98, paleturquoise: 0xafeeee, palevioletred: 0xdb7093, papayawhip: 0xffefd5, peachpuff: 0xffdab9,
  peru: 0xcd853f, pink: 0xffc0cb, plum: 0xdda0dd, powderblue: 0xb0e0e6, purple: 0x800080, rebeccapurple: 0x663399, red: 0xff0000, rosybrown: 0xbc8f8f,
  royalblue: 0x4169e1, saddlebrown: 0x8b4513, salmon: 0xfa8072, sandybrown: 0xf4a460, seagreen: 0x2e8b57, seashell: 0xfff5ee, sienna: 0xa0522d,
  silver: 0xc0c0c0, skyblue: 0x87ceeb, slateblue: 0x6a5acd, slategray: 0x708090, slategrey: 0x708090, snow: 0xfffafa, springgreen: 0x00ff7f,
  steelblue: 0x4682b4, tan: 0xd2b48c, teal: 0x008080, thistle: 0xd8bfd8, tomato: 0xff6347, turquoise: 0x40e0d0, violet: 0xee82ee, wheat: 0xf5deb3,
  white: 0xffffff, whitesmoke: 0xf5f5f5, yellow: 0xffff00, yellowgreen: 0x9acd32,
};

const hex2 = (n: number) => n.toString(16).padStart(2, "0");

/** Chrome's canvas color serialization: `#rrggbb` when opaque, else `rgba(r, g, b, a)`. */
function serialize(r: number, g: number, b: number, a: number): string {
  if (a >= 1) return "#" + hex2(r) + hex2(g) + hex2(b);
  const a8 = Math.round(a * 255);
  let s = Math.round((a8 / 255) * 100) / 100;
  if (Math.round(s * 255) !== a8) s = Math.round((a8 / 255) * 1000) / 1000;
  return `rgba(${r}, ${g}, ${b}, ${s})`;
}

function make(r: number, g: number, b: number, a: number): RGBA {
  const cl = (v: number) => Math.min(255, Math.max(0, Math.round(v)));
  r = cl(r); g = cl(g); b = cl(b);
  a = Math.min(1, Math.max(0, a));
  return { r, g, b, a, css: serialize(r, g, b, a) };
}

function parseNumberOrPercent(t: string, scale: number): number | null {
  if (t === "none") return 0;
  if (t.endsWith("%")) { const v = parseFloat(t); return Number.isFinite(v) ? (v / 100) * scale : null; }
  const v = Number(t);
  return Number.isFinite(v) && t !== "" ? v : null;
}

function parseHue(t: string): number | null {
  if (t === "none") return 0;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i.exec(t);
  if (!m) return null;
  const v = parseFloat(m[1]);
  switch ((m[2] || "deg").toLowerCase()) {
    case "rad": return (v * 180) / Math.PI;
    case "grad": return v * 0.9;
    case "turn": return v * 360;
    default: return v;
  }
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h = ((h % 360) + 360) % 360; s = Math.min(1, Math.max(0, s)); l = Math.min(1, Math.max(0, l));
  const f = (n: number) => { const k = (n + h / 30) % 12; const a = s * Math.min(l, 1 - l); return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

function parseFunc(name: string, body: string): RGBA | null {
  // Accept "a, b, c[, d]" (legacy) and "a b c [/ d]" (modern).
  let parts: string[];
  let alpha: string | undefined;
  if (body.includes(",")) {
    parts = body.split(",").map((s) => s.trim());
    if (parts.length === 4) alpha = parts.pop();
    if (parts.length !== 3 || parts.some((p) => p === "" || p === "none")) return null;
  } else {
    const [main, al, extra] = body.split("/").map((s) => s.trim());
    if (extra !== undefined) return null;
    alpha = al;
    parts = main.split(/\s+/).filter(Boolean);
    if (parts.length !== 3) return null;
  }
  let a = 1;
  if (alpha !== undefined) { const v = parseNumberOrPercent(alpha, 1); if (v === null) return null; a = v; }
  if (name === "rgb" || name === "rgba") {
    const pct = parts.map((p) => p.endsWith("%"));
    if (body.includes(",") && pct.some((p) => p !== pct[0])) return null;
    const v = parts.map((p) => parseNumberOrPercent(p, 255));
    if (v.some((x) => x === null)) return null;
    return make(v[0]!, v[1]!, v[2]!, a);
  }
  if (name === "hsl" || name === "hsla") {
    const h = parseHue(parts[0]);
    const s = parseNumberOrPercent(parts[1], 100), l = parseNumberOrPercent(parts[2], 100);
    if (h === null || s === null || l === null) return null;
    if (body.includes(",") && (!parts[1].endsWith("%") || !parts[2].endsWith("%"))) return null;
    const [r, gg, b] = hslToRgb(h, s / 100, l / 100);
    return make(r, gg, b, a);
  }
  if (name === "hwb") {
    const h = parseHue(parts[0]);
    let w = parseNumberOrPercent(parts[1], 100), bl = parseNumberOrPercent(parts[2], 100);
    if (h === null || w === null || bl === null) return null;
    w /= 100; bl /= 100;
    if (w + bl >= 1) { const gray = (w / (w + bl)) * 255; return make(gray, gray, gray, a); }
    const [r, gg, b] = hslToRgb(h, 1, 0.5);
    const k = 1 - w - bl;
    return make(r * k + w * 255, gg * k + w * 255, b * k + w * 255, a);
  }
  return null;
}

const colorCache = new Map<string, RGBA | null>();

/** Parse a CSS color (named, hex, rgb[a](), hsl[a](), hwb(), transparent, currentcolor). */
export function parseColor(input: string): RGBA | null {
  let c = colorCache.get(input);
  if (c !== undefined) return c;
  c = parseColorUncached(input.trim().toLowerCase());
  if (colorCache.size > 4096) colorCache.clear();
  colorCache.set(input, c);
  return c;
}

function parseColorUncached(s: string): RGBA | null {
  if (s.startsWith("#")) {
    const h = s.slice(1);
    if (!/^[0-9a-f]+$/.test(h)) return null;
    const n = (i: number, len: number) => parseInt(len === 1 ? h[i] + h[i] : h.substr(i, 2), 16);
    if (h.length === 3 || h.length === 4) return make(n(0, 1), n(1, 1), n(2, 1), h.length === 4 ? n(3, 1) / 255 : 1);
    if (h.length === 6 || h.length === 8) return make(n(0, 2), n(2, 2), n(4, 2), h.length === 8 ? n(6, 2) / 255 : 1);
    return null;
  }
  if (s === "transparent") return make(0, 0, 0, 0);
  if (s === "currentcolor") return make(0, 0, 0, 1);
  const named = NAMED[s];
  if (named !== undefined) return make(named >> 16, (named >> 8) & 255, named & 255, 1);
  const m = /^([a-z]+)\((.*)\)$/s.exec(s);
  if (m) return parseFunc(m[1], m[2].trim());
  return null;
}

// --------------------------------------------------------------------------------- small classes

const registry = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>((id) => { try { c2d.release(id); } catch { /* page gone */ } }) : null;
const track = (obj: object, id: number) => { registry?.register(obj, id); };

export class CanvasGradient {
  /** @internal */ _id: number;
  /** @internal */ constructor(id: number) { this._id = id; track(this, id); }
  addColorStop(offset: number, color: string) {
    offset = Number(offset);
    if (!(offset >= 0 && offset <= 1)) throw domError("The provided value (" + offset + ") is outside the range (0.0, 1.0).", "IndexSizeError");
    const c = parseColor(String(color));
    if (!c) throw domError("The value provided ('" + color + "') could not be parsed as a color.", "SyntaxError");
    c2d.addColorStop(this._id, offset, c.r, c.g, c.b, c.a);
  }
}

export class CanvasPattern {
  /** @internal */ _id: number;
  /** @internal */ constructor(id: number) { this._id = id; track(this, id); }
  setTransform(m?: any) {
    const t = matrixFrom(m);
    if (t) c2d.patternTransform(this._id, ...t);
  }
}

export class ImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
  readonly colorSpace = "srgb";
  constructor(a: number | Uint8ClampedArray, b: number, c?: number | object, _settings?: object) {
    if (a instanceof Uint8ClampedArray) {
      const len = a.length;
      const w = b >>> 0;
      if (!len || len % 4 !== 0) throw domError("The input data length is not a multiple of 4.", "InvalidStateError");
      if (!w) throw domError("The source width is zero or not a number.", "IndexSizeError");
      const h = typeof c === "number" ? c >>> 0 : len / 4 / w;
      if (len / 4 / w !== Math.floor(len / 4 / w) || (typeof c === "number" && w * h * 4 !== len)) throw domError("The input data length is not equal to (4 * width * height).", "IndexSizeError");
      this.width = w; this.height = h; this.data = a;
    } else {
      const w = Number(a), h = Number(b);
      if (!Number.isFinite(w) || !Number.isFinite(h)) throw new TypeError("ImageData dimensions must be finite");
      const wi = Math.trunc(w), hi = Math.trunc(h);
      if (!wi || !hi) throw domError("The source " + (wi ? "height" : "width") + " is zero or not a number.", "IndexSizeError");
      this.width = Math.abs(wi); this.height = Math.abs(hi);
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
    }
  }
}

cloneable("ImageData", ImageData, ({ data, width }) => [data, width] as const, ([data, width]) => new ImageData(data, width));

export class TextMetrics {
  readonly width: number; readonly actualBoundingBoxLeft: number; readonly actualBoundingBoxRight: number;
  readonly fontBoundingBoxAscent: number; readonly fontBoundingBoxDescent: number;
  readonly actualBoundingBoxAscent: number; readonly actualBoundingBoxDescent: number;
  readonly emHeightAscent: number; readonly emHeightDescent: number;
  readonly hangingBaseline: number; readonly alphabeticBaseline: number; readonly ideographicBaseline: number;
  /** @internal */ constructor(v: number[]) {
    [this.width, this.actualBoundingBoxLeft, this.actualBoundingBoxRight, this.fontBoundingBoxAscent, this.fontBoundingBoxDescent,
      this.actualBoundingBoxAscent, this.actualBoundingBoxDescent, this.emHeightAscent, this.emHeightDescent,
      this.hangingBaseline, this.alphabeticBaseline, this.ideographicBaseline] = v;
  }
}

/** Minimal DOMMatrix (2D) for getTransform() / setTransform(matrix), unless the runtime has one. */
class DOMMatrix2D {
  a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
  constructor(init?: number[] | string) {
    if (Array.isArray(init) && init.length >= 6) [this.a, this.b, this.c, this.d, this.e, this.f] = init.map(Number);
  }
  get m11() { return this.a; } set m11(v) { this.a = v; }
  get m12() { return this.b; } set m12(v) { this.b = v; }
  get m21() { return this.c; } set m21(v) { this.c = v; }
  get m22() { return this.d; } set m22(v) { this.d = v; }
  get m41() { return this.e; } set m41(v) { this.e = v; }
  get m42() { return this.f; } set m42(v) { this.f = v; }
  get m13() { return 0; } get m14() { return 0; } get m23() { return 0; } get m24() { return 0; }
  get m31() { return 0; } get m32() { return 0; } get m33() { return 1; } get m34() { return 0; } get m43() { return 0; } get m44() { return 1; }
  get is2D() { return true; }
  get isIdentity() { return this.a === 1 && this.b === 0 && this.c === 0 && this.d === 1 && this.e === 0 && this.f === 0; }
  multiply(o: any) { const m = mul([this.a, this.b, this.c, this.d, this.e, this.f], [o.a, o.b, o.c, o.d, o.e, o.f]); return new DOMMatrix2D(m); }
  inverse() {
    const det = this.a * this.d - this.b * this.c;
    if (!det) return new DOMMatrix2D([NaN, NaN, NaN, NaN, NaN, NaN]);
    return new DOMMatrix2D([this.d / det, -this.b / det, -this.c / det, this.a / det, (this.c * this.f - this.d * this.e) / det, (this.b * this.e - this.a * this.f) / det]);
  }
  translate(x = 0, y = 0) { return this.multiply({ a: 1, b: 0, c: 0, d: 1, e: x, f: y }); }
  scale(sx = 1, sy = sx) { return this.multiply({ a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 }); }
  rotate(deg = 0) { const r = (deg * Math.PI) / 180; return this.multiply({ a: Math.cos(r), b: Math.sin(r), c: -Math.sin(r), d: Math.cos(r), e: 0, f: 0 }); }
  transformPoint(p: { x?: number; y?: number } = {}) { const x = p.x ?? 0, y = p.y ?? 0; return { x: this.a * x + this.c * y + this.e, y: this.b * x + this.d * y + this.f, z: 0, w: 1 }; }
  toFloat32Array() { return new Float32Array([this.a, this.b, 0, 0, this.c, this.d, 0, 0, 0, 0, 1, 0, this.e, this.f, 0, 1]); }
  toFloat64Array() { return new Float64Array([this.a, this.b, 0, 0, this.c, this.d, 0, 0, 0, 0, 1, 0, this.e, this.f, 0, 1]); }
  toString() { return `matrix(${this.a}, ${this.b}, ${this.c}, ${this.d}, ${this.e}, ${this.f})`; }
  static fromMatrix(o: any) { return new DOMMatrix2D([o?.a ?? o?.m11 ?? 1, o?.b ?? o?.m12 ?? 0, o?.c ?? o?.m21 ?? 0, o?.d ?? o?.m22 ?? 1, o?.e ?? o?.m41 ?? 0, o?.f ?? o?.m42 ?? 0]); }
}

type M = [number, number, number, number, number, number];
/** `m` then `n` (canvas: current × new). Returns current·n. */
function mul(m: number[], n: number[]): M {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}

function matrixFrom(o: any): M | null {
  if (o === undefined || o === null) return [1, 0, 0, 1, 0, 0];
  const v: M = [o.a ?? o.m11 ?? 1, o.b ?? o.m12 ?? 0, o.c ?? o.m21 ?? 0, o.d ?? o.m22 ?? 1, o.e ?? o.m41 ?? 0, o.f ?? o.m42 ?? 0].map(Number) as M;
  return v.every(Number.isFinite) ? v : null;
}

// ---------------------------------------------------------------------------------------- Path2D

/** Path methods shared by Path2D and the context (`_pid()` is the native path target). */
abstract class PathMethods {
  /** @internal */ abstract _pid(): number;
  closePath() { c2d.closePath(this._pid()); }
  moveTo(x: number, y: number) { c2d.moveTo(this._pid(), +x, +y); }
  lineTo(x: number, y: number) { c2d.lineTo(this._pid(), +x, +y); }
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number) { c2d.quadTo(this._pid(), +cpx, +cpy, +x, +y); }
  bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number) { c2d.bezierTo(this._pid(), +a, +b, +c, +d, +x, +y); }
  arcTo(x1: number, y1: number, x2: number, y2: number, r: number) {
    if (+r < 0) throw domError("The radius provided (" + r + ") is negative.", "IndexSizeError");
    c2d.arcTo(this._pid(), +x1, +y1, +x2, +y2, +r);
  }
  rect(x: number, y: number, w: number, h: number) { c2d.rect(this._pid(), +x, +y, +w, +h); }
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw = false) {
    if (+r < 0) throw domError("The radius provided (" + r + ") is negative.", "IndexSizeError");
    c2d.arc(this._pid(), +x, +y, +r, +a0, +a1, !!ccw);
  }
  ellipse(x: number, y: number, rx: number, ry: number, rot: number, a0: number, a1: number, ccw = false) {
    if (+rx < 0) throw domError("The major-axis radius provided (" + rx + ") is negative.", "IndexSizeError");
    if (+ry < 0) throw domError("The minor-axis radius provided (" + ry + ") is negative.", "IndexSizeError");
    c2d.ellipse(this._pid(), +x, +y, +rx, +ry, +rot, +a0, +a1, !!ccw);
  }
  roundRect(x: number, y: number, w: number, h: number, radii: any = 0) {
    x = +x; y = +y; w = +w; h = +h;
    if (![x, y, w, h].every(Number.isFinite)) return;
    const list: any[] = typeof radii === "object" && radii !== null && typeof radii[Symbol.iterator] === "function" ? [...radii] : [radii];
    if (list.length < 1 || list.length > 4) throw new RangeError(`Failed to execute 'roundRect': ${list.length} radii provided. Between one and four radii are necessary.`);
    const pts = list.map((r) => {
      if (typeof r === "object" && r !== null) {
        const rx = +(r.x ?? 0), ry = +(r.y ?? 0);
        if (!Number.isFinite(rx) || !Number.isFinite(ry)) return null;
        if (rx < 0 || ry < 0) throw new RangeError("Failed to execute 'roundRect': Radius value " + (rx < 0 ? rx : ry) + " is negative.");
        return [rx, ry];
      }
      const v = +r;
      if (!Number.isFinite(v)) return null;
      if (v < 0) throw new RangeError("Failed to execute 'roundRect': Radius value " + v + " is negative.");
      return [v, v];
    });
    if (pts.some((p) => p === null)) return;
    const p = pts as number[][];
    let tl: number[], tr: number[], br: number[], bl: number[];
    if (p.length === 4) [tl, tr, br, bl] = p;
    else if (p.length === 3) { tl = p[0]; tr = bl = p[1]; br = p[2]; }
    else if (p.length === 2) { tl = br = p[0]; tr = bl = p[1]; }
    else tl = tr = br = bl = p[0];
    tl = [...tl]; tr = [...tr]; br = [...br]; bl = [...bl];
    if (w < 0) { x += w; w = -w; [tl, tr] = [tr, tl]; [bl, br] = [br, bl]; }
    if (h < 0) { y += h; h = -h; [tl, bl] = [bl, tl]; [tr, br] = [br, tr]; }
    const top = tl[0] + tr[0], right = tr[1] + br[1], bottom = br[0] + bl[0], left = tl[1] + bl[1];
    const scale = Math.min(w / top, h / right, w / bottom, h / left);
    if (scale < 1) for (const c of [tl, tr, br, bl]) { c[0] *= scale; c[1] *= scale; }
    c2d.roundRect(this._pid(), x, y, w, h, tl[0], tl[1], tr[0], tr[1], br[0], br[1], bl[0], bl[1]);
  }
}

export class Path2D extends PathMethods {
  /** @internal */ _id: number;
  constructor(path?: Path2D | string) {
    super();
    if (path instanceof Path2D) this._id = c2d.copyPath(path._id);
    else {
      this._id = c2d.newPath();
      if (typeof path === "string") svgPath(c2d, this._id, path);
    }
    track(this, this._id);
  }
  /** @internal */ _pid() { return this._id; }
  addPath(path: Path2D, transform?: any) {
    if (!(path instanceof Path2D)) throw new TypeError("Failed to execute 'addPath' on 'Path2D': parameter 1 is not of type 'Path2D'.");
    const m = matrixFrom(transform) ?? [1, 0, 0, 1, 0, 0];
    c2d.addPath(this._id, path._id, ...m);
  }
}

// --------------------------------------------------------------------------------- image sources

export class ImageBitmap {
  /** @internal */ _imageId: number;
  width: number;
  height: number;
  /** @internal */ constructor(id: number, w: number, h: number) { this._imageId = id; this.width = w; this.height = h; track(this, id); }
  close() { if (this._imageId) { c2d.release(this._imageId); registry?.unregister?.(this); this._imageId = 0; this.width = this.height = 0; } }
}

type Source = { id: number; width: number; height: number; temp?: boolean };

/** Resolve a drawImage / createPattern / createImageBitmap source. `null`: nothing to draw yet. */
function sourceOf(image: any, what: string): Source | null {
  if (!image || typeof image !== "object") throw new TypeError(`Failed to execute '${what}': The provided value is not of type '(HTMLImageElement or HTMLCanvasElement or ImageBitmap or OffscreenCanvas)'.`);
  if (image instanceof ImageBitmap) {
    if (!image._imageId) throw domError("The image source is detached", "InvalidStateError");
    return { id: image._imageId, width: image.width, height: image.height };
  }
  if ("_context" in image || image instanceof OffscreenCanvas) {
    const w = image.width >>> 0, h = image.height >>> 0;
    if (!w || !h) throw domError("The image argument is a canvas element with a width or height of 0.", "InvalidStateError");
    const ctx = image._context;
    if (ctx instanceof CanvasRenderingContext2D) { ctx._flushRects(); return { id: ctx._id, width: w, height: h }; }
    if (ctx && typeof ctx._readPixelsForExport === "function") {
      const px = ctx._readPixelsForExport();
      if (!px) return null;
      const id = c2d.imageFromPixels(px.width, px.height, px.data);
      return id ? { id, width: px.width, height: px.height, temp: true } : null;
    }
    return null; // blank canvas: transparent, nothing to draw
  }
  if ("_imageId" in image) {
    if (image._imageId) return { id: image._imageId, width: image.naturalWidth, height: image.naturalHeight };
    // (With an empty address an image is not broken, it has nothing to show.)
    if (image.complete && (image.getAttribute ? image.getAttribute("src") : image.src)) throw domError("The HTMLImageElement provided is in the 'broken' state.", "InvalidStateError");
    return null;
  }
  if (image instanceof ImageData) {
    const id = c2d.imageFromPixels(image.width, image.height, image.data);
    return id ? { id, width: image.width, height: image.height, temp: true } : null;
  }
  return null; // video frames etc. are not supported
}

// ------------------------------------------------------------------------------------- context

const ALIGN = ["start", "end", "left", "right", "center"];
const BASELINE = ["alphabetic", "top", "hanging", "middle", "ideographic", "bottom"];
const CAPS = ["butt", "round", "square"];
const JOINS = ["miter", "round", "bevel"];
const QUALITY = ["low", "medium", "high"];

interface State {
  m: M;
  fill: string | CanvasGradient | CanvasPattern;
  stroke: string | CanvasGradient | CanvasPattern;
  alpha: number; composite: string;
  lineWidth: number; cap: number; join: number; miter: number; dash: number[]; dashOffset: number;
  shadowX: number; shadowY: number; shadowBlur: number; shadowColor: string;
  smoothing: boolean; quality: number;
  font: string; lang: string; align: number; baseline: number; direction: string;
  letterSpacing: string; wordSpacing: string; letterPx: number; wordPx: number; kerning: string;
  fontStretch: string; fontVariantCaps: string; textRendering: string; filter: string;
  /** The language the native font was chosen for. */
  chosenFor: string;
}

const initialState = (): State => ({
  m: [1, 0, 0, 1, 0, 0], fill: "#000000", stroke: "#000000", alpha: 1, composite: "source-over",
  lineWidth: 1, cap: 0, join: 0, miter: 10, dash: [], dashOffset: 0,
  shadowX: 0, shadowY: 0, shadowBlur: 0, shadowColor: "rgba(0, 0, 0, 0)",
  smoothing: true, quality: 0,
  font: "10px sans-serif", lang: "inherit", align: 0, baseline: 0, direction: "ltr",
  letterSpacing: "0px", wordSpacing: "0px", letterPx: 0, wordPx: 0, kerning: "auto",
  fontStretch: "normal", fontVariantCaps: "normal", textRendering: "auto", filter: "none",
  chosenFor: "",
});

function parseLength(v: string, fontPx: number): number | null {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|em|rem|pt|pc|in|cm|mm|q|ex|ch)?\s*$/i.exec(v);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const u = (m[2] || "").toLowerCase();
  if (!u) return n === 0 ? 0 : null;
  const k: Record<string, number> = { px: 1, em: fontPx, rem: 16, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, ex: fontPx / 2, ch: fontPx / 2 };
  return n * k[u];
}

export class CanvasRenderingContext2D extends PathMethods {
  /** @internal */ _id: number;
  /** @internal */ _canvas: CanvasHost;
  /** @internal */ _s: State = initialState();
  /** @internal */ _stack: State[] = [];
  /** @internal */ _attrs: any;
  /** @internal */ _fontPx = 10;
  /** @internal */ _rects: number[] = [];
  /** @internal */ _intRects = true;
  /** @internal */ _blank = true;
  /** @internal */ _clipped = false;
  /** @internal */ _hudHalfSize = false;

  /** @internal */ constructor(canvas: CanvasHost, attrs?: any) {
    super();
    this._canvas = canvas;
    this._attrs = { alpha: attrs?.alpha !== false, colorSpace: "srgb", desynchronized: false, willReadFrequently: !!attrs?.willReadFrequently };
    this._hudHalfSize = canvas._hudHalfSize === true;
    const shift = this._hudHalfSize ? 1 : 0;
    this._id = c2d.create(canvas.width >>> shift, canvas.height >>> shift);
    if (this._hudHalfSize) this._setM(this._s.m);
    track(this, this._id);
  }

  /** The native bitmap id (shared with images; WebGL uploads and the UI read it). */
  get _surfaceId() { this._flushRects(); return this._id; }
  /** @internal */ _pid() { this._flushRects(); return this._id; }
  /** @internal canvas.width/height changed: reallocate, clear, reset state (as browsers do). */
  _resize(w: number, h: number) {
    this._rects.length = 0;
    this._intRects = true;
    this._blank = true;
    this._clipped = false;
    // A resized widget may now be an ordinary canvas. Revert to 1:1.
    this._hudHalfSize = false;
    c2d.resize(this._id, w >>> 0, h >>> 0);
    this._s = initialState();
    this._stack = [];
    this._fontPx = 10;
    this._canvas._setSurface("2d", this._id);
  }

  /** @internal */ _flushRects() {
    const r = this._rects;
    if (!r.length) return;
    const intOnly = this._intRects;
    const wasBlank = this._blank;
    this._rects = [];
    this._intRects = true;
    this._blank = false;
    if (r.length === 4) {
      c2d.fillRect(this._id, r[0], r[1], r[2], r[3]);
      return;
    }
    const m = this._s.m;
    const W = this._canvas.width >>> 0, H = this._canvas.height >>> 0;
    if (wasBlank && intOnly && !this._clipped && !this._hudHalfSize && r.length >= 16 && W > 0 && H > 0 && W * H <= 2073600 &&
        m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0 &&
        typeof this._s.fill === "string") {
      const col = parseColor(this._s.fill);
      if (col && col.a >= 1) {
        const bytes = new Uint8ClampedArray(W * H * 4);
        const u32 = new Uint32Array(bytes.buffer);
        const packed = ((255 << 24) | (col.b << 16) | (col.g << 8) | col.r) >>> 0;
        for (let i = 0; i < r.length; i += 4) {
          const x0 = Math.max(0, r[i] | 0), y0 = Math.max(0, r[i + 1] | 0);
          const x1 = Math.min(W, (r[i] + r[i + 2]) | 0), y1 = Math.min(H, (r[i + 1] + r[i + 3]) | 0);
          if (x0 >= x1 || y0 >= y1) continue;
          for (let y = y0; y < y1; y++) u32.fill(packed, y * W + x0, y * W + x1);
        }
        c2d.putImageData(this._id, bytes, W, H, 0, 0, 0, 0, W, H);
        return;
      }
    }
    const p = new Path2D();
    for (let i = 0; i < r.length; i += 4) c2d.rect(p._id, r[i], r[i + 1], r[i + 2], r[i + 3]);
    try { c2d.fill(this._id, p._id, false); } finally { c2d.release(p._id); }
  }

  get canvas() { return this._canvas as any; }
  getContextAttributes() { return { ...this._attrs }; }
  isContextLost() { return false; }

  // ---- state
  save() { this._flushRects(); this._stack.push({ ...this._s, dash: this._s.dash.slice(), clipped: this._clipped } as any); c2d.save(this._id); }
  restore() {
    this._flushRects();
    const s = this._stack.pop() as any;
    if (!s) return;
    this._clipped = !!s.clipped;
    delete s.clipped;
    this._s = s;
    c2d.restore(this._id);
    this._fontPx = 0;
  }
  reset() {
    this._rects.length = 0; this._intRects = true; this._blank = true; this._clipped = false;
    c2d.reset(this._id); this._s = initialState(); this._stack = []; this._fontPx = 10;
    if (this._hudHalfSize) this._setM(this._s.m);
  }

  // ---- transforms
  /** @internal */ _setM(m: M) {
    if (!m.every(Number.isFinite)) return;
    this._flushRects(); this._s.m = m;
    // The guest retains its original coordinates, transform and hit areas.
    // Only the display bitmap is sampled at the HUD's transmission size.
    if (this._hudHalfSize) c2d.setTransform(this._id, m[0]/2, m[1]/2, m[2]/2, m[3]/2, m[4]/2, m[5]/2);
    else c2d.setTransform(this._id, ...m);
  }
  scale(x: number, y: number) { this._setM(mul(this._s.m, [+x, 0, 0, +y, 0, 0])); }
  rotate(a: number) { a = +a; if (!Number.isFinite(a)) return; const c = Math.cos(a), s = Math.sin(a); this._setM(mul(this._s.m, [c, s, -s, c, 0, 0])); }
  translate(x: number, y: number) { this._setM(mul(this._s.m, [1, 0, 0, 1, +x, +y])); }
  transform(a: number, b: number, c: number, d: number, e: number, f: number) { this._setM(mul(this._s.m, [+a, +b, +c, +d, +e, +f])); }
  setTransform(a?: any, b?: number, c?: number, d?: number, e?: number, f?: number) {
    if (arguments.length >= 6) this._setM([+a, +b!, +c!, +d!, +e!, +f!]);
    else { const m = matrixFrom(a); if (m) this._setM(m); }
  }
  resetTransform() { this._setM([1, 0, 0, 1, 0, 0]); }
  getTransform() { const DM = g.DOMMatrix ?? DOMMatrix2D; const m = new DM(); [m.a, m.b, m.c, m.d, m.e, m.f] = this._s.m; return m; }

  // ---- compositing
  get globalAlpha() { return this._s.alpha; }
  set globalAlpha(v: number) { v = +v; if (v >= 0 && v <= 1 && v !== this._s.alpha) { this._flushRects(); this._s.alpha = v; c2d.setAlpha(this._id, v); } }
  get globalCompositeOperation() { return this._s.composite; }
  set globalCompositeOperation(v: string) { v = String(v); if (v !== this._s.composite) { this._flushRects(); if (c2d.setComposite(this._id, v)) this._s.composite = v; } }
  get imageSmoothingEnabled() { return this._s.smoothing; }
  set imageSmoothingEnabled(v: boolean) { this._s.smoothing = !!v; c2d.setSmoothing(this._id, this._s.smoothing, this._s.quality); }
  get imageSmoothingQuality() { return QUALITY[this._s.quality]; }
  set imageSmoothingQuality(v: string) { const i = QUALITY.indexOf(String(v)); if (i >= 0) { this._s.quality = i; c2d.setSmoothing(this._id, this._s.smoothing, i); } }
  get filter() { return this._s.filter; }
  set filter(v: string) { v = String(v); if (v !== this._s.filter) { this._flushRects(); if (c2d.setFilter(this._id, v)) this._s.filter = v; } }

  // ---- paint
  get fillStyle() { return this._s.fill; }
  set fillStyle(v: any) { this._paint(v, false); }
  get strokeStyle() { return this._s.stroke; }
  set strokeStyle(v: any) { this._paint(v, true); }
  /** @internal */ _paint(v: any, stroke: boolean) {
    if (!stroke) this._flushRects();
    if (v instanceof CanvasGradient || v instanceof CanvasPattern) {
      if (stroke) this._s.stroke = v; else this._s.fill = v;
      (stroke ? c2d.setStrokePaint : c2d.setFillPaint)(this._id, v._id);
      return;
    }
    const c = parseColor(String(v));
    if (!c) return;
    if ((stroke ? this._s.stroke : this._s.fill) === c.css) return;
    if (stroke) this._s.stroke = c.css; else this._s.fill = c.css;
    (stroke ? c2d.setStrokeColor : c2d.setFillColor)(this._id, c.r, c.g, c.b, c.a);
  }
  createLinearGradient(x0: number, y0: number, x1: number, y1: number) {
    const v = [+x0, +y0, +x1, +y1];
    if (!v.every(Number.isFinite)) throw new TypeError("Failed to execute 'createLinearGradient': The provided double value is non-finite.");
    return new CanvasGradient(c2d.linearGradient(...v));
  }
  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) {
    const v = [+x0, +y0, +r0, +x1, +y1, +r1];
    if (!v.every(Number.isFinite)) throw new TypeError("Failed to execute 'createRadialGradient': The provided double value is non-finite.");
    if (r0 < 0 || r1 < 0) throw domError(`The ${r0 < 0 ? "r0" : "r1"} provided is less than 0.`, "IndexSizeError");
    return new CanvasGradient(c2d.radialGradient(...v));
  }
  createConicGradient(angle: number, x: number, y: number) {
    const v = [+angle, +x, +y];
    if (!v.every(Number.isFinite)) throw new TypeError("Failed to execute 'createConicGradient': The provided double value is non-finite.");
    return new CanvasGradient(c2d.conicGradient(...v));
  }
  createPattern(image: any, repetition: string | null) {
    const rep = repetition === null || repetition === "" ? "repeat" : String(repetition);
    const r = ["repeat", "repeat-x", "repeat-y", "no-repeat"].indexOf(rep);
    if (r < 0) throw domError(`The provided type ('${rep}') is not one of 'repeat', 'no-repeat', 'repeat-x', or 'repeat-y'.`, "SyntaxError");
    const src = sourceOf(image, "createPattern");
    if (!src) return null;
    const id = c2d.pattern(src.id, r);
    if (src.temp) c2d.release(src.id);
    return id ? new CanvasPattern(id) : null;
  }

  // ---- lines
  get lineWidth() { return this._s.lineWidth; }
  set lineWidth(v: number) { v = +v; if (v > 0 && Number.isFinite(v)) { this._s.lineWidth = v; this._line(); } }
  get lineCap() { return CAPS[this._s.cap]; }
  set lineCap(v: string) { const i = CAPS.indexOf(String(v)); if (i >= 0) { this._s.cap = i; this._line(); } }
  get lineJoin() { return JOINS[this._s.join]; }
  set lineJoin(v: string) { const i = JOINS.indexOf(String(v)); if (i >= 0) { this._s.join = i; this._line(); } }
  get miterLimit() { return this._s.miter; }
  set miterLimit(v: number) { v = +v; if (v > 0 && Number.isFinite(v)) { this._s.miter = v; this._line(); } }
  /** @internal */ _line() { const s = this._s; c2d.setLine(this._id, s.lineWidth, s.cap, s.join, s.miter); }
  setLineDash(segments: number[]) {
    const v = Array.from(segments ?? [], Number);
    if (v.some((x) => !Number.isFinite(x) || x < 0)) return;
    this._s.dash = v.length % 2 ? v.concat(v) : v;
    c2d.setLineDash(this._id, this._s.dashOffset, this._s.dash);
  }
  getLineDash() { return this._s.dash.slice(); }
  get lineDashOffset() { return this._s.dashOffset; }
  set lineDashOffset(v: number) { v = +v; if (Number.isFinite(v)) { this._s.dashOffset = v; c2d.setLineDash(this._id, v, this._s.dash); } }

  // ---- shadows
  get shadowOffsetX() { return this._s.shadowX; }
  set shadowOffsetX(v: number) { v = +v; if (Number.isFinite(v)) { this._s.shadowX = v; this._shadow(); } }
  get shadowOffsetY() { return this._s.shadowY; }
  set shadowOffsetY(v: number) { v = +v; if (Number.isFinite(v)) { this._s.shadowY = v; this._shadow(); } }
  get shadowBlur() { return this._s.shadowBlur; }
  set shadowBlur(v: number) { v = +v; if (Number.isFinite(v) && v >= 0) { this._s.shadowBlur = v; this._shadow(); } }
  get shadowColor() { return this._s.shadowColor; }
  set shadowColor(v: string) { const c = parseColor(String(v)); if (c) { this._s.shadowColor = c.css; this._shadow(); } }
  /** @internal */ _shadow() {
    this._flushRects();
    const s = this._s, c = parseColor(s.shadowColor)!;
    c2d.setShadow(this._id, s.shadowX, s.shadowY, s.shadowBlur, c.r, c.g, c.b, c.a);
  }

  // ---- rects
  clearRect(x: number, y: number, w: number, h: number) {
    x = +x; y = +y; w = +w; h = +h;
    const m = this._s.m;
    const full = !this._clipped && m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0 &&
      x <= 0 && y <= 0 && x + w >= (this._canvas.width >>> 0) && y + h >= (this._canvas.height >>> 0);
    if (full) {
      this._rects.length = 0;
      this._intRects = true;
      if (!this._blank) {
        c2d.clearRect(this._id, x, y, w, h);
        this._blank = true;
      }
      return;
    }
    this._flushRects();
    this._blank = false;
    c2d.clearRect(this._id, x, y, w, h);
  }
  fillRect(x: number, y: number, w: number, h: number) {
    x = +x; y = +y; w = +w; h = +h;
    if (!Number.isFinite(x + y + w + h) || !w || !h) return;
    const s = this._s;
    if (typeof s.fill === "string" && s.alpha === 1 && s.composite === "source-over" && s.shadowBlur === 0 && s.shadowX === 0 && s.shadowY === 0 && s.filter === "none" && !s.fill.startsWith("rgba(")) {
      if (w < 0) { x += w; w = -w; }
      if (h < 0) { y += h; h = -h; }
      if (this._intRects && ((x | 0) !== x || (y | 0) !== y || (w | 0) !== w || (h | 0) !== h)) this._intRects = false;
      this._rects.push(x, y, w, h);
      return;
    }
    this._flushRects();
    this._blank = false;
    c2d.fillRect(this._id, x, y, w, h);
  }
  strokeRect(x: number, y: number, w: number, h: number) { this._flushRects(); this._blank = false; c2d.strokeRect(this._id, +x, +y, +w, +h); }

  // ---- paths
  beginPath() { c2d.beginPath(this._id); }
  fill(a?: any, b?: any) {
    this._flushRects(); this._blank = false;
    const [p, rule] = a instanceof Path2D ? [a._id, b] : [0, a];
    c2d.fill(this._id, p, rule === "evenodd");
  }
  stroke(path?: Path2D) { this._flushRects(); this._blank = false; c2d.stroke(this._id, path instanceof Path2D ? path._id : 0); }
  clip(a?: any, b?: any) {
    this._flushRects(); this._clipped = true;
    const [p, rule] = a instanceof Path2D ? [a._id, b] : [0, a];
    c2d.clip(this._id, p, rule === "evenodd");
  }
  isPointInPath(a: any, b: any, c?: any, d?: any) {
    if (a instanceof Path2D) return c2d.isPointInPath(this._id, a._id, +b, +c, d === "evenodd");
    return c2d.isPointInPath(this._id, 0, +a, +b, c === "evenodd");
  }
  isPointInStroke(a: any, b: any, c?: any) {
    if (a instanceof Path2D) return c2d.isPointInStroke(this._id, a._id, +b, +c);
    return c2d.isPointInStroke(this._id, 0, +a, +b);
  }
  drawFocusIfNeeded() {}
  scrollPathIntoView() {}

  // ---- text
  get font() { return this._s.font; }
  set font(v: string) {
    const lang = this._language(), css = c2d.setFont(this._id, String(v), lang);
    if (css !== null) { this._s.font = css; this._s.chosenFor = lang; this._fontPx = 0; }
  }
  get lang() { return this._s.lang; }
  set lang(v: string) { this._s.lang = String(v); }
  /** @internal The language of the text, which fonts are chosen by: an element's own or its parents', else the page's. */
  _language(): string {
    if (this._s.lang !== "inherit") return this._s.lang;
    const root = g.document?.documentElement;
    let node: any = this._canvas;
    if (typeof node.getAttribute !== "function") node = root;
    for (; node; node = node.parentNode) {
      const lang = node.getAttribute ? node.getAttribute("lang") : node.lang;
      if (typeof lang === "string") return lang;
    }
    return "";
  }
  /** @internal Text is in the language its canvas has when it is drawn or measured, not when its font was set. */
  _prepareText() {
    const lang = this._language();
    if (lang === this._s.chosenFor) return;
    c2d.setFont(this._id, this._s.font, lang);
    this._s.chosenFor = lang;
  }
  /** @internal */ _fontSize() {
    if (!this._fontPx) { const m = /(\d*\.?\d+(?:e[+-]?\d+)?)px/.exec(this._s.font); this._fontPx = m ? parseFloat(m[1]) : 10; }
    return this._fontPx;
  }
  get textAlign() { return ALIGN[this._s.align]; }
  set textAlign(v: string) { const i = ALIGN.indexOf(String(v)); if (i >= 0) { this._s.align = i; this._text(); } }
  get textBaseline() { return BASELINE[this._s.baseline]; }
  set textBaseline(v: string) { const i = BASELINE.indexOf(String(v)); if (i >= 0) { this._s.baseline = i; this._text(); } }
  get direction() { return this._s.direction; }
  set direction(v: string) { v = String(v); if (v === "ltr" || v === "rtl" || v === "inherit") { this._s.direction = v; this._text(); } }
  get letterSpacing() { return this._s.letterSpacing; }
  set letterSpacing(v: string) { const px = parseLength(String(v), this._fontSize()); if (px !== null) { this._s.letterSpacing = String(v).trim(); this._s.letterPx = px; this._text(); } }
  get wordSpacing() { return this._s.wordSpacing; }
  set wordSpacing(v: string) { const px = parseLength(String(v), this._fontSize()); if (px !== null) { this._s.wordSpacing = String(v).trim(); this._s.wordPx = px; this._text(); } }
  get fontKerning() { return this._s.kerning; }
  set fontKerning(v: string) { v = String(v); if (v === "auto" || v === "normal" || v === "none") { this._s.kerning = v; this._text(); } }
  get fontStretch() { return this._s.fontStretch; }
  set fontStretch(v: string) { this._s.fontStretch = String(v); }
  get fontVariantCaps() { return this._s.fontVariantCaps; }
  set fontVariantCaps(v: string) { this._s.fontVariantCaps = String(v); }
  get textRendering() { return this._s.textRendering; }
  set textRendering(v: string) { this._s.textRendering = String(v); }
  /** @internal */ _text() {
    const s = this._s;
    c2d.setText(this._id, s.align, s.baseline, s.direction === "rtl", s.letterPx, s.wordPx, s.kerning !== "none");
  }
  fillText(text: string, x: number, y: number, maxWidth?: number) {
    this._flushRects(); this._blank = false; this._prepareText();
    c2d.fillText(this._id, String(text), +x, +y, arguments.length > 3 ? +maxWidth! : undefined);
    pageFonts._drawn();
  }
  strokeText(text: string, x: number, y: number, maxWidth?: number) {
    this._flushRects(); this._blank = false; this._prepareText();
    c2d.strokeText(this._id, String(text), +x, +y, arguments.length > 3 ? +maxWidth! : undefined);
    pageFonts._drawn();
  }
  measureText(text: string) {
    this._prepareText();
    const m = new TextMetrics(c2d.measureText(this._id, String(text)) ?? new Array(12).fill(0));
    pageFonts._drawn();
    return m;
  }

  // ---- images
  drawImage(image: any, a1: number, a2: number, a3?: number, a4?: number, a5?: number, a6?: number, a7?: number, a8?: number) {
    const n = arguments.length;
    if (n !== 3 && n !== 5 && n !== 9) throw new TypeError(`Failed to execute 'drawImage': Valid arities are: [3, 5, 9], but ${n} arguments provided.`);
    const src = sourceOf(image, "drawImage");
    if (!src) return;
    let sx = 0, sy = 0, sw = src.width, sh = src.height, dx: number, dy: number, dw: number, dh: number;
    if (n === 3) { dx = +a1; dy = +a2; dw = sw; dh = sh; }
    else if (n === 5) { dx = +a1; dy = +a2; dw = +a3!; dh = +a4!; }
    else { sx = +a1; sy = +a2; sw = +a3!; sh = +a4!; dx = +a5!; dy = +a6!; dw = +a7!; dh = +a8!; }
    if ([sx, sy, sw, sh, dx, dy, dw, dh].every(Number.isFinite) && sw && sh && dw && dh) {
      if (sw < 0) { sx += sw; sw = -sw; }
      if (sh < 0) { sy += sh; sh = -sh; }
      if (dw < 0) { dx += dw; dw = -dw; }
      if (dh < 0) { dy += dh; dh = -dh; }
      this._flushRects(); this._blank = false;
      c2d.drawImage(this._id, src.id, sx, sy, sw, sh, dx, dy, dw, dh);
    }
    if (src.temp) c2d.release(src.id);
  }
  createImageData(a: number | ImageData, b?: number) {
    if (a instanceof ImageData) return new ImageData(a.width, a.height);
    return new ImageData(Math.abs(Math.trunc(+a)) || (a as number), Math.abs(Math.trunc(+b!)) || (b as number));
  }
  getImageData(sx: number, sy: number, sw: number, sh: number) {
    sx = sx | 0; sy = sy | 0; sw = sw | 0; sh = sh | 0;
    if (!sw || !sh) throw domError(`The source ${sw ? "height" : "width"} is 0.`, "IndexSizeError");
    if (sw < 0) { sx += sw; sw = -sw; }
    if (sh < 0) { sy += sh; sh = -sh; }
    const img = new ImageData(sw, sh);
    this._flushRects();
    c2d.getImageData(this._id, sx, sy, sw, sh, img.data);
    return img;
  }
  putImageData(img: ImageData, dx: number, dy: number, dirtyX = 0, dirtyY = 0, dirtyW?: number, dirtyH?: number) {
    if (!(img instanceof ImageData)) throw new TypeError("Failed to execute 'putImageData': parameter 1 is not of type 'ImageData'.");
    this._flushRects(); this._blank = false;
    let x = dirtyX | 0, y = dirtyY | 0, w = dirtyW === undefined ? img.width : dirtyW | 0, h = dirtyH === undefined ? img.height : dirtyH | 0;
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    c2d.putImageData(this._id, img.data, img.width, img.height, dx | 0, dy | 0, x, y, w, h);
  }
}

// ----------------------------------------------------------------------------------- OffscreenCanvas

export class OffscreenCanvas {
  /** @internal */ _w: number;
  /** @internal */ _h: number;
  /** @internal */ _context: any = null;
  /** @internal */ _onResize: ((w: number, h: number) => void) | null = null;
  constructor(width: number, height: number) { this._w = width >>> 0; this._h = height >>> 0; }
  get width() { return this._w; }
  set width(v: number) { this._w = v >>> 0; this._onResize?.(this._w, this._h); }
  get height() { return this._h; }
  set height(v: number) { this._h = v >>> 0; this._onResize?.(this._w, this._h); }
  /** @internal */ _setSurface() {}
  getContext(type: string, attrs?: any) {
    if (this._context) return this._context._kind === type || (type === "2d" && this._context instanceof CanvasRenderingContext2D) ? this._context : null;
    const f = surfaces.contextFactories.get(String(type));
    if (!f) return null;
    this._context = f(this as any, attrs);
    return this._context;
  }
  transferToImageBitmap() {
    const ctx = this._context;
    if (ctx instanceof CanvasRenderingContext2D) ctx._flushRects();
    const id = ctx instanceof CanvasRenderingContext2D ? c2d.copySurface(ctx._id) : 0;
    if (ctx instanceof CanvasRenderingContext2D) ctx._resize(this._w, this._h);
    return new ImageBitmap(id, this._w, this._h);
  }
  convertToBlob(opts?: { type?: string; quality?: number }) {
    const url = surfaces.toDataURL!(this as any, opts?.type, opts?.quality);
    return Promise.resolve(dataURLToBlob(url));
  }
}

function dataURLToBlob(url: string) {
  const comma = url.indexOf(",");
  const mime = /^data:([^;,]*)/.exec(url)?.[1] || "image/png";
  const bin = g.atob(url.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return typeof g.Blob === "function" ? new g.Blob([bytes], { type: mime }) : bytes;
}

// ------------------------------------------------------------------------------- createImageBitmap

function createImageBitmap(image: any, ...rest: any[]): Promise<ImageBitmap> {
  return new Promise((resolve, reject) => {
    try {
      const opts = rest.length === 1 || rest.length === 5 ? rest[rest.length - 1] ?? {} : {};
      const crop = rest.length >= 4 ? rest.slice(0, 4).map(Number) : null;
      const finish = (src: Source | null) => {
        if (!src) { reject(domError("The source image could not be decoded.", "InvalidStateError")); return; }
        let [sx, sy, sw, sh] = crop ?? [0, 0, src.width, src.height];
        if (sw < 0) { sx += sw; sw = -sw; }
        if (sh < 0) { sy += sh; sh = -sh; }
        if (!sw || !sh) { reject(domError("The crop rect width or height is 0.", "IndexSizeError")); return; }
        const ow = (opts.resizeWidth >>> 0) || (opts.resizeHeight ? Math.round((sw * opts.resizeHeight) / sh) : sw);
        const oh = (opts.resizeHeight >>> 0) || (opts.resizeWidth ? Math.round((sh * opts.resizeWidth) / sw) : sh);
        const plain = !crop && ow === src.width && oh === src.height && opts.imageOrientation !== "flipY";
        let id: number;
        if (plain) id = src.temp ? src.id : c2d.copySurface(src.id);
        else {
          id = c2d.create(ow, oh);
          if (opts.imageOrientation === "flipY") c2d.setTransform(id, 1, 0, 0, -1, 0, oh);
          if (opts.resizeQuality === "pixelated") c2d.setSmoothing(id, false, 0);
          c2d.drawImage(id, src.id, sx, sy, sw, sh, 0, 0, ow, oh);
          if (src.temp) c2d.release(src.id);
        }
        resolve(new ImageBitmap(id, ow, oh));
      };
      if (image && typeof image.arrayBuffer === "function" && !("_imageId" in image)) {
        image.arrayBuffer().then((buf: ArrayBuffer) => c2d.decode(buf, (id: number, w: number, h: number) => finish(id ? { id, width: w, height: h, temp: true } : null)), reject);
        return;
      }
      finish(sourceOf(image, "createImageBitmap"));
    } catch (e) { reject(e); }
  });
}

// ------------------------------------------------------------------------------------ installation

export function installCanvas2D() {
  installFonts();
  surfaces.fonts = pageFonts;
  c2d = (globalThis as any).__native.c2d;
  if (!c2d) return;
  Object.assign(g, { CanvasRenderingContext2D, CanvasGradient, CanvasPattern, ImageData, Path2D, TextMetrics, ImageBitmap, OffscreenCanvas, createImageBitmap });
  if (!g.OffscreenCanvasRenderingContext2D) g.OffscreenCanvasRenderingContext2D = CanvasRenderingContext2D;
  if (!g.DOMMatrix) { g.DOMMatrix = DOMMatrix2D; g.DOMMatrixReadOnly = DOMMatrix2D; }
  // Test pages (THREERT_C2D_TEST builds of the host) reach the DOM hooks to stand in for elements.
  if (c2d._writeFile) g.__c2dSurfaces = surfaces;

  surfaces.contextFactories.set("2d", (canvas: CanvasHost, attrs: any) => {
    if (canvas._context instanceof CanvasRenderingContext2D) return canvas._context;
    const ctx = new CanvasRenderingContext2D(canvas, attrs);
    canvas._onResize = (w, h) => ctx._resize(w, h);
    canvas._setSurface("2d", ctx._id);
    return ctx;
  });

  surfaces.encodeBlob = (canvas, callback, type, quality) => {
    const ctx = canvas._context;
    if (!(ctx instanceof CanvasRenderingContext2D) || typeof c2d.encodeBlob !== "function") return false;
    const q = typeof quality === "number" ? quality : NaN;
    ctx._flushRects();
    return c2d.encodeBlob(ctx._id, type, q, callback);
  };

  surfaces.toDataURL = (canvas: CanvasHost, type?: string, quality?: number) => {
    const t = type === undefined ? "image/png" : String(type);
    const q = typeof quality === "number" ? quality : NaN;
    const ctx = canvas._context;
    if (ctx instanceof CanvasRenderingContext2D) { ctx._flushRects(); return c2d.toDataURL(ctx._id, t, q); }
    if (ctx && typeof ctx._readPixelsForExport === "function") {
      const px = ctx._readPixelsForExport();
      if (px) return c2d.encodeRGBA(px.width, px.height, px.data, t, q);
    }
    return c2d.blankDataURL(canvas.width >>> 0, canvas.height >>> 0, t, q);
  };

  const loads = new WeakMap<object, object>();
  const images = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>((id) => { try { c2d.release(id); } catch { /* */ } }) : null;
  surfaces.loadImage = (img: ImageHost, src: string | null, old: number) => {
    if (old) { images?.unregister(img); c2d.release(old); }
    if (src === null) { loads.delete(img); return; }
    const token = {};
    loads.set(img, token);
    const done = (id: number, w: number, h: number) => {
      if (loads.get(img) !== token) { if (id) c2d.release(id); return; }
      loads.delete(img);
      if (!id) { img._failed(); return; }
      images?.register(img, id, img);
      img._loaded(id, w, h);
    };
    const fail = () => done(0, 0, 0);
    const url = src.trim();
    if (!url) { Promise.resolve().then(fail); return; }
    if (/^data:/i.test(url)) { c2d.decodeDataURL(url, done); return; }
    let abs: string;
    try { abs = new g.URL(url, g.location?.href).href; } catch { Promise.resolve().then(fail); return; }
    if (typeof g.fetch !== "function") { Promise.resolve().then(fail); return; }
    g.fetch(abs).then((r: any) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.arrayBuffer();
    }).then((buf: ArrayBuffer) => c2d.decode(buf, done), fail);
  };
}
