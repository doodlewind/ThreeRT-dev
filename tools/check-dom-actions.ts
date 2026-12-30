// What clicks and keys do to forms, details and dialogs: the same pages with the same real input in an installed browser
// by itself, and in the page model joined to its view (tools/three/test/browser/view.ts). The events, the focus and what
// is open have to be the same after every step, and the view has to show it. The phones have fewer: they tap.
// Usage: node tools/check-dom-actions.ts [--show]
import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { blank, joined, joinedPhone, launch } from "./three/test/browser/view.ts";

/** `click <selector>`, `click <x,y>`, `tap` with either, `key <name>`, `type <text>`, or a script. `$` finds an element by its id. */
type Scene = [name: string, body: string, ...steps: string[]];
const form = "<form id=f><input id=i><input id=j><button id=p type=button>p</button><button id=g>go</button><button id=r type=reset>r</button></form>";
const stay = "for (const f of document.querySelectorAll('form')) f.addEventListener('submit', (e) => e.preventDefault())";
/** What `h` (whose tree has `b` and `c`, and in it `i` with the closed tree of `x`) and those around it are told of an event. */
const trees = `const who = (at) => at === null ? null : at === window ? 'window' : at === document ? 'document' : at.host?.id ? 'root of ' + at.host.id : at.id || at.localName;
  const h = $('h'), root = h.attachShadow({ mode: 'open' }); root.innerHTML = '<b id=b tabindex=0>b</b><b id=c tabindex=0>c</b><span id=i>i</span>'; const [b, c, i] = root.children, inner = i.attachShadow({ mode: 'closed' }); inner.innerHTML = '<b id=x tabindex=0>x</b>'; const x = inner.firstChild;
  const tell = (e) => say([e.type, who(e.currentTarget), e.eventPhase, who(e.target), e.relatedTarget === undefined ? '' : who(e.relatedTarget), e.composedPath().map(who).join('<')].join('/'));
  const after = (e) => say(['after', who(e.target), who(e.currentTarget), e.eventPhase, e.composedPath().length, e.relatedTarget === undefined ? '' : who(e.relatedTarget)].join('/'));
  Object.assign(window, { who, h, root, b, c, i, inner, x, tell, after }); for (const at of [x, inner, i, b, c, root, h, $('o'), document, window]) for (const type of ['it', 'focusin', 'focusout']) at.addEventListener(type, tell, type === 'it' && at !== b)`;
// (One that is stopped before it goes is heard by nobody, as the standard has it. The browser makes an exception for the window.)
const events = ["", "bubbles: true", "composed: true", "bubbles: true, composed: true"].flatMap((how) => [
  ...["x", "b", "h", "document", "window"].map((from) => `const e = new Event('it', { ${how} }); ${from}.dispatchEvent(e); after(e); ${from === "window" ? "" : `e.stopPropagation(); ${from}.dispatchEvent(e); after(e);`} ${from}.dispatchEvent(e); after(e)`),
  ...[["b", "c"], ["b", "x"], ["x", "b"], ["b", "$('o')"], ["$('o')", "b"], ["h", "b"], ["h", "h"], ["b", "b"], ["b", "h"], ["x", "$('o')"], ["$('o')", "document.body"]].map(([from, to]) => `const e = new FocusEvent('it', { relatedTarget: ${to}, ${how} }); say(${from}.dispatchEvent(e)); after(e)`)]);
const scenes: Scene[] = [
  ["events of a shadow tree", "<p id=h>h</p><p id=o tabindex=0>o</p>", trees, ...events],
  ["the focus in a shadow tree", "<p id=h>h</p><p id=o tabindex=0>o</p>", trees, ...["b", "c", "$('o')", "c"].map((one) => `${one}.focus(); say([document.activeElement, root.activeElement, inner.activeElement].map(who)); say([h, i, b, c].map((at) => [at.matches(':focus'), at.matches(':focus-visible'), at.matches(':focus-within')]).join())`),
    "key a", "h.blur()", "b.focus()", "b.blur()"],
  ["a modal dialog", "<button id=before>b</button><dialog id=d><p>text</p><button id=x>x</button><input id=i></dialog><button id=after>a</button>",
    "$('before').focus()", "$('d').showModal(); say('now ' + document.activeElement.id)", "key Escape", "$('d').showModal()", "click 3,3", "click #i", "key Escape",
    "$('d').oncancel = (e) => e.preventDefault(); $('d').showModal()", "key Escape", "key Escape", "$('d').oncancel = null; $('d').onkeydown = (e) => e.preventDefault()", "key Escape",
    "$('d').onkeydown = null; $('d').close('done'); say('now ' + document.activeElement.id + $('d').returnValue)", "$('d').show()", "key Escape", "$('after').focus()", "$('d').close()",
    "$('d').addEventListener('beforetoggle', (e) => e.preventDefault(), { once: true }); $('d').showModal()", "$('d').showModal(); $('d').close(); $('d').showModal(); say('again')", "$('d').requestClose('asked'); say($('d').returnValue)"],
  ["with nothing focused before", "<div id=game tabindex=-1>game</div><dialog id=d><button id=x>x</button></dialog>",
    "$('d').showModal()", "$('game').focus(); say(document.activeElement.id)", "click #x", "$('d').close()", "key Enter", "$('d').showModal()", "key Escape", "$('game').focus()", "$('d').showModal()", "key Escape"],
  ["what is focused in a dialog", `<dialog id=a><p>only text</p></dialog><dialog id=b><button id=n>n</button><button id=m autofocus>m</button></dialog>
    <dialog id=c><button id=o disabled>o</button><div hidden><button id=q>q</button></div><div id=t tabindex=-1>t</div><button id=u>u</button></dialog><dialog id=e><p>text</p></dialog>`,
    "$('a').showModal()", "$('b').showModal()", "key Escape", "$('c').showModal()", "$('b').showModal()", "$('c').close()", "$('b').close()", "$('a').close()", "$('e').show()", "$('e').close()"],
  ["dialogs one above another", "<dialog id=a><button id=x>x</button></dialog><dialog id=b><button id=y>y</button></dialog><button id=z>z</button>",
    "$('z').focus()", "$('b').showModal(); $('a').showModal()", "key Escape", "$('a').showModal()", "$('b').close(); $('b').showModal()", "click #y", "$('b').remove()", "click #x"],
  ["a form that closes its dialog", "<dialog id=d><form id=f method=dialog><input id=i><button id=no value=no>no</button><button id=yes value=yes>yes</button></form><form id=h><button id=k formmethod=dialog>k</button></form></dialog>",
    "$('d').showModal()", "click #yes", "say($('d').returnValue)", "$('d').showModal()", "click #i", "type a", "key Enter", "say($('d').returnValue)", "$('d').showModal()", "click #k", "say($('d').returnValue)",
    "$('f').onsubmit = (e) => e.preventDefault(); $('d').showModal()", "click #yes"],
  ["details", `<details id=t><summary id=s>s <input type=checkbox id=c><b id=b>b</b><label id=l>l</label></summary><p id=q>x</p></details>
    <details id=u name=g><summary id=us>u</summary>u</details><details id=w name=g><summary id=ws>w</summary>w</details>`,
    "click #b", "click #q", "click #c", "click #l", "$('s').onclick = (e) => e.preventDefault()", "click #b", "$('s').onclick = null; $('t').open = true; $('t').open = false; $('t').open = true; say('now')",
    "$('s').focus()", "key Enter", "key Space", "click #us", "click #ws", "$('us').click(); say('now ' + $('u').open + $('w').open)", "$('u').toggleAttribute('open'); $('w').setAttribute('open', '')"],
  ["a form", form, stay, "click #g", "click #i", "type a", "key Enter", "key Enter", "$('j').focus()", "click #r", "say($('i').value)", "click #p",
    "$('i').onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); }; $('i').focus()", "type b", "key Enter", "$('i').onkeydown = null; $('g').disabled = true", "key Enter", "$('g').disabled = false; $('g').onclick = (e) => e.preventDefault()", "key Enter",
    "$('g').onclick = null; $('f').requestSubmit(); say('now'); $('f').requestSubmit($('g')); $('g').click(); say('now')", "$('i').value = 'x'", "type y", "$('i').value = ''", "key Enter", "$('i').value = 'x'", "key Enter", "type y", "key Enter", "type z", "$('i').value = 'new'", "$('j').focus()", "$('i').focus()", "key Control+Enter", "key Shift+Enter",
    "$('g').focus()", "key Enter", "key Space", "key Control+Enter", "$('g').onkeydown = (e) => e.preventDefault()", "key Space", "key Enter"],
  ["where a key goes that moves the focus", form, stay, "$('i').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') $('g').focus() }; $('i').focus()", "key Enter", "$('g').onkeydown = () => $('j').focus()", "key Enter", "key Space"],
  ["fields without a button", "<form id=f><input id=i></form><form id=h><input id=k><input id=l><input id=m type=checkbox></form><input id=n><textarea id=o></textarea><form id=v><textarea id=w></textarea></form>", stay,
    "click #i", "key Enter", "click #k", "type a", "key Enter", "click #n", "type a", "key Enter", "$('o').focus()", "type a", "key Enter", "click #w", "key Enter", "$('m').focus()", "key Space", "key Enter"],
  ["other fields", "<form id=f><input id=i type=number value=3><input id=c type=checkbox><input id=e type=radio name=e><select id=s><option>a<option>b</select><input id=a type=range><input id=g type=submit value=go></form><button id=o form=f>o</button>", stay,
    "click #i", "type 5", "key Enter", "$('c').focus()", "key Space", "key Enter", "$('e').focus()", "key Space", "key Enter", "$('a').focus()", "key ArrowRight", "key Enter", "click #o", "$('g').remove()", "key Enter"],
  ["what a click in another thing does", `<a id=a href=#one tabindex=0><button id=b type=button>b</button><span id=i>i</span></a><form id=f><a id=c href=#two tabindex=0><button id=d>d</button></a></form>
    <details id=t><summary id=s><a id=e href=#three tabindex=0>e</a><button id=g>g</button> s</summary>x</details><details id=u><p id=p>p</p><summary id=v>v</summary><summary id=w>w</summary></details>`, stay,
    "click #i", "say(location.hash)", "location.hash = ''", "click #b", "say(location.hash)", "click #d", "say(location.hash)", "click #e", "say(location.hash)", "click #g", "click #v", "click #w", "$('a').focus()", "location.hash = ''", "key Enter", "say(location.hash)"],
  ["a button that hides itself", "<div id=w><button id=b>b</button></div>", "$('b').onclick = () => { $('w').style.display = 'none'; }", "click #b", "key Space"],
  ["the page changes around what is open", `<div id=w><p>one</p><section id=q><dialog id=d><input id=i><input id=j></dialog></section><details id=t><summary id=s>s</summary>x</details><input id=k></div>`,
    "click #s", "$('d').showModal()", "type ab", "$('w').prepend(document.createElement('p'))", "type c", "say($('i').value)", "$('q').prepend(document.createElement('p'), 'text')", "type d", "$('d').prepend(document.createElement('p'))", "type e", "$('w').firstChild.remove()", "type f", "say($('i').value)", "key Escape",
    "click #k", "type g", "$('w').prepend($('t'))", "type h", "$('q').before(document.createElement('p')); $('q').remove()", "type i", "say($('k').value)"],
  ["a listener that moves the focus", "<input id=i><input id=j><input id=k>", "$('i').addEventListener('change', () => $('k').focus(), { once: true })", "click #i", "type a", "$('j').focus(); say(document.activeElement.id)", "type b", "say($('k').value)",
    "$('k').addEventListener('blur', () => $('i').focus(), { once: true })", "$('j').focus()", "type c", "$('i').addEventListener('change', () => { $('j').disabled = true; })", "$('j').focus()"],
  ["what cannot have the focus", "<input id=i><p id=p>p</p><canvas id=c></canvas><label id=l>l</label><a id=a>a</a><input id=h type=hidden><details id=t open><summary id=s>s</summary><summary id=u>u</summary></details><dialog id=d>d</dialog>",
    "$('i').focus()", ...["p", "c", "l", "a", "h", "t", "u", "d"].map((id) => `$('${id}').focus()`), "document.body.focus()", "$('p').setAttribute('tabindex', 'x'); $('p').focus()",
    "$('p').tabIndex = -1; $('p').focus()", "document.body.focus()", "$('c').tabIndex = 0; $('c').focus()", "$('s').focus()", "$('d').show()", "$('i').focus()", "$('d').focus()"],
  ["the body with a tabindex", "<input id=i><input id=j><dialog id=d><button id=x>x</button></dialog>",
    "for (const type of ['focus', 'blur']) for (const el of [document.body, $('i'), $('j')]) el.addEventListener(type, (e) => { if (e.target === el) say([el, e.relatedTarget, document.activeElement].map((one) => one && (one.id || one.localName))); })",
    "document.body.focus()", "document.body.blur()", "$('i').focus()", "document.body.focus()", "document.body.tabIndex = 0; document.body.focus()", "say(document.body.matches(':focus'))", "document.body.focus()", "$('j').focus()", "say(document.body.matches(':focus'))",
    "document.body.focus()", "document.body.blur()", "say(document.body.matches(':focus'))", "document.body.focus()", "$('i').focus()", "type a", "say($('i').value)",
    ...["document.body.focus()", "document.body.blur()"].flatMap((first) => ["showModal", "show"].flatMap((how) => [first, `$('d').${how}()`, "$('d').close()", "say(document.body.matches(':focus'))"])),
    "document.body.focus()", "$('d').showModal()", "key Escape", "say(document.body.matches(':focus'))",
    ...["document.body.focus()", "document.body.blur()", "$('i').focus()"].flatMap((first) => [first, "say([document.documentElement, document.body, $('i')].map((el) => el.matches(':focus-within')))"])],
  ["what is inert", "<div id=w inert><button id=x>x</button></div><button id=y>y</button><button id=z disabled>z</button>", "$('y').focus()", "$('x').focus()", "$('z').focus()", "$('w').inert = false; $('x').focus()"],
  ["what is refused", "<form id=f><button id=b>b</button></form><button id=c>c</button><button id=e form=f type=button>e</button><dialog id=d></dialog><dialog id=g></dialog>", stay, `
    const the = (name, run) => { try { say(name + ' ' + (run() ?? 'ok')); } catch (e) { say(name + ' ' + e.name); } };
    const d = $('d'), f = $('f'), away = document.createElement('dialog'), loose = document.createElement('form');
    the('close', () => d.close()); the('showModal', () => d.showModal()); the('twice', () => d.showModal()); the('show', () => d.show()); the('close', () => d.close());
    the('show', () => d.show()); the('twice', () => d.show()); the('showModal', () => d.showModal()); the('close', () => d.close()); the('away', () => away.showModal()); the('away', () => away.show()); say(away.open);
    the('other form', () => f.requestSubmit($('c'))); the('no submit button', () => f.requestSubmit($('e'))); the('no button', () => f.requestSubmit(f)); the('null', () => f.requestSubmit(null));
    loose.addEventListener('submit', () => say('loose')); the('loose', () => loose.requestSubmit());
    say([new ToggleEvent('x').oldState, new ToggleEvent('x', { newState: 'open' }).newState, 'ontoggle' in d, 'onbeforetoggle' in d, 'oncancel' in d, 'requestClose' in d].join())`],
];
// (Without a keyboard, and the page does not follow where the view has the focus.)
const taps: Scene[] = [
  ["on a phone: a dialog", `<button id=a>a</button><dialog id=d style="padding: 20px"><p>some <b>text</b></p><button id=x>x</button></dialog>`, "$('d').onclick = (e) => { if (e.target === $('d')) $('d').close('beside'); }; $('a').onclick = () => $('d').showModal()",
    "tap #a", "tap b", "tap #x", "tap 5,500", "say($('d').returnValue)", "$('a').onclick = () => $('d').show()", "tap #a", "tap b", "$('d').close()"],
  ["on a phone: a form", `<form id=f><input id=i value=x><input id=c type=checkbox><button id=g>go</button><button id=r type=reset>r</button><input id=s type=submit></form><dialog id=d><form id=h method=dialog><button id=k value=yes>k</button></form></dialog>`,
    "$('f').addEventListener('submit', (e) => e.preventDefault())", "tap #g", "tap #s", "$('i').value = 'y'", "tap #r", "say($('i').value)", "tap #c", "$('d').showModal()", "tap #k", "say($('d').returnValue)"],
  ["on a phone: the page changes around a dialog", `<div id=w><p>one</p><dialog id=d><button id=x>x</button></dialog></div>`, "$('d').showModal()", "$('w').prepend(document.createElement('p'))", "tap #x", "$('d').prepend(document.createElement('p'))", "tap #x", "$('d').close()"],
  ["on a phone: the page changes above a dialog", `<div id=w><p>one</p><div><dialog id=d><button id=x>x</button></dialog></div></div>`, "$('d').showModal()", "$('w').prepend(document.createElement('div'))", "tap #x", "$('d').close()"],
  ["on a phone: details and links", `<details id=t><summary id=s>s</summary><p id=p>text</p></details><a id=l href=#one>l</a>`, "tap #s", "tap #p", "tap #l", "say(location.hash)", "$('s').onclick = (e) => e.preventDefault()", "tap #s", "$('s').onclick = null", "tap #s"],
];

// (The browser tells the end of a dialog as `close` and `toggle` in either order.)
const TYPES = ["keydown", "keyup", "click", "submit", "reset", "change", "input", "toggle", "beforetoggle", "cancel", "close"], FOCUS = ["focus", "blur"];
/** Runs in both pages: writes down the events of every element that has an id, `!` where one cannot be prevented, `^` where it bubbles and `?` where it is a script's. */
const listen = (types: string[]) => `globalThis.heard = []; globalThis.say = (what) => { heard.push(String(what)); }; globalThis.$ = (id) => document.getElementById(id);
  for (const el of document.querySelectorAll("[id]")) for (const type of ${JSON.stringify(types)}) el.addEventListener(type, (e) => { if (e.target === el) say(el.id + ":" + e.type +
    (e.submitter ? "/" + e.submitter.id : "") + (e.newState ? "/" + e.oldState + ">" + e.newState : "") + (e.cancelable ? "" : "!") + (e.bubbles ? "^" : "") + (e.isTrusted ? "" : "?")); });`;
const ids = (list: string) => `Array.from(document.querySelectorAll(${JSON.stringify(list)}), (el) => el.id).join()`;
const shown = `${ids("[open]")}, ${ids(":modal")}`, active = "document.activeElement.id || document.activeElement.nodeName";

async function act(view: Page, run: (script: string) => unknown, turn: () => Promise<unknown>, step: string) {
  const [, how, what] = /^(click|tap|key|type) (.+)$/.exec(step) ?? [];
  if (how === "key") {
    const [key, ...held] = what.split("+").reverse();
    for (const one of held) await view.keyboard.down(one);
    await view.keyboard.down(key);
    await turn();
    for (const one of [key, ...held]) await view.keyboard.up(one);
  }
  else if (how === "type") await view.keyboard.type(what);
  else if (how) await (/^\d/.test(what) ? view[how === "tap" ? "touchscreen" : "mouse"][how as "tap"](...what.split(",").map(Number) as [number, number]) : view[how as "tap" | "click"](what, { timeout: 3000 }));
  else await run(`{ ${step}\n}`);
}
const browser = await launch(), show = process.argv.includes("--show");
let steps = 0;
const wrong: string[] = [];
const left = [...scenes, ...taps];
async function run(scene: Scene) {
  const [name, body, ...script] = scene, phone = taps.includes(scene), state = phone ? shown : `${active}, ${shown}`, types = phone ? TYPES : [...TYPES, ...FOCUS];
  const own = await blank(browser, phone);
  await own.goto("http://localhost/");
  await own.evaluate((html) => { document.body.innerHTML = html; }, body);
  const page = await (phone ? joinedPhone : joined)(browser, `<html><head></head><body>${body}</body></html>`), local = (code: string) => page.run(code), there = (code: string) => own.evaluate(code);
  await page.turn(true);
  local(listen(types));
  await there(listen(types));
  for (const step of script) {
    steps++;
    const rest = () => own.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 20))));
    await act(own, there, rest, step);
    await rest();
    try { await act(page.view, local, page.turn, step); } catch (e) { wrong.push(`${name}: ${step}\n    ours: ${(e as Error).message.split("\n")[0]}`); break; }
    for (let i = 0; i < 3; i++) await page.turn();
    const is = `[heard.splice(0).join(" ").replace(/(\\w+:toggle\\S+) (\\w+:close!\\??)/g, "$2 $1"), ${state}]`, should: any = await there(is), ours: any = Array.from(local(is) as any), view: any = await page.view.evaluate(`[${state}]`);
    const same = JSON.stringify(ours) === JSON.stringify(should) && JSON.stringify(view) === JSON.stringify(should.slice(1));
    if (show || !same) say(`${JSON.stringify(should)}${same ? "" : `\n    ours ${JSON.stringify(ours)}\n    view ${JSON.stringify(view)}`}`);
    function say(what: string) { (same ? console.log : (line: string) => wrong.push(line))(`${name}: ${step.trim().slice(0, 90)}\n    ${what}`); }
  }
  await Promise.all([own.close(), page.view.close()]);
}
// (Every page is a process of its own.)
await Promise.all(Array.from({ length: 6 }, async () => { for (let scene; (scene = left.shift());) await run(scene); }));
await browser.close();
assert.equal(wrong.length, 0, `\n${wrong.join("\n")}\n${wrong.length} of ${steps} steps are not as in the browser`);
console.log(`Forms, details and dialogs passed: ${steps} steps are as in the browser`);
