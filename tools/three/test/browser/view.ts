// The real presentation script in an installed browser, joined to the page model as the host joins them: the desktop's
// (webgpu/entry/hud.ts) or the phones' (android/runtime/hud.ts). It needs no native build and no visible window.
import { join } from "node:path";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { page, phone } from "./page.ts";

export const launch = () => chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome" });
/** An empty page at the address a game has. */
export async function blank(browser: Browser, touch = false): Promise<Page> {
  const view = await browser.newPage(touch ? { hasTouch: true, viewport: { width: 960, height: 540 } } : {});
  await view.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><html><head></head><body></body></html>" }));
  return view;
}

const scripts = new Map<string, string>();
function script(entry: string) {
  if (!scripts.has(entry)) scripts.set(entry, buildSync({ entryPoints: [join(import.meta.dirname, "../../../..", entry)], bundle: true, format: "iife", write: false, target: "es2022" }).outputFiles[0].text);
  return scripts.get(entry)!;
}

async function attach<Model extends { g: any }>(browser: Browser, model: Model, entry: string, touch: boolean, receive: (event: any) => void, flush: (time: number, reset: boolean) => any[],
  prepare?: (view: Page) => Promise<unknown>) {
  const view = await blank(browser, touch);
  await prepare?.(view);
  await view.goto("http://localhost/");
  await view.exposeFunction("up", (message: string) => { const event = JSON.parse(message.replace(/^TRT:/, "")); if (event.type !== "hud-ready") receive(event); });
  await view.evaluate(() => { const w = window as any; w.ipc = { postMessage: (message: string) => w.up(message) }; console.log = (message: string) => w.up(message); });
  await view.evaluate(script(entry));
  // (Messages arrive in their order: when this one has, so have those before it.)
  const heard = () => view.evaluate(() => (window as any).up('{"type":"hud-ready"}'));
  let time = 0, snapshots = 0;
  return {
    ...model, view,
    /** How often the view was given the whole page. */
    snapshots: () => snapshots,
    /** One turn of the host: the page's timers, what the view is sent, and what it answers. */
    async turn(reset = false) {
      await heard();
      model.g.__rt.timers(0);
      await Promise.resolve();
      for (const update of flush(time += 100, reset)) {
        if (update.body !== undefined) snapshots++;
        await view.evaluate((message) => (window as any).applyHUD(message), JSON.parse(JSON.stringify(update)));
      }
      await view.evaluate(() => new Promise(requestAnimationFrame));
      await heard();
    },
  };
}
export function joined(browser: Browser, html: string, prepare?: (view: Page) => Promise<unknown>) {
  const model = page(html), { sys } = model;
  return attach(browser, model, "webgpu/entry/hud.ts", false, sys.hudEvent, (time, reset) => [sys.hudFlush(time, reset)].filter(Boolean), prepare);
}
export function joinedPhone(browser: Browser, html: string) {
  const model = phone(html);
  return attach(browser, model, "android/runtime/hud.ts", true, model.receive, model.flush);
}
