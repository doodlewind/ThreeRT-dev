//! The scene runtime of a render node. A game bundle (`tools/bundle-game.ts`: game code + the ThreeRT runtime + the
//! node host) runs in an embedded QuickJS engine in the renderer process, and drives the engine directly: the native
//! functions installed as `globalThis.__engine` create and edit the engine's world (world.rs) as the scene code's
//! binding (packages/scene/src/engine.ts) calls them. No scene document crosses between the two. `LiveCore::commit`
//! then applies what changed (GPU tables in place, or a rebuild).
//!
//! Sandbox: the engine has no I/O at all (no fs, network, timers or module loader); the host adds only a log sink, a
//! monotonic clock, the engine API and the host channel's queue (`__host_post`: messages for the app that embeds the
//! session, which may answer with `host_messages`; docs/RUNTIME.md "The host channel"). Memory is capped and every
//! call runs under a time budget (the interrupt handler aborts it).
//!
//! Promises: the engine has no event loop of its own, so every entry into the script (`ScriptHost::enter`) ends by
//! running the promise jobs it left (a `.then` callback, the code after an `await`), within the entry's budget, as a
//! browser does when a script returns. docs/RUNTIME.md "Promises".

use crate::hostfn;
use crate::world::World;
use anyhow::{anyhow, Result};
use rquickjs::{CatchResultExt, Coerced, Context, Ctx, Exception, Function, Module, Object, Persistent, Runtime, TypedArray, Value};
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

/// Web APIs the runtime and games use that embedded JS engines lack (console, performance, TextEncoder, atob/btoa,
/// ImageData, OffscreenCanvas / HTMLCanvasElement / document.createElement("canvas") 2D context).
pub(crate) const PRELUDE: &str = r##"
globalThis.console = {
  log: (...a) => __host_log("info", a.map(String).join(" ")),
  info: (...a) => __host_log("info", a.map(String).join(" ")),
  warn: (...a) => __host_log("warn", a.map(String).join(" ")),
  error: (...a) => __host_log("error", a.map(String).join(" ")),
  debug: () => {},
};
globalThis.performance = { now: () => __host_now() };
globalThis.structuredClone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
globalThis.TextEncoder = class TextEncoder {
  get encoding() { return "utf-8"; }
  encode(s = "") {
    s = String(s);
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d < 0xe000) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }
};
globalThis.atob = (s) => {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  s = String(s).replace(/[\s=]/g, "");
  let out = "", buf = 0, bits = 0;
  for (let i = 0; i < s.length; i++) {
    const v = A.indexOf(s[i]);
    if (v < 0) throw new Error("atob: invalid character");
    buf = (buf << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out += String.fromCharCode((buf >> bits) & 255); }
  }
  return out;
};
globalThis.btoa = (s) => {
  s = String(s);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 255) throw new Error("btoa: character out of Latin1 range");
    bytes[i] = c;
  }
  return __host_base64_encode(bytes);
};
// Canvas 2D for scripts: `OffscreenCanvas` (and `document.createElement("canvas")`) with a 2D context whose calls are
// recorded and run by the host when the canvas's pixels are wanted (`_readPixels`: getImageData, a CanvasTexture's
// upload). The host keeps the canvas between lists by its number, with its state (renderer/src/canvas2d.rs
// `Canvases`); this side keeps what a getter returns, and the canvas's pixels as last returned.
(() => {
  let nextId = 1;
  // (A canvas the script has dropped is let go by the host too, where the engine tells when an object is collected.)
  const gone = typeof FinalizationRegistry === "function" ? new FinalizationRegistry((id) => __host_canvas2d_release(id)) : null;
  class ImageData {
    constructor(a, b, c) {
      if (typeof a === "number") {
        this.width = Math.max(1, a | 0);
        this.height = Math.max(1, b | 0);
        this.data = new Uint8ClampedArray(this.width * this.height * 4);
      } else if (a instanceof Uint8ClampedArray || a instanceof Uint8Array) {
        this.data = a instanceof Uint8ClampedArray ? a : new Uint8ClampedArray(a.buffer, a.byteOffset, a.byteLength);
        this.width = Math.max(1, b | 0);
        this.height = c !== undefined ? Math.max(1, c | 0) : Math.max(1, (this.data.length / (4 * this.width)) | 0);
      } else {
        throw new TypeError("ImageData: expected (width, height) or (data, width, height?)");
      }
    }
  }
  // A gradient or a pattern: defined to a canvas's host side the first time that canvas uses it, and again when it
  // has changed since (`_ver`).
  class CanvasGradient {
    constructor(kind, coords) {
      this._id = nextId++;
      this._kind = kind;
      this._coords = coords;
      this._stops = [];
      this._ver = 0;
    }
    addColorStop(offset, color) {
      this._stops.push([+offset, String(color)]);
      this._ver++;
    }
    _define() { return [this._kind, this._id, ...this._coords, this._stops.slice()]; }
    _style() { return { grad: this._id }; }
  }
  class CanvasPattern {
    constructor(width, height, pixels, repetition) {
      this._id = nextId++;
      this._image = [width, height, __host_base64_encode(pixels), repetition];
      this._matrix = null;
      this._ver = 0;
    }
    setTransform(m) {
      this._matrix = m && typeof m === "object" ? [+(m.a ?? 1), +(m.b ?? 0), +(m.c ?? 0), +(m.d ?? 1), +(m.e ?? 0), +(m.f ?? 0)] : null;
      this._ver++;
    }
    _define() { return ["pattern", this._id, ...this._image, this._matrix]; }
    _style() { return { pattern: this._id }; }
  }
  // The pixels of what drawImage and createPattern take: a canvas of this kind, an ImageData, or pixels with a size.
  const sourceOf = (src) => {
    if (!src) return null;
    const px = typeof src._readPixels === "function" ? src._readPixels() : (src.pixels || src.data);
    const w = src.width | 0, h = src.height | 0;
    if (!px || w <= 0 || h <= 0 || px.length < w * h * 4) return null;
    return { w, h, px: px instanceof Uint8Array || px instanceof Uint8ClampedArray ? px : new Uint8Array(px.buffer, px.byteOffset, px.byteLength) };
  };
  const STATE = { fillStyle: "#000000", strokeStyle: "#000000", globalAlpha: 1, globalCompositeOperation: "source-over", lineWidth: 1, lineCap: "butt",
    lineJoin: "miter", miterLimit: 10, lineDashOffset: 0, shadowColor: "rgba(0, 0, 0, 0)", shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
    font: "10px sans-serif", textAlign: "start", textBaseline: "alphabetic", imageSmoothingEnabled: true, imageSmoothingQuality: "low",
    direction: "inherit", letterSpacing: "0px", wordSpacing: "0px", fontKerning: "auto", filter: "none" };
  // (What a line of text is measured by.)
  const TEXT_STATE = ["font", "textAlign", "textBaseline", "direction", "letterSpacing", "wordSpacing", "fontKerning"];
  class Canvas2DContext {
    constructor(canvas) {
      this.canvas = canvas;
      this._resetState();
    }
    _resetState() {
      this._s = { ...STATE, lineDash: [], m: [1, 0, 0, 1, 0, 0] };
      this._stack = [];
    }
    _push(cmd) { this.canvas._cmds.push(cmd); }
    // A style as the host takes it: a CSS colour, or a gradient's or pattern's number (defined to this canvas first).
    _style(v) {
      if (!(v instanceof CanvasGradient || v instanceof CanvasPattern)) return String(v);
      if (this.canvas._defs.get(v._id) !== v._ver) {
        this.canvas._defs.set(v._id, v._ver);
        this._push(v._define());
      }
      return v._style();
    }
    // (A gradient may have gained stops since it was set as the style: sent again before it paints.)
    _prep(key) {
      const v = this._s[key];
      if ((v instanceof CanvasGradient || v instanceof CanvasPattern) && this.canvas._defs.get(v._id) !== v._ver) this._push([key, this._style(v)]);
    }
    get fillStyle() { return this._s.fillStyle; }
    set fillStyle(v) { if (v != null) { this._s.fillStyle = v; this._push(["fillStyle", this._style(v)]); } }
    get strokeStyle() { return this._s.strokeStyle; }
    set strokeStyle(v) { if (v != null) { this._s.strokeStyle = v; this._push(["strokeStyle", this._style(v)]); } }
    save() {
      this._stack.push({ ...this._s, lineDash: this._s.lineDash.slice(), m: this._s.m.slice() });
      this._push(["save"]);
    }
    restore() {
      const p = this._stack.pop();
      if (p) { this._s = p; this._push(["restore"]); }
    }
    reset() {
      this._resetState();
      this.canvas._clear();
    }
    _mul(a, b, c, d, e, f) {
      const m = this._s.m;
      this._s.m = [m[0] * a + m[2] * b, m[1] * a + m[3] * b, m[0] * c + m[2] * d, m[1] * c + m[3] * d, m[0] * e + m[2] * f + m[4], m[1] * e + m[3] * f + m[5]];
    }
    scale(x, y) { this._mul(+x, 0, 0, +y, 0, 0); this._push(["scale", +x, +y]); }
    rotate(a) { const s = Math.sin(+a), c = Math.cos(+a); this._mul(c, s, -s, c, 0, 0); this._push(["rotate", +a]); }
    translate(x, y) { this._mul(1, 0, 0, 1, +x, +y); this._push(["translate", +x, +y]); }
    transform(a, b, c, d, e, f) { this._mul(+a, +b, +c, +d, +e, +f); this._push(["transform", +a, +b, +c, +d, +e, +f]); }
    setTransform(a, b, c, d, e, f) {
      const m = a && typeof a === "object" ? [+(a.a ?? 1), +(a.b ?? 0), +(a.c ?? 0), +(a.d ?? 1), +(a.e ?? 0), +(a.f ?? 0)] : a === undefined ? [1, 0, 0, 1, 0, 0] : [+a, +b, +c, +d, +e, +f];
      if (m.every(Number.isFinite)) { this._s.m = m; this._push(["setTransform", ...m]); }
    }
    resetTransform() { this.setTransform(1, 0, 0, 1, 0, 0); }
    getTransform() {
      const [a, b, c, d, e, f] = this._s.m;
      return { a, b, c, d, e, f, m11: a, m12: b, m21: c, m22: d, m41: e, m42: f, is2D: true, isIdentity: a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0 };
    }
    setLineDash(seg) {
      const d = Array.isArray(seg) ? seg.map(Number) : [];
      if (d.every((v) => Number.isFinite(v) && v >= 0)) { this._s.lineDash = d.length % 2 ? d.concat(d) : d; this._push(["setLineDash", this._s.lineDash]); }
    }
    getLineDash() { return this._s.lineDash.slice(); }
    createLinearGradient(x0, y0, x1, y1) { return new CanvasGradient("linearGrad", [+x0, +y0, +x1, +y1]); }
    createRadialGradient(x0, y0, r0, x1, y1, r1) { return new CanvasGradient("radialGrad", [+x0, +y0, +r0, +x1, +y1, +r1]); }
    createConicGradient(angle, x, y) { return new CanvasGradient("conicGrad", [+angle, +x, +y]); }
    createPattern(image, repetition) {
      const src = sourceOf(image);
      const rep = repetition == null || repetition === "" ? "repeat" : String(repetition);
      if (!["repeat", "repeat-x", "repeat-y", "no-repeat"].includes(rep)) throw new SyntaxError(`createPattern: '${rep}' is not a repetition`);
      return src ? new CanvasPattern(src.w, src.h, src.px, rep) : null;
    }
    clearRect(x, y, w, h) { this._push(["clearRect", +x, +y, +w, +h]); }
    fillRect(x, y, w, h) { this._prep("fillStyle"); this._push(["fillRect", +x, +y, +w, +h]); }
    strokeRect(x, y, w, h) { this._prep("strokeStyle"); this._push(["strokeRect", +x, +y, +w, +h]); }
    beginPath() { this._push(["beginPath"]); }
    closePath() { this._push(["closePath"]); }
    moveTo(x, y) { this._push(["moveTo", +x, +y]); }
    lineTo(x, y) { this._push(["lineTo", +x, +y]); }
    quadraticCurveTo(cx, cy, x, y) { this._push(["quadraticCurveTo", +cx, +cy, +x, +y]); }
    bezierCurveTo(c1x, c1y, c2x, c2y, x, y) { this._push(["bezierCurveTo", +c1x, +c1y, +c2x, +c2y, +x, +y]); }
    arcTo(x1, y1, x2, y2, r) { this._push(["arcTo", +x1, +y1, +x2, +y2, +r]); }
    rect(x, y, w, h) { this._push(["rect", +x, +y, +w, +h]); }
    roundRect(x, y, w, h, radii = 0) {
      let r;
      const val = (v) => (v && typeof v === "object" ? [+(v.x ?? 0), +(v.y ?? 0)] : [+v, +v]);
      if (Array.isArray(radii)) {
        const a = radii.map(val);
        if (a.length === 1) r = [a[0][0], a[0][1], a[0][0], a[0][1], a[0][0], a[0][1], a[0][0], a[0][1]];
        else if (a.length === 2) r = [a[0][0], a[0][1], a[1][0], a[1][1], a[0][0], a[0][1], a[1][0], a[1][1]];
        else if (a.length === 3) r = [a[0][0], a[0][1], a[1][0], a[1][1], a[2][0], a[2][1], a[1][0], a[1][1]];
        else r = [a[0][0], a[0][1], a[1][0], a[1][1], a[2][0], a[2][1], a[3][0], a[3][1]];
      } else {
        const p = val(radii);
        r = [p[0], p[1], p[0], p[1], p[0], p[1], p[0], p[1]];
      }
      this._push(["roundRect", +x, +y, +w, +h, r]);
    }
    arc(x, y, r, s, e, ccw = false) { this._push(["arc", +x, +y, +r, +s, +e, !!ccw]); }
    ellipse(x, y, rx, ry, rot, s, e, ccw = false) { this._push(["ellipse", +x, +y, +rx, +ry, +rot, +s, +e, !!ccw]); }
    fill(rule) { this._prep("fillStyle"); this._push(typeof rule === "string" ? ["fill", rule] : ["fill"]); }
    stroke() { this._prep("strokeStyle"); this._push(["stroke"]); }
    clip(rule) { this._push(typeof rule === "string" ? ["clip", rule] : ["clip"]); }
    fillText(text, x, y, maxW) {
      this._prep("fillStyle");
      this._push(maxW === undefined ? ["fillText", String(text), +x, +y] : ["fillText", String(text), +x, +y, +maxW]);
    }
    strokeText(text, x, y, maxW) {
      this._prep("strokeStyle");
      this._push(maxW === undefined ? ["strokeText", String(text), +x, +y] : ["strokeText", String(text), +x, +y, +maxW]);
    }
    measureText(text) {
      const v = JSON.parse(__host_text_metrics(JSON.stringify(TEXT_STATE.map((key) => [key, this._s[key]])), String(text)));
      return { width: v[0], actualBoundingBoxLeft: v[1], actualBoundingBoxRight: v[2], fontBoundingBoxAscent: v[3], fontBoundingBoxDescent: v[4],
        actualBoundingBoxAscent: v[5], actualBoundingBoxDescent: v[6], emHeightAscent: v[7], emHeightDescent: v[8],
        hangingBaseline: v[9], alphabeticBaseline: v[10], ideographicBaseline: v[11] };
    }
    createImageData(w, h) {
      return typeof w === "object" && w ? new ImageData(w.width, w.height) : new ImageData(w, h);
    }
    getImageData(sx, sy, sw, sh) {
      const px = this.canvas._readPixels();
      const cw = this.canvas.width, ch = this.canvas.height;
      const x0 = sx | 0, y0 = sy | 0, w = Math.max(1, sw | 0), h = Math.max(1, sh | 0);
      const out = new Uint8ClampedArray(w * h * 4);
      for (let row = 0; row < h; row++) {
        const yy = y0 + row;
        if (yy < 0 || yy >= ch) continue;
        for (let col = 0; col < w; col++) {
          const xx = x0 + col;
          if (xx < 0 || xx >= cw) continue;
          const si = (yy * cw + xx) * 4, di = (row * w + col) * 4;
          out[di] = px[si]; out[di + 1] = px[si + 1]; out[di + 2] = px[si + 2]; out[di + 3] = px[si + 3];
        }
      }
      return new ImageData(out, w, h);
    }
    putImageData(img, dx, dy, dirtyX = 0, dirtyY = 0, dirtyW, dirtyH) {
      const px = this.canvas._readPixels();
      const cw = this.canvas.width, ch = this.canvas.height;
      const sw = img.width | 0, sh = img.height | 0;
      const xStart = dirtyX | 0, yStart = dirtyY | 0;
      const w = dirtyW === undefined ? sw - xStart : (dirtyW | 0);
      const h = dirtyH === undefined ? sh - yStart : (dirtyH | 0);
      for (let row = 0; row < h; row++) {
        const sy = yStart + row, ty = (dy | 0) + sy;
        if (sy < 0 || sy >= sh || ty < 0 || ty >= ch) continue;
        for (let col = 0; col < w; col++) {
          const sx = xStart + col, tx = (dx | 0) + sx;
          if (sx < 0 || sx >= sw || tx < 0 || tx >= cw) continue;
          const si = (sy * sw + sx) * 4, di = (ty * cw + tx) * 4;
          px[di] = img.data[si]; px[di + 1] = img.data[si + 1]; px[di + 2] = img.data[si + 2]; px[di + 3] = img.data[si + 3];
        }
      }
      // (Written here: the host's canvas takes these pixels before its next commands.)
      this.canvas._written = true;
    }
    drawImage(image, a, b, c, d, e, f, g, h) {
      const src = sourceOf(image);
      if (!src) return;
      let sx = 0, sy = 0, sW = src.w, sH = src.h, dx = +a, dy = +b, dw = src.w, dh = src.h;
      if (e !== undefined) { sx = +a; sy = +b; sW = +c; sH = +d; dx = +e; dy = +f; dw = +g; dh = +h; }
      else if (c !== undefined) { dw = +c; dh = +d; }
      this._push(["drawImage", src.w, src.h, __host_base64_encode(src.px), sx, sy, sW, sH, dx, dy, dw, dh]);
    }
  }
  // The scalar state: each a property that is kept for its getter and sent as a command of its name.
  for (const [key, valid] of Object.entries({
    globalAlpha: (v) => typeof v === "number" && v >= 0 && v <= 1, globalCompositeOperation: (v) => typeof v === "string",
    lineWidth: (v) => Number.isFinite(v) && v > 0, lineCap: (v) => ["butt", "round", "square"].includes(v), lineJoin: (v) => ["miter", "round", "bevel"].includes(v),
    miterLimit: (v) => Number.isFinite(v) && v > 0, lineDashOffset: Number.isFinite, shadowColor: (v) => typeof v === "string",
    shadowBlur: (v) => Number.isFinite(v) && v >= 0, shadowOffsetX: Number.isFinite, shadowOffsetY: Number.isFinite,
    textAlign: (v) => ["start", "end", "left", "right", "center"].includes(v), textBaseline: (v) => ["alphabetic", "top", "hanging", "middle", "ideographic", "bottom"].includes(v),
    imageSmoothingEnabled: (v) => typeof v === "boolean", imageSmoothingQuality: (v) => ["low", "medium", "high"].includes(v),
    direction: (v) => ["ltr", "rtl", "inherit"].includes(v), fontKerning: (v) => ["auto", "normal", "none"].includes(v),
    letterSpacing: (v) => typeof v === "string", wordSpacing: (v) => typeof v === "string", filter: (v) => typeof v === "string",
  })) {
    Object.defineProperty(Canvas2DContext.prototype, key, {
      get() { return this._s[key]; },
      // (A value the property does not take is ignored, as a canvas does.)
      set(v) { if (valid(v)) { this._s[key] = v; this._push([key, v]); } },
    });
  }
  // (The font: kept as the host serializes it, and ignored when the host says it is no CSS font.)
  Object.defineProperty(Canvas2DContext.prototype, "font", {
    get() { return this._s.font; },
    set(v) {
      const font = __host_font(String(v));
      if (font != null) { this._s.font = font; this._push(["font", font]); }
    },
  });
  class OffscreenCanvas {
    constructor(width = 300, height = 150) {
      this._id = nextId++;
      this._w = Math.max(1, width | 0);
      this._h = Math.max(1, height | 0);
      this._ctx = null;
      this._clear();
      gone?.register(this, this._id);
    }
    // A new canvas's pixels and state, on this side and (with the next commands) the host's.
    _clear() {
      this._cmds = [];
      this._pixels = null;
      this._fresh = true;
      this._written = false;
      this._defs = new Map();
    }
    get width() { return this._w; }
    set width(v) { this._w = Math.max(1, v | 0); this._clear(); this._ctx?._resetState(); }
    get height() { return this._h; }
    set height(v) { this._h = Math.max(1, v | 0); this._clear(); this._ctx?._resetState(); }
    getContext(kind) {
      if (kind === "2d") return (this._ctx ??= new Canvas2DContext(this));
      return null;
    }
    _readPixels() {
      if (this._cmds.length > 0 || !this._pixels || this._written) {
        const json = this._cmds.length > 0 ? JSON.stringify(this._cmds) : "";
        let px = __host_canvas2d(this._id, this._w, this._h, this._fresh, this._written ? this._pixels : null, json);
        // (The host did not keep the canvas: sent anew with the pixels held here. Its state is a new canvas's.)
        if (px == null) px = __host_canvas2d(this._id, this._w, this._h, true, this._pixels, json);
        this._cmds = [];
        this._fresh = this._written = false;
        this._pixels = px;
      }
      return this._pixels;
    }
  }
  globalThis.ImageData = ImageData;
  globalThis.OffscreenCanvas = OffscreenCanvas;
  globalThis.HTMLCanvasElement = OffscreenCanvas;
  if (!globalThis.document) {
    globalThis.document = {
      createElement(tag) {
        if (String(tag).toLowerCase() === "canvas") return new OffscreenCanvas(300, 150);
        return { tagName: String(tag).toUpperCase(), style: {}, setAttribute() {}, getAttribute() { return null; }, appendChild(c) { return c; }, remove() {} };
      },
      body: { style: {}, appendChild(c) { return c; } },
    };
  }
})();
"##;

/// Where the game's `console.*` lines go besides stderr (the client's log panel and dev server): `set_log_sink`.
static LOG_SINK: std::sync::RwLock<Option<fn(&str, &str)>> = std::sync::RwLock::new(None);

/// Also hands every game log line (`level`, `text`) to `sink` (one per process; None removes it).
pub fn set_log_sink(sink: Option<fn(&str, &str)>) {
    if let Ok(mut s) = LOG_SINK.write() {
        *s = sink;
    }
}

/// The game code a session runs: a one-script bundle (tools/bundle-game.ts), or a game module on the runtime module
/// (`ScriptHost::from_modules`, the cloud's layout).
pub enum GameCode<'a> {
    Bundle(&'a str),
    Modules { game: &'a str, runtime: &'a str },
}

/// Time budgets per entry point (ms): building a scene may take a while, events and frames may not.
pub(crate) const SETUP_MS: u64 = 120_000;
pub(crate) const EVENT_MS: u64 = 1_000;
pub(crate) const FRAME_MS: u64 = 50;

/// The host channel's queue (`__host_post`): the most messages it holds until the app takes them (a session nobody
/// drains, a render node's, keeps the first of them and drops the rest), and the most bytes of one.
const MAX_POSTS: usize = 1024;
pub(crate) const MAX_POST_BYTES: usize = 1 << 20;
/// A `store.write` carries a file (docs/RUNTIME.md "Files": at most 64 MiB, in base64): the most bytes of one, and of
/// the whole queue.
pub(crate) const MAX_STORE_WRITE_BYTES: usize = 96 << 20;
const MAX_QUEUE_BYTES: usize = 192 << 20;

/// The asset root scene code may read files under (`__engine.readAsset`): set by the host before a game loads.
static ASSET_ROOT: std::sync::RwLock<Option<std::path::PathBuf>> = std::sync::RwLock::new(None);

/// Where `__engine.readAsset` reads (the host's `--assets`).
pub fn set_asset_root(root: &std::path::Path) {
    *ASSET_ROOT.write().unwrap() = Some(root.to_path_buf());
    // Fonts for the script's canvases and the HUD: the game's (`<assets>/fonts/*.ttf|otf|ttc`) and the host's
    // (`THREERT_FONTS`, a directory). Text that names one of their families is drawn with it on every platform, so a
    // sign reads the same in a window on a Mac and from a render node that has no fonts of its own.
    for dir in [Some(root.join("fonts")), std::env::var_os("THREERT_FONTS").map(std::path::PathBuf::from)].into_iter().flatten().filter(|d| d.is_dir()) {
        crate::canvas2d::add_fonts(&dir);
    }
}

/// `__engine.readAsset(path)`: a file under the asset root, whole, as an ArrayBuffer (a streamed city's tiles, baked data
/// a game reads as it goes). Relative paths only, no `..`: nothing outside the root.
pub(crate) fn read_asset(path: &str, range: Option<(u64, usize)>) -> anyhow::Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    let p = std::path::Path::new(path);
    anyhow::ensure!(p.is_relative() && !p.components().any(|c| matches!(c, std::path::Component::ParentDir)), "readAsset: {path}: a relative path under the asset root");
    let root = ASSET_ROOT.read().unwrap().clone().unwrap_or_else(|| std::path::PathBuf::from("."));
    let full = root.join(p);
    match range {
        None => std::fs::read(&full).map_err(|e| anyhow::anyhow!("readAsset: {path}: {e}")),
        // (a part of it: a streamed cell's next meshes, without reading the rest)
        Some((offset, length)) => {
            let mut f = std::fs::File::open(&full).map_err(|e| anyhow::anyhow!("readAsset: {path}: {e}"))?;
            f.seek(SeekFrom::Start(offset))?;
            let mut buf = vec![0u8; length];
            f.read_exact(&mut buf).map_err(|e| anyhow::anyhow!("readAsset: {path} [{offset}, +{length}]: {e}"))?;
            Ok(buf)
        }
    }
}

/// The type of a message's JSON text, read without building the rest of it.
fn post_type(text: &str) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Typed {
        t: String,
    }
    serde_json::from_str::<Typed>(text).ok().map(|m| m.t)
}

/// Validates and enqueues a `host.post` JSON text onto `posts`; returns `Err(most_allowed_bytes)` when oversized.
pub(crate) fn engine_post_allowed(posts: &Rc<RefCell<Vec<String>>>, text: String) -> std::result::Result<bool, usize> {
    if text.len() > MAX_POST_BYTES && (text.len() > MAX_STORE_WRITE_BYTES || post_type(&text).as_deref() != Some("store.write")) {
        let most = if text.len() > MAX_STORE_WRITE_BYTES { MAX_STORE_WRITE_BYTES } else { MAX_POST_BYTES };
        return Err(most);
    }
    let mut q = posts.borrow_mut();
    let room = q.len() < MAX_POSTS && q.iter().map(String::len).sum::<usize>() + text.len() <= MAX_QUEUE_BYTES;
    if room {
        q.push(text);
    }
    Ok(room)
}

/// Worker-thread GLB parse + triangle preparation (`__engine.preloadModel`).
/// The asset root (`set_asset_root`; the working directory before a host named one).
pub(crate) fn asset_root() -> std::path::PathBuf {
    ASSET_ROOT.read().unwrap().clone().unwrap_or_else(|| std::path::PathBuf::from("."))
}

pub(crate) fn preload_model(uri: &str, sets_json: Option<&str>) -> bool {
    let p = std::path::Path::new(uri);
    if !p.is_relative() || p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return false;
    }
    let sets: Vec<Option<Vec<String>>> = match sets_json {
        Some(j) => match serde_json::from_str(j) {
            Ok(v) => v,
            Err(_) => return false,
        },
        None => vec![],
    };
    let root = ASSET_ROOT.read().unwrap().clone().unwrap_or_else(|| std::path::PathBuf::from("."));
    let uri = uri.to_string();
    rayon::spawn(move || {
        if crate::scene::model_gltf(&uri, &root).is_err() {
            return;
        }
        for nodes in sets {
            let _ = crate::scene::prepare_triangles(&uri, &root, nodes);
        }
    });
    true
}

/// The most engine time one entry into the script (a frame, an event, setup) is lent, µs: past it the time the engine
/// spends in voxel calls counts against the script's budget again. 250 ms: the largest single edit measured on the
/// benchmark level, the 30 x 30 m cut, takes 115 ms of engine time, so two of those fit; a frame that spends more in
/// the engine than that is a hitch of a quarter of a second whatever the script does, and a script that keeps asking
/// is then ended at its budget like one that spins.
pub(crate) const LEND_US: u64 = 250_000;

/// The script's clock for one entry: its deadline in µs since the host's epoch (0: none), checked by the interrupt
/// handler, and the engine time lent to it so far.
struct Budget {
    epoch: Instant,
    deadline: AtomicU64,
    lent: AtomicU64,
}

impl Budget {
    /// Past the deadline (with what was lent): the script's time is up.
    fn up(&self) -> bool {
        let d = self.deadline.load(Ordering::Relaxed);
        d != 0 && self.epoch.elapsed().as_micros() as u64 > d
    }

    /// Engine time of `took` µs is lent to the entry running now: its deadline moves by that, by what is left of
    /// `LEND_US` when the entry has been lent nearly all of it, and by nothing after.
    fn lend(&self, took: u64) {
        let give = took.min(LEND_US.saturating_sub(self.lent.load(Ordering::Relaxed)));
        // (0: no deadline is set, and none is made.)
        if give > 0 && self.deadline.try_update(Ordering::Relaxed, Ordering::Relaxed, |d| (d != 0).then_some(d + give)).is_ok() {
            self.lent.fetch_add(give, Ordering::Relaxed);
        }
    }
}

/// The engine's time inside a voxel call is not the script's: when the call returns (or throws), the deadline moves
/// by the time it took, as it was, up to `LEND_US` in all for the entry. (A cut through a hundred voxel bodies takes
/// 50 ms and more; without this the script that asked for it would be ended at its next statement, the rest of its
/// frame lost.) A script that spins, or loops on cheap calls, is ended as before.
///
/// A voxel call made when the time is already up throws "interrupted" at once: the script engine looks at its
/// deadline only every so many of its own operations, and a loop whose every turn is a call of some milliseconds
/// makes few of those (it ran for seconds past its budget before).
struct Lent<'a>(&'a Budget, Instant);

impl<'a> Lent<'a> {
    fn new(ctx: &Ctx<'_>, budget: &'a Budget) -> rquickjs::Result<Self> {
        if budget.up() {
            return Err(fail(ctx, anyhow!("interrupted (the script's time is up)")));
        }
        Ok(Lent(budget, Instant::now()))
    }
}

impl Drop for Lent<'_> {
    fn drop(&mut self) {
        self.0.lend(self.1.elapsed().as_micros() as u64);
    }
}

/// The promises rejected with no handler in the entry running now, each with its reason: one that gets a handler
/// before the entry's jobs have all run is taken off again, and what is left then is reported (`ScriptHost::enter`).
/// They are kept alive here, and none outlives its entry. Past `MAX_TRACKED` of them at once (a script that rejects
/// without end) the rest are only counted.
#[derive(Default)]
struct Rejections {
    list: Vec<(Persistent<Value<'static>>, Persistent<Value<'static>>)>,
    more: usize,
}
type Rejected = Rc<RefCell<Rejections>>;

/// The most unhandled rejections one entry reports by their reasons (the rest are counted), and the most it tracks.
const MAX_REJECTIONS: usize = 8;
const MAX_TRACKED: usize = 4096;

/// A line of the engine's about the game (a scene that does not compile as written): to the game's log, as `console.*`.
pub fn engine_log(level: &str, msg: &str) {
    game_log(level, msg);
}

/// A game log line (`console.*`, an unhandled rejection): stderr, and the sink if there is one.
pub(crate) fn game_log(level: &str, msg: &str) {
    eprintln!("[game{}] {msg}", if level == "info" { String::new() } else { format!(" {level}") });
    if let Some(sink) = LOG_SINK.read().ok().and_then(|s| *s) {
        sink(level, msg);
    }
}

/// A rejection's reason as one line: what `String(reason)` says (an error's name and message), and where an error
/// was thrown (the first line of its stack).
fn reason_text<'js>(ctx: &Ctx<'js>, reason: &Value<'js>) -> String {
    let Ok(Coerced(text)) = reason.get::<Coerced<String>>() else {
        // (Its `toString` threw, or the entry's time was up.)
        ctx.catch();
        return "a value that cannot be shown".into();
    };
    let stack = reason.as_object().and_then(|o| o.get::<_, Option<String>>("stack").unwrap_or_else(|_| {
        ctx.catch();
        None
    }));
    match stack.as_deref().and_then(|s| s.lines().map(str::trim).find(|l| !l.is_empty() && *l != text)) {
        Some(at) => format!("{text} ({at})"),
        None => text,
    }
}

struct QuickJsHost {
    rt: Runtime,
    ctx: Context,
    /// The deadline of the entry running now and the engine time lent to it (`Budget`).
    budget: Arc<Budget>,
    epoch: Instant,
    /// The promises rejected with no handler in the entry running now (`Rejected`); empty between entries.
    rejected: Rejected,
}

impl Drop for QuickJsHost {
    fn drop(&mut self) {
        // (Values of the script engine must be gone before its runtime is.)
        self.rejected.borrow_mut().list.clear();
    }
}

enum Backend {
    QuickJs(QuickJsHost),
    #[cfg(target_os = "macos")]
    Jsc(crate::jsc_host::JscHost),
}

pub struct ScriptHost {
    backend: Backend,
    /// `describe()`: handlers, keys, whether the game has a frame script.
    pub info: serde_json::Value,
    /// The engine's world the scene code edits through `__engine`.
    pub world: Rc<RefCell<World>>,
    /// The voxel engine's objects (`__engine.voxelLevel` / `voxelExplode`; renderer/src/voxel.rs).
    pub voxels: Rc<RefCell<crate::voxel::VoxelWorld>>,
    /// The physics world (`__engine.physics`; renderer/src/physics.rs): None until scene code makes a physics call.
    pub physics: Rc<RefCell<Option<crate::physics::PhysicsWorld>>>,
    rendering: crate::live::RenderingControl,
    /// What the game posted for the app (`host.post`: JSON texts), until `take_posts`.
    posts: Rc<RefCell<Vec<String>>>,
}

pub struct EventOut {
    pub log: Vec<String>,
    pub seq: i64,
    pub ms: f64,
}

fn host<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<Object<'js>> {
    ctx.globals().get("__threert")
}

/// A JS value as JSON (descriptor objects of the engine API).
fn to_json(v: &Value) -> rquickjs::Result<serde_json::Value> {
    use rquickjs::Type;
    Ok(match v.type_of() {
        Type::Bool => serde_json::Value::Bool(v.as_bool().unwrap_or(false)),
        Type::Int => serde_json::json!(v.as_int().unwrap_or(0)),
        Type::Float => serde_json::Number::from_f64(v.as_float().unwrap_or(0.0)).map_or(serde_json::Value::Null, serde_json::Value::Number),
        Type::String => serde_json::Value::String(v.as_string().map(|s| s.to_string()).transpose()?.unwrap_or_default()),
        Type::Array => {
            let a = v.as_array().expect("array");
            serde_json::Value::Array(a.iter::<Value>().map(|x| x.and_then(|x| to_json(&x))).collect::<rquickjs::Result<_>>()?)
        }
        Type::Object => {
            let o = v.as_object().expect("object");
            let mut m = serde_json::Map::new();
            for k in o.keys::<String>() {
                let k = k?;
                let x: Value = o.get(&k)?;
                if !x.is_undefined() {
                    m.insert(k, to_json(&x)?);
                }
            }
            serde_json::Value::Object(m)
        }
        _ => serde_json::Value::Null,
    })
}

fn fail(ctx: &Ctx, e: anyhow::Error) -> rquickjs::Error {
    Exception::throw_message(ctx, &format!("{e:#}"))
}

/// One call's arguments out of QuickJS (hostfn.rs `Args`), and whether a typed array's memory has been handed out
/// (after which no descriptor is read: that may run script).
struct QjsArgs<'a, 'js>(&'a [Value<'js>], std::cell::Cell<bool>);

impl<'js> QjsArgs<'_, 'js> {
    fn get(&self, i: usize, what: &'static str) -> hostfn::Result<&Value<'js>> {
        self.0.get(i).ok_or(hostfn::Error::Arg(i, what))
    }

}

/// `QjsArgs::$name(i, what)`: the elements of typed array `i` (a `TypedArray<$t>`) as the call may read them: the
/// array's own memory, which the argument keeps alive. (Nothing moves it while a function holds it: a function reads
/// its descriptors, which may run a getter of the script's, before its arrays. hostfn.rs `Args`.)
macro_rules! typed_array {
    ($name:ident, $t:ty) => {
        fn $name(&self, i: usize, what: &'static str) -> hostfn::Result<&[$t]> {
            let a = TypedArray::<$t>::from_value(self.get(i, what)?.clone()).map_err(|_| hostfn::Error::Arg(i, what))?;
            self.1.set(true);
            let s: &[$t] = a.as_ref();
            // SAFETY: the slice is the array's buffer, owned by the value in `self.0` for as long as `self` is borrowed.
            Ok(unsafe { std::slice::from_raw_parts(s.as_ptr(), s.len()) })
        }
    };
}

impl QjsArgs<'_, '_> {
    typed_array!(f32_array, f32);
    typed_array!(u32_array, u32);
    typed_array!(u8_array, u8);
}

impl hostfn::Args for QjsArgs<'_, '_> {
    fn absent(&self, i: usize) -> bool {
        self.0.get(i).is_none_or(|v| v.is_undefined() || v.is_null())
    }
    fn num(&self, i: usize) -> hostfn::Result<f64> {
        self.get(i, "a number")?.as_number().ok_or(hostfn::Error::Arg(i, "a number"))
    }
    fn bool(&self, i: usize) -> hostfn::Result<bool> {
        self.get(i, "a boolean")?.as_bool().ok_or(hostfn::Error::Arg(i, "a boolean"))
    }
    fn string(&self, i: usize) -> hostfn::Result<String> {
        self.get(i, "a string")?.as_string().and_then(|s| s.to_string().ok()).ok_or(hostfn::Error::Arg(i, "a string"))
    }
    fn json(&self, i: usize) -> hostfn::Result<serde_json::Value> {
        if self.1.get() {
            return Err(hostfn::Error::Other(anyhow!("a descriptor read after a typed array (hostfn.rs `Args`)")));
        }
        self.0.get(i).map_or(Ok(serde_json::Value::Null), |v| to_json(v).map_err(|_| hostfn::Error::Arg(i, "a descriptor")))
    }
    fn f32s(&self, i: usize) -> hostfn::Result<&[f32]> {
        self.f32_array(i, "a Float32Array")
    }
    fn u32s(&self, i: usize) -> hostfn::Result<&[u32]> {
        self.u32_array(i, "a Uint32Array")
    }
    fn bytes(&self, i: usize) -> hostfn::Result<&[u8]> {
        const WHAT: &str = "a Uint8Array";
        if let Ok(whole) = self.u8_array(i, WHAT) {
            return Ok(whole);
        }
        // (A Uint8ClampedArray, `ImageData.data`: by its buffer and the part of it that is the array's.)
        let part = self.get(i, WHAT)?.as_object().and_then(|o| {
            let (buf, off, len) = (o.get::<_, rquickjs::ArrayBuffer>("buffer").ok()?, o.get::<_, usize>("byteOffset").ok()?, o.get::<_, usize>("byteLength").ok()?);
            let raw = buf.as_bytes()?;
            self.1.set(true);
            // SAFETY: as `typed_array`: the buffer is the argument's.
            (off.saturating_add(len) <= raw.len()).then(|| unsafe { std::slice::from_raw_parts(raw.as_ptr().add(off), len) })
        });
        part.ok_or(hostfn::Error::Arg(i, WHAT))
    }
}

/// A host function's failure as the exception the script catches.
fn thrown(ctx: &Ctx, name: &str, e: hostfn::Error) -> rquickjs::Error {
    match e.describe(name) {
        (Some("TypeError"), m) => Exception::throw_type(ctx, &m),
        (Some(_), m) => Exception::throw_range(ctx, &m),
        (None, m) => Exception::throw_message(ctx, &m),
    }
}

/// The host's functions (hostfn.rs) as QuickJS's: `fns` set on `target`, each named `prefix` + its name in what it
/// throws. One that lends its time does so here (`Lent`), whichever function it is.
fn install<'js>(ctx: &Ctx<'js>, target: &Object<'js>, prefix: &'static str, fns: Vec<hostfn::HostFn>, budget: &Arc<Budget>) -> rquickjs::Result<()> {
    use rquickjs::IntoJs;
    for f in fns {
        let (name, budget) = (f.name, budget.clone());
        let call = move |ctx: Ctx<'js>, args: rquickjs::function::Rest<Value<'js>>| -> rquickjs::Result<Value<'js>> {
            let _lent = if f.lends { Some(Lent::new(&ctx, &budget)?) } else { None };
            match (f.call)(&QjsArgs(&args.0, Default::default())).map_err(|e| thrown(&ctx, &format!("{prefix}{}", f.name), e))? {
                hostfn::Ret::None => Ok(Value::new_undefined(ctx)),
                hostfn::Ret::Bool(b) => b.into_js(&ctx),
                hostfn::Ret::Num(n) => n.into_js(&ctx),
                hostfn::Ret::Str(s) => s.into_js(&ctx),
                hostfn::Ret::F32s(v) => TypedArray::<f32>::new(ctx, v).map(TypedArray::into_value),
                hostfn::Ret::Bytes(v) => TypedArray::<u8>::new(ctx, v).map(TypedArray::into_value),
                hostfn::Ret::Buffer(v) => rquickjs::ArrayBuffer::new(ctx, v).map(rquickjs::ArrayBuffer::into_value),
            }
        };
        target.set(name, Function::new(ctx.clone(), call)?)?;
    }
    Ok(())
}

/// Entry of a game given as ES modules: the game (or a scene module) on the node host of the runtime module.
const MODULE_ENTRY: &str = r#"
import game from "game.js";
import { defineGame, installNodeHost } from "threert-runtime.js";
installNodeHost(typeof game === "function" ? defineGame({ state: {}, setup: () => game(), handlers: {} }) : game);
"#;

impl ScriptHost {
    /// Loads a game bundle: one script, game + runtime (tools/bundle-game.ts); it installs `globalThis.__threert`.
    /// On macOS, runs on Apple's system JavaScriptCore JIT (`JavaScriptCore.framework`) by default; set
    /// `THREERT_JS=quickjs` for the sandboxed QuickJS interpreter.
    pub fn new(bundle: &str) -> Result<ScriptHost> {
        #[cfg(target_os = "macos")]
        if std::env::var("THREERT_JS").ok().as_deref() != Some("quickjs") {
            let jsc = crate::jsc_host::JscHost::new(bundle)?;
            let info = jsc.info.clone();
            let world = jsc.world.clone();
            let voxels = jsc.voxels.clone();
            let physics = jsc.physics.clone();
            let rendering = jsc.rendering.clone();
            let posts = jsc.posts.clone();
            return Ok(ScriptHost { backend: Backend::Jsc(jsc), info, world, voxels, physics, rendering, posts });
        }
        Self::new_quickjs(bundle)
    }

    /// Loads a game bundle explicitly in the sandboxed QuickJS runtime (time-budgeted interrupt handler, memory cap).
    pub fn new_quickjs(bundle: &str) -> Result<ScriptHost> {
        Self::load(|ctx| ctx.eval::<(), _>(bundle))
    }

    /// (Tests: the cap on the script's memory, MB; `THREERT_SCRIPT_MB` outside them.)
    #[cfg(test)]
    fn set_memory_cap_mb(&self, mb: usize) {
        match &self.backend {
            Backend::QuickJs(q) => q.rt.set_memory_limit(mb << 20),
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => j.set_heap_cap_mb(mb as u64),
        }
    }

    /// Active JavaScript engine identifier (`"jsc"` or `"quickjs"`).
    pub fn engine_name(&self) -> &'static str {
        match &self.backend {
            Backend::QuickJs(_) => "quickjs",
            #[cfg(target_os = "macos")]
            Backend::Jsc(_) => "jsc",
        }
    }

    /// Loads a game as ES modules: `game.js` (agent code, importing `./threert-runtime.js`) and the runtime module
    /// (out/threert-runtime.js, `node tools/build-runtime.ts`).
    pub fn from_modules(game: &str, runtime: &str) -> Result<ScriptHost> {
        Self::load(|ctx| {
            Module::declare(ctx.clone(), "threert-runtime.js", runtime)?;
            Module::declare(ctx.clone(), "game.js", game)?;
            Module::evaluate(ctx.clone(), "threert-entry.js", MODULE_ENTRY)?.finish::<()>()
        })
    }

    fn load(code: impl for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<()>) -> Result<ScriptHost> {
        let rt = Runtime::new()?;
        // 1 GiB, or THREERT_SCRIPT_MB (a game that streams a city keeps its resident tiles' arrays)
        let mb = std::env::var("THREERT_SCRIPT_MB").ok().and_then(|v| v.parse::<usize>().ok()).unwrap_or(1024);
        rt.set_memory_limit(mb << 20);
        // QuickJS collects cycles first at 256 KB of heap, then whenever the heap is half as large again as at the last
        // collection; a collection walks every object (a streamed city: ~0.5 M of them, ~45 ms). The scene package
        // makes no cycles of its own (its objects are freed as they go), so the first collection waits for 256 MB, or
        // THREERT_SCRIPT_GC_MB; after it, QuickJS's own rule.
        let gc_mb = std::env::var("THREERT_SCRIPT_GC_MB").ok().and_then(|v| v.parse::<usize>().ok()).unwrap_or(256);
        rt.set_gc_threshold(gc_mb << 20);
        rt.set_max_stack_size(4 << 20);
        let epoch = Instant::now();
        let budget = Arc::new(Budget { epoch, deadline: AtomicU64::new(0), lent: AtomicU64::new(0) });
        let b = budget.clone();
        rt.set_interrupt_handler(Some(Box::new(move || b.up())));
        // A promise rejected with no handler is noted, and taken off again if it gets one (`then` / `catch` / `await`
        // on it later in the entry: `async` code that throws before its caller has the promise is such a case).
        let rejected = Rejected::default();
        let r = rejected.clone();
        rt.set_host_promise_rejection_tracker(Some(Box::new(move |ctx, promise, reason, handled| {
            let promise = Persistent::save(&ctx, promise);
            let mut r = r.borrow_mut();
            if handled {
                r.list.retain(|(p, _)| *p != promise);
            } else if r.list.len() < MAX_TRACKED {
                r.list.push((promise, Persistent::save(&ctx, reason)));
            } else {
                r.more += 1;
            }
        })));
        let ctx = Context::full(&rt)?;
        let world = Rc::new(RefCell::new(World::default()));
        let voxels = Rc::new(RefCell::new(crate::voxel::VoxelWorld::default()));
        let qjs = QuickJsHost { rt, ctx, budget: budget.clone(), epoch, rejected };
        let mut h = ScriptHost { backend: Backend::QuickJs(qjs), info: serde_json::Value::Null, world, voxels, physics: Default::default(), rendering: Default::default(), posts: Default::default() };
        let state = hostfn::State { world: h.world.clone(), voxels: h.voxels.clone(), physics: h.physics.clone(), rendering: h.rendering.clone(), posts: h.posts.clone(), epoch };
        let d2 = budget;
        let (info, rejections) = h.enter(SETUP_MS, |ctx| {
            // The host's globals and the engine API (hostfn.rs: each function once, for this engine and the other).
            install(ctx, &ctx.globals(), "", hostfn::globals(&state), &d2)?;
            let engine = Object::new(ctx.clone())?;
            install(ctx, &engine, "engine.", hostfn::engine(&state), &d2)?;
            ctx.globals().set("__engine", engine)?;
            ctx.eval::<(), _>(PRELUDE)?;
            code(ctx)?;
            host(ctx)?.get::<_, Function>("describe")?.call::<_, String>(())
        });
        // (A module that throws as it loads rejects its promise: the error returned says it, once.)
        let info = info?;
        for line in &rejections {
            game_log("error", line);
        }
        h.info = serde_json::from_str(&info)?;
        Ok(h)
    }

    fn qjs(&self) -> &QuickJsHost {
        match &self.backend {
            Backend::QuickJs(q) => q,
            #[cfg(target_os = "macos")]
            Backend::Jsc(_) => panic!("QuickJS internal entry called on a JavaScriptCore host"),
        }
    }

    /// Runs `f` in the engine under a time budget, then the promise jobs it left (`enter`); JS exceptions become
    /// errors with their message and stack, and the entry's unhandled rejections are error lines of the game's log.
    fn call<T>(&self, budget_ms: u64, f: impl for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<T>) -> Result<T> {
        let (r, rejections) = self.enter(budget_ms, f);
        for line in &rejections {
            game_log("error", line);
        }
        r
    }

    pub fn attach_rendering(&self, core: &mut crate::live::LiveCore) {
        core.attach_rendering_control(self.rendering.clone());
    }

    /// One entry into the script: `f` under a time budget, then the promise jobs the entry left (`run_jobs`), within
    /// the same budget, whether `f` threw or not. Returns `f`'s result (its own error first, else the jobs': the entry
    /// fails when its time is up with jobs still to run, as it does when `f` overruns) and the entry's unhandled
    /// rejections as lines for its log.
    fn enter<T>(&self, budget_ms: u64, f: impl for<'js> FnOnce(&Ctx<'js>) -> rquickjs::Result<T>) -> (Result<T>, Vec<String>) {
        let q = self.qjs();
        q.budget.lent.store(0, Ordering::Relaxed);
        q.budget.deadline.store(q.epoch.elapsed().as_micros() as u64 + budget_ms * 1000, Ordering::Relaxed);
        let r = q.ctx.with(|ctx| f(&ctx).catch(&ctx).map_err(|e| anyhow!("{e}")));
        let jobs = self.run_jobs();
        let rejections = self.take_rejections();
        q.budget.deadline.store(0, Ordering::Relaxed);
        (r.and_then(|v| jobs.map(|()| v)), rejections)
    }

    /// Runs the pending promise jobs until none is left: the callbacks of promises the entry settled, the code after
    /// an `await`, and the jobs those queue in turn. The script engine has no event loop, so without this nothing
    /// after a promise ever ran. What they changed in the scene is sent to the engine by the node host's `sync`
    /// (the entry's own sync ran before them), so the commit that follows the entry applies it.
    ///
    /// The entry's deadline holds: a job that spins is interrupted like any script, and a chain that queues itself
    /// for ever is ended here when the time is up. The jobs not run stay queued, and run after the next entry.
    fn run_jobs(&self) -> Result<()> {
        let q = self.qjs();
        loop {
            let mut ran = false;
            while q.rt.is_job_pending() {
                if q.budget.up() {
                    return Err(anyhow!("interrupted (the script's time is up with promise jobs still to run)"));
                }
                // (A job fails only on what a script cannot catch, the interrupt: what a callback throws rejects its
                // promise.)
                if q.rt.execute_pending_job().is_err() {
                    return Err(q.ctx.with(|ctx| match Err::<(), _>(rquickjs::Error::Exception).catch(&ctx) {
                        Err(e) => anyhow!("{e}"),
                        Ok(()) => anyhow!("a promise job failed"),
                    }));
                }
                ran = true;
            }
            if !ran {
                return Ok(());
            }
            // (Bundles built before `sync` existed, the scripts of tests, and a bundle still loading have none.)
            q.ctx.with(|ctx| {
                let sync = || -> rquickjs::Result<()> {
                    let Some(host) = ctx.globals().get::<_, Option<Object>>("__threert")? else { return Ok(()) };
                    match host.get::<_, Option<Function>>("sync")? {
                        Some(f) => f.call(()),
                        None => Ok(()),
                    }
                };
                sync().catch(&ctx).map_err(|e| anyhow!("{e}"))
            })?;
        }
    }

    /// The entry's unhandled rejections (promises rejected that no `then`, `catch` or `await` had taken up when the
    /// entry's jobs had run), each once, as error lines naming their reasons.
    fn take_rejections(&self) -> Vec<String> {
        let q = self.qjs();
        let Rejections { list, more } = std::mem::take(&mut *q.rejected.borrow_mut());
        if list.is_empty() {
            return Vec::new();
        }
        q.ctx.with(|ctx| {
            let more = more + list.len().saturating_sub(MAX_REJECTIONS);
            let mut lines: Vec<String> = Vec::new();
            for (k, (_promise, reason)) in list.into_iter().enumerate() {
                if k < MAX_REJECTIONS {
                    lines.push(format!("unhandled rejection: {}", reason.restore(&ctx).map_or_else(|_| "a value that cannot be shown".into(), |r| reason_text(&ctx, &r))));
                }
            }
            if more > 0 {
                lines.push(format!("unhandled rejection: {more} more in the same entry"));
            }
            lines
        })
    }

    fn call_host<T: for<'js> rquickjs::FromJs<'js>>(&self, budget_ms: u64, name: &str, args: impl for<'js> rquickjs::function::IntoArgs<'js>) -> Result<T> {
        self.call(budget_ms, |ctx| host(ctx)?.get::<_, Function>(name)?.call(args))
    }

    pub fn has_frame(&self) -> bool {
        self.info["frame"].as_bool().unwrap_or(false)
    }

    /// The input the game asked for (`pointer` in its definition): "look" (the app captures the pointer) or "free".
    /// None: the game reads no input, and the app keeps its own camera controls.
    pub fn pointer(&self) -> Option<&str> {
        self.info["pointer"].as_str()
    }

    /// The messages the game posted for the app since the last call (`host.post`), as JSON values, in order.
    pub fn take_posts(&self) -> Vec<serde_json::Value> {
        std::mem::take(&mut *self.posts.borrow_mut()).iter().filter_map(|t| serde_json::from_str(t).ok()).collect()
    }

    /// The app's messages for the game, a batch in one entry (the node host's `hostMessages`): `input` is kept for
    /// the frame script, the others go to their `host.on` listeners. Bundles built before the channel have no such
    /// entry: nothing to do then.
    pub fn host_messages(&self, messages: &[serde_json::Value]) -> Result<()> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.host_messages(messages),
            Backend::QuickJs(_) => {}
        }
        if messages.is_empty() {
            return Ok(());
        }
        let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
        let list = serde_json::Value::Array(messages.to_vec()).to_string();
        self.call(EVENT_MS, |ctx| match host(ctx)?.get::<_, Option<Function>>("hostMessages")? {
            Some(f) => f.call((list, ts)),
            None => Ok(()),
        })
    }

    /// Handler bound to a key ("R", "Space"), if any.
    pub fn handler_for_key(&self, key: &str) -> Option<String> {
        self.info["keys"][key].as_str().map(String::from)
    }

    /// The game handles events of this type: with a handler (a transaction on the state) or a world handler (`on`:
    /// it changes the scene on this node; packages/gameplay/src/world.ts).
    pub fn has_handler(&self, name: &str) -> bool {
        ["handlers", "on"].iter().any(|k| self.info[k].as_array().is_some_and(|h| h.iter().any(|x| x == name)))
    }

    /// The node host runs every frame (`frame`): the game has a frame script, or world handlers (they read the
    /// frame clock), or the scene has a physics world (its contacts and the bodies that left the world are delivered
    /// to their listeners once a frame, whoever registered them: a frame script, a world handler or setup). A scene
    /// with none of them pays nothing.
    pub fn frames(&self) -> bool {
        self.has_frame() || self.info["on"].as_array().is_some_and(|h| !h.is_empty()) || self.physics.borrow().is_some()
    }

    /// Builds and binds the scene (deterministic for a room id / seed); returns the time it took, ms.
    pub fn setup(&self, room: &str, seed: Option<u32>) -> Result<f64> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.setup(room, seed),
            Backend::QuickJs(_) => {}
        }
        let t = Instant::now();
        let _: String = self.call_host(SETUP_MS, "setup", (room, seed))?;
        Ok(t.elapsed().as_secs_f64() * 1000.0)
    }

    /// One client event on this node's own store (local play: the node is the authority).
    pub fn event(&self, kind: &str, payload: &serde_json::Value) -> Result<EventOut> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.event(kind, payload),
            Backend::QuickJs(_) => {}
        }
        let t = Instant::now();
        let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
        let (json, rejections) = self.enter(EVENT_MS, |ctx| host(ctx)?.get::<_, Function>("event")?.call::<_, String>((kind, payload.to_string(), ts)));
        let json = match json {
            Ok(json) => json,
            Err(e) => {
                for line in &rejections {
                    game_log("error", line);
                }
                return Err(e);
            }
        };
        let v: serde_json::Value = serde_json::from_str(&json)?;
        // (An event's unhandled rejections are lines of its log, as its handlers' errors are.)
        let mut log: Vec<String> = serde_json::from_value(v["log"].clone()).unwrap_or_default();
        log.extend(rejections.iter().map(|l| format!("✗ {l}")));
        Ok(EventOut { log, seq: v["seq"].as_i64().unwrap_or(-1), ms: t.elapsed().as_secs_f64() * 1000.0 })
    }

    /// State writes another authority (the room) committed.
    pub fn commit(&self, writes: &serde_json::Value, seq: i64) -> Result<()> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.commit(writes, seq),
            Backend::QuickJs(_) => {}
        }
        self.call_host::<()>(EVENT_MS, "commit", (writes.to_string(), seq))
    }

    /// Replaces the game state (a render of a room's current state).
    pub fn set_state(&self, state: &serde_json::Value, seq: i64) -> Result<()> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.set_state(state, seq),
            Backend::QuickJs(_) => {}
        }
        self.call_host::<()>(EVENT_MS, "setState", (state.to_string(), seq))
    }

    /// The committed game state and its sequence number.
    pub fn state(&self) -> Result<(serde_json::Value, i64)> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.state(),
            Backend::QuickJs(_) => {}
        }
        let s: String = self.call_host(EVENT_MS, "state", ())?;
        let v: serde_json::Value = serde_json::from_str(&s)?;
        Ok((v["state"].clone(), v["seq"].as_i64().unwrap_or(0)))
    }

    /// Sets the frame script's clock to `t` (s) and shows the scene settled at that moment (an offline render at a scene
    /// time; frames from there advance it as before).
    /// Bundles built before `seek` existed have none: nothing to do then.
    /// Under setup's budget, not a frame's: it is no frame anyone waits on, and its entry also syncs all that setup
    /// made (a streamed city's hundred cells at the radii an offline render asks for take more than a frame's 50 ms).
    pub fn seek(&self, t: f32) -> Result<()> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.seek(t),
            Backend::QuickJs(_) => {}
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
        self.call(SETUP_MS, |ctx| match host(ctx)?.get::<_, Option<Function>>("seek")? {
            Some(f) => f.call((t as f64, now)),
            None => Ok(()),
        })
    }

    /// A frame of the physics world, if scene code made one: its ticks, and the objects its bodies drive placed
    /// (renderer/src/physics.rs). True if there is a world (the caller commits what moved).
    pub fn advance_physics(&self, dt: f32) -> bool {
        crate::api::physics_advance(&mut self.physics.borrow_mut(), &mut self.voxels.borrow_mut(), &mut self.world.borrow_mut(), dt as f64)
    }

    /// The physics world `ticks` ticks on (an offline render at a scene time).
    pub fn settle_physics(&self, ticks: u32) {
        crate::api::physics_settle(&mut self.physics.borrow_mut(), &mut self.voxels.borrow_mut(), &mut self.world.borrow_mut(), ticks);
    }

    /// Runs the frame script for one rendered frame.
    pub fn frame(&self, dt: f32) -> Result<()> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.frame(dt),
            Backend::QuickJs(_) => {}
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64);
        self.call_host::<()>(FRAME_MS, "frame", (dt as f64, now))
    }

    /// The live scene's objects (editor outliner), JSON.
    pub fn outline(&self) -> Result<String> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.outline(),
            Backend::QuickJs(_) => {}
        }
        self.call_host(EVENT_MS, "outline", ())
    }

    /// One object's editable properties, JSON.
    pub fn inspect(&self, name: &str) -> Result<String> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.inspect(name),
            Backend::QuickJs(_) => {}
        }
        self.call_host(EVENT_MS, "inspect", (name,))
    }

    /// Edits one property of a live object (`value` JSON).
    pub fn edit(&self, name: &str, prop: &str, value: &serde_json::Value) -> Result<()> {
        match &self.backend {
            #[cfg(target_os = "macos")]
            Backend::Jsc(j) => return j.edit(name, prop, value),
            Backend::QuickJs(_) => {}
        }
        self.call_host::<()>(EVENT_MS, "edit", (name, prop, value.to_string()))
    }
}

/// A game running on this node with its live view: the scene built in the embedded runtime, events (local authority)
/// and the frame script committed to the renderer. Shared by the native window (`play`), the headless runner and the
/// native clients.
pub struct GameSession {
    pub host: ScriptHost,
    pub seq: i64,
    pub setup_ms: f64,
    /// Frame script + commit cost of the last frame, ms.
    pub frame_ms: f32,
    /// Of `frame_ms`, the frame script's own JavaScript (the rest: the physics' ticks, and applying what both changed,
    /// `LiveCore::commit`: `commit_ms`).
    pub js_ms: f32,
    pub commit_ms: f32,
    /// Last handler log line (window title).
    pub status: String,
    /// The frame script's clock (`f.time`).
    clock: GameClock,
    /// When the last click arrived, until its first frame is drawn (`click_shown`; THREERT_CLICK_LOG=1).
    clicked: Option<Instant>,
    /// Whether the last event's commit rebuilt the scene.
    rebuilt: bool,
}

/// THREERT_CLICK_LOG=1: a click's chain timed on stderr (`click: ...`): the pick, the script (handler, frame script,
/// binding; of which the physics world's calls), the commit, and the first frame after it.
fn click_log() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var("THREERT_CLICK_LOG").is_ok_and(|v| v == "1"))
}

/// The frame script's clock: the gameplay FrameRunner adds each frame's dt clamped to [0, 0.1] s, in f64. While a
/// frame script runs, the scene time is this clock, whatever advanced the scene between its frames (an editor
/// may animate the scene while editing, and run the frame script only in Play).
#[derive(Default)]
struct GameClock(f64);

impl GameClock {
    fn tick(&mut self, dt: f32) -> f32 {
        self.0 += (dt as f64).clamp(0.0, 0.1);
        self.0 as f32
    }
}

impl GameSession {
    /// Loads the bundle and builds the scene in the runtime.
    fn load(bundle: &std::path::Path, room: &str) -> Result<GameSession> {
        Self::load_code(GameCode::Bundle(&std::fs::read_to_string(bundle).map_err(|e| anyhow!("{}: {e}", bundle.display()))?), room)
    }

    /// Loads game code and builds the scene in the runtime, without a live view yet: a client can fetch the files the
    /// scene reads (`files`) before `start_loaded` / `open_loaded` build the GPU scene from them.
    pub fn load_code(code: GameCode, room: &str) -> Result<GameSession> {
        let host = match code {
            GameCode::Bundle(b) => ScriptHost::new(b)?,
            GameCode::Modules { game, runtime } => ScriptHost::from_modules(game, runtime)?,
        };
        let setup_ms = host.setup(room, None)?;
        host.world.borrow_mut().take_changes();
        eprintln!("game: setup {setup_ms:.0} ms in the node runtime, {} objects, handlers {}, frame script {}", host.world.borrow().objects.len(), host.info["handlers"], host.has_frame());
        Ok(GameSession { host, seq: 0, setup_ms, frame_ms: 0.0, js_ms: 0.0, commit_ms: 0.0, status: String::new(), clock: GameClock::default(), clicked: None, rebuilt: false })
    }

    /// Loads the bundle, builds the scene in the runtime and opens a live view of it. Models and file textures resolve
    /// against `assets`.
    pub fn start(bundle: &std::path::Path, room: &str, assets: &std::path::Path, g: crate::gpu::Gpu, presets: &std::path::Path, w: u32, h: u32) -> Result<(GameSession, crate::live::LiveCore)> {
        Self::load(bundle, room)?.start_loaded(assets, g, presets, w, h)
    }

    /// Loads the bundle into an existing live view (history cleared, camera from the scene).
    pub fn open(bundle: &std::path::Path, room: &str, assets: &std::path::Path, core: &mut crate::live::LiveCore) -> Result<GameSession> {
        Self::load(bundle, room)?.open_loaded(assets, core)
    }

    /// Files the built scene reads from the asset root (models, file textures, procedural assets) and the voxel level
    /// it asked for (`voxelLevel`, loaded later by `realize_voxels`), sorted, each once.
    pub fn files(&self) -> Vec<String> {
        let mut set: std::collections::BTreeSet<String> = self.host.world.borrow().files().into_iter().collect();
        set.extend(self.host.voxels.borrow().files());
        set.into_iter().collect()
    }

    /// Opens the first live view of a loaded session (`load_code`).
    pub fn start_loaded(self, assets: &std::path::Path, g: crate::gpu::Gpu, presets: &std::path::Path, w: u32, h: u32) -> Result<(GameSession, crate::live::LiveCore)> {
        self.realize_voxels(assets)?;
        let mut core = crate::live::LiveCore::new(g, &self.host.world.borrow(), assets, presets, w, h)?;
        self.host.attach_rendering(&mut core);
        Ok((self, core))
    }

    /// Shows a loaded session (`load_code`) in an existing live view (history cleared, camera from the scene).
    pub fn open_loaded(self, assets: &std::path::Path, core: &mut crate::live::LiveCore) -> Result<GameSession> {
        self.realize_voxels(assets)?;
        core.open(&self.host.world.borrow(), assets)?;
        self.host.attach_rendering(core);
        core.seq = 0;
        Ok(self)
    }

    /// Loads the voxel level the scene code asked for (`voxelLevel`) now that the asset root is known. The scene build
    /// that follows includes it, so its changes are dropped here (as the setup's are, `load`).
    fn realize_voxels(&self, assets: &std::path::Path) -> Result<()> {
        let mut w = self.host.world.borrow_mut();
        if let Some(r) = self.host.voxels.borrow_mut().realize(&mut w, &mut self.host.physics.borrow_mut(), assets)? {
            eprintln!("voxels: {r}");
            w.take_changes();
        }
        Ok(())
    }

    /// An editor edit of the live scene (see the node host's `edit`), applied to the view.
    pub fn edit(&mut self, core: &mut crate::live::LiveCore, name: &str, path: &str, value: &serde_json::Value) -> Result<bool> {
        self.host.edit(name, path, value)?;
        self.commit(core)
    }

    /// Applies what the scene code changed to the live view.
    pub fn commit(&mut self, core: &mut crate::live::LiveCore) -> Result<bool> {
        core.commit(&mut self.host.world.borrow_mut())
    }

    /// Runs a handler (and its follow-ups); the frame script updates the scene to the new state.
    pub fn event(&mut self, core: &mut crate::live::LiveCore, kind: &str, payload: serde_json::Value) -> Result<EventOut> {
        let e = self.host.event(kind, &payload)?;
        let t = Instant::now();
        let rebuilt = self.commit(core)?;
        self.rebuilt = rebuilt;
        self.seq = e.seq;
        core.seq = e.seq;
        for l in &e.log {
            eprintln!("game: {l} · {:.1} ms handler, {:.2} ms {}", e.ms, t.elapsed().as_secs_f64() * 1000.0, if rebuilt { "rebuild" } else { "commit" });
        }
        if let Some(l) = e.log.last() {
            self.status = l.clone();
        }
        Ok(e)
    }

    /// A click at (u, v) of the image: picks the object under it and sends `click {target, point, player}`, with
    /// `instanceId` for an instance of an instanced mesh (three.js's intersection field).
    pub fn click(&mut self, core: &mut crate::live::LiveCore, u: f32, v: f32) -> Result<Option<EventOut>> {
        if !self.host.has_handler("click") {
            return Ok(None);
        }
        let t0 = Instant::now();
        let Some((target, p, sub)) = core.pick(u, v) else { return Ok(None) };
        let pick_ms = t0.elapsed().as_secs_f64() * 1e3;
        let r = |x: f32| (x * 1e4).round() / 1e4;
        // (`ray`: the view ray through the click, for a `Raycaster` in scene code: `raycaster.set(origin, direction)`.)
        let (o, d) = core.ray(u, v);
        let mut payload = serde_json::json!({ "target": target, "point": [r(p.x), r(p.y), r(p.z)], "player": "you", "ray": { "origin": o.to_array(), "direction": d.to_array() } });
        if let Some(i) = sub {
            payload["instanceId"] = i.into();
        }
        if !click_log() {
            return self.event(core, "click", payload).map(Some);
        }
        if let Some(p) = self.host.physics.borrow_mut().as_mut() {
            p.take_call_ms();
        }
        let t1 = Instant::now();
        let e = self.event(core, "click", payload)?;
        let all = t1.elapsed().as_secs_f64() * 1e3;
        let physics = self.host.physics.borrow_mut().as_mut().map_or(0.0, |p| p.take_call_ms());
        eprintln!("click: pick {pick_ms:.3} ms, script {:.3} ms (the physics world's calls {physics:.3} ms), commit {:.3} ms ({})", e.ms, all - e.ms, if self.rebuilt { "rebuild" } else { "in place" });
        self.clicked = Some(t0);
        Ok(Some(e))
    }

    /// The app's messages for the game (the host channel: its input, what its sockets received, `launch`), a batch in
    /// one script entry; what the game's listeners changed in the scene is applied. True if that rebuilt the scene.
    /// Listeners that throw do not fail the batch (their errors are in the game's log).
    pub fn host_messages(&mut self, core: &mut crate::live::LiveCore, messages: &[serde_json::Value]) -> Result<bool> {
        if messages.is_empty() {
            return Ok(false);
        }
        let sent = self.host.host_messages(messages);
        let rebuilt = self.commit(core)?;
        sent?;
        Ok(rebuilt)
    }

    /// The messages the game posted for the app since the last call (`host.post`), in order: to be taken after each
    /// entry into the script, or once a frame.
    pub fn take_posts(&mut self) -> Vec<serde_json::Value> {
        self.host.take_posts()
    }

    /// A frame was drawn: the first one after a click is timed (THREERT_CLICK_LOG=1).
    pub fn click_shown(&mut self) {
        if let Some(t) = self.clicked.take() {
            eprintln!("click: first frame submitted {:.3} ms after the click", t.elapsed().as_secs_f64() * 1e3);
        }
    }

    /// Runs the frame script and applies what it changed; true if that rebuilt the scene. A frame script (or its
    /// sync) that throws does not stop the world: the frame's physics ticks are made and what changed is committed all
    /// the same, then the error is returned (the window and `live` print it and go on).
    pub fn frame(&mut self, core: &mut crate::live::LiveCore, dt: f32) -> Result<bool> {
        if !self.host.frames() {
            // Wind sway and the physics follow the scene time with or without a frame script.
            let swayed = self.host.world.borrow_mut().apply_sway(core.scene_time());
            if self.host.advance_physics(dt) || swayed {
                return self.commit(core);
            }
            return Ok(false);
        }
        let t = Instant::now();
        // (A frame script's clock is the game's; a game without one keeps the view's own time, as before.)
        if self.host.has_frame() {
            core.set_time(self.clock.tick(dt));
        }
        self.host.world.borrow_mut().apply_sway(core.scene_time());
        let scripted = self.host.frame(dt);
        self.js_ms = t.elapsed().as_secs_f32() * 1000.0;
        // The physics' ticks after the frame script (its impulses and targets act in this frame's ticks).
        self.host.advance_physics(dt);
        let tc = Instant::now();
        let rebuilt = self.commit(core)?;
        self.commit_ms = tc.elapsed().as_secs_f32() * 1000.0;
        self.frame_ms = t.elapsed().as_secs_f32() * 1000.0;
        scripted?;
        Ok(rebuilt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world::TextureSource;
    use glam::Vec3;

    // A hand-written bundle: what the binding (packages/scene/src/engine.ts) does, reduced to engine calls.
    const GAME: &str = r#"
        let power = 1, frames = 0;
        const quad = (id) => __engine.geometry(id, new Float32Array([0,0,0, 1,0,0, 0,1,0]), new Float32Array([0,0,1, 0,0,1, 0,0,1]), new Float32Array([0,0, 1,0, 0,1]), new Uint32Array([0,1,2]));
        globalThis.__threert = {
            describe: () => JSON.stringify({ handlers: ["click"], frame: true, keys: { L: "click" } }),
            setup: (room, seed) => {
                quad(1);
                __engine.texture(2, { srgb: true, wrap: true, repeat: [1, 1], offset: [0, 0] }, new Uint8Array([1, 2, 3]).subarray(1));
                __engine.material(3, { name: "m", color: [1, 1, 1], opacity: 1, metalness: 0, roughness: 0.5, emissive: [1, 1, 1], emissiveIntensity: 10, doubleSided: false, map: 2 });
                __engine.object(4, { name: "sign", parent: null, castShadow: true, kind: "mesh", geometry: 1, material: 3 });
                __engine.object(5, { name: "cam", parent: null, castShadow: false, kind: "camera", camera: { fov: 50, near: 0.1, far: 100, exposure: { mode: "manual", ev100: 0 } } });
                __engine.transform(5, new Float32Array([0, 0, 5, 0, 0, 0, 1, 1, 1, 1]));
                __engine.environment({ sky: { type: "color", color: [0, 0, 0], intensity: 0, skyLightIntensity: 1 }, wetness: new TextEncoder().encode("é€").length / 10 });
                __engine.settings({ name: room + seed, preset: "cinematic", width: 64, height: 36, time: 0, camera: 5 });
                return "{}";
            },
            event: (type, payload, ts) => { power = 0; __engine.power(4, power); return JSON.stringify({ log: [type + " " + JSON.parse(payload).target], seq: 1 }); },
            commit: () => {},
            setState: () => {},
            frame: (dt) => { frames++; },
            outline: () => "[]", inspect: () => "{}", edit: () => {},
        };
        globalThis.spin = () => { for (;;) {} };
        globalThis.bad = () => __engine.material(9, { name: 7 });
    "#;

    #[test]
    fn game_clock_matches_the_frame_runner() {
        // packages/gameplay/test/frame.test.ts: the frame clock adds each dt clamped to [0, 0.1] s.
        let mut c = GameClock::default();
        let t: Vec<f32> = [1.0 / 60.0, 0.5, -1.0, 1.0 / 60.0].into_iter().map(|dt| c.tick(dt)).collect();
        let f = |x: f64| x as f32;
        assert_eq!(t, [f(1.0 / 60.0), f(1.0 / 60.0 + 0.1), f(1.0 / 60.0 + 0.1), f(1.0 / 60.0 + 0.1 + 1.0 / 60.0)]);
    }

    #[test]
    fn a_bundle_drives_the_engine() {
        let h = ScriptHost::new(GAME).unwrap();
        assert!(h.has_frame());
        assert_eq!(h.handler_for_key("L").as_deref(), Some("click"));
        h.setup("room", Some(7)).unwrap();
        {
            let mut w = h.world.borrow_mut();
            assert_eq!(w.settings.name, "room7");
            assert_eq!(w.environment.wetness, 0.5, "TextEncoder in the prelude");
            assert!(matches!(&w.textures[&2].source, TextureSource::Encoded(b) if b.as_slice() == [2, 3]), "typed-array views keep their offset");
            assert_eq!(w.objects[&4].name, "sign");
            assert_eq!(w.objects[&5].position, Vec3::new(0.0, 0.0, 5.0));
            assert!(w.take_changes().structural);
        }
        let e = h.event("click", &serde_json::json!({ "target": "sign" })).unwrap();
        assert_eq!(e.log, vec!["click sign"]);
        let c = h.world.borrow_mut().take_changes();
        assert!(!c.structural && c.powers.contains(&4), "power is a parameter change");
        h.frame(0.5).unwrap();
    }

    #[test]
    fn a_game_as_es_modules() {
        // The cloud's layout: agent code importing "./threert-runtime.js", the runtime as its own module.
        let runtime = r#"
            export const defineGame = (g) => g;
            export function installNodeHost(game) {
                globalThis.__threert = { describe: () => JSON.stringify({ handlers: Object.keys(game.handlers), frame: false, keys: {} }), setup: () => { game.setup(); return "{}"; } };
            }
            export const box = (id) => __engine.geometry(id, new Float32Array(9), new Float32Array(9), new Float32Array(6), new Uint32Array([0, 1, 2]));
        "#;
        let game = r#"
            import { box } from "./threert-runtime.js";
            export default { handlers: { hit() {} }, setup() { box(1); } };
        "#;
        let h = ScriptHost::from_modules(game, runtime).unwrap();
        assert_eq!(h.info["handlers"], serde_json::json!(["hit"]));
        h.setup("r", None).unwrap();
        assert!(h.world.borrow().geometries.contains_key(&1));
        let scene = "export default function () { __engine.geometry(2, new Float32Array(9), new Float32Array(9), new Float32Array(6), new Uint32Array([0, 1, 2])); }";
        let h = ScriptHost::from_modules(scene, &runtime.replace("const defineGame = (g) => g", "const defineGame = (g) => ({ ...g, handlers: {}, setup: g.setup })")).unwrap();
        assert_eq!(h.info["handlers"], serde_json::json!([]), "a scene module is a game without handlers");
        assert!(ScriptHost::from_modules("import x from './nope.js';", runtime).is_err());
    }

    /// A frame whose script throws (as the binding's sync does once when the engine took out a body whose state went
    /// non-finite, or a `physics` cannot be made a body): the error is returned, and the frame's physics tick and
    /// commit are made all the same. (Skipped without a GPU.)
    #[test]
    fn a_frame_script_that_throws_does_not_stop_the_world() {
        let g = match crate::gpu::Gpu::new() {
            Ok(g) => g,
            Err(e) => return eprintln!("skipped: {e}"),
        };
        // The game above with a weightless body that drives the sign at 6 m/s, and a frame script that throws in its
        // second frame.
        let game = GAME.replace("return \"{}\";", "__engine.physics('body', { id: 1, object: 4, gravityScale: 0, linvel: [0, 0, 6] }); __engine.physics('collider', { id: 1, body: 1, shape: { type: 'sphere', radius: 0.5 } }); return \"{}\";").replace("frame: (dt) => { frames++; },", "frame: (dt) => { frames++; if (frames === 2) throw new Error('the sync threw'); },").replace(", map: 2 }", " }");
        // (Without the sign's texture: its bytes are not an image.)
        assert!(game.contains("__engine.physics") && game.contains("the sync threw") && !game.contains("map: 2"));
        let bundle = std::env::temp_dir().join(format!("threert-frame-throws-{}.js", std::process::id()));
        std::fs::write(&bundle, game).unwrap();
        let started = GameSession::start(&bundle, "room", std::path::Path::new("."), g, &crate::default_presets_dir(), 64, 36);
        std::fs::remove_file(&bundle).ok();
        let (mut s, mut core) = started.unwrap();
        let z = |s: &GameSession| s.host.world.borrow().objects[&4].position.z;
        let ticks = |s: &GameSession| s.host.physics.borrow_mut().as_mut().unwrap().take_stats().ticks;
        s.frame(&mut core, 1.0 / 60.0).unwrap();
        assert_eq!(ticks(&s), 1);
        assert!((z(&s) - 0.1).abs() < 1e-4, "{}", z(&s));
        let e = s.frame(&mut core, 1.0 / 60.0).unwrap_err();
        assert!(format!("{e:#}").contains("the sync threw"), "{e:#}");
        assert_eq!(ticks(&s), 1, "the tick of the frame that threw");
        assert!((z(&s) - 0.2).abs() < 1e-4, "{}", z(&s));
        let c = s.host.world.borrow_mut().take_changes();
        assert!(c.moved.is_empty() && !c.structural, "and its commit");
        s.frame(&mut core, 1.0 / 60.0).unwrap();
        assert!((z(&s) - 0.3).abs() < 1e-4, "{}", z(&s));
    }

    /// The input path knows a game's world handlers (`on`) as it knows its handlers, and the node host runs every
    /// frame for a game that has them, or whose scene has a physics world, though it has no frame script.
    #[test]
    fn world_handlers_and_the_frames_of_a_game_without_a_frame_script() {
        let plain = GAME.replace("handlers: [\"click\"], frame: true", "handlers: [\"hit\"], frame: false");
        assert!(plain.contains("frame: false"));
        let h = ScriptHost::new(&plain).unwrap();
        assert!(h.has_handler("hit") && !h.has_handler("click") && !h.has_frame() && !h.frames(), "a scene with no script to run a frame for");
        let on = plain.replace("handlers: [\"hit\"],", "handlers: [\"hit\"], on: [\"click\"],");
        let h = ScriptHost::new(&on).unwrap();
        assert!(h.has_handler("click") && h.has_handler("hit") && !h.has_handler("drag"));
        assert!(!h.has_frame() && h.frames(), "world handlers read the frame clock");
        // A physics world (made by the scene's first physics call): its events go to their listeners once a frame.
        let bodies = plain.replace("return \"{}\";", "__engine.physics('gravity', { gravity: [0, -9.81, 0] }); return \"{}\";");
        let h = ScriptHost::new(&bodies).unwrap();
        assert!(!h.frames());
        h.setup("room", None).unwrap();
        assert!(h.frames());
    }

    /// A game without a frame script whose scene has bodies: the node host's `frame` runs every frame all the same
    /// (it delivers the contacts and the bodies that left the world to their listeners), after which the physics
    /// ticks; a scene with neither has no script run for it. (Skipped without a GPU.)
    #[test]
    fn a_scene_with_bodies_gets_its_frames_without_a_frame_script() {
        for (physics, expected) in [(true, 3), (false, 0)] {
            let g = match crate::gpu::Gpu::new() {
                Ok(g) => g,
                Err(e) => return eprintln!("skipped: {e}"),
            };
            let mut game = GAME.replace("handlers: [\"click\"], frame: true", "handlers: [\"click\"], frame: false").replace(", map: 2 }", " }");
            if physics {
                game = game.replace("return \"{}\";", "__engine.physics('body', { id: 1, object: 4, gravityScale: 0, linvel: [0, 0, 6] }); __engine.physics('collider', { id: 1, body: 1, shape: { type: 'sphere', radius: 0.5 } }); return \"{}\";");
            }
            let bundle = std::env::temp_dir().join(format!("threert-no-frame-script-{}-{physics}.js", std::process::id()));
            std::fs::write(&bundle, game).unwrap();
            let code = std::fs::read_to_string(&bundle).unwrap();
            std::fs::remove_file(&bundle).ok();
            let host = ScriptHost::new_quickjs(&code).unwrap();
            let setup_ms = host.setup("room", None).unwrap();
            host.world.borrow_mut().take_changes();
            let s = GameSession { host, seq: 0, setup_ms, frame_ms: 0.0, js_ms: 0.0, commit_ms: 0.0, status: String::new(), clock: GameClock::default(), clicked: None, rebuilt: false };
            let (mut s, mut core) = s.start_loaded(std::path::Path::new("."), g, &crate::default_presets_dir(), 64, 36).unwrap();
            for _ in 0..3 {
                s.frame(&mut core, 1.0 / 60.0).unwrap();
            }
            let frames: i32 = s.host.call(100, |ctx| ctx.eval("frames")).unwrap();
            assert_eq!(frames, expected, "physics {physics}");
            if physics {
                let z = s.host.world.borrow().objects[&4].position.z;
                assert!((z - 0.3).abs() < 1e-4, "three ticks at 6 m/s: {z}");
            }
        }
    }

    /// The engine's time in a voxel edit is not the script's: a frame's worth of script that spends 150 ms in edits
    /// (three times its budget) goes on to its end, and one that spins after its edits is still ended.
    #[test]
    fn the_engines_time_in_a_voxel_call_is_not_the_scripts() {
        let h = ScriptHost::new_quickjs(GAME).unwrap();
        *h.voxels.borrow_mut() = crate::voxel::VoxelWorld::of_blocks(&[([0, 0, 0], [64, 16, 64], Some((0, 0)), true)], &mut h.world.borrow_mut(), &mut h.physics.borrow_mut());
        let edits = "let t = __host_now(), n = 0; while (__host_now() - t < 150) { __engine.voxelEdit({ op: 'carve', box: [0.5, 0.5, 0.5, 5.5, 1.5, 5.5] }); __engine.voxelEdit({ op: 'add', box: [0.5, 0.5, 0.5, 5.5, 1.5, 5.5], material: 1 }); n++; }";
        let n: i32 = h.call(FRAME_MS, |ctx| ctx.eval(format!("{edits} let s = 0; for (let i = 0; i < 100000; i++) s += i; n"))).unwrap();
        assert!(n >= 1);
        let t = Instant::now();
        let err = h.call(FRAME_MS, |ctx| ctx.eval::<(), _>(format!("{{ {edits} }} spin()"))).unwrap_err();
        assert!(format!("{err}").contains("interrupted"), "{err}");
        assert!(t.elapsed().as_millis() < 2000, "{} ms", t.elapsed().as_millis());
    }

    /// The engine's time is lent as it was, not rounded up, and at most `LEND_US` an entry (the review of #24: each
    /// call moved the deadline by a millisecond at least, so a frame script looping on cheap voxel calls, or on ones
    /// that throw, ran for ever): by the rule itself, and by `Lent` around nothing, of which many lend no more than
    /// the time that passed while they were made. No clock decides this test: the sum of times measured within a
    /// time is no more than it on any machine.
    #[test]
    fn the_engines_time_is_lent_as_it_was() {
        let budget = |deadline: u64| Budget { epoch: Instant::now(), deadline: AtomicU64::new(deadline), lent: AtomicU64::new(0) };
        let state = |b: &Budget| (b.deadline.load(Ordering::Relaxed), b.lent.load(Ordering::Relaxed));
        let b = budget(1_000);
        b.lend(0);
        assert_eq!(state(&b), (1_000, 0), "a call too short to measure moves nothing");
        b.lend(300);
        assert_eq!(state(&b), (1_300, 300));
        b.lend(LEND_US);
        assert_eq!(state(&b), (1_000 + LEND_US, LEND_US), "what was left of what may be lent");
        b.lend(5);
        assert_eq!(state(&b), (1_000 + LEND_US, LEND_US), "and nothing after");
        let none = budget(0);
        none.lend(300);
        assert_eq!(state(&none), (0, 0), "outside an entry there is no deadline, and none is made");
        let b = budget(1_000);
        let t = Instant::now();
        for _ in 0..10_000 {
            drop(Lent(&b, Instant::now()));
        }
        let (passed, lent) = (t.elapsed().as_micros() as u64, b.lent.load(Ordering::Relaxed));
        assert!(lent <= passed, "{lent} µs lent in {passed} µs");
    }

    /// A frame script looping on cheap voxel calls, or on ones that throw, is ended at its budget, and real edits for
    /// ever past what may be lent are too.
    ///
    /// The times asked of a loop here are those of one that was not ended when it should have been, by seconds: how
    /// much a call is lent is `the_engines_time_is_lent_as_it_was`'s to say. (Next to the other tests on a shared
    /// machine the thread waits for its turn, a tenth of a second and more at times, and the script's clock is the
    /// wall's: a bound near the budget fails there with nothing wrong, as 200 ms did at 201.)
    #[test]
    fn a_script_looping_on_voxel_calls_is_ended() {
        let h = ScriptHost::new_quickjs(GAME).unwrap();
        // Without a level: voxelFrame does nothing, voxelEdit and voxelExplode throw.
        for body in ["__engine.voxelFrame(0)", "try { __engine.voxelEdit({}) } catch (e) {}", "try { __engine.voxelExplode(0, 0, 0, 1) } catch (e) {}"] {
            let t = Instant::now();
            let err = h.call(FRAME_MS, |ctx| ctx.eval::<(), _>(format!("for (;;) {{ {body}; }}"))).unwrap_err();
            assert!(format!("{err}").contains("interrupted"), "{body}: {err}");
            assert!(t.elapsed().as_millis() < 2000, "{body}: ended after {} ms", t.elapsed().as_millis());
        }
        // With a level, edits that each take real time, for ever: lent up to 250 ms, then the budget's 50.
        *h.voxels.borrow_mut() = crate::voxel::VoxelWorld::of_blocks(&[([0, 0, 0], [64, 16, 64], Some((0, 0)), true)], &mut h.world.borrow_mut(), &mut h.physics.borrow_mut());
        let t = Instant::now();
        let err = h.call(FRAME_MS, |ctx| ctx.eval::<(), _>("for (;;) { __engine.voxelEdit({ op: 'carve', box: [0.5, 0.5, 0.5, 5.5, 1.5, 5.5] }); __engine.voxelEdit({ op: 'add', box: [0.5, 0.5, 0.5, 5.5, 1.5, 5.5], material: 1 }); }")).unwrap_err();
        assert!(format!("{err}").contains("interrupted"), "{err}");
        let ms = t.elapsed().as_millis();
        assert!((250..2000).contains(&ms), "ended after {ms} ms (50 of script and at most 250 lent)");
    }

    /// The engine's half of a voxel body gone under a held object (the review of #25): a level edit carves it away;
    /// every engine call on its id then throws a script error (which `VoxelBody` takes as its cue to find it gone),
    /// none panics, and the gone list names it with its reason.
    #[test]
    fn calls_on_a_voxel_body_the_level_carved_away_throw_cleanly() {
        let h = ScriptHost::new_quickjs(GAME).unwrap();
        *h.voxels.borrow_mut() = crate::voxel::VoxelWorld::of_blocks(&[([0, 0, 0], [64, 4, 64], Some((0, 0)), true), ([28, 4, 28], [4, 24, 4], None, false)], &mut h.world.borrow_mut(), &mut h.physics.borrow_mut());
        h.voxels.borrow_mut().edit(&mut h.world.borrow_mut(), &mut h.physics.borrow_mut(), &crate::voxel::EditOp::parse(&serde_json::json!({ "op": "carve", "box": [2.7, 0.5, 2.7, 3.3, 0.7, 3.3] })).unwrap()).unwrap();
        let out: String = h
            .call(1000, |ctx| {
                ctx.eval(
                    r#"
                const id = JSON.parse(__engine.voxelBodies())[0].body;
                __engine.voxelEdit({ op: "carve", box: [2.0, 0.6, 2.0, 4.0, 4.0, 4.0] });
                const tries = {
                    state: () => __engine.physics("state", { body: id }),
                    impulse: () => __engine.physics("impulse", { body: id, impulse: [0, 1, 0] }),
                    contacts: () => __engine.voxelContacts(id, true),
                    edit: () => __engine.voxelBodyEdit(id, { op: "paint", material: 1, sphere: [3, 1, 3, 1] }),
                };
                const r = [__engine.voxelBodies()];
                for (const [k, f] of Object.entries(tries)) { try { f(); r.push(k + " ok"); } catch (e) { r.push(k + " threw"); } }
                r.push(__engine.voxelGone());
                r.push(String(id));
                JSON.stringify(r)
            "#,
                )
            })
            .unwrap();
        let r: Vec<String> = serde_json::from_str(&out).unwrap();
        let id = &r[6];
        assert_eq!(r[..6], ["[]".to_string(), "state threw".into(), "impulse threw".into(), "contacts threw".into(), "edit threw".into(), format!("[[{id},\"carved\"]]")]);
    }

    /// A descriptor whose getter calls the engine again (the review of #25: the engine was borrowed while the
    /// descriptor was read, and the second call panicked, "already mutably borrowed"): each entry that takes one reads
    /// it first. None panics; each answers or throws a script error.
    #[test]
    fn a_getter_in_a_descriptor_that_calls_the_engine_does_not_panic_it() {
        let h = ScriptHost::new_quickjs(GAME).unwrap();
        *h.voxels.borrow_mut() = crate::voxel::VoxelWorld::of_blocks(&[([0, 0, 0], [64, 4, 64], Some((0, 0)), true), ([28, 4, 28], [4, 24, 4], None, false)], &mut h.world.borrow_mut(), &mut h.physics.borrow_mut());
        h.voxels.borrow_mut().edit(&mut h.world.borrow_mut(), &mut h.physics.borrow_mut(), &crate::voxel::EditOp::parse(&serde_json::json!({ "op": "carve", "box": [2.7, 0.5, 2.7, 3.3, 0.7, 3.3] })).unwrap()).unwrap();
        // (Every getter calls into the voxel world, the physics and the scene's world: whichever one the entry borrows.)
        let poke = "__engine.voxelBodies(); __engine.voxelHash(); __engine.physics('hash', {}); __engine.visible(1, true)";
        let cases = [
            ("voxelEdit", format!("__engine.voxelEdit({{ get op() {{ {poke}; return 'carve'; }}, sphere: [1, 0.3, 1, 0.2] }})")),
            ("voxelBodyEdit", format!("__engine.voxelBodyEdit(JSON.parse(__engine.voxelBodies())[0].body, {{ get op() {{ {poke}; return 'paint'; }}, material: 1, sphere: [3, 1.5, 3, 0.3] }})")),
            ("voxelLevel", format!("__engine.voxelLevel({{ get route() {{ {poke}; return 'mesh'; }}, palette: [], objects: [] }})")),
            ("material", format!("__engine.material(9, {{ get color() {{ {poke}; return [1, 1, 1]; }} }})")),
            ("object", format!("__engine.object(9, {{ get name() {{ {poke}; return 'x'; }}, kind: 'group' }})")),
            ("light", format!("__engine.light(9, {{ get type() {{ {poke}; return 'point'; }} }})")),
            ("camera", format!("__engine.camera(9, {{ get fov() {{ {poke}; return 50; }} }})")),
            ("environment", format!("__engine.environment({{ get kind() {{ {poke}; return 'color'; }} }})")),
            ("settings", format!("__engine.settings({{ get exposure() {{ {poke}; return 0; }} }})")),
            ("texture", format!("__engine.texture(9, {{ get uri() {{ {poke}; return 'x.png'; }} }})")),
            ("physics", format!("__engine.physics('ray', {{ get origin() {{ {poke}; return [0, 5, 0]; }}, direction: [0, -1, 0] }})")),
        ];
        for (name, js) in cases {
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h.call(1000, |ctx| ctx.eval::<rquickjs::Value, _>(js.as_str()).map(|_| ()))));
            assert!(r.is_ok(), "{name}: the engine panicked");
        }
    }

    /// An id scene code read out of an answer goes back into a call: a ray's hit on a voxel body, its `body` into an
    /// impulse. (Parsed out of the answer the id is a double in the script engine, and comes back as `1073741837.0`:
    /// the bridge reads a whole number as the id it is.)
    #[test]
    fn an_id_a_script_read_from_a_hit_goes_into_a_call() {
        let h = ScriptHost::new_quickjs(GAME).unwrap();
        // A slab and a bar standing on it, cut loose: 336 voxels of 1,000 kg/m³.
        let mut v = crate::voxel::VoxelWorld::of_blocks(&[([0, 0, 0], [64, 4, 64], Some((0, 0)), true), ([28, 4, 28], [4, 24, 4], None, false)], &mut h.world.borrow_mut(), &mut h.physics.borrow_mut());
        v.edit(&mut h.world.borrow_mut(), &mut h.physics.borrow_mut(), &crate::voxel::EditOp::parse(&serde_json::json!({ "op": "carve", "box": [2.7, 0.5, 2.7, 3.3, 0.7, 3.3] })).unwrap()).unwrap();
        assert_eq!(v.bodies(), 1);
        *h.voxels.borrow_mut() = v;
        let up: f64 = h.call(100, |ctx| ctx.eval(r#"
            const hit = JSON.parse(__engine.physics("ray", { origin: [3.05, 1.55, 10], direction: [0, 0, -1], max: 20 }));
            if (hit.body !== JSON.parse(__engine.voxelBodies())[0].body) throw new Error("the hit is not the body: " + JSON.stringify(hit));
            __engine.physics("impulse", { body: hit.body, impulse: [0, 500, 0] });
            JSON.parse(__engine.physics("state", { body: hit.body })).linvel[1]
        "#)).unwrap();
        assert!((up - 500.0 / 336.0).abs() < 0.05, "{up} m/s");
    }

    /// The host channel: what the script posts is the app's to take, in order, and bounded; the app's messages go to
    /// the node host's `hostMessages` as one JSON array; a bundle without that entry (built before the channel) is
    /// left alone.
    #[test]
    fn the_host_channel_queues_posts_and_delivers_batches() {
        let game = GAME.replace("frame: (dt) => { frames++; },", "frame: (dt) => { frames++; }, hostMessages: (list, ts) => { for (const m of JSON.parse(list)) __host_post(JSON.stringify({ t: 'echo', of: m, timed: ts > 0 })); },");
        assert!(game.contains("hostMessages"));
        let h = ScriptHost::new_quickjs(&game).unwrap();
        assert!(h.take_posts().is_empty());
        h.host_messages(&[serde_json::json!({ "t": "net.opened", "id": "a" }), serde_json::json!({ "t": "input", "keys": ["W"] })]).unwrap();
        assert_eq!(h.take_posts(), vec![serde_json::json!({ "t": "echo", "of": { "t": "net.opened", "id": "a" }, "timed": true }), serde_json::json!({ "t": "echo", "of": { "t": "input", "keys": ["W"] }, "timed": true })]);
        assert!(h.take_posts().is_empty(), "taken once");
        // A queue nobody drains keeps its first messages and says no to the rest; a message past the bound throws.
        let kept: i32 = h.call(1000, |ctx| ctx.eval("let kept = 0; for (let i = 0; i < 3000; i++) if (__host_post(JSON.stringify({ t: 'n', i }))) kept++; kept")).unwrap();
        assert_eq!(kept as usize, MAX_POSTS);
        let posts = h.take_posts();
        assert_eq!((posts.len(), posts[0]["i"].as_u64(), posts[MAX_POSTS - 1]["i"].as_u64()), (MAX_POSTS, Some(0), Some(MAX_POSTS as u64 - 1)));
        let err = h.call(1000, |ctx| ctx.eval::<bool, _>("__host_post('x'.repeat(2 << 20))")).unwrap_err();
        assert!(format!("{err}").contains("host.post"), "{err}");
        assert!(h.take_posts().is_empty());
        // No `pointer` in the game's description: it asks for no input.
        assert_eq!(h.pointer(), None);
        assert_eq!(ScriptHost::new(&game.replace("frame: true,", "frame: true, pointer: 'look',")).unwrap().pointer(), Some("look"));
        // A bundle from before the channel.
        let old = ScriptHost::new(GAME).unwrap();
        old.host_messages(&[serde_json::json!({ "t": "launch", "params": {} })]).unwrap();
        assert!(old.take_posts().is_empty());
    }

    /// Files on the channel (docs/RUNTIME.md "Files"): base64 both ways, natively; a `store.write` may carry a file of
    /// 64 MiB where other messages stop at 1 MiB; and the largest file `files.read` answers with reaches the game and
    /// is decoded within an entry's budget.
    #[test]
    fn files_cross_the_host_channel_as_base64() {
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD;
        let game = GAME.replace(
            "frame: (dt) => { frames++; },",
            "frame: (dt) => { frames++; }, hostMessages: (list, ts) => { for (const m of JSON.parse(list)) if (m.t === 'files.data') { const b = __host_base64_decode(m.data); __host_post(JSON.stringify({ t: 'got', n: b.length, first: b[0], last: b[b.length - 1] })); } },",
        );
        let h = ScriptHost::new_quickjs(&game).unwrap();
        let text: String = h.call(1000, |ctx| ctx.eval("__host_base64_encode(new Uint8Array([9, 0, 1, 2, 255]).subarray(1))")).unwrap();
        assert_eq!(text, "AAEC/w==", "a view's own bytes");
        let back: Vec<u8> = h.call(1000, |ctx| ctx.eval::<TypedArray<u8>, _>("__host_base64_decode('AAEC/w==')").map(|a| a.as_bytes().unwrap().to_vec())).unwrap();
        assert_eq!(back, [0, 1, 2, 255]);
        assert!(h.call(1000, |ctx| ctx.eval::<(), _>("__host_base64_decode('**')")).is_err());
        assert!(h.call(1000, |ctx| ctx.eval::<(), _>("__host_base64_encode([1, 2])")).is_err());
        // A file of 64 MiB the game stores: one post (its text, 85 MiB) where any other message stops at 1 MiB.
        let t0 = Instant::now();
        let ok: bool = h.call(EVENT_MS, |ctx| ctx.eval("const big = new Uint8Array(64 << 20); big[0] = 7; __host_post(JSON.stringify({ t: 'store.write', id: 1, path: 'maps/a.glb', data: __host_base64_encode(big) }))")).unwrap();
        assert!(ok);
        let posts = h.take_posts();
        assert_eq!((posts[0]["t"].as_str(), b64.decode(posts[0]["data"].as_str().unwrap()).unwrap().len()), (Some("store.write"), 64 << 20));
        eprintln!("a 64 MiB store.write posted and taken in {:.0} ms", t0.elapsed().as_secs_f64() * 1e3);
        assert!(h.call(1000, |ctx| ctx.eval::<bool, _>("__host_post(JSON.stringify({ t: 'net.send', id: 'a', data: 'x'.repeat(2 << 20) }))")).is_err());
        assert!(h.call(1000, |ctx| ctx.eval::<bool, _>("__host_post(JSON.stringify({ t: 'store.write', id: 2, path: 'a', data: 'x'.repeat(100 << 20) }))")).is_err());
        // The largest file the app reads for the game, delivered in one batch and decoded under an event's budget.
        let mut file = vec![0u8; 64 << 20];
        (file[0], file[(64 << 20) - 1]) = (3, 5);
        let m = serde_json::json!({ "t": "files.data", "id": "r", "ok": true, "data": b64.encode(&file), "size": file.len() });
        let t0 = Instant::now();
        h.host_messages(&[m]).unwrap();
        eprintln!("a 64 MiB files.data delivered and decoded in {:.0} ms (an entry's budget: {EVENT_MS} ms)", t0.elapsed().as_secs_f64() * 1e3);
        assert_eq!(h.take_posts(), vec![serde_json::json!({ "t": "got", "n": 64 << 20, "first": 3, "last": 5 })]);
    }

    // The game above with what a game written with promises leaves behind in each entry: a `.then` chain and an
    // `async` function (`left`), and a request the app answers in a later message (`ask`: the host channel's
    // `net.fetch` as a library wraps it). `sync` is the node host's: the engine follows what the jobs changed.
    const PROMISES: &str = r#"
        const trace = [], waiting = new Map();
        let syncs = 0, dim = 1;
        const left = (name) => {
            Promise.resolve(1).then((v) => v + 1).then((v) => { trace.push(name + " then " + v); dim = dim / 2; });
            (async () => { await null; const v = await Promise.resolve(3); trace.push(name + " await " + v); })();
        };
        const ask = (id) => new Promise((resolve) => { waiting.set(id, resolve); __host_post(JSON.stringify({ t: "ask", id })); });
        Object.assign(globalThis.__threert, {
            event: (type, payload, ts) => {
                if (type === "ask") (async () => { const v = await ask("a"); trace.push("answered " + v); dim = 0.75; })();
                else if (type === "reject") Promise.resolve().then(() => { throw new TypeError("thrown in a job"); });
                else left(type);
                return JSON.stringify({ log: ["ok " + type], seq: 1 });
            },
            frame: (dt) => left("frame"),
            hostMessages: (list) => { for (const m of JSON.parse(list)) if (m.t === "answer") waiting.get(m.id)(m.value); else left(m.t); },
            sync: () => { syncs++; __engine.power(4, dim); },
        });
        globalThis.took = () => JSON.stringify([trace.splice(0), syncs]);
    "#;

    fn promises() -> ScriptHost {
        let h = ScriptHost::new_quickjs(&format!("{GAME}{PROMISES}")).unwrap();
        h.setup("room", None).unwrap();
        h.world.borrow_mut().take_changes();
        h
    }

    /// What the script traced since the last look, and how often the node host's `sync` has run.
    fn took(h: &ScriptHost) -> (Vec<String>, u32) {
        serde_json::from_str(&h.call(100, |ctx| ctx.eval::<String, _>("took()")).unwrap()).unwrap()
    }

    /// The script engine has no event loop: each entry runs the promise jobs it left before it returns (a `.then`
    /// chain to its end, an `async` function past its awaits), then has the node host sync, so what the jobs changed
    /// in the scene is in the world the entry's commit applies. An entry that left none syncs nothing more.
    #[test]
    fn promise_jobs_run_in_the_entry_that_left_them() {
        let h = promises();
        let power = |h: &ScriptHost| {
            let mut w = h.world.borrow_mut();
            (w.objects[&4].power, w.take_changes().powers.contains(&4))
        };
        h.frame(1.0 / 60.0).unwrap();
        assert_eq!(took(&h), (vec!["frame then 2".to_string(), "frame await 3".into()], 1), "a frame script");
        assert_eq!(power(&h), (0.5, true), "what a job changed is synced after it");
        let e = h.event("click", &serde_json::json!({})).unwrap();
        assert_eq!(e.log, vec!["ok click"]);
        assert_eq!(took(&h), (vec!["click then 2".to_string(), "click await 3".into()], 2), "an event's handler");
        assert_eq!(power(&h), (0.25, true));
        h.host_messages(&[serde_json::json!({ "t": "note" }), serde_json::json!({ "t": "more" })]).unwrap();
        assert_eq!(took(&h), (["note then 2", "note await 3", "more then 2", "more await 3"].map(String::from).to_vec(), 3), "a batch's listeners: one sync for the batch");
        assert_eq!(power(&h), (0.0625, true));
        // Entries that leave no job: no second sync, nothing changed.
        h.commit(&serde_json::json!([]), 1).unwrap();
        h.set_state(&serde_json::json!({}), 1).unwrap();
        h.edit("sign", "node.visible", &serde_json::json!(true)).unwrap();
        assert_eq!(took(&h), (vec![], 3));
        assert_eq!(power(&h), (0.0625, false));
        // The loading of a bundle is an entry too (a module's top-level code, a library that starts with a promise).
        let h = ScriptHost::new_quickjs(&format!("{GAME} globalThis.loaded = 0; Promise.resolve().then(() => {{ loaded = 1; }});")).unwrap();
        assert_eq!(h.call(100, |ctx| ctx.eval::<i32, _>("loaded")).unwrap(), 1);
    }

    /// No timers and no I/O: a promise only the app can resolve (its answer is a later host message) stays pending
    /// through the frames in between, and its awaiter runs in the entry of the message that resolves it.
    #[test]
    fn a_promise_a_later_host_message_resolves_resumes_its_awaiter_in_that_entry() {
        let h = promises();
        h.event("ask", &serde_json::json!({})).unwrap();
        assert_eq!(h.take_posts(), vec![serde_json::json!({ "t": "ask", "id": "a" })]);
        for _ in 0..3 {
            h.frame(1.0 / 60.0).unwrap();
        }
        let (trace, syncs) = took(&h);
        assert!(!trace.iter().any(|l| l.starts_with("answered")), "nothing resumes it between entries: {trace:?}");
        h.world.borrow_mut().take_changes();
        h.host_messages(&[serde_json::json!({ "t": "answer", "id": "a", "value": 7 })]).unwrap();
        assert_eq!(took(&h), (vec!["answered 7".to_string()], syncs + 1));
        assert_eq!(h.world.borrow().objects[&4].power, 0.75, "and what it changed is in the world when the entry returns");
        assert!(h.world.borrow_mut().take_changes().powers.contains(&4));
    }

    /// The jobs run within the entry's budget: a chain that queues itself for ever is ended when the time is up and
    /// the entry fails as one that spins does; so does a job that spins. The chain is still queued (the next entry
    /// runs into it) until the script stops it; then the host is as before.
    #[test]
    fn an_endless_chain_of_jobs_is_ended_by_the_budget() {
        let h = promises();
        let t = Instant::now();
        let err = h.call(FRAME_MS, |ctx| ctx.eval::<(), _>("globalThis.on = true; globalThis.turns = 0; const again = () => { turns++; if (on) Promise.resolve().then(again); }; again();")).unwrap_err();
        let ms = t.elapsed().as_millis();
        assert!(format!("{err}").contains("interrupted"), "{err}");
        assert!((FRAME_MS as u128..FRAME_MS as u128 + 500).contains(&ms), "ended after {ms} ms");
        let turns = |h: &ScriptHost| h.call(FRAME_MS, |ctx| ctx.eval::<f64, _>("turns"));
        assert!(format!("{}", turns(&h).unwrap_err()).contains("interrupted"), "the chain goes on after the next entry");
        h.call(FRAME_MS, |ctx| ctx.eval::<(), _>("on = false")).unwrap();
        let n = turns(&h).unwrap();
        assert!(n > 1000.0, "{n} turns");
        assert_eq!(turns(&h).unwrap(), n, "stopped");
        // A job that spins is interrupted where it is, and is gone: the next entry is as any other.
        for code in ["Promise.resolve().then(spin)", "(async () => { await null; spin(); })()"] {
            let t = Instant::now();
            let err = h.call(FRAME_MS, |ctx| ctx.eval::<(), _>(code)).unwrap_err();
            assert!(format!("{err}").contains("interrupted"), "{code}: {err}");
            assert!(t.elapsed().as_millis() < 1000, "{code}: ended after {} ms", t.elapsed().as_millis());
            h.frame(1.0 / 60.0).unwrap();
        }
        // An `async` function that never gets past its loop of awaits, left by a frame script.
        let h = ScriptHost::new_quickjs(&format!("{GAME}{PROMISES}").replace("frame: (dt) => left(\"frame\"),", "frame: (dt) => { (async () => { for (;;) await null; })(); },")).unwrap();
        h.setup("room", None).unwrap();
        let t = Instant::now();
        let err = h.frame(1.0 / 60.0).unwrap_err();
        assert!(format!("{err}").contains("interrupted"), "{err}");
        assert!(t.elapsed().as_millis() < 1000, "ended after {} ms", t.elapsed().as_millis());
    }

    /// A promise rejected that nothing handles is one error line of the entry it was rejected in, naming its reason
    /// (an error thrown in a job is such a rejection). One that gets its handler before the entry's jobs have run is
    /// none, and no entry reports another's.
    #[test]
    fn an_unhandled_rejection_is_reported_once() {
        let h = promises();
        let lines = |code: &str| {
            let (r, lines) = h.enter(100, |ctx| ctx.eval::<(), _>(code));
            r.unwrap();
            lines
        };
        let one = |code: &str| {
            let l = lines(code);
            assert_eq!(l.len(), 1, "{code}: {l:?}");
            l.into_iter().next().unwrap()
        };
        assert!(one("Promise.reject(new Error('lost'))").starts_with("unhandled rejection: Error: lost"));
        assert!(one("Promise.resolve().then(() => { throw new TypeError('thrown in a job'); })").starts_with("unhandled rejection: TypeError: thrown in a job (at "));
        assert!(one("(async () => { await null; null.x; })()").contains("cannot read property"));
        assert_eq!(one("Promise.reject('only text')"), "unhandled rejection: only text");
        assert_eq!(one("Promise.reject({ toString() { throw 1; } })"), "unhandled rejection: a value that cannot be shown");
        assert_eq!(lines("1"), Vec::<String>::new(), "reported in its own entry only");
        // Handled: at once, by an await's try, by a job later in the same entry.
        for code in [
            "Promise.reject(new Error('caught')).catch(() => {})",
            "(async () => { try { await Promise.reject(new Error('caught')); } catch (e) {} })()",
            "const p = Promise.reject(new Error('caught')); Promise.resolve().then(() => p.catch(() => {}))",
            "const f = async () => { throw new Error('caught'); }; (async () => { try { await f(); } catch (e) {} })()",
        ] {
            assert_eq!(lines(&format!("{{ {code} }}")), Vec::<String>::new(), "{code}");
        }
        // Many in one entry: the first by their reasons, the rest counted.
        let many = lines("for (let i = 0; i < 20; i++) Promise.reject(new Error('n' + i))");
        assert_eq!(many.len(), MAX_REJECTIONS + 1);
        assert!(many[0].starts_with("unhandled rejection: Error: n0") && many[MAX_REJECTIONS] == "unhandled rejection: 12 more in the same entry", "{many:?}");
        // An event's are lines of its log, after its handlers' own.
        let e = h.event("reject", &serde_json::json!({})).unwrap();
        assert_eq!(e.log.len(), 2, "{:?}", e.log);
        assert!(e.log[0] == "ok reject" && e.log[1].starts_with("✗ unhandled rejection: TypeError: thrown in a job"), "{:?}", e.log);
        assert_eq!(h.event("click", &serde_json::json!({})).unwrap().log, vec!["ok click"]);
        // A module that throws while it loads is the load's error (and a module's top-level await is waited for).
        let runtime = "export const defineGame = (g) => g; export function installNodeHost(game) { globalThis.__threert = { describe: () => JSON.stringify({ handlers: [], frame: false, keys: {}, late: game.late }) }; }";
        let err = ScriptHost::from_modules("await null; throw new Error('no game'); export default {};", runtime).err().unwrap();
        assert!(format!("{err}").contains("no game"), "{err}");
        let h = ScriptHost::from_modules("const late = await Promise.resolve().then(() => 5); export default { late };", runtime).unwrap();
        assert_eq!(h.info["late"], 5);
    }

    #[test]
    fn budgets_and_errors() {
        let h = ScriptHost::new_quickjs(GAME).unwrap();
        let t = Instant::now();
        let err = h.call(100, |ctx| ctx.eval::<(), _>("spin()")).unwrap_err();
        assert!(t.elapsed().as_millis() < 2000, "interrupted");
        assert!(format!("{err}").contains("interrupted"), "{err}");
        let err = h.call(100, |ctx| ctx.eval::<(), _>("null.x")).unwrap_err();
        assert!(format!("{err}").contains("cannot read property"), "{err}");
        let err = h.call(100, |ctx| ctx.eval::<(), _>("bad()")).unwrap_err();
        assert!(format!("{err}").contains("engine.material"), "{err}");
        // still usable afterwards
        assert!(h.setup("r", None).is_ok());
    }

    /// The host a game gets by default (JavaScriptCore on macOS, QuickJS elsewhere) keeps the budgets, whichever
    /// engine it is: a frame script that spins is ended and the host goes on; one that spends 150 ms in voxel edits,
    /// three times its budget, runs to its end (the engine's time is lent); one that spins after its edits is ended.
    #[test]
    fn the_default_host_keeps_the_budgets() {
        let bundle = r#"
            let mode = "";
            const box = [0.5, 0.5, 0.5, 5.5, 1.5, 5.5];
            globalThis.__threert = {
                describe: () => JSON.stringify({ handlers: [], frame: true, keys: {} }),
                setup: (room) => { mode = room; return "{}"; },
                frame: () => {
                    if (mode.startsWith("edits")) {
                        for (const t = __host_now(); __host_now() - t < 150; ) {
                            __engine.voxelEdit({ op: "carve", box });
                            __engine.voxelEdit({ op: "add", box, material: 1 });
                        }
                    }
                    if (mode.endsWith("spin")) for (;;) {}
                },
            };
        "#;
        let h = ScriptHost::new(bundle).unwrap();
        *h.voxels.borrow_mut() = crate::voxel::VoxelWorld::of_blocks(&[([0, 0, 0], [64, 16, 64], Some((0, 0)), true)], &mut h.world.borrow_mut(), &mut h.physics.borrow_mut());
        h.setup("edits", None).unwrap();
        h.frame(0.016).unwrap();
        for mode in ["spin", "edits-spin"] {
            h.setup(mode, None).unwrap();
            let t = Instant::now();
            let err = h.frame(0.016).unwrap_err();
            assert!(format!("{err}").contains("interrupted"), "{} {mode}: {err}", h.engine_name());
            assert!(t.elapsed().as_millis() < 2000, "{} {mode}: ended after {} ms", h.engine_name(), t.elapsed().as_millis());
        }
        h.setup("", None).unwrap();
        h.frame(0.016).unwrap();
    }

    /// A script that holds more memory than its cap is ended, in either engine (QuickJS refuses the allocation;
    /// JavaScriptCore's heap is looked at as the script runs), and the host goes on.
    ///
    /// The script takes its memory in `setup`, whose time budget is minutes, so that the cap is what ends it on any
    /// machine: a frame has 50 ms, and next to the other tests on a shared machine they were up before the cap was
    /// reached (the entry then fails for its time, as it should, and this test with it).
    #[test]
    fn a_script_over_its_memory_cap_is_ended() {
        let bundle = r#"
            globalThis.__threert = {
                describe: () => JSON.stringify({ handlers: [], frame: true, keys: {} }),
                setup: (room) => {
                    if (room === "arrays" || room === "objects") {
                        const keep = [];
                        for (let i = 0; i < 40; i++) keep.push(room === "arrays" ? new Uint8Array(1 << 20).fill(1) : Array.from({ length: 1 << 17 }, (_, k) => ({ k })));
                        for (;;) {}
                    }
                    return "{}";
                },
                frame: () => {},
            };
        "#;
        for h in [ScriptHost::new(bundle).unwrap(), ScriptHost::new_quickjs(bundle).unwrap()] {
            h.set_memory_cap_mb(16);
            for mode in ["arrays", "objects"] {
                let err = format!("{:#}", h.setup(mode, None).unwrap_err());
                // (QuickJS at its limit may not have the memory to make the error that says so: the entry fails with
                // an exception that is null.)
                assert!(err.to_lowercase().contains("memory") || (h.engine_name() == "quickjs" && err.contains("Null")), "{} {mode}: {err}", h.engine_name());
            }
            h.setup("", None).unwrap();
            h.frame(0.016).unwrap();
        }
    }

    /// The host's functions are one table (hostfn.rs), and a script engine is how their arguments are read: the two
    /// engines read alike. The same calls, right and wrong, in each: the same results, and the same exceptions by
    /// their kind and their text.
    #[test]
    fn both_engines_read_a_calls_arguments_alike() {
        let bundle = r##"
            const probe = [];
            const tri = [new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), new Float32Array(6), new Uint32Array([0, 1, 2])];
            const calls = {
                now: () => typeof __host_now(),
                levelBody: () => __engine.voxelLevelBody(),
                gone: () => __engine.voxelGone(),
                poses: () => { const p = __engine.physicsPoses(); return p.constructor.name + " " + p.length; },
                preload: () => __engine.preloadModel("../outside.glb", null),
                geometry: () => __engine.geometry(5, ...tri),
                geometryWithParts: () => __engine.geometry(6, ...tri, null, new Float32Array(9)),
                geometryOfArrays: () => __engine.geometry(7, [0, 0, 0], tri[1], tri[2], tri[3]),
                geometryShort: () => __engine.geometry(8, tri[0]),
                geometryEmpty: () => __engine.geometry(9, new Float32Array(0), new Float32Array(0), new Float32Array(0), new Uint32Array(0), new Uint32Array(0)),
                proceduralEmpty: () => __engine.procedural(10, "f", new Float32Array(0), new Uint32Array(0)),
                partOfABuffer: () => __engine.geometry(11, new Float32Array(new ArrayBuffer(64), 4, 9).fill(0.5), tri[1], tri[2], new Uint32Array(new ArrayBuffer(32), 8, 3).fill(0)),
                texture: () => __engine.texture(3, { size: [1, 1], srgb: true, wrap: true, repeat: [1, 1], offset: [0, 0] }, new Uint8ClampedArray([1, 2, 3, 4])),
                textureOfFloats: () => __engine.texture(4, { size: [1, 1], srgb: true, wrap: true, repeat: [1, 1], offset: [0, 0] }, [1, 2, 3, 4]),
                material: () => __engine.material(1, { name: "m", color: [1, 1, 1], opacity: 1, metalness: 0, roughness: 1, emissive: [0, 0, 0], emissiveIntensity: 0, doubleSided: false, extra: undefined }),
                materialBad: () => __engine.material(1, { color: "red" }),
                materialId: () => __engine.material(1.5, {}),
                materialIdText: () => __engine.material("1", {}),
                materialNone: () => __engine.material(),
                transformNoObject: () => __engine.transform(99, new Float32Array(10)),
                transformOfArray: () => __engine.transform(99, [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]),
                visibleOfNumber: () => __engine.visible(1, 1),
                shaderShort: () => __engine.shader("a", "b"),
                customData: () => __engine.customData(99, "no"),
                swayOff: () => __engine.sway(99, null),
                readOutside: () => __engine.readAsset("../x"),
                renderingBad: () => __engine.setRendering("{"),
                encode: () => __host_base64_encode(new Uint8Array([9, 0, 1, 2, 255]).subarray(1)),
                encodeClamped: () => __host_base64_encode(new Uint8ClampedArray([0, 1, 2, 300])),
                encodeOfArray: () => __host_base64_encode([1, 2]),
                decode: () => Array.from(__host_base64_decode("AAEC/w==")).join(),
                decodeBad: () => __host_base64_decode("**"),
                decodeOfNumber: () => __host_base64_decode(5),
                post: () => __host_post(JSON.stringify({ t: "hello" })),
                canvas: () => Array.from(__host_canvas2d(900, 1, 1, true, null, JSON.stringify([["fillStyle", "#102040"], ["fillRect", 0, 0, 1, 1]]))).join(),
                canvasWritten: () => Array.from(__host_canvas2d(900, 1, 1, false, new Uint8ClampedArray([9, 8, 7, 255]), "")).join(),
                canvasNotKept: () => __host_canvas2d(901, 1, 1, false, null, ""),
                canvasReleased: () => { __host_canvas2d_release(900); return __host_canvas2d(900, 1, 1, false, null, ""); },
                metrics: () => { const m = JSON.parse(__host_text_metrics('[["font", "20px sans-serif"]]', "abc")); return m.length === 12 && m[0] > 10; },
                finalization: () => typeof FinalizationRegistry,
                font: () => __host_font("italic   12px serif") + " | " + __host_font("12 pixels"),
            };
            for (const [name, call] of Object.entries(calls)) {
                try {
                    const r = call();
                    probe.push(`${name} = ${r === undefined ? "undefined" : JSON.stringify(r)}`);
                } catch (e) {
                    probe.push(`${name} ! ${e.name}: ${String(e.message).split("\n")[0]}`);
                }
            }
            globalThis.__threert = {
                describe: () => JSON.stringify({ handlers: [], frame: false, keys: {}, probe }),
                setup: () => "{}",
            };
        "##;
        let probe = |h: ScriptHost| -> Vec<String> { serde_json::from_value(h.info["probe"].clone()).unwrap() };
        let quickjs = probe(ScriptHost::new_quickjs(bundle).unwrap());
        let default = probe(ScriptHost::new(bundle).unwrap());
        assert_eq!(quickjs.len(), default.len());
        for (a, b) in quickjs.iter().zip(&default) {
            assert_eq!(a, b, "QuickJS and the default engine");
        }
        let has = |line: &str| assert!(quickjs.iter().any(|l| l == line), "{line:?} in {quickjs:#?}");
        has("levelBody = -1");
        has("poses = \"Float32Array 0\"");
        has("preload = false");
        has("geometry = undefined");
        has("geometryWithParts = undefined");
        has("geometryOfArrays ! TypeError: engine.geometry: argument 2 is not a Float32Array");
        has("geometryShort ! TypeError: engine.geometry: argument 3 is not a Float32Array");
        has("texture = undefined");
        has("textureOfFloats ! TypeError: engine.texture: argument 3 is not a Uint8Array");
        has("material = undefined");
        has("materialId ! TypeError: engine.material: argument 1 is not an unsigned integer");
        has("materialIdText ! TypeError: engine.material: argument 1 is not a number");
        has("materialNone ! TypeError: engine.material: argument 1 is not a number");
        has("transformOfArray ! TypeError: engine.transform: argument 2 is not a Float32Array");
        has("visibleOfNumber ! TypeError: engine.visible: argument 2 is not a boolean");
        has("shaderShort ! TypeError: engine.shader: argument 3 is not a string");
        has("customData ! TypeError: engine.customData: argument 2 is not an array of numbers");
        has("encode = \"AAEC/w==\"");
        has("encodeClamped = \"AAEC/w==\"");
        has("encodeOfArray ! TypeError: __host_base64_encode: argument 1 is not a Uint8Array");
        has("decode = \"0,1,2,255\"");
        has("decodeOfNumber ! TypeError: __host_base64_decode: argument 1 is not a string");
        has("post = true");
        has("canvas = \"16,32,64,255\"");
        has("canvasWritten = \"9,8,7,255\"");
        has("canvasNotKept = undefined");
        has("canvasReleased = undefined");
        has("metrics = true");
        has("finalization = \"function\"");
        has("font = \"italic 12px serif | undefined\"");
        assert!(quickjs.iter().any(|l| l.starts_with("materialBad ! TypeError: engine.material")), "{quickjs:#?}");
        assert!(quickjs.iter().any(|l| l.starts_with("transformNoObject ! Error: ")), "{quickjs:#?}");
        assert!(quickjs.iter().any(|l| l.starts_with("readOutside ! Error: readAsset")), "{quickjs:#?}");
        assert!(quickjs.iter().any(|l| l.starts_with("decodeBad ! TypeError: __host_base64_decode")), "{quickjs:#?}");
        assert!(quickjs.iter().any(|l| l.starts_with("renderingBad ! TypeError")), "{quickjs:#?}");
    }

    /// A canvas in a script goes on after its pixels were read, as a canvas does: the style, the transform, the clip
    /// and a gradient set before the read still hold for what is drawn after it. With that: a gradient on a second
    /// canvas, a pattern, pixels put and drawn over, a resize that starts the canvas over, the transform read back,
    /// a text's metrics. The same in both engines.
    #[test]
    fn a_scripts_canvas_goes_on_after_a_read_back() {
        let bundle = r##"
            const px = (ctx, x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data).join();
            const c = new OffscreenCanvas(8, 8), ctx = c.getContext("2d");
            const g = ctx.createLinearGradient(0, 0, 8, 0);
            g.addColorStop(0, "#ff0000");
            g.addColorStop(1, "#ff0000");
            ctx.translate(4, 0);
            ctx.beginPath();
            ctx.rect(0, 0, 2, 8);
            ctx.clip();
            ctx.fillStyle = "#00ff00";
            ctx.fillRect(-4, 0, 8, 4);
            const probe = { first: px(ctx, 4, 1) };
            ctx.fillRect(-4, 4, 8, 2);
            probe.styleKept = px(ctx, 5, 5);
            probe.clipKept = px(ctx, 1, 5);
            ctx.fillStyle = g;
            ctx.fillRect(-4, 6, 8, 2);
            probe.gradient = px(ctx, 5, 7);
            probe.transform = ctx.getTransform().e;
            // The same gradient on another canvas, which becomes a pattern on a third.
            const c2 = new OffscreenCanvas(2, 2), x2 = c2.getContext("2d");
            x2.fillStyle = g;
            x2.fillRect(0, 0, 1, 2);
            probe.gradientElsewhere = px(x2, 0, 1);
            const c3 = new OffscreenCanvas(4, 4), x3 = c3.getContext("2d");
            x3.fillStyle = x3.createPattern(c2, "repeat");
            x3.fillRect(0, 0, 4, 4);
            probe.pattern = [px(x3, 0, 0), px(x3, 1, 0), px(x3, 2, 3)].join(" ");
            // Pixels put, then drawn over: both are there.
            const img = x3.createImageData(1, 1);
            img.data.set([9, 8, 7, 255]);
            x3.putImageData(img, 3, 3);
            x3.fillStyle = "#0000ff";
            x3.fillRect(0, 0, 1, 1);
            probe.putThenDrawn = [px(x3, 3, 3), px(x3, 0, 0)].join(" ");
            // A resize starts the canvas over: cleared, the state a new canvas's.
            c.width = 8;
            const again = c.getContext("2d");
            again.fillRect(0, 0, 1, 1);
            probe.resized = [px(again, 0, 0), px(again, 4, 1), again.getTransform().e, again.fillStyle].join(" ");
            again.font = "bold  20px   sans-serif";
            again.font = "not a font value";
            const m = again.measureText("Mg");
            probe.metrics = [again.font, m.width > 10, m.fontBoundingBoxAscent > 0, m.actualBoundingBoxDescent > 0].join(" ");
            again.globalAlpha = 7;
            again.lineCap = "pointy";
            probe.ignored = [again.globalAlpha, again.lineCap].join(" ");
            globalThis.__threert = { describe: () => JSON.stringify({ handlers: [], frame: false, keys: {}, probe }), setup: () => "{}" };
        "##;
        let quickjs = ScriptHost::new_quickjs(bundle).unwrap().info["probe"].clone();
        let default = ScriptHost::new(bundle).unwrap().info["probe"].clone();
        assert_eq!(quickjs, default, "QuickJS and the default engine");
        assert_eq!(
            quickjs,
            serde_json::json!({
                "first": "0,255,0,255",
                "styleKept": "0,255,0,255",
                "clipKept": "0,0,0,0",
                "gradient": "255,0,0,255",
                "transform": 4,
                "gradientElsewhere": "255,0,0,255",
                "pattern": "255,0,0,255 0,0,0,0 255,0,0,255",
                "putThenDrawn": "9,8,7,255 0,0,255,255",
                "resized": "0,0,0,255 0,0,0,0 0 #000000",
                "metrics": "bold 20px sans-serif true true true",
                "ignored": "1 butt",
            })
        );
    }

    #[test]
    fn headless_canvas2d_draws_procedural_textures_in_default_and_quickjs_hosts() {
        let bundle = r##"
            globalThis.__threert = {
                describe: () => JSON.stringify({ handlers: [], frame: false, keys: {} }),
                setup: () => {
                    const c = document.createElement("canvas");
                    c.width = 64;
                    c.height = 32;
                    const ctx = c.getContext("2d");
                    ctx.fillStyle = "#123456";
                    ctx.fillRect(0, 0, 64, 32);
                    ctx.font = "bold 18px sans-serif";
                    ctx.fillStyle = "#00ffcc";
                    ctx.textAlign = "center";
                    ctx.textBaseline = "middle";
                    ctx.fillText("海风CAFE", 32, 16);
                    const img = ctx.getImageData(0, 0, 64, 32);
                    __engine.texture(10, { size: [64, 32], srgb: true, wrap: true, repeat: [1, 1], offset: [0, 0] }, img.data);
                    return "{}";
                },
            };
        "##;
        for h in [ScriptHost::new(bundle).unwrap(), ScriptHost::new_quickjs(bundle).unwrap()] {
            h.setup("local", None).unwrap();
            let w = h.world.borrow();
            match &w.textures[&10].source {
                TextureSource::Pixels { width, height, rgba } => {
                    assert_eq!((*width, *height, rgba.len()), (64, 32, 64 * 32 * 4));
                    assert_eq!(&rgba[0..4], &[0x12, 0x34, 0x56, 0xff]);
                    let bright = rgba.chunks_exact(4).filter(|p| p[1] > 180).count();
                    assert!(bright > 15, "engine {}: expected text pixels, got {bright}", h.engine_name());
                }
                other => panic!("expected Pixels, got {other:?}"),
            }
        }
        #[cfg(target_os = "macos")]
        if std::env::var("THREERT_JS").ok().as_deref() != Some("quickjs") {
            assert_eq!(ScriptHost::new(bundle).unwrap().engine_name(), "jsc");
        }
    }
}
