// Inspect an arbitrary packaged game without loading a demo, modifying
// its source or assuming a particular scene, material, or simulation clock.
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PNG } from "pngjs";
import { checkFsr, flag, option, out, requireDLSS, requireFSR, requireOIDN, run, statsFrom } from "./harness.ts";

export async function inspectApplication() {
  const frames = Number(option("--frames") ?? 1);
  assert.ok(Number.isSafeInteger(frames) && frames > 0, "Expected --frames N with N > 0");
  const size = option("--size") ?? "1280x720";
  assert.match(size, /^[1-9]\d*x[1-9]\d*(?:@[\d.]+)?$/);
  const dest = resolve(option("--out") ?? join(out, "validation"));
  mkdirSync(dest, { recursive: true });
  const inspect = async (name: string, hw: boolean, ...mode: string[]) => {
    const shot = join(dest, name + ".png");
    const log = await run(["--size", size, "--frames", String(frames), "--shot", shot, ...mode], hw);
    const image = PNG.sync.read(readFileSync(shot));
    const calls = statsFrom(log);
    const traced = calls.filter(s => s.active).length > 0;
    if (!hw || mode.includes("raster")) assert.ok(!traced, "Unexpected tracing in " + name);
    return { width: image.width, height: image.height, traced, calls };
  };
  const automatic = await inspect("automatic", true);
  const raster = await inspect("raster", true, "--mode", "raster");
  const fallback = await inspect("fallback", false);
  const window = flag("--window");
  if (window) {
    const log = await run(["--size", size, "--window-bench", "--frames", String(frames)], true);
    assert.equal(JSON.parse(log.match(/\[present-us\] (\[[^\n]+\])/)![1]).length, frames);
  }
  const report = join(dest, "report.json");
  writeFileSync(report, JSON.stringify({ size, frames, window, automatic, raster, fallback }, null, 2));
  console.log("[hybrid] Application report " + report);
  if (!automatic.traced) console.warn("[hybrid] No traced view observed. Check rasterReason and the chosen main view.");
  if (flag("--require-rt")) assert.ok(automatic.traced, "Expected an active traced view");
  if (requireFSR) checkFsr(automatic.calls.findLast(s => s.active));
  if (requireDLSS) assert.ok(automatic.calls.some(s => ["dlss", "dlss-rr"].includes(s.upscaler)));
  if (requireOIDN) assert.ok(automatic.calls.some(s => s.denoiser === "oidn"));
}
