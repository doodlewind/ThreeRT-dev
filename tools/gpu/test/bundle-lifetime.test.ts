import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { buildSync } from "esbuild";

// Run with an explicit GC in an isolated process. Only check liveness, never
// rely on a finalizer running or a dead object being collected by a deadline.
async function probe(api: any) {
  let next = 1;
  const id = () => next++;
  (globalThis as any).__native = { gpu: {
    createTexture: id, createView: id, createBindGroup: id,
    createRenderBundleEncoder: id, finishBundle: id,
    finish: id, submit() {}, release() {}, takeErrors() { return null; },
  } };
  api.installWebGPU();
  const device = new api.GPUDevice(new Set(), {}, {});
  const watched = new Map<string, WeakRef<object>>();
  function record() {
    const texture = device.createTexture({ size: [1, 1], format: "rgba8unorm", usage: 4 });
    const view = texture.createView();
    const entries = [{ binding: 0, resource: view }];
    const group = device.createBindGroup({ entries });
    entries.length = 0;
    const buffer = new api.GPUBuffer(id(), { size: 4, usage: 32 });
    watched.set("texture", new WeakRef(texture));
    watched.set("view", new WeakRef(view));
    watched.set("group", new WeakRef(group));
    watched.set("index", new WeakRef(buffer));
    const encoder = device.createRenderBundleEncoder({ colorFormats: ["rgba8unorm"] });
    encoder.setBindGroup(0, group);
    encoder.setIndexBuffer(buffer, "uint16");
    return encoder.finish();
  }

  async function check(where: string) {
    await new Promise<void>(resolve => setImmediate(resolve));
    global.gc!();
    device.queue.submit([]);
    for (const [name, ref] of watched) {
      if (!ref.deref()) throw new Error(name + " lost at " + where);
    }
  }

  let bundle = record();
  await check("finish");
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({ colorAttachments: [] });
  const list = [bundle];
  pass.executeBundles(list);
  list.length = 0;
  bundle = null;
  pass.end();
  await check("encode");
  const commands = encoder.finish();
  await check("submit");
  device.queue.submit([commands]);
  if (commands._bundles || encoder._bundles) throw new Error("retained submitted bundles");
}

const bridge = buildSync({
  entryPoints: [join(import.meta.dirname, "../../../webgpu/js/webgpu.ts")],
  format: "iife", globalName: "bridge", bundle: true, write: false,
}).outputFiles[0].text;

test("captured resources survive nested submits with bundles", () => {
  const input = bridge + "\n(" + probe.toString() + ")(bridge);";
  const p = spawnSync(process.execPath, ["--expose-gc", "--input-type=commonjs", "-"], {
    input, encoding: "utf8", timeout: 15000, windowsHide: true,
  });
  assert.equal(p.status, 0, p.stderr || p.error?.message);
});
