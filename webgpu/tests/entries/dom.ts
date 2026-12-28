// Runs only in the native JS realm. After one draw the scene idles, so UI
// events and DOM mutations must make progress independently of animation.
import { Color, OrthographicCamera, Scene, WebGPURenderer } from "three/webgpu";
import "./dom.css";

declare const __native: { sys: { exit(code: number): void; hudOpen?: unknown } };
const scene = new Scene();
scene.background = new Color(0x1a4058);
const canvas = document.querySelector<HTMLCanvasElement>("#scene")!;
const renderer = new WebGPURenderer({ canvas });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
await renderer.init();
renderer.render(scene, new OrthographicCamera());

const swatch = document.createElement("canvas");
swatch.id = "swatch";
swatch.width = swatch.height = 20;
const paint = swatch.getContext("2d")!;
paint.fillStyle = "#ed8844";
paint.fillRect(0, 0, 20, 20);
document.getElementById("controls")!.appendChild(swatch);
canvas.dataset.window = [innerWidth, innerHeight].join(",");

const button = document.querySelector("button")!;
const output = document.querySelector("output")!;
const range = document.querySelector<HTMLInputElement>("input[type=range]")!;
const check = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
const input = document.querySelector<HTMLInputElement>("input[type=text]")!;
const choice = document.querySelector("select")!;
// What is put in by property has to stand in the view before the driver goes on.
Object.assign(input, { maxLength: 20, inputMode: "search" });
range.value = "40";
const dialog = document.querySelector("dialog")!;
// Where a script can wait for the view it knows how the page looks at once, also right after a change.
if (__native.sys.hudOpen) {
  const { x, y, width, height } = button.getBoundingClientRect();
  button.style.width = "200px";
  const wider = button.offsetWidth;
  button.style.width = "";
  const seen = [x, y, width, height, wider, button.offsetWidth, getComputedStyle(output).color, document.elementFromPoint(320, 120)?.id].join();
  if (seen !== "32,24,160,40,200,160,rgb(20, 60, 80),scene") {
    console.error("DOM layout reads failed", seen);
    __native.sys.exit(1);
  }
}
const events: string[] = [];
let ready = false;
document.addEventListener("DOMContentLoaded", () => { ready = true; });
range.oninput = () => events.push("range/" + range.valueAsNumber);
check.onchange = () => events.push("checked/" + check.checked);
choice.onchange = () => { if (choice.value === "B") events.push("choice/" + choice.selectedIndex); };
input.addEventListener("compositionend", e => { if (e.data === "文字") events.push("composition"); });
input.addEventListener("input", e => {
  if (e instanceof InputEvent && e.data === input.value && e.inputType === "insertText") events.push("text/" + input.value);
});
window.addEventListener("keydown", e => {
  if (e.target === input && e.shiftKey && e.key === "K") events.push("key");
});
canvas.addEventListener("pointerdown", e => {
  if (e.offsetX === 320 && e.offsetY === 120 && e.pointerType === "mouse") events.push("down");
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener("pointerup", e => {
  if (canvas.hasPointerCapture(e.pointerId)) events.push("up");
});
canvas.addEventListener("wheel", e => { if (e.deltaY === 12) events.push("wheel"); });
const expect = "range/73,checked/true,choice/1,composition,text/文字,key,down,up,wheel";
let clicks = 0;
button.onclick = e => {
  const r = button.getBoundingClientRect();
  if (events.join() !== expect || !ready || e.target !== button.firstElementChild ||
      ![r.x - 32, r.y - 24, r.width - 160, r.height - 40].every(x => Math.abs(x) < 1) ||
      canvas.hasPointerCapture(8) || canvas !== renderer.domElement || (window as any).unsafe) {
    console.error("DOM round trip failed", events.join(), JSON.stringify({ ready, clicks, box: r,
      target: (e.target as Element)?.localName, span: e.target === button.firstElementChild,
      capture: canvas.hasPointerCapture(8), primary: canvas === renderer.domElement, unsafe: (window as any).unsafe }));
    __native.sys.exit(1);
  } else if (++clicks === 1) {
    dialog.showModal();
  } else {
    console.log("DOM round trip passed", innerWidth, innerHeight, devicePixelRatio, events.join());
    __native.sys.exit(0);
  }
};
// The driver presses Enter in its field, which sends the form, which closes the dialog.
dialog.onclose = () => {
  if (dialog.returnValue !== "yes" || dialog.open) return;
  output.textContent = "updated";
  button.classList.add("done");
  button.focus();
};
// An animation of the script ends by the page's time, and one of the styles by that of the view.
const ended = Promise.all([output.animate({ opacity: [0, 1] }, 60).finished, new Promise((done) => {
  output.onanimationend = done;
  output.classList.add("in");
})]);
new ResizeObserver(async () => {
  await ended;
  if (Math.abs(button.offsetWidth - 160) < 1 && !clicks) output.textContent = "ready";
}).observe(button);
setTimeout(() => {
  console.error("DOM timeout", output.textContent, JSON.stringify(button.getBoundingClientRect()), events.join());
  __native.sys.exit(1);
}, 20000);
