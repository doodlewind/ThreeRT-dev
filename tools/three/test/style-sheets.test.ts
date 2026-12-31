// A page's style sheets as its scripts see them (runtime/dom/sheets.ts, css-rules.ts), what the HUD's view is told of
// them, `CSS.supports`, and what the document says of its elements (reflect.ts).
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

const root = join(import.meta.dirname, "../../..");
const bundle = (entry: string) => buildSync({
  entryPoints: [join(root, entry)], bundle: true, format: "iife", globalName: "api", platform: "browser", write: false, target: "es2022", minify: true,
}).outputFiles[0].text;
const runtime = bundle("webgpu/js/index.ts"), platform = bundle("webgpu/entry/platform.ts");

/** The desktop's page. `html` is the page, `files` the package's. */
function page(html: string, files: Record<string, string> = {}, more: object = {}) {
  const sys: any = {
    now: () => 0, log() {}, wakeAt() {}, requestFrame() {}, html,
    files: Object.fromEntries(Object.keys(files).map((name) => [name, [name, "text/css"]])),
    readAsset: (id: string) => new TextEncoder().encode(files[id]),
  };
  const gpu = { windowInfo: () => [1600, 1200], windowCanvas: () => 1, canvasResize() {}, canvasCreate: () => 2 };
  const g: any = { __boot: { url: "http://localhost/", width: 800, height: 600, dpr: 2 }, __native: { sys, gpu }, ...more };
  runInNewContext(runtime, g);
  runInNewContext(platform, g);
  let time = 0;
  /** What the view is sent. (Changes are gathered in a microtask.) */
  const sent = async () => { await Promise.resolve(); return sys.hudFlush(time += 100, false); };
  return { g, doc: g.document, sent };
}
const shell = (head: string, body = "<p>x</p>") => `<html><head>${head}</head><body>${body}</body></html>`;
const plain = (o: unknown) => JSON.parse(JSON.stringify(o));

test("document.styleSheets has the sheets of the page as it is now, and their rules", () => {
  const { g, doc } = page(shell(`<link rel="stylesheet" href="css/a.css"><style media="print" title="T">.b { letter-spacing: .3em } @media (min-width:300px){.c>i{COLOR:red!important}}</style>
    <link rel="stylesheet" href="https://other.example/x.css"><link rel="icon" href="i.png">`), { "/css/a.css": "@charset 'x'; @import url(more.css); .a{top:0}" }, { fetch: undefined });
  const sheets = doc.styleSheets;
  assert.equal(sheets, doc.styleSheets);
  assert.equal(sheets.length, 2);
  const [linked, own] = sheets;
  assert.deepEqual([linked.href, linked.ownerNode.localName, linked.cssRules.length, linked.cssRules[0].href], ["http://localhost/css/a.css", "link", 2, "more.css"]);
  assert.deepEqual([own.href, own.title, own.media.mediaText, own.type, own.disabled], [null, "T", "print", "text/css", false]);
  assert.equal(own, doc.querySelector("style").sheet);
  assert.equal(own.cssRules, own.cssRules);
  const [b, media] = own.cssRules, [c] = media.cssRules;
  assert.ok(b instanceof g.CSSStyleRule && media instanceof g.CSSMediaRule && media.constructor.name === "CSSMediaRule");
  assert.deepEqual([b.type, media.type, g.CSSRule.MEDIA_RULE], [1, 4, 4]);
  assert.deepEqual([b.style.letterSpacing, b.style["letter-spacing"], b.style.getPropertyValue("Letter-Spacing"), b.style.color, b.style[0]], ["0.3em", "0.3em", "0.3em", "", "letter-spacing"]);
  assert.deepEqual([media.conditionText, media.media.length, c.selectorText, c.style.color, c.style.getPropertyPriority("color")], ["(min-width: 300px)", 1, ".c > i", "red", "important"]);
  assert.deepEqual([c.parentRule === media, c.parentStyleSheet === own, media.parentRule], [true, true, null]);
  assert.equal(media.cssText, "@media (min-width: 300px) {\n  .c > i { color: red !important; }\n}");

  // Another text is another sheet, and one outside the page is none.
  const style = doc.createElement("style");
  style.textContent = ".d{top:0}";
  assert.equal(style.sheet, null);
  doc.body.append(style);
  assert.deepEqual([sheets.length, sheets[2] === style.sheet, sheets.item(2).cssRules[0].selectorText, sheets.item(3)], [3, true, ".d", null]);
  const before = style.sheet;
  style.append(".e{top:0}");
  assert.deepEqual([style.sheet === before, before.ownerNode, style.sheet.cssRules.length], [false, null, 2]);
  style.remove();
  assert.equal(sheets.length, 2);
  assert.deepEqual([Array.from(sheets).length, [].slice.call(sheets).length, Object.keys(sheets), 1 in sheets, 2 in sheets], [2, 2, ["0", "1"], true, false]);
  doc.querySelector("link").disabled = true;
  assert.equal(sheets.length, 1);
});

test("rules are read as CSS Syntax says, whatever is in them", () => {
  const { g, doc } = page(shell("<style></style>"));
  const read = (css: string) => { doc.querySelector("style").textContent = css; return Array.from(doc.styleSheets[0].cssRules, (r: any) => r.cssText.replace(/\s+/g, " ")); };
  assert.deepEqual(read(".a{color:red;&:hover{top:0}.b &{top:1px}span{top:2px}@media print{left:0}--v:{a:b};right:0}"),
    [".a { color: red; --v: {a:b}; right: 0; &:hover { top: 0; } .b & { top: 1px; } span { top: 2px; } @media print { left: 0; } }"]);
  assert.deepEqual(read(`/* } */ a{content:"}";background:url(data:image/png;base64,A;B)} <!-- b{*zoom:1;top:0;;left:} -->`),
    [`a { content: "}"; background: url(data:image/png;base64,A;B); }`, "b { top: 0; }"]);
  assert.deepEqual(read("@layer x,y;@layer z{a{top:0}}@container c (width>=3px){b{top:0}}@supports (display:grid) and selector(a:hover){i{top:0}}"),
    ["@layer x, y;", "@layer z { a { top: 0; } }", "@container c (width >= 3px) { b { top: 0; } }", "@supports (display: grid) and selector(a:hover) { i { top: 0; } }"]);
  assert.deepEqual(read("@keyframes k{from,50%{top:0}to{top:1px}}@font-face{font-family:F;src:url(f)}@property --p{syntax:'<length>';inherits:true;initial-value:0px}"),
    ["@keyframes k { 0%, 50% { top: 0; } 100% { top: 1px; } }", "@font-face { font-family: F; src: url(f); }", "@property --p { syntax: '<length>'; inherits: true; initial-value: 0px; }"]);
  // A stray semicolon takes the next rule with it. What is not closed ends with the text.
  assert.deepEqual(read(".a{top:0};.b{top:0}.c{left:0"), [".a { top: 0; }", ".c { left: 0; }"]);
  const [keys] = (read("@keyframes k{0%{top:0}}"), doc.styleSheets[0].cssRules);
  keys.appendRule("to{top:5px}");
  assert.deepEqual([keys.name, keys.length, keys.findRule("100%").style.top], ["k", 2, "5px"]);
  keys.appendRule("from, 50%{top:6px}");
  assert.deepEqual([" 0%,50% ", "from, 50%", "50%"].map((key) => keys.findRule(key)?.style.top), ["6px", "6px", undefined]);
  keys.deleteRule("from, 50%");
  keys.deleteRule("from");
  assert.equal(keys.cssText.replace(/\s+/g, " "), "@keyframes k { 100% { top: 5px; } }");
  assert.ok(keys instanceof g.CSSKeyframesRule);
});

test("what a script does to a sheet reaches the view, and the rest of it stays word for word", async () => {
  const css = ".a{display:-webkit-box;display:flex}@view-transition{navigation:auto}.b{color:red}";
  const { doc, g, sent } = page(shell(`<style id="s">${css}</style>`));
  assert.equal((await sent()).head, `<style id="s">${css}</style>`);
  const { sheet } = doc.querySelector("style");
  assert.equal(await sent(), undefined, "reading changes nothing");
  assert.equal(sheet.insertRule(".c{top:0", sheet.cssRules.length), 3);
  assert.equal((await sent()).head, `<style id="s">.a{display:-webkit-box;display:flex}\n@view-transition{navigation:auto}\n.b{color:red}\n.c{top:0}</style>`);
  sheet.cssRules[2].style.setProperty("--x", "1px");
  sheet.cssRules[2].style.color = "";
  sheet.cssRules[0].selectorText = ".z";
  sheet.deleteRule(3);
  assert.equal((await sent()).head, `<style id="s">.z { display: -webkit-box; display: flex; }\n@view-transition{navigation:auto}\n.b { --x: 1px; }</style>`);
  assert.equal(doc.querySelector("style").textContent, css, "the page's own markup is as it was");
  assert.equal(doc.querySelector("style").outerHTML, `<style id="s">${css}</style>`);
  sheet.disabled = true;
  assert.match((await sent()).head, /^<style[^>]* media="not all"/);
  sheet.disabled = false;
  sheet.media.mediaText = "(min-width: 1px)";
  assert.match((await sent()).head, /^<style[^>]* media="\(min-width: 1px\)"/);
  doc.querySelector("style").textContent = ".new{}";
  assert.equal((await sent()).head, `<style id="s">.new{}</style>`);

  for (const [call, name] of [[() => sheet.insertRule("", 0), "SyntaxError"], [() => sheet.insertRule("a{} b{}"), "SyntaxError"],
    [() => sheet.insertRule("a{}", 9), "IndexSizeError"], [() => sheet.deleteRule(9), "IndexSizeError"]] as const) {
    assert.throws(call, (e: any) => e instanceof g.DOMException && e.name === name);
  }
  // A custom property is no property of the object, and keeps its capitals.
  const { style } = sheet.cssRules[0];
  style.setProperty("--MyVar", "1");
  style["--MyVar"] = style["--Mine"] = 5;
  assert.deepEqual([style["--MyVar"], style["--Mine"], style["--none"], style.getPropertyValue("--MyVar"), /--.*/.exec(style.cssText)![0]], [5, 5, undefined, "1", "--MyVar: 1;"]);
  // A value that would be more than one is none.
  sheet.cssRules[0].style.setProperty("top", "0;left:0");
  sheet.cssRules[0].style.setProperty("top", "0}b{left:0");
  assert.equal(sheet.cssRules[0].style.top, "");
});

test("sheets inside the body, in shadow trees and behind links are told of as well", async () => {
  const { doc, sent } = page(shell(`<link rel="stylesheet" href="css/a.css" id="l">`, `<div><style>.a{top:0}</style></div><i></i>`),
    { "/css/a.css": `@font-face{font-family:F;src:url(../f.woff2)}.a{background:url("img/a.png")}.b{background:url(data:x) url(#y) url(https://other.example/z.png)}` });
  const shadow = doc.querySelector("i").attachShadow({ mode: "open" });
  shadow.innerHTML = "<style>.s{top:0}</style>";
  assert.match((await sent()).head, /<link rel="stylesheet" href="css\/a.css" id="l">/);
  doc.querySelector("div style").sheet.insertRule(".in{}");
  shadow.querySelector("style").sheet.insertRule(`.s{content:"</style>"}`);
  doc.styleSheets[0].insertRule("@keyframes k{}", 2);
  const { head, patches: [inside, hidden] } = await sent();
  assert.deepEqual([...inside.children], ["<style>.in{}\n.a{top:0}</style>"]);
  assert.equal(hidden.children[0], `<style>.s{content:"<\\/style>"}\n.s{top:0}</style>`);
  assert.equal(head, `<style id="l">@font-face{font-family:F;src:url("/f.woff2")}\n.a{background:url("/css/img/a.png")}\n@keyframes k{}\n.b{background:url("data:x") url("#y") url("https://other.example/z.png")}</style>`);
});

test("a linked sheet that has to be fetched is there once it has come", async () => {
  const asked: string[] = [];
  const fetch = async (url: string) => {
    asked.push(url);
    return { ok: !url.includes("missing"), text: async () => ".far{top:0}" };
  };
  const { g, doc } = page(shell(""));
  g.fetch = fetch;
  const add = (href: string) => {
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    const outcome = new Promise((done) => { for (const type of ["load", "error"]) link.addEventListener(type, () => done(type)); });
    doc.head.append(link);
    return { link, outcome };
  };
  const near = add("near.css"), missing = add("missing.css"), other = add("https://other.example/x.css"), gone = add("https://other.example/missing.css");
  assert.deepEqual([near.link.sheet, doc.styleSheets.length], [null, 0]);
  assert.deepEqual(await Promise.all([near, missing, other, gone].map((l) => l.outcome)), ["load", "error", "load", "error"]);
  assert.equal(near.link.sheet.cssRules[0].selectorText, ".far");
  assert.throws(() => other.link.sheet.cssRules, { name: "SecurityError" });
  // One that is missing is asked for once, however often a script looks, and again by the next link to it.
  const all = ["http://localhost/near.css", "http://localhost/missing.css", "https://other.example/x.css", "https://other.example/missing.css"];
  for (let i = 0; i < 3; i++) assert.deepEqual([missing.link.sheet.cssRules.length, doc.styleSheets.length], [0, 4]);
  assert.deepEqual(asked, all);
  assert.equal(await add("missing.css").outcome, "error");
  assert.deepEqual(asked, [...all, "http://localhost/missing.css"]);
  // Where nothing can be learnt of a file, the view may still have it.
  g.fetch = async () => { throw new TypeError("no"); };
  assert.equal(await add("https://other.example/y.css").outcome, "load");
  assert.equal(await add("near2.css").outcome, "error");
  g.fetch = fetch;
  // (A sheet within its own address is the page's.)
  const within = add("data:text/css,.far{top:0}");
  assert.equal(await within.outcome, "load");
  assert.equal(within.link.sheet.cssRules.length, 1);
});

test("an image that a script has made is in every style that names it, in a new view and in one that has the page", async () => {
  const { g, doc, sent } = page(shell("", "<p>x</p><style></style>"));
  g.__native.sys.randomBytes = (bytes: unknown) => bytes;
  const url = g.URL.createObjectURL(new g.Blob(["hi"], { type: "image/png" })), image = "--icon:url(data:image/png;base64,aGk=)";
  const elements = [doc.documentElement, doc.body, doc.querySelector("p")];
  for (const el of elements) el.setAttribute("style", `--icon:url(${url})`);
  doc.querySelector("style").sheet.insertRule(`p { --icon: url(${url}) }`);
  // (The view cannot read the address. It is told of the image as soon as that has been read.)
  await sent();
  await new Promise((done) => setTimeout(done));
  const sheet = "<style>p { --icon: url(data:image/png;base64,aGk=) }</style>";
  assert.deepEqual(plain((await sent()).patches), [
    { id: -2, attrs: { style: image } }, { id: -1, attrs: { style: image }, children: [1, sheet] }, { id: 1, attrs: { style: image } },
  ]);
  const { htmlStyle, style, body } = g.__native.sys.hudFlush(1e4, true);
  assert.deepEqual([htmlStyle, style, body], [image, image, `<p data-trt-u="1" style="${image}">x</p>${sheet}`]);
});

test("a link tells of what it names now, each time that is something else", async () => {
  const { g, doc } = page(shell(""));
  const answers = new Map<string, () => void>();
  g.fetch = (url: string) => new Promise((done) => answers.set(new URL(url).pathname, () => done({ ok: true, text: async () => "a{}" })));
  const told: string[] = [], turn = () => new Promise((done) => setTimeout(done));
  const link = doc.createElement("link");
  link.addEventListener("load", () => told.push(`${link.rel} ${link.getAttribute("href")}`));
  const answer = async (path: string) => { answers.get(path)!(); await turn(); return told.splice(0); };
  Object.assign(link, { rel: "stylesheet", href: "a.css" });
  doc.head.appendChild(link);
  link.href = "b.css";
  assert.deepEqual([await answer("/a.css"), link.sheet], [[], null]);
  assert.deepEqual([await answer("/b.css"), link.sheet.href], [["stylesheet b.css"], "http://localhost/b.css"]);
  link.setAttribute("media", "print");
  link.setAttribute("href", "b.css");
  await turn();
  assert.deepEqual(told, []);
  link.setAttribute("href", "c.css");
  link.remove();
  assert.deepEqual(await answer("/c.css"), [], "it has left");
  // Each time it is put somewhere or another value is set, it loads again. Where it names no sheet in use, it is silent.
  const after = async (change: () => void) => { change(); await turn(); await turn(); return told.splice(0).length; };
  const box = doc.createElement("div"), many = doc.createDocumentFragment();
  many.append(link);
  assert.equal(await after(() => box.append(many)), 0);
  assert.equal(await after(() => doc.body.append(box)), 1);
  assert.equal(await after(() => doc.body.prepend(box)), 1);
  assert.equal(await after(() => { link.removeAttribute("href"); }), 0);
  assert.equal(await after(() => { link.href = "c.css"; }), 1);
  assert.equal(await after(() => { link.disabled = true; }), 0);
  assert.equal(await after(() => { link.disabled = false; }), 1);
  assert.equal(await after(() => { link.type = "text/less"; }), 0);
  assert.equal(link.sheet, null);
  assert.equal(await after(() => { link.removeAttribute("type"); }), 1);
  assert.equal(await after(() => { link.rel = "icon"; }), 0);
  // (A page that does not want to wait for a sheet turns a preload into one.)
  Object.assign(link, { rel: "preload", href: "d.css" });
  doc.head.append(link);
  await turn();
  assert.deepEqual([told.splice(0), link.sheet], [["preload d.css"], null]);
  link.rel = "Preload StyleSheet";
  assert.deepEqual(await answer("/d.css"), ["Preload StyleSheet d.css"]);
  assert.deepEqual([link.sheet.cssRules.length, doc.styleSheets.length], [1, 1]);
  assert.match(doc.head.innerHTML, /Preload StyleSheet/);
});

test("CSS.supports knows the properties, values and selectors browsers have", () => {
  const { CSS } = page(shell("")).g;
  const yes = [["width", "1cqw"], ["color", "color-mix(in srgb, red 50%, blue)"], ["DISPLAY", "grid"], ["--x", "anything {at} all"], ["--x", ""], ["top", "var(--x)"], ["height", "100dvh"], ["inset", "inherit"], ["-webkit-text-stroke", "1px red"]];
  const no = [["width", "10"], ["display", "foo"], ["not-a-prop", "1"], ["color", "red !important"], ["width", ""], ["-moz-appearance", "none"], ["width", "1px; top: 0"], ["--x", "1; top: 0"], ["--x", "1 !important"], ["--x", "1}"]];
  for (const said of yes) assert.equal(CSS.supports(...said), true, said.join(": "));
  for (const said of no) assert.equal(CSS.supports(...said), false, said.join(": "));
  const holds = ["(display:grid)", "display: grid", "selector(:has(a))", "selector(:has(> a))", "(display:grid) and (not (display:foo))", "(width:1px) or (foo:bar)", "((top:0) and (left:0))", "not (foo:bar)", "font-format(woff2)", "font-tech(color-COLRv1)", "selector(::view-transition)", "(--x: 1)", "selector(& > a)", "selector(:is(a, b > c):not(d))", "font-tech(variations)", "selector(a::part(b c))", "selector(:state(x))", "selector(:host)", "selector(:host(a))"];
  const fails = ["", "not (display:grid)", "selector(::foo)", "selector(a >> b)", "selector(> a)", "selector(:-moz-any(a))",
    "selector(:not(> a))", "selector(:is(a, > b))", "selector(:has(:is(> a)))", "selector(:nth-child(1 of > a))", "selector(::slotted(> a))", "selector(:is())", "selector(:is)", "selector(:hover(a))", "selector(::part)", "selector(:has())", "selector(:is(::foo))",
    `font-format("woff2")`, `font-tech("variations")`, "font-format(svg)", "(display:grid) and (foo:bar)", "(top:0) and (left:0) or (foo:bar)", "future(thing)", "(display:grid"];
  for (const said of holds) assert.equal(CSS.supports(said), true, said);
  for (const said of fails) assert.equal(CSS.supports(said), false, said);
  assert.deepEqual([CSS.escape("1a b"), CSS.escape("字.x")], ["\\31 a\\ b", "字\\.x"]);
});

test("the document's collections are live, and addresses are full ones", () => {
  const { doc } = page(shell("", `<form name="login"></form><img id="logo" src="a.png"><a name="top"></a><a id="k" href="b/c.html?q=1#h">k</a><script type="x"></script>`));
  const { images, links, forms, anchors, scripts, embeds } = doc;
  assert.deepEqual([images.length, links.length, forms.length, anchors.length, scripts.length, embeds.length], [1, 1, 1, 1, 1, 0]);
  assert.ok(forms.login === forms[0] && forms.namedItem("login") === forms[0] && images.logo === images.item(0) && images.none === undefined);
  doc.body.append(doc.createElement("img"));
  assert.deepEqual([images === doc.images, images.length, [...images].length], [true, 2, 2]);

  const k = doc.getElementById("k");
  assert.deepEqual(plain([k.href, k.getAttribute("href"), k.pathname, k.search, k.hash, k.host, k.protocol, k.origin]),
    ["http://localhost/b/c.html?q=1#h", "b/c.html?q=1#h", "/b/c.html", "?q=1", "#h", "localhost", "http:", "http://localhost"]);
  k.search = "";
  assert.equal(k.href, "http://localhost/b/c.html#h");
  const a = doc.createElement("a");
  assert.deepEqual([a.href, a.pathname, a.protocol], ["", "", ":"]);
  a.href = "/x%20y%";
  assert.equal(a.getAttribute("href"), "/x%20y%");
  assert.equal(images[0].src, "http://localhost/a.png");
  assert.equal(images[1].src, "");
  const link = doc.createElement("link");
  link.href = "s.css";
  assert.equal(link.href, "http://localhost/s.css");
  const script = scripts[0];
  assert.ok("noModule" in script && script.noModule === false);
  script.noModule = true;
  assert.ok(script.hasAttribute("nomodule"));
});
