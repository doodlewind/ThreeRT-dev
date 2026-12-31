import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";

import { bundle, writeAsset, writeParts } from "../src/preview/build.ts";
import { preparePreviewSurface } from "../src/preview/render.ts";
import {
  canDrawPreview, confine, fits, loadAssets, mountPreview, Preparation, preferStill, preparePipelines, preparePreview, presentProgress,
  readBundle, type Asset, type PreviewMessage, type Progress
} from "../src/preview/index.ts";

const base = "https://example.test/demo/";

test("the admission hint ignores latency, timing restrictions and warm cache", () => {
  const scene = { transfer: 17e6, unpacked: 100e6, gpu: 150e6 };
  const sample = { transferSize: 81000, encodedBodySize: 80000, responseStart: 1900, responseEnd: 2180 };
  const budgetMs = 35000;
  assert.equal(preferStill(scene, { connection: { effectiveType: "3g" } }), true);
  assert.equal(preferStill(scene, { connection: { saveData: true } }), true);
  assert.equal(preferStill(scene, { sample, budgetMs }), true);
  assert.equal(preferStill(scene, { sample }), false);
  assert.equal(preferStill({ ...scene, transfer: 5e6 }, { sample, budgetMs }), false);
  for (const change of [{ transferSize: 0 }, { encodedBodySize: 330 }, { responseStart: 0 }, { responseEnd: 1910 }]) {
    assert.equal(preferStill(scene, { sample: { ...sample, ...change }, budgetMs }), false);
  }
});
const limit = { transfer: 2000, unpacked: 3000, gpu: 4000 };
const policy = { maxBytes: limit.transfer, maxRaw: limit.unpacked, retries: 0 };
const asset = (file: string, content: string): Asset => ({
  file, codec: "raw", bytes: content.length, raw: content.length, digest: createHash("sha256").update(content).digest("hex"),
});
const resources = [asset("data.vgb", "abc")];
const scene = { resources, budget: { transfer: 3, unpacked: 3, gpu: 1 } };

test("borders clamp at corners and after a jump, without losing the boundary message", () => {
  const box = [-10, 20, 9, 42] as const;
  assert.deepEqual(confine(box, 4, 30), { x: 4, z: 30, distance: 5, state: "inside" });
  assert.equal(confine(box, 4, 40).state, "near");
  assert.equal(confine(box, -10, 22).state, "blocked");
  assert.deepEqual(confine(box, 1000, -9), { x: 9, z: 20, distance: 0, state: "blocked" });
  assert.throws(() => confine(box, NaN, 0));
  assert.throws(() => confine([1, 0, 0, 2], 0, 0));
});

test("transfer, unpacked and GPU budgets are independent admission checks", () => {
  assert.ok(fits(limit, limit));
  for (const key of Object.keys(limit) as (keyof typeof limit)[]) {
    for (const bad of [NaN, Infinity, -1, 0.5, limit[key] + 1]) assert.ok(!fits({ ...limit, [key]: bad }, limit));
    assert.ok(!fits(limit, { ...limit, [key]: Infinity }));
  }
});

test("parallel reads reassemble compressed continuations in order with uncompressed neighbours", async t => {
  const dir = mkdtempSync(join(tmpdir(), "preview-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const a = new Uint8Array([11, 22, 33]), b = new Uint8Array([3, 2, 1, 4]);
  const pack = bundle({ tag: 42 }, new Map([["one", a], ["empty", new Uint8Array()], ["two", b]]));
  const parts = writeParts(dir, "walk", pack, 17);
  const raw = writeAsset(dir, "texture", b, "raw");
  assert.throws(() => writeParts(dir, "broken", pack, 0));
  assert.throws(() => writeAsset(dir, "../path", pack));
  assert.throws(() => writeAsset(dir, "zero", new Uint8Array()));
  const seen: number[] = [], calls: string[] = [];
  const items = [raw, ...parts];
  const total = items.reduce((n, a) => n + a.bytes, 0);
  let inflight = 0, peak = 0;
  const result = await loadAssets(base, items, {
    ...policy, concurrency: 2, report(n, size) { assert.equal(size, total); seen.push(n); },
    fetch: async address => {
      const file = new URL(String(address)).pathname.slice(6);
      calls.push(file);
      peak = Math.max(peak, ++inflight);
      await wait(file === raw.file ? 10 : 1);
      inflight--;
      return new Response(readFileSync(join(dir, file)));
    },
  });
  assert.equal(peak, 2);
  assert.equal(calls.length, items.length);
  assert.deepEqual(seen, [...new Set(seen)].sort((a, b) => a - b));
  assert.equal(seen[0], 0);
  assert.equal(seen.at(-1), total);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], b);
  const { meta, get } = readBundle<{ tag: number }>(result[1]);
  assert.equal(meta.tag, 42);
  assert.deepEqual(get("one"), a);
  assert.deepEqual(get("two"), b);
  assert.equal(get("two").byteOffset % 4, 0);
  assert.equal(get("two").buffer, result[1].buffer);
  assert.equal(get("empty").length, 0);
  assert.throws(() => get("missing"));
  assert.throws(() => readBundle(pack.subarray(0, -1)));
  assert.throws(() => readBundle(new Uint8Array(1)));
  const altered = Buffer.from(pack);
  altered.write("one", altered.indexOf("two"));
  assert.throws(() => readBundle(altered), /entry/);
});

test("invalid names, shapes and over-budget assets fail before allocating or fetching", async () => {
  let attempts = 0;
  const options = { ...policy, fetch: async () => { attempts++; return new Response("abc"); } };
  for (const changed of [{ continuation: true as const }, { file: "../file" }, { file: "https://example.test" },
    { file: "//bad" }, { digest: "" }, { bytes: 2 }, { raw: 4000, codec: "gzip" as const },
    { bytes: -1 }, { bytes: 2100, raw: 2100 }, { bytes: 0, raw: 0 }]) {
    await assert.rejects(loadAssets(base, [{ ...resources[0], ...changed }], options));
  }
  for (const changed of [{ retries: -1 }, { retries: 6 }, { concurrency: 0 }, { timeoutMs: NaN }]) {
    await assert.rejects(loadAssets(base, resources, { ...options, ...changed }));
  }
  assert.equal(attempts, 0);
});

test("never accepts partial content, damaged bytes, truncation or a larger inflated payload", async () => {
  for (const response of [new Response("abc", { status: 206 }), new Response("x", { status: 404 }),
    new Response("ab"), new Response("abcd"), new Response("xyz")]) {
    await assert.rejects(loadAssets(base, resources, { ...policy, fetch: async () => response }));
  }
  const zip = await new Response(new Blob(["abcdefg"]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const info = { ...resources[0], bytes: zip.byteLength, codec: "gzip" as const, digest: createHash("sha256").update(new Uint8Array(zip)).digest("hex") };
  await assert.rejects(loadAssets(base, [info], { ...policy, fetch: async () => new Response(zip) }), /exceeds/);
});

test("retry bypasses bad cached bytes and never counts progress twice", async () => {
  const caches: (RequestCache | undefined)[] = [], seen: number[] = [];
  const [data] = await loadAssets(base, resources, { ...policy, retries: 1,
    fetch: async (_, init) => { caches.push(init?.cache); return new Response(caches.length === 1 ? "xyz" : "abc"); },
    report: n => seen.push(n),
  });
  assert.deepEqual(caches, ["default", "reload"]);
  assert.deepEqual(seen, [0, 3]);
  assert.deepEqual([...data], [97, 98, 99]);
});

test("cancels stalled readers and stops the whole group on failure", async () => {
  let stopped = 0;
  const idle = () => new Response(new ReadableStream({ cancel() { stopped++; } }));
  await assert.rejects(loadAssets(base, resources, { ...policy, timeoutMs: 15, fetch: async () => idle() }), /stalled/);
  assert.equal(stopped, 1);
  const ctrl = new AbortController();
  const pending = loadAssets(base, resources, { ...policy, signal: ctrl.signal, fetch: async () => idle() });
  await wait(1);
  ctrl.abort(new Error("left"));
  await assert.rejects(pending, /left/);
  assert.equal(stopped, 2);
  await assert.rejects(loadAssets(base, [...resources, asset("b", "ok")], {
    ...policy, fetch: async name => String(name).endsWith("/b") ? new Response("no") : idle(),
  }), /Damaged/);
  assert.equal(stopped, 3);
});

test("native hook and HUD see the same monotone weighted stages, never 100% before finish", async t => {
  const reports: Progress[] = [];
  const g = globalThis as { ThreeRT?: { loading: (step: Progress) => void } }, old = g.ThreeRT;
  t.after(() => { if (old) g.ThreeRT = old; else delete g.ThreeRT; });
  g.ThreeRT = { loading: p => reports.push(p) };
  const view = { bar: { style: {} }, stage: {}, detail: {} } as { stage: HTMLElement; bar: HTMLElement; detail: HTMLElement };
  const task = new Preparation([{ name: "shadows", weight: 3 }, { name: "upload", weight: 1 }], p => presentProgress(p, view));
  assert.throws(() => task.report(1, 1));
  task.next();
  assert.throws(() => task.finish());
  assert.throws(() => task.report(3, 2));
  task.report(1, 2, "materials");
  assert.equal(view.detail.textContent, "37% · 1 / 2 materials");
  task.report(1, 4);
  assert.equal(view.bar.style.width, "37%");
  await task.yield(0);
  task.next();
  assert.equal(view.stage.textContent, "upload");
  task.report(256, 256, "bytes");
  assert.equal(view.bar.style.width, "99%");
  task.finish();
  assert.deepEqual(reports.map(p => p.fraction), [0, 0.375, 0.375, 0.75, 0.99, 1]);
  assert.deepEqual(reports.filter(p => p.ready).map(p => p.stage), ["upload"]);
  assert.equal(view.bar.style.width, "100%");
  assert.throws(() => task.next());
  assert.throws(() => task.finish());
});

test("a loaded file cannot reveal a scene until preparation and presentation succeed", async () => {
  const steps: string[] = [], progress = (p: Progress) => steps.push(p.ready ? "ready" : p.stage);
  const transfer = { retries: 0, fetch: async () => new Response("abc") };
  const plan = {
    check: async () => { steps.push("adapter"); },
    stages: [{ name: "meshes", weight: 20 }],
    prepare: async (files: Uint8Array[], p: Preparation) => {
      p.next();
      return files[0].byteLength;
    },
    present: async (n: number, p: Preparation) => {
      assert.equal(n, 3);
      p.report(2, 2);
      assert.ok(!steps.includes("ready"));
      await wait(1);
      steps.push("validated");
    },
  };
  const result = await preparePreview(base, scene, { limit, transfer }, plan, progress);
  assert.equal(result, 3);
  assert.deepEqual([...new Set(steps)], ["check", "adapter", "download", "meshes", "present", "validated", "ready"]);
  steps.length = 0;
  await assert.rejects(preparePreview(base, scene, { limit: { ...limit, gpu: 0 }, transfer }, plan, progress), /budget/);
  await assert.rejects(preparePreview(base, { ...scene, resources: [] }, { limit, transfer }, plan, progress), /manifest/);
  assert.equal(steps.length, 0);
  for (const key of ["check", "prepare", "present"]) {
    const failing = { ...plan, [key]: async () => { throw new Error("unavailable"); } };
    await assert.rejects(preparePreview(base, scene, { limit, transfer }, failing, progress), /unavailable/);
  }
  const ctrl = new AbortController();
  await assert.rejects(preparePreview(base, scene, { limit, transfer }, { ...plan, present: async () => ctrl.abort() }, progress, ctrl.signal));
  assert.ok(!steps.includes("ready"));
});

test("a failed or slow adapter probe offers a fallback without starting the renderer", async () => {
  assert.ok(!await canDrawPreview(undefined));
  assert.ok(!await canDrawPreview({ requestAdapter: async () => null }));
  assert.ok(!await canDrawPreview({ requestAdapter: async () => { throw new Error("adapter lost"); } }));
  assert.ok(!await canDrawPreview({ requestAdapter: () => new Promise(() => {}) }, 5));
  assert.ok(await canDrawPreview({ requestAdapter: async () => ({} as GPUAdapter) }));
});

test("a hidden pipeline discovery pass always restores the backend, including exceptions", async () => {
  const jobs: number[] = [];
  const request = { material: { isMeshStandardNodeMaterial: true }, pipeline: {} };
  class Backend {
    rendered = 0;
    ready = false;
    createRenderPipeline(_object: object, pending: Promise<unknown>[] | null) {
      pending?.push(wait(1).then(() => { this.ready = true; }));
    }
    draw(_object: object, _info: unknown) { this.rendered++; }
    get() { return { pipeline: this.ready }; }
  }
  const backend = new Backend();
  const discover = () => { backend.createRenderPipeline(request, null); backend.draw(request, {}); };
  await preparePipelines(backend, discover, count => jobs.push(count));
  assert.deepEqual(jobs, [0, 1]);
  assert.ok(backend.ready);
  assert.equal(backend.rendered, 0);
  backend.draw(request, {});
  assert.equal(backend.rendered, 1);
  await assert.rejects(preparePipelines(backend, () => { discover(); throw new Error("discovery failed"); }, () => {}), /discovery failed/);
  assert.ok(!Object.hasOwn(backend, "createRenderPipeline"));
  assert.ok(!Object.hasOwn(backend, "draw"));
  backend.get = () => ({ pipeline: false });
  await assert.rejects(preparePipelines(backend, discover, () => {}), /compile/);
});

test("a managed canvas is visible only during a ready visit", async () => {
  const canvas = { hidden: false } as HTMLCanvasElement;
  const visible: boolean[] = [];
  let receive!: (event: PreviewMessage<never>) => void;
  const mount = (revealOnReady?: boolean) => mountPreview<string, never, never>({
    canvas, revealOnReady, visit: "one", module: "unused",
    message: () => visible.push(!canvas.hidden),
    inline: async () => ({ connect(send) {
      receive = send;
      return { input() {}, stop() {} };
    } })
  });
  const progress = (ready: boolean) => receive({ type: "progress", progress: { ready } as Progress });
  const first = mount(true);
  assert.ok(canvas.hidden);
  await wait(1);
  progress(false);
  progress(true);
  first.stop();
  assert.ok(canvas.hidden);
  progress(true); // Late progress must not reveal a cancelled visit.
  assert.ok(canvas.hidden);
  const failed = mount(true);
  await wait(1);
  receive({ type: "error", message: "lost" });
  failed.stop();
  assert.deepEqual(visible, [false, true, false]);
  const manual = mount();
  await wait(1);
  progress(true);
  assert.ok(canvas.hidden);
  canvas.hidden = false;
  manual.stop();
  assert.ok(!canvas.hidden);
});


test("inline visit queues early input and drops late events after cancellation", async () => {
  const sent: string[] = [], received: string[] = [];
  let late: (m: PreviewMessage<{ type: "stats" }>) => void;
  const host = mountPreview<string, { type: "resize" }, { type: "stats" }>({
    canvas: {} as HTMLCanvasElement, visit: "a", module: "unused",
    message: e => received.push(e.type),
    inline: async () => ({ connect: send => {
      late = send;
      return { input: e => sent.push(e.type), stop: () => sent.push("stop") };
    } }),
  });
  host.input({ type: "resize" });
  await wait(1);
  late!({ type: "stats" });
  host.stop();
  host.stop();
  late!({ type: "error", message: "lost" });
  assert.deepEqual(sent, ["start", "resize", "stop"]);
  assert.deepEqual(received, ["stats"]);
});

test("a publisher can use independent Zstandard parts, decoded once in the viewer", async t => {
  const dir = mkdtempSync(join(tmpdir(), "preview-codec-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const original = Uint8Array.from({ length: 2500 }, (_, i) => (i * 7 + 13) % 100);
  const split = writeParts(dir, "test", original, 805, "zstd");
  const [joined] = await loadAssets(base, split, { ...policy,
    fetch: async url => new Response(readFileSync(join(dir, new URL(String(url)).pathname.slice(6)))),
  });
  assert.deepEqual(joined, original);
});

test("discovery and the visual check use distinct, isolated frames, even on rejection", async () => {
  for (const outcome of ["pass", "no check", "empty", "truncated", "cancel", "throw"] as const) {
    const signal = new AbortController(), original = {};
    let active: unknown = original, face = 4, mip = 2, frames = 0, released = 0, checks = 0;
    const renderer = {
      backend: {}, frameAutoUpdate: true, getRenderTarget: () => active,
      getActiveCubeFace: () => face, getActiveMipmapLevel: () => mip,
      setRenderTarget(next: unknown, cube = 0, level = 0) {
        active = next; face = cube; mip = level;
      },
      updateFrame(dt: number) {
        assert.equal(dt, 0);
        assert.equal(renderer.frameAutoUpdate, false);
        frames++;
      },
      async readRenderTargetPixelsAsync(target: unknown, x: number, y: number, w: number, h: number) {
        assert.equal(target, active);
        assert.deepEqual([x, y, w, h], [0, 0, 128, 72]);
        assert.equal(frames, 1);
        if (outcome === "cancel") signal.abort(new Error("Cancelled"));
        return new Uint8Array(w * h * 4 + 8).subarray(outcome === "truncated" ? 9 : 8);
      }
    };
    const work = preparePreviewSurface(renderer as unknown as Parameters<typeof preparePreviewSurface>[0], () => {
      assert.equal(frames, 0);
      assert.notEqual(active, original);
      (active as EventTarget).addEventListener("dispose", () => released++);
      if (outcome === "throw") throw new Error("Discovery failed");
    }, () => {}, {
      signal: signal.signal,
      check: outcome === "no check" ? undefined : {
        draw() { assert.equal(frames, 1); assert.notEqual(active, original); },
        accept(sample) {
          checks++;
          assert.equal(sample.pixels.byteOffset, 8);
          assert.equal(sample.pixels.length, sample.width * sample.height * 4);
          return outcome !== "empty";
        }
      }
    });
    if (outcome === "pass" || outcome === "no check") await work;
    else await assert.rejects(work, outcome === "throw" ? /Discovery failed/ : outcome === "cancel" ? /Cancelled/ : /visual check/);
    assert.equal(checks, Number(outcome === "pass" || outcome === "empty"));
    assert.equal(frames, outcome === "throw" ? 0 : outcome === "pass" ? 2 : 1);
    assert.equal(active, original);
    assert.deepEqual([face, mip, released, renderer.frameAutoUpdate], [4, 2, 1, true]);
  }
});
