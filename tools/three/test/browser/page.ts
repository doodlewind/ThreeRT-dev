// The page model as one realm, the way a game has it: the desktop's, and that of the phones.
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

const root = join(import.meta.dirname, "../../../..");
const bundle = (entry: string) => buildSync({
  entryPoints: [join(root, entry)], bundle: true, format: "iife", globalName: "api", platform: "browser", write: false, target: "es2022", minify: true,
}).outputFiles[0].text;
const scripts = new Map<string, string>();
function realm(html: string, entry: string, width: number, height: number, more: object = {}, natives: object = {}) {
  const sys: any = { now: () => 0, log() {}, wakeAt() {}, requestFrame() {}, readAsset() {}, html, files: {}, ...more };
  const gpu = { windowInfo: () => [width, height], windowCanvas: () => 1, canvasResize() {}, canvasCreate: () => 2, };
  const g: any = { __boot: { url: "http://localhost/", width, height, dpr: 1 }, __native: { sys, gpu, c2d: {}, ...natives } };
  for (const file of ["webgpu/js/index.ts", entry]) {
    if (!scripts.has(file)) scripts.set(file, bundle(file));
    runInNewContext(scripts.get(file)!, g);
  }
  return { g, sys };
}

/** `more` goes to the host's `sys`, and `natives` beside it. */
export function page(html = "<!doctype html><html><head></head><body></body></html>", more?: object, natives?: object) {
  const { g, sys } = realm(html, "webgpu/entry/platform.ts", 1280, 720, more, natives);
  let time = 0;
  return {
    g, sys, doc: g.document,
    run: (script: string) => runInNewContext(script, g),
    /** What the view is sent. (Changes are gathered in a microtask.) */
    sent: async () => { await Promise.resolve(); return sys.hudFlush(time += 100, false); },
  };
}

/** The same for a phone (android/runtime/dom.ts). */
export function phone(html: string) {
  const { g } = realm(html, "android/runtime/dom.ts", 960, 540), sent: any[] = [];
  Object.assign(g, { __androidSurfaces: g.__native.sys.surfaces, __androidPost: (message: string) => sent.push(JSON.parse(message)) });
  const dom = g.api.installDocument(html);
  return {
    g, doc: g.document,
    run: (script: string) => runInNewContext(script, g),
    receive: (event: object) => g.__inputEvent(event),
    flush(time: number) { dom.flush(time); return sent.splice(0); },
  };
}
