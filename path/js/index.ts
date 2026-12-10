// ThreeRT native path-tracing runtime entrypoint (`out/path/runtime.js`):
//   1. Mounts the shared web-platform runtime (`runtime/js`: events, timers, window, Canvas 2D, net, Web Audio).
//   2. Installs `globalThis.__threertGpuCanvas` (EventTarget-backed viewport canvas for `OrbitControls` / pointer input).
//   3. Installs `URL.createObjectURL` / `blob:` URL support, local `--assets` `fetch`, and `HTMLImageElement` (`Image`)
//      over `__native.c2d`, so unmodified `THREE.GLTFLoader`, `HDRLoader`, `EXRLoader`, and `TextureLoader` work natively.
//   4. Installs `globalThis.__engine` backed by `__native.path` (`threert-path` -> `LiveCore`).
//   5. Registers the `"path"` renderer plugin in `globalThis.ThreeRT` (`runtime/js/core/capabilities.ts`).

import { installRuntime, installThreeRTCapabilities } from "../../runtime/js/index.ts";
import { Event, EventTarget } from "../../runtime/js/core/events.ts";
import { viewport } from "../../runtime/js/core/window.ts";

interface NativePathBridge {
  info(): { hwrt?: boolean; adapter?: string; backend?: string; tier?: string };
  readAsset(relPath: string): ArrayBuffer | null;
  geometry(
    id: number,
    p: Float32Array,
    n: Float32Array,
    uv: Float32Array,
    idx: Uint32Array,
    groups?: Uint32Array | null,
    colors?: Float32Array | null,
  ): void;
  texture(id: number, descJson: string, data?: Uint8Array | null): void;
  bitmapTexture(id: number, descJson: string, bitmapId: number): void;
  writeStream(name: string, width: number, height: number, data?: Uint8Array | null, bitmapId?: number): boolean;
  shader(name: string, code: string, helpers: string): void;
  volumeFunction(name: string, code: string, helpers: string): void;
  material(id: number, descJson: string): void;
  object(id: number, descJson: string): void;
  transform(id: number, trs: Float32Array): void;
  matrix(id: number, elements: Float32Array): void;
  instances(
    id: number,
    count: number,
    matrices: Float32Array | null,
    colors: Float32Array | null,
    customData: Float32Array | null,
  ): void;
  visible(id: number, visible: boolean): void;
  power(id: number, power: number): void;
  customData(id: number, v0: number, v1: number, v2: number, v3: number): void;
  light(id: number, descJson: string): void;
  camera(id: number, descJson: string): void;
  remove(id: number): void;
  environment(descJson: string): void;
  settings(descJson: string): void;
  setRendering(reqJson: string): void;
  renderingStatus(): string;
  renderFrame(width: number, height: number, dt: number): string;
  pick(u: number, v: number): string | null;
}

installRuntime();

const g = globalThis as Record<string, any>;
const N = g.__native?.path as NativePathBridge | undefined;

class WindowPathCanvas extends EventTarget {
  readonly tagName = "CANVAS";
  readonly nodeName = "CANVAS";
  readonly nodeType = 1;
  readonly style: Record<string, any> = { touchAction: "none", cursor: "default" };
  private _w = 0;
  private _h = 0;

  get clientWidth(): number {
    return viewport.width;
  }
  get clientHeight(): number {
    return viewport.height;
  }
  get offsetWidth(): number {
    return viewport.width;
  }
  get offsetHeight(): number {
    return viewport.height;
  }
  get width(): number {
    return this._w || Math.max(1, Math.round(viewport.width * viewport.dpr));
  }
  set width(v: number) {
    this._w = Math.max(1, Math.floor(Number(v) || 1));
  }
  get height(): number {
    return this._h || Math.max(1, Math.round(viewport.height * viewport.dpr));
  }
  set height(v: number) {
    this._h = Math.max(1, Math.floor(Number(v) || 1));
  }
  get ownerDocument() {
    return g.document;
  }
  get parentElement() {
    return g.document?.documentElement ?? null;
  }
  get parentNode() {
    return g.document?.documentElement ?? null;
  }
  get RootNode() {
    return g.document;
  }
  getRootNode() {
    return g.document;
  }
  get isConnected() {
    return true;
  }
  getBoundingClientRect() {
    const w = this.clientWidth;
    const h = this.clientHeight;
    return {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: w,
      height: h,
      right: w,
      bottom: h,
      toJSON() {
        return this;
      },
    };
  }
  getContext(_type: string) {
    return null;
  }
  setAttribute() {}
  getAttribute() {
    return null;
  }
  removeAttribute() {}
  hasAttribute() {
    return false;
  }
  focus() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() {
    return false;
  }
}

const windowCanvas = new WindowPathCanvas();
g.__threertGpuCanvas = windowCanvas;
g.__pocketGpuCanvas = windowCanvas;

// Host input dispatcher for interactive window sessions (`OrbitControls`, keyboard, pointer, wheel, resize).
g.__pathInput = (kind: string, payload: Record<string, any>) => {
  if (kind === "resize") {
    viewport.width = payload.width ?? viewport.width;
    viewport.height = payload.height ?? viewport.height;
    viewport.dpr = payload.dpr ?? viewport.dpr;
    g.dispatchEvent(new Event("resize"));
    return;
  }
  if (kind === "pointerdown" || kind === "pointermove" || kind === "pointerup") {
    const P = g.PointerEvent;
    const M = g.MouseEvent;
    const init = {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      clientX: payload.x ?? 0,
      clientY: payload.y ?? 0,
      pageX: payload.x ?? 0,
      pageY: payload.y ?? 0,
      offsetX: payload.x ?? 0,
      offsetY: payload.y ?? 0,
      movementX: payload.dx ?? 0,
      movementY: payload.dy ?? 0,
      button: payload.button ?? 0,
      buttons: payload.buttons ?? 0,
      ctrlKey: Boolean(payload.ctrlKey),
      shiftKey: Boolean(payload.shiftKey),
      altKey: Boolean(payload.altKey),
      metaKey: Boolean(payload.metaKey),
    };
    windowCanvas.dispatchEvent(new P(kind, init));
    g.document.dispatchEvent(new P(kind, init));
    const mouseType = kind === "pointerdown" ? "mousedown" : kind === "pointermove" ? "mousemove" : "mouseup";
    windowCanvas.dispatchEvent(new M(mouseType, init));
    g.document.dispatchEvent(new M(mouseType, init));
    if (kind === "pointerdown" && payload.button === 2) {
      windowCanvas.dispatchEvent(new M("contextmenu", init));
    }
    return;
  }
  if (kind === "wheel") {
    const W = g.WheelEvent;
    const init = {
      bubbles: true,
      cancelable: true,
      clientX: payload.x ?? 0,
      clientY: payload.y ?? 0,
      deltaX: payload.dx ?? 0,
      deltaY: payload.dy ?? 0,
      deltaMode: payload.mode ?? 0,
    };
    windowCanvas.dispatchEvent(new W("wheel", init));
    return;
  }
  if (kind === "keydown" || kind === "keyup") {
    const K = g.KeyboardEvent;
    const init = {
      bubbles: true,
      cancelable: true,
      key: payload.key ?? "",
      code: payload.code ?? "",
      ctrlKey: Boolean(payload.ctrlKey),
      shiftKey: Boolean(payload.shiftKey),
      altKey: Boolean(payload.altKey),
      metaKey: Boolean(payload.metaKey),
    };
    g.dispatchEvent(new K(kind, init));
    g.document.dispatchEvent(new K(kind, init));
  }
};

// `URL.createObjectURL` / `blob:` registry + local `--assets` `fetch` + `HTMLImageElement` (`Image`)
// so official `THREE.GLTFLoader`, `HDRLoader`, `EXRLoader`, and `TextureLoader` run unmodified!
const blobRegistry = new Map<string, Blob>();
let blobSeq = 0;

if (g.URL) {
  g.URL.createObjectURL = (obj: Blob) => {
    const url = `blob:threert/${++blobSeq}`;
    blobRegistry.set(url, obj);
    return url;
  };
  g.URL.revokeObjectURL = (url: string) => {
    blobRegistry.delete(String(url));
  };
}

function makeBytesResponse(buf: ArrayBuffer, mime = "application/octet-stream", url = ""): any {
  if (typeof g.Response === "function") {
    return new g.Response(buf, { status: 200, statusText: "OK", headers: { "content-type": mime } });
  }
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    url,
    headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? mime : null) },
    arrayBuffer: () => Promise.resolve(buf),
    bytes: () => Promise.resolve(new Uint8Array(buf)),
    blob: () =>
      Promise.resolve(
        typeof g.Blob === "function"
          ? new g.Blob([buf], { type: mime })
          : { type: mime, size: buf.byteLength, arrayBuffer: () => Promise.resolve(buf) },
      ),
    text: () => Promise.resolve(new TextDecoder().decode(buf)),
    json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(buf))),
  };
}

function guessMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".glb")) return "model/gltf-binary";
  if (lower.endsWith(".gltf") || lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".hdr")) return "image/vnd.radiance";
  if (lower.endsWith(".exr")) return "image/x-exr";
  return "application/octet-stream";
}

const baseFetch: ((input: any, init?: any) => Promise<any>) | undefined = g.fetch;

g.fetch = async (input: any, init?: any): Promise<any> => {
  const rawUrl = typeof input === "string" ? input : typeof input?.url === "string" ? input.url : String(input);

  if (rawUrl.startsWith("blob:")) {
    const blob = blobRegistry.get(rawUrl);
    if (!blob) throw new TypeError(`fetch: unknown or revoked blob URL ${rawUrl}`);
    const buf = await blob.arrayBuffer();
    return makeBytesResponse(buf, blob.type || "application/octet-stream", rawUrl);
  }

  if (N) {
    let relPath: string | null = null;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) {
      relPath = rawUrl.split("?")[0]!.split("#")[0]!;
    } else if (rawUrl.startsWith("http://localhost/") || rawUrl.startsWith("file://")) {
      try {
        const parsed = new g.URL(rawUrl);
        relPath = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
      } catch {
        relPath = null;
      }
    }
    if (relPath) {
      const localBuf = N.readAsset(relPath);
      if (localBuf) {
        return makeBytesResponse(localBuf, guessMime(relPath), rawUrl);
      }
    }
  }

  if (baseFetch) {
    return baseFetch(input, init);
  }
  throw new TypeError(`fetch: cannot load ${rawUrl}`);
};

if (!g.Image && g.__native?.c2d) {
  const c2d = g.__native.c2d;
  class HTMLImageElementShim extends EventTarget {
    _imageId = 0;
    naturalWidth = 0;
    naturalHeight = 0;
    width = 0;
    height = 0;
    complete = false;
    crossOrigin: string | null = null;
    onload: ((ev: any) => void) | null = null;
    onerror: ((ev: any) => void) | null = null;
    private _src = "";

    get src(): string {
      return this._src;
    }
    set src(value: string) {
      this._src = String(value ?? "");
      this.complete = false;
      if (!this._src) return;
      g.fetch(this._src)
        .then((res: any) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.arrayBuffer();
        })
        .then((buf: ArrayBuffer) => {
          c2d.decode(buf, (id: number, w: number, h: number) => {
            if (!id) {
              const errEv = new Event("error");
              this.onerror?.(errEv);
              this.dispatchEvent(errEv);
              return;
            }
            this._imageId = id;
            this.naturalWidth = w;
            this.naturalHeight = h;
            this.width = w;
            this.height = h;
            this.complete = true;
            const loadEv = new Event("load");
            this.onload?.(loadEv);
            this.dispatchEvent(loadEv);
          });
        })
        .catch(() => {
          const errEv = new Event("error");
          this.onerror?.(errEv);
          this.dispatchEvent(errEv);
        });
    }
  }
  g.Image = HTMLImageElementShim;
  g.HTMLImageElement = HTMLImageElementShim;
}

if (g.document) {
  const origCreateElement = g.document.createElement?.bind(g.document);
  const createEl = (tag: string) => {
    const lower = String(tag).toLowerCase();
    if (lower === "img" && typeof g.Image === "function") return new g.Image();
    if (lower === "canvas" && typeof g.OffscreenCanvas === "function") return new g.OffscreenCanvas(300, 150);
    if (origCreateElement) return origCreateElement(tag);
    const el = new EventTarget() as any;
    el.tagName = String(tag).toUpperCase();
    el.style = {};
    return el;
  };
  g.document.createElement = createEl;
  g.document.createElementNS = (_ns: string | null, tag: string) => createEl(tag);
}

if (g.navigator && typeof g.navigator.userAgent === "string" && g.navigator.userAgent.includes("Safari/") && !g.navigator.userAgent.includes("Version/")) {
  try {
    Object.defineProperty(g.navigator, "userAgent", {
      value: g.navigator.userAgent.replace("Safari/", "Version/18.0 Safari/"),
      configurable: true,
    });
  } catch {
    // ignore if frozen
  }
}

if (N) {
  const toJson = (d: unknown) => JSON.stringify(d ?? null);
  g.__engine = {
    readAsset: (path: string) => {
      const buf = N.readAsset(path);
      if (!buf) throw new Error(`readAsset: ${path} not found`);
      return buf;
    },
    geometry: (
      id: number,
      p: Float32Array,
      n: Float32Array,
      uv: Float32Array,
      idx: Uint32Array,
      groups?: Uint32Array | null,
      colors?: Float32Array | null,
    ) => N.geometry(id, p, n, uv, idx, groups ?? null, colors ?? null),
    texture: (id: number, desc: unknown, data: Uint8Array | null) => N.texture(id, toJson(desc), data ?? null),
    bitmapTexture: (id: number, desc: unknown, bitmapId: number) => N.bitmapTexture(id, toJson(desc), bitmapId),
    writeStream: (name: string, width: number, height: number, data: Uint8Array | null, bitmapId?: number) =>
      N.writeStream(name, width, height, data ?? null, bitmapId),
    shader: (name: string, code: string, helpers: string) => N.shader(name, code, helpers),
    volumeFunction: (name: string, code: string, helpers: string) => N.volumeFunction(name, code, helpers),
    material: (id: number, desc: unknown) => N.material(id, toJson(desc)),
    object: (id: number, desc: unknown) => N.object(id, toJson(desc)),
    transform: (id: number, trs: Float32Array) => N.transform(id, trs),
    matrix: (id: number, elements: Float32Array) => N.matrix(id, elements),
    instances: (
      id: number,
      count: number,
      m: Float32Array | null,
      c: Float32Array | null,
      d: Float32Array | null,
    ) => N.instances(id, count, m ?? null, c ?? null, d ?? null),
    visible: (id: number, vis: boolean) => N.visible(id, vis),
    power: (id: number, p: number) => N.power(id, p),
    customData: (id: number, v: [number, number, number, number]) => N.customData(id, v[0], v[1], v[2], v[3]),
    light: (id: number, desc: unknown) => N.light(id, toJson(desc)),
    camera: (id: number, desc: unknown) => N.camera(id, toJson(desc)),
    remove: (id: number) => N.remove(id),
    environment: (desc: unknown) => N.environment(toJson(desc)),
    settings: (desc: unknown) => N.settings(toJson(desc)),
    setRendering: (json: string) => N.setRendering(json),
    renderingStatus: () => N.renderingStatus(),
    renderFrame: (width: number, height: number, dt: number) => N.renderFrame(width, height, dt),
    pick: (u: number, v: number) => N.pick(u, v),
  };

  const info = N.info();
  const rt = installThreeRTCapabilities();
  rt.setComputeCapabilities({ backend: "metal-compute", workers: 1 });
  const features: string[] = ["physical-gi", "fp16-hdr", "compute"];
  if (info.hwrt) features.unshift("hw-rt");
  if (rt.capabilities.platform === "macos" || rt.capabilities.platform === "ios") features.push("metalfx");
  rt.registerRenderer({
    descriptor: {
      id: "path",
      paradigm: "path-tracing",
      priority: 100,
      features,
      installed: true,
      label: `ThreeRT Path Tracer (${info.adapter ?? "wgpu"})`,
    },
    create(options?: Record<string, unknown>) {
      return {
        id: "path" as const,
        canvas: g.__threertGpuCanvas,
        engine: g.__engine,
        options: options ?? {},
      };
    },
  });
}
