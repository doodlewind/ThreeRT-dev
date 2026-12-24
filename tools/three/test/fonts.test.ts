// A page's own fonts (runtime/js/fonts.ts): what is read from its style sheets, when a file is loaded, and what
// `document.fonts` says of it. The native side is a stand-in that knows the faces and one family a font.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { codeRanges, fontRules, fontSources } from "../../../runtime/js/core/font-rules.ts";

const root = join(import.meta.dirname, "../../..");
const bundle = buildSync({
  stdin: { contents: [
    "import { installRuntime } from './runtime/js/index.ts';",
    "import { installDocument } from './runtime/dom/document.ts';",
    "import { surfaces } from './runtime/js/shared/surfaces.ts';",
    "installRuntime();",
    "export const page = (html, post) => installDocument(html, { surfaces, post });",
  ].join("\n"), resolveDir: root },
  bundle: true, format: "iife", globalName: "api", platform: "browser", write: false, target: "es2022",
}).outputFiles[0].text;

type Face = { family: string; weight: [number, number]; italic: boolean; ranges: number[]; file?: number };

/** A page at https://page.example/game/, whose files are `files` (an ArrayBuffer of "font.." is a font). */
function realm(files: Record<string, string> = {}) {
  const faces = new Map<number, Face>(), wanted = new Set<number>(), fetched: string[] = [], set: unknown[][] = [];
  let serial = 0, family = "", failing = 0;
  const covers = (f: Face, text: string) => !f.ranges.length || [...text].some((c) => f.ranges.some((v, i) => i % 2 === 0 && c.codePointAt(0)! >= v && c.codePointAt(0)! <= f.ranges[i + 1]));
  const of = (font: string, text: string) => [...faces].filter(([, f]) => font.toLowerCase().includes(f.family.toLowerCase()) && covers(f, text));
  const isFont = (b: any) => new TextDecoder().decode(b).startsWith("font") ? ++serial : 0;
  const text = (_: number, t: string) => { for (const [id, f] of of(family, t)) if (f.file === undefined) wanted.add(id); return new Array(12).fill(0); };
  const c2d: any = new Proxy({
    create: () => ++serial,
    setFont: (id: number, font: string, lang: string) => { set.push([id, font, lang]); return font === "no font" ? null : (family = font); },
    fillText: text, strokeText: text, measureText: text,
    decodeFont: (b: any, done?: (id: number) => void) => done ? void Promise.resolve().then(() => done(isFont(b))) : isFont(b),
    localFont: (name: string) => name === "Here" ? ++serial : 0,
    addFont: (name: string, a: number, b: number, _w: number, _x: number, italic: boolean, ranges: number[]) => { faces.set(++serial, { family: name, weight: [a, b], italic, ranges: [...ranges] }); return serial; },
    setFontFile: (id: number, file: number) => { faces.get(id)!.file = file; },
    removeFont: (id: number) => { faces.delete(id); },
    wantedFonts: () => { const ids = [...wanted]; wanted.clear(); return ids; },
    fontsFor: (font: string, t: string) => font === "no font" ? null : of(font, t).map(([id]) => id),
  }, { get: (o: any, k) => o[k] ?? (() => 0) });
  const context: any = {
    __boot: { url: "https://page.example/game/", width: 800, height: 600, dpr: 1 },
    __native: { c2d, sys: { now: () => performance.now(), log() {}, wakeAt() {}, requestFrame() {}, randomBytes: (a: any) => a } },
    atob, TextDecoder,
  };
  runInNewContext(bundle, context);
  context.setTimeout = setTimeout;
  context.fetch = async (url: string) => {
    fetched.push(url);
    const body = files[url.replace("https://page.example/", "")];
    if (body === undefined) failing++;
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
  };
  const names = () => [...faces.values()].map((f) => f.family);
  return { g: context, faces, fetched, set, names, failing: () => failing };
}

test("@font-face and @import are found wherever they stand, and nothing in a string or a comment is one", () => {
  const { faces, imports, rest } = fontRules(`
    @import url("a.css") screen; @import 'b.css';
    /* @font-face { font-family: No; src: url(no.woff2) } */
    @font-face { font-family: "Pixel; {One}"; src: url("p;1.woff2") format("woff2"), url(data:font/ttf;base64,AA==); font-weight: 700 }
    .a::before { content: "@font-face { font-family: No; src: url(x) }" }
    @media (min-width: 1px) { @font-face { FONT-FAMILY: Two; src: local('Two'), url(two.ttf) } b { color: red } }
    @font-face { font-family: Nothing }`);
  assert.deepEqual(imports, ["a.css", "b.css"]);
  assert.deepEqual(faces.map((f) => f["font-family"]), ['"Pixel; {One}"', "Two"]);
  assert.equal(faces[0]["font-weight"], "700");
  assert.deepEqual(fontSources(faces[0].src), [{ url: "p;1.woff2" }, { url: "data:font/ttf;base64,AA==" }]);
  assert.deepEqual(fontSources(faces[1].src), [{ local: "Two" }, { url: "two.ttf" }]);
  assert.match(rest, /b \{ color: red \}/);
  assert.deepEqual(fontSources("url(a.eot) format('embedded-opentype'), url(a.svg#x) format('svg'), url(a.woff) format(woff)"), [{ url: "a.woff" }]);
});

test("unicode ranges", () => {
  assert.deepEqual(codeRanges("U+26, u+0-7F, U+4??"), [0x26, 0x26, 0, 0x7f, 0x400, 0x4ff]);
  assert.deepEqual(codeRanges("U+0-10FFFF"), []);
  for (const no of ["", "26", "U+7F-0", "U+4?-5", "U+110000"]) assert.equal(codeRanges(no), null, no);
});

test("a style sheet's font is loaded when text needs it, once, and document.fonts tells of it", async () => {
  const { g, fetched, faces } = realm({ "game/ui/a.woff2": "font a", "game/b.woff2": "font b" });
  const page = g.api.page('<html lang="ja"><head><style>@font-face{font-family:A;src:url(ui/a.woff2)}@font-face{font-family:B;src:url("b.woff2");unicode-range:U+30-39}</style></head><body>Hi</body></html>', () => {});
  const { doc } = page;
  const events: string[] = [];
  for (const type of ["loading", "loadingdone", "loadingerror"]) doc.fonts.addEventListener(type, (e: any) => events.push(`${type} ${e.fontfaces.map((f: any) => f.family)}`));
  assert.equal(doc.fonts.size, 2);
  assert.equal(await doc.fonts.ready, doc.fonts);
  assert.deepEqual(fetched, [], "neither is what the page's text is in");
  const ctx = new g.OffscreenCanvas(8, 8).getContext("2d");
  ctx.font = "20px A, B";
  assert.equal(doc.fonts.check("20px A"), false);
  ctx.fillText("ab", 0, 0);
  ctx.fillText("cd", 0, 0);
  assert.equal(doc.fonts.status, "loading");
  await doc.fonts.ready;
  assert.deepEqual(fetched, ["https://page.example/game/ui/a.woff2"]);
  assert.deepEqual(events, ["loading ", "loadingdone A"]);
  assert.ok(doc.fonts.check("20px A") && !doc.fonts.check("20px B", "7") && doc.fonts.check("20px B", "x"));
  assert.deepEqual(Array.from(await doc.fonts.load("bold 9px B", "7"), (f: any) => `${f.family} ${f.status}`), ["B loaded"]);
  assert.ok([...faces.values()].every((f) => f.file! > 0));
  await assert.rejects(doc.fonts.load("no font"), { name: "SyntaxError" });
  assert.throws(() => doc.fonts.check("no font"), { name: "SyntaxError" });
});

test("ready waits for a linked sheet, its imports, and the fonts the page's own text is in", async () => {
  const { g, fetched, names } = realm({
    "css/main.css": "@import 'fonts/title.css'; h1 { font-family: Title, serif }",
    "css/fonts/title.css": "@font-face{font-family:Title;src:url(title.woff2)}@font-face{font-family:Title;src:url(cjk.woff2);unicode-range:U+4E00-9FFF}@font-face{font-family:Unused;src:url(unused.woff2)}",
    "css/fonts/title.woff2": "font",
  });
  const { doc } = g.api.page('<html><head><link rel="stylesheet" href="/css/main.css"></head><body><h1>Play</h1><script>"\u4e00"</script></body></html>', () => {});
  await doc.fonts.ready;
  assert.deepEqual(names(), ["Title", "Title", "Unused"]);
  assert.deepEqual(fetched.filter((u) => u.endsWith("woff2")), ["https://page.example/css/fonts/title.woff2"]);
  assert.ok(doc.fonts.check("20px Title"));
  // A sheet that goes takes its faces along; one a script adds brings its own.
  doc.head.querySelector("link").remove();
  const style = doc.createElement("style");
  style.textContent = "@font-face{font-family:Late;src:url(/late.woff2)}";
  doc.head.appendChild(style);
  assert.deepEqual([...doc.fonts].map((f: any) => f.family), ["Late"]);
  assert.deepEqual(names(), ["Late"]);
});

test("a script's own faces: from bytes at once, from an address on load, and with an error when there is none", async () => {
  const { g, names, faces, fetched } = realm({ "game/x.ttf": "font" });
  const posts: any[] = [];
  const page = g.api.page("<html><head></head><body><p>Hi</p></body></html>", (m: any) => posts.push(m));
  const fonts = g.document.fonts;
  const made = new g.FontFace("Bytes", new g.TextEncoder().encode("font"), { weight: "100 900", style: "italic" });
  assert.equal(made.status, "loaded");
  assert.deepEqual(names(), [], "not before it is added");
  assert.equal(fonts.add(made), fonts);
  assert.deepEqual([...faces.values()].map((f) => [f.weight, f.italic, f.file! > 0]), [[[100, 900], true, true]]);
  const far = new g.FontFace("Far", "local(Nowhere), url(x.ttf)");
  fonts.add(far);
  assert.equal(await far.load(), far);
  assert.deepEqual(fetched, ["https://page.example/game/x.ttf"]);
  assert.equal((await new g.FontFace("L", "local('Here'), url(never.ttf)").load()).status, "loaded");
  const missing = new g.FontFace("Missing", "url(gone.ttf)");
  await assert.rejects(missing.load(), { name: "NetworkError" });
  assert.equal(missing.status, "error");
  for (const bad of [new g.FontFace("X", new g.TextEncoder().encode("page")), new g.FontFace("X", "gone.ttf"), new g.FontFace("X", "url(x.ttf)", { weight: "heavy" })]) {
    assert.equal(bad.status, "error");
    await assert.rejects(bad.loaded, { name: "SyntaxError" });
  }
  // The HUD's view is told of them, and of each only what it can read.
  page.flush(1000);
  const head = posts.at(-1).head;
  assert.match(head, /@font-face\{font-family:"Bytes";font-style:italic;font-weight:100 900;src:url\(data:font\/sfnt;base64,Zm9udA==\)\}/);
  assert.match(head, /@font-face\{font-family:"Far";src:local\(Nowhere\), url\(x\.ttf\)\}/);
  assert.ok(fonts.delete(made) && !fonts.delete(made) && !fonts.has(made) && fonts.has(far));
  assert.deepEqual(names(), ["Far"]);
  fonts.clear();
  assert.equal(fonts.size, 0);
});

test("text is in the language of its canvas, and of the page only where the canvas is in it", () => {
  const { g, set } = realm();
  const { doc } = g.api.page('<html lang="zh-CN"><body><div lang="ko"><canvas id="in"></canvas></div><canvas id="out"></canvas></body></html>', () => {});
  const lang = (canvas: any, own?: string) => {
    const ctx = canvas.getContext("2d");
    ctx.font = "20px serif";
    if (own) ctx.lang = own;
    ctx.measureText("x");
    return set.at(-1)![2];
  };
  assert.equal(lang(doc.getElementById("in")), "ko");
  assert.equal(lang(doc.getElementById("out")), "zh-CN");
  const loose = doc.createElement("canvas");
  assert.equal(lang(loose), "");
  loose.setAttribute("lang", "ja");
  assert.equal(lang(loose), "ja");
  assert.equal(lang(new g.OffscreenCanvas(1, 1)), "zh-CN");
  assert.equal(lang(new g.OffscreenCanvas(1, 1), "th"), "th");
});

test("text is in the language its canvas has when it is drawn, whenever its font was set", () => {
  const { g, set } = realm();
  const { doc } = g.api.page('<html lang="en"><body><div lang="ko" id="ko"></div><canvas id="c"></canvas></body></html>', () => {});
  const canvas = doc.getElementById("c"), ctx = canvas.getContext("2d");
  const drawn = () => { ctx.fillText("x", 0, 0); return set.at(-1); };
  assert.deepEqual(drawn()!.slice(1), ["10px sans-serif", "en"], "no font was ever set");
  ctx.font = "20px serif";
  doc.documentElement.setAttribute("lang", "ja");
  assert.deepEqual(drawn()!.slice(1), ["20px serif", "ja"], "the page's changed");
  doc.getElementById("ko").append(canvas);
  assert.equal(drawn()![2], "ko", "the canvas was moved");
  ctx.save();
  ctx.lang = "th";
  assert.equal(drawn()![2], "th");
  ctx.restore();
  canvas.setAttribute("lang", "zh-CN");
  assert.equal(drawn()![2], "zh-CN", "its own, after the context's was restored");
  for (const clear of [() => ctx.reset(), () => { canvas.width = 50; }]) {
    clear();
    assert.deepEqual(drawn()!.slice(1), ["10px sans-serif", "zh-CN"], "a cleared context");
  }
  const calls = set.length;
  drawn(); ctx.strokeText("x", 0, 0); ctx.measureText("x");
  assert.equal(set.length, calls, "the same language chooses no font again");
});

test("a face that a script puts into a sheet is one of the page's, and a sheet that is off has none", async () => {
  const p = realm({ "game/late.woff2": "font late" });
  const dom = p.g.api.page(`<html><head><style>@font-face{font-family:Early;src:url(early.woff2)}</style></head><body></body></html>`, () => {});
  const { sheet } = dom.doc.querySelector("style");
  sheet.insertRule("@font-face{font-family:Late;src:url(late.woff2)}", 1);
  await p.g.document.fonts.load("10px Late");
  assert.deepEqual(p.names(), ["Early", "Late"]);
  assert.deepEqual(p.fetched, ["https://page.example/game/late.woff2"]);
  sheet.disabled = true;
  assert.equal(p.g.document.fonts.size, 0);
});
