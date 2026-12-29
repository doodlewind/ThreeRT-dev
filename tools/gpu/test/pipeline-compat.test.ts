import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

const script = buildSync({
  entryPoints: [join(import.meta.dirname, "../../../webgpu/js/webgpu.ts")],
  format: "iife", globalName: "bridge", bundle: true, write: false,
}).outputFiles[0].text;

for (const kind of ["Render", "Compute"]) {
  test(`create${kind}PipelineAsync has the result of the compiler queue`, { timeout: 3000 }, async () => {
    const results: unknown[] = [], asked: [unknown, number][] = [];
    const native: Record<string, unknown> = { takeErrors: () => null, poll: () => results.splice(0) };
    const api = runInNewContext(script + "\nbridge", { __native: { gpu: native }, setTimeout });
    api.installWebGPU();
    const device = new api.GPUDevice(new Set(), {}, {});
    const make = (desc: object) => device[`create${kind}PipelineAsync`](desc);
    const queue = (...answer: unknown[]) => native.queuePipeline = (spec: string, compute: number) => {
      asked.push([JSON.parse(spec).label, compute]);
      results.push(asked.length, answer);
      return asked.length;
    };

    const desc = { label: "original" };
    queue(23, null);
    const pending = make(desc);
    desc.label = "changed after submission";
    const pipeline = await pending;
    assert.ok(pipeline instanceof api[`GPU${kind}Pipeline`]);
    assert.equal(pipeline._id, 23);
    assert.equal(pipeline.label, "original");
    assert.deepEqual(asked, [["original", kind === "Compute" ? 1 : 0]]);

    queue(0, "invalid descriptor", "validation");
    await assert.rejects(make(desc), { name: "GPUPipelineError", reason: "validation" });
    // What is known at once needs no queue.
    native.queuePipeline = () => [0, "internal error", "internal"];
    await assert.rejects(make(desc), { name: "GPUPipelineError", reason: "internal" });
    native.queuePipeline = () => { throw new Error("invalid type"); };
    await assert.rejects(make(desc), { name: "TypeError", message: "invalid type" });
  });
}

test("a ray scene prepares its shaders in the compiler queue", async () => {
  const results: unknown[] = [];
  const native: Record<string, unknown> = {
    createRayScene: () => 1,
    worldPlaces: () => 0,
    createShaderModule: () => 7,
    takeErrors: () => null,
    poll: () => results.splice(0),
  };
  const api = runInNewContext(script + "\nbridge", { __native: { gpu: native }, setTimeout });
  api.installWebGPU();
  const device = new api.GPUDevice(new Set(), {}, {});
  native.queueShaderModule = (code: string) => {
    results.push(41, code === "ok" ? [11, null] : [0, "shader error", "validation"]);
    return 41;
  };
  const scene = device.createRayScene();
  const module = await scene.prepareShader({ code: "ok", label: "view" });
  assert.ok(module instanceof api.GPUShaderModule);
  assert.equal(module.label, "view");
  assert.equal(module._id, 11);
  await assert.rejects(scene.prepareShader({ code: "error" }), {
    name: "GPUPipelineError", reason: "validation", message: "shader error",
  });
  assert.equal(device.createShaderModule({ code: "ok" })._id, 7);
});

test("a ray scene says at once what is wrong with what is made, and leaves the error scopes as they were", () => {
  const scopes: { filter: string; error: [number, string] | null }[] = [];
  const native = {
    createRayScene: () => 1,
    worldPlaces: () => 0,
    takeErrors: () => null,
    pushErrorScope: (filter: string) => scopes.push({ filter, error: null }),
    popErrorScope: () => scopes.pop()!.error,
    createShaderModule(code: string) {
      if (code !== "ok") scopes.findLast(({ filter }) => filter === code)!.error = [0, `bad ${code}`];
      return 7;
    },
  };
  const api = runInNewContext(script + "\nbridge", { __native: { gpu: native } });
  api.installWebGPU();
  const device = new api.GPUDevice(new Set(), {}, {});
  const scene = device.createRayScene();
  const errorOf = (code: string) => scene.errorOf(() => device.createShaderModule({ code }));
  scopes.push({ filter: "validation", error: null });
  assert.deepEqual(["ok", "validation", "internal", "ok"].map(errorOf), [null, "bad validation", "bad internal", null]);
  assert.throws(() => scene.errorOf(() => { throw new Error("not the device"); }), /not the device/);
  assert.deepEqual(scopes, [{ filter: "validation", error: null }]);
});

test("a GPU wake replaces the timer without losing pending work or polling twice", async () => {
  const results: number[] = [];
  const timers = new Map<number, () => void>();
  const rt: { gpu?: () => void } = {};
  let timer = 0, token = 0, polls = 0;
  const native = {
    takeErrors: () => null,
    workDone: () => ++token,
    poll() { polls++; return results.splice(0); },
  };
  const api = runInNewContext(script + "\nbridge", {
    __native: { gpu: native }, __rt: rt,
    setTimeout(fn: () => void) { timers.set(++timer, fn); return timer; },
    clearTimeout(id: number) { timers.delete(id); },
  });
  api.installWebGPU();
  const queue = new api.GPUDevice(new Set(), {}, {}).queue;
  const first = queue.onSubmittedWorkDone(), next = queue.onSubmittedWorkDone();
  assert.deepEqual([...timers.keys()], [1]);
  results.push(1, 0);
  rt.gpu!();
  await first;
  assert.deepEqual([...timers.keys()], [2]);
  results.push(2, 0);
  // A runtime without a second wake still has a timer as a fallback.
  const fn = timers.get(2)!;
  timers.delete(2);
  fn();
  await next;
  assert.equal(timers.size, 0);
  assert.equal(polls, 2);
});

test("a dropped work-done registration rejects only its own promise", async () => {
  const events: number[] = [];
  let token = 0;
  const native = {
    workDone: () => ++token,
    poll: () => events.splice(0),
    takeErrors: () => null,
  };
  const api = runInNewContext(script + "\nbridge", { __native: { gpu: native }, setTimeout });
  api.installWebGPU();
  const queue = new api.GPUDevice(new Set(), {}, {}).queue;

  const dropped = queue.onSubmittedWorkDone();
  const next = queue.onSubmittedWorkDone();
  events.push(1, 1, 2, 0);
  await assert.rejects(dropped, { name: "OperationError" });
  assert.equal(await next, undefined);
});
