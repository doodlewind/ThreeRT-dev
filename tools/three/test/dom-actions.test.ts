// What clicks and keys do to forms, details and dialogs (runtime/dom/actions.ts, controls.ts), and what the view is told.
// tools/check-dom-actions.ts compares the same with an installed browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { page, phone } from "./browser/page.ts";

const TYPES = ["click", "submit", "reset", "change", "input", "toggle", "beforetoggle", "cancel", "close", "focus", "blur"];
function open(body: string) {
  const { doc, g, sys } = page(`<html><head></head><body>${body}</body></html>`), heard: string[] = [];
  const $ = (id: string) => doc.getElementById(id);
  for (const el of doc.querySelectorAll("[id]")) for (const type of TYPES) el.addEventListener(type, (e: any) => { if (e.target === el) heard.push(`${el.id} ${type}`); });
  const node = (id: string) => ({ target: Number($(id).getAttribute("data-trt-id")), node: Number($(id).getAttribute("data-trt-u")) });
  let time = 0;
  const flush = async () => { await Promise.resolve(); return sys.hudFlush(time += 100, false); };
  return {
    $, doc, g, flush,
    start: async () => { await Promise.resolve(); return sys.hudFlush(time += 100, true); },
    told: () => { while (g.__rt.timers(0)); return heard.splice(0); },
    click: (id: string) => sys.hudEvent({ type: "pointer", event: "click", ...node(id), init: {} }),
    key(key: string, init = {}) { for (const event of ["keydown", "keyup"]) sys.hudEvent({ type: "key", event, trusted: true, target: 0, node: 0, init: { key, code: key, ...init } }); },
    form: (id: string, event: string, value: string) => sys.hudEvent({ type: "form", event, ...node(id), value }),
  };
}

test("a modal dialog has the focus and the view's top layer until Escape or its page closes it", async () => {
  const { $, flush, start, told, key } = open("<button id=game>x</button><dialog id=d><input id=name></dialog><dialog id=e><p>text</p></dialog>");
  $("game").focus();
  await start();
  told();
  $("d").showModal();
  const ids = ["d", "e", "name"].map((id) => Number($(id).getAttribute("data-trt-id")));
  let update = await flush();
  assert.deepEqual([[...update.modals], update.focus, $("d").matches(":modal")], [[ids[0]], ids[2], true]);
  assert.deepEqual(told(), ["d beforetoggle", "game blur", "name focus", "d toggle"]);
  $("game").focus();
  assert.equal($("name").matches(":focus"), true, "nothing beside it takes the focus");
  $("e").showModal();
  assert.deepEqual([...(await flush()).modals], [ids[0], ids[1]]);
  told();
  key("Escape", { isComposing: true });
  key("Escape");
  assert.deepEqual([$("d").open, $("e").open], [true, false], "Escape is for the one on top");
  assert.deepEqual(told(), ["e cancel", "e beforetoggle", "e blur", "name focus", "e close", "e toggle"]);
  $("d").oncancel = (e: Event) => e.preventDefault();
  key("Escape");
  assert.equal($("d").open, true);
  $("d").close(7);
  update = await flush();
  assert.deepEqual([[...update.modals], update.focus, $("d").returnValue], [[], Number($("game").getAttribute("data-trt-id")), "7"]);
});

test("Enter and the button of a form send it, once and with what was typed", async () => {
  const { $, start, told, key, form, click } = open("<form id=f><input id=i><input id=j><button id=b type=button>b</button><button id=go>go</button></form>");
  const sent: unknown[] = [];
  $("f").addEventListener("submit", (e: any) => { e.preventDefault(); sent.push([e.submitter?.id, $("i").value]); });
  $("i").focus();
  await start();
  told();
  form("i", "input", "hello");
  key("Enter", { keyCode: 229 });
  assert.deepEqual(told(), ["i input"], "Enter that ends a composition is not for the form");
  key("Enter");
  assert.deepEqual(told(), ["i change", "go click", "f submit"]);
  // The view hears of the same change when the focus goes.
  form("i", "change", "hello");
  assert.deepEqual(told(), []);
  click("b");
  click("go");
  assert.deepEqual(told(), ["b click", "go click", "f submit"]);
  $("i").addEventListener("keydown", (e: Event) => e.preventDefault());
  key("Enter");
  assert.deepEqual(told(), []);
  assert.deepEqual(sent, [["go", "hello"], ["go", "hello"]]);
});

test("a chat line that is emptied at Enter tells no change", async () => {
  const { $, start, told, key, form } = open("<input id=i>");
  $("i").addEventListener("keydown", (e: any) => { if (e.key === "Enter") e.target.value = ""; });
  $("i").focus();
  await start();
  told();
  form("i", "input", "hi");
  key("Enter");
  $("i").blur();
  assert.deepEqual(told(), ["i input", "i blur"]);
});

test("details open at a click on their summary and tell it once a turn", async () => {
  const { $, flush, start, told, click } = open("<details id=t><summary id=s>s <b id=b>b</b><input id=c type=checkbox></summary>text</details>");
  await start();
  click("b");
  assert.equal($("t").open, true);
  assert.deepEqual({ ...(await flush()).patches[0].attrs }, { open: "" });
  assert.deepEqual(told(), ["b click", "t toggle"]);
  click("c");
  assert.equal($("t").open, true, "a control in it is not the summary");
  $("t").open = false;
  $("t").open = true;
  $("t").open = false;
  assert.deepEqual(told(), ["c click", "t toggle"]);
});

test("the space bar presses the button that has the focus, unless the game has the key", async () => {
  const { $, start, told, key } = open("<button id=play>Play</button>");
  $("play").focus();
  await start();
  told();
  key(" ");
  assert.deepEqual(told(), ["play click"]);
  $("play").addEventListener("keydown", (e: Event) => e.preventDefault());
  key(" ");
  assert.deepEqual(told(), []);
});

test("on a phone a point lands in the shadow tree of a dialog, and a blur listener can move the focus", () => {
  const { doc, flush, receive } = phone("<html><body><dialog id=d><div id=host></div></dialog><button id=a>a</button><button id=b>b</button><button id=c>c</button></body></html>");
  const root = doc.getElementById("host").attachShadow({ mode: "open" });
  root.innerHTML = "<button id=in>in</button>";
  doc.getElementById("d").showModal();
  flush(100);
  const inside = root.querySelector("button");
  receive({ type: "layout", boxes: [[Number(inside.getAttribute("data-trt-id")), 10, 10, 50, 20]], covered: [] });
  assert.equal(doc.elementFromPoint(20, 20).id, "in");
  doc.getElementById("d").close();
  doc.getElementById("a").addEventListener("blur", () => doc.getElementById("c").focus());
  doc.getElementById("a").focus();
  doc.getElementById("b").focus();
  assert.equal(doc.activeElement.id, "c");
});

test("on a phone the body takes the focus only with a tabindex, and gives it on", () => {
  const { doc } = phone("<html><body><input id=a><input id=b></body></html>");
  const heard: string[] = [];
  for (const type of ["focus", "blur"]) for (const el of [doc.body, ...doc.querySelectorAll("input")]) el.addEventListener(type, () => heard.push(`${el.id || "body"}:${type}`));
  doc.getElementById("a").focus();
  doc.body.focus();
  assert.equal(doc.activeElement.id, "a");
  doc.body.tabIndex = 0;
  doc.body.focus();
  assert.equal(doc.activeElement.localName, "body");
  doc.getElementById("b").focus();
  assert.equal(doc.activeElement.id, "b");
  assert.deepEqual(heard, ["a:focus", "a:blur", "body:focus", "body:blur", "b:focus"]);
});

test("a tap on a phone does what a click does, and one in a dialog is not beside it", async () => {
  const { doc, g, flush, receive } = phone("<html><body><form id=f><button id=go>go</button></form><dialog id=d><p id=p>text</p></dialog></body></html>");
  const heard: string[] = [], tap = (id: string) => { for (const phase of ["down", "up"]) receive({ type: "touch", phase, id: 1, x: 5, y: 5, target: Number(doc.getElementById(id).getAttribute("data-trt-id")) }); };
  doc.getElementById("f").addEventListener("submit", (e: any) => { e.preventDefault(); heard.push(`submit ${e.submitter.id}`); });
  doc.getElementById("d").addEventListener("click", (e: any) => heard.push(`click ${e.target.id}`));
  flush(100);
  tap("go");
  doc.getElementById("d").showModal();
  await Promise.resolve();
  const [update] = flush(200);
  tap("p");
  assert.deepEqual([heard, update.modals], [["submit go", "click p"], [Number(doc.getElementById("d").getAttribute("data-trt-id"))]]);
  assert.equal(g.document.elementFromPoint(900, 500), doc.getElementById("d"), "nothing under a modal dialog is hit");
  doc.getElementById("d").close();
  doc.getElementById("go").focus();
  const enter = () => g.__domBridge.keyed({ type: "keydown", key: "Enter", isTrusted: true }), id = Number(doc.getElementById("go").getAttribute("data-trt-id"));
  enter();
  receive({ type: "layout", boxes: [[id, 0, 0, 0, 0]], covered: [] });
  enter();
  assert.deepEqual(heard, ["submit go", "click p", "submit go"], "a button that its styles hide is not pressed");
});
