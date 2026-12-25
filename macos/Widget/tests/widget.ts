// node macos/Widget/tests/widget.ts [--wait <seconds>] [--no-build] [--behind-lock]
// Builds the test page and the clock of templates/widget as Mac widgets and uses them by script. Needs a Mac with nobody at
// it (tests/run.ts); it waits that long for one, and ends with status 9 when there was none.
// --behind-lock: also on a locked Mac, without what WebKit does there (text).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { free, Gone, locked, Run } from "./run.ts";

const root = join(import.meta.dirname, "../../.."), out = join(tmpdir(), "threert-widget"), argv = process.argv;
const projects = { page: join(import.meta.dirname, "page"), clock: join(root, "templates/widget") };
if (!argv.includes("--no-build")) for (const p of Object.values(projects)) execFileSync("node", [join(root, "cli/threert.ts"), "build", "macos", "--project", p], { stdio: "inherit" });
rmSync(out, { recursive: true, force: true });
const behind = argv.includes("--behind-lock") && locked(), env: Record<string, string> = behind ? { THREERT_LOCKED: "1" } : {};
if (!await free(argv.includes("--wait") ? +argv[argv.indexOf("--wait") + 1] : 0, behind)) { console.log("somebody uses this Mac, or it is locked; nothing was opened"); process.exit(9); }

const app = (p: string, name: string) => join(p, "build/macos", `${name}.app`);
// Without this JavaScriptCore only interprets (macos/Widget/Widget.entitlements).
assert.match(execFileSync("codesign", ["-d", "--entitlements", "-", "--xml", app(projects.page, "Widget Test")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), /allow-jit/);
async function part(name: string, r: Run, f: (r: Run) => Promise<void>) {
  const t = Date.now();
  try { await f(r); console.log(`✓ ${name} · ${((Date.now() - t) / 1000).toFixed(1)} s`); }
  catch (e) {
    await r.close();
    if (e instanceof Gone) { console.log("they are back, closed"); process.exit(9); }
    console.log(`✗ ${name}: ${(e as Error).message}\n${r.log.split("\n").slice(-12).join("\n")}`);
    process.exitCode = 1;
  }
  await r.close();
}

const page = async () => {
await part("the page", new Run(app(projects.page, "Widget Test"), join(out, "page"), env), async r => {
  const seen = () => { try { return JSON.parse(JSON.parse(readFileSync(join(r.folder, "data/storage.json"), "utf8")).seen ?? "{}"); } catch { return {}; } };
  const first = await r.until("a picture", s => s.widget.shown);
  console.log(`  first picture after ${first.toFirstPicture.toFixed(2)} s`);
  assert.equal(first.widget.html, true);
  await r.until("its facts", () => seen().fetch);
  assert.deepEqual([seen().host, seen().has, seen().not, seen().fetch], ["macos-widget", true, false, [200, 404]]);
  await r.until("no way out", () => seen().socket !== undefined); assert.deepEqual([seen().away, seen().socket], [false, false]);
  // At rest nothing runs.
  await r.wait(1500);
  await r.until("rest", s => s.frames === 0 && s.busyMs === 0);
  // Outside the disc clicks go to the desktop; on it they are the page's.
  r.do({ type: "cursor", x: 10, y: 10 }); await r.until("outside", s => s.widget.clicksPass && !s.widget.over);
  r.do({ type: "cursor", x: 150, y: 40 }); await r.until("inside", s => !s.widget.clicksPass && s.widget.over && s.widget.cell === 1);
  await r.until("hover and near", () => seen().hover === true && seen().near?.[0] === 150);
  await r.click(150, 40); await r.until("a click", () => seen().click); assert.deepEqual(seen().click, [150, 40]);
  await r.shot("clicked");
  // Held and moved.
  const [x, y] = r.state!.widget.frame;
  await r.click(150, 40, { drag: [60, 30] });
  await r.until("a move by [60, -30]", s => Math.round(s.widget.frame[0] - x) === 60 && Math.round(s.widget.frame[1] - y) === -30);
  await r.until("put down", () => seen().drag === false);
  // Text needs the keyboard, and only that takes it.
  assert.equal(r.state!.widget.key, false);
  if (!behind) {
    await r.click(150, 102); await r.until("the keyboard", s => s.typing && s.widget.key); r.do({ type: "text", text: "hello" }); await r.until("the text", () => seen().text === "hello");
    await r.shot("typed");
  }
  // Another size, from the page and from the person.
  r.do({ type: "key", code: "KeyL", key: "l", down: true }); await r.until("larger", s => s.widget.size[0] === 400 && s.widget.frame[2] === 400);
  await r.until("the page knows", () => seen().size?.[0] === 400);
  r.do({ type: "scale", value: 0.6 }); await r.until("smaller", s => s.widget.frame[2] === 240); await r.until("the page's pixels stay", () => seen().change?.scale === 0.6 && seen().size[0] === 400);
  await r.shot("smaller");
  r.do({ type: "scale", value: 1 });
  r.do({ type: "key", code: "KeyP", key: "p", down: true }); await r.until("not pinned", s => !s.widget.pinned);
  writeFileSync(join(out, "note.txt"), "a note"); r.do({ type: "drop", files: [join(out, "note.txt")] }); await r.until("the file", () => seen().drop); assert.deepEqual(seen().drop, ["note.txt", "a note"]);
  // Frames while it asks for them, and rest again after. Out of sight frames wait, and go on after. (A display that is
  // asleep, as behind the lock, has no clock: then it is four a second.)
  const some = behind ? 1 : 8, go = () => r.do({ type: "key", code: "KeyG", key: "g", down: true });
  go(); await r.until("frames", s => s.frames >= some);
  r.do({ type: "hide" }); await r.wait(900); assert.equal(r.state!.frames, 0); r.do({ type: "unhide" }); await r.until("frames again", s => s.frames >= some);
  if (!behind) { await r.until("90 of them", () => seen().animated === 90); await r.until("rest", s => s.frames === 0 && s.busyMs === 0); }
});
await part("the page, opened again", new Run(app(projects.page, "Widget Test"), join(out, "page"), env), async r => {
  await r.until("a picture", s => s.widget.shown && !s.widget.pinned);
  await r.until("what it kept", () => JSON.parse(JSON.parse(readFileSync(join(r.folder, "data/storage.json"), "utf8")).seen).runs === 2);
});
};
const clock = () => part("the clock", new Run(app(projects.clock, "Desk Clock"), join(out, "clock"), env), async r => {
  const s = await r.until("a picture", s => s.widget.shown);
  console.log(`  first picture after ${s.toFirstPicture.toFixed(2)} s`);
  // (it only draws: no web view and no process behind it)
  assert.equal(s.widget.html, false);
  await r.wait(1200); await r.shot("light");
  const ticks: number[] = [], pid = s.pid, cpu = () => execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim().split(":").reduce((n, x) => n * 60 + +x, 0), before = cpu();
  for (const t = Date.now(); Date.now() - t < 8000; await r.wait(250)) ticks.push(r.state!.frames);
  console.log(`  ${ticks.reduce((a, b) => a + b, 0)} frames and ${((cpu() - before) * 1000).toFixed(0)} ms of processor time in 8 s`);
  assert.ok(ticks.reduce((a, b) => a + b, 0) <= 10, ticks.join(" "));
  const kept = () => JSON.parse(JSON.parse(readFileSync(join(r.folder, "data/storage.json"), "utf8")).clock);
  await r.click(160, 180); await r.until("a dark dial", () => kept().night === true); await r.shot("dark");
  await r.click(160, 45, { button: "right" }); await r.wait(300);
});
await Promise.all([page(), clock()]);
