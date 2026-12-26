import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createWalkControls, stick, type WalkOptions } from "../src/controls.ts";
import { admit, type PageInput, type Scheme } from "../src/input.ts";

test("admission follows the fixtures that all clients share", () => {
  const lines = readFileSync(new URL("../../../android/catalog/test/admission.tsv", import.meta.url), "utf8").split(/\r?\n/).filter(l => l && !l.startsWith("#"));
  assert.ok(lines.length >= 10);
  for (const line of lines) {
    const [ways, caps, mode, want] = line.split("\t") as [string, string, Scheme, string];
    const input = ways === "-" ? undefined : Object.fromEntries(ways.split(" ").map(w => w.split(":")).map(([s, list]) => [s, { needs: list!.split(",") }])) as PageInput;
    assert.equal(admit(input, caps === "-" ? [] : caps.split(","), mode), want.startsWith("ok ") ? want.split(" ")[1] : undefined, line);
  }
});

/** A page 800 wide with the controls on it. */
function page(o: WalkOptions = {}) {
  const g = globalThis as any, set = (name: string, value: unknown) => Object.defineProperty(g, name, { value, configurable: true, writable: true });
  const heard = new EventTarget(), shown = new Set<any>(), node = () => {
    const n: any = { style: {}, append: (...x: any[]) => { n.inside = x; }, setAttribute() {}, remove() { shown.delete(n); } };
    return n;
  };
  const pads: any[] = [];
  set("addEventListener", heard.addEventListener.bind(heard));
  set("removeEventListener", heard.removeEventListener.bind(heard));
  set("navigator", { getGamepads: () => pads });
  set("document", { createElement: node, head: { append() {} }, body: { append: (n: any) => shown.add(n) } });
  const surface: any = Object.assign(new EventTarget(), { style: {}, clientWidth: 800 }), taps: number[][] = [];
  const controls = createWalkControls(surface, { tap: (x, y) => taps.push([x, y]), ...o });
  const send = (type: string, more: object, to: EventTarget = heard) => { const e = Object.assign(new Event(type, { cancelable: true }), more); to.dispatchEvent(e); return e; };
  const press = (pointerId: number, pointerType: string, ...way: [number, number][]) => way.forEach(([clientX, clientY], i) => send(i ? "pointermove" : "pointerdown", { pointerId, pointerType, clientX, clientY }, i ? heard : surface));
  return { controls, taps, shown, pads, send, press, surface, lift: (pointerId: number, clientX = 0, clientY = 0) => send("pointerup", { pointerId, clientX, clientY }), key: (code: string, down = true) => send(down ? "keydown" : "keyup", { code }) };
}
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test("keys go, never faster on a diagonal", () => {
  const { controls, key, send } = page();
  key("KeyW");
  key("KeyD");
  key("KeyE");
  key("ShiftLeft");
  let w = controls.read(0.016);
  near(Math.hypot(w.move.x, w.move.y), 1);
  assert.deepEqual([w.move.x > 0, w.move.y > 0, w.rise, w.fast], [true, true, 1, true]);
  key("KeyD", false);
  send("blur", {});
  w = controls.read(0.016);
  assert.deepEqual([w.move, w.rise], [{ x: 0, y: 0 }, 0]);
  // The page has taken this one, for a field of its own.
  const surface = page();
  (globalThis as any).addEventListener("keydown", (e: Event) => e.preventDefault());
  surface.controls.dispose();
  const c = createWalkControls(surface.surface);
  surface.key("KeyW");
  assert.equal(c.read(0.016).move.y, 0);
});

test("the left thumb walks and the right one looks, at once", () => {
  const { controls, press, lift } = page({ scheme: "touch" });
  press(1, "touch", [100, 300], [100, 200]);
  press(2, "touch", [600, 300], [650, 300]);
  let w = controls.read(0.016);
  assert.deepEqual([w.move.x, w.move.y], [0, 1]);
  near(w.look.dx, -50 * 0.0032);
  assert.equal(controls.read(0.016).look.dx, 0);
  lift(1);
  w = controls.read(0.016);
  assert.equal(w.move.y, 0);
});

test("a tap is a tap on either side, and a drag is none", () => {
  const { taps, press, lift, controls } = page({ scheme: "touch" });
  press(1, "touch", [100, 300], [104, 303]);
  lift(1, 104, 303);
  press(1, "touch", [700, 300]);
  lift(1, 700, 300);
  press(1, "mouse", [100, 300], [200, 300]);
  lift(1, 200, 300);
  assert.deepEqual(taps, [[104, 303], [700, 300]]);
  const w = controls.read(0.016);
  assert.deepEqual([w.move.x, w.look.dx < 0], [0, true]); // A mouse looks wherever it is pressed.
});

test("the stick is shown where a page is played by touch, and gone with the controls", () => {
  assert.equal(page({ scheme: "keyboard" }).shown.size, 0);
  const g = globalThis as any;
  g.ThreeRT = { device: { inputScheme: "touch" } };
  const p = page();
  delete g.ThreeRT;
  assert.equal(p.shown.size, 1);
  p.controls.dispose();
  assert.equal(p.shown.size, 0);
});

test("a controller works beside everything else", () => {
  const { controls, pads } = page();
  pads.push(null, { connected: true, mapping: "standard", axes: [0, -1, 1, 0.1], buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 4, value: i === 7 ? 1 : 0 })) });
  const w = controls.read(0.5);
  assert.deepEqual([w.move.y, w.rise, w.fast], [1, 1, true]);
  assert.ok(w.look.dx > 1);
  assert.deepEqual(stick(0.1, 0.1), [0, 0]);
});
