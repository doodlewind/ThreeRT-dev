// Hidden native windows. They run one after the other, only with `--window` or `--dx12`.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { check, entry, flag, readings, root, run } from "./harness.ts";
import { project } from "./project.ts";
import { passOutput } from "./views.ts";

check("window-scenes", async () => {
  for (const hw of [true, false]) {
    assert.match(await run(["--window-test"], hw), /presented 18 frames.*all five scenes/);
  }
}, { rays: false, alone: true });
check("window-bench", async () => {
  const once = await run(["--window-bench", "--frames", "1", "--script", await entry("still")], true);
  assert.match(once, /\[present-us\] \[\d+\]/);
  const clear = await run(["--window-bench", "--frames", "4", "--script", join(root, "webgpu/tests/present-clear.js")], true);
  const intervalsUs: number[] = JSON.parse(clear.match(/\[present-us\] (\[[^\n]+\])/)![1]);
  const stagesUs: number[][] = JSON.parse(clear.match(/\[present-parts-us\] (\[[^\n]+\])/)![1]);
  const attempts: number[][] = JSON.parse(clear.match(/\[acquire-attempts\] (\[[^\n]+\])/)![1]);
  assert.equal(intervalsUs.length, 4);
  assert.ok(stagesUs.every(row => row.length === 6));
  assert.deepEqual(stagesUs.map(row => row.reduce((a, b) => a + b, 0)), intervalsUs);
  assert.equal(attempts.length, intervalsUs.length);
  for (const [i, [count, longestUs]] of attempts.entries()) {
    assert.ok(count >= 1 && longestUs >= 0 && longestUs <= stagesUs[i][1]);
    if (count === 1) assert.equal(longestUs, stagesUs[i][1]);
  }
}, { rays: false, alone: true });
check("window-canvas", async () => {
  const events = await run(["--window-test", "--script", await entry("canvas")], true);
  assert.match(events, /canvas pointer true/);
  assert.match(events, /presented 18 application frames/);
  assert.equal([...events.matchAll(/canvas frame \d+/g)].length, 18);
}, { rays: false, alone: true });
check("window-input", async () => {
  const input = `for (const type of ["keydown","keyup"]) {
    window.addEventListener(type, e => console.log("entry key", type, e.code));
  }
  for (const type of ["pointerdown","pointermove","pointerup","wheel"]) {
    window.addEventListener(type, e => console.log("entry mouse", type, e.clientX, e.buttons, e.deltaY || 0));
  }\n`;
  const adapted = await entry("circuit-app", {}, { before: input, from: "webgpu/sample" });
  const preview = await run(["--window-test", "--script", adapted], true);
  assert.match(preview, /entry key keydown KeyW/);
  assert.match(preview, /entry key keyup KeyW/);
  assert.match(preview, /entry mouse pointerdown 60 1/);
  assert.match(preview, /entry mouse pointermove 85 1/);
  assert.match(preview, /entry mouse pointerup 85 0/);
  assert.match(preview, /entry mouse wheel 85 0 -100/);
  assert.match(preview, /presented 18 application frames/);
  const intervals = await run(["--window-bench", "--frames", "8", "--script", adapted], true);
  // A Retina window rounds odd physical dimensions to whole AppKit points.
  const size = process.platform === "darwin" ? "(?:641x401|642x402)" : "641x401";
  assert.match(intervals, new RegExp("\\[swapchain\\] " + size + " \\w+ drain_us=\\d+"));
  const samples: number[] = JSON.parse(intervals.match(/\[present-us\] (\[[^\n]+\])/)![1]);
  assert.equal(samples.length, 8);
  assert.ok(samples.every(x => x > 0));
  if (flag("--dx12")) {
    // Resize after presenting direct canvas views. DXGI rejects a resize
    // if a JS wrapper still holds an old swapchain buffer until the next GC.
    const resized = await run(["--window-test", "--script", adapted], true, { WGPU_BACKEND: "dx12" });
    assert.match(resized, /\(Dx12\), hardware ray queries: false/);
    assert.match(resized, /presented 18 application frames/);
  }
}, { rays: false, alone: true });
check("window-pass-output", async () => {
  const delayed=await run(["--window-bench","--frames","2","--script",await passOutput()],true);
  assert.match(delayed,/two presentations in 12 callbacks/);
  assert.match(delayed,/\[present-us\] \[\d+, \d+\]/);
  assert.equal(readings(delayed)[0].pipelineSource,"compileAsync");
}, { alone: true });
if (flag("--window")) check("window-project", async () => {
  const changed = await run(["--window-test", "--script", await project()], true);
  assert.match(changed, /orbit changed/);
  assert.match(changed, /viewport changed/);
  assert.match(changed, /"reflectionRayWidth":241,"reflectionRayHeight":151/);
  // AppKit may round the requested 641x401 framebuffer up to 642x402.
  // The 75% render scale rounds that up to 482x302 at full ray resolution.
  assert.match(changed, process.platform === "darwin"
    ? /"reflectionRayWidth":481,"reflectionRayHeight":301|"reflectionRayWidth":482,"reflectionRayHeight":302/
    : /"reflectionRayWidth":481,"reflectionRayHeight":301/);
  // The window test disables and resumes tracing before the first F7
  // change. Both first frames at the initial scale must start fresh.
  const draws = readings(changed);
  assert.deepEqual(new Set(draws.map(x => x.reflectionMode)), new Set(["hardware","screen-first","hit-reuse"]));
  assert.deepEqual(new Set(draws.map(x => x.raySampling)), new Set(["sobol", "adaptive"]));
  assert.deepEqual(draws.slice(0, 2).map(r => [r.reflectionRayWidth, r.historyFrames]), [[241, 1], [241, 1]]);
  assert.match(changed, /presented 18 application frames/);
}, { alone: true });
