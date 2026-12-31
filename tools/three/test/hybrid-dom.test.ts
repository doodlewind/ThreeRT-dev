import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInContext, runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { PerspectiveCamera } from "three";
import { PointerLockControls } from "three/addons/controls/PointerLockControls.js";
import { bundleHybridEntry } from "../../hybrid-entry.ts";

const root = join(import.meta.dirname, "../../..");
const bundle = (entry: string) => buildSync({
  entryPoints: [join(root, entry)], bundle: true, format: "iife", globalName: "api",
  platform: "browser", write: false, target: "es2022",
}).outputFiles[0].text;
const runtime = bundle("webgpu/js/index.ts");
const platform = bundle("webgpu/entry/platform.ts");

function guest(visit?: string, more = {}) {
  const sys: any = { now: () => 0, readAsset() {}, log() {}, wakeAt() {}, requestFrame() {}, ...more };
  let creates = 0;
  const gpu = { windowInfo: () => [1600, 1200], windowCanvas: () => 1, canvasResize() {},
    canvasCreate: () => ++creates + 1 };
  const context: any = {
    __boot: { url: "http://localhost/", width: 800, height: 600, dpr: 2, visit },
    __native: { sys, gpu },
  };
  runInNewContext(runtime, context);
  runInNewContext(platform, context);
  return { g: context, doc: context.document, api: context.api, sys, creates: () => creates };
}

test("canvas-only entries keep native presentation, input and auxiliary contexts without a HUD", async () => {
  const { doc, api, sys, creates } = guest();
  const canvas = doc.createElement("canvas");
  const hits: string[] = [];
  canvas.addEventListener("pointerdown", (e: any) => hits.push(e.target.id));
  canvas.id = "game";
  doc.body.appendChild(canvas);
  assert.equal(api.bindWindow(), canvas);
  assert.equal(canvas.getContext("webgpu").canvas, canvas);
  assert.equal(canvas.getContext("2d"), null);
  assert.equal(creates(), 0);
  canvas.tabIndex = 0;
  canvas.focus();
  assert.equal(sys.hudFlush(0, false), undefined);
  sys.pointer("pointerdown", 20, 35, 0, 1, 0, 0, 0);
  assert.deepEqual(hits, ["game"]);
  const helper = doc.createElement("canvas");
  assert.throws(() => api.bindWindow(helper), /one active/);
  assert.ok(helper.getContext("webgpu"));
  assert.equal(creates(), 1);
  canvas.style.width = "800px";
  await Promise.resolve();
  assert.equal(sys.hudFlush(100, false), undefined);
  api.unbindWindow(canvas);
  assert.throws(() => api.bindWindow(helper), /offscreen context/);
  const next = doc.createElement("canvas");
  assert.equal(api.bindWindow(next), next);
  assert.equal(next.getContext("webgpu").canvas, next);
});

test("PointerLockControls waits for the native grab, then sees device motion once, even on an implicit canvas", () => {
  const { doc, api, sys } = guest();
  const canvas = api.bindWindow();
  const camera = new PerspectiveCamera();
  const controls = new PointerLockControls(camera, canvas);
  const requests: boolean[] = [];
  sys.setCursorGrab = (on: boolean) => requests.push(on);
  const changes: boolean[] = [];
  doc.addEventListener("pointerlockchange", () => changes.push(controls.isLocked));
  canvas.addEventListener("mousedown", () => controls.lock());
  assert.equal(doc.pointerLockElement, null);
  sys.pointer("pointerdown", 42, 63, 0, 1, 0, 0, 0);
  assert.deepEqual(requests, [true]);
  assert.equal(controls.isLocked, false);
  sys.pointerMotion(999, 0);
  sys.pointerLockChanged(true);
  assert.equal(doc.pointerLockElement, canvas);
  const moves: number[][] = [];
  canvas.addEventListener("pointermove", (e: PointerEvent) => {
    moves.push([e.clientX, e.clientY, e.movementX, e.movementY, e.buttons]);
  });
  sys.pointerMotion(100, 0);
  sys.hudEvent({ type: "pointer", event: "pointermove", init: { clientX: 99, movementX: 100, pointerType: "mouse" } });
  assert.ok(Math.abs(camera.rotation.y + 0.2) < 1e-6);
  sys.pointer("pointerup", 500, 600, 0, 0, 0, 0, 0);
  sys.pointerMotion(-12.5, 32);
  assert.deepEqual(moves, [[42, 63, 100, 0, 1], [42, 63, -12.5, 32, 0]]);
  assert.equal(sys.hudFlush(1, false), undefined);
  controls.unlock();
  controls.unlock();
  sys.pointerMotion(2000, 2000);
  assert.equal(moves.length, 2);
  assert.deepEqual(changes, [true, false]);
  assert.deepEqual(requests, [true, false]);
  controls.dispose();
});

test("a HUD button can lock the canvas, which receives clicks and wheel until Escape or blur", async () => {
  const { g, doc, api, sys } = guest();
  doc.body.innerHTML = "<canvas></canvas><button>Play</button>";
  const canvas = api.bindWindow();
  const button = doc.querySelector("button");
  sys.setCursorGrab = () => {};
  let clicks = 0, wheel = 0, changes = 0;
  let request: Promise<void> | undefined;
  button.onclick = () => { request = canvas.requestPointerLock(); };
  canvas.onclick = () => clicks++;
  canvas.onwheel = (e: WheelEvent) => wheel += e.deltaY;
  doc.onpointerlockchange = () => changes++;
  sys.hudFlush(0, false);
  const target = Number(button.getAttribute("data-trt-id"));
  const click = { type: "pointer", event: "click", target, trusted: true, init: { clientX: 23, clientY: 19 } };
  for (const reason of ["Escape", "blur", "removed"]) {
    sys.hudEvent(click);
    assert.ok(request);
    sys.pointerLockChanged(true);
    await request;
    assert.equal(doc.pointerLockElement, canvas);
    await canvas.requestPointerLock();
    sys.hudEvent(click);
    sys.hudEvent({ ...click, event: "wheel", init: { deltaY: 40 } });
    if (reason === "Escape") sys.pointerLockChanged(false);
    if (reason === "blur") {
      g.__rt.windowEvent("blur");
      g.__rt.windowEvent("focus");
    }
    if (reason === "removed") {
      canvas.remove();
      sys.check();
    }
    assert.equal(doc.pointerLockElement, null);
  }
  assert.equal(changes, 6);
  assert.equal(clicks, 3);
  assert.equal(wheel, 120);
});

test("keyboard lock on the page body preserves modifier state and ignores stale absolute input", async () => {
  const { doc, api, sys, g } = guest();
  api.bindWindow();
  sys.setCursorGrab = () => {};
  let time = 0;
  sys.now = () => time;
  sys.key("Enter", "Enter", 1, 0, 0);
  time += 5000;
  await assert.rejects(doc.body.requestPointerLock(), { name: "NotAllowedError" });
  sys.key("Enter", "Enter", 1, 0, 1);
  const grab = doc.body.requestPointerLock();
  sys.pointerLockChanged(true);
  await grab;
  const moves: number[][] = [];
  doc.onmousemove = (e: MouseEvent) => moves.push([e.clientX, e.clientY, e.movementX, +e.shiftKey, +(e.target === doc.body)]);
  sys.pointerMotion(16, 0);
  sys.key("ShiftLeft", "Shift", 0, 0, 0);
  sys.hudEvent({ type: "pointer", event: "pointermove", init: { clientX: 600, movementX: 60, pointerType: "mouse" } });
  sys.pointerMotion(-8, 0);
  assert.deepEqual(moves, [[0, 0, 16, 1, 1], [0, 0, -8, 0, 1]]);
  g.__rt.windowEvent("blur");
  assert.equal(doc.pointerLockElement, null);
  g.__rt.windowEvent("focus");
  await assert.rejects(doc.body.requestPointerLock(), { name: "NotAllowedError" });
});

test("denied, aborted and synthetic pointer lock requests never report a successful grab", async () => {
  const { doc, sys, api } = guest();
  const canvas = api.bindWindow();
  let failures = 0, changes = 0;
  doc.onpointerlockerror = () => failures++;
  doc.addEventListener("pointerlockchange", () => changes++);
  await assert.rejects(canvas.requestPointerLock(), { name: "NotSupportedError" });
  const requests: boolean[] = [];
  sys.setCursorGrab = (on: boolean) => requests.push(on);
  canvas.click();
  await assert.rejects(canvas.requestPointerLock(), { name: "NotAllowedError" });
  await assert.rejects(doc.createElement("div").requestPointerLock(), { name: "WrongDocumentError" });
  sys.key("Enter", "Enter", 1, 0, 0);
  const denied = canvas.requestPointerLock();
  sys.pointerLockChanged(false);
  await assert.rejects(denied, { name: "NotAllowedError" });
  sys.pointer("pointerdown", 20, 12, 0, 1, 0, 0, 0);
  const cancelled = canvas.requestPointerLock();
  api.unbindWindow(canvas);
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.deepEqual(requests, [true, true, false]);
  assert.equal(doc.pointerLockElement, null);
  assert.equal(changes, 0);
  assert.equal(failures, 5);
});

// What Edge does, step by step: the promise, the window's new size, the event.
test("an element fills the screen once the window does, and Escape or the page ends it", async () => {
  const { doc, sys, g } = guest();
  let time = 0;
  sys.now = () => time;
  const timers = () => { time += 1; while (g.__rt.timers(time)); };
  doc.body.innerHTML = "<div id=game><p id=map></p></div>";
  const game = doc.querySelector("#game"), map = doc.querySelector("#map");
  const log: string[] = [], asked: boolean[] = [];
  const now = () => doc.fullscreenElement?.id ?? null;
  for (const type of ["fullscreenchange", "fullscreenerror"]) {
    doc.addEventListener(type, (e: any) => log.push(`${type} ${e.target.id ?? "document"} ${now()} ${g.innerWidth}`));
  }
  g.addEventListener("resize", () => log.push(`resize ${now()} ${g.innerWidth}`));
  const ask = (what: string, p: Promise<void>) => p.then(() => log.push(`${what} ${now()}`), e => log.push(`${what} ${e.name}`));
  const done = async (...expected: string[]) => {
    for (let i = 0; i < 5; i++) await null;
    timers();
    assert.deepEqual(log.splice(0), expected);
  };
  const press = () => { sys.key("Enter", "Enter", 1, 0, 0); sys.key("Enter", "Enter", 0, 0, 0); };
  const window = async (on: boolean, width: number) => {
    sys.fullscreenChanged(on);
    for (let i = 0; i < 5; i++) await null;
    g.__rt.windowEvent("resize", width, 600, 2);
    sys.fullscreenSettled();
  };

  assert.equal(doc.fullscreenEnabled, false, "a capture has no window");
  press();
  void ask("request", game.requestFullscreen());
  await done("request TypeError", "fullscreenerror game null 800");
  sys.setFullscreen = (on: boolean) => asked.push(on);
  assert.equal(doc.fullscreenEnabled, true);
  time += 6000;
  void ask("request", game.requestFullscreen());
  await done("request TypeError", "fullscreenerror game null 800");
  press();
  void ask("request", doc.createElement("div").requestFullscreen());
  await done("request TypeError", "fullscreenerror document null 800");
  assert.deepEqual(asked, []);

  press();
  void ask("request", game.requestFullscreen());
  await done();
  assert.deepEqual([asked.splice(0), now()], [[true], null], "not before the window does");
  await window(true, 1920);
  await done("request game", "resize game 1920", "fullscreenchange game game 1920");
  // One within the other, and back: the window stays as it is.
  press();
  void ask("request", map.requestFullscreen());
  await done("request map", "fullscreenchange map map 1920");
  void ask("exit", doc.exitFullscreen());
  await done("exit game", "fullscreenchange map game 1920");
  assert.deepEqual(asked, []);
  void ask("exit", doc.exitFullscreen());
  await done();
  assert.deepEqual(asked.splice(0), [false]);
  await window(false, 800);
  await done("exit null", "resize null 800", "fullscreenchange game null 800");
  void ask("exit", doc.exitFullscreen());
  await done("exit TypeError");

  // The host ends it by itself: Escape, or the system's own control.
  press();
  void ask("request", game.requestFullscreen());
  await window(true, 1920);
  await done("request game", "resize game 1920", "fullscreenchange game game 1920");
  await window(false, 800);
  await done("resize null 800", "fullscreenchange game null 800");
  // A window that cannot.
  press();
  void ask("request", game.requestFullscreen());
  sys.fullscreenChanged(false);
  sys.fullscreenSettled();
  await done("request TypeError", "fullscreenerror game null 800");
  // An element that leaves the page.
  press();
  asked.length = 0;
  void ask("request", game.requestFullscreen());
  await window(true, 1920);
  await done("request game", "resize game 1920", "fullscreenchange game game 1920");
  game.remove();
  sys.check();
  assert.deepEqual(asked, [true, false]);
  await window(false, 800);
  await done("resize null 800", "fullscreenchange document null 800");
});

test("a page can ask for Escape, and hears when its window cannot be seen", async () => {
  const { doc, sys, g } = guest();
  const kept: boolean[] = [], seen: string[] = [];
  await g.navigator.keyboard.lock();
  sys.keepEscape = (on: boolean) => kept.push(on);
  await g.navigator.keyboard.lock();
  await g.navigator.keyboard.lock(["KeyW"]);
  await g.navigator.keyboard.lock(["KeyW", "Escape"]);
  g.navigator.keyboard.unlock();
  assert.deepEqual(kept, [true, false, true, false]);
  doc.onvisibilitychange = () => seen.push(`${doc.visibilityState} ${doc.hidden}`);
  assert.equal(doc.visibilityState, "visible");
  for (const visible of [0, 0, 1]) g.__rt.windowEvent("visibility", visible, 0, 2);
  assert.deepEqual(seen, ["hidden true", "visible false"]);
});

test("a page hears when its window comes to another scale, after the resize and once for each answer that changes", async () => {
  const { g } = await guest();
  const seen: string[] = [];
  const size = () => `${g.innerWidth}x${g.innerHeight}@${g.devicePixelRatio}`;
  g.__rt.windowEvent("resize", 1280, 800, 1);
  g.addEventListener("resize", () => seen.push("resize " + size()));
  const answers = (...queries: string[]) => queries.map(q => g.matchMedia(q).matches);
  assert.deepEqual(answers("(resolution: 1dppx)", "(resolution: 1x)", "(resolution: 96dpi)", "(max-resolution: 120dpi)",
    "(-webkit-max-device-pixel-ratio: 1)"), [true, true, true, true, true]);
  assert.deepEqual(answers("(min-resolution: 1.5dppx)", "(min-resolution: 60dpcm)", "(resolution: 1)"), [false, false, false]);

  // (As pages follow the scale: a list for the present one, which nothing else keeps.)
  const once = () => g.matchMedia(`(resolution: ${g.devicePixelRatio}dppx)`)
    .addEventListener("change", (e: any) => { seen.push(`${e.media} ${e.matches} ${size()}`); once(); }, { once: true });
  once();
  const narrow = g.matchMedia("(max-width: 1000px)");
  narrow.onchange = (e: any) => seen.push(`narrow ${e.matches} ${e.target === narrow} ${e instanceof g.MediaQueryListEvent}`);
  const never = g.matchMedia("(min-resolution: 1.5dppx)"), unwanted = () => seen.push("removed");
  never.addListener(unwanted);
  never.removeListener(unwanted);

  g.__rt.windowEvent("resize", 1280, 800, 1.5);
  assert.deepEqual(answers("(resolution: 1.5dppx)", "(min-resolution: 1.5dppx)", "(max-resolution: 120dpi)", "(resolution: 56.69dpcm)"),
    [true, true, false, true]);
  assert.deepEqual(answers("(min-resolution: 56.69dpcm)", "(max-resolution: 56.7dpcm)"), [true, true]);
  g.__rt.windowEvent("resize", 900, 700, 1.5);
  narrow.onchange = null;
  g.__rt.windowEvent("resize", 1280, 800, 2);
  assert.deepEqual(seen, [
    "resize 1280x800@1.5", "(resolution: 1dppx) false 1280x800@1.5",
    "resize 900x700@1.5", "narrow true true true",
    "resize 1280x800@2", "(resolution: 1.5dppx) false 1280x800@2",
  ]);
});

test("each controller is a gamepad of its own from its first use until it is gone", async () => {
  const { doc, sys, g } = guest();
  let time = 1000;
  sys.now = () => time;
  const log: string[] = [], ran: number[][] = [];
  g.ongamepadconnected = (e: any) => log.push(`+${e.gamepad.index} ${e.gamepad.id} ${e.gamepad.buttons.findIndex((b: any) => b.pressed)}`);
  g.addEventListener("gamepaddisconnected", (e: any) => log.push(`-${e.gamepad.index} ${e.gamepad.connected}`));
  sys.rumble = (...a: number[]) => ran.push(a);
  sys.setFullscreen = () => {};
  const state = (axes: number[], buttons: Record<number, number> = {}) =>
    new Float32Array([...axes, ...Array.from({ length: 17 }, (_, i) => buttons[i] ?? 0)]);
  const pads = () => Array.from(g.navigator.getGamepads(), (p: any) => p?.index ?? null);
  assert.deepEqual(pads(), [null, null, null, null]);

  sys.gamepad(0, state([0, 0, 0, 0], { 9: 1 }), "One (STANDARD GAMEPAD)", true);
  sys.gamepad(1, state([0, -1, 0, 0]), "Two (STANDARD GAMEPAD)", false);
  assert.deepEqual(log.splice(0), ["+0 One (STANDARD GAMEPAD) 9", "+1 Two (STANDARD GAMEPAD) -1"]);
  assert.deepEqual(pads(), [0, 1, null, null]);
  const [one, two] = g.navigator.getGamepads();
  assert.deepEqual([one.mapping, one.connected, one.buttons.length, one.buttons[9].pressed], ["standard", true, 17, true]);
  assert.deepEqual([Array.from(two.axes), two.vibrationActuator], [[0, -1, 0, 0], null]);

  // A trigger has a value; the home button is the last.
  sys.gamepad(0, state([0.25, 0, 0, 1], { 7: 0.75, 16: 1 }), "One (STANDARD GAMEPAD)", true);
  const next = g.navigator.getGamepads()[0];
  assert.deepEqual([Array.from(next.axes), next.buttons[7].value, next.buttons[16].pressed], [[0.25, 0, 0, 1], 0.75, true]);
  // Its buttons are the player's as much as keys are.
  const button = doc.body.appendChild(doc.createElement("button"));
  button.requestFullscreen().catch((e: Error) => assert.fail(e.message));
  void next.vibrationActuator.playEffect("dual-rumble", { duration: 120, strongMagnitude: 1, weakMagnitude: 0.5 });
  assert.deepEqual(ran, [[0, 1, 0.5, 120]]);

  sys.gamepad(0);
  assert.deepEqual(log, ["-0 false"]);
  assert.deepEqual(pads(), [null, 1, null, null]);
  sys.gamepad(0);
  assert.equal(log.length, 1);
});

test("an idle page can add controls after the first draw, patch them and resync a recreated view", async () => {
  const { doc, api, sys, g } = guest();
  const canvas = api.bindWindow();
  assert.equal(canvas, doc.querySelector("canvas"));
  assert.equal(canvas.width, 1600);
  assert.equal(sys.hudFlush(0, false), undefined);
  const style = doc.createElement("style");
  style.textContent = ".note { color: red }";
  doc.head.appendChild(style);
  const button = doc.createElement("button");
  button.innerHTML = "<span>first</span>";
  const events: string[] = [];
  button.onclick = (e: any) => events.push(e.target.localName);
  g.addEventListener("click", () => events.push("window"));
  doc.body.appendChild(button);
  await Promise.resolve();
  const first = sys.hudFlush(100, false);
  assert.match(first.body, /first/);
  assert.match(first.head, /color: red/);
  const id = Number(button.getAttribute("data-trt-id"));
  const node = Number(button.firstChild.getAttribute("data-trt-u"));
  sys.hudEvent({ type: "layout", boxes: [[id, 14, 32, 110, 48]] });
  assert.equal(button.offsetWidth, 110);
  assert.equal(doc.elementFromPoint(34, 34), button);
  sys.hudEvent({ type: "pointer", node, event: "click", init: { clientX: 34, clientY: 34 } });
  assert.deepEqual(events, ["span", "window"]);
  await Promise.resolve();
  assert.equal(sys.hudFlush(150, false), undefined);
  button.firstChild.textContent = "second";
  await Promise.resolve();
  const patch = sys.hudFlush(200, false);
  assert.equal(patch.body, undefined);
  assert.equal(JSON.stringify(patch.patches), `[{"id":${node},"text":"second"}]`);
  assert.equal(sys.hudFlush(300, false), undefined);
  const again = sys.hudFlush(400, true);
  assert.match(again.body, /second/);
  assert.match(again.head, /color: red/);
  button.remove();
  sys.hudEvent({ type: "pointer", target: id, event: "click", init: {} });
  assert.deepEqual(events, ["span", "window"]);
  await Promise.resolve();
  assert.equal(JSON.stringify(sys.hudFlush(500, false).patches), '[{"id":-1,"text":""}]');
});

test("focus reaches native controls once and delayed input cannot activate replacement nodes", async () => {
  const { doc, sys, g } = guest();
  const clicks: string[] = [];
  g.addEventListener("click", (e: any) => clicks.push(e.target.id));
  doc.body.innerHTML = '<input><div id="old">a</div>';
  const input = doc.querySelector("input");
  let changes = 0;
  input.oninput = () => changes++;
  input.focus();
  const first = sys.hudFlush(0, false);
  const id = Number(input.getAttribute("data-trt-id"));
  assert.equal(first.focus, id);
  assert.equal(input.matches(':focus'), true);
  assert.equal(sys.hudFlush(5, true).focus, id);
  const edits: string[] = [];
  input.addEventListener("compositionend", e => edits.push(e.data));
  input.addEventListener("input", e => edits.push(e.inputType, e.data));
  sys.hudEvent({ type: "composition", event: "compositionend", target: id, data: "中" });
  sys.hudEvent({ type: "form", target: id, value: "中", event: "input", edit: { data: "中", inputType: "insertText" } });
  assert.deepEqual(edits, ["中", "insertText", "中"]);
  changes = 0;
  await Promise.resolve();
  sys.hudFlush(20, false);
  sys.hudEvent({ type: "focus", target: id, focused: true });
  assert.equal(sys.hudFlush(30, false), undefined);
  assert.equal(doc.activeElement, input);
  const node = Number(doc.getElementById("old").getAttribute("data-trt-u"));
  doc.body.innerHTML = '<input><div id="new">b</div>';
  sys.hudEvent({ type: "form", target: id, event: "input", value: "late" });
  await Promise.resolve();
  sys.hudFlush(60, false);
  assert.equal(changes, 0);
  assert.equal(doc.activeElement, doc.body);
  sys.hudEvent({ type: "pointer", node, event: "click", init: {} });
  assert.deepEqual(clicks, []);
  const fresh = Number(doc.getElementById("new").getAttribute("data-trt-u"));
  sys.hudEvent({ type: "pointer", node: fresh, event: "click", init: {} });
  assert.deepEqual(clicks, ["new"]);
});

test("a GUI select preserves text-only options, empty values and equal-valued choices", () => {
  const { doc, sys } = guest();
  doc.body.innerHTML = '<select><option>  New   game </option><option>Other</option>' +
    '<option value="">None</option><option value="">Clear</option></select>';
  const menu = doc.querySelector("select");
  assert.equal(menu.value, "New game");
  menu.value = "Other";
  assert.equal(menu.selectedIndex, 1);
  menu.value = "missing";
  assert.equal(menu.selectedIndex, -1);
  menu.value = "";
  assert.equal(menu.selectedIndex, 2);
  sys.hudFlush(0, false);
  const target = Number(menu.getAttribute("data-trt-id"));
  sys.hudEvent({ type: "form", event: "change", target, value: "", selectedIndex: 3 });
  assert.equal(menu.selectedIndex, 3);
  assert.equal(menu.value, "");
});

test("a rebuilt label cannot reuse a detached badge's desktop event target", async () => {
  const { doc, sys } = guest();
  doc.body.innerHTML = "<div>Finish <span>old</span></div>";
  const label = doc.querySelector("div");
  const clicks: string[] = [];
  label.addEventListener("click", (e: any) => clicks.push(e.target.textContent));
  sys.hudFlush(0, false);
  const key = () => Number(label.lastElementChild.getAttribute("data-trt-u"));
  const old = key();
  label.innerHTML = "Finish <span>new</span>";
  await Promise.resolve();
  assert.match(sys.hudFlush(50, false).patches[0].children[0], /new/);
  assert.ok(key() > old);
  for (const node of [old, key()]) sys.hudEvent({ type: "pointer", node, event: "click", init: {} });
  assert.deepEqual(clicks, ["new"]);
});

test("the entry packages HTML as data, CSS imports, and project-local image assets", async t => {
  const base = mkdtempSync(join(tmpdir(), "threert-dom-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const out = join(base, "build");
  const assets = join(base, "ui");
  mkdirSync(assets);
  const html = join(base, "a page.html");
  writeFileSync(html, '<div id="app">test</div><script>window.unsafe=true</script>');
  const path = join(base, "main.ts");
  writeFileSync(path, 'import "./ui/style.css"; import { WebGPURenderer } from "three/webgpu"; window.Renderer = WebGPURenderer;');
  writeFileSync(join(assets, "style.css"), ".cover{background:url(./dot.svg)}");
  writeFileSync(join(assets, "dot.svg"), "<svg></svg>");
  const source = await bundleHybridEntry(path, { base, html, assets, out });
  const page = JSON.parse(source.split("\n")[0].slice("Object.assign(__native.sys,".length, -2));
  assert.match(page.html, /^<html>.*id="app"/);
  assert.equal(page.documentURL, "http://localhost/a%20page.html");
  assert.match(page.css, /data:image\/svg\+xml/);
  const [id, mime] = page.files["/ui/dot.svg"];
  assert.equal(mime, "image/svg+xml");
  assert.equal(readFileSync(join(out, "_assets", id), "utf8"), "<svg></svg>");
  await assert.rejects(bundleHybridEntry(path, { base, html: join(root, "README.md") }), /inside the project/);
});

test("a page that is the entry runs its scripts in a browser's order", async () => {
  const files: Record<string, string> = {
    "/lib/early.js": "note('early', document.currentScript.src, document.readyState)",
    "/lib/late.js": "note('late', document.readyState)",
  };
  const said: string[] = [], log: string[] = [];
  const { g, doc, sys } = guest(undefined, {
    html: `<html><head>
      <script>let shared = 1; var seen = document.readyState; note('first', seen, document.getElementById('last')?.id)</script>
      <script type="importmap">{"imports":{}}</script><script type="application/json">note('data')</script>
      <script nomodule>note('nomodule')</script>
      <script id="ext" src="../lib/early.js"></script>
      <script defer src="/lib/late.js"></script>
      <script type="module" src="/assets/entry.js"></script></head><body>
      <script>note('before the failure'); missing()</script>
      <script src="https://example.com/cdn.js"></script><script src="/lib/none.js"></script>
      <script type="Text/JavaScript">note('shared', ++shared, window.seen)</script><p id="last"></p></body></html>`,
    documentURL: "http://localhost/ui/index.html",
    files: Object.fromEntries(Object.keys(files).map(name => [name, [name, "text/javascript"]])),
    readAsset: (id: string) => new TextEncoder().encode(files[id]),
    evaluate: (source: string, url: string) => runInContext(source, g, { filename: url }),
    log: (_: string, message: string) => log.push(message),
  });
  g.note = (...words: unknown[]) => said.push(words.join(" "));
  g.onerror = (message: string) => said.push("error " + message);
  doc.addEventListener("readystatechange", () => said.push("now " + doc.readyState));
  doc.addEventListener("DOMContentLoaded", () => said.push("content"));
  doc.getElementById("ext").addEventListener("load", () => said.push("loaded " + doc.currentScript));
  let finish!: () => void;
  const page = sys.loadPage(() => { said.push("module " + doc.currentScript); return new Promise<void>(done => finish = done); });
  assert.deepEqual(said.splice(0), ["first loading last", "early http://localhost/lib/early.js loading", "loaded null", "before the failure", "error missing is not defined",
    "shared 2 loading", "now interactive", "late interactive", "module null"]);
  assert.match(log.shift()!, /missing is not defined/);
  assert.deepEqual(log, ["https://example.com/cdn.js", "/lib/none.js"].map(src => `The page's script ${src} is not in the package`));
  finish();
  await page;
  sys.documentReady();
  assert.deepEqual(said, ["content", "now complete"]);
});

test("a page that loads again goes on where the one before it stopped", async () => {
  const log: string[] = [];
  let asked = 0;
  const visit = (before?: string) => {
    const now = guest(before, { documentURL: "http://localhost/ui/index.html", navigate: () => asked++, log: (_: string, m: string) => log.push(m) });
    const { g } = now;
    const here = () => `${g.location.pathname}${g.location.search}${g.location.hash} ${JSON.stringify(g.history.state)} ${g.history.length}`;
    for (const type of ["beforeunload", "pagehide", "hashchange", "popstate"]) g.addEventListener(type, () => log.push(`${type} ${here()}`));
    now.doc.addEventListener("visibilitychange", () => log.push(`visibility ${now.doc.visibilityState}`));
    return { ...now, here, type: () => g.performance.getEntriesByType("navigation")[0].type };
  };
  let time = 0;
  const later = (g: any) => { for (time += 1; g.__rt.timers(time);); };
  // (Each of these is what a current browser does with the same page.)
  let { g, doc, here, type } = visit();
  later(g);
  assert.deepEqual([here(), type(), doc.referrer], ["/ui/index.html null 1", "navigate", ""]);
  g.history.replaceState({ a: 1 }, "", "?q=1#h");
  assert.equal(doc.URL, "http://localhost/ui/index.html?q=1#h");
  g.sessionStorage.seat = "3";
  g.addEventListener("pagehide", () => g.sessionStorage.setItem("late", "yes"));
  g.location.reload();
  assert.equal(asked, 1);
  let next = g.__rt.unload();
  assert.deepEqual(log.splice(0), ['beforeunload /ui/index.html?q=1#h {"a":1} 1', 'pagehide /ui/index.html?q=1#h {"a":1} 1', "visibility hidden"]);

  ({ g, doc, here, type } = visit(next));
  assert.deepEqual([here(), type(), doc.referrer], ['/ui/index.html?q=1#h {"a":1} 1', "reload", "http://localhost/ui/index.html?q=1"]);
  assert.deepEqual({ ...g.sessionStorage }, { seat: "3", late: "yes" });
  // Within the page nothing is loaded.
  g.location.hash = "b";
  assert.deepEqual(log.splice(0), ["popstate /ui/index.html?q=1#b null 2"], "at once");
  later(g);
  assert.deepEqual(log.splice(0), ["hashchange /ui/index.html?q=1#b null 2"]);
  g.location.hash = "b";
  later(g);
  assert.deepEqual(log.splice(0), []);
  g.location.href = String(g.location);
  g.location.search = "?q=1";
  later(g);
  assert.deepEqual(log.splice(0), Array(2).fill("popstate /ui/index.html?q=1#b null 2"));
  assert.equal(asked, 1);
  g.location.replace("#c");
  later(g);
  g.history.pushState({ p: 2 }, "", "?q=2");
  g.history.back();
  assert.equal(here(), '/ui/index.html?q=2 {"p":2} 3', "not at once");
  later(g);
  g.history.forward();
  later(g);
  g.history.go(-99);
  later(g);
  assert.deepEqual(log.splice(0), ["popstate /ui/index.html?q=1#c null 2", "hashchange /ui/index.html?q=1#c null 2",
    "popstate /ui/index.html?q=1#c null 3", 'popstate /ui/index.html?q=2 {"p":2} 3']);
  doc.body.innerHTML = '<a id=x href="#"><b>x</b></a><a id=no href="?no"></a><a id=js href="javascript:void 0"></a>';
  doc.querySelector("#x b").click();
  doc.querySelector("#js").click();
  const no = doc.querySelector("#no");
  no.addEventListener("click", (e: any) => e.preventDefault());
  no.click();
  assert.equal(asked, 1);
  log.length = 0;

  // The last to ask has it, and a query is another load of the page.
  g.location.search = "?first";
  g.location.replace("?last=1");
  next = g.__rt.unload();
  log.length = 0;
  ({ g, doc, here, type } = visit(next));
  assert.deepEqual([here(), type()], ["/ui/index.html?last=1 null 3", "navigate"]);
  doc.body.innerHTML = '<a href="?m=1">x</a>';
  doc.querySelector("a").click();
  next = g.__rt.unload();
  ({ g, doc, here, type } = visit(next));
  assert.deepEqual([here(), type()], ["/ui/index.html?m=1 null 4", "navigate"]);
  g.history.back();
  later(g);
  next = g.__rt.unload();
  ({ g, doc, here, type } = visit(next));
  assert.deepEqual([here(), type(), doc.referrer], ["/ui/index.html?last=1 null 4", "back_forward", "http://localhost/ui/index.html?q=2"]);

  // Moves add up, and lead to an entry, not to a place. A page that goes cannot go elsewhere.
  const go = (act: () => void) => {
    act();
    later(g);
    next = g.__rt.unload();
    ({ g, doc, here, type } = visit(next));
    return [g.location.search, g.history.length, type()].join(" ");
  };
  for (const to of ["?b", "?c", "?d"]) go(() => { g.location.href = to; });
  assert.equal(go(() => { g.history.back(); g.history.back(); }), "?b 6 back_forward");
  assert.equal(go(() => { g.history.go(2); g.history.back(); }), "?c 6 back_forward");
  assert.equal(go(() => { g.history.forward(); }), "?d 6 back_forward");
  assert.equal(go(() => { g.history.back(); g.history.forward(); }), "?c 6 back_forward");
  assert.equal(go(() => { g.history.back(); setTimeout(() => {}); later(g); g.history.pushState(1, "", "?p"); }), "?b 6 back_forward");
  assert.equal(go(() => { g.history.forward(); g.history.forward(); }), "?p 6 back_forward");
  assert.equal(go(() => { g.location.href = "?z"; g.history.back(); }), "?z 7 navigate");
  log.length = 0;
  assert.equal(go(() => {
    for (const goes of ["beforeunload", "pagehide"]) g.addEventListener(goes, () => { g.location.href = "?other"; });
    g.location.href = "?y";
  }), "?y 8 navigate");
  assert.equal(log.filter(line => line.startsWith("beforeunload")).length, 1);

  // A state is any value that can be cloned.
  const state = runInContext(`(() => {
    const it = new Map([[1, new Date(5)], ["list", [undefined, null, 10n, NaN, /x/gi, new Set(["ö"])]]]);
    return it.set("me", it).set("view", new Float32Array([1.5, 2]));
  })()`, g);
  go(() => { g.history.replaceState(state, ""); g.location.reload(); });
  const kept = g.history.state, list = kept.get("list");
  assert.ok(kept instanceof runInContext("Map", g) && kept.get("me") === kept);
  assert.equal(kept.get(1).getTime(), 5);
  assert.deepEqual([list.length, list[0], list[1], list[2], list[3], String(list[4]), [...list[5]]], [6, undefined, null, 10n, NaN, "/x/gi", ["ö"]]);
  assert.deepEqual([...kept.get("view")], [1.5, 2]);

  asked = log.length = 0;
  g.location.assign("https://example.com/");
  g.location.assign("credits.html");
  assert.equal(asked, 0);
  assert.match(log.join(), /blocked.*another page/);
  assert.throws(() => { g.location.href = "http://["; }, (e: any) => e.name === "SyntaxError");
  assert.throws(() => g.history.pushState(null, "", "https://example.com/"), (e: any) => e.name === "SecurityError");
});
