// Windows only, with ThreeRT closed. Opens EdinburghRT, downloading it on the first run.
// A HUD layout alone sets presented. Wait for the actual game frame and for the poster to leave.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const exe = resolve(process.argv[2] ?? "windows/dist/ThreeRT/ThreeRT.exe");
const dir = mkdtempSync(join(tmpdir(), "threert-loading-"));
const state = join(dir, "state.json");
const id = "github.com/threert/EdinburghRT";
const app = spawn(exe, [], {
  cwd: dirname(exe), windowsHide: true, stdio: "ignore",
  env: { ...process.env, THREERT_OPEN: id, THREERT_STATE: state, THREERT_DRIVE: "[]", THREERT_QUIT: "60" },
});
let error: Error | undefined;
app.on("error", e => { error = e; });
try {
  const end = Date.now() + 5 * 60_000;
  let played = false;
  let last = "";
  while (app.exitCode === null && !app.signalCode && !error) {
    assert(Date.now() < end, "Timed out waiting for the first frame and exit. Last stage: " + last);
    await delay(250);
    let s;
    try { s = JSON.parse(readFileSync(state, "utf8")); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
    assert(!s.failure && !s.notice, s.failure || s.notice);
    if (s.screen !== "player:" + id) continue;
    if (last !== s.stage) {
      last = s.stage;
      console.log(s.at, last);
    }
    assert.equal(s.loadingPoster, !s.drawn, "Poster must cover the swap chain until the first frame");
    if (!s.drawn || !s.hud?.shown || s.hud.clip !== s.hud.height) continue;
    assert(s.hud.width > 1 && s.hud.height > 1);
    if (!played) console.log("Playing", s.gpu.name, s.hud.width, s.hud.height);
    played = true;
  }
  if (error) throw error;
  assert.equal(app.exitCode, 0);
  assert(played, "No game frame with a visible, unclipped HUD");
} finally {
  if (app.pid && app.exitCode === null && !app.signalCode) app.kill();
  rmSync(dir, { recursive: true, force: true });
}
