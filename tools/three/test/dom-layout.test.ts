// What the page model asks its view, and when. (What the view answers is compared with a browser: tools/check-dom-layout.ts.)
import assert from "node:assert/strict";
import { test } from "node:test";
import { toPage, toView } from "../../../runtime/dom/address.ts";
import { page } from "./browser/page.ts";

/** A page whose view answers `reply` to each question. */
function asking(html: string, reply: (question: any[]) => unknown = ([what, node]) => what === "box" ? [1, 2, 30, 40, 5, 6, 30, 40, 1, 1, 28, 38, 0, 7, 28, 90, -1] : `${what}/${node}`) {
  const sent: any[] = [], state = { opens: 0, silent: false, there: true };
  const model = page(html, {
    hudOpen() { state.opens++; return state.there; },
    hudSend(text: string, turn?: number) {
      const message = JSON.parse(text);
      assert.equal(message.turn, turn);
      sent.push(message);
      if (turn !== undefined && !state.silent) return JSON.stringify(message.ask.map(reply));
    },
  });
  return { ...model, sent, state, questions: () => sent.splice(0).map((message) => message.ask) };
}
const body = (inside: string) => `<!doctype html><html><head></head><body>${inside}</body></html>`;

test("what has changed goes to the view together with the question, and an answer holds until the next change", async () => {
  const { doc, sent, state, run } = asking(body("<div id=a>a</div>"));
  const a = doc.getElementById("a");
  assert.deepEqual([a.offsetWidth, a.offsetLeft, a.clientHeight, a.scrollTop, a.scrollHeight, a.offsetParent], [30, 5, 38, 7, 90, doc.body]);
  assert.equal(JSON.stringify(a.getBoundingClientRect()), '{"x":1,"y":2,"width":30,"height":40,"top":2,"right":31,"bottom":42,"left":1}');
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /id="a"/);
  assert.equal(state.opens, 1);
  // In the same turn, before any observer has run.
  a.textContent = "b";
  assert.equal(a.offsetWidth, 30);
  a.style.left = "1px";
  a.offsetWidth;
  a.style.left = "2px";
  a.offsetWidth;
  a.offsetWidth;
  assert.deepEqual(sent.slice(1).map(({ patches }) => JSON.stringify(patches)), ['[{"id":1,"text":"b"}]', '[{"id":1,"attrs":{"style":"left:1px"}}]', '[{"id":1,"attrs":{"style":"left:2px"}}]']);
  // Later it can have moved by itself.
  await run("Promise.resolve().then(() => {})");
  a.offsetWidth;
  assert.equal(sent.length, 5);
  assert.equal(sent[4].patches, undefined);
});

test("what a script reads every time is asked all at once", async () => {
  const { doc, questions } = asking(body("<i id=a>a</i><i id=b>b</i><i id=c>c</i>"));
  const read = async (...ids: string[]) => { for (const id of ids) doc.getElementById(id).offsetWidth; await new Promise((done) => setTimeout(done)); };
  await read("a", "b", "c");
  assert.deepEqual(questions().map((all) => all.length), [1, 1, 1]);
  await read("b");
  await read("a", "b", "c");
  assert.deepEqual(questions().map((all) => all.map(([, node]: any) => node)), [[2], [1, 2, 3]]);
  // It does not go on asking for what is not read any more.
  await read("a");
  await read("a");
  assert.deepEqual(questions().map((all) => all.length), [3, 1]);
});

test("a page with nothing but its canvas needs no view to know its size", () => {
  const { doc, sent, state, g, run } = asking(body(""));
  const canvas = doc.createElement("canvas");
  doc.body.append(canvas);
  assert.deepEqual([canvas.clientWidth, canvas.clientHeight, doc.body.clientWidth, doc.documentElement.clientHeight], [1280, 720, 1280, 720]);
  assert.equal(doc.elementFromPoint(5, 5), doc.body);
  assert.equal(doc.createElement("div").offsetWidth, 0);
  assert.deepEqual([sent.length, state.opens], [0, 0]);
  g.api.bindWindow(canvas);
  assert.equal(doc.elementFromPoint(5, 5), canvas);
  assert.equal(doc.elementFromPoint(-5, 5), null);
  assert.deepEqual([doc.elementsFromPoint(5, 5).map((el: any) => el.localName).join(), doc.elementsFromPoint(-5, 5).length], ["canvas,body,html", 0]);
  // A walk up from an element ends at the body.
  assert.deepEqual([canvas.offsetParent === doc.body, doc.body.offsetParent, doc.documentElement.offsetParent], [true, null, null]);
  assert.equal(state.opens, 0);
  // Its own size stays that of the window, whatever else there is.
  doc.body.append(doc.createElement("p"));
  assert.equal(canvas.offsetWidth, 1280);
  assert.equal(state.opens, 0);
  // Only the view knows what a style comes to.
  assert.equal(run("getComputedStyle(document.body).color"), "style/-1");
  assert.equal(state.opens, 1);
});

test("a view that does not answer leaves the page with the last size it knew", () => {
  const { doc, state } = asking(body("<div id=a>a</div><div id=b style='width: 50px'>b</div>"));
  const a = doc.getElementById("a"), b = doc.getElementById("b");
  assert.equal(a.offsetWidth, 30);
  state.silent = true;
  a.textContent = "longer";
  assert.equal(a.offsetWidth, 30);
  assert.ok(b.offsetWidth > 0);
  assert.equal(doc.defaultView.getComputedStyle(b).width, "50px");
  const none = asking(body("<div id=a style='width: 50px'>a</div>"));
  none.state.there = false;
  assert.equal(none.doc.getElementById("a").offsetHeight, 720);
  assert.equal(none.sent.length, 0);
});

test("scrolling goes to the view at once, behind what was changed before it", async () => {
  const { doc, sent, sys, g } = asking(body("<div id=a><p>1</p></div>"));
  const a = doc.getElementById("a"), heard: string[] = [];
  a.offsetWidth;
  sent.length = 0;
  a.append(doc.createElement("p"));
  a.scrollTop = 90;
  a.append(doc.createElement("p"));
  a.scrollTo(3, 4);
  a.scrollBy({ top: 5, behavior: "smooth" });
  a.scrollIntoView(false);
  assert.deepEqual(sent.map(({ scroll }) => JSON.stringify(scroll)), ['[1,"scrollTo",{"top":90}]', '[1,"scrollTo",{"left":3,"top":4}]', '[1,"scrollBy",{"top":5,"behavior":"smooth"}]', '[1,"scrollIntoView",false]']);
  assert.deepEqual(sent.map(({ patches }) => patches?.[0].children.length), [2, 3, undefined, undefined]);
  // However often it moved, a frame tells of it once.
  a.addEventListener("scroll", (e: any) => heard.push(`${e.type}/${e.bubbles}`));
  doc.addEventListener("scroll", () => heard.push("document"));
  for (const event of ["scroll", "scroll"]) sys.hudEvent({ type: "scroll", event, node: 1 });
  sys.hudEvent({ type: "scroll", event: "scroll", node: 0 });
  assert.deepEqual(heard, []);
  g.__rt.frame(0);
  assert.deepEqual(heard, ["scroll/false", "document"]);
});

test("the view watches sizes for the page, and is told only what is new", async () => {
  const { doc, sys, g, run, sent } = asking(body("<div id=a>a</div><div id=b>b</div>"));
  const next = async () => { await Promise.resolve(); return JSON.stringify(sys.hudFlush(time += 100, false)?.sizes); };
  let time = 0;
  g.heard = [];
  run("one = new ResizeObserver((list, self) => heard.push([self === one, ...list.map((e) => e.target.id + e.contentRect.width + '/' + e.borderBoxSize[0].inlineSize)].join()))");
  run("one.observe(document.getElementById('a'))");
  assert.equal(await next(), '[[1,"content-box",1]]');
  sys.hudEvent({ type: "sizes", sizes: [[1, [0, 0, 10, 20], [14, 24], [10, 20]], [2, [0, 0, 1, 1], [1, 1], [1, 1]]] });
  sys.hudEvent({ type: "sizes", sizes: [[1, [0, 0, 10, 20], [16, 26], [10, 20]]] });
  assert.deepEqual(Array.from(g.heard), ["true,a10/14"]);
  // Nothing new for it. Then another element, and one that is taken out keeps its number until it is let go.
  doc.getElementById("b").textContent = "c";
  assert.equal(await next(), undefined);
  run("one.observe(document.getElementById('b')); gone = document.getElementById('a'); gone.remove()");
  assert.equal(await next(), '[[1,"content-box",1],[2,"content-box",2]]');
  sys.hudEvent({ type: "sizes", sizes: [[1, [0, 0, 0, 0], [0, 0], [0, 0]]] });
  assert.deepEqual(Array.from(g.heard).slice(1), ["true,a0/0"]);
  run("one.unobserve(gone)");
  assert.equal(await next(), '[[2,"content-box",2]]');
  run("one.disconnect()");
  assert.equal(await next(), '[]');
  assert.equal(sent.length, 0);
});

test("the place of the pointer in an element is only looked for when the page reads it", () => {
  const { doc, sys, sent } = asking(body("<div id=a>a</div>"));
  sys.hudFlush(100, true);
  const a = doc.getElementById("a"), heard: number[] = [];
  let read = false;
  a.addEventListener("pointermove", (e: any) => { if (read) heard.push(e.offsetX, e.offsetY); });
  sys.hudFlush(200, false);
  const move = () => sys.hudEvent({ type: "pointer", event: "pointermove", node: Number(a.getAttribute("data-trt-u")), init: { clientX: 11, clientY: 22, pointerType: "mouse" } });
  move();
  assert.equal(sent.length, 0);
  read = true;
  move();
  // (From inside the border.)
  assert.deepEqual(heard, [9, 19]);
});

test("what names a file of the game is changed on its way between the page and its view", (t) => {
  Object.assign(globalThis, { document: { baseURI: "own://localhost/play/index.html" } });
  t.after(() => { delete (globalThis as any).document; });
  for (const [page, view] of [["http://localhost/a.png", "/a.png"], ["http://localhost/a.png 1x, http://localhost/b.png 2x", "/a.png 1x, /b.png 2x"], ["b { background: url(http://localhost/a.png), url( 'http://localhost/b.png') }", "b { background: url(/a.png), url( '/b.png') }"],
    ["@import \"http://localhost/a.css\"", "@import \"/a.css\""], ["http://localhost:8080/a.png", "http://localhost:8080/a.png"], ["https://example.com/?from=http://localhost/", "https://example.com/?from=http://localhost/"], ["a.png", "a.png"]])
    assert.equal(toView(page), view);
  assert.equal(toPage('url("own://localhost/a.png"), url("https://example.com/b.png")'), 'url("http://localhost/a.png"), url("https://example.com/b.png")');
  assert.equal(toPage("red"), "red");
});
