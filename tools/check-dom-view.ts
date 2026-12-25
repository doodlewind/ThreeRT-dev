// Types, drags and clicks in the real presentation script (webgpu/entry/hud.ts) of an installed browser, joined to the
// page model as the desktop host joins them. It needs no native build and no visible window.
// Usage: node tools/check-dom-view.ts
import assert from "node:assert/strict";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { chromium, type Route } from "playwright-core";
import { page } from "./three/test/browser/page.ts";

const { doc, sys } = page(`<html><head></head><body>
  <input id=name value=start><input id=chat><input id=volume type=range max=1 step=0.1 value=0.5><label><input id=mute type=checkbox> mute</label>
  <input type=radio name=q value=low checked><input type=radio name=q value=high><textarea>hello</textarea><input id=count type=number value=3>
  <form><input id=field value=before></form><progress></progress><p>-</p></body></html>`);
const script = buildSync({ entryPoints: [join(import.meta.dirname, "../webgpu/entry/hud.ts")], bundle: true, format: "iife", write: false, target: "es2022" }).outputFiles[0].text;
const browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome" });
const view = await browser.newPage();
await view.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><html><head></head><body></body></html>" }));
// (These come after the view has measured what they change.)
const late = (type: string, body: string) => async (route: Route) => { await new Promise((done) => setTimeout(done, 150)); await route.fulfill({ contentType: type, body }); };
await view.route("**/late.css", late("text/css", "#wide { width: 160px }"));
await view.route("**/late.svg", late("image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"/>'));
await view.goto("http://localhost/");
await view.exposeFunction("up", (message: string) => { const event = JSON.parse(message); if (event.type !== "hud-ready") sys.hudEvent(event); });
await view.evaluate(() => { (window as any).ipc = { postMessage: (message: string) => (window as any).up(message) }; });
await view.evaluate(script);

let time = 0, snapshots = 0;
const pause = () => new Promise((done) => setTimeout(done, 20));
/** One flush to the view, and what it answers. */
async function turn(reset = false) {
  await pause();
  const update = sys.hudFlush(time += 100, reset);
  if (update?.body !== undefined) snapshots++;
  if (update) await view.evaluate((message) => (window as any).applyHUD(message), JSON.parse(JSON.stringify(update)));
  await view.evaluate(() => new Promise(requestAnimationFrame));
  await pause();
}
const $ = (selector: string) => doc.querySelector(selector);
const seen = (selector: string, ...names: string[]) => view.$eval(selector, (el: any, names) => names.map((name) => name === "focused" ? document.activeElement === el : el[name]), names);
const heard: string[] = [];
await turn(true);

await view.click("#name");
await view.keyboard.press("End");
await view.keyboard.type("AB");
doc.body.append(doc.createElement("section"));
await view.keyboard.type("C");
await turn();
await view.keyboard.type("D");
await turn();
assert.deepEqual(await seen("#name", "value", "selectionStart", "focused"), ["startABCD", 9, true], "a snapshot keeps what is typed, the caret and the focus");
assert.deepEqual([$("#name").value, $("#name").defaultValue, $("#name").selectionStart], ["startABCD", "start", 9]);

$("#chat").addEventListener("keydown", (e: any) => { if (e.key === "Enter") { $("p").textContent = e.target.value; e.target.value = ""; } });
await view.click("#chat");
await view.keyboard.type("hi all");
await view.keyboard.press("Enter");
await turn();
assert.deepEqual([$("p").textContent, ...await seen("#chat", "value", "focused")], ["hi all", "", true], "a chat line is emptied at Enter");
await view.keyboard.type("again");
await turn();
assert.equal($("#chat").value, "again");

const before = snapshots;
$("#volume").value = 0.8;
$("progress").value = 0.25;
await turn();
assert.deepEqual([...await seen("#volume", "value"), ...await seen("progress", "value"), snapshots], ["0.8", 0.25, before], "a slider and a bar follow without a snapshot");
const box = (await (await view.$("#volume"))!.boundingBox())!, middle = box.y + box.height / 2;
await view.mouse.move(box.x + box.width * 0.8, middle);
await view.mouse.down();
await view.mouse.move(box.x + 4, middle, { steps: 4 });
$("#volume").value = 0.7;
await turn();
assert.deepEqual(await seen("#volume", "value"), ["0"], "a slider stays where it is held");
await view.mouse.up();
$("#volume").value = 0.3;
await turn();
assert.deepEqual(await seen("#volume", "value"), ["0.3"]);

$("#mute").onclick = $("#mute").onchange = (e: any) => heard.push(`${e.type} ${e.target.checked}`);
await view.click("label");
await turn();
assert.deepEqual(heard, ["click true", "change true"], "a box is on when its click is heard");
$("#mute").checked = false;
await view.click("[value=high]");
await turn();
assert.deepEqual([...await seen("#mute", "checked"), $("[value=low]").checked, $("input[name=q]:checked").value], [false, false, "high"]);
$("[value=low]").checked = true;
await turn();
assert.deepEqual([...await seen("[value=low]", "checked"), ...await seen("[value=high]", "checked")], [true, false]);

$("textarea").select();
await turn();
assert.deepEqual(await seen("textarea", "selectionStart", "selectionEnd", "focused"), [0, 5, true], "select() reaches the view");
await view.keyboard.type("x");
$("#name").focus();
$("#name").setSelectionRange(2, 4);
await turn();
assert.deepEqual([$("textarea").value, ...await seen("#name", "selectionStart", "selectionEnd")], ["x", 2, 4]);
await view.keyboard.press("ArrowRight");
await turn();
assert.deepEqual([$("#name").selectionStart, $("#name").selectionEnd], [4, 4], "the page knows where the caret has gone");

Object.assign($("#name"), { maxLength: 10, inputMode: "numeric", placeholder: "p", enterKeyHint: "send", readOnly: true, autocomplete: "off" });
Object.assign($("#count"), { min: 1, inert: true });
await view.fill("#field", "typed");
$("form").reset();
await turn();
assert.deepEqual(await seen("#name", "maxLength", "inputMode", "placeholder", "enterKeyHint", "readOnly", "autocomplete", "value"), [10, "numeric", "p", "send", true, "off", "startABCD"]);
assert.deepEqual([...await seen("#count", "min", "inert"), ...await seen("#field", "value")], ["1", true, "before"]);

const link = doc.createElement("link"), wide = doc.createElement("button"), badge = doc.createElement("a");
Object.assign(link, { rel: "stylesheet", href: "/late.css" });
wide.id = "wide";
badge.style.display = "inline-block";
badge.innerHTML = "<img src=/late.svg>";
doc.head.append(link);
doc.body.append(wide, badge);
await turn();
assert.notEqual(wide.getBoundingClientRect().width, 160);
await new Promise((done) => setTimeout(done, 400));
assert.deepEqual([wide, badge].map((el) => el.getBoundingClientRect().width), [160, 24], "what a sheet or a picture changes when it comes is measured");

const rename = doc.createElement("input");
Object.assign(rename, { id: "rename", value: "New name" });
doc.body.append(rename);
rename.select();
await turn();
assert.deepEqual(await seen("#rename", "selectionStart", "selectionEnd", "focused"), [0, 8, true], "select() in a control that is new");

await view.evaluate(() => document.body.replaceChildren());
await turn(true);
assert.deepEqual([(await seen("#name", "value"))[0], (await seen("#chat", "value"))[0], (await seen("#volume", "value"))[0], (await seen("textarea", "value"))[0]],
  ["startABCD", "again", "0.3", "x"], "a view that starts anew is given everything");
assert.deepEqual([...await seen("#name", "selectionStart"), ...await seen("#rename", "selectionStart", "selectionEnd")], [4, 0, 8]);
await browser.close();
console.log("Controls passed in the real view script");
