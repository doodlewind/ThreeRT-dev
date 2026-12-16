// Lightweight pure-TypeScript 2D Canvas software rasterizer for PS Vita QuickJS.
// Renders procedural `CanvasTexture`s (radial glow sprites, linear gradients, neon sign
// lettering, road decals, and radar widgets) into an RGBA8 buffer uploaded to GXM CDRAM.

type ColorRGBA = [number, number, number, number];

const NAMED_COLORS: Record<string, ColorRGBA> = {
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 255],
  white: [255, 255, 255, 255],
  red: [255, 36, 36, 255],
  green: [34, 197, 94, 255],
  blue: [59, 130, 246, 255],
  yellow: [250, 204, 21, 255],
  cyan: [34, 211, 238, 255],
  magenta: [236, 72, 153, 255],
  orange: [249, 115, 22, 255],
  gray: [128, 128, 128, 255],
  grey: [128, 128, 128, 255],
};

export function parseCssColor(input: unknown): ColorRGBA {
  if (typeof input !== "string") return [255, 255, 255, 255];
  const s = input.trim().toLowerCase();
  if (NAMED_COLORS[s]) return NAMED_COLORS[s]!;
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) : 255;
      return [r || 0, g || 0, b || 0, Number.isNaN(a) ? 255 : a];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255;
      return [r || 0, g || 0, b || 0, Number.isNaN(a) ? 255 : a];
    }
  }
  const rgbaMatch = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/.exec(s);
  if (rgbaMatch) {
    const r = Math.max(0, Math.min(255, Math.round(Number(rgbaMatch[1]))));
    const g = Math.max(0, Math.min(255, Math.round(Number(rgbaMatch[2]))));
    const b = Math.max(0, Math.min(255, Math.round(Number(rgbaMatch[3]))));
    let a = 255;
    if (rgbaMatch[4] !== undefined) {
      const rawA = rgbaMatch[4];
      a = rawA.endsWith("%")
        ? Math.round((parseFloat(rawA) / 100) * 255)
        : Math.round(parseFloat(rawA) * 255);
      a = Math.max(0, Math.min(255, a));
    }
    return [r, g, b, a];
  }
  const hslMatch = /^hsla?\(\s*([0-9.]+)(?:deg)?\s*[,\s]\s*([0-9.]+)%\s*[,\s]\s*([0-9.]+)%(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/.exec(s);
  if (hslMatch) {
    const h = (((Number(hslMatch[1]) % 360) + 360) % 360) / 360;
    const sat = Math.max(0, Math.min(1, Number(hslMatch[2]) / 100));
    const l = Math.max(0, Math.min(1, Number(hslMatch[3]) / 100));
    const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat;
    const p = 2 * l - q;
    const hue2rgb = (t: number) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    const r = sat === 0 ? l : hue2rgb(h + 1 / 3);
    const g = sat === 0 ? l : hue2rgb(h);
    const b = sat === 0 ? l : hue2rgb(h - 1 / 3);
    let a = 255;
    if (hslMatch[4] !== undefined) {
      a = Math.max(0, Math.min(255, Math.round(parseFloat(hslMatch[4]) * 255)));
    }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), a];
  }
  return [255, 255, 255, 255];
}

class CanvasGradient2D {
  public readonly stops: Array<{ offset: number; color: ColorRGBA }> = [];
  constructor(
    public readonly kind: "linear" | "radial",
    public readonly x0: number,
    public readonly y0: number,
    public readonly r0: number,
    public readonly x1: number,
    public readonly y1: number,
    public readonly r1: number,
  ) {}

  addColorStop(offset: number, color: string): void {
    this.stops.push({
      offset: Math.max(0, Math.min(1, offset)),
      color: parseCssColor(color),
    });
    this.stops.sort((a, b) => a.offset - b.offset);
  }

  sampleAtT(tClamped: number, alphaScale: number, out: Uint8Array, base: number): void {
    if (this.stops.length === 0) {
      out[base] = 255; out[base + 1] = 255; out[base + 2] = 255;
      out[base + 3] = Math.max(0, Math.min(255, Math.round(255 * alphaScale)));
      return;
    }
    const first = this.stops[0]!;
    if (tClamped <= first.offset) {
      out[base] = first.color[0];
      out[base + 1] = first.color[1];
      out[base + 2] = first.color[2];
      out[base + 3] = Math.max(0, Math.min(255, Math.round(first.color[3] * alphaScale)));
      return;
    }
    const last = this.stops[this.stops.length - 1]!;
    if (tClamped >= last.offset) {
      out[base] = last.color[0];
      out[base + 1] = last.color[1];
      out[base + 2] = last.color[2];
      out[base + 3] = Math.max(0, Math.min(255, Math.round(last.color[3] * alphaScale)));
      return;
    }
    for (let i = 0; i < this.stops.length - 1; i++) {
      const a = this.stops[i]!;
      const b = this.stops[i + 1]!;
      if (tClamped >= a.offset && tClamped <= b.offset) {
        const k = b.offset > a.offset ? (tClamped - a.offset) / (b.offset - a.offset) : 0;
        out[base] = Math.round(a.color[0] + (b.color[0] - a.color[0]) * k);
        out[base + 1] = Math.round(a.color[1] + (b.color[1] - a.color[1]) * k);
        out[base + 2] = Math.round(a.color[2] + (b.color[2] - a.color[2]) * k);
        const ca = a.color[3] + (b.color[3] - a.color[3]) * k;
        out[base + 3] = Math.max(0, Math.min(255, Math.round(ca * alphaScale)));
        return;
      }
    }
  }

  /**
   * Build a 256-entry RGBA8 lookup table (`1024` bytes):
   * - If `radialSq === true` (`r0 === 0`), entry `k` pre-evaluates `t = Math.sqrt(k / 255)`
   *   so inner loops index directly by `(distSq / r1Sq) * 255` with ZERO `Math.sqrt` per pixel!
   * - Otherwise entry `k` evaluates linear `t = k / 255`.
   */
  buildLut256(alphaScale: number, radialSq: boolean, out: Uint8Array): void {
    for (let k = 0; k < 256; k++) {
      const u = k / 255;
      const t = radialSq ? Math.sqrt(u) : u;
      this.sampleAtT(t, alphaScale, out, k * 4);
    }
  }

  sample(px: number, py: number, out: ColorRGBA): void {
    if (this.stops.length === 0) {
      out[0] = out[1] = out[2] = out[3] = 255;
      return;
    }
    let t = 0;
    if (this.kind === "linear") {
      const dx = this.x1 - this.x0;
      const dy = this.y1 - this.y0;
      const len2 = dx * dx + dy * dy;
      t = len2 > 1e-6 ? ((px - this.x0) * dx + (py - this.y0) * dy) / len2 : 0;
    } else {
      const dx = px - this.x1;
      const dy = py - this.y1;
      const d = Math.hypot(dx, dy);
      const span = Math.max(1e-4, this.r1 - this.r0);
      t = (d - this.r0) / span;
    }
    t = Math.max(0, Math.min(1, t));
    const first = this.stops[0]!;
    if (t <= first.offset) {
      out[0] = first.color[0]; out[1] = first.color[1]; out[2] = first.color[2]; out[3] = first.color[3];
      return;
    }
    const last = this.stops[this.stops.length - 1]!;
    if (t >= last.offset) {
      out[0] = last.color[0]; out[1] = last.color[1]; out[2] = last.color[2]; out[3] = last.color[3];
      return;
    }
    for (let i = 0; i < this.stops.length - 1; i++) {
      const a = this.stops[i]!;
      const b = this.stops[i + 1]!;
      if (t >= a.offset && t <= b.offset) {
        const k = b.offset > a.offset ? (t - a.offset) / (b.offset - a.offset) : 0;
        out[0] = Math.round(a.color[0] + (b.color[0] - a.color[0]) * k);
        out[1] = Math.round(a.color[1] + (b.color[1] - a.color[1]) * k);
        out[2] = Math.round(a.color[2] + (b.color[2] - a.color[2]) * k);
        out[3] = Math.round(a.color[3] + (b.color[3] - a.color[3]) * k);
        return;
      }
    }
  }
}

// Compact 5x7 uppercase/digit/symbol bitmap font (35 bits packed into double/number)
// so procedural neon signs & labels render crisp legible glyphs!
const GLYPHS_5X7: Record<string, number[]> = {
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  "0": [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  "1": [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  "2": [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  "3": [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e],
  "4": [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  "5": [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  "6": [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  "7": [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  "8": [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  "9": [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  "-": [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  ":": [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
  ".": [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  "/": [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  "!": [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  "&": [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
};

export interface VitaCanvasSurface {
  width: number;
  height: number;
  data: Uint8ClampedArray;
  version: number;
}

export class SoftwareCanvas2DContext {
  public readonly canvas: any;
  public fillStyle: string | CanvasGradient2D = "#ffffff";
  public strokeStyle: string | CanvasGradient2D = "#ffffff";
  public lineWidth = 1;
  public lineCap = "butt";
  public lineJoin = "miter";
  public globalAlpha = 1;
  public globalCompositeOperation = "source-over";
  public font = "16px sans-serif";
  public textAlign = "left";
  public textBaseline = "alphabetic";
  public shadowColor = "transparent";
  public shadowBlur = 0;
  public shadowOffsetX = 0;
  public shadowOffsetY = 0;
  public imageSmoothingEnabled = true;

  private surface: VitaCanvasSurface;
  private tx = 0;
  private ty = 0;
  private sx = 1;
  private sy = 1;
  private stack: Array<{
    tx: number;
    ty: number;
    sx: number;
    sy: number;
    fillStyle: any;
    strokeStyle: any;
    lineWidth: number;
    globalAlpha: number;
    font: string;
    textAlign: string;
    textBaseline: string;
  }> = [];
  private pathPts: Array<[number, number]> = [];
  private pathCircles: Array<[number, number, number]> = [];
  private readonly gradLut = new Uint8Array(256 * 4);

  constructor(canvas: any, surface: VitaCanvasSurface) {
    this.canvas = canvas;
    this.surface = surface;
  }

  private ensureSize(): void {
    const cw = Math.max(1, Math.min(1024, Math.floor(this.canvas.width || 1)));
    const ch = Math.max(1, Math.min(1024, Math.floor(this.canvas.height || 1)));
    if (this.surface.width !== cw || this.surface.height !== ch || this.surface.data.length !== cw * ch * 4) {
      this.surface.width = cw;
      this.surface.height = ch;
      this.surface.data = new Uint8ClampedArray(cw * ch * 4);
      this.surface.version++;
    }
  }

  private blendPixel(px: number, py: number, r: number, g: number, b: number, a: number): void {
    if (px < 0 || py < 0 || px >= this.surface.width || py >= this.surface.height || a <= 0) return;
    const idx = (py * this.surface.width + px) * 4;
    const d = this.surface.data;
    const sa = Math.max(0, Math.min(255, Math.round(a * this.globalAlpha)));
    if (sa <= 0) return;
    if (sa >= 255 || d[idx + 3] === 0) {
      d[idx] = r;
      d[idx + 1] = g;
      d[idx + 2] = b;
      d[idx + 3] = sa;
      return;
    }
    const inv = 255 - sa;
    const outA = sa + ((d[idx + 3]! * inv) >> 8);
    if (outA > 0) {
      d[idx] = Math.min(255, (r * sa + ((d[idx]! * d[idx + 3]! * inv) >> 8)) / outA);
      d[idx + 1] = Math.min(255, (g * sa + ((d[idx + 1]! * d[idx + 3]! * inv) >> 8)) / outA);
      d[idx + 2] = Math.min(255, (b * sa + ((d[idx + 2]! * d[idx + 3]! * inv) >> 8)) / outA);
      d[idx + 3] = outA;
    }
  }

  save(): void {
    this.stack.push({
      tx: this.tx,
      ty: this.ty,
      sx: this.sx,
      sy: this.sy,
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
      font: this.font,
      textAlign: this.textAlign,
      textBaseline: this.textBaseline,
    });
  }

  restore(): void {
    const s = this.stack.pop();
    if (s) {
      this.tx = s.tx;
      this.ty = s.ty;
      this.sx = s.sx;
      this.sy = s.sy;
      this.fillStyle = s.fillStyle;
      this.strokeStyle = s.strokeStyle;
      this.lineWidth = s.lineWidth;
      this.globalAlpha = s.globalAlpha;
      this.font = s.font;
      this.textAlign = s.textAlign;
      this.textBaseline = s.textBaseline;
    }
  }

  translate(x: number, y: number): void {
    this.tx += x * this.sx;
    this.ty += y * this.sy;
  }

  scale(x: number, y: number): void {
    this.sx *= x;
    this.sy *= y;
  }

  rotate(_angle: number): void {}
  transform(_a: number, _b: number, _c: number, _d: number, e: number, f: number): void {
    this.tx += e;
    this.ty += f;
  }
  setTransform(a = 1, _b = 0, _c = 0, d = 1, e = 0, f = 0): void {
    if (typeof a === "object") {
      this.ResetTransform();
      return;
    }
    this.sx = a;
    this.sy = d;
    this.tx = e;
    this.ty = f;
  }
  resetTransform(): void {
    this.ResetTransform();
  }
  private ResetTransform(): void {
    this.tx = 0;
    this.ty = 0;
    this.sx = 1;
    this.sy = 1;
  }
  setLineDash(_segments: number[]): void {}
  getLineDash(): number[] { return []; }
  clip(): void {}

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradient2D {
    return new CanvasGradient2D(
      "linear",
      x0 * this.sx + this.tx,
      y0 * this.sy + this.ty,
      0,
      x1 * this.sx + this.tx,
      y1 * this.sy + this.ty,
      0,
    );
  }

  createRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
  ): CanvasGradient2D {
    return new CanvasGradient2D(
      "radial",
      x0 * this.sx + this.tx,
      y0 * this.sy + this.ty,
      r0 * Math.abs(this.sx),
      x1 * this.sx + this.tx,
      y1 * this.sy + this.ty,
      r1 * Math.abs(this.sx),
    );
  }

  createPattern(): string {
    return "#cccccc";
  }

  private isUnusedDomOverlay(): boolean {
    const c = this.canvas as any;
    return Boolean(c && c.isConnected === true && !c.__usedAsThreeTexture);
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    if (this.isUnusedDomOverlay()) return;
    this.ensureSize();
    const x0 = Math.max(0, Math.floor(x * this.sx + this.tx));
    const y0 = Math.max(0, Math.floor(y * this.sy + this.ty));
    const x1 = Math.min(this.surface.width, Math.ceil((x + w) * this.sx + this.tx));
    const y1 = Math.min(this.surface.height, Math.ceil((y + h) * this.sy + this.ty));
    const d = this.surface.data;
    const sw = this.surface.width;
    for (let py = y0; py < y1; py++) {
      d.fill(0, (py * sw + x0) * 4, (py * sw + x1) * 4);
    }
    this.surface.version++;
  }

  private fillGradientBox(
    grad: CanvasGradient2D,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    circleCx: number,
    circleCy: number,
    circleR2: number,
  ): void {
    const sw = this.surface.width;
    const d = this.surface.data;
    const lut = this.gradLut;
    const isRadial = grad.kind === "radial";
    const radialFastSq = isRadial && grad.r0 <= 1e-3;
    grad.buildLut256(this.globalAlpha, radialFastSq, lut);

    // Clip radial bounding box when outer stop is fully transparent (`lut[255*4 + 3] === 0`)
    let bx0 = x0, by0 = y0, bx1 = x1, by1 = y1;
    if (isRadial && lut[255 * 4 + 3] === 0) {
      const gx = grad.x1, gy = grad.y1, gr = grad.r1 + 1;
      bx0 = Math.max(bx0, Math.floor(gx - gr));
      by0 = Math.max(by0, Math.floor(gy - gr));
      bx1 = Math.min(bx1, Math.ceil(gx + gr));
      by1 = Math.min(by1, Math.ceil(gy + gr));
      if (bx1 <= bx0 || by1 <= by0) return;
    }

    const area = (bx1 - bx0) * (by1 - by0);
    const step = area > 16384 ? 2 : 1;

    const gx0 = grad.x0, gy0 = grad.y0, gx1 = grad.x1, gy1 = grad.y1;
    const ldx = gx1 - gx0, ldy = gy1 - gy0;
    const len2Inv255 = !isRadial ? 255 / Math.max(1e-6, ldx * ldx + ldy * ldy) : 0;
    const r1SqInv255 = radialFastSq ? 255 / Math.max(1e-6, grad.r1 * grad.r1) : 0;
    const rSpanInv255 = isRadial && !radialFastSq ? 255 / Math.max(1e-4, grad.r1 - grad.r0) : 0;
    const r0 = grad.r0;
    const hasCircle = circleR2 >= 0;

    for (let py = by0; py < by1; py += step) {
      const sy = py + 0.5;
      const cdy = sy - circleCy;
      const cdy2 = cdy * cdy;
      const gdy = sy - (isRadial ? gy1 : gy0);
      const gdy2 = gdy * gdy;
      const doDupY = step === 2 && py + 1 < by1;

      for (let px = bx0; px < bx1; px += step) {
        const sx = px + 0.5;
        if (hasCircle) {
          const cdx = sx - circleCx;
          if (cdx * cdx + cdy2 > circleR2) continue;
        }

        let k: number;
        if (!isRadial) {
          k = (((sx - gx0) * ldx + gdy * ldy) * len2Inv255) | 0;
        } else if (radialFastSq) {
          const gdx = sx - gx1;
          k = ((gdx * gdx + gdy2) * r1SqInv255) | 0;
        } else {
          const gdx = sx - gx1;
          k = ((Math.sqrt(gdx * gdx + gdy2) - r0) * rSpanInv255) | 0;
        }
        if (k < 0) k = 0;
        else if (k > 255) k = 255;

        const lb = k << 2;
        const sa = lut[lb + 3]!;
        if (sa === 0) continue;
        const sr = lut[lb]!, sg = lut[lb + 1]!, sb = lut[lb + 2]!;

        const writePx = (idx: number) => {
          const da = d[idx + 3]!;
          if (sa === 255 || da === 0) {
            d[idx] = sr; d[idx + 1] = sg; d[idx + 2] = sb; d[idx + 3] = sa;
          } else {
            const inv = 255 - sa;
            const outA = sa + ((da * inv) >> 8);
            d[idx] = (sr * sa + d[idx]! * inv) >> 8;
            d[idx + 1] = (sg * sa + d[idx + 1]! * inv) >> 8;
            d[idx + 2] = (sb * sa + d[idx + 2]! * inv) >> 8;
            d[idx + 3] = outA;
          }
        };

        const row0 = (py * sw + px) << 2;
        writePx(row0);
        if (step === 2) {
          const doDupX = px + 1 < bx1;
          if (doDupX) writePx(row0 + 4);
          if (doDupY) {
            const row1 = row0 + (sw << 2);
            writePx(row1);
            if (doDupX) writePx(row1 + 4);
          }
        }
      }
    }
  }

  private fillSolidSpan(rowPixelOffset: number, x0: number, x1: number, cr: number, cg: number, cb: number, sa: number, u32: Uint32Array | null, packed32: number): void {
    if (x1 <= x0 || sa <= 0) return;
    if (u32 && sa === 255) {
      u32.fill(packed32, rowPixelOffset + x0, rowPixelOffset + x1);
      return;
    }
    const d = this.surface.data;
    const inv = 255 - sa;
    let idx = (rowPixelOffset + x0) << 2;
    const end = (rowPixelOffset + x1) << 2;
    for (; idx < end; idx += 4) {
      const da = d[idx + 3]!;
      if (da === 0) {
        d[idx] = cr; d[idx + 1] = cg; d[idx + 2] = cb; d[idx + 3] = sa;
      } else {
        d[idx] = (cr * sa + d[idx]! * inv) >> 8;
        d[idx + 1] = (cg * sa + d[idx + 1]! * inv) >> 8;
        d[idx + 2] = (cb * sa + d[idx + 2]! * inv) >> 8;
        d[idx + 3] = sa + ((da * inv) >> 8);
      }
    }
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    if (this.isUnusedDomOverlay()) return;
    this.ensureSize();
    const x0 = Math.max(0, Math.floor(x * this.sx + this.tx));
    const y0 = Math.max(0, Math.floor(y * this.sy + this.ty));
    const x1 = Math.min(this.surface.width, Math.ceil((x + w) * this.sx + this.tx));
    const y1 = Math.min(this.surface.height, Math.ceil((y + h) * this.sy + this.ty));
    if (x1 <= x0 || y1 <= y0) return;

    if (this.fillStyle instanceof CanvasGradient2D) {
      this.fillGradientBox(this.fillStyle, x0, y0, x1, y1, 0, 0, -1);
      this.surface.version++;
      return;
    }

    const col = parseCssColor(this.fillStyle);
    const sa = Math.max(0, Math.min(255, Math.round(col[3] * this.globalAlpha)));
    if (sa <= 0) return;
    const cr = col[0], cg = col[1], cb = col[2];
    const sw = this.surface.width;
    const d = this.surface.data;
    const canU32 = sa === 255 && (d.byteOffset & 3) === 0;
    const u32 = canU32 ? new Uint32Array(d.buffer, d.byteOffset, sw * this.surface.height) : null;
    const packed32 = ((255 << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;

    if (u32 && x0 === 0 && x1 === sw) {
      u32.fill(packed32, y0 * sw, y1 * sw);
    } else {
      for (let py = y0; py < y1; py++) {
        this.fillSolidSpan(py * sw, x0, x1, cr, cg, cb, sa, u32, packed32);
      }
    }
    this.surface.version++;
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    const lw = Math.max(1, Math.round(this.lineWidth));
    const saved = this.fillStyle;
    this.fillStyle = this.strokeStyle;
    this.fillRect(x, y, w, lw);
    this.fillRect(x, y + h - lw, w, lw);
    this.fillRect(x, y, lw, h);
    this.fillRect(x + w - lw, y, lw, h);
    this.fillStyle = saved;
  }

  beginPath(): void {
    this.pathPts.length = 0;
    this.pathCircles.length = 0;
  }

  closePath(): void {
    if (this.pathPts.length > 1) {
      const first = this.pathPts[0]!;
      this.pathPts.push([first[0], first[1]]);
    }
  }

  moveTo(x: number, y: number): void {
    this.pathPts.push([x * this.sx + this.tx, y * this.sy + this.ty]);
  }

  lineTo(x: number, y: number): void {
    this.pathPts.push([x * this.sx + this.tx, y * this.sy + this.ty]);
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    const prev = this.pathPts[this.pathPts.length - 1] ?? [this.tx, this.ty];
    const x1 = cpx * this.sx + this.tx, y1 = cpy * this.sy + this.ty;
    const x2 = x * this.sx + this.tx, y2 = y * this.sy + this.ty;
    for (let i = 1; i <= 6; i++) {
      const t = i / 6, it = 1 - t;
      this.pathPts.push([
        it * it * prev[0] + 2 * it * t * x1 + t * t * x2,
        it * it * prev[1] + 2 * it * t * y1 + t * t * y2,
      ]);
    }
  }

  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void {
    this.quadraticCurveTo((cp1x + cp2x) * 0.5, (cp1y + cp2y) * 0.5, x, y);
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.moveTo(x, y);
    this.lineTo(x + w, y);
    this.lineTo(x + w, y + h);
    this.lineTo(x, y + h);
    this.closePath();
  }

  roundRect(x: number, y: number, w: number, h: number, _r?: any): void {
    this.rect(x, y, w, h);
  }

  arc(x: number, y: number, r: number, startAngle = 0, endAngle = Math.PI * 2, ccw = false): void {
    const cx = x * this.sx + this.tx;
    const cy = y * this.sy + this.ty;
    const rr = Math.abs(r * this.sx);
    if (Math.abs(endAngle - startAngle) >= Math.PI * 1.99) {
      this.pathCircles.push([cx, cy, rr]);
    }
    const steps = 16;
    const span = ccw ? startAngle - endAngle : endAngle - startAngle;
    for (let i = 0; i <= steps; i++) {
      const a = startAngle + (ccw ? -1 : 1) * (span * i) / steps;
      this.pathPts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
    }
  }

  arcTo(x1: number, y1: number, x2: number, y2: number, radius = 0): void {
    const prev = this.pathPts[this.pathPts.length - 1];
    if (!prev || radius <= 0) {
      this.lineTo(x1, y1);
      return;
    }
    const p0x = (prev[0] - this.tx) / (this.sx || 1);
    const p0y = (prev[1] - this.ty) / (this.sy || 1);
    const v0x = p0x - x1;
    const v0y = p0y - y1;
    const v1x = x2 - x1;
    const v1y = y2 - y1;
    const l0 = Math.hypot(v0x, v0y);
    const l1 = Math.hypot(v1x, v1y);
    if (l0 < 1e-4 || l1 < 1e-4) {
      this.lineTo(x1, y1);
      return;
    }
    const t = Math.min(radius, l0 * 0.5, l1 * 0.5);
    const sx = x1 + (v0x / l0) * t;
    const sy = y1 + (v0y / l0) * t;
    const ex = x1 + (v1x / l1) * t;
    const ey = y1 + (v1y / l1) * t;
    this.lineTo(sx, sy);
    this.quadraticCurveTo(x1, y1, ex, ey);
  }

  ellipse(x: number, y: number, rx: number, ry: number): void {
    this.arc(x, y, (rx + ry) * 0.5, 0, Math.PI * 2);
  }

  isPointInPath(): boolean {
    return false;
  }

  getTransform() {
    return { a: this.sx, b: 0, c: 0, d: this.sy, e: this.tx, f: this.ty };
  }

  fill(): void {
    if (this.isUnusedDomOverlay()) return;
    this.ensureSize();
    const grad = this.fillStyle instanceof CanvasGradient2D ? this.fillStyle : null;
    const col: ColorRGBA = grad ? [0, 0, 0, 0] : parseCssColor(this.fillStyle);
    const sa = grad ? 255 : Math.max(0, Math.min(255, Math.round(col[3] * this.globalAlpha)));
    if (!grad && sa <= 0) return;
    const sw = this.surface.width;
    const d = this.surface.data;
    const canU32 = !grad && sa === 255 && (d.byteOffset & 3) === 0;
    const u32 = canU32 ? new Uint32Array(d.buffer, d.byteOffset, sw * this.surface.height) : null;
    const packed32 = !grad ? (((255 << 24) | (col[2] << 16) | (col[1] << 8) | col[0]) >>> 0) : 0;

    for (const [cx, cy, rr] of this.pathCircles) {
      const x0 = Math.max(0, Math.floor(cx - rr));
      const y0 = Math.max(0, Math.floor(cy - rr));
      const x1 = Math.min(sw, Math.ceil(cx + rr));
      const y1 = Math.min(this.surface.height, Math.ceil(cy + rr));
      if (x1 <= x0 || y1 <= y0) continue;
      const r2 = rr * rr;
      if (grad) {
        this.fillGradientBox(grad, x0, y0, x1, y1, cx, cy, r2);
      } else {
        for (let py = y0; py < y1; py++) {
          const dy = py + 0.5 - cy;
          const rem = r2 - dy * dy;
          if (rem <= 0) continue;
          const half = Math.sqrt(rem);
          const sx0 = Math.max(x0, Math.ceil(cx - half - 0.5));
          const sx1 = Math.min(x1, Math.floor(cx + half + 0.5));
          this.fillSolidSpan(py * sw, sx0, sx1, col[0], col[1], col[2], sa, u32, packed32);
        }
      }
    }

    if (this.pathCircles.length === 0 && this.pathPts.length >= 3) {
      let minY = Infinity, maxY = -Infinity;
      for (const [, py] of this.pathPts) {
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      const y0 = Math.max(0, Math.floor(minY));
      const y1 = Math.min(this.surface.height, Math.ceil(maxY));
      const nodes: number[] = [];
      for (let py = y0; py < y1; py++) {
        nodes.length = 0;
        const sy = py + 0.5;
        for (let i = 0, j = this.pathPts.length - 1; i < this.pathPts.length; j = i++) {
          const pi = this.pathPts[i]!, pj = this.pathPts[j]!;
          if ((pi[1] < sy && pj[1] >= sy) || (pj[1] < sy && pi[1] >= sy)) {
            nodes.push(pi[0] + ((sy - pi[1]) / (pj[1] - pi[1])) * (pj[0] - pi[0]));
          }
        }
        nodes.sort((a, b) => a - b);
        for (let k = 0; k + 1 < nodes.length; k += 2) {
          const xStart = Math.max(0, Math.floor(nodes[k]!));
          const xEnd = Math.min(sw, Math.ceil(nodes[k + 1]!));
          if (grad) {
            for (let px = xStart; px < xEnd; px++) {
              grad.sample(px + 0.5, sy, col);
              this.blendPixel(px, py, col[0], col[1], col[2], col[3]);
            }
          } else {
            this.fillSolidSpan(py * sw, xStart, xEnd, col[0], col[1], col[2], sa, u32, packed32);
          }
        }
      }
    }
    this.surface.version++;
  }

  stroke(): void {
    if (this.isUnusedDomOverlay()) return;
    this.ensureSize();
    if (this.pathPts.length < 2) return;
    const col = this.strokeStyle instanceof CanvasGradient2D
      ? (this.strokeStyle.stops[0]?.color ?? [255, 255, 255, 255])
      : parseCssColor(this.strokeStyle);
    const sa = Math.max(0, Math.min(255, Math.round(col[3] * this.globalAlpha)));
    if (sa <= 0) return;
    const cr = col[0], cg = col[1], cb = col[2];
    const sw = this.surface.width;
    const sh = this.surface.height;
    const d = this.surface.data;
    const canU32 = sa === 255 && (d.byteOffset & 3) === 0;
    const u32 = canU32 ? new Uint32Array(d.buffer, d.byteOffset, sw * sh) : null;
    const packed32 = ((255 << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;
    const r = Math.max(0.5, (this.lineWidth * Math.abs(this.sx)) * 0.5);

    for (let i = 0; i < this.pathPts.length - 1; i++) {
      const [x0, y0] = this.pathPts[i]!;
      const [x1, y1] = this.pathPts[i + 1]!;
      const dx = x1 - x0;
      const dy = y1 - y0;
      // Fast axis-aligned stroke rectangle (zero overdraw, scanline u32.fill)
      if (Math.abs(dy) < 0.75 || Math.abs(dx) < 0.75) {
        const bx0 = Math.max(0, Math.floor(Math.min(x0, x1) - r));
        const bx1 = Math.min(sw, Math.ceil(Math.max(x0, x1) + r));
        const by0 = Math.max(0, Math.floor(Math.min(y0, y1) - r));
        const by1 = Math.min(sh, Math.ceil(Math.max(y0, y1) + r));
        for (let py = by0; py < by1; py++) {
          this.fillSolidSpan(py * sw, bx0, bx1, cr, cg, cb, sa, u32, packed32);
        }
        continue;
      }
      const len = Math.hypot(dx, dy);
      const stepPx = Math.max(1, r * 0.65);
      const steps = Math.max(1, Math.ceil(len / stepPx));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const cx = x0 + dx * t;
        const cy = y0 + dy * t;
        const ix0 = Math.max(0, Math.floor(cx - r));
        const ix1 = Math.min(sw, Math.ceil(cx + r));
        const iy0 = Math.max(0, Math.floor(cy - r));
        const iy1 = Math.min(sh, Math.ceil(cy + r));
        for (let py = iy0; py < iy1; py++) {
          this.fillSolidSpan(py * sw, ix0, ix1, cr, cg, cb, sa, u32, packed32);
        }
      }
    }
    this.surface.version++;
  }

  private parseFontPx(): number {
    const m = /(\d+(?:\.\d+)?)px/.exec(this.font);
    return m ? Math.max(7, parseFloat(m[1]!)) : 14;
  }

  measureText(text: string) {
    const px = this.parseFontPx();
    const scale = Math.max(1, px / 7);
    const width = String(text ?? "").length * 6 * scale;
    return {
      width,
      actualBoundingBoxAscent: px * 0.8,
      actualBoundingBoxDescent: px * 0.2,
      fontBoundingBoxAscent: px * 0.85,
      fontBoundingBoxDescent: px * 0.2,
    };
  }

  fillText(text: string, x: number, y: number): void {
    this.drawTextInternal(String(text ?? ""), x, y, this.fillStyle);
  }

  strokeText(text: string, x: number, y: number): void {
    this.drawTextInternal(String(text ?? ""), x, y, this.strokeStyle);
  }

  private drawTextInternal(str: string, x: number, y: number, style: any): void {
    if (!str) return;
    this.ensureSize();
    const fontPx = this.parseFontPx() * Math.abs(this.sy);
    const scale = Math.max(1, Math.round(fontPx / 7));
    const charAdv = 6 * scale;
    const totalW = str.length * charAdv;
    const glyphH = 7 * scale;

    let bx = x * this.sx + this.tx;
    if (this.textAlign === "center") bx -= totalW * 0.5;
    else if (this.textAlign === "right" || this.textAlign === "end") bx -= totalW;

    let by = y * this.sy + this.ty;
    if (this.textBaseline === "middle") by -= glyphH * 0.5;
    else if (this.textBaseline !== "top" && this.textBaseline !== "hanging") by -= glyphH * 0.85;

    const col = style instanceof CanvasGradient2D
      ? (style.stops[0]?.color ?? [255, 255, 255, 255])
      : parseCssColor(style);
    const sa = Math.max(0, Math.min(255, Math.round(col[3] * this.globalAlpha)));
    if (sa <= 0) return;
    const cr = col[0], cg = col[1], cb = col[2];
    const sw = this.surface.width;
    const sh = this.surface.height;
    const d = this.surface.data;
    const canU32 = sa === 255 && (d.byteOffset & 3) === 0;
    const u32 = canU32 ? new Uint32Array(d.buffer, d.byteOffset, sw * sh) : null;
    const packed32 = ((255 << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;

    const upper = str.toUpperCase();
    for (let ci = 0; ci < upper.length; ci++) {
      const ch = upper[ci]!;
      if (ch === " ") continue;
      const rows = GLYPHS_5X7[ch] ?? GLYPHS_5X7["O"]!;
      const gx0 = Math.round(bx + ci * charAdv);
      const gy0 = Math.round(by);
      for (let row = 0; row < 7; row++) {
        const bits = rows[row]!;
        if (bits === 0) continue;
        const py0 = Math.max(0, gy0 + row * scale);
        const py1 = Math.min(sh, gy0 + (row + 1) * scale);
        if (py1 <= py0) continue;
        for (let bit = 0; bit < 5; bit++) {
          if ((bits & (1 << (4 - bit))) === 0) continue;
          const px0 = Math.max(0, gx0 + bit * scale);
          const px1 = Math.min(sw, gx0 + (bit + 1) * scale);
          if (px1 <= px0) continue;
          for (let py = py0; py < py1; py++) {
            this.fillSolidSpan(py * sw, px0, px1, cr, cg, cb, sa, u32, packed32);
          }
        }
      }
    }
    this.surface.version++;
  }

  drawImage(img: any, dx = 0, dy = 0, dw?: number, dh?: number): void {
    const src: VitaCanvasSurface | undefined = img?.__vitaSurface;
    if (!src) return;
    this.ensureSize();
    const outW = Math.max(1, Math.round((dw ?? src.width) * this.sx));
    const outH = Math.max(1, Math.round((dh ?? src.height) * this.sy));
    const ox = Math.round(dx * this.sx + this.tx);
    const oy = Math.round(dy * this.sy + this.ty);
    for (let py = 0; py < outH; py++) {
      const sy = Math.min(src.height - 1, Math.floor((py * src.height) / outH));
      for (let px = 0; px < outW; px++) {
        const sx = Math.min(src.width - 1, Math.floor((px * src.width) / outW));
        const si = (sy * src.width + sx) * 4;
        this.blendPixel(
          ox + px,
          oy + py,
          src.data[si]!,
          src.data[si + 1]!,
          src.data[si + 2]!,
          src.data[si + 3]!,
        );
      }
    }
    this.surface.version++;
  }

  createImageData(w: number, h: number) {
    const cw = Math.max(1, Math.floor(w));
    const ch = Math.max(1, Math.floor(h));
    return new VitaImageData(cw, ch);
  }

  getImageData(x: number, y: number, w: number, h: number) {
    this.ensureSize();
    const cw = Math.max(1, Math.floor(w));
    const ch = Math.max(1, Math.floor(h));
    const sw = this.surface.width;
    const sh = this.surface.height;
    const ox = Math.floor(x), oy = Math.floor(y);
    if (ox === 0 && oy === 0 && cw === sw && ch === sh) {
      return new VitaImageData(this.surface.data, cw, ch);
    }
    const out = new Uint8ClampedArray(cw * ch * 4);
    const sx0 = Math.max(0, ox);
    const sx1 = Math.min(sw, ox + cw);
    if (sx1 > sx0) {
      const copyBytes = (sx1 - sx0) * 4;
      const dxOff = (sx0 - ox) * 4;
      for (let py = 0; py < ch; py++) {
        const sy = oy + py;
        if (sy < 0 || sy >= sh) continue;
        const si = (sy * sw + sx0) * 4;
        const di = py * cw * 4 + dxOff;
        out.set(this.surface.data.subarray(si, si + copyBytes), di);
      }
    }
    return new VitaImageData(out, cw, ch);
  }

  putImageData(imgData: { width: number; height: number; data: Uint8ClampedArray }, dx: number, dy: number): void {
    if (!imgData?.data) return;
    this.ensureSize();
    const sw = this.surface.width;
    const sh = this.surface.height;
    const ox = Math.floor(dx), oy = Math.floor(dy);
    if (ox === 0 && oy === 0 && imgData.width === sw && imgData.height === sh) {
      if (imgData.data !== this.surface.data) {
        this.surface.data.set(imgData.data);
      }
      this.surface.version++;
      return;
    }
    const tx0 = Math.max(0, ox);
    const tx1 = Math.min(sw, ox + imgData.width);
    if (tx1 > tx0) {
      const copyBytes = (tx1 - tx0) * 4;
      const sxOff = (tx0 - ox) * 4;
      for (let py = 0; py < imgData.height; py++) {
        const ty = oy + py;
        if (ty < 0 || ty >= sh) continue;
        const si = py * imgData.width * 4 + sxOff;
        const di = (ty * sw + tx0) * 4;
        this.surface.data.set(imgData.data.subarray(si, si + copyBytes), di);
      }
    }
    this.surface.version++;
  }
}

export class VitaImageData {
  public readonly width: number;
  public readonly height: number;
  public readonly data: Uint8ClampedArray;
  public readonly colorSpace = "srgb";

  constructor(
    dataOrWidth: Uint8ClampedArray | number,
    widthOrHeight: number,
    height?: number,
  ) {
    if (typeof dataOrWidth === "number") {
      this.width = Math.max(1, Math.floor(dataOrWidth));
      this.height = Math.max(1, Math.floor(widthOrHeight));
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
    } else {
      this.data = dataOrWidth;
      this.width = Math.max(1, Math.floor(widthOrHeight));
      this.height =
        height !== undefined
          ? Math.max(1, Math.floor(height))
          : Math.max(1, Math.floor(dataOrWidth.length / (4 * this.width)));
    }
  }
}
