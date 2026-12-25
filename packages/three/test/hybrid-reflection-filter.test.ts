import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { directPlan } from "../src/hybrid/view/frame-plan.ts";
import { checkHybridOptions } from "../src/hybrid/settings/options.ts";
import { Access, RenderGraph } from "../src/hybrid/graph/graph.ts";
import type { Batch } from "../src/hybrid/view/program.ts";
import { Shader } from "../src/hybrid/graph/shader.ts";
import { TemporalFilter } from "../src/hybrid/lighting/temporal.ts";
import { ViewParams } from "../src/hybrid/view/view.ts";

test("independent reflection history requires a boolean override", () => {
  checkHybridOptions({ reflectionDenoising: true });
  checkHybridOptions({ reflectionDenoising: false });
  assert.throws(() => checkHybridOptions({ reflectionDenoising: "off" as unknown as boolean }), /reflectionDenoising/);
});

// The resources of the real passes, without their work.
const shader = new Shader("history", `
@group(0) var signalIn: texture_2d<f32>;
@group(0) var signalBefore: texture_2d<f32>;
@group(0) var signalOut: texture_storage_2d<rgba8unorm,write>;
@group(0) var diffuseIn: texture_2d<f32>;
@group(0) var specularIn: texture_2d<f32>;
@group(0) var specularOut: texture_storage_2d<rgba16float,write>;
@group(0) var previousDiffuse: texture_2d<f32>;
@group(0) var previousSpecular: texture_2d<f32>;
@group(0) var reflectionError: texture_2d<u32>;
@group(0) var reflectionErrorOut: texture_storage_2d<r32uint,write>;
@group(0) var oldGuide: texture_2d<u32>;
@group(0) var newGuide: texture_storage_2d<rgba32uint,write>;
@group(0) var velocityOut: texture_storage_2d<rgba16float,write>;
@group(0) var velocity: texture_2d<f32>;
@group(0) var oldMoments: texture_2d<u32>;
@group(0) var newMoments: texture_storage_2d<r32uint,write>;
@compute @workgroup_size(8,8) fn reproject() { _ = oldGuide; _ = newGuide; _ = velocityOut; }
@compute @workgroup_size(8,8) fn accumulateShadows() { _ = signalIn; _ = signalBefore; _ = signalOut; _ = velocity; }
@compute @workgroup_size(8,8) fn accumulateReflections() {
  _ = diffuseIn; _ = specularIn; _ = specularOut; _ = previousDiffuse; _ = previousSpecular; _ = reflectionErrorOut;
  _ = oldGuide; _ = velocity; _ = oldMoments; _ = newMoments;
}
@compute @workgroup_size(8,8) fn filterReflections() { _ = diffuseIn; _ = previousSpecular; _ = specularOut; _ = oldGuide; _ = oldMoments; }
@compute @workgroup_size(8,8) fn accumulateDiffuse() { _ = signalIn; _ = signalBefore; _ = signalOut; _ = velocity; _ = reflectionError; }`);
const order = ["reproject", "accumulateShadows", "accumulateReflections", "filterReflections", "accumulateDiffuse"] as const;
const batch = Object.fromEntries(order.map(name => [name, shader.kernel(name, name)])) as unknown as Batch;
const reproject = batch.reproject!;

test("reflection history uses the current parity across display filtering, regridding and disposal", t => {
  for (const [key, value] of Object.entries({
    GPUTextureUsage: { TEXTURE_BINDING: 4, STORAGE_BINDING: 8, COPY_DST: 2, COPY_SRC: 1 }, GPUShaderStage: { COMPUTE: 4 },
  })) if (!(key in globalThis)) {
    Reflect.set(globalThis, key, value);
    t.after(() => { Reflect.deleteProperty(globalThis, key); });
  }
  const textures = new Set<GPUTexture>();
  function texture(width: number, height: number, format: GPUTextureFormat, usage = 4) {
    const image = {
      format, width, height, usage,
      createView: () => image,
      destroy() { assert.ok(textures.delete(image), "double destroy"); },
    } as unknown as GPUTexture;
    textures.add(image);
    return image;
  }
  type Command = { label: string; entries: GPUTexture[] };
  const commands: Command[] = [];
  const encoder = {
    beginComputePass: () => ({
      setPipeline() {},
      setBindGroup(_index: number, group: Command) { commands.push(group); },
      dispatchWorkgroups() {},
      end() {},
    }),
    copyTextureToTexture() {},
    finish() {},
  } as unknown as GPUCommandEncoder;
  const device = {
    createTexture({ size: [w,h], format, usage }: { size: number[]; format: GPUTextureFormat; usage: number }) {
      return texture(w,h,format,usage);
    },
    createBindGroup: ({ label, entries }: GPUBindGroupDescriptor) => ({ label, entries: Array.from(entries, e => e.resource) }),
    createCommandEncoder: () => encoder,
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    queue: { submit() {} },
  } as unknown as GPUDevice;
  const named = (command: Command) => {
    const { bindings } = shader.kernel(command.label);
    return Object.fromEntries(bindings.map(({ name }, i) => [name, command.entries[i]]));
  };
  const graph = new RenderGraph(device);
  const filter = new TemporalFilter(device, 12);
  const camera = new T.PerspectiveCamera();
  const scene = new T.Scene();
  let frame = 0, ages: number[] = [];
  function draw(w: number, h: number, source = "rays") {
    const outputs = [texture(w,h,"rgba8unorm"),texture(w,h,"rgba16float"),texture(w,h,"rgba16float")];
    const params = ViewParams.create();
    filter.prepare(params,scene,camera,null,[],undefined,false,undefined,directPlan,{ diffuse: source, reflections: source });
    ages = [params.hasHistory, Math.min(params.diffuseAge, 2), Math.min(params.reflectionAge, 2)];
    graph.beginRecording(++frame);
    const handles = outputs.map((output, i) => graph.import("output " + i, output));
    const motion = filter.reproject(graph, reproject, {}, handles);
    const targets = filter.targets(graph, handles, true);
    // The rays write all three.
    for (const target of targets) graph.addComputePass("rays").useTexture(target, Access.writeAll).setRenderFunc(() => {});
    filter.accumulate(graph, batch, {}, motion, targets, handles);
    graph.endRecordingAndExecute(encoder);
    const passes = commands.splice(0);
    assert.deepEqual(passes.map(p => p.label), order);
    const [motionPass, shadows, reflections, display, diffuse] = passes.map(named);
    assert.equal(motionPass.oldGuide, reflections.oldGuide);
    assert.equal(motionPass.newGuide, display.oldGuide);
    assert.equal(reflections.newMoments, display.oldMoments);
    assert.notEqual(reflections.oldMoments, display.oldMoments);
    assert.equal(display.specularOut, outputs[2]);
    assert.equal(display.previousSpecular, reflections.previousSpecular);
    assert.notEqual(reflections.specularIn, outputs[2]);
    // Every signal has a history of its own, and the errors of the reflections go into that of the diffuse light.
    assert.equal(new Set([shadows.signalBefore, diffuse.signalBefore, reflections.previousSpecular]).size, 3);
    assert.deepEqual([shadows.signalOut, diffuse.signalOut], outputs.slice(0, 2));
    assert.equal(diffuse.signalIn, reflections.diffuseIn);
    assert.equal(diffuse.signalBefore, reflections.previousDiffuse);
    assert.equal(diffuse.reflectionError, reflections.reflectionErrorOut);
    assert.equal(filter.reflectionBytes, w*h*8);
    outputs.forEach(o => o.destroy());
    return Object.assign(reflections, { shadowsBefore: shadows.signalBefore });
  }
  const first = draw(51,33);
  const next = draw(51,33);
  assert.equal(first.newMoments, next.oldMoments);
  filter.resize(39,25,true);
  const [signals,moments] = commands.splice(0);
  assert.equal(signals.entries.length,8);
  assert.equal(moments.entries.length,2);
  assert.equal(moments.entries[0],next.newMoments);
  assert.equal(moments.entries[1].format,"r32uint");
  assert.equal(draw(39,25).oldMoments,moments.entries[1]);
  assert.deepEqual(ages,[1,2,2]);
  // Light from probes is no history for light from rays. The surfaces and the shadows go on.
  const kept = draw(39,25), switched = draw(39,25,"probes");
  assert.deepEqual(ages,[1,1,1]);
  assert.equal(switched.shadowsBefore,kept.shadowsBefore);
  assert.equal(filter.hasPreviousView,true);
  assert.notEqual(switched.previousSpecular,kept.previousSpecular);
  assert.equal(switched.velocity,kept.velocity);
  assert.notEqual(switched.oldMoments,kept.newMoments);
  draw(39,25,"probes");
  assert.deepEqual(ages,[1,2,2]);
  filter.reset();
  filter.resize(27,17,true);
  assert.equal(commands.length,0);
  assert.equal(filter.reflectionBytes,0);
  draw(27,17);
  filter.dispose();
  graph.dispose();
  assert.equal(textures.size,0);

  // A temporal upscaler with no separate lighting accumulator still needs
  // the old visibility guide and jitter in the new pixel units.
  const motion = new TemporalFilter(device, 12, false);
  const params = ViewParams.create();
  const input = texture(64,32,"rgba16float");
  motion.prepare(params,scene,camera,null,[],undefined,false,undefined,{ ...directPlan, jitter: [0.25, -0.25] });
  graph.beginRecording(++frame);
  motion.reproject(graph, reproject, {}, [graph.import("input", input)]);
  graph.endRecordingAndExecute(encoder);
  const geometry = named(commands.splice(0)[0]);
  motion.resize(32,16,true);
  const [transfer] = commands.splice(0);
  assert.equal(transfer.entries.length,2);
  assert.equal(transfer.entries[0],geometry.newGuide);
  assert.equal(motion.prepare(params,scene,camera,null,[]),2);
  assert.equal(motion.hasPreviousView,true);
  assert.deepEqual([...params.previousJitter],[0.125,-0.125]);
  motion.dispose();
  input.destroy();
  assert.equal(textures.size,0);
});
