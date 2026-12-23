// ThreeRT native path-tracing runtime entrypoint (`out/path/runtime.js`):
//   1. Mounts the shared web-platform runtime (`runtime/js`: events, timers, window, Canvas 2D, net, Web Audio).
//   2. Installs `globalThis.__threertGpuCanvas` (EventTarget-backed viewport canvas for `OrbitControls` / pointer input).
//   3. Installs `URL.createObjectURL` / `blob:` URL support, local `--assets` `fetch`, and uses the shared image loader
//      over `__native.c2d`, so unmodified `THREE.GLTFLoader`, `HDRLoader`, `EXRLoader`, and `TextureLoader` work natively.
//   4. Installs `globalThis.__engine` backed by `__native.path` (`threert-path` -> `LiveCore`).
//   5. Registers the `"path"` renderer plugin in `globalThis.ThreeRT` (`runtime/js/core/capabilities.ts`).

import { installRuntime, installThreeRTCapabilities } from "../../runtime/js/index.ts";
import { EventTarget } from "../../runtime/js/core/events.ts";
import { installAssetFetch } from "../../runtime/js/net.ts";
import { viewport } from "../../runtime/js/core/window.ts";
import { installAssets } from "./assets.ts";
import { createPathEngine, type NativePathBridge } from "./engine.ts";
import { installInput } from "./input.ts";

installRuntime();

const g = globalThis as Record<string, any>;
const N = g.__native?.path as NativePathBridge | undefined;
if (N && !g.__native.net) installAssetFetch();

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

installInput(windowCanvas);
installAssets((path) => N?.readAsset(path) ?? null);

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
  g.__engine = createPathEngine(N);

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
