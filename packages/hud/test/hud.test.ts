import assert from "node:assert/strict";
import { test } from "node:test";
import { arrange, iconPixels, Pad, shapeOf, way, type Hud, type HudAction, type Placed, type View } from "../src/index.ts";
import { outline } from "../src/icon.ts";

const action = (label: string, more: Partial<HudAction> = {}): HudAction => ({ label, icon: "M7 4v16l13-8z", run() {}, ...more });
const walk = (): Hud => ({
  left: action("Run"), right: action("View"), top: ["Tesla", "Beams", "Night", "Weather", "Lights"].map(l => action(l)), bottom: [action("Tour"), action("Next")],
  exit: action("Exit"), title: () => "High Street",
});
const screens: Record<string, View> = {
  "a panel of 1280 × 720 at two pixels to one": { width: 640, height: 360 }, "a phone on its side": { width: 844, height: 390, safe: { left: 47, right: 47, bottom: 21 } },
  "a small phone on its side": { width: 667, height: 375 }, "a phone": { width: 390, height: 844, safe: { top: 47, bottom: 34 } }, "a small phone": { width: 320, height: 568 },
  "an open foldable": { width: 841, height: 701 }, "a second screen": { width: 620, height: 540 }, "a tablet": { width: 1024, height: 768 }, "a desk": { width: 1920, height: 1080 },
};

test("on every screen each part is whole, apart from the others and large enough for a finger", () => {
  for (const [name, view] of Object.entries(screens)) {
    const { sticks, buttons, title } = arrange(walk(), view), { left = 0, top = 0, right = 0, bottom = 0 } = view.safe ?? {};
    assert.equal(sticks.length, 2, name);
    assert.equal(buttons.length, 10, name);
    const boxes = [...sticks.map(s => ({ x: s.x, y: s.y, w: 2 * s.r, h: 2 * s.r, what: s.label })), ...buttons.map(b => ({ ...b, what: b.action.label })), { x: title!.x + (title!.align === "left" ? 55 : 0), y: title!.y, w: 110, h: 20, what: "title" }];
    for (const [n, b] of boxes.entries()) {
      assert.ok(b.x - b.w / 2 >= left && b.x + b.w / 2 <= view.width - right && b.y - b.h / 2 >= top && b.y + b.h / 2 <= view.height - bottom, `${name}: ${b.what} is outside`);
      if (b.what !== "title") assert.ok(b.h >= 44 && b.w >= 44, `${name}: ${b.what} is small`);
      for (const o of boxes.slice(n + 1)) assert.ok(Math.abs(b.x - o.x) >= (b.w + o.w) / 2 || Math.abs(b.y - o.y) >= (b.h + o.h) / 2, `${name}: ${b.what} is on ${o.what}`);
    }
  }
});

test("the shape of the screen picks the arrangement, and a game can have its own", () => {
  assert.deepEqual(Object.values(screens).map(shapeOf), ["wide", "wide", "wide", "tall", "tall", "square", "square", "wide", "wide"]);
  const mine: Placed = { sticks: [], buttons: [] }, hud = { ...walk(), layouts: { square: () => mine } };
  assert.equal(arrange(hud, screens["an open foldable"]!), mine);
  assert.equal(arrange(hud, screens["a phone"]!).sticks.length, 2);
  // Thumbs are higher at the sides of an open foldable than at the corners of a phone.
  assert.ok(arrange(walk(), screens["an open foldable"]!).sticks[0]!.y < 0.63 * 701);
  assert.equal(arrange({ lookLabel: false, bottom: [action("Jump")] }, screens["a phone"]!).sticks.length, 1);
});

test("a stick stays where it is, and gives how far the thumb is from its middle", () => {
  const pad = new Pad(), placed = arrange(walk(), { width: 640, height: 360 }), [left, right] = placed.sticks as [Placed["sticks"][0], Placed["sticks"][0]];
  pad.place(placed);
  // The thumb comes down off the middle: that is a direction already.
  assert.ok(pad.down(1, left.x, left.y - left.r));
  assert.deepEqual([pad.move.x, pad.move.y], [0, -1]);
  pad.drag(1, left.x + 1, left.y);
  assert.deepEqual([pad.move.x, pad.move.y], [0, 0]);
  // It keeps the stick outside the disc, and another finger does not take it.
  pad.drag(1, left.x + 300, left.y);
  assert.deepEqual([pad.move.x, pad.move.y], [1, 0]);
  assert.equal(pad.down(2, left.x, left.y), false);
  assert.ok(pad.down(3, right.x + right.r * 0.34, right.y));
  assert.ok(pad.look.x > 0.4 && pad.look.x < 0.5 && pad.look.y === 0);
  pad.up(1, 0, 0);
  assert.deepEqual([pad.move.x, pad.move.y, pad.holds("left"), pad.holds("right")], [0, 0, false, true]);
  // Between the sticks a finger is the scene's.
  assert.equal(pad.down(4, 320, 180), false);
});

test("a button runs once, when the finger leaves it there", () => {
  const ran: string[] = [], hud: Hud = { top: ["Night", "Weather"].map(l => action(l, { run: () => ran.push(l) })) }, pad = new Pad(), placed = arrange(hud, { width: 640, height: 360 });
  pad.place(placed);
  const [night, weather] = placed.buttons as [Placed["buttons"][0], Placed["buttons"][0]];
  pad.down(1, night.x, night.y);
  assert.ok(pad.holds(night.action) && !ran.length);
  pad.up(1, night.x + 5, night.y);
  pad.down(1, night.x, night.y);
  pad.up(1, weather.x, weather.y);
  pad.down(1, weather.x, weather.y);
  pad.cancel(1);
  pad.up(1, weather.x, weather.y);
  assert.deepEqual(ran, ["Night"]);
});

test("the first way to show a HUD that the host can do", () => {
  const ways = [{ id: "two-screens", needs: ["ui.html", "display.auxiliary"] }, { id: "page", needs: ["ui.html"] }, { id: "standard", needs: ["ui.components"] }];
  const on = (...ids: string[]) => way(ways, id => ids.includes(id))?.id;
  assert.deepEqual([on("ui.html"), on("ui.html", "display.auxiliary"), on("ui.components"), on("input.touch")], ["page", "two-screens", "standard", undefined]);
  // A browser without ThreeRT has HTML.
  assert.equal(way(ways)?.id, "page");
});

test("an icon's path becomes a line of its width", () => {
  assert.deepEqual(outline("M5 4h2v3l-2-3z"), [5, 4, 7, 4, 7, 4, 7, 7, 7, 7, 5, 4, 5, 4, 5, 4]);
  // Two half circles of radius 5 around 12, 12, their flags written together.
  const round = outline("M12 7a5 5 0 1110 10 5 5 0 01-10-10z".replace("1110 10 5 5 0 01-10-10", "110 10 5 5 0 010-10"));
  for (let n = 0; n < round.length; n += 2) assert.ok(Math.abs(Math.hypot(round[n]! - 12, round[n + 1]! - 12) - 5) < 1e-9);
  const size = 48, px = iconPixels("M2 12h20", size, 2, 2, [255, 210, 151]), column = Array.from({ length: size }, (_, y) => px[(y * size + 24) * 4 + 3]!);
  assert.equal(Math.round(column.reduce((a, b) => a + b, 0) / 255), 4);
  assert.deepEqual([...px.slice((24 * size + 24) * 4, (24 * size + 24) * 4 + 4)], [255, 210, 151, 255]);
  assert.throws(() => outline("M1 1b4"), /command b/);
});
