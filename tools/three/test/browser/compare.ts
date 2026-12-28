// The same pages with the same scripts in an installed browser by itself, and in the page model joined to its view (view.ts).
// Every value that a script writes down has to be the same.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { joinedAtOnce, launch } from "./view.ts";
import { type Files, waiting } from "./wait.ts";

export type { Files };
/** Each step is a script. `$` finds an element by its id, and `say` writes something down. */
export type Scene = [name: string, html: string, ...steps: string[]];
type Ours = Awaited<ReturnType<typeof joinedAtOnce>>;
interface How {
  files?: Files;
  /** What each step may use. */
  before?: string;
  prepare?(ours: Ours): void;
  /** Whether what a step says has no order. */
  anyOrder?(step: string, lines: string[]): boolean;
  /** Both have the real time, as what moves by itself needs it. */
  live?: boolean;
}

export const free = () => new Promise<number>((done) => { const one = createServer().listen(0, "127.0.0.1", () => { const { port } = one.address() as { port: number }; one.close(() => done(port)); }); });
const LISTEN = "globalThis.heard = []; globalThis.say = (what) => { heard.push(Array.isArray(what) ? JSON.stringify(what) : String(what)); }; globalThis.$ = (id) => document.getElementById(id);";

/** Runs the scenes, or those whose name has what the command line says. `--show` prints what they say. */
export async function compare(scenes: Scene[], { files = {}, before = "", prepare, anyOrder, live }: How) {
  const show = process.argv.includes("--show"), only = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  const port = await free(), browser = await launch([`--remote-debugging-port=${port}`]), link = await waiting();
  link.serve(files);
  const wrong: string[] = [];
  let steps = 0, asks = 0;
  async function run([name, html, ...script]: Scene) {
    const path = `own${scenes.findIndex(([one]) => one === name)}`;
    link.serve({ [`/${path}`]: ["text/html", html] });
    const own = await browser.newPage();
    await own.goto(link.address + path);
    const start = performance.now(), ours = await joinedAtOnce(browser, link, port, html, live ? () => performance.now() - start : undefined);
    Object.assign(ours.sys, { files: Object.fromEntries(Object.entries(files).map(([path, [mime]]) => [path, [path, mime]])), readAsset: (path: string) => { const [, body] = files[path]; return typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body); } });
    // (What the page has is where the view looks for it.)
    ours.view.on("requestfailed", (request) => { if (new URL(request.url()).origin !== new URL(link.address).origin) wrong.push(`${name}: the view asked for ${request.url()}`); });
    prepare?.(ours);
    await own.evaluate(LISTEN);
    ours.run(LISTEN);
    for (const step of script) {
      steps++;
      const code = `(async () => { ${before} ${step}\n})()`, error = (e: Error) => `threw ${e.message.split("\n")[0]}`;
      const theirs = own.evaluate(code).then(() => own.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 150)))))).then(() => "", error);
      const should = live ? "" : await theirs;
      let over = false;
      const late = new Promise((_, fail) => setTimeout(fail, 5000, new Error("never ends"))), said = Promise.race([ours.run(code), late]).finally(() => { over = true; });
      const turns = async () => {
        // (What the script has asked for comes first, as after every call of the host.)
        await new Promise(setImmediate);
        if (!live) for (let i = 0; i < 12; i++) await ours.turn();
        else for (let more = 150; more > 0; more -= over ? 8 : 0) {
          await ours.turn();
          await new Promise((done) => setTimeout(done, 8));
        }
      };
      const is = await Promise.all([said, turns()]).then(() => "", error);
      const [browsers, mine] = [[...(await theirs, await own.evaluate("heard.splice(0)")) as string[], should || await theirs], [...ours.run("heard.splice(0)") as string[], is]]
        .map((lines) => lines.filter(Boolean)).map((lines) => (anyOrder?.(step, lines) ? lines.sort() : lines).join("\n      "));
      const same = browsers === mine, text = `${name}: ${step.trim().slice(0, 110)}\n      ${browsers}${same ? "" : `\n    ours\n      ${mine}`}`;
      if (!same) wrong.push(text);
      else if (show) console.log(text);
    }
    asks += ours.asks();
    await Promise.all([own.close(), ours.view.close()]);
  }
  const left = scenes.filter(([name]) => !only || name.includes(only));
  await Promise.all(Array.from({ length: 4 }, async () => { for (let scene; (scene = left.shift());) await run(scene); }));
  await browser.close();
  assert.equal(wrong.length, 0, `\n${wrong.join("\n")}\n${wrong.length} of ${steps} steps are not as in the browser`);
  return { steps, asks };
}
