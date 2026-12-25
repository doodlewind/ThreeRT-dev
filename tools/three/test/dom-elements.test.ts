// The elements of a page (runtime/dom/elements.ts, reflect.ts, controls.ts): the standard's own tests of the properties
// that stand for an attribute, what a browser answers to the same questions, and what the view is told of a control.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { page } from "./browser/page.ts";
import { ask, probes } from "./browser/probes.ts";

const here = join(import.meta.dirname, "browser");
const read = (name: string) => readFileSync(join(here, name), "utf8");

test("the table of elements and their attributes is what the standards say", () => {
  execFileSync(process.execPath, [join(import.meta.dirname, "../../dom-standard.ts"), "--check"], { stdio: "pipe" });
});

/** What browser/reflection asks of its harness. */
const harness = `
  var passed = 0, failed = {};
  function test(run, name) { try { run(); passed++; } catch (e) { var key = name.split(/[: ]/)[0]; (failed[key] = failed[key] || []).push(name + ": " + e.message); } }
  function assert_equals(is, should, what) { if (!Object.is(is, should)) throw Error((what || "it") + " is " + JSON.stringify(is) + ", not " + JSON.stringify(should)); }
  function assert_in_array(is, some, what) { if (!some.includes(is)) throw Error((what || "it") + " is " + JSON.stringify(is)); }
  function assert_throws_dom(name, run) { try { run(); } catch (e) { return assert_equals(e.name, name); } throw Error("nothing is thrown"); }
`;
const OTHERWISE = new Map([
  // Linkedom keeps the words of a class, not the white space around them.
  ...["className"].map((name) => [name, 2] as const),
  // A canvas has pixels, at most 8192 on a side.
  ...["width", "height"].map((name) => [`canvas.${name}`, 34] as const),
  // Not here: switches, nonces kept from the attribute, and colours of the document.
  ["input.switch", 38], ["link.nonce", 18], ["style.nonce", 18],
  ...["fg", "link", "vlink", "alink", "bg"].map((name) => [`#document.${name}Color`, 38] as const),
]);
for (const [set, least] of Object.entries({ forms: 8700, embedded: 9200, grouping: 5800, metadata: 3200, misc: 5200, obsolete: 2800, sections: 5900, tabular: 6400, text: 11200 })) {
  test(`the standard's tests of reflection: ${set}`, () => {
    const { run, g } = page();
    // (Nothing is loaded here.)
    g.fetch = () => new Promise(() => {});
    run([harness, ...["original-harness", "new-harness", `elements-${set}`, "reflection"].map((name) => read(`reflection/${name}.js`))].join("\n;\n"));
    const other = Object.entries(g.failed as Record<string, string[]>)
      .filter(([name, list]) => (OTHERWISE.get(name) ?? OTHERWISE.get(name.split(".")[1]) ?? 0) < list.length).map(([, list]) => list[0]);
    assert.deepEqual(other, []);
    assert.ok(g.passed >= least, `${g.passed} passed`);
  });
}

test("elements and controls answer as they do in a browser", () => {
  const { run } = page();
  const kept: unknown[] = JSON.parse(read("answers.json"));
  const ours = JSON.parse(JSON.stringify(run(`(${ask})(${JSON.stringify(probes)})`)));
  assert.equal(kept.length, probes.length, "run: node tools/check-dom-browser.ts --write");
  probes.forEach((probe, i) => assert.deepEqual(ours[i], kept[i], probe));
});

test("a page does not find what is not here", () => {
  const { doc } = page();
  const button = doc.createElement("button");
  for (const name of ["popover", "popoverTargetElement", "popoverTargetAction", "command", "commandForElement"]) assert.equal(name in button, false, name);
});

test("the view is given what a script puts into a control, and keeps what a person does", async () => {
  const { doc, sys, sent } = page("<html><head></head><body><input id=a value=start><input id=b type=checkbox><textarea>t</textarea><progress></progress></body></html>");
  const [a, b, area, bar] = ["#a", "#b", "textarea", "progress"].map((name) => doc.querySelector(name));
  assert.match((await sent()).body, /value="start"/);
  const patches = async () => JSON.parse(JSON.stringify((await sent()).patches));
  const id = (el: any) => Number(el.getAttribute("data-trt-u"));
  const say = (el: any, more: object) => sys.hudEvent({ type: "form", target: Number(el.getAttribute("data-trt-id")), ...more });

  a.value = "set";
  b.checked = true;
  area.value = "more";
  bar.value = 0.5;
  a.setSelectionRange(1, 2);
  assert.deepEqual(await patches(), [
    { id: id(a), value: "set", turn: 1, selection: [1, 2, "forward"] }, { id: id(b), checked: true, turn: 1 }, { id: id(area), value: "more", turn: 1 },
    { id: id(bar), attrs: { value: "0.5" } },
  ]);
  assert.equal(a.outerHTML.includes("set"), false, "the page's own markup is as it was");

  // What is typed is in the view already. It must not come back late, over what was typed since.
  const events: string[] = [];
  for (const type of ["input", "change"]) doc.addEventListener(type, (e: any) => events.push(`${type} ${e.target.value}`));
  say(a, { event: "input", value: "typed", turn: 1, selection: [5, 5, "forward"] });
  assert.deepEqual([a.value, a.defaultValue, a.selectionStart, events], ["typed", "start", 5, ["input typed"]]);
  say(a, { event: "select", turn: 1, selection: [0, 5, "backward"] });
  assert.deepEqual([a.selectionStart, a.selectionEnd, a.selectionDirection, events.length], [0, 5, "backward", 1]);
  assert.equal(await sent(), undefined);
  // A chat line is emptied at Enter. What the view says before it has heard of that is about the old line.
  a.value = "";
  say(a, { event: "change", value: "typed", turn: 1 });
  assert.deepEqual([a.value, events.length], ["", 1]);
  assert.deepEqual(await patches(), [{ id: id(a), value: "", turn: 2 }]);

  // A box is on before the listeners of its click run.
  const seen: boolean[] = [];
  b.onclick = () => seen.push(b.checked);
  say(b, { event: "click", turn: 1, checked: false });
  sys.hudEvent({ type: "pointer", event: "click", target: Number(b.getAttribute("data-trt-id")), init: {} });
  say(b, { event: "input", turn: 1, checked: false });
  assert.deepEqual([seen, b.checked], [[false], false]);
  assert.equal(await sent(), undefined);
  // A box, though, is as the person has put it, and the view hears so.
  b.checked = true;
  say(b, { event: "input", turn: 1, checked: false });
  assert.deepEqual([b.checked, await patches()], [false, [{ id: id(b), checked: false, turn: 3 }]]);

  // With a new snapshot a view that has the control keeps it as it is, unless a script has just changed it.
  say(a, { event: "input", value: "again", turn: 2 });
  area.value = "late";
  doc.body.append(doc.createElement("article"));
  const next = await sent();
  assert.match(next.body, /article/);
  assert.deepEqual(JSON.parse(JSON.stringify(next.patches)), [
    { id: id(a), value: "again", turn: 2, start: true }, { id: id(a), selection: [5, 5, "forward"], start: true }, { id: id(b), checked: false, turn: 3, start: true },
    { id: id(area), value: "late", turn: 2 }, { id: id(area), selection: [4, 4, "forward"] },
  ]);
  // What a script selects goes along with it, in a control that is new as well.
  const name = doc.createElement("input");
  name.value = "name";
  doc.body.append(name);
  name.select();
  a.setSelectionRange(1, 3);
  const both = JSON.parse(JSON.stringify((await sent()).patches)).filter((patch: any) => patch.selection && patch.id !== id(area));
  assert.deepEqual(both, [{ id: id(a), selection: [1, 3, "forward"] }, { id: id(name), selection: [0, 4, "forward"], start: true }]);
});

test("only the box that was chosen is on, wherever the choice comes from", () => {
  const { doc, sys } = page("<html><body><form><input type=radio name=g value=1 checked><input type=radio name=g value=2></form><input type=radio name=g value=3 checked></body></html>");
  sys.hudFlush(0, false);
  const boxes = Array.from(doc.querySelectorAll("input")) as any[];
  sys.hudEvent({ type: "form", event: "change", target: Number(boxes[1].getAttribute("data-trt-id")), value: "2", checked: true });
  assert.deepEqual(boxes.map((box) => box.checked), [false, true, true]);
  assert.equal(doc.querySelector("form input:checked"), boxes[1]);
  boxes[0].checked = true;
  assert.equal(doc.querySelector("form input:checked"), boxes[0]);
  doc.querySelector("form").reset();
  assert.deepEqual(boxes.map((box) => box.checked), [true, false, true]);
});

test("an image has the picture its attribute names, however that was written", async () => {
  const { doc, g } = page();
  const asked: ((id: number, width: number, height: number) => void)[] = [], released: number[] = [], heard: string[] = [];
  Object.assign(g.__native.c2d, { decodeDataURL: (_: string, done: any) => asked.push(done), release: (id: number) => released.push(id) });
  const state = (image: any) => [image.complete, image._imageId, image.naturalWidth];
  const image = doc.createElement("img");
  image.onload = image.onerror = (e: any) => heard.push(e.type);
  image.setAttribute("src", "data:a");
  assert.deepEqual(state(image), [false, 0, 0]);
  asked[0](7, 64, 32);
  assert.deepEqual([state(image), heard], [[true, 7, 64], ["load"]]);
  image.src = "data:b";
  assert.deepEqual([state(image), released], [[false, 0, 0], [7]]);
  image.removeAttribute("src");
  asked[1](8, 1, 1);
  assert.deepEqual([state(image), released, heard], [[true, 0, 0], [7, 8], ["load"]], "what comes too late is let go");
  await assert.rejects(image.decode(), { name: "EncodingError" });
  image.src = "data:c";
  const decoded = assert.rejects(image.decode(), { name: "EncodingError" });
  asked[2](0, 0, 0);
  await decoded;
  assert.deepEqual([state(image), heard], [[true, 0, 0], ["load", "error"]]);

  for (const change of [() => image.removeAttribute("src"), () => { image.src = "data:other"; }]) {
    image.src = "data:slow";
    const waiting = [image.decode(), image.decode()];
    change();
    for (const one of waiting) await assert.rejects(one, { name: "EncodingError" }, "a picture that is given up");
  }
  asked.length = 3;

  // The view shows what is in markup. Here it is loaded once something asks.
  doc.body.innerHTML = "<img src=data:d>";
  const shown = doc.body.firstChild;
  assert.equal(asked.length, 3);
  assert.deepEqual(state(shown), [false, 0, 0]);
  const ready = shown.decode();
  asked[3](9, 5, 5);
  await ready;
  assert.deepEqual([state(shown), asked.length], [[true, 9, 5], 4]);
});

test("an image is as large as its picture until the page says otherwise", () => {
  const { doc } = page();
  const image = doc.createElement("img");
  assert.deepEqual([image.complete, image.width, image.naturalWidth], [true, 0, 0]);
  image._loaded(1, 64, 32);
  assert.deepEqual([image.width, image.height, image.naturalWidth, image.naturalHeight, image.outerHTML], [64, 32, 64, 32, "<img>"]);
  image.width = 10;
  assert.deepEqual([image.width, image.height, image.naturalWidth], [10, 32, 64]);
});
