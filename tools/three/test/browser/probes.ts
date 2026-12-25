// What elements answer in a browser. Each line runs alone, in a page of its own making: `t(markup)` puts markup into the
// page and gives its first element, `all(call)` is what a call gives or throws, `said(e)` an element's attributes.
export const probes = String.raw`
(e => [e.length, e.selectedOptions.length, e.add(new Option("c", "3"), e.options[1]), e.options.length, e.options[1].value, e.add(new Option("d", "4")), e.length, e.lastElementChild.value, e.value = "3", e.selectedOptions[0].text])(t("<select><option value=1>a<option value=2>b</select>"))
[t("<input>").type, t("<input type=RANGE>").type, t("<input type=nonsense>").type, t("<button></button>").type, t("<textarea></textarea>").type, t("<select></select>").type, t("<select multiple></select>").type]
(e => [e.value, e.defaultValue, e.value = "b", e.value, e.defaultValue, e.getAttribute("value"), e.setAttribute("value", "c"), e.value, e.defaultValue])(t("<input value=a>"))
(e => [e.setAttribute("value", "c"), e.value, e.defaultValue = "d", e.value, e.getAttribute("value")])(t("<input value=a>"))
(e => [e.value = null, e.value, e.value = undefined, e.value, e.value = 5, e.value, e.value = "a\nb\r\nc", e.value])(t("<input>"))
(e => [e.value, e.value = "7", e.value, e.getAttribute("value"), e.type = "text", e.value])(t("<input type=checkbox>"))
(e => [e.value, e.value = "x", e.value, e.getAttribute("value")])(t("<input type=hidden value=h>"))
(e => [e.value, e.value = "", e.value, all(() => e.value = "x")])(t("<input type=file>"))
["text", "search", "url", "email", "tel", "password", "number", "range", "color"].map(k => (e => [e.value = " a b \n", e.value])(t("<input type=" + k + ">")))
["5", "05", "-3.5", "1e2", "+5", ".5", "5.", "abc", "", " 5", "1e999"].map(v => (e => (e.value = v, e.value))(t("<input type=number>")))
["#FF00aa", "#fff", "", "#12345g"].map(v => (e => (e.value = v, e.value))(t("<input type=color value='#010203'>")))
["<input type=range>", "<input type=range min=10 max=20>", "<input type=range value=300>", "<input type=range max=1 step=0.1 value=0.33>", "<input type=range min=0 max=1 step=any value=0.123456>", "<input type=range min=20 max=10>", "<input type=range min=-1 max=1 step=.05>", "<input type=range min=1 max=10 step=4 value=9.9>", "<input type=range step=0 value=2.4>", "<input type=range min=0 max=1>", "<input type=range value=abc>"].map(m => t(m).value)
(e => [e.value = 0.7, e.value, e.value = 0.70000001, e.value, e.value = -5, e.value, e.value = "x", e.value, e.max = "0.5", e.value])(t("<input type=range min=0 max=1 step=0.1>"))
(e => [e.valueAsNumber, e.valueAsNumber = 7, e.value, e.value = "", e.valueAsNumber, e.valueAsNumber = NaN, e.value, all(() => e.valueAsNumber = Infinity)])(t("<input type=number value=3>"))
(e => [e.valueAsNumber, all(() => e.valueAsNumber = 4)])(t("<input value=3>"))
(e => [e.stepUp(), e.value, e.stepUp(3), e.value, e.stepDown(2), e.value, e.stepDown(100), e.value])(t("<input type=number value=3 min=0 max=6>"))
(e => [e.stepUp(), e.value, e.stepUp(), e.value, e.stepDown(), e.value])(t("<input type=number step=0.1 value=0.2>"))
(e => [e.stepUp(), e.value, e.stepDown(), e.value])(t("<input type=number min=1 step=5 value=3>"))
(e => [e.stepDown(), e.value])(t("<input type=number min=1 step=5 value=8>"))
[all(() => t("<input>").stepUp()), all(() => t("<input type=number step=any>").stepUp())]
(e => [e.stepUp(), e.value, e.stepDown(20), e.value])(t("<input type=range min=0 max=10 step=3 value=9>"))
(e => [e.checked, e.defaultChecked, e.checked = false, e.checked, e.defaultChecked, e.hasAttribute("checked"), e.defaultChecked = false, e.defaultChecked = true, e.checked])(t("<input type=checkbox checked>"))
(e => [e.setAttribute("checked", ""), e.checked, e.removeAttribute("checked"), e.checked, e.checked = 1, e.checked, e.matches(":checked"), e.matches("[checked]")])(t("<input type=checkbox>"))
(p => { const [a, b, c] = p.children; const on = () => [a.checked, b.checked, c.checked]; return [on(), b.checked = true, on(), a.checked = true, on(), a.checked = false, on(), p.querySelectorAll(":checked").length]; })(t("<p><input type=radio name=g checked><input type=radio name=g><input type=radio name=h checked></p>"))
(p => Array.from(p.querySelectorAll(":checked"), e => e.value))(t("<p><input type=radio name=g value=1 checked><input type=radio name=g value=2 checked><select><option>x<option>y</select></p>"))
(e => { const log = []; e.onclick = v => log.push("click " + e.checked); e.oninput = () => log.push("input " + e.checked); e.onchange = () => log.push("change " + e.checked); e.click(); e.click(); return log; })(t("<input type=checkbox>"))
(e => { const log = []; e.onclick = v => { log.push(e.checked); v.preventDefault(); }; e.onchange = () => log.push("change"); e.click(); return [log, e.checked]; })(t("<input type=checkbox>"))
(p => { const [a, b] = p.children, log = []; p.onchange = v => log.push(v.target.value); b.click(); b.click(); a.click(); return [log, a.checked, b.checked]; })(t("<p><input type=radio name=q value=1 checked><input type=radio name=q value=2></p>"))
(e => { const log = []; e.disabled = true; e.onclick = () => log.push(1); e.click(); return [log, e.checked]; })(t("<input type=checkbox>"))
(e => [e.value, e.defaultValue, e.value = "b", e.textContent, e.defaultValue, e.textContent = "c", e.value, e.textLength])(t("<textarea>a</textarea>"))
(e => [e.textContent = "n", e.value, e.defaultValue = "m", e.value, e.value = "1\r\n2\r3", e.value, e.innerHTML])(t("<textarea>a</textarea>"))
(e => [e.selectionStart, e.selectionEnd, e.selectionDirection, e.setSelectionRange(1, 3), e.selectionStart, e.selectionEnd, e.selectionDirection])(t("<input value=hello>"))
(e => [e.setSelectionRange(1, 3, "backward"), e.selectionDirection, e.setSelectionRange(4, 2), e.selectionStart, e.selectionEnd, e.setSelectionRange(2, 99), e.selectionEnd, e.setSelectionRange(-1, 2), e.selectionStart])(t("<input value=hello>"))
(e => [e.selectionStart = 2, e.selectionStart, e.selectionEnd, e.selectionEnd = 1, e.selectionStart, e.selectionEnd, e.selectionStart = 9, e.selectionStart, e.selectionEnd])(t("<input value=hello>"))
(e => [e.value = "abc", e.selectionStart, e.selectionEnd, e.value = "abc", e.setSelectionRange(1, 1), e.value = "abc", e.selectionStart, e.value = "xy", e.selectionStart])(t("<input value=hello>"))
(e => [e.select(), e.selectionStart, e.selectionEnd, document.activeElement === e])(t("<input value=hello>"))
(e => [e.selectionStart, e.selectionEnd, e.selectionDirection, all(() => e.setSelectionRange(0, 1)), all(() => e.selectionStart = 1), e.select(), document.activeElement === e])(t("<input type=number value=5>"))
[all(() => t("<input>").setSelectionRange()), all(() => t("<input type=checkbox>").setRangeText("x")), t("<input type=email value=a>").selectionStart]
(e => [e.setRangeText("XY", 1, 3), e.value, e.selectionStart, e.selectionEnd, e.setRangeText("__", 0, 0, "select"), e.value, e.selectionStart, e.selectionEnd, e.setRangeText("!", 7, 7, "end"), e.value, e.selectionStart, all(() => e.setRangeText("a", 3, 1))])(t("<input value=hello>"))
(e => [e.setSelectionRange(2, 4), e.setRangeText("LONG"), e.value, e.selectionStart, e.selectionEnd, e.setSelectionRange(5, 5), e.setRangeText("", 0, 2), e.value, e.selectionStart])(t("<textarea>hello</textarea>"))
(f => { const [a, b, c, d] = f.elements; a.value = "9"; b.checked = true; c.value = "z"; d.selectedIndex = 1; const log = []; f.onreset = () => log.push(a.value); f.reset(); return [log, a.value, b.checked, c.value, d.selectedIndex, a.setAttribute("value", "new"), a.value]; })(t("<form><input value=1><input type=checkbox><textarea>t</textarea><select><option>1<option>2</select></form>"))
(f => { f.onreset = v => v.preventDefault(); f.elements[0].value = "9"; f.reset(); return f.elements[0].value; })(t("<form><input value=1></form>"))
(p => [p.children[1].form === p.children[0], p.querySelector("button").form === p.children[0], p.children[2].form, p.children[0].elements.length])(t("<div><form id=ff><button></button></form><input form=ff><input form=none></div>"))
["div", "dialog", "video", "audio", "details", "output", "section", "nonsense", "x-tag", "h2", "ol", "progress", "DIV", "tbody", "summary"].map(n => (e => [e.constructor.name, e.localName, e instanceof HTMLElement, Object.getPrototypeOf(e.constructor.prototype).constructor.name])(document.createElement(n)))
(e => [e instanceof HTMLDivElement, e.firstChild instanceof HTMLVideoElement, e.firstChild instanceof HTMLMediaElement, e.lastChild instanceof HTMLSpanElement, e.cloneNode(true).firstChild.constructor.name])(t("<div><video></video><span></span></div>"))
["dialog", "div", "details", "input"].map(n => ["open", "showModal", "close", "returnValue", "maxLength", "start", "min"].map(p => p in document.createElement(n)))
(e => [e.open, e.returnValue, e.show(), e.open, e.getAttribute("open"), e.close("yes"), e.open, e.returnValue, e.close("no"), e.returnValue, e.showModal(), e.open, e.close(), e.returnValue])(t("<dialog>x</dialog>"))
(e => [e.maxLength, e.minLength, all(() => e.maxLength = -1), e.maxLength = 5, e.maxLength, e.getAttribute("maxlength"), e.maxLength = "7x", e.getAttribute("maxlength"), e.size, all(() => e.size = 0), e.setAttribute("maxLength", 9), e.maxLength])(t("<input>"))
(e => [e.inputMode, e.inputMode = "NUMERIC", e.inputMode, e.getAttribute("inputmode"), e.inputMode = "zz", e.inputMode, e.enterKeyHint = "send", said(e), e.autocomplete, e.autocomplete = "off", e.autocomplete])(t("<input>"))
["a", "a href=x", "button", "input", "input type=hidden", "div", "div contenteditable", "div tabindex=0", "div tabindex=x", "div tabindex=-1", "canvas", "textarea", "iframe", "label", "video controls", "video", "area", "summary", "object", "embed", "audio controls", "fieldset", "option", "dialog", "span"].map(m => t("<" + m + ">").tabIndex)
(e => [e.hidden, e.hidden = true, said(e), e.hidden = "until-found", e.hidden, said(e), e.hidden = 0, said(e), e.inert, e.inert = 1, said(e)])(t("<b></b>"))
(e => [e.draggable, e.draggable = true, said(e), e.spellcheck, e.spellcheck = false, e.firstChild.spellcheck, e.translate, e.translate = false, e.firstChild.translate, said(e)])(t("<div><i></i></div>"))
[t("<img>").draggable, t("<a>").draggable, t("<a href=x>").draggable, t("<div draggable=false>").draggable]
(e => [e.contentEditable, e.isContentEditable, e.contentEditable = "true", e.firstChild.isContentEditable, e.firstChild.contentEditable, all(() => e.contentEditable = "x"), e.contentEditable = "inherit", said(e)])(t("<div><i></i></div>"))
(e => [e.role, e.ariaLabel, e.role = "tab", e.ariaLabel = "L", e.ariaExpanded = true, said(e), e.ariaLabel = null, said(e)])(t("<b></b>"))
(e => [e.max, e.value, e.position, e.value = 3, e.value, e.max = 2, e.value, e.position, said(e), all(() => e.value = "x"), e.max = 0, e.max])(t("<progress></progress>"))
(e => [e.min, e.max, e.value, e.low, e.high, e.optimum, e.value = 50, e.value, e.max = 40, e.value, e.high])(t("<meter></meter>"))
(e => [e.crossOrigin, e.crossOrigin = "", e.crossOrigin, e.crossOrigin = "x", e.crossOrigin, e.getAttribute("crossorigin"), e.crossOrigin = null, said(e), e.decoding, e.fetchPriority, e.complete, e.naturalWidth, e.width, e.width = 30, e.width])(t("<img>"))
(e => [e.width, e.height, said(e)])(new Image(20, 30))
(l => [l.relList.length, l.relList.supports("modulepreload"), l.relList.supports("x"), l.relList.add("a", "b", "a"), l.rel, l.relList.contains("a"), l.relList.toggle("a"), l.rel, l.relList[0], String(l.relList), l.relList === l.relList, all(() => l.relList.add("")), all(() => l.relList.add("a b")), l.relList.replace("b", "c"), l.rel])(document.createElement("link"))
(e => [e.htmlFor, e.htmlFor = "x", said(e)])(document.createElement("label"))
(e => [e.start, e.start = 5, e.reversed, said(e), e.firstChild.value])(t("<ol><li value=3></li></ol>"))
(e => [e.colSpan, e.colSpan = 3, e.colSpan, e.colSpan = 5000, e.colSpan, e.rowSpan, e.setAttribute("colspan", "0"), e.colSpan])(document.createElement("td"))
(e => [e.preload, e.autoplay, e.loop = true, e.defaultMuted, e.crossOrigin, said(e), e.playsInline])(document.createElement("video"))
(e => [e.hash, e.pathname, e.href, e.text, e.origin, e.download, e.target, e.search = "?q", e.href])(t("<a href='/p?x#y'>go</a>"))
(f => [f.action, f.method, f.enctype, f.noValidate, f.autocomplete, f.method = "POST", f.method, f.getAttribute("method"), f.target])(t("<form></form>"))
(p => { const i = p.querySelector("input"); return [i.form === null, p.querySelector("form").elements.length]; })(t("<div><form><p id=inner></p></form><input form=inner></div>"))
(p => [p.querySelector("input").form.id, p.querySelector("form").elements.length])(t("<div><form id=f1></form><input form=f1></div>"))
(e => [e.setAttribute("data-Foo", "1"), e.hasAttribute("DATA-foo"), e.toggleAttribute("data-FOO"), e.hasAttribute("data-foo"), e.toggleAttribute("HIDDEN"), e.hidden, said(e), e.toggleAttribute("Hidden", false), said(e)])(t("<p></p>"))
["none", "forward", "backward", "x"].map(d => (e => [e.setSelectionRange(1, 2, d), e.selectionDirection, e.selectionDirection = "none", e.selectionDirection])(t("<input value=abc>")))
(p => Array.from(p.children, e => [e.autocorrect, e.autocapitalize]))(t("<div autocorrect=off autocapitalize=words><p></p><input></div>"))
(p => Array.from(p.children, e => [e.autocorrect, e.autocapitalize]))(t("<form autocorrect=off autocapitalize=words><p></p><input><textarea></textarea><select></select><input autocorrect=on autocapitalize=none><input autocorrect=x autocapitalize=x><input type=email></form>"))
(e => [e.src = "/none1.png", e.complete, e.naturalWidth, e.removeAttribute("src"), e.complete, e.src = "", e.complete, e.src, e.setAttribute("src", "/none2.png"), e.complete])(document.createElement("img"))
[t("<img src=/none3.png>").complete, t("<img src=''>").complete, t("<img src=/none4.png>").cloneNode().complete]
(s => [s.src, s.defer, s.noModule, s.type, s.src = "a.js", s.src, s.getAttribute("src")])(document.createElement("script"))
`.trim().split("\n");

/** Runs in the page. (It is sent there as text, so everything it needs is in it.) */
export function ask(lines: string[]) {
  const all = (read: () => unknown) => { try { return read(); } catch (e: any) { return { thrown: e.name }; } };
  const place = document.createElement("main");
  document.body.append(place);
  // (Edge has not filled a control before it is laid out.)
  const t = (markup: string) => { place.innerHTML = markup; void place.offsetWidth; return place.firstElementChild; };
  const said = (e: Element) => e.getAttributeNames().sort().map((name) => `${name}=${e.getAttribute(name)}`).join(" ");
  const plain = (v: any): unknown => v === undefined ? "undefined" : Number.isNaN(v) ? "NaN" : Array.isArray(v) ? v.map(plain) : v;
  return lines.map((line) => {
    try { return plain(new Function("t", "all", "said", `return ${line}`)(t, all, said)); } catch (e) { return { failed: String(e) }; }
  });
}
