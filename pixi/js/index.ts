// The runtime of the native Pixi host (`out/pixi/runtime.js`): the web platform and `navigator.gpu`, which Pixi's
// WebGPU renderer takes as a browser's, and the path tracer's calls with the two that take a `GPUTexture`
// (`@threert/pixi`'s `PixiPathEngine`).

import { installAssets } from "../../path/js/assets.ts";
import { createPathEngine, type NativePathBridge } from "../../path/js/engine.ts";
import { installInput } from "../../path/js/input.ts";
import { installRuntime } from "../../runtime/js/index.ts";
import { installWebGPU } from "../../webgpu/js/webgpu.ts";

interface NativePixiBridge {
  renderFrame(dt: number, texture: number): string;
  writeStream(name: string, texture: number): boolean;
  ready(): void;
}

installRuntime();
installWebGPU();

const g = globalThis as Record<string, any>;
// (Pixi's `Assets` asks a <video> which formats it plays before it loads anything. None.)
const createElement = g.document.createElement.bind(g.document);
g.document.createElement = (tag: string) => (String(tag).toLowerCase() === "video" ? { canPlayType: () => "" } : createElement(tag));

const path = g.__native.path as NativePathBridge;
const bridge = g.__native.pixi as NativePixiBridge;

installInput(g.__threertGpuCanvas);
installAssets((file) => path.readAsset(file));

// (The page's writes wait in a batch of the runtime's own: they go to the queue before the path tracer reads.)
const shared = (texture: GPUTexture): number => {
  g.__rt.flushGpu();
  return (texture as unknown as { _id: number })._id;
};
g.__engine = {
  ...createPathEngine(path),
  renderFrameTo: (dt: number, texture: GPUTexture) => bridge.renderFrame(dt, shared(texture)),
  writeStreamTexture: (name: string, texture: GPUTexture) => bridge.writeStream(name, shared(texture)),
};
/** For the page: its scene is loaded, and a recording may start. */
g.__threertReady = () => bridge.ready();
