// Types, drags and clicks in the real presentation script (tools/three/test/browser/view.ts).
// Usage: node tools/check-dom-view.ts
import assert from "node:assert/strict";
import type { Route } from "playwright-core";
import { joined, launch } from "./three/test/browser/view.ts";

// (These come after the view has measured what they change.)
const late = (type: string, body: string) => async (route: Route) => { await new Promise((done) => setTimeout(done, 150)); await route.fulfill({ contentType: type, body }); };
const browser = await launch();
const { doc, view, turn, snapshots } = await joined(browser, `<html><head></head><body>
  <input id=name value=start><input id=chat><input id=volume type=range max=1 step=0.1 value=0.5><label><input id=mute type=checkbox> mute</label>
  <input type=radio name=q value=low checked><input type=radio name=q value=high><textarea>hello</textarea><input id=count type=number value=3>
  <form><input id=field value=before></form><progress></progress><p>-</p></body></html>`, async (view) => {
  await view.route("**/late.css", late("text/css", "#wide { width: 160px }"));
  await view.route("**/late.svg", late("image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"/>'));
});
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

const before = snapshots();
$("#volume").value = 0.8;
$("progress").value = 0.25;
await turn();
assert.deepEqual([...await seen("#volume", "value"), ...await seen("progress", "value"), snapshots()], ["0.8", 0.25, before], "a slider and a bar follow without a snapshot");
const box = (await (await view.$("#volume"))!.boundingBox())!, middle = box.y + box.height / 2;
await view.mouse.move(box.x + box.width * 0.8, middle);
await view.mouse.down();
await view.mouse.move(box.x + 4, middle, { steps: 4 });
$("#volume").value = 0.7;
await turn();
assert.deepEqual(await seen("#volume", "value"), ["0"], "a slider stays where it is held");
await view.mouse.up();
await turn();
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

const [folded, inside] = [doc.createElement("style"), doc.createElement("dialog")];
folded.textContent = ".folded { display: none }";
inside.innerHTML = '<button id=one class=folded>1</button><button id=two>2</button>';
const active = () => doc.activeElement.id || doc.activeElement.localName;
doc.head.append(folded);
doc.body.append(inside);
await turn();
$("#one").focus();
assert.equal(active(), "one");
await turn();
assert.equal(active(), "field", "what its styles hide does not take the focus");
inside.showModal();
await turn();
assert.equal(active(), "two", "the first that can be seen has the focus in a dialog");
inside.close();
await turn();
await view.click("#chat");
$("#name").focus();
assert.equal(active(), "name");
await turn();
assert.deepEqual([active(), ...await seen("#name", "focused")], ["name", true], "what the page asks for is not undone by what the view said before");

const rename = doc.createElement("input");
Object.assign(rename, { id: "rename", value: "New name" });
doc.body.append(rename);
rename.select();
await turn();
assert.deepEqual(await seen("#rename", "selectionStart", "selectionEnd", "focused"), [0, 8, true], "select() in a control that is new");

// Only what the page moves is moved in the view, and only what is new is made there.
const row = doc.createElement("div");
row.innerHTML = [1, 2, 3, 4, 5].map((n) => `<div id=w${n}><input id=in${n}></div>`).join("");
doc.body.append(row);
await turn();
await view.evaluate(() => {
  const all = document.querySelector("#w1")!.parentElement!;
  for (const one of Array.from(all.children) as any[]) one.first = true;
  (window as any).moved = [];
  new MutationObserver((list) => { for (const { addedNodes } of list) (window as any).moved.push(...Array.from(addedNodes, (node: any) => node.id)); }).observe(all, { childList: true });
});
const order = () => view.evaluate(() => {
  const all = Array.from(document.querySelector("#w2")!.parentElement!.children) as any[];
  return [all.map((one) => one.id + (one.first ? "" : " new")).join(), (window as any).moved.splice(0).join()];
});
$("#in3").focus();
await turn();
for (const [what, change, expected] of [
  ["the first goes to the end", () => row.append($("#w1")), ["w2,w3,w4,w5,w1", "w1"]],
  ["the last goes to the front", () => row.prepend($("#w1")), ["w1,w2,w3,w4,w5", "w1"]],
  ["one is new and one goes", () => { $("#w2").before(Object.assign(doc.createElement("div"), { id: "n" })); $("#w4").remove(); }, ["w1,n new,w2,w3,w5", "n"]],
  ["two change places", () => { $("#w1").before($("#w5")); row.append($("#w1")); }, ["w5,n new,w2,w3,w1", "w5,w1"]],
] as [string, () => void, string[]][]) {
  change();
  await turn();
  assert.deepEqual(await order(), expected, what);
  assert.deepEqual(await seen("#in3", "focused"), [true], what);
}
row.remove();
await turn();

await view.evaluate(() => document.body.replaceChildren());
await turn(true);
assert.deepEqual([(await seen("#name", "value"))[0], (await seen("#chat", "value"))[0], (await seen("#volume", "value"))[0], (await seen("textarea", "value"))[0]],
  ["startABCD", "again", "0.3", "x"], "a view that starts anew is given everything");
assert.deepEqual([...await seen("#name", "selectionStart"), ...await seen("#rename", "selectionStart", "selectionEnd")], [4, 0, 8]);
await browser.close();
console.log("Controls passed in the real view script");
