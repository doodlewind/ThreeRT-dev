// Where an event goes, and what a listener is told of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { page } from "./browser/page.ts";

test("an event leaves a shadow tree if it is composed, and has the host as its target there", () => {
  const { run } = page("<!doctype html><html><body><p id=a>a</p></body></html>");
  run("globalThis.said = []; globalThis.say = (...what) => said.push(what.join(' ')); globalThis.$ = (id) => document.getElementById(id);");
  run(`const root = $('a').attachShadow({ mode: 'open' }); root.innerHTML = '<b>b</b>'; const b = root.querySelector('b');
    for (const [name, at] of Object.entries({ b, root, host: $('a'), body: document.body, window })) for (const capture of [false, true])
      at.addEventListener('it', function (e) { say(name, capture ? 'down' : 'up', e.eventPhase, e.target === b ? 'inner' : e.target.id, this === at && e.currentTarget === at); }, capture);
    b.dispatchEvent(new Event('it', { bubbles: true })); say('-'); b.dispatchEvent(new Event('it', { composed: true })); say('-'); b.dispatchEvent(new Event('it', { composed: true, bubbles: true }))`);
  const down = ["window down 1 a true", "body down 1 a true", "host down 2 a true", "root down 1 inner true", "b down 2 inner true"], up = ["b up 2 inner true", "root up 3 inner true", "host up 2 a true", "body up 3 a true", "window up 3 a true"];
  assert.deepEqual(Array.from(run("said")), [...down.slice(3), ...up.slice(0, 2), "-", ...down, up[0], up[2], "-", ...down, ...up]);
});

test("the window is the target of its own events, by every name", () => {
  const { run } = page();
  assert.equal(run("{ let seen = []; window.addEventListener('it', function (e) { seen.push(this === window, e.target === window); }); addEventListener('it', (e) => seen.push(e.currentTarget === window)); onstorage = () => seen.push('storage'); dispatchEvent(new Event('it')); window.dispatchEvent(new Event('storage')); onstorage = null; self.dispatchEvent(new Event('storage')); seen.join(); }"),
    "true,true,true,storage");
});

// (All cases are compared with a browser: tools/check-dom-actions.ts.)
const tree = `globalThis.said = []; globalThis.h = document.getElementById('h'); globalThis.o = document.getElementById('o'); globalThis.root = h.attachShadow({ mode: 'open' }); root.innerHTML = '<b id=b tabindex=0>b</b><b id=c tabindex=0>c</b><p id=i></p>';
  globalThis.inner = root.getElementById('i').attachShadow({ mode: 'closed' }); inner.innerHTML = '<b id=x>x</b>'; globalThis.b = root.getElementById('b'); globalThis.c = root.getElementById('c'); globalThis.x = inner.firstChild;
  globalThis.who = (at) => at === null ? 'none' : at === window ? 'window' : at === document ? 'document' : at.host?.id ? 'in ' + at.host.id : at.id || at.localName;`;
const shadowed = () => { const model = page("<!doctype html><html><body><p id=h>h</p><p id=o tabindex=0>o</p></body></html>"); model.run(tree); return model; };

test("what is in a shadow tree is not told outside, neither during an event nor after it", () => {
  const { run } = shadowed();
  assert.equal(run("[{}, { composed: true }].map((how) => { const e = new Event('it', how); b.dispatchEvent(e); return who(e.target) + e.composedPath().length; }).join()"), "none0,h0");
  // One that is stopped before it goes is heard by nobody, and the next time it is.
  assert.equal(run("{ let n = 0; const e = new Event('it'); o.addEventListener('it', () => n++); e.stopPropagation(); o.dispatchEvent(e); const before = n; o.dispatchEvent(e); before + ' ' + n; }"), "0 1");
  // A closed tree is not in the path that others get.
  run("for (const at of [x, b.parentNode, h]) at.addEventListener('it', (e) => said.push(e.composedPath().map(who).join(' '))); x.dispatchEvent(new Event('it', { composed: true, bubbles: true }))");
  assert.deepEqual(Array.from(run("said")), ["x in i i in h h body html document window", "i in h h body html document window", "i in h h body html document window"]);
});

test("the other element of an event is told like its target, and what goes on within a tree stays there", () => {
  const { run } = shadowed();
  run("for (const at of [b, h, o, document]) at.addEventListener('it', (e) => said.push([who(e.currentTarget), who(e.target), who(e.relatedTarget)].join(' ')), at === o); globalThis.go = (from, to) => { const e = new FocusEvent('it', { bubbles: true, composed: true, relatedTarget: to }); from.dispatchEvent(e); said.push(who(e.target) + ' ' + who(e.relatedTarget)); return said.splice(0).join(); }");
  assert.deepEqual([run("go(b, c)"), run("go(b, o)"), run("go(o, b)"), run("go(b, x)"), run("go(h, b)"), run("go(o, o)"), run("go(o, document.body)")],
    ["b b c,none none", "b b o,h h o,document h o,h o", "o o h,document o h,o h", "b b i,none none", "none b", "o o o,document o o,o o", "o o body,document o body,o body"]);
});

test("each tree tells of the focus what is its own", () => {
  const { run } = shadowed();
  run("for (const type of ['focusin', 'focusout']) document.addEventListener(type, (e) => said.push([type, who(e.target), who(e.relatedTarget)].join(' ')))");
  const at = (script: string) => { run(script); return [run("[document.activeElement, root.activeElement].map(who).join()"), run("[h, b, c].map((at) => at.matches(':focus') + (at.matches(':focus-visible') ? ' seen' : '')).join()"), Array.from(run("said.splice(0)")).join()]; };
  assert.deepEqual(["b.focus()", "c.focus()", "o.focus()", "c.focus()", "h.blur()"].map(at), [
    ["h,b", "true,true seen,false", "focusin h none"],
    ["h,c", "true,false,true seen", ""],
    ["o,none", "false,false,false", "focusout h o,focusin o h"],
    ["h,c", "true,false,true seen", "focusout o h,focusin h o"],
    ["body,none", "false,false,false", "focusout h none"]]);
});
