import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

const bundle = buildSync({
  stdin: { contents: ["export {installDocument} from './runtime/dom/document.ts';", "export * from './runtime/js/core/events.ts';"].join("\n"), resolveDir: fileURLToPath(new URL("../../", import.meta.url)) },
  platform: "browser", bundle: true, format: "iife", write: false, globalName: "api",
}).outputFiles[0].text;

/** A page whose renderer made no canvas: it draws on the window's, which is no node of the document. */
function page(body = "") {
  const host: any = { atob, btoa, __native: { sys: { now: () => performance.now() } }, performance, innerWidth: 300, innerHeight: 200, addEventListener() {}, dispatchEvent: () => true, _fire: () => true, navigator: {}, location: { href: "https://example.test/" } };
  runInNewContext(bundle + ";Object.assign(globalThis,api);globalThis.__threertGpuCanvas=Object.defineProperties(new api.EventTarget(),Object.getOwnPropertyDescriptors({_ctx:{},get ownerDocument(){return globalThis.document},getBoundingClientRect:()=>({left:0,top:0,width:300,height:200})}));", host);
  const messages: any[] = [], dom = host.installDocument(`<html><body>${body}</body></html>`, { post: (m: any) => messages.push(m), surfaces: { contextFactories: new Map() } });
  return { dom, doc: dom.doc, canvas: host.__threertGpuCanvas, messages };
}

test("append and prepend put the window's canvas into the page, not its name", () => {
  for (const how of ["append", "prepend", "appendChild"]) {
    const { dom, doc, canvas, messages } = page("<p>one</p>");
    doc.body[how](canvas);
    if (how !== "appendChild") doc.body.append(" two");
    dom.flush(1e6);
    assert.equal(canvas.parentNode, doc.body);
    assert.match(messages[0].body, how === "appendChild" ? /^<p[^>]*>one<\/p>$/ : /^<p[^>]*>one<\/p> two$/);
  }
});

test("the window's canvas answers what a page asks the target of a press", () => {
  const { dom, doc, canvas, messages } = page('<div id="app" class="game"><p class="ui">one</p></div>');
  canvas.setAttribute("data-a", "1"); // before it is in the page
  doc.getElementById("app").append(canvas);
  canvas.id = "view"; canvas.className = "big"; canvas.classList.add("dark");
  let target: any;
  doc.addEventListener("pointerdown", (e: any) => { target = e.target; });
  dom.input({ type: "touch", phase: "down", id: 0, x: 20, y: 30, pointerType: "mouse" });
  assert.equal(target, canvas);
  assert.deepEqual([target.tagName, target.nodeName, target.localName], ["CANVAS", "CANVAS", "canvas"]);
  assert.equal(target.closest(".ui"), null);
  assert.equal(target.closest("canvas"), canvas);
  assert.equal(target.closest("#app"), doc.getElementById("app"));
  assert.equal(target.matches("#app > canvas#view.big.dark[data-a='1']"), true);
  assert.equal(target.matches("button, a, input"), false);
  assert.equal(target.parentElement, doc.getElementById("app"));
  assert.ok(doc.body.contains(target) && target.contains(target) && !target.contains(doc.body));
  assert.deepEqual([target.className, target.classList.contains("big"), target.dataset.a, target.hasAttribute("id"), target.getAttribute("nothing")], ["big dark", true, "1", true, null]);
  assert.deepEqual([target.children.length, target.querySelector("*"), target.textContent], [0, null, ""]);
  assert.equal(doc.elementFromPoint(20, 30), canvas);
  // It stays outside of what is drawn as HTML.
  dom.flush(1e6);
  assert.ok(messages.every(m => !/canvas/.test(m.body ?? "")));
  assert.equal(doc.querySelectorAll("canvas").length, 0);
});

test("a press reaches the window's canvas once it is in the page, and goes on to its parents", () => {
  const { dom, doc, canvas } = page(), got: string[] = [];
  const press = () => { for (const phase of ["down", "up"]) dom.input({ type: "touch", phase, id: 0, x: 20, y: 30, pointerType: "mouse" }); };
  canvas.addEventListener("click", (e: any) => got.push("canvas " + e.clientX));
  doc.body.addEventListener("click", () => got.push("body"));
  doc.addEventListener("click", () => got.push("document"));
  press();
  assert.deepEqual(got.splice(0), ["body", "document"]);
  doc.body.append(canvas);
  press();
  assert.deepEqual(got.splice(0), ["canvas 20", "body", "document"]);
  assert.equal(dom.primary(), canvas);
});
