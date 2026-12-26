import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

// A JS-only update can run on either generation of the native pipeline API.
const script = buildSync({
  entryPoints: [join(import.meta.dirname, "../../../webgpu/js/webgpu.ts")],
  format: "iife", globalName: "bridge", bundle: true, write: false,
}).outputFiles[0].text;

for (const kind of ["Render", "Compute"]) {
  test(`create${kind}PipelineAsync preserves results on older native hosts`, { timeout: 3000 }, async () => {
    const native: Record<string, unknown> = {};
    const api = runInNewContext(script + "\nbridge", { __native: { gpu: native } });
    api.installWebGPU();
    const device = new api.GPUDevice(new Set(), {}, {});
    const method = `create${kind}PipelineAsync`;
    const desc = { label: "original" };

    native[method] = () => [17, null];
    const direct = await device[method](desc);
    assert.ok(direct instanceof api[`GPU${kind}Pipeline`]);
    assert.equal(direct._id, 17);

    native[method] = (_spec: string, done: (id: number, error: string | null) => void) => {
      queueMicrotask(() => done(23, null));
      return null;
    };
    const pending = device[method](desc);
    desc.label = "changed after submission";
    const callback = await pending;
    assert.equal(callback._id, 23);
    assert.equal(callback.label, "original");

    native[method] = (_spec: string, done: (id: number, error: string) => void) =>
      queueMicrotask(() => done(0, "invalid descriptor"));
    await assert.rejects(device[method](desc), { name: "GPUPipelineError", reason: "validation" });
    native[method] = () => { throw new Error("invalid type"); };
    await assert.rejects(device[method](desc), { name: "TypeError", message: "invalid type" });
  });
}

test("ray-scene preparation uses the compiler queue only when supplied by the host", async () => {
  const results: unknown[] = [];
  const native: Record<string, unknown> = {
    createRayScene: () => 1,
    createShaderModule: () => 7,
    takeErrors: () => null,
    poll: () => results.splice(0),
  };
  const api = runInNewContext(script + "\nbridge", { __native: { gpu: native }, setTimeout });
  api.installWebGPU();
  const device = new api.GPUDevice(new Set(), {}, {});
  assert.equal(device.createRayScene().prepareShader, undefined);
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
