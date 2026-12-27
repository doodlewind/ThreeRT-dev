// What a script reads of how a page looks, and when: the same pages with the same scripts in an installed browser by itself,
// and in the page model joined to its view (tools/three/test/browser/view.ts). Every value has to be the same.
// Usage: node tools/check-dom-layout.ts [--show] [scene]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compare, type Files, type Scene } from "./three/test/browser/compare.ts";

const page = (css: string, body: string) => `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`;
const box = `const box = (el) => { const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height, r.top, r.left, r.right, r.bottom, el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight,
  el.clientLeft, el.clientTop, el.clientWidth, el.clientHeight, el.scrollLeft, el.scrollTop, el.scrollWidth, el.scrollHeight, el.offsetParent && (el.offsetParent.id || el.offsetParent.localName)]; };`;
const list = "#log { width: 200px; height: 100px; overflow: auto; border: 3px solid; padding: 5px } #log div { height: 30px; margin: 2px }";
const scenes: Scene[] = [
  ["boxes", page("body { margin: 10px } #a { position: relative; width: 50%; padding: 4px 7px; border: 2px solid; font: 16px Arial } #b { position: absolute; right: 5px; top: 3.5px } #n { display: none } #r { transform: rotate(30deg); width: 40px }",
    "<div id=a>some text <span id=b>b</span><span id=s>span</span></div><p id=p>p</p><i id=n>n</i><div id=r>r</div><svg id=g width=50 height=20><rect id=q x=5 y=6 width=20 height=10 /></svg><canvas id=c width=30 height=20></canvas>"),
    ...["a", "b", "s", "p", "n", "r", "c"].map((id) => `say(box($('${id}')))`), "say(box(document.body)); say(box(document.documentElement))",
    "for (const id of ['g', 'q']) { const r = $(id).getBoundingClientRect(); say([r.x, r.y, r.width, r.height, $(id).clientWidth, $(id).offsetWidth]) }", "say(JSON.stringify($('a').getBoundingClientRect()))",
    "say(Array.from($('a').getClientRects(), (r) => JSON.stringify(r)).join()); say($('n').getClientRects().length)"],
  ["right after a change", page("#a { font: 20px Arial; display: inline-block } .big { width: 300px } .off { display: none }", "<div id=a>text</div><ul id=u></ul>"),
    "say(box($('a'))); $('a').textContent = 'a much longer text'; say(box($('a')))", "$('a').className = 'big'; say($('a').offsetWidth); $('a').className = 'off'; say($('a').offsetWidth); $('a').className = ''; say($('a').offsetWidth)",
    "$('a').style.width = '77px'; say($('a').offsetWidth); $('a').style.width = '78px'; say($('a').offsetWidth); $('a').style.cssText = ''; say($('a').offsetWidth)",
    "for (let i = 0; i < 5; i++) { const li = document.createElement('li'); say(box(li)); li.textContent = 'item ' + i; $('u').append(li); say(box(li)); } say(box($('u')))",
    "$('u').innerHTML = '<li>one<li>two'; say($('u').offsetHeight); $('u').lastChild.remove(); say($('u').offsetHeight); $('u').remove(); say(box($('u') ?? document.body))",
    "const s = document.createElement('style'); s.textContent = '#a { padding: 9px }'; document.head.append(s); say(box($('a'))); s.sheet.insertRule('#a { border: 1px solid }'); say(box($('a'))); s.remove(); say(box($('a')))",
    "$('a').hidden = true; say($('a').offsetParent?.localName); $('a').hidden = false; say($('a').offsetParent.localName)"],
  ["the text of an element", page("body { font: 15px Arial; width: 200px }", "<p id=p>some text <b>bold</b> and some more text that goes on for lines</p>"),
    "const r = document.createRange(); r.selectNodeContents($('p')); const b = r.getBoundingClientRect(); say([b.x, b.y, b.width, b.height, r.getClientRects().length])",
    "const r = document.createRange(); r.selectNodeContents($('p').firstChild); say(r.getBoundingClientRect().width); r.selectNodeContents($('p').lastChild); say([r.getBoundingClientRect().width, r.getClientRects().length])",
    "$('p').append('and', ' three'); const r = document.createRange(); for (const text of $('p').childNodes) if (text.nodeType === 3) { r.selectNodeContents(text); const b = r.getBoundingClientRect(); say([b.x, b.y, b.width].map(Math.round)); }"],
  ["styles", page(":root { --main: #ff8000; --gap:  4px } body { background: rgb(1, 2, 3); color: red; overflow: auto } #a { width: 50%; margin: 1em; font-size: 20px; transform: translate(10px, 5px) } #a::after { content: 'x'; height: 12px; display: block } .t { color: blue; opacity: .5 } @media (min-width: 100px) { #a { z-index: 3; position: relative } }",
    "<div id=a style='padding-left: 3px'>a</div><b id=b class=t>b</b>"),
    "const s = getComputedStyle($('a')); say([s.width, s.marginTop, s.fontSize, s.transform, s.display, s.zIndex, s.paddingLeft, s['padding-left'], s.color, s.getPropertyValue('margin-left'), s.nothing, s.getPropertyValue('nothing')])",
    "const s = getComputedStyle(document.documentElement); say([s.getPropertyValue('--main'), s.getPropertyValue('--gap'), s.getPropertyValue('--none')])",
    "const s = getComputedStyle(document.body); say([s.backgroundColor, s.overflow, s.overflowY, s.marginTop, s.color, s.touchAction, s.background]); say(document.body.offsetWidth)",
    "document.body.style.background = 'blue'; say(getComputedStyle(document.body).backgroundColor); document.body.style.transition = 'background 1s'; say(getComputedStyle(document.body).backgroundColor)",
    "const s = getComputedStyle($('b')); say([s.color, s.opacity]); $('b').className = ''; say([s.color, s.opacity]); document.documentElement.style.setProperty('--main', 'green'); say(getComputedStyle($('b')).getPropertyValue('--main'))",
    "const s = getComputedStyle($('a'), '::after'); say([s.content, s.height, s.display])", "const s = getComputedStyle($('a')); say([s.length, s[0], s.item(3), Array.from(s).length, s.cssText, 'color' in s, 'nothing' in s])",
    "try { getComputedStyle($('a')).color = 'red'; say('set'); } catch (e) { say(e.name); } try { getComputedStyle($('a')).setProperty('color', 'red'); } catch (e) { say(e.name); } try { getComputedStyle(null); } catch (e) { say(e.name); }",
    "const s = getComputedStyle(document.createElement('div')); say([s.color, s.display, s.length])"],
  ["scrolling", page(list, "<div id=log></div><div id=w style='width: 100px; overflow: auto'><div style='width: 400px'>wide</div></div>"),
    "for (const type of ['scroll', 'scrollend']) $('log').addEventListener(type, (e) => { if (type === 'scroll' || !globalThis.ended) say(type + ' ' + $('log').scrollTop + e.bubbles + e.cancelable); globalThis.ended = type === 'scrollend'; })",
    "for (let i = 0; i < 12; i++) { const d = document.createElement('div'); d.textContent = 'line ' + i; d.id = 'l' + i; $('log').append(d); } say(box($('log')))",
    "$('log').scrollTop = $('log').scrollHeight; say($('log').scrollTop)", "$('log').append(document.createElement('div')); say([$('log').scrollTop, $('log').scrollHeight])",
    "$('log').scrollTop = 1e9; $('log').append(document.createElement('div')); say([$('log').scrollTop, $('log').scrollHeight])", "$('log').scrollTo(0, 20); say($('log').scrollTop); $('log').scrollBy({ top: 15 }); say($('log').scrollTop); $('log').scroll({ top: 5, behavior: 'instant' }); say($('log').scrollTop)",
    "$('l9').scrollIntoView(); say($('log').scrollTop); $('l3').scrollIntoView({ block: 'center' }); say($('log').scrollTop); $('l3').scrollIntoView({ block: 'nearest' }); say($('log').scrollTop)",
    "$('w').scrollLeft = 50; say([$('w').scrollLeft, $('w').scrollWidth]); $('w').scrollLeft = '60'; say($('w').scrollLeft); $('w').scrollLeft = -5; say($('w').scrollLeft)", "say(box($('l3')))", "$('log').scrollTop = 0; $('log').scrollTop = 40; say($('log').scrollTop)", "$('l11').tabIndex = 0; $('l11').focus({ preventScroll: true }); say($('log').scrollTop); $('l11').blur(); $('l11').focus(); say($('log').scrollTop)"],
  ["what is where", page("body { margin: 0 } div { position: absolute } #a { left: 10px; top: 10px; width: 100px; height: 100px } #b { left: 50px; top: 50px; width: 100px; height: 100px } #c { left: 60px; top: 60px; width: 10px; height: 10px; pointer-events: none }", "<div id=a><i id=i>i</i></div><div id=b><div id=c></div></div>"),
    "for (const [x, y] of [[20, 90], [70, 70], [12, 14], [400, 400], [-1, 5], [5000, 5]]) say(document.elementFromPoint(x, y)?.id || document.elementFromPoint(x, y)?.localName)", "say(document.elementsFromPoint(70, 70).map((el) => el.id || el.localName))",
    "$('b').hidden = true; $('b').style.display = 'none'; say(document.elementFromPoint(70, 70).id)"],
  ["a sheet in a file", `<!doctype html><html><head><link rel=stylesheet href="sheet.css"></head><body><div id=a>a</div></body></html>`, "say(box($('a'))); say(getComputedStyle($('a')).color)"],
  // (What counts for the window comes from the root, or else from the body, which then has nothing itself.)
  ...["", "body { overflow: hidden }", "html, body { overflow: hidden; height: 100% }", "html { overflow: hidden } body { margin: 0 }", "body { overflow: auto; height: 50% }", "html { overflow: scroll; scrollbar-width: none } body { overflow: hidden auto }"].map((css): Scene =>
    [`a page with ${css || "nothing"}`, page(css, "<p id=a>a</p><p id=b style='margin: 40px 0'>b</p>"), "for (const el of [document.documentElement, document.body, $('a'), $('b')]) say(box(el))",
      "for (const el of [document.documentElement, document.body]) say(['overflowX', 'overflowY', 'marginTop', 'height'].map((name) => getComputedStyle(el)[name]))", "document.documentElement.style.overflow = 'clip'; say(box(document.body)); document.documentElement.style.overflow = ''; say(box(document.body))"]),
  ["in a shadow tree", page("#h { width: 50% }", "<div id=h><span id=s>slotted</span></div>"), "$('h').attachShadow({ mode: 'open' }).innerHTML = '<style>p { padding: 6px; width: 40% }</style><p>inside <slot></slot></p>'; const p = $('h').shadowRoot.querySelector('p'); say(box(p)); say(box($('s'))); say(getComputedStyle(p).paddingLeft)",
    "const p = $('h').shadowRoot.querySelector('p'); p.style.width = '33px'; say(p.offsetWidth); p.firstChild.data = 'a longer text here'; say(p.offsetHeight); say(document.elementFromPoint(15, 30).id)"],
  ["controls", page("", "<button id=b>button</button><input id=i value=text><select id=s><option>one<option>a longer one</select><textarea id=t rows=3></textarea><input id=c type=checkbox><details id=d><summary id=m>more</summary><p id=p>text</p></details><dialog id=g>dialog</dialog><progress id=o></progress><fieldset id=f><legend>l</legend>f</fieldset>"),
    ..."bistcdmpgof".split("").map((id) => `say(box($('${id}')))`), "$('d').open = true; say(box($('p'))); $('d').open = false; say(box($('d')))", "$('g').showModal(); say(box($('g'))); say(getComputedStyle($('g'), '::backdrop').position); $('g').close(); say(box($('g')))", "$('s').selectedIndex = 1; $('t').value = 'a\\n'.repeat(20); say($('t').scrollHeight)"],
  ["a font", page("@font-face { font-family: Face; src: url(ab.woff2) } #a { font: 40px Face, Arial; display: inline-block }", "<div id=a>ABAB</div>"), "await document.fonts.load('40px Face'); say($('a').offsetWidth)", "const f = new FontFace('Two', 'url(two.woff2)'); document.fonts.add(await f.load()); $('a').style.font = '30px Two, Arial'; say($('a').offsetWidth)"],
  ["where files are", page("#a { background: url(picture.svg) } #b { font: 40px Arial; display: inline-block }", "<div id=a>a</div><div id=b>ABAB</div><img id=i>"),
    "globalThis.at = (id, name = 'background-image') => say(getComputedStyle($(id)).getPropertyValue(name).replaceAll(location.origin, '')); at('a')", "globalThis.url = (name) => new URL(name, location.href).href; $('b').style.backgroundImage = `url(${url('picture.svg')})`; at('b')",
    "$('a').style.cssText = '--it: url(' + url('x.svg') + ')'; at('a', '--it'); $('a').style.backgroundImage = getComputedStyle($('b')).backgroundImage; at('a'); document.body.style.backgroundImage = $('a').style.backgroundImage; say(getComputedStyle(document.body).backgroundImage === getComputedStyle($('b')).backgroundImage)",
    "$('i').srcset = url('picture.svg') + ' 1x, ' + url('picture.svg?2') + ' 2x'; await new Promise((done) => setTimeout(done, 100)); say($('i').width > 0)", "const s = document.createElement('style'); s.textContent = `@font-face { font-family: Face; src: url(\"${url('ab.woff2')}\") }`; document.head.append(s); $('b').style.fontFamily = 'Face, Arial'; await document.fonts.load('40px Face'); say($('b').offsetWidth)"],
  ["nothing but a canvas", "<!doctype html><html><head><style>body { margin: 0; color: red } canvas { width: 100%; height: 100% }</style></head><body><canvas id=c></canvas></body></html>", "say(getComputedStyle(document.body).color)"],
  ["images", page("#i { height: 40px }", `<img id=i src="picture.svg"><img id=j src="picture.svg" width=12>`), "await new Promise((done) => setTimeout(done, 100))", "say([$('i').width, $('i').height, $('j').width, $('j').height])", "$('i').style.width = '90px'; say([$('i').width, $('i').height])"],
  ["sizes that change", page("#a { width: 100px; padding: 5px; border: 1px solid } #n { width: 0; height: 0 } #w { width: 50% }", "<div id=a>text</div><div id=n></div><div id=w>w</div>"),
    "globalThis.tell = (name) => (list) => say(name + JSON.stringify(list.map((e) => [e.target.id, e.contentRect, e.borderBoxSize[0].inlineSize, e.contentBoxSize[0].blockSize, e.devicePixelContentBoxSize[0].inlineSize])))",
    "globalThis.one = new ResizeObserver(tell('one')); one.observe($('a')); one.observe($('n')); one.observe($('w'))", "globalThis.two = new ResizeObserver(tell('two')); two.observe($('a'), { box: 'border-box' })", "$('a').style.width = '120px'",
    "$('a').style.padding = '8px'", "$('n').style.width = '7px'; $('a').style.width = '100px'; $('a').style.width = '120px'", "$('n').textContent = 'n'; one.unobserve($('a')); $('a').style.width = '90px'", "globalThis.gone = $('n'); gone.remove()", "document.body.append(gone)", "globalThis.away = document.createElement('p'); away.id = 'away'; one.observe(away)", "away.style.display = 'none'; document.body.append(away)", "away.style.display = ''", "const q = document.createElement('section'); document.body.append(q); q.append($('w'))", "$('w').style.width = '11px'", "one.disconnect(); $('w').style.width = '10px'", "two.observe($('a'), { box: 'border-box' })"],
  ["what is in sight", page("#v { width: 100px; height: 100px; overflow: auto } #v div { height: 90px } #out { position: absolute; left: -500px }", "<div id=v><div id=a>a</div><div id=b>b</div><div id=c>c</div></div><p id=out>out</p>"),
    "globalThis.tell = (name) => (list) => say(name + JSON.stringify(list.map((e) => [e.target.id, e.isIntersecting, e.intersectionRatio, e.boundingClientRect, e.intersectionRect])))",
    "globalThis.one = new IntersectionObserver(tell('one')); one.observe($('a')); one.observe($('out'))", "globalThis.two = new IntersectionObserver(tell('two'), { root: $('v'), threshold: [0, .5, 1] }); for (const id of 'abc') two.observe($(id))",
    "$('v').scrollTop = 60", "$('v').scrollTop = 100", "two.unobserve($('a')); $('v').scrollTop = 0", "$('out').style.left = '0px'", "$('b').remove()", "one.disconnect(); $('out').style.left = '-500px'"],
];

const font = readFileSync(join(import.meta.dirname, "../runtime/crates/canvas2d-core/tests/fonts/ab.woff2"));
const files = {
  "/ab.woff2": ["font/woff2", font, 100], "/two.woff2": ["font/woff2", font, 100],
  "/sheet.css": ["text/css", "#a { width: 123px; color: rgb(9, 8, 7) }", 60], "/picture.svg": ["image/svg+xml", `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="30"><rect width="60" height="30"/></svg>`],
} satisfies Files;
const { steps, asks } = await compare(scenes, {
  files, before: box, prepare({ g }) {
    const faces: string[] = [];
    Object.assign(g.__native.c2d, { decodeFont: (_: unknown, done?: (id: number) => void) => done?.(1) ?? 1, addFont: (family: string) => faces.push(family), removeFont: (id: number) => { delete faces[id - 1]; }, setFontFile() {},
      fontsFor: (font: string) => faces.flatMap((family, i) => font.includes(family) ? i + 1 : []) });
  },
  // (Several observers are told in any order.)
  anyOrder: (step, lines) => /Observer|scrollTop|remove/.test(step) && !!lines[0]?.includes("[["),
});
console.log(`Layout reads passed: ${steps} steps are as in the browser, with ${asks} questions`);
process.exit();
