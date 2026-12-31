// A page changes at random. The view that is told of each change has to end up as one that is new and is given the whole
// page, in the real presentation script (tools/three/test/browser/view.ts).
// Usage: node tools/check-dom-changes.ts [seed]
import assert from "node:assert/strict";
import { page, phone } from "./three/test/browser/page.ts";
import { blank, launch, script } from "./three/test/browser/view.ts";

const HTML = `<!doctype html><html><head><style>.a { color: red }</style></head><body>
  <div class=panel><ul><li>one</li><li>two <span>2</span></li><li>three</li></ul><p>text <i>more</i> text</p></div>
  <svg viewBox="0 0 9 9"><g><path d="M0 0"/><circle r=1></circle></g></svg><table><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
  <select><option value=a>A</option><option value=b selected>B</option></select><input value=start><textarea>area</textarea><input type=checkbox><input type=range max=10 value=3>
  <dialog><button>ok</button></dialog><section></section><canvas width=20 height=10></canvas></body></html>`;
const TURNS = 40, SVG = "http://www.w3.org/2000/svg";
/** `files`: the view has no field for a file. */
type Host = { doc: any; files: string[]; flush(): any[]; whole(): any[] };
const hosts: Record<string, () => Host> = {
  "webgpu/entry/hud.ts"() {
    const { doc, sys } = page(HTML);
    let time = 0;
    return { doc, files: ["file"], flush: () => [sys.hudFlush(time += 100, false)].filter(Boolean), whole: () => [sys.hudFlush(0, true)] };
  },
  "android/runtime/hud.ts"() {
    const { doc, flush, receive } = phone(HTML);
    let time = 0;
    return { doc, files: [], flush: () => flush(time += 100), whole() { receive({ type: "hud-ready" }); return flush(0); } };
  },
};

/** What the page does in some turns, with what the view is told of it and what a new view is told then. */
async function play(host: Host, seed: number, turns: number) {
  let state = seed * 2654435761 >>> 0;
  const random = (n: number) => { state = Math.imul(state ^ state >>> 15, 2246822519) + 1 >>> 0; return (state >>> 8) % n; };
  const { doc, files } = host, away: any[] = [], did: string[] = [], messages = host.flush();
  const pick = (list: ArrayLike<any>) => list[random(list.length)], all = (selector: string): any[] => Array.from(doc.body.querySelectorAll(selector));
  const shadows = () => all("section,div").flatMap((el) => el.shadowRoot ? [el.shadowRoot] : []);
  const boxes = () => [doc.body, ...all("div,ul,p,section,dialog,li,span"), ...shadows()], text = () => pick(["", "x", "two words", "<&>", "9"]);
  // Only what markup can say: a parser would put some elements into others somewhere else.
  const fits = (box: any, el: any) => {
    const names = [el, ...el.querySelectorAll("*")].map((one) => one.localName), inside = (name: string) => { for (let at = box; at; at = at.parentNode ?? at.host) if (at.localName === name) return true; };
    return !el.contains(box) && !el.contains(box.host ?? null) && (el.localName === "li") === (box.localName === "ul") && !(inside("button") && names.includes("button")) &&
      !((inside("p") || inside("span")) && names.some((name) => !/^(?:span|i|button|canvas|input)$/.test(name)));
  };
  const made = (box: any) => {
    const el = doc.createElement(box.localName === "ul" ? "li" : pick(["div", "span", "p", "button", "canvas", "input"]));
    if (random(2)) el.className = pick(["a", "b c", ""]);
    if (/^(?:div|li|p|button)$/.test(el.localName)) el.append(text());
    if (/^(?:div|li|p)$/.test(el.localName) && random(2)) put(el, made(el));
    return el;
  };
  const put = (box: any, el: any) => { if (fits(box, el)) box.insertBefore(el, pick([null, ...box.childNodes].filter((one) => one !== el))); };
  const steps: Record<string, () => void> = {
    text() { pick(boxes()).textContent = text(); },
    data() { const el = pick(all("*")); for (const node of el.childNodes) if (node.nodeType === 3 && !/^(?:STYLE|TBODY|TR|SELECT)$/.test(el.nodeName)) node.nodeValue = text(); },
    markup() { const el = pick(boxes()); el.innerHTML = el.localName === "ul" ? "<li class=a>1</li><li>2</li>" : pick([el.innerHTML, "a<span>b</span>c", '<style>.b { top: 0 }</style><i title="q">i</i>', ""]); },
    attribute() { const el = pick(all("*")); el.setAttribute(pick(["title", "data-x", "aria-label", "role", "id", "tabindex"]), pick(["", "button", "1"])); },
    removed() { const el = pick(all("*")), name = pick(["title", "data-x", "class", "style", "data-trt-u"]); el.removeAttribute(name); },
    look() { const el = pick(all("div,li,p,span,button,section")); if (!el) return; if (random(2)) el.className = pick(["a", "b c", ""]); else el.style.left = `${random(5)}px`; },
    root() { const el = pick([doc.body, doc.documentElement]); if (random(2)) el.dataset.look = text(); else if (random(2)) el.className = pick(["a", ""]); else el.style.top = `${random(5)}px`; },
    add() { const el = pick(boxes()); put(el, made(el)); },
    remove() { const el = pick(all("*")); if (!/^(?:TBODY|TD|OPTION)$/.test(el.nodeName)) { if (random(2)) away.push(el); el.remove(); } },
    back() { const el = away.splice(random(away.length || 1), 1)[0]; if (el?.matches("div,li,p,span,button,input,canvas,section,select,ul")) { if (el.matches("div,li,p,span")) el.append("late"); el.className = pick(["a", "z"]); put(pick(boxes()), el); } },
    move() { const el = pick(all("div,li,p,span,button,input,canvas,section,select")); if (el) put(pick(boxes()), el); },
    order() { const el = pick(boxes()); el.replaceChildren(...Array.from(el.childNodes).reverse()); },
    drawing() { const el = pick(all("svg,g")); if (!el) return; const path = doc.createElementNS(SVG, "path"); path.setAttribute("d", `M${random(9)} 1`); el.append(path); },
    table() { const el = pick(all("tbody")); if (!el) return; const row = doc.createElement("tr"); row.innerHTML = "<td>new</td>"; el.append(row); if (random(2)) el.firstElementChild.remove(); },
    choice() {
      const el = pick(all("select"));
      if (el) pick([() => { el.selectedIndex = random(3) - 1; }, () => { el.innerHTML = "<option>1</option><option selected>2</option><option>3</option>"; }, () => el.options[0]?.toggleAttribute("selected"), () => { if (el.options[0]) el.options[0].textContent = text(); }])();
    },
    control() { const el = pick(all("input,textarea")); if (el && el.type !== "file") if (el.type === "checkbox") el.checked = !el.checked; else el.value = el.type === "range" ? random(300) : text(); },
    slider() { const el = pick(all("[type=range]")); if (el) for (const name of ["min", "max", "step"]) if (random(2)) el[name] = name === "max" ? 50 + random(300) : 1 + random(9); },
    kind() { const el = pick(all("input:not([type=checkbox]):not([type=range])")); if (el) el.type = pick(["text", "search", "password", ...files]); },
    shadow() { const el = pick(all("section,div")); if (el) put(el.shadowRoot ?? el.attachShadow({ mode: "open" }), made(el)); },
    sheet() { const sheets = doc.head.querySelectorAll("style"); if (random(2) || !sheets.length) { const el = doc.createElement("style"); el.textContent = `.n${random(9)} { top: 0 }`; doc.head.append(el); } else pick([() => pick(sheets).remove(), () => { pick(sheets).textContent = ".c { left: 0 }"; }, () => pick(sheets).sheet.insertRule(".i { top: 0 }")])(); },
    modal() { const el = pick(all("dialog")); if (el) if (el.open) el.close(); else pick([() => el.show(), () => el.showModal()])(); },
    listen() { pick(all("*")).addEventListener("click", () => {}); },
  };
  for (let turn = 0; turn < turns; turn++) {
    for (let i = random(5); i >= 0; i--) { const what = pick(Object.keys(steps)); did.push(`${turn} ${what}`); if (all("*").length) steps[what](); }
    // (Now and then a script waits, so that several of them come before the view is told.)
    if (random(3)) await Promise.resolve();
    if (random(4)) messages.push(...host.flush());
  }
  await Promise.resolve();
  messages.push(...host.flush());
  return JSON.stringify({ did, messages, whole: host.whole() });
}

/** What a view shows, with what its controls have. */
function looks() {
  const write = (node: any, depth: string): string => {
    if (node.nodeType === 3) return node.data;
    if (node.nodeType !== 1 && node.nodeType !== 11) return "";
    const { attributes = [], localName = "#shadow", namespaceURI, shadowRoot, options } = node;
    const state = [/^(?:input|textarea)$/.test(localName) && [node.value, node.checked], options && node.selectedIndex, localName === "dialog" && node.matches(":modal")].filter((one) => one !== false && one !== undefined);
    const names = Array.from(attributes as any[], ({ name, value }) => ` ${name}=${JSON.stringify(value)}`).sort().join("");
    return `\n${depth}<${localName}${/svg/.test(namespaceURI) ? " (svg)" : ""}${names}${state.length ? ` ${JSON.stringify(state)}` : ""}>${shadowRoot ? write(shadowRoot, `${depth}  `) : ""}${Array.from(node.childNodes, (child) => write(child, `${depth}  `)).join("")}`;
  };
  return write(document.documentElement, "");
}

const browser = await launch(), view = await blank(browser), only = Number(process.argv[2]) || 0;
async function shown(entry: string, messages: any[]): Promise<string> {
  await view.goto("http://localhost/");
  await view.evaluate(() => { const w = window as any; w.ipc = { postMessage() {} }; console.log = () => {}; });
  await view.evaluate(script(entry));
  await view.evaluate((messages) => { for (const message of messages) (window as any).applyHUD(message); }, messages);
  return view.evaluate(looks);
}
const seeds = only ? [only] : Array.from({ length: 60 }, (_, i) => i + 1);
let told = 0, bytes = 0;
for (const [entry, host] of Object.entries(hosts)) for (const seed of seeds) {
  const compare = async (turns: number) => {
    const { did, messages, whole } = JSON.parse(await play(host(), seed, turns));
    assert.ok(messages.slice(1).every((message: any) => message.body === undefined), "the whole page is told once");
    const [now, anew] = [await shown(entry, messages), await shown(entry, whole)];
    return { did, messages, same: now === anew, now: now.split("\n"), anew: anew.split("\n") };
  };
  const all = await compare(TURNS);
  told += all.messages.length;
  bytes += JSON.stringify(all.messages).length;
  if (all.same) continue;
  // The fewest turns that show it.
  let turns = 1, one = await compare(turns);
  while (one.same) one = await compare(++turns);
  const at = one.now.findIndex((line, i) => line !== one.anew[i]);
  console.log(`${entry}, seed ${seed}, after ${turns} turns: ${one.did.filter((step: string) => Number(step.split(" ")[0]) >= turns - 2).join(", ")}`);
  console.log(`told step by step:\n${one.now.slice(Math.max(0, at - 3), at + 3).join("\n")}\ntold at once:\n${one.anew.slice(Math.max(0, at - 3), at + 3).join("\n")}\nlast: ${JSON.stringify(one.messages.at(-1))}`);
  await browser.close();
  process.exit(1);
}
await browser.close();
console.log(`${seeds.length * 2} pages passed: ${told} messages of ${Math.round(bytes / told)} bytes make the same view as the whole page`);
