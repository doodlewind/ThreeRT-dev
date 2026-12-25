import { test } from "node:test";
import assert from "node:assert/strict";
import { createThreeRTRuntime } from "../../runtime/js/core/capabilities.ts";
import { hostOf, installHost } from "../runtime/host.ts";
import { rasterize } from "../runtime/widget.ts";

const contract = { id: "macos-widget", platform: "macos", form: "widget", capabilities: ["widget.shape", "widget.near"] };
function page(host: object) {
  const sent: any[] = [], g: any = { ThreeRT: createThreeRTRuntime("macos") };
  Object.assign(globalThis, { innerWidth: 100, innerHeight: 50 });
  const event = installHost(g, { host }, m => sent.push(m));
  return { ThreeRT: g.ThreeRT, sent, event };
}

test("our own clients are the hosts in hosts/, less what the device lacks", () => {
  const phone = hostOf({ platform: "ios", input: { capabilities: ["input.touch", "input.buttons"] } });
  assert.equal(phone.id, "ios");
  assert.ok(phone.capabilities.includes("input.buttons"));
  assert.ok(!phone.capabilities.includes("input.analog.left"));
  assert.ok(phone.capabilities.includes("ui.html"));
  assert.equal(hostOf({ desktop: "windows" }).id, "windows-window");
  assert.equal(hostOf({ input: {} }).id, "android");
  assert.equal(hostOf({ host: contract }).id, "macos-widget");
});

test("has() knows the host's capabilities, and only a widget has ThreeRT.widget", () => {
  const { ThreeRT } = page(contract);
  assert.equal(ThreeRT.has("widget.shape"), true);
  assert.equal(ThreeRT.has("widget.drop"), false);
  assert.ok(ThreeRT.widget);
  assert.equal(page({ ...contract, form: "embedded" }).ThreeRT.widget, undefined);
});

test("regions become a grid: round corners, later over earlier", () => {
  const grid = rasterize([{ x: 0, y: 0, width: 60, height: 60, radius: 30 }, { x: 24, y: 24, width: 12, height: 12, touch: "press" }], 60, 60, 6);
  assert.deepEqual([grid.columns, grid.rows], [10, 10]);
  assert.equal(grid.cells[0], "0"); // the corner is the desktop's
  assert.equal(grid.cells[5], "1");
  assert.equal(grid.cells[4 * 10 + 4], "2");
});

test("a shape is told once, and a function is asked before the call returns", () => {
  const { ThreeRT, sent, event } = page(contract);
  const shape = [{ x: 0, y: 0, width: 100, height: 50 }];
  ThreeRT.widget.shape(shape);
  ThreeRT.widget.shape(shape);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].op, "shape");
  ThreeRT.widget.shape((x: number) => x < 10 ? "move" : x < 20);
  const ask = (x: number) => { event({ type: "widget", event: "ask", x, y: 0 }, null); return sent.at(-1).value; };
  assert.deepEqual([ask(5), ask(15), ask(25)], [1, 2, 0]);
  assert.throws(() => ThreeRT.widget.shape({ columns: 2, rows: 1, cells: "09" }));
});

test("near is only sent for while somebody listens, and dropped files are read when asked for", async () => {
  const { ThreeRT, sent, event } = page(contract);
  const stop = ThreeRT.widget.on("near", () => {});
  stop();
  assert.deepEqual(sent.map(m => [m.op, m.value]), [["near", true], ["near", false]]);
  let read: Promise<ArrayBuffer> | undefined;
  ThreeRT.widget.on("drop", (files: any[]) => { read = files[0].arrayBuffer(); });
  event({ type: "widget", event: "drop", files: [{ id: 7, name: "a.txt", size: 2 }] }, null);
  assert.deepEqual(sent.at(-1), { type: "widget", op: "read", id: 7 });
  event({ type: "widget", event: "file", id: 7 }, new Uint8Array([1, 2]).buffer);
  assert.equal((await read!).byteLength, 2);
});

test("a dropped file asked for twice is answered twice, and one that cannot be read says so", async () => {
  const { ThreeRT, event } = page(contract);
  let file: any;
  ThreeRT.widget.on("drop", (files: any[]) => { file = files[0]; });
  event({ type: "widget", event: "drop", files: [{ id: 8, name: "b.txt", size: 1 }] }, null);
  const twice = Promise.all([file.arrayBuffer(), file.arrayBuffer()]);
  for (const n of [1, 1]) event({ type: "widget", event: "file", id: 8 }, new Uint8Array(n).buffer);
  assert.deepEqual((await twice).map((b: ArrayBuffer) => b.byteLength), [1, 1]);
  const lost = file.arrayBuffer();
  event({ type: "widget", event: "file", id: 8, error: "gone" }, null);
  await assert.rejects(lost, /gone/);
});

test("a move tells where the screen is, and only another size or pin is a change", () => {
  const { ThreeRT, event } = page(contract), changes: unknown[] = [];
  ThreeRT.widget.on("change", (c: unknown) => changes.push(c));
  event({ type: "widget", event: "state", scale: 1, pinned: false, screen: { left: -5, top: 0, right: 9, bottom: 9 } }, null);
  assert.equal(ThreeRT.widget.screen.left, -5);
  assert.deepEqual(changes, []);
  event({ type: "widget", event: "state", scale: 2, pinned: false }, null);
  assert.deepEqual(changes, [{ scale: 2, pinned: false }]);
});

test("a program and its page exchange messages, also before the page listens", () => {
  const { ThreeRT, sent, event } = page({ ...contract, form: "embedded", messages: true });
  event({ type: "host", value: "early" }, null);
  const got: unknown[] = [];
  ThreeRT.host.onMessage((v: unknown) => got.push(v));
  event({ type: "host", value: { n: 1 } }, null);
  assert.deepEqual(got, ["early", { n: 1 }]);
  ThreeRT.host.post({ ok: true });
  assert.deepEqual(sent, [{ type: "host", value: { ok: true } }]);
});
