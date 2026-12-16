// Complete Browser / DOM / Canvas2D / WebAudio / Fetch / ImageBitmap / Storage environment
// for running ThreeRT `meshy.land` HTML5 + Three.js games inside PS Vita QuickJS.

import {
  CustomEvent as LinkedomCustomEvent,
  DOMParser,
  Event as LinkedomEvent,
  EventTarget as LinkedomEventTarget,
  InputEvent as LinkedomInputEvent,
} from "linkedom";
import {
  SoftwareCanvas2DContext,
  type VitaCanvasSurface,
  VitaImageData,
} from "./canvas2d.ts";
import {
  clearPendingTextures,
  drainCompletedTextures,
  registerPendingTexture,
} from "./vita-three.ts";

const g = globalThis as any;
let winTarget: any = new LinkedomEventTarget();

// ---------------------------------------------------------------------------
// 1. Hardware Clock, Timers, rAF & Window Event Registry (Session-Scoped)
// ---------------------------------------------------------------------------

interface TimerEntry {
  id: number;
  fn: (...args: any[]) => void;
  args: any[];
  dueMs: number;
  intervalMs: number; // 0 for one-shot setTimeout
  cancelled: boolean;
}

let nextTimerId = 1;
const timers = new Map<number, TimerEntry>();
let nextRafId = 1;
let rafQueue = new Map<number, (timeMs: number) => void>();

const pendingFetches = new Map<
  number,
  {
    resolve: (resp: any) => void;
    reject: (err: Error) => void;
    url: string;
  }
>();

const objectUrls = new Map<string, Uint8Array>();
const objectUrlsSrc = new Map<string, string>();
let nextBlobId = 1;

function queueRawNativeFetch(resolved: string, method: string): Promise<VitaResponse> {
  const gxm = g.__gxm3d;
  if (!gxm?.fetchStart) {
    return Promise.reject(new Error("Vita native fetch unavailable"));
  }
  const reqId = gxm.fetchStart(resolved, method) as number;
  if (!reqId) {
    return Promise.reject(new Error(`Failed to queue fetch for ${resolved}`));
  }
  return new Promise((resolve, reject) => {
    pendingFetches.set(reqId, { resolve, reject, url: resolved });
  });
}

const windowListeners = new Map<string, Set<any>>();
let storageDirty = false;
let activeStorageNs = "default";
let storageMap = new Map<string, string>();
let lastStorageFlushMs = 0;
let getMaxTexDimFn: () => number = () => 512;

export function vitaNowMs(): number {
  return g.__gxm3d?.nowMs ? g.__gxm3d.nowMs() : Date.now();
}

export function drainCompletedFetches(): void {
  const gxm = g.__gxm3d;
  if (!gxm?.fetchPoll || pendingFetches.size === 0) return;
  const items = gxm.fetchPoll(12) as Array<{
    id: number;
    status: number;
    mime: string;
    url: string;
    body?: ArrayBuffer;
    error?: string;
  }>;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const waiter = pendingFetches.get(item.id);
    if (!waiter) continue;
    pendingFetches.delete(item.id);
    if (item.error) {
      waiter.reject(new Error(item.error));
    } else {
      const bytes = item.body ? new Uint8Array(item.body) : new Uint8Array(0);
      waiter.resolve(
        new VitaResponse(bytes, {
          status: item.status || 200,
          url: item.url || waiter.url,
          headers: { "content-type": item.mime || "application/octet-stream" },
        }),
      );
    }
  }
}

export function tickVitaWebSession(
  nowMs: number,
  gameAnimLoop: ((t: number) => void) | null,
): void {
  drainCompletedFetches();
  drainCompletedTextures();

  // 1. Fire due setTimeout / setInterval callbacks (bounded per frame so timers never starve GXM)
  if (timers.size > 0) {
    const due: TimerEntry[] = [];
    for (const entry of timers.values()) {
      if (!entry.cancelled && nowMs >= entry.dueMs) {
        due.push(entry);
      }
    }
    for (let i = 0; i < due.length && i < 24; i++) {
      const entry = due[i]!;
      if (entry.cancelled) continue;
      if (entry.intervalMs > 0) {
        entry.dueMs = nowMs + entry.intervalMs;
      } else {
        timers.delete(entry.id);
      }
      try {
        entry.fn(...entry.args);
      } catch (err) {
        console.error("[Vita timer error]", err);
      }
    }
  }

  // 2. Fire queued requestAnimationFrame callbacks
  if (rafQueue.size > 0) {
    const batch = rafQueue;
    rafQueue = new Map();
    for (const cb of batch.values()) {
      try {
        cb(nowMs);
      } catch (err) {
        console.error("[Vita rAF error]", err);
      }
    }
  }

  // 3. Fire renderer.setAnimationLoop callback
  if (gameAnimLoop) {
    gameAnimLoop(nowMs);
  }

  // 4. Debounced persistent localStorage flush (at most once every 1.5s)
  if (storageDirty && nowMs - lastStorageFlushMs > 1500) {
    flushStorage(nowMs);
  }
}

function flushStorage(nowMs: number): void {
  if (!storageDirty) return;
  storageDirty = false;
  lastStorageFlushMs = nowMs;
  try {
    const obj: Record<string, string> = {};
    for (const [k, v] of storageMap) obj[k] = v;
    g.__gxm3d?.storageWrite?.(activeStorageNs, JSON.stringify(obj));
  } catch {}
}

export function resetVitaWebSession(): void {
  flushStorage(vitaNowMs());
  timers.clear();
  rafQueue.clear();
  pendingFetches.clear();
  clearPendingTextures();
  objectUrls.clear();
  objectUrlsSrc.clear();
  windowListeners.clear();
  winTarget = new LinkedomEventTarget();
  activeTouchContacts.clear();
  pointerCaptures.clear();
  g.__game = undefined;
  g.THREE = undefined;
  g.visualViewport = undefined;
  g.onkeydown = null;
  g.onkeyup = null;
  g.onresize = null;
  g.onblur = null;
  g.onfocus = null;
  g.onpointerdown = null;
  g.onpointermove = null;
  g.onpointerup = null;
  if (g.document) {
    try {
      g.document.body?.replaceChildren?.();
      g.document.head?.replaceChildren?.();
      g.document.documentElement?.replaceChildren?.();
    } catch {}
    g.document = undefined;
  }
}

// ---------------------------------------------------------------------------
// 2. UTF-8, Base64, URL, Events, Fetch & WebAudio Classes
// ---------------------------------------------------------------------------

export function utf8Decode(bytes: Uint8Array): string {
  if (!bytes || bytes.byteLength === 0) return "";
  if (g.__gxm3d?.utf8Decode) {
    return g.__gxm3d.utf8Decode(bytes) as string;
  }
  const chunks: string[] = [];
  let cur = "";
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    const b0 = bytes[i++]!;
    let cp: number;
    if (b0 < 0x80) {
      cp = b0;
    } else if ((b0 & 0xe0) === 0xc0 && i < len) {
      cp = ((b0 & 0x1f) << 6) | (bytes[i++]! & 0x3f);
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < len) {
      cp = ((b0 & 0x0f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f);
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < len) {
      cp =
        ((b0 & 0x07) << 18) |
        ((bytes[i++]! & 0x3f) << 12) |
        ((bytes[i++]! & 0x3f) << 6) |
        (bytes[i++]! & 0x3f);
    } else {
      cp = 0xfffd;
    }
    if (cp <= 0xffff) {
      cur += String.fromCharCode(cp);
    } else {
      const u = cp - 0x10000;
      cur += String.fromCharCode(0xd800 + (u >> 10), 0xdc00 + (u & 0x3ff));
    }
    if (cur.length >= 4096) {
      chunks.push(cur);
      cur = "";
    }
  }
  if (cur) chunks.push(cur);
  return chunks.join("");
}

export function utf8Encode(str: string): Uint8Array {
  const s = String(str ?? "");
  if (s.length === 0) return new Uint8Array(0);
  if (g.__gxm3d?.utf8Encode) {
    return new Uint8Array(g.__gxm3d.utf8Encode(s) as ArrayBuffer);
  }
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c < 0x10000) {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else {
      out.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64Decode(b64: string): Uint8Array {
  if (g.__gxm3d?.base64Decode) {
    return new Uint8Array(g.__gxm3d.base64Decode(String(b64 ?? "")) as ArrayBuffer);
  }
  const clean = String(b64).replace(/[^A-Za-z0-9+/=]/g, "");
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_CHARS.indexOf(clean[i] ?? "A");
    const c1 = B64_CHARS.indexOf(clean[i + 1] ?? "A");
    const c2 = clean[i + 2] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 2] ?? "A");
    const c3 = clean[i + 3] === "=" ? -1 : B64_CHARS.indexOf(clean[i + 3] ?? "A");
    const triple = (c0 << 18) | (c1 << 12) | (Math.max(0, c2) << 6) | Math.max(0, c3);
    out.push((triple >> 16) & 0xff);
    if (c2 >= 0) out.push((triple >> 8) & 0xff);
    if (c3 >= 0) out.push(triple & 0xff);
  }
  return new Uint8Array(out);
}

function base64Encode(bin: string): string {
  let out = "";
  for (let i = 0; i < bin.length; i += 3) {
    const b0 = bin.charCodeAt(i) & 0xff;
    const has1 = i + 1 < bin.length;
    const has2 = i + 2 < bin.length;
    const b1 = has1 ? bin.charCodeAt(i + 1) & 0xff : 0;
    const b2 = has2 ? bin.charCodeAt(i + 2) & 0xff : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64_CHARS[(n >> 18) & 63];
    out += B64_CHARS[(n >> 12) & 63];
    out += has1 ? B64_CHARS[(n >> 6) & 63] : "=";
    out += has2 ? B64_CHARS[n & 63] : "=";
  }
  return out;
}

class VitaURLSearchParams {
  private pairs: Array<[string, string]> = [];
  constructor(init?: string | Record<string, string> | Array<[string, string]>) {
    if (!init) return;
    if (typeof init === "string") {
      const q = init.startsWith("?") ? init.slice(1) : init;
      if (!q) return;
      for (const part of q.split("&")) {
        if (!part) continue;
        const eq = part.indexOf("=");
        if (eq === -1) this.pairs.push([decodeURIComponent(part), ""]);
        else {
          this.pairs.push([
            decodeURIComponent(part.slice(0, eq)),
            decodeURIComponent(part.slice(eq + 1)),
          ]);
        }
      }
    } else if (Array.isArray(init)) {
      for (const [k, v] of init) this.pairs.push([String(k), String(v)]);
    } else if (typeof init === "object") {
      for (const [k, v] of Object.entries(init)) this.pairs.push([k, String(v)]);
    }
  }
  get(key: string): string | null {
    const f = this.pairs.find(([k]) => k === key);
    return f ? f[1] : null;
  }
  getAll(key: string): string[] {
    return this.pairs.filter(([k]) => k === key).map(([, v]) => v);
  }
  has(key: string): boolean {
    return this.pairs.some(([k]) => k === key);
  }
  set(key: string, val: string): void {
    const s = String(val);
    let replaced = false;
    this.pairs = this.pairs.filter(([k], idx) => {
      if (k !== key) return true;
      if (!replaced) {
        this.pairs[idx] = [key, s];
        replaced = true;
        return true;
      }
      return false;
    });
    if (!replaced) this.pairs.push([key, s]);
  }
  append(key: string, val: string): void {
    this.pairs.push([key, String(val)]);
  }
  delete(key: string): void {
    this.pairs = this.pairs.filter(([k]) => k !== key);
  }
  forEach(cb: (v: string, k: string) => void): void {
    for (const [k, v] of this.pairs) cb(v, k);
  }
  entries() { return this.pairs[Symbol.iterator](); }
  keys() { return this.pairs.map(([k]) => k)[Symbol.iterator](); }
  values() { return this.pairs.map(([, v]) => v)[Symbol.iterator](); }
  [Symbol.iterator]() { return this.entries(); }
  toString(): string {
    return this.pairs
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");
  }
}

function normalizePath(path: string): string {
  const trailingDir =
    path.endsWith("/") ||
    path.endsWith("/.") ||
    path.endsWith("/..") ||
    path === "." ||
    path === "..";
  const parts = path.split("/");
  const stack: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  const joined = "/" + stack.join("/");
  return trailingDir && !joined.endsWith("/") ? joined + "/" : joined;
}

class VitaURL {
  public protocol = "https:";
  public hostname = "localhost";
  public port = "";
  public pathname = "/";
  public search = "";
  public hash = "";
  public readonly searchParams: VitaURLSearchParams;

  constructor(input: string | VitaURL, base?: string | VitaURL) {
    const raw = String(input ?? "").trim();
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !raw.startsWith("http://") && !raw.startsWith("https://")) {
      // Special scheme: blob: or data:
      const colon = raw.indexOf(":");
      this.protocol = raw.slice(0, colon + 1).toLowerCase();
      this.hostname = "";
      this.pathname = raw.slice(colon + 1);
      this.searchParams = new VitaURLSearchParams();
      return;
    }

    let full = raw;
    if (!/^https?:\/\//i.test(raw)) {
      const bStr = base ? String(base) : (g.location?.href ?? "https://meshy.land/");
      const b = new VitaURL(bStr);
      this.protocol = b.protocol;
      this.hostname = b.hostname;
      this.port = b.port;
      if (raw.startsWith("//")) {
        full = `${b.protocol}${raw}`;
      } else if (raw.startsWith("/")) {
        const [p, rest] = splitPathQueryHash(raw);
        this.pathname = normalizePath(p);
        this.applyQueryHash(rest);
        this.searchParams = new VitaURLSearchParams(this.search);
        return;
      } else if (raw.startsWith("?")) {
        this.pathname = b.pathname;
        this.applyQueryHash(raw);
        this.searchParams = new VitaURLSearchParams(this.search);
        return;
      } else if (raw.startsWith("#")) {
        this.pathname = b.pathname;
        this.search = b.search;
        this.hash = raw;
        this.searchParams = new VitaURLSearchParams(this.search);
        return;
      } else {
        const dir = b.pathname.slice(0, b.pathname.lastIndexOf("/") + 1) || "/";
        const [p, rest] = splitPathQueryHash(raw);
        this.pathname = normalizePath(dir + p);
        this.applyQueryHash(rest);
        this.searchParams = new VitaURLSearchParams(this.search);
        return;
      }
    }

    const m = /^(https?:)\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?(#.*)?$/i.exec(full);
    if (!m) throw new TypeError(`Invalid URL: ${raw}`);
    this.protocol = m[1]!.toLowerCase();
    const hostPort = m[2]!;
    const colon = hostPort.indexOf(":");
    if (colon !== -1) {
      this.hostname = hostPort.slice(0, colon);
      this.port = hostPort.slice(colon + 1);
    } else {
      this.hostname = hostPort;
    }
    this.pathname = normalizePath(m[3] || "/");
    this.search = m[4] || "";
    this.hash = m[5] || "";
    this.searchParams = new VitaURLSearchParams(this.search);
  }

  private applyQueryHash(rest: string) {
    const hashIdx = rest.indexOf("#");
    const qPart = hashIdx === -1 ? rest : rest.slice(0, hashIdx);
    this.hash = hashIdx === -1 ? "" : rest.slice(hashIdx);
    this.search = qPart.startsWith("?") ? qPart : qPart ? `?${qPart}` : "";
  }

  get host(): string {
    return this.port ? `${this.hostname}:${this.port}` : this.hostname;
  }

  get origin(): string {
    if (!this.hostname) return "null";
    return `${this.protocol}//${this.host}`;
  }

  get href(): string {
    if (this.protocol !== "http:" && this.protocol !== "https:") {
      return `${this.protocol}${this.pathname}`;
    }
    const qs = this.searchParams.toString();
    const s = qs ? `?${qs}` : this.search;
    return `${this.protocol}//${this.host}${this.pathname}${s}${this.hash}`;
  }

  toString(): string {
    return this.href;
  }

  static createObjectURL(blob: any): string {
    const id = `blob:threert-vita/${nextBlobId++}`;
    if (typeof blob?.__srcUrl === "string" && blob.__srcUrl.length > 0) {
      objectUrlsSrc.set(id, blob.__srcUrl);
    }
    const bytes: Uint8Array =
      blob?._bytes instanceof Uint8Array
        ? blob._bytes
        : blob instanceof Uint8Array
          ? blob
          : new Uint8Array(0);
    objectUrls.set(id, bytes);
    return id;
  }

  static revokeObjectURL(url: string): void {
    objectUrls.delete(url);
    objectUrlsSrc.delete(url);
  }
}

function splitPathQueryHash(s: string): [string, string] {
  const q = s.indexOf("?");
  const h = s.indexOf("#");
  const cut = q === -1 ? h : h === -1 ? q : Math.min(q, h);
  return cut === -1 ? [s, ""] : [s.slice(0, cut), s.slice(cut)];
}

class VitaBlob {
  public _bytes: Uint8Array;
  public readonly type: string;
  public __srcUrl?: string;
  constructor(parts: any[] = [], options: { type?: string; __srcUrl?: string } = {}) {
    this.type = options.type ?? "";
    if (options.__srcUrl) this.__srcUrl = options.__srcUrl;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (const p of parts) {
      let u8: Uint8Array;
      if (p instanceof Uint8Array) {
        u8 = p;
      } else if (ArrayBuffer.isView(p)) {
        u8 = new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
      } else if (p instanceof ArrayBuffer) {
        u8 = new Uint8Array(p);
      } else if (p instanceof VitaBlob) {
        u8 = p._bytes;
      } else {
        u8 = utf8Encode(String(p ?? ""));
      }
      chunks.push(u8);
      total += u8.byteLength;
    }
    if (chunks.length === 1) {
      this._bytes = chunks[0]!;
    } else {
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      this._bytes = merged;
    }
  }
  get size(): number { return this._bytes.byteLength; }
  private async _ensureBytes(): Promise<Uint8Array> {
    if (this._bytes.byteLength === 0 && this.__srcUrl) {
      const resp = await queueRawNativeFetch(this.__srcUrl, "GET");
      this._bytes = await resp.bytes();
    }
    return this._bytes;
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const b = await this._ensureBytes();
    if (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength) {
      return b.buffer as ArrayBuffer;
    }
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }
  async bytes(): Promise<Uint8Array> { return this._ensureBytes(); }
  async text(): Promise<string> { return utf8Decode(await this._ensureBytes()); }
  slice(start = 0, end = this._bytes.byteLength, contentType = ""): VitaBlob {
    return new VitaBlob([this._bytes.subarray(start, end)], { type: contentType });
  }
}

class VitaHeaders {
  private map = new Map<string, string>();
  constructor(init?: Record<string, string> | Array<[string, string]> | VitaHeaders) {
    if (!init) return;
    if (init instanceof VitaHeaders) {
      for (const [k, v] of init.map) this.map.set(k, v);
    } else if (Array.isArray(init)) {
      for (const [k, v] of init) this.map.set(k.toLowerCase(), String(v));
    } else {
      for (const [k, v] of Object.entries(init)) this.map.set(k.toLowerCase(), String(v));
    }
  }
  get(k: string): string | null { return this.map.get(k.toLowerCase()) ?? null; }
  has(k: string): boolean { return this.map.has(k.toLowerCase()); }
  set(k: string, v: string): void { this.map.set(k.toLowerCase(), String(v)); }
  append(k: string, v: string): void { this.set(k, v); }
  delete(k: string): void { this.map.delete(k.toLowerCase()); }
  forEach(cb: (v: string, k: string) => void): void {
    for (const [k, v] of this.map) cb(v, k);
  }
}

class VitaReadableStream {
  public locked = false;
  private _chunks: any[] = [];
  private _closed = false;
  private _errored: any = null;
  private _hasError = false;
  private _waiters: Array<{
    resolve: (res: { done: boolean; value: any }) => void;
    reject: (err: any) => void;
  }> = [];
  private _source: any;
  private _controller: any;

  constructor(underlyingSource: any = {}) {
    this._source = underlyingSource || {};
    const controller = {
      desiredSize: 1,
      enqueue: (chunk: any) => {
        if (this._closed || this._hasError) return;
        if (this._waiters.length > 0) {
          this._waiters.shift()!.resolve({ done: false, value: chunk });
        } else {
          this._chunks.push(chunk);
        }
      },
      close: () => {
        if (this._closed || this._hasError) return;
        this._closed = true;
        while (this._waiters.length > 0) {
          this._waiters.shift()!.resolve({ done: true, value: undefined });
        }
      },
      error: (err: any) => {
        if (this._closed || this._hasError) return;
        this._hasError = true;
        this._errored = err ?? new Error("ReadableStream error");
        while (this._waiters.length > 0) {
          this._waiters.shift()!.reject(this._errored);
        }
      },
    };
    this._controller = controller;
    try {
      const startRes = this._source.start?.(controller);
      if (startRes && typeof startRes.then === "function") {
        startRes.then(undefined, (err: any) => controller.error(err));
      }
    } catch (err) {
      controller.error(err);
    }
  }

  getReader() {
    this.locked = true;
    return {
      read: (): Promise<{ done: boolean; value: any }> => {
        if (this._chunks.length > 0) {
          return Promise.resolve({ done: false, value: this._chunks.shift() });
        }
        if (this._hasError) {
          return Promise.reject(this._errored);
        }
        if (this._closed) {
          return Promise.resolve({ done: true, value: undefined });
        }
        if (typeof this._source.pull === "function") {
          try {
            const pullRes = this._source.pull(this._controller);
            if (pullRes && typeof pullRes.then === "function") {
              pullRes.then(undefined, (err: any) => this._controller.error(err));
            }
          } catch (err) {
            this._controller.error(err);
          }
          if (this._chunks.length > 0) {
            return Promise.resolve({ done: false, value: this._chunks.shift() });
          }
          if (this._hasError) {
            return Promise.reject(this._errored);
          }
          if (this._closed) {
            return Promise.resolve({ done: true, value: undefined });
          }
        }
        return new Promise((resolve, reject) => {
          this._waiters.push({ resolve, reject });
        });
      },
      releaseLock: () => {
        this.locked = false;
      },
      cancel: async (reason?: any) => {
        this._closed = true;
        this._chunks.length = 0;
        this.locked = false;
        await this._source.cancel?.(reason);
      },
    };
  }
}

function toUint8Chunk(val: any): Uint8Array {
  if (val instanceof Uint8Array) return val;
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (val instanceof VitaBlob) return val._bytes;
  return utf8Encode(String(val ?? ""));
}

class VitaResponse {
  public readonly status: number;
  public readonly ok: boolean;
  public readonly statusText: string;
  public readonly url: string;
  public readonly headers: VitaHeaders;
  private _syncBytes: Uint8Array | null = null;
  private _streamSource: { getReader: () => any } | null = null;
  private _resolvedPromise: Promise<Uint8Array> | null = null;
  private _lazyImageUrl: string | null = null;
  private _bodyUsed = false;

  constructor(
    bodyInput?: any,
    init: { status?: number; statusText?: string; url?: string; headers?: any; lazyImageUrl?: string } = {},
  ) {
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.statusText = init.statusText ?? (this.ok ? "OK" : "Error");
    this.url = init.url ?? "";
    this.headers = new VitaHeaders(init.headers);

    if (init.lazyImageUrl) {
      this._lazyImageUrl = init.lazyImageUrl;
    } else if (bodyInput == null) {
      this._syncBytes = new Uint8Array(0);
    } else if (typeof bodyInput.getReader === "function") {
      this._streamSource = bodyInput;
    } else {
      this._syncBytes = toUint8Chunk(bodyInput);
    }

    if (this._syncBytes !== null && !this.headers.has("content-length")) {
      this.headers.set("content-length", String(this._syncBytes.byteLength));
    }
  }

  private _resolveBytes(): Promise<Uint8Array> {
    if (this._syncBytes !== null) {
      this._bodyUsed = true;
      return Promise.resolve(this._syncBytes);
    }
    if (!this._resolvedPromise) {
      this._bodyUsed = true;
      this._resolvedPromise = (async () => {
        if (this._lazyImageUrl) {
          const real = await queueRawNativeFetch(this._lazyImageUrl, "GET");
          this._syncBytes = await real.bytes();
          return this._syncBytes;
        }
        if (!this._streamSource) {
          this._syncBytes = new Uint8Array(0);
          return this._syncBytes;
        }
        const reader = this._streamSource.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value != null) {
              const u8 = toUint8Chunk(value);
              chunks.push(u8);
              total += u8.byteLength;
            }
          }
        } finally {
          reader.releaseLock?.();
        }
        if (chunks.length === 0) {
          this._syncBytes = new Uint8Array(0);
        } else if (chunks.length === 1) {
          this._syncBytes = chunks[0]!;
        } else {
          const merged = new Uint8Array(total);
          let off = 0;
          for (let i = 0; i < chunks.length; i++) {
            const c = chunks[i]!;
            merged.set(c, off);
            off += c.byteLength;
          }
          this._syncBytes = merged;
        }
        return this._syncBytes;
      })();
    }
    return this._resolvedPromise;
  }

  get bodyUsed(): boolean {
    return this._bodyUsed;
  }

  get body() {
    if (this._streamSource && this._syncBytes === null) {
      return this._streamSource;
    }
    const bytes = this._syncBytes ?? new Uint8Array(0);
    return new VitaReadableStream({
      start: (controller: any) => {
        this._bodyUsed = true;
        if (bytes.byteLength > 0) {
          controller.enqueue(bytes);
        }
        controller.close();
      },
    });
  }

  clone(): VitaResponse {
    return new VitaResponse(this._syncBytes ?? this._streamSource, {
      status: this.status,
      statusText: this.statusText,
      url: this.url,
      headers: this.headers,
      lazyImageUrl: this._lazyImageUrl ?? undefined,
    });
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    const b = this._syncBytes ?? (await this._resolveBytes());
    this._bodyUsed = true;
    this._syncBytes = null;
    this._resolvedPromise = null;
    if (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength) {
      return b.buffer as ArrayBuffer;
    }
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }
  async bytes(): Promise<Uint8Array> {
    const b = this._syncBytes ?? (await this._resolveBytes());
    this._bodyUsed = true;
    this._syncBytes = null;
    this._resolvedPromise = null;
    return b;
  }
  async blob(): Promise<VitaBlob> {
    if (this._lazyImageUrl) {
      this._bodyUsed = true;
      return new VitaBlob([], {
        type: this.headers.get("content-type") ?? "image/webp",
        __srcUrl: this._lazyImageUrl,
      });
    }
    const b = this._syncBytes ?? (await this._resolveBytes());
    this._bodyUsed = true;
    this._syncBytes = null;
    this._resolvedPromise = null;
    return new VitaBlob([b], {
      type: this.headers.get("content-type") ?? "application/octet-stream",
    });
  }
  async text(): Promise<string> {
    const b = this._syncBytes ?? (await this._resolveBytes());
    this._bodyUsed = true;
    this._syncBytes = null;
    this._resolvedPromise = null;
    return utf8Decode(b);
  }
  async json(): Promise<any> {
    const b = this._syncBytes ?? (await this._resolveBytes());
    this._bodyUsed = true;
    this._syncBytes = null;
    this._resolvedPromise = null;
    return JSON.parse(utf8Decode(b));
  }
}

function makeAudioParam(initial = 1) {
  return {
    value: initial,
    defaultValue: initial,
    minValue: -3.4e38,
    maxValue: 3.4e38,
    setValueAtTime(v: number) { this.value = v; return this; },
    linearRampToValueAtTime(v: number) { this.value = v; return this; },
    exponentialRampToValueAtTime(v: number) { this.value = v; return this; },
    setTargetAtTime(v: number) { this.value = v; return this; },
    setValueCurveAtTime() { return this; },
    cancelScheduledValues() { return this; },
    cancelAndHoldAtTime() { return this; },
    connect() {},
    disconnect() {},
  };
}

function makeAudioNode(extra: Record<string, any> = {}) {
  return {
    context: null as any,
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2,
    connect(dest: any) { return dest; },
    disconnect() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    start() {},
    stop() {},
    ...extra,
  };
}

class StubAudioContext extends LinkedomEventTarget {
  public state = "running";
  public onstatechange: ((e: any) => void) | null = null;
  public sampleRate = 44100;
  public baseLatency = 0.01;
  public outputLatency = 0.01;
  public readonly destination = makeAudioNode({ maxChannelCount: 2 });
  public readonly listener = {
    positionX: makeAudioParam(0),
    positionY: makeAudioParam(0),
    positionZ: makeAudioParam(0),
    forwardX: makeAudioParam(0),
    forwardY: makeAudioParam(0),
    forwardZ: makeAudioParam(-1),
    upX: makeAudioParam(0),
    upY: makeAudioParam(1),
    upZ: makeAudioParam(0),
    setPosition() {},
    setOrientation() {},
  };
  get currentTime(): number { return vitaNowMs() * 0.001; }
  async resume() { this.state = "running"; }
  async suspend() { this.state = "suspended"; }
  async close() { this.state = "closed"; }
  createGain() { return makeAudioNode({ gain: makeAudioParam(1) }); }
  createOscillator() {
    return makeAudioNode({
      type: "sine",
      frequency: makeAudioParam(440),
      detune: makeAudioParam(0),
      setPeriodicWave() {},
    });
  }
  createPeriodicWave() { return {}; }
  createBiquadFilter() {
    return makeAudioNode({
      type: "lowpass",
      frequency: makeAudioParam(350),
      Q: makeAudioParam(1),
      gain: makeAudioParam(0),
      detune: makeAudioParam(0),
    });
  }
  createBuffer(channels = 2, length = 4410, sampleRate = 44100) {
    const chData: Float32Array[] = [];
    const cap = Math.min(Math.max(1, length), 4096);
    for (let c = 0; c < Math.max(1, channels); c++) {
      const arr = new Float32Array(cap);
      const origSet = arr.set;
      (arr as any).set = (src: ArrayLike<number>, offset = 0) => {
        const off = Math.max(0, offset | 0);
        if (off >= cap || !src) return;
        const maxLen = cap - off;
        if (src.length > maxLen) {
          const slice = typeof (src as any).subarray === "function"
            ? (src as any).subarray(0, maxLen)
            : Array.prototype.slice.call(src, 0, maxLen);
          origSet.call(arr, slice, off);
        } else {
          origSet.call(arr, src, off);
        }
      };
      chData.push(arr);
    }
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / Math.max(1, sampleRate),
      getChannelData: (c: number) => chData[c] ?? chData[0]!,
      copyFromChannel() {},
      copyToChannel() {},
    };
  }
  createBufferSource() {
    return makeAudioNode({
      buffer: null,
      loop: false,
      loopStart: 0,
      loopEnd: 0,
      playbackRate: makeAudioParam(1),
      detune: makeAudioParam(0),
      onended: null,
    });
  }
  createConstantSource() { return makeAudioNode({ offset: makeAudioParam(1) }); }
  createDynamicsCompressor() {
    return makeAudioNode({
      threshold: makeAudioParam(-24),
      knee: makeAudioParam(30),
      ratio: makeAudioParam(12),
      attack: makeAudioParam(0.003),
      release: makeAudioParam(0.25),
      reduction: 0,
    });
  }
  createDelay() { return makeAudioNode({ delayTime: makeAudioParam(0) }); }
  createConvolver() { return makeAudioNode({ buffer: null, normalize: true }); }
  createWaveShaper() { return makeAudioNode({ curve: null, oversample: "none" }); }
  createStereoPanner() { return makeAudioNode({ pan: makeAudioParam(0) }); }
  createPanner() {
    return makeAudioNode({
      panningModel: "equalpower",
      distanceModel: "inverse",
      refDistance: 1,
      maxDistance: 10000,
      rolloffFactor: 1,
      positionX: makeAudioParam(0),
      positionY: makeAudioParam(0),
      positionZ: makeAudioParam(0),
      orientationX: makeAudioParam(1),
      orientationY: makeAudioParam(0),
      orientationZ: makeAudioParam(0),
      setPosition() {},
      setOrientation() {},
    });
  }
  createAnalyser() {
    return makeAudioNode({
      fftSize: 256,
      frequencyBinCount: 128,
      getByteFrequencyData(a: Uint8Array) { a.fill(0); },
      getByteTimeDomainData(a: Uint8Array) { a.fill(128); },
      getFloatFrequencyData(a: Float32Array) { a.fill(-100); },
      getFloatTimeDomainData(a: Float32Array) { a.fill(0); },
    });
  }
  createChannelSplitter() { return makeAudioNode(); }
  createChannelMerger() { return makeAudioNode(); }
  createMediaElementSource() { return makeAudioNode(); }
  async decodeAudioData(_ab: ArrayBuffer, ok?: (b: any) => void) {
    const buf = this.createBuffer(2, 4096, 44100);
    ok?.(buf);
    return buf;
  }
}

let polyfillsInstalled = false;

export function installVitaBasePolyfills(): void {
  if (polyfillsInstalled) return;
  polyfillsInstalled = true;

  if (!Object.hasOwn) {
    Object.defineProperty(Object, "hasOwn", {
      value: (o: object, k: PropertyKey) => Object.prototype.hasOwnProperty.call(o, k),
    });
  }
  if (!String.prototype.replaceAll) {
    Object.defineProperty(String.prototype, "replaceAll", {
      value(src: string | RegExp, dst: string) {
        return typeof src === "string"
          ? String(this).split(src).join(dst)
          : String(this).replace(src, dst);
      },
    });
  }
  if (!Array.prototype.at) {
    Object.defineProperty(Array.prototype, "at", {
      value(i: number) {
        return this[i < 0 ? this.length + i : i];
      },
    });
  }
  if (!g.structuredClone) {
    g.structuredClone = (val: any) => {
      if (val === null || typeof val !== "object") return val;
      if (val instanceof Uint8Array) return new Uint8Array(val);
      if (val instanceof Float32Array) return new Float32Array(val);
      if (val instanceof ArrayBuffer) return val.slice(0);
      return JSON.parse(JSON.stringify(val));
    };
  }

  g.window = g;
  g.self = g;
  g.parent = g;
  g.top = g;
  g.frames = g;
  g.opener = null;
  g.postMessage = () => {};
  g.devicePixelRatio = 1;
  g.innerWidth = 960;
  g.innerHeight = 544;
  g.outerWidth = 960;
  g.outerHeight = 544;
  g.screen = {
    width: 960,
    height: 544,
    availWidth: 960,
    availHeight: 544,
    colorDepth: 24,
    pixelDepth: 24,
    orientation: { type: "landscape-primary", angle: 0, addEventListener() {}, removeEventListener() {} },
  };

  g.performance = {
    timeOrigin: 0,
    now: vitaNowMs,
    mark() {},
    measure() {},
    clearMarks() {},
    clearMeasures() {},
    getEntriesByType: () => [],
    getEntriesByName: () => [],
  };

  // Replace PocketJS's immediate microtask setTimeout stub with a real millisecond clock scheduler!
  g.setTimeout = (fn: any, delay = 0, ...args: any[]) => {
    if (typeof fn !== "function") return 0;
    const id = nextTimerId++;
    const ms = Math.max(0, Number(delay) || 0);
    timers.set(id, {
      id,
      fn,
      args,
      dueMs: vitaNowMs() + ms,
      intervalMs: 0,
      cancelled: false,
    });
    return id;
  };
  g.clearTimeout = (id: number) => {
    const e = timers.get(id);
    if (e) {
      e.cancelled = true;
      timers.delete(id);
    }
  };
  g.setInterval = (fn: any, delay = 16, ...args: any[]) => {
    if (typeof fn !== "function") return 0;
    const id = nextTimerId++;
    const ms = Math.max(8, Number(delay) || 16);
    timers.set(id, {
      id,
      fn,
      args,
      dueMs: vitaNowMs() + ms,
      intervalMs: ms,
      cancelled: false,
    });
    return id;
  };
  g.clearInterval = g.clearTimeout;

  g.requestAnimationFrame = (cb: (t: number) => void) => {
    const id = nextRafId++;
    if (typeof cb === "function") rafQueue.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    rafQueue.delete(id);
  };

  g.TextDecoder = class {
    decode(input?: ArrayBuffer | ArrayBufferView): string {
      if (!input) return "";
      if (input instanceof Uint8Array) return utf8Decode(input);
      if (ArrayBuffer.isView(input)) {
        return utf8Decode(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      }
      return utf8Decode(new Uint8Array(input));
    }
  };
  g.TextEncoder = class {
    encode(str = ""): Uint8Array {
      return utf8Encode(str);
    }
    encodeInto(str: string, dest: Uint8Array) {
      const b = utf8Encode(str);
      const written = Math.min(b.length, dest.length);
      dest.set(b.subarray(0, written));
      return { read: str.length, written };
    }
  };

  g.atob = (b64: string) => {
    const bytes = base64Decode(b64);
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
    return s;
  };
  g.btoa = base64Encode;

  g.URLSearchParams = VitaURLSearchParams;
  g.URL = VitaURL;
  g.Blob = VitaBlob;
  g.Headers = VitaHeaders;
  g.ReadableStream = VitaReadableStream;
  g.Response = VitaResponse;
  g.Request = class VitaRequest {
    public readonly url: string;
    public readonly method: string;
    public readonly headers: VitaHeaders;
    public readonly signal: any;
    public readonly credentials: string;
    public readonly mode: string;
    constructor(input: any, init: Record<string, any> = {}) {
      if (input && typeof input === "object" && typeof input.url === "string") {
        this.url = input.url;
        this.method = String(init.method ?? input.method ?? "GET").toUpperCase();
        this.headers = new VitaHeaders(init.headers ?? input.headers);
        this.signal = init.signal ?? input.signal ?? null;
        this.credentials = init.credentials ?? input.credentials ?? "same-origin";
        this.mode = init.mode ?? input.mode ?? "cors";
      } else {
        const raw = String(input ?? "");
        this.url = /^(?:blob:|data:|https?:)/i.test(raw)
          ? raw
          : new VitaURL(raw, g.location?.href ?? "https://meshy.land/").href;
        this.method = String(init.method ?? "GET").toUpperCase();
        this.headers = new VitaHeaders(init.headers);
        this.signal = init.signal ?? null;
        this.credentials = init.credentials ?? "same-origin";
        this.mode = init.mode ?? "cors";
      }
    }
    clone() {
      return new g.Request(this);
    }
  };

  if (!g.crypto) g.crypto = {};
  if (!g.crypto.getRandomValues) {
    g.crypto.getRandomValues = <T extends ArrayBufferView>(arr: T): T => {
      const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      for (let i = 0; i < u8.length; i++) u8[i] = (Math.random() * 256) | 0;
      return arr;
    };
  }
  if (!g.crypto.randomUUID) {
    g.crypto.randomUUID = () => {
      const b = new Uint8Array(16);
      g.crypto.getRandomValues(b);
      b[6] = (b[6]! & 0x0f) | 0x40;
      b[8] = (b[8]! & 0x3f) | 0x80;
      const hex = Array.from(b, (v) => v.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };
  }
  if (!g.crypto.subtle) {
    const K256 = new Uint32Array([
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]);
    g.crypto.subtle = {
      digest: async (_algo: any, input: ArrayBuffer | ArrayBufferView) => {
        const src = toUint8Chunk(input);
        if (g.__gxm3d?.sha256) {
          return g.__gxm3d.sha256(src) as ArrayBuffer;
        }
        const bitLen = src.byteLength * 8;
        const padLen = ((src.byteLength + 9 + 63) & ~63);
        const msg = new Uint8Array(padLen);
        msg.set(src);
        msg[src.byteLength] = 0x80;
        const dv = new DataView(msg.buffer);
        dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
        dv.setUint32(padLen - 4, bitLen >>> 0, false);
        let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
        let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
        const w = new Uint32Array(64);
        for (let off = 0; off < padLen; off += 64) {
          for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
          for (let i = 16; i < 64; i++) {
            const x = w[i - 15]!, y = w[i - 2]!;
            const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
            const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
            w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
          }
          let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, gg = h6, hh = h7;
          for (let i = 0; i < 64; i++) {
            const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
            const ch = (e & f) ^ (~e & gg);
            const t1 = (hh + S1 + ch + K256[i]! + w[i]!) >>> 0;
            const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            hh = gg; gg = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
          }
          h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
          h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + gg) >>> 0; h7 = (h7 + hh) >>> 0;
        }
        const out = new ArrayBuffer(32);
        const outDv = new DataView(out);
        outDv.setUint32(0, h0, false); outDv.setUint32(4, h1, false);
        outDv.setUint32(8, h2, false); outDv.setUint32(12, h3, false);
        outDv.setUint32(16, h4, false); outDv.setUint32(20, h5, false);
        outDv.setUint32(24, h6, false); outDv.setUint32(28, h7, false);
        return out;
      },
    };
  }

  g.EventTarget = LinkedomEventTarget;
  g.Event = LinkedomEvent;
  g.CustomEvent = LinkedomCustomEvent;
  g.InputEvent = LinkedomInputEvent;

  class VitaUIEvent extends LinkedomEvent {
    public view: any;
    public detail: number;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.view = init.view ?? g;
      this.detail = init.detail ?? 0;
    }
  }
  class VitaMouseEvent extends VitaUIEvent {
    public clientX: number;
    public clientY: number;
    public screenX: number;
    public screenY: number;
    public pageX: number;
    public pageY: number;
    public offsetX: number;
    public offsetY: number;
    public movementX: number;
    public movementY: number;
    public button: number;
    public buttons: number;
    public ctrlKey: boolean;
    public shiftKey: boolean;
    public altKey: boolean;
    public metaKey: boolean;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.clientX = init.clientX ?? 0;
      this.clientY = init.clientY ?? 0;
      this.screenX = init.screenX ?? this.clientX;
      this.screenY = init.screenY ?? this.clientY;
      this.pageX = init.pageX ?? this.clientX;
      this.pageY = init.pageY ?? this.clientY;
      this.offsetX = init.offsetX ?? this.clientX;
      this.offsetY = init.offsetY ?? this.clientY;
      this.movementX = init.movementX ?? 0;
      this.movementY = init.movementY ?? 0;
      this.button = init.button ?? 0;
      this.buttons = init.buttons ?? 0;
      this.ctrlKey = !!init.ctrlKey;
      this.shiftKey = !!init.shiftKey;
      this.altKey = !!init.altKey;
      this.metaKey = !!init.metaKey;
    }
    getModifierState() { return false; }
  }
  class VitaKeyboardEvent extends VitaUIEvent {
    public key: string;
    public code: string;
    public repeat: boolean;
    public location: number;
    public ctrlKey: boolean;
    public shiftKey: boolean;
    public altKey: boolean;
    public metaKey: boolean;
    public isComposing = false;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.key = init.key ?? "";
      this.code = init.code ?? "";
      this.repeat = !!init.repeat;
      this.location = init.location ?? 0;
      this.ctrlKey = !!init.ctrlKey;
      this.shiftKey = !!init.shiftKey;
      this.altKey = !!init.altKey;
      this.metaKey = !!init.metaKey;
    }
    getModifierState() { return false; }
  }
  class VitaFocusEvent extends VitaUIEvent {
    public relatedTarget: any;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.relatedTarget = init.relatedTarget ?? null;
    }
  }
  g.UIEvent = VitaUIEvent;
  g.MouseEvent = VitaMouseEvent;
  g.KeyboardEvent = VitaKeyboardEvent;
  g.FocusEvent = VitaFocusEvent;

  g.PointerEvent = class PointerEvent extends VitaMouseEvent {
    public pointerId: number;
    public pointerType: string;
    public isPrimary: boolean;
    public pressure: number;
    public width: number;
    public height: number;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? "mouse";
      this.isPrimary = init.isPrimary ?? true;
      this.pressure = init.pressure ?? (this.buttons ? 0.5 : 0);
      this.width = init.width ?? 1;
      this.height = init.height ?? 1;
    }
  };
  g.WheelEvent = class WheelEvent extends VitaMouseEvent {
    public deltaX: number;
    public deltaY: number;
    public deltaZ: number;
    public deltaMode: number;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.deltaX = init.deltaX ?? 0;
      this.deltaY = init.deltaY ?? 0;
      this.deltaZ = init.deltaZ ?? 0;
      this.deltaMode = init.deltaMode ?? 0;
    }
  };
  g.Touch = class Touch {
    constructor(init: Record<string, any> = {}) {
      Object.assign(this, init);
    }
  };
  g.TouchEvent = class TouchEvent extends VitaUIEvent {
    public touches: any;
    public targetTouches: any;
    public changedTouches: any;
    public ctrlKey = false;
    public shiftKey = false;
    public altKey = false;
    public metaKey = false;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      const empty = Object.assign([] as any[], { item: () => null });
      this.touches = init.touches ?? empty;
      this.targetTouches = init.targetTouches ?? empty;
      this.changedTouches = init.changedTouches ?? empty;
    }
  };
  g.MessageEvent = class MessageEvent extends LinkedomEvent {
    public data: any;
    public origin: string;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.data = init.data;
      this.origin = init.origin ?? "";
    }
  };
  g.PromiseRejectionEvent = class PromiseRejectionEvent extends LinkedomEvent {
    public reason: any;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.reason = init.reason;
    }
  };
  g.CloseEvent = class CloseEvent extends LinkedomEvent {
    public code: number;
    public reason: string;
    public wasClean: boolean;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.code = init.code ?? 1006;
      this.reason = init.reason ?? "";
      this.wasClean = !!init.wasClean;
    }
  };
  g.ProgressEvent = class ProgressEvent extends LinkedomEvent {
    public lengthComputable: boolean;
    public loaded: number;
    public total: number;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.lengthComputable = !!init.lengthComputable;
      this.loaded = Number(init.loaded) || 0;
      this.total = Number(init.total) || 0;
    }
  };
  g.ErrorEvent = class ErrorEvent extends LinkedomEvent {
    public message: string;
    public filename: string;
    public lineno: number;
    public colno: number;
    public error: any;
    constructor(type: string, init: Record<string, any> = {}) {
      super(type, init);
      this.message = init.message ?? "";
      this.filename = init.filename ?? "";
      this.lineno = init.lineno ?? 0;
      this.colno = init.colno ?? 0;
      this.error = init.error ?? null;
    }
  };

  class VitaAbortSignal extends g.EventTarget {
    public aborted = false;
    public reason: any = undefined;
    public onabort: ((e: any) => void) | null = null;
    throwIfAborted() {
      if (this.aborted) throw this.reason ?? new Error("Aborted");
    }
    static timeout(ms: number) {
      const s = new VitaAbortSignal();
      g.setTimeout(() => {
        s.aborted = true;
        s.reason = new Error("TimeoutError");
        const ev = new g.Event("abort");
        s.dispatchEvent(ev);
        s.onabort?.(ev);
      }, ms);
      return s;
    }
    static abort(reason?: any) {
      const s = new VitaAbortSignal();
      s.aborted = true;
      s.reason = reason ?? new Error("Aborted");
      return s;
    }
  }
  g.AbortSignal = VitaAbortSignal;
  g.AbortController = class {
    public readonly signal = new VitaAbortSignal();
    abort(reason?: any) {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.reason = reason ?? new Error("Aborted");
      const ev = new g.Event("abort");
      this.signal.dispatchEvent(ev);
      this.signal.onabort?.(ev);
    }
  };

  // Window-level EventTarget dispatch backed by LinkedomEventTarget so DOM bubbling reaches window!
  g.addEventListener = (type: string, fn: any, opts?: any) => {
    winTarget.addEventListener(type, fn, opts);
  };
  g.removeEventListener = (type: string, fn: any, opts?: any) => {
    winTarget.removeEventListener(type, fn, opts);
  };
  g.dispatchEvent = (ev: any) => winTarget.dispatchEvent(ev);

  g.WebSocket = class VitaWebSocket extends LinkedomEventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    public readonly CONNECTING = 0;
    public readonly OPEN = 1;
    public readonly CLOSING = 2;
    public readonly CLOSED = 3;
    public url: string;
    public readyState = 3;
    public binaryType = "blob";
    public bufferedAmount = 0;
    public protocol = "";
    public extensions = "";
    public onopen: ((e: any) => void) | null = null;
    public onmessage: ((e: any) => void) | null = null;
    public onerror: ((e: any) => void) | null = null;
    public onclose: ((e: any) => void) | null = null;
    constructor(url: string) {
      super();
      this.url = String(url);
      g.setTimeout(() => {
        const ev = new g.CloseEvent("close", { code: 1006, reason: "Offline PS Vita session" });
        this.dispatchEvent(ev);
        this.onclose?.(ev);
      }, 16);
    }
    send() {}
    close() { this.readyState = 3; }
  };

  g.requestIdleCallback = (cb: (d: any) => void) =>
    g.setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 8 }), 16);
  g.cancelIdleCallback = (id: number) => g.clearTimeout(id);

  g.AudioContext = StubAudioContext;
  g.webkitAudioContext = StubAudioContext;
  g.StereoPannerNode = function (_ctx: any, opts?: any) {
    return makeAudioNode({ pan: makeAudioParam(opts?.pan ?? 0) });
  };
  g.GainNode = function (_ctx: any, opts?: any) {
    return makeAudioNode({ gain: makeAudioParam(opts?.gain ?? 1) });
  };
  g.OscillatorNode = function (_ctx: any, opts?: any) {
    return makeAudioNode({
      type: opts?.type ?? "sine",
      frequency: makeAudioParam(opts?.frequency ?? 440),
      detune: makeAudioParam(opts?.detune ?? 0),
      setPeriodicWave() {},
    });
  };
  g.BiquadFilterNode = function (_ctx: any, opts?: any) {
    return makeAudioNode({
      type: opts?.type ?? "lowpass",
      frequency: makeAudioParam(opts?.frequency ?? 350),
      Q: makeAudioParam(opts?.Q ?? 1),
      gain: makeAudioParam(opts?.gain ?? 0),
      detune: makeAudioParam(opts?.detune ?? 0),
    });
  };
  g.PannerNode = function () {
    return new StubAudioContext().createPanner();
  };
  g.AnalyserNode = function () {
    return new StubAudioContext().createAnalyser();
  };
  g.DynamicsCompressorNode = function () {
    return new StubAudioContext().createDynamicsCompressor();
  };
  g.ConvolverNode = function () {
    return new StubAudioContext().createConvolver();
  };
  g.AudioBufferSourceNode = function () {
    return new StubAudioContext().createBufferSource();
  };
  g.ImageData = VitaImageData;
  if (!g.FileReader) {
    g.FileReader = class VitaFileReader extends LinkedomEventTarget {
      public result: string | ArrayBuffer | null = null;
      public error: any = null;
      public readyState = 0;
      public onload: ((e: any) => void) | null = null;
      public onerror: ((e: any) => void) | null = null;
      public onloadend: ((e: any) => void) | null = null;
      private _finish(res: string | ArrayBuffer) {
        g.setTimeout(() => {
          this.result = res;
          this.readyState = 2;
          const ev = new g.Event("load");
          this.dispatchEvent(ev);
          this.onload?.(ev);
          const endEv = new g.Event("loadend");
          this.dispatchEvent(endEv);
          this.onloadend?.(endEv);
        }, 0);
      }
      readAsArrayBuffer(blob: any) {
        this.readyState = 1;
        const b: Uint8Array = blob?._bytes instanceof Uint8Array ? blob._bytes : new Uint8Array(0);
        this._finish(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
      }
      readAsText(blob: any) {
        this.readyState = 1;
        const b: Uint8Array = blob?._bytes instanceof Uint8Array ? blob._bytes : new Uint8Array(0);
        this._finish(utf8Decode(b));
      }
      readAsDataURL(blob: any) {
        this.readyState = 1;
        const b: Uint8Array = blob?._bytes instanceof Uint8Array ? blob._bytes : new Uint8Array(0);
        let bin = "";
        for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]!);
        const mime = blob?.type || "application/octet-stream";
        this._finish(`data:${mime};base64,${base64Encode(bin)}`);
      }
      abort() {
        this.readyState = 2;
      }
    };
  }
  if (!g.Intl) {
    const pad2 = (n: number) => String(n).padStart(2, "0");
    class VitaDateTimeFormat {
      private _locale: string;
      private _opts: Record<string, any>;
      constructor(locales?: string | string[], options: Record<string, any> = {}) {
        this._locale = Array.isArray(locales) ? (locales[0] ?? "en-US") : (locales ?? "en-US");
        this._opts = options ?? {};
      }
      format(date?: Date | number): string {
        const d = date instanceof Date ? date : new Date(date ?? Date.now());
        if (Number.isNaN(d.getTime())) return "";
        const o = this._opts;
        const hasTime = o.hour || o.minute || o.second || o.timeStyle;
        const hasDate = o.year || o.month || o.day || o.dateStyle || !hasTime;
        const parts: string[] = [];
        if (hasDate) {
          parts.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`);
        }
        if (hasTime) {
          const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
          parts.push(o.second ? `${hm}:${pad2(d.getSeconds())}` : hm);
        }
        return parts.join(" ");
      }
      formatToParts(date?: Date | number) {
        return [{ type: "literal", value: this.format(date) }];
      }
      resolvedOptions() {
        return { locale: this._locale, timeZone: "UTC", ...this._opts };
      }
    }
    class VitaNumberFormat {
      private _locale: string;
      private _opts: Record<string, any>;
      constructor(locales?: string | string[], options: Record<string, any> = {}) {
        this._locale = Array.isArray(locales) ? (locales[0] ?? "en-US") : (locales ?? "en-US");
        this._opts = options ?? {};
      }
      format(val: number): string {
        const n = Number(val);
        if (!Number.isFinite(n)) return String(n);
        const maxFrac = this._opts.maximumFractionDigits ?? 2;
        const minFrac = this._opts.minimumFractionDigits ?? 0;
        const fixed = n.toFixed(Math.max(minFrac, Math.min(20, maxFrac)));
        const [intPart, decPart] = fixed.split(".");
        const sign = intPart!.startsWith("-") ? "-" : "";
        const digits = sign ? intPart!.slice(1) : intPart!;
        const grouped =
          this._opts.useGrouping === false
            ? digits
            : digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
        let trimmedDec = decPart ?? "";
        while (trimmedDec.length > minFrac && trimmedDec.endsWith("0")) {
          trimmedDec = trimmedDec.slice(0, -1);
        }
        const core = trimmedDec ? `${sign}${grouped}.${trimmedDec}` : `${sign}${grouped}`;
        if (this._opts.style === "percent") return `${(n * 100).toFixed(minFrac)}%`;
        if (this._opts.style === "currency") return `$${core}`;
        return core;
      }
      formatToParts(val: number) {
        return [{ type: "integer", value: this.format(val) }];
      }
      resolvedOptions() {
        return { locale: this._locale, ...this._opts };
      }
    }
    class VitaPluralRules {
      private _locale: string;
      private _type: string;
      constructor(locales?: string | string[], options: Record<string, any> = {}) {
        this._locale = Array.isArray(locales) ? (locales[0] ?? "en-US") : (locales ?? "en-US");
        this._type = options?.type ?? "cardinal";
      }
      select(n: number): string {
        if (this._locale.startsWith("zh") || this._locale.startsWith("ja") || this._locale.startsWith("ko")) {
          return "other";
        }
        const abs = Math.abs(Number(n));
        if (this._type === "ordinal") {
          const mod10 = abs % 10;
          const mod100 = abs % 100;
          if (mod10 === 1 && mod100 !== 11) return "one";
          if (mod10 === 2 && mod100 !== 12) return "two";
          if (mod10 === 3 && mod100 !== 13) return "few";
          return "other";
        }
        return abs === 1 ? "one" : "other";
      }
      resolvedOptions() {
        return { locale: this._locale, type: this._type, pluralCategories: ["one", "other"] };
      }
    }
    class VitaCollator {
      compare(a: string, b: string): number {
        const sa = String(a), sb = String(b);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      }
      resolvedOptions() {
        return { locale: "en-US" };
      }
    }
    class VitaSegmenter {
      segment(input: string) {
        const s = String(input ?? "");
        return Array.from(s, (segment, index) => ({ segment, index, input: s }));
      }
      resolvedOptions() {
        return { locale: "en-US", granularity: "grapheme" };
      }
    }
    g.Intl = {
      DateTimeFormat: VitaDateTimeFormat,
      NumberFormat: VitaNumberFormat,
      PluralRules: VitaPluralRules,
      Collator: VitaCollator,
      Segmenter: VitaSegmenter,
      getCanonicalLocales: (loc?: string | string[]) =>
        loc ? (Array.isArray(loc) ? loc : [loc]) : ["en-US"],
    };
  }
  if (!g.WebAssembly) {
    const createMeshoptWasmInstance = () => {
      let heapBuf = new ArrayBuffer(256 * 1024);
      let brk = 64;
      let pendingFilterDst = 0;
      let pendingFilterCount = 0;
      let pendingFilterStride = 0;
      const ensureCap = (need: number) => {
        if (need <= heapBuf.byteLength) return;
        let nextCap = heapBuf.byteLength;
        while (nextCap < need) nextCap *= 2;
        const grown = new ArrayBuffer(nextCap);
        new Uint8Array(grown).set(new Uint8Array(heapBuf));
        heapBuf = grown;
      };
      const memory = {
        get buffer() {
          return heapBuf;
        },
      };
      const sbrk = (inc: number) => {
        const cur = brk;
        const next = Math.max(64, (brk + (inc | 0) + 15) & ~15);
        if (inc > 0) ensureCap(next);
        brk = inc === 0 ? cur : cur + (inc | 0);
        if (brk < 64) brk = 64;
        ensureCap(brk);
        return cur;
      };
      const runDecode = (
        mode: string,
        dstPtr: number,
        count: number,
        stride: number,
        srcPtr: number,
        srcLen: number,
      ): number => {
        const dst = new Uint8Array(heapBuf, dstPtr, count * stride);
        const src = new Uint8Array(heapBuf, srcPtr, srcLen);
        pendingFilterDst = dstPtr;
        pendingFilterCount = count;
        pendingFilterStride = stride;
        const ok = g.__gxm3d?.meshoptDecode?.(dst, count, stride, src, mode, "NONE");
        return ok ? 0 : -1;
      };
      // If MeshoptDecoder invokes an in-place filter export after `meshopt_decodeVertexBuffer`,
      // apply the exact filter in place on `heapBuf`!
      const applyFilterJs = (kind: "OCT" | "QUAT" | "EXP" | "COLOR", ptr: number, count4: number, stride: number) => {
        const count =
          ptr === pendingFilterDst && stride === pendingFilterStride && pendingFilterCount <= count4
            ? pendingFilterCount
            : count4;
        const dv = new DataView(heapBuf, ptr, count * stride);
        if (kind === "OCT") {
          const maxInt = stride === 4 ? 127 : 32767;
          for (let i = 0; i < count; i++) {
            const b = i * stride;
            const rx = stride === 4 ? dv.getInt8(b) : dv.getInt16(b, true);
            const ry = stride === 4 ? dv.getInt8(b + 1) : dv.getInt16(b + 2, true);
            const one = stride === 4 ? dv.getInt8(b + 2) : dv.getInt16(b + 4, true);
            let x = rx / one;
            let y = ry / one;
            const z = 1.0 - Math.abs(x) - Math.abs(y);
            const t = Math.max(-z, 0.0);
            x -= x >= 0 ? t : -t;
            y -= y >= 0 ? t : -t;
            const h = maxInt / (Math.hypot(x, y, z) || 1e-12);
            if (stride === 4) {
              dv.setInt8(b, Math.round(x * h));
              dv.setInt8(b + 1, Math.round(y * h));
              dv.setInt8(b + 2, Math.round(z * h));
            } else {
              dv.setInt16(b, Math.round(x * h), true);
              dv.setInt16(b + 2, Math.round(y * h), true);
              dv.setInt16(b + 4, Math.round(z * h), true);
            }
          }
        } else if (kind === "QUAT" && stride === 8) {
          for (let i = 0; i < count; i++) {
            const b = i * 8;
            const inputW = dv.getInt16(b + 6, true);
            const maxComp = inputW & 3;
            const s = Math.SQRT1_2 / (inputW | 3);
            const x = dv.getInt16(b, true) * s;
            const y = dv.getInt16(b + 2, true) * s;
            const z = dv.getInt16(b + 4, true) * s;
            const w = Math.sqrt(Math.max(0.0, 1.0 - x * x - y * y - z * z));
            dv.setInt16(b + (((maxComp + 1) & 3) << 1), Math.round(x * 32767), true);
            dv.setInt16(b + (((maxComp + 2) & 3) << 1), Math.round(y * 32767), true);
            dv.setInt16(b + (((maxComp + 3) & 3) << 1), Math.round(z * 32767), true);
            dv.setInt16(b + ((maxComp & 3) << 1), Math.round(w * 32767), true);
          }
        } else if (kind === "EXP" && (stride & 3) === 0) {
          const n = (count * stride) >>> 2;
          for (let i = 0; i < n; i++) {
            const v = dv.getInt32(i * 4, true);
            const exp = v >> 24;
            const mantissa = (v << 8) >> 8;
            dv.setFloat32(i * 4, Math.pow(2.0, exp) * mantissa, true);
          }
        } else if (kind === "COLOR" && (stride === 4 || stride === 8)) {
          const maxInt = stride === 4 ? 255 : 65535;
          for (let i = 0; i < count; i++) {
            const b = i * stride;
            const y = stride === 4 ? dv.getUint8(b) : dv.getUint16(b, true);
            const co = stride === 4 ? dv.getInt8(b + 1) : dv.getInt16(b + 2, true);
            const cg = stride === 4 ? dv.getInt8(b + 2) : dv.getInt16(b + 4, true);
            const aIn = stride === 4 ? dv.getUint8(b + 3) : dv.getUint16(b + 6, true);
            if (!aIn) continue;
            const aBit = 31 - Math.clz32(aIn);
            const asMax = (1 << (aBit + 1)) - 1;
            const r = y + co - cg;
            const gg = y + cg;
            const bb = y - co - cg;
            let a = aIn & (asMax >> 1);
            a = (a << 1) | (a & 1);
            const ss = maxInt / asMax;
            if (stride === 4) {
              dv.setUint8(b, Math.max(0, Math.min(255, Math.round(r * ss))));
              dv.setUint8(b + 1, Math.max(0, Math.min(255, Math.round(gg * ss))));
              dv.setUint8(b + 2, Math.max(0, Math.min(255, Math.round(bb * ss))));
              dv.setUint8(b + 3, Math.max(0, Math.min(255, Math.round(a * ss))));
            } else {
              dv.setUint16(b, Math.max(0, Math.min(65535, Math.round(r * ss))), true);
              dv.setUint16(b + 2, Math.max(0, Math.min(65535, Math.round(gg * ss))), true);
              dv.setUint16(b + 4, Math.max(0, Math.min(65535, Math.round(bb * ss))), true);
              dv.setUint16(b + 6, Math.max(0, Math.min(65535, Math.round(a * ss))), true);
            }
          }
        }
      };
      return {
        exports: {
          memory,
          sbrk,
          __wasm_call_ctors() {},
          meshopt_decodeVertexBuffer: (d: number, c: number, s: number, sp: number, sl: number) =>
            runDecode("ATTRIBUTES", d, c, s, sp, sl),
          meshopt_decodeIndexBuffer: (d: number, c: number, s: number, sp: number, sl: number) =>
            runDecode("TRIANGLES", d, c, s, sp, sl),
          meshopt_decodeIndexSequence: (d: number, c: number, s: number, sp: number, sl: number) =>
            runDecode("INDICES", d, c, s, sp, sl),
          meshopt_decodeFilterOct: (p: number, c: number, s: number) => applyFilterJs("OCT", p, c, s),
          meshopt_decodeFilterQuat: (p: number, c: number, s: number) => applyFilterJs("QUAT", p, c, s),
          meshopt_decodeFilterExp: (p: number, c: number, s: number) => applyFilterJs("EXP", p, c, s),
          meshopt_decodeFilterColor: (p: number, c: number, s: number) => applyFilterJs("COLOR", p, c, s),
        },
      };
    };
    g.WebAssembly = {
      validate: () => false,
      compile: async () => ({}),
      instantiate: async () => ({ module: {}, instance: createMeshoptWasmInstance() }),
      Module: class {},
      Instance: class {
        public exports = createMeshoptWasmInstance().exports;
      },
      Memory: class {
        public buffer: ArrayBuffer;
        constructor(desc?: { initial?: number }) {
          this.buffer = new ArrayBuffer(Math.max(1, desc?.initial ?? 1) * 65536);
        }
      },
    };
  }
  g.OfflineAudioContext = class extends StubAudioContext {
    private _len: number;
    private _ch: number;
    private _sr: number;
    constructor(ch = 2, len = 44100, sr = 44100) {
      super();
      this._ch = ch;
      this._len = len;
      this._sr = sr;
    }
    async startRendering() {
      return this.createBuffer(this._ch, this._len, this._sr);
    }
  };
  g.Audio = class {
    public src = "";
    public volume = 1;
    public muted = false;
    public loop = false;
    public paused = true;
    public currentTime = 0;
    public duration = 1;
    constructor(src = "") { this.src = src; }
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    load() {}
    cloneNode() { return new g.Audio(this.src); }
    addEventListener() {}
    removeEventListener() {}
  };

  g.speechSynthesis = {
    speak() {},
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => [],
  };

  g.Worker = class {
    public onmessage: ((e: any) => void) | null = null;
    public onerror: ((e: any) => void) | null = null;
    postMessage() {}
    terminate() {}
    addEventListener() {}
    removeEventListener() {}
  };

  g.OffscreenCanvas = class {
    private _w: number;
    private _h: number;
    public readonly __vitaSurface: VitaCanvasSurface;
    private _ctx2d: SoftwareCanvas2DContext | null = null;
    constructor(w = 64, h = 64) {
      this._w = Math.max(1, Math.min(1024, Math.floor(w || 64)));
      this._h = Math.max(1, Math.min(1024, Math.floor(h || 64)));
      this.__vitaSurface = {
        width: this._w,
        height: this._h,
        data: new Uint8ClampedArray(this._w * this._h * 4),
        version: 1,
      };
    }
    get width() { return this._w; }
    set width(v: number) {
      this._w = Math.max(1, Math.min(1024, Math.floor(v || 1)));
      this.__vitaSurface.width = this._w;
      this.__vitaSurface.data = new Uint8ClampedArray(this._w * this._h * 4);
      this.__vitaSurface.version++;
    }
    get height() { return this._h; }
    set height(v: number) {
      this._h = Math.max(1, Math.min(1024, Math.floor(v || 1)));
      this.__vitaSurface.height = this._h;
      this.__vitaSurface.data = new Uint8ClampedArray(this._w * this._h * 4);
      this.__vitaSurface.version++;
    }
    getContext(kind: string) {
      if (kind === "2d") {
        this._ctx2d ??= new SoftwareCanvas2DContext(this, this.__vitaSurface);
        return this._ctx2d;
      }
      return null;
    }
    async convertToBlob() {
      return new VitaBlob([]);
    }
  };

  // Async non-blocking `fetch()` backed by 3-tier native Rust (`ux0:` -> `host0:` -> Wi-Fi HTTPS)
  g.fetch = async (input: any, init: { method?: string } = {}) => {
    const rawUrl = typeof input === "string" ? input : String(input?.url ?? input);
    if (rawUrl.startsWith("blob:")) {
      const bytes = objectUrls.get(rawUrl);
      if (!bytes) throw new Error(`Revoked blob URL: ${rawUrl}`);
      return new VitaResponse(bytes, { status: 200, url: rawUrl });
    }
    if (rawUrl.startsWith("data:")) {
      const comma = rawUrl.indexOf(",");
      if (comma === -1) throw new Error("Malformed data URI");
      const meta = rawUrl.slice(5, comma);
      const payload = rawUrl.slice(comma + 1);
      const isB64 = meta.includes(";base64");
      const mime = meta.split(";")[0] || "application/octet-stream";
      const bytes = isB64 ? base64Decode(payload) : utf8Encode(decodeURIComponent(payload));
      return new VitaResponse(bytes, {
        status: 200,
        url: rawUrl,
        headers: { "content-type": mime },
      });
    }

    const resolved = new VitaURL(rawUrl, g.location?.href ?? "https://meshy.land/").href;
    if (/\.(?:mp3|wav|flac|ogg|m4a|aac|opus)(?:[?#]|$)/i.test(resolved)) {
      return new VitaResponse(new Uint8Array(64), {
        status: 200,
        url: resolved,
        headers: { "content-type": "audio/mpeg" },
      });
    }
    const method = (init?.method ?? "GET").toUpperCase();
    // Zero-QuickJS-RAM image fetch: keep `.webp/.png/.jpg` off the QuickJS heap when consumed
    // via `resp.blob() -> createImageBitmap(blob)` or `URL.createObjectURL(blob) -> img.src`,
    // routing straight into native Rust `trt-img` + `rtex` downscaled CDRAM cache!
    if (method === "GET" && /\.(?:webp|png|jpe?g)(?:[?#]|$)/i.test(resolved) && g.__gxm3d?.fetchTextureStart) {
      const mime = /\.png(?:[?#]|$)/i.test(resolved)
        ? "image/png"
        : /\.jpe?g(?:[?#]|$)/i.test(resolved)
          ? "image/jpeg"
          : "image/webp";
      return new VitaResponse(null, {
        status: 200,
        url: resolved,
        headers: { "content-type": mime },
        lazyImageUrl: resolved,
      });
    }
    return queueRawNativeFetch(resolved, method);
  };

  // Zero-JS-copy `createImageBitmap()` -> multi-core ARMv7 Rust PNG/JPEG/WebP decode straight into GXM CDRAM!
  g.createImageBitmap = async (source: any, options: { imageOrientation?: string } = {}) => {
    if (!source) throw new Error("Empty ImageBitmap source");
    if (source.__gxmTexId > 0) {
      return {
        __gxmTexId: source.__gxmTexId,
        width: source.width || 64,
        height: source.height || 64,
        close() {},
      };
    }
    if (source.__vitaSurface) {
      return {
        __vitaSurface: source.__vitaSurface,
        width: source.width || source.__vitaSurface.width,
        height: source.height || source.__vitaSurface.height,
        close() {},
      };
    }

    const gxm = g.__gxm3d;
    const flipY = options?.imageOrientation === "flipY";
    const remoteSrcUrl = typeof source?.__srcUrl === "string" ? source.__srcUrl : "";
    if (remoteSrcUrl && gxm?.fetchTextureStart) {
      const reqId = gxm.fetchTextureStart(
        remoteSrcUrl,
        getMaxTexDimFn(),
        flipY,
        true,
        true,
      ) as number;
      if (reqId > 0) {
        return new Promise((resolve, reject) => {
          registerPendingTexture(reqId, ({ texId, width, height }) => {
            if (texId > 0) {
              resolve({
                __gxmTexId: texId,
                width: width || 16,
                height: height || 16,
                close() {},
              });
            } else {
              reject(new Error(`Failed to decode texture ${remoteSrcUrl}`));
            }
          });
        });
      }
    }

    let bytes: Uint8Array | null = null;
    if (source instanceof VitaBlob) {
      bytes = source._bytes;
    } else if (source instanceof Uint8Array) {
      bytes = source;
    } else if (source instanceof ArrayBuffer) {
      bytes = new Uint8Array(source);
    } else if (typeof source.arrayBuffer === "function") {
      bytes = new Uint8Array(await source.arrayBuffer());
    }

    if (!bytes || !gxm?.decodeTextureStart) {
      return { __gxmTexId: 0, width: 16, height: 16, close() {} };
    }

    const reqId = gxm.decodeTextureStart(
      bytes,
      getMaxTexDimFn(),
      flipY,
      true,
      true,
    ) as number;
    if (!reqId) {
      return { __gxmTexId: 0, width: 16, height: 16, close() {} };
    }

    return new Promise((resolve) => {
      registerPendingTexture(reqId, ({ texId, width, height }) => {
        resolve({
          __gxmTexId: texId,
          width: width || 16,
          height: height || 16,
          close() {},
        });
      });
    });
  };
}

// ---------------------------------------------------------------------------
// 3. Per-Game Linkedom Document, Storage, Media Queries, Canvas2D & Touch
// ---------------------------------------------------------------------------

interface ActiveTouchFinger {
  target: any;
  id: number;
  x: number;
  y: number;
  startX: number;
  startY: number;
  dragged: boolean;
  primary: boolean;
}

const activeTouchContacts = new Map<number, ActiveTouchFinger>();
const pointerCaptures = new Map<number, any>();

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

function makeRect(x: number, y: number, width: number, height: number) {
  return {
    x,
    y,
    width,
    height,
    top: y,
    left: x,
    right: x + width,
    bottom: y + height,
    toJSON() {
      return { x, y, width, height, top: y, left: x, right: x + width, bottom: y + height };
    },
  };
}

function makeStorageProxy(backing: Map<string, string>, persistent: boolean) {
  const api = {
    get length() {
      return backing.size;
    },
    key(index: number) {
      let i = 0;
      for (const k of backing.keys()) {
        if (i++ === index) return k;
      }
      return null;
    },
    getItem(k: string) {
      const s = String(k);
      return backing.has(s) ? backing.get(s)! : null;
    },
    setItem(k: string, v: any) {
      const sk = String(k);
      const sv = String(v);
      if (backing.get(sk) === sv) return;
      backing.set(sk, sv);
      if (persistent) storageDirty = true;
    },
    removeItem(k: string) {
      if (backing.delete(String(k)) && persistent) storageDirty = true;
    },
    clear() {
      if (backing.size > 0) {
        backing.clear();
        if (persistent) storageDirty = true;
      }
    },
  };
  return new Proxy(api as Record<string, any>, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !(prop in target)) {
        return backing.has(prop) ? backing.get(prop) : undefined;
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
    set(target, prop, value) {
      if (typeof prop === "string" && !(prop in target)) {
        target.setItem(prop, value);
        return true;
      }
      return Reflect.set(target, prop, value);
    },
    deleteProperty(target, prop) {
      if (typeof prop === "string" && !(prop in target)) {
        target.removeItem(prop);
        return true;
      }
      return false;
    },
  });
}

export function isDomElementVisible(el: any): boolean {
  if (!el || el.nodeType !== 1) return false;
  const doc = g.document;
  if (el !== doc?.body && el !== doc?.documentElement && !el.isConnected) return false;
  for (let p: any = el; p && p.nodeType === 1; p = p.parentElement) {
    if (p.hidden || p.hasAttribute?.("hidden")) return false;
    const cls = p.classList;
    if (cls?.contains?.("hidden") || cls?.contains?.("hide")) return false;
    if (p.id === "sb-touch" && !cls?.contains?.("on")) return false;
    if (
      p.parentElement?.id === "sb-touch" &&
      p.parentElement?.classList?.contains?.("idle") &&
      (cls?.contains?.("zone") || cls?.contains?.("mash") || cls?.contains?.("small") || cls?.contains?.("stick"))
    ) {
      return false;
    }
    const st = p.style;
    if (st?.display === "none" || st?.visibility === "hidden") return false;
  }
  return true;
}

export function installGameDom(
  html: string,
  playUrl: string,
  storageNs: string,
  getMaxTexDim: () => number,
): Document {
  installVitaBasePolyfills();
  getMaxTexDimFn = getMaxTexDim;
  activeStorageNs = storageNs;
  storageMap = new Map<string, string>();
  storageDirty = false;
  lastStorageFlushMs = vitaNowMs();

  try {
    const raw = g.__gxm3d?.storageRead?.(storageNs);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          storageMap.set(k, String(v));
        }
      }
    }
  } catch {}

  g.localStorage = makeStorageProxy(storageMap, true);
  g.sessionStorage = makeStorageProxy(new Map<string, string>(), false);

  const locUrl = new VitaURL(playUrl);
  g.location = Object.assign(locUrl, {
    assign() {},
    replace() {},
    reload() {},
    ancestorOrigins: { length: 0 },
  });
  g.history = {
    state: null,
    length: 1,
    scrollRestoration: "manual",
    pushState() {},
    replaceState() {},
    back() {},
    forward() {},
    go() {},
  };

  g.navigator = {
    userAgent:
      "Mozilla/5.0 (PlayStation Vita; ThreeRT) AppleWebKit/605.1.15 (KHTML, like Gecko) ThreeRT/1.0",
    platform: "PlayStation Vita",
    vendor: "Sony Interactive Entertainment",
    language: "en-US",
    languages: ["en-US", "en"],
    onLine: true,
    cookieEnabled: false,
    hardwareConcurrency: 4,
    deviceMemory: 1,
    maxTouchPoints: 5,
    webdriver: false,
    getGamepads: () => [],
    vibrate: () => true,
    clipboard: {
      writeText: async () => {},
      readText: async () => "",
    },
    storage: {
      persist: async () => true,
      persisted: async () => true,
    },
  };
  g.ontouchstart = null;

  g.matchMedia = (query: string) => {
    const q = String(query ?? "");
    let matches = false;
    if (/\(\s*(?:any-)?pointer\s*:\s*coarse\s*\)|\(\s*(?:any-)?hover\s*:\s*none\s*\)/i.test(q)) {
      matches = true;
    } else if (/prefers-color-scheme\s*:\s*dark|orientation\s*:\s*landscape/i.test(q)) {
      matches = true;
    } else {
      const maxW = q.match(/max-width\s*:\s*(\d+)px/i);
      const minW = q.match(/min-width\s*:\s*(\d+)px/i);
      const maxH = q.match(/max-height\s*:\s*(\d+)px/i);
      const minH = q.match(/min-height\s*:\s*(\d+)px/i);
      if (maxW || minW || maxH || minH) {
        matches =
          (!maxW || 960 <= Number(maxW[1])) &&
          (!minW || 960 >= Number(minW[1])) &&
          (!maxH || 544 <= Number(maxH[1])) &&
          (!minH || 544 >= Number(minH[1]));
      }
    }
    return {
      media: q,
      matches,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => true,
    };
  };

  if (!g.MessageChannel) {
    class VitaMessagePort extends LinkedomEventTarget {
      public peer?: VitaMessagePort;
      public onmessage: ((e: any) => void) | null = null;
      postMessage(value: unknown) {
        if (!this.peer) return;
        const data = g.structuredClone(value);
        g.setTimeout(() => {
          if (!this.peer) return;
          const ev = new g.MessageEvent("message", { data });
          this.peer.dispatchEvent(ev);
          this.peer.onmessage?.(ev);
        }, 0);
      }
      close() {
        if (this.peer) this.peer.peer = undefined;
        this.peer = undefined;
      }
      start() {}
    }
    g.MessagePort = VitaMessagePort;
    g.MessageChannel = class {
      public port1 = new VitaMessagePort();
      public port2 = new VitaMessagePort();
      constructor() {
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
      }
    };
  }

  const doc: any = new DOMParser().parseFromString(html, "text/html");
  const view = doc.defaultView ?? {};
  for (const name of [
    "HTMLCanvasElement",
    "HTMLImageElement",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "HTMLVideoElement",
    "Element",
    "Node",
    "SVGElement",
    "MutationObserver",
    "DOMParser",
    "Document",
    "XMLSerializer",
    "HTMLMediaElement",
    "HTMLAnchorElement",
    "HTMLDivElement",
  ]) {
    if (view[name]) g[name] = view[name];
  }

  g.document = doc;
  const setProp = (
    o: any,
    k: string,
    d: { get?: (this: any) => any; set?: (this: any, v: any) => void; value?: any },
  ) => Object.defineProperty(o, k, { configurable: true, ...d });

  setProp(doc, "defaultView", { value: g });
  setProp(doc, "baseURI", { value: locUrl.href });
  setProp(doc, "URL", { value: locUrl.href });
  setProp(doc, "location", { value: g.location });
  Object.assign(doc, {
    readyState: "interactive",
    visibilityState: "visible",
    hidden: false,
    hasFocus: () => true,
    fonts: {
      ready: Promise.resolve(),
      check: () => true,
      add() {},
      load: async () => [],
    },
    exitPointerLock() {
      doc.pointerLockElement = null;
      doc.dispatchEvent(new g.Event("pointerlockchange"));
    },
    exitFullscreen: async () => {
      doc.fullscreenElement = null;
    },
  });

  g.visualViewport = Object.assign(new LinkedomEventTarget(), {
    width: 960,
    height: 544,
    scale: 1,
    offsetLeft: 0,
    offsetTop: 0,
  });
  g.getComputedStyle = (el: any) =>
    new Proxy(el?.style ?? {}, {
      get(s, key) {
        if (key === "getPropertyValue") return (k: string) => s.getPropertyValue?.(k) ?? "";
        return (
          Reflect.get(s, key) ||
          ({
            display: isDomElementVisible(el) ? "block" : "none",
            visibility: "visible",
            opacity: "1",
            pointerEvents: "auto",
            transform: "none",
          } as any)[key] ||
          ""
        );
      },
    });
  g.CSS = {
    supports: () => true,
    escape: (v: string) => String(v).replace(/[^\w-]/g, "\\$&"),
  };
  g.ResizeObserver = class {
    private cb: Function;
    constructor(cb: Function) {
      this.cb = cb;
    }
    observe(target: any) {
      queueMicrotask(() => {
        try {
          this.cb([{ target, contentRect: target.getBoundingClientRect() }], this);
        } catch {}
      });
    }
    unobserve() {}
    disconnect() {}
  };
  g.IntersectionObserver = class extends g.ResizeObserver {
    observe(target: any) {
      queueMicrotask(() => {
        try {
          (this as any).cb([{ target, isIntersecting: true, intersectionRatio: 1 }], this);
        } catch {}
      });
    }
  };

  // Wire Linkedom node prototype event bubbling up to `winTarget` (`window`)!
  // Note: `doc` is a Linkedom Facade wrapping an internal `HTMLDocument` (`nodeType === 9`),
  // and `Document.prototype` overrides `_getParent`, so we patch both `both` and `docProto`!
  const nodeProto = Object.getPrototypeOf(Object.getPrototypeOf(doc.createTextNode("")));
  const docProto = Object.getPrototypeOf(doc);
  let common = docProto;
  while (common && !common.isPrototypeOf(doc.body)) common = Object.getPrototypeOf(common);
  const both = common ?? nodeProto;
  const parentHook = function (this: any) {
    return this?.nodeType === 9 || this === doc ? winTarget : this.parentNode;
  };
  Object.assign(both, {
    addEventListener: LinkedomEventTarget.prototype.addEventListener,
    removeEventListener: LinkedomEventTarget.prototype.removeEventListener,
    dispatchEvent: LinkedomEventTarget.prototype.dispatchEvent,
    _getParent: parentHook,
    _eventParent: parentHook,
  });
  if (docProto && docProto !== both) {
    docProto._getParent = parentHook;
    docProto._eventParent = parentHook;
  }

  const element = g.Element.prototype;
  const he = g.HTMLElement.prototype;

  // Fast single-text-node `textContent` & `classList` no-op guards (eliminates per-frame DOM churn on Cortex-A9)
  let nodeCur = element;
  while (nodeCur && !Object.hasOwn(nodeCur, "textContent")) nodeCur = Object.getPrototypeOf(nodeCur);
  const tc = nodeCur && Object.getOwnPropertyDescriptor(nodeCur, "textContent");
  if (tc?.configurable && tc.set && tc.get) {
    setProp(nodeCur, "textContent", {
      get: tc.get,
      set(this: any, value: any) {
        const s = value == null ? "" : String(value);
        const first = this.firstChild;
        if (first && first === this.lastChild && first.nodeType === 3) {
          if (first.nodeValue === s) return;
          first.nodeValue = s;
          return;
        }
        if (!first && s === "") return;
        tc.set!.call(this, s);
      },
    });
  }
  const tokenProto = doc.body?.classList && Object.getPrototypeOf(doc.body.classList);
  if (tokenProto && typeof tokenProto.toggle === "function" && typeof tokenProto.contains === "function") {
    const origToggle = tokenProto.toggle;
    const origAdd = tokenProto.add;
    const origRemove = tokenProto.remove;
    tokenProto.toggle = function (token: string, force?: boolean) {
      if (force !== undefined) {
        const want = !!force;
        if (this.contains(token) === want) return want;
      }
      return origToggle.call(this, token, force);
    };
    if (typeof origAdd === "function") {
      tokenProto.add = function (...tokens: string[]) {
        if (tokens.length === 1 && this.contains(tokens[0])) return;
        return origAdd.apply(this, tokens);
      };
    }
    if (typeof origRemove === "function") {
      tokenProto.remove = function (...tokens: string[]) {
        if (tokens.length === 1 && !this.contains(tokens[0])) return;
        return origRemove.apply(this, tokens);
      };
    }
  }

  const innerText = Object.getOwnPropertyDescriptor(element, "innerText");
  if (innerText?.get && !innerText.set) {
    setProp(element, "innerText", {
      get: innerText.get,
      set(value: string) {
        this.textContent = value;
      },
    });
  }

  const computeBox = (el: any) => {
    if (!el) return makeRect(0, 0, 0, 0);
    if (el === doc.body || el === doc.documentElement) return makeRect(0, 0, 960, 544);
    if (!isDomElementVisible(el)) return makeRect(0, 0, 0, 0);
    if (el.localName === "canvas") return makeRect(0, 0, 960, 544);
    const cls = el.classList;
    if (cls?.contains?.("zone") && cls?.contains?.("r")) return makeRect(480, 0, 480, 544);
    if (cls?.contains?.("zone") && cls?.contains?.("l")) return makeRect(0, 0, 480, 544);
    if (cls?.contains?.("throw")) return makeRect(806, 418, 96, 96);
    if (el.parentElement === doc.body) return makeRect(0, 0, 960, 544);

    const parseDim = (v: string | undefined, full: number, fallback: number) => {
      if (!v) return fallback;
      if (v.endsWith("px")) return Math.max(1, parseFloat(v) || fallback);
      if (v.endsWith("%")) return Math.max(1, ((parseFloat(v) || 100) / 100) * full);
      return fallback;
    };
    const w = parseDim(
      el.style?.width,
      960,
      Math.max(36, Math.min(480, (el.textContent?.length ?? 0) * 8 + 20)),
    );
    const h = parseDim(el.style?.height, 544, 28);
    return makeRect(0, 0, w, h);
  };

  const rangeProto = Object.getPrototypeOf(doc.createRange());
  rangeProto.getBoundingClientRect = function () {
    const p = this.commonAncestorContainer;
    const el = p?.nodeType === 1 ? p : p?.parentElement;
    return el ? computeBox(el) : makeRect(0, 0, 0, 0);
  };
  rangeProto.getClientRects = function () {
    return [this.getBoundingClientRect()];
  };

  doc.elementFromPoint = (_x: number, _y: number) => doc.querySelector("canvas") || doc.body;

  // O(1) `getElementById` & fast-path `querySelector` index (Linkedom's default `getElementById`
  // and `querySelector` do unindexed full-DOM linear walks + `css-select` parses on every call,
  // which consumed 38% of per-frame CPU in HUD-heavy games!)
  const idIndex = new Map<string, any>();
  const isConnectedToDoc = (node: any): boolean => {
    let cur = node?.parentNode;
    while (cur) {
      if (cur === doc) return true;
      cur = cur.parentNode;
    }
    return false;
  };
  const origGetById = doc.getElementById.bind(doc);
  doc.getElementById = (id: string) => {
    const key = String(id);
    const hit = idIndex.get(key);
    if (hit && hit.getAttribute?.("id") === key && isConnectedToDoc(hit)) {
      return hit;
    }
    const found = origGetById(key);
    if (found) idIndex.set(key, found);
    else idIndex.delete(key);
    return found;
  };

  let cachedCanvasEl: any = null;
  const origQuerySel = doc.querySelector.bind(doc);
  const simpleIdRe = /^#[A-Za-z_][\w-]*$/;
  const simpleClsRe = /^\.[A-Za-z_][\w-]*$/;
  const simpleTagRe = /^[a-z][a-z0-9-]*$/;
  const isInsideAncestor = (node: any, ancestor: any): boolean => {
    let cur = node?.parentNode;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode;
    }
    return false;
  };
  const hasClassToken = (el: any, cls: string): boolean => {
    const raw = el?.getAttribute?.("class");
    if (!raw) return false;
    if (raw === cls) return true;
    const n = raw.length;
    const m = cls.length;
    let idx = 0;
    while ((idx = raw.indexOf(cls, idx)) !== -1) {
      const preOk = idx === 0 || raw.charCodeAt(idx - 1) <= 32;
      const postIdx = idx + m;
      const postOk = postIdx === n || raw.charCodeAt(postIdx) <= 32;
      if (preOk && postOk) return true;
      idx = postIdx;
    }
    return false;
  };
  const findFirstByClass = (root: any, cls: string): any => {
    let cur = root.firstElementChild;
    while (cur) {
      if (hasClassToken(cur, cls)) return cur;
      const next = cur.firstElementChild;
      if (next) {
        cur = next;
      } else {
        while (cur && cur !== root && !cur.nextElementSibling) {
          cur = cur.parentNode;
        }
        if (!cur || cur === root) break;
        cur = cur.nextElementSibling;
      }
    }
    return null;
  };
  const findFirstByTag = (root: any, tagUpper: string): any => {
    let cur = root.firstElementChild;
    while (cur) {
      if (cur.tagName === tagUpper) return cur;
      const next = cur.firstElementChild;
      if (next) {
        cur = next;
      } else {
        while (cur && cur !== root && !cur.nextElementSibling) {
          cur = cur.parentNode;
        }
        if (!cur || cur === root) break;
        cur = cur.nextElementSibling;
      }
    }
    return null;
  };
  doc.querySelector = (sel: string) => {
    if (sel === "canvas") {
      if (cachedCanvasEl && isConnectedToDoc(cachedCanvasEl)) return cachedCanvasEl;
      cachedCanvasEl = origQuerySel("canvas");
      return cachedCanvasEl;
    }
    if (typeof sel === "string" && sel.length > 0) {
      const c0 = sel.charCodeAt(0);
      if (c0 === 35 && simpleIdRe.test(sel)) {
        return doc.getElementById(sel.slice(1));
      }
      if (c0 === 46 && simpleClsRe.test(sel) && doc.documentElement) {
        return findFirstByClass(doc, sel.slice(1));
      }
      if (c0 >= 97 && c0 <= 122 && simpleTagRe.test(sel) && doc.documentElement) {
        return findFirstByTag(doc, sel.toUpperCase());
      }
    }
    return origQuerySel(sel);
  };

  // Memoize `element.classList` (Linkedom otherwise allocates a new `DOMTokenList` on every `.classList` read!)
  let clProto = element;
  while (clProto && !Object.prototype.hasOwnProperty.call(clProto, "classList")) {
    clProto = Object.getPrototypeOf(clProto);
  }
  const origClDesc = clProto ? Object.getOwnPropertyDescriptor(clProto, "classList") : null;
  if (origClDesc?.get) {
    const origGetCl = origClDesc.get;
    setProp(element, "classList", {
      get() {
        let cl = this.__vitaCl;
        if (!cl) {
          cl = origGetCl.call(this);
          this.__vitaCl = cl;
        }
        return cl;
      },
    });
  }

  // Zero-allocation iterative `element.querySelector` fast-path for `#id`, `.class`, and `tag`
  // (bypasses `css-what` AST parsing and `css-select` closure compilation on every frame)
  const origElQuerySel = element.querySelector;
  if (typeof origElQuerySel === "function") {
    element.querySelector = function (sel: string) {
      if (typeof sel === "string" && sel.length > 0) {
        const c0 = sel.charCodeAt(0);
        if (c0 === 35 && simpleIdRe.test(sel)) {
          const hit = doc.getElementById(sel.slice(1));
          return hit && isInsideAncestor(hit, this) ? hit : null;
        }
        if (c0 === 46 && simpleClsRe.test(sel)) {
          return findFirstByClass(this, sel.slice(1));
        }
        if (c0 >= 97 && c0 <= 122 && simpleTagRe.test(sel)) {
          return findFirstByTag(this, sel.toUpperCase());
        }
      }
      return origElQuerySel.call(this, sel);
    };
  }

  element.getBoundingClientRect = function () {
    return computeBox(this);
  };
  element.getClientRects = function () {
    const b = computeBox(this);
    return b.width > 0 && b.height > 0 ? [b] : [];
  };
  for (const k of ["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const) {
    setProp(element, k, {
      get() {
        const b = computeBox(this);
        return k.endsWith("Width") ? b.width : b.height;
      },
    });
  }

  element.setPointerCapture = function (id: number) {
    pointerCaptures.set(id, this);
  };
  element.hasPointerCapture = function (id: number) {
    return pointerCaptures.get(id) === this;
  };
  element.releasePointerCapture = function (id: number) {
    pointerCaptures.delete(id);
  };
  element.requestPointerLock = async function () {
    doc.pointerLockElement = this;
    doc.dispatchEvent(new g.Event("pointerlockchange"));
  };
  element.requestFullscreen = async function () {
    doc.fullscreenElement = this;
  };
  element.scrollIntoView = () => {};

  he.click = function () {
    if (!this.disabled) {
      this.dispatchEvent(new g.MouseEvent("click", { bubbles: true, cancelable: true }));
    }
  };
  he.focus = function () {
    doc.activeElement = this;
    this.dispatchEvent(new g.Event("focus"));
  };
  he.blur = function () {
    doc.activeElement = doc.body;
    this.dispatchEvent(new g.Event("blur"));
  };

  // Select & Input helpers
  const selectProto = Object.getPrototypeOf(doc.createElement("select"));
  setProp(selectProto, "value", {
    get() {
      return (this.querySelector("option[selected]") ?? this.options?.[0])?.value ?? "";
    },
    set(value: string) {
      const s = String(value);
      if (this.value === s) return;
      for (const o of this.options ?? []) {
        if (o.value === s) {
          if (!o.hasAttribute("selected")) o.setAttribute("selected", "");
        } else if (o.hasAttribute("selected")) {
          o.removeAttribute("selected");
        }
      }
    },
  });
  const inputProto = Object.getPrototypeOf(doc.createElement("input"));
  setProp(inputProto, "checked", {
    get() {
      return this.hasAttribute("checked");
    },
    set(value: boolean) {
      const b = !!value;
      if (this.hasAttribute("checked") !== b) this.toggleAttribute("checked", b);
    },
  });

  // HTMLCanvasElement: 2D Software Rasterizer + 3D GXM Canvas Resize Handling
  const canvasProto = Object.getPrototypeOf(doc.createElement("canvas"));
  for (const dimKey of ["width", "height"] as const) {
    const desc = Object.getOwnPropertyDescriptor(canvasProto, dimKey);
    if (desc?.configurable && desc.get && desc.set) {
      setProp(canvasProto, dimKey, {
        get() {
          const v = Number(desc.get!.call(this));
          return v > 0 ? v : dimKey === "width" ? 300 : 150;
        },
        set(this: any, raw: number) {
          const n = Math.max(1, Math.min(2048, Math.floor(Number(raw) || (dimKey === "width" ? 300 : 150))));
          desc.set!.call(this, n);
          if (this.__vitaSurface) {
            const w = Math.min(2048, dimKey === "width" ? n : this.width);
            const h = Math.min(2048, dimKey === "height" ? n : this.height);
            this.__vitaSurface.width = w;
            this.__vitaSurface.height = h;
            this.__vitaSurface.data = new Uint8ClampedArray(w * h * 4);
            this.__vitaSurface.version++;
          }
        },
      });
    }
  }
  canvasProto.getContext = function (kind: string) {
    if (kind === "2d") {
      if (!this.__vitaSurface) {
        const w = Math.max(1, Math.min(2048, this.width || 300));
        const h = Math.max(1, Math.min(2048, this.height || 150));
        this.__vitaSurface = {
          width: w,
          height: h,
          data: new Uint8ClampedArray(w * h * 4),
          version: 1,
        } satisfies VitaCanvasSurface;
      }
      this._ctx2d ??= new SoftwareCanvas2DContext(this, this.__vitaSurface);
      return this._ctx2d;
    }
    if (kind === "webgl" || kind === "webgl2" || kind === "experimental-webgl" || kind === "webgpu") {
      this._ctx3d ??= {
        canvas: this,
        drawingBufferWidth: 960,
        drawingBufferHeight: 544,
        getExtension: () => ({}),
        getParameter: () => 2048,
      };
      return this._ctx3d;
    }
    return null;
  };
  canvasProto.toDataURL = function () {
    return TINY_PNG_DATA_URL;
  };
  canvasProto.toBlob = function (cb: (b: any) => void) {
    g.setTimeout(() => cb(new VitaBlob([])), 0);
  };

  // HTMLImageElement & global `Image`: Native Multi-Core Rust Texture Fetch + Decode
  const imgProto = Object.getPrototypeOf(doc.createElement("img"));
  imgProto.complete = false;
  imgProto.naturalWidth = 0;
  imgProto.naturalHeight = 0;
  imgProto.decode = function () {
    if (this.complete) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.addEventListener("load", () => resolve(), { once: true });
      this.addEventListener("error", (e: any) => reject(e), { once: true });
    });
  };
  setProp(imgProto, "src", {
    get() {
      return this.getAttribute("src") || "";
    },
    set(this: any, rawUrl: string) {
      const urlStr = String(rawUrl ?? "");
      this.setAttribute("src", urlStr);
      if (!urlStr) {
        this.complete = true;
        return;
      }
      this.complete = false;
      const gxm = g.__gxm3d;
      const finish = (texId: number, width: number, height: number) => {
        if (texId > 0) {
          this.__gxmTexId = texId;
          this.naturalWidth = width;
          this.naturalHeight = height;
          if (!this.getAttribute("width")) this.width = width;
          if (!this.getAttribute("height")) this.height = height;
          this.complete = true;
          const ev = new g.Event("load");
          this.dispatchEvent(ev);
          this.onload?.(ev);
        } else {
          this.complete = true;
          const ev = new g.Event("error");
          this.dispatchEvent(ev);
          this.onerror?.(ev);
        }
      };

      if (urlStr.startsWith("data:")) {
        const comma = urlStr.indexOf(",");
        if (comma !== -1 && gxm?.decodeTextureStart) {
          const isB64 = urlStr.slice(5, comma).includes(";base64");
          const payload = urlStr.slice(comma + 1);
          const bytes = isB64 ? base64Decode(payload) : utf8Encode(decodeURIComponent(payload));
          const reqId = gxm.decodeTextureStart(bytes, getMaxTexDimFn(), false, true, true) as number;
          if (reqId > 0) {
            registerPendingTexture(reqId, ({ texId, width, height }) => finish(texId, width, height));
            return;
          }
        }
        g.setTimeout(() => finish(0, 0, 0), 0);
        return;
      }

      if (urlStr.startsWith("blob:")) {
        const remoteSrc = objectUrlsSrc.get(urlStr);
        if (remoteSrc && gxm?.fetchTextureStart) {
          const reqId = gxm.fetchTextureStart(remoteSrc, getMaxTexDimFn(), false, true, true) as number;
          if (reqId > 0) {
            registerPendingTexture(reqId, ({ texId, width, height }) => finish(texId, width, height));
            return;
          }
        }
        const bytes = objectUrls.get(urlStr);
        if (bytes && bytes.byteLength > 0 && gxm?.decodeTextureStart) {
          const reqId = gxm.decodeTextureStart(bytes, getMaxTexDimFn(), false, true, true) as number;
          if (reqId > 0) {
            registerPendingTexture(reqId, ({ texId, width, height }) => finish(texId, width, height));
            return;
          }
        }
        g.setTimeout(() => finish(0, 0, 0), 0);
        return;
      }

      const resolved = new VitaURL(urlStr, locUrl.href).href;
      this.__srcUrl = resolved;
      if (gxm?.fetchTextureStart) {
        const reqId = gxm.fetchTextureStart(resolved, getMaxTexDimFn(), false, true, true) as number;
        if (reqId > 0) {
          registerPendingTexture(reqId, ({ texId, width, height }) => finish(texId, width, height));
          return;
        }
      }
      g.setTimeout(() => finish(0, 0, 0), 0);
    },
  });
  g.Image = function (w?: number, h?: number) {
    const im = doc.createElement("img");
    if (w !== undefined) im.width = w;
    if (h !== undefined) im.height = h;
    return im;
  };
  g.Image.prototype = imgProto;

  return doc;
}

export function dispatchVitaCanvasTouch(
  phase: "down" | "move" | "up" | "cancel",
  rawId: number,
  x: number,
  y: number,
): void {
  const doc = g.document;
  if (!doc) return;
  const pointerId = rawId + 10;
  const down = phase === "down";
  const end = phase === "up" || phase === "cancel";
  const prev = activeTouchContacts.get(pointerId);
  if (!prev && !down) return;

  const target =
    pointerCaptures.get(pointerId) ??
    prev?.target ??
    doc.querySelector("canvas") ??
    doc.body;
  if (!target) return;

  const finger: ActiveTouchFinger = prev ?? {
    target,
    id: pointerId,
    x,
    y,
    startX: x,
    startY: y,
    dragged: false,
    primary: activeTouchContacts.size === 0,
  };
  const dx = prev ? x - prev.x : 0;
  const dy = prev ? y - prev.y : 0;
  finger.x = x;
  finger.y = y;
  if (Math.hypot(x - finger.startX, y - finger.startY) > 10) finger.dragged = true;

  if (end) {
    activeTouchContacts.delete(pointerId);
    pointerCaptures.delete(pointerId);
  } else {
    activeTouchContacts.set(pointerId, finger);
  }

  const init = {
    view: g,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    pageX: x,
    pageY: y,
    movementX: dx,
    movementY: dy,
    pointerId,
    pointerType: "touch",
    isPrimary: finger.primary,
    button: phase === "move" ? -1 : 0,
    buttons: end ? 0 : 1,
    pressure: end ? 0 : 0.5,
    bubbles: true,
    cancelable: true,
  };
  target.dispatchEvent(new g.PointerEvent("pointer" + phase, init));

  const touchList = (arr: any[]) => Object.assign(arr, { item: (i: number) => arr[i] ?? null });
  const pt = new g.Touch({
    target,
    identifier: pointerId,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    pageX: x,
    pageY: y,
    force: init.pressure,
  });
  const allPts = Array.from(activeTouchContacts.values(), (f) =>
    new g.Touch({
      target: f.target,
      identifier: f.id,
      clientX: f.x,
      clientY: f.y,
      screenX: f.x,
      screenY: f.y,
      pageX: f.x,
      pageY: f.y,
      force: 0.5,
    }),
  );
  const tName = down ? "touchstart" : phase === "up" ? "touchend" : "touch" + phase;
  target.dispatchEvent(
    new g.TouchEvent(tName, {
      bubbles: true,
      cancelable: true,
      view: g,
      touches: touchList(allPts),
      targetTouches: touchList(allPts.filter((p) => p.target === target)),
      changedTouches: touchList([pt]),
    }),
  );

  if (finger.primary && phase !== "cancel") {
    target.dispatchEvent(new g.MouseEvent("mouse" + phase, { ...init, button: 0 }));
    if (phase === "up" && !finger.dragged) {
      target.dispatchEvent(new g.MouseEvent("click", { ...init, button: 0 }));
    }
  }
}
