/// <reference types="@webgpu/types" />
import { reflectionPdfWGSL } from "../../packages/three/src/hybrid/lights/emitter-sampling.ts";
import { lightRangeWGSL, reflectionBlend, reflectionState } from "../../packages/three/src/hybrid/lighting/reflection-filter.ts";
import { RenderGraph } from "../../packages/three/src/hybrid/graph/graph.ts";
import { TemporalUpscale } from "../../packages/three/src/hybrid/upscaling/upscale.ts";
import type { ViewTiming } from "../../packages/three/src/three-compat.ts";

declare const __native: { sys: { exit(code: number): void } };

// Use the production WGSL so a static camera cannot bypass per-pixel warm-up.
async function checkReflectionWeights(device: GPUDevice, read: GPUBuffer) {
  const module = device.createShaderModule({ code: `
${reflectionState}
${lightRangeWGSL}
${reflectionBlend}
${reflectionPdfWGSL}
@group(0) @binding(0) var<storage,read_write> weights: array<f32>;
@compute @workgroup_size(1) fn check() {
  // A past that fits counts one frame more, up to the limit. One that lies outside of its surroundings by all of their
  // extent counts for a quarter.
  let fits = historyShare(vec3f(1),vec3f(1),vec3f(0.5),1.0,3.0,12.0);
  weights[0] = fits.weight;
  weights[1] = fits.frames;
  weights[2] = historyShare(vec3f(1),vec3f(1),vec3f(0.5),1.0,12.0,12.0).frames;
  let far = historyShare(vec3f(1,0,0),vec3f(0.5,0,0),vec3f(0.5),1.0,12.0,12.0);
  weights[3] = far.frames;
  weights[4] = far.confidence;
  // Three frames are the least and twelve the most. A smooth surface that moves keeps the least.
  weights[5] = round(8.0*(reflectionFrames(0.03,true)+reflectionFrames(0.2,true)+reflectionFrames(0.7,true)))/8.0;
  // Compression keeps even light and the sign of a correction. A lone ray
  // counts for less than its share, and little compression leaves most of it.
  weights[6] = expandLight(compressLight(vec3f(0.5),1.0),1.0).x;
  weights[7] = expandLight(compressLight(vec3f(-0.5),1.0),1.0).x;
  weights[8] = expandLight(0.25*compressLight(vec3f(0.5),1.0),1.0).x;
  weights[9] = expandLight(0.25*compressLight(vec3f(0.5),0.1),0.1).x;
  weights[10] = expandLight(0.25*compressLight(vec3f(0.5),0.0),0.0).x;
  // At normal incidence this cap has four times the reflected GGX
  // density. The same direction must receive the same weight either way.
  let cone = vec4f(0,0,1,0.125);
  var p: EmitterCones;
  p.a = cone;
  p.mass.x = 1.0;
  weights[11] = reflectionPdfRatio(p, cone.xyz, 4u, 4u, 0.25, 1.0, 2.0);
  p.b = vec4f(0,0,1,0.25);
  p.mass = vec4f(0.25,0.75,0,0);
  // At the center both caps contribute, even when drawn via GGX.
  weights[12] = reflectionPdfRatio(p, cone.xyz, 4u, 4u, 0.25, 1.0, 2.0);
  weights[13] = reflectionPdfRatio(p, vec3f(1,0,0), 4u, 4u, 0.25, 0.7071, 2.0);

  // Just outside A by rounding, still inside B. Include both densities
  // when A drew the sample. A regular sample there only sees B.
  let rim = vec3f(sqrt(1.0 - 0.874999*0.874999), 0.0, 0.874999);
  weights[14] = reflectionPdfRatio(p, rim, 0u, 4u, 0.25, 1.0, 2.0);
  weights[15] = reflectionPdfRatio(p, rim, 4u, 4u, 0.25, 1.0, 2.0);
  weights[16] = reflectionPdfRatio(p, cone.xyz, 1u, 4u, 0.25, 1.0, 2.0);
  // A one-ray draw must retain both the overlapping and the GGX-only support.
  weights[17] = reflectionPdfRatio(p, cone.xyz, 0u, 1u, 0.25, 1.0, 2.0);
  weights[18] = reflectionPdfRatio(p, cone.xyz, 4u, 1u, 0.25, 1.0, 2.0);
  weights[19] = reflectionPdfRatio(p, vec3f(1,0,0), 4u, 1u, 0.25, 0.7071, 2.0);
  // The state keeps parts of a frame, and luma and chroma lead back to the same colour.
  let kept = unpackState(packState(ReflectionState(3.0,0.25,7.25)));
  weights[20] = kept.frames;
  weights[21] = f32(abs(kept.mean-3.0) < 0.006 && abs(kept.variance-0.25) < 0.006);
  weights[22] = f32(packState(ReflectionState(0.0,0.0,1.0)) != 0u);
  weights[23] = length(fromLumaChroma(toLumaChroma(vec3f(0.25,-0.5,2.0)))-vec3f(0.25,-0.5,2.0));
  weights[24] = reflectionFrames(0.0,false);
  weights[25] = reflectionFrames(0.025,false);
  weights[26] = reflectionFrames(0.2,false);
  // A past within the extent of its surroundings stays. One beyond it moves straight towards their middle.
  let near = Surroundings(vec3f(0.5,0.1,0),vec3f(0.2,0.1,0));
  weights[27] = length(holdPast(vec3f(0.6,0,0),near,1.0)-vec3f(0.6,0,0));
  weights[28] = length(holdPast(vec3f(0.1,0.3,0),near,1.0)-vec3f(0.3,0.2,0));
  // So does one that differs in hue by no more than a half float can tell.
  weights[30] = length(holdPast(vec3f(0.6,0.12,0.0004),near,1.0)-vec3f(0.6,0.12,0.0004));
  // Where all is dark by now nothing is left of it.
  weights[29] = length(holdPast(vec3f(1,-0.5,0.2),Surroundings(vec3f(0),vec3f(0)),1.0));
}` });
  const expected = [0.75, 4, 12, 4, 0.25, 3 + 7.375 + 12,
    0.5, -0.5, 1 / 11, 10 / 83, 0.125, 4 / 7, 4 / 5.5, 4 / 3,
    4 / 5.5, 4 / 4.5, 4 / 5.5, 2 / 3.5, 2 / 3.5, 2, 7.25, 1, 1, 0,
    3, 7.5, 12, 0, 0, 0, 0];
  const size = 4 * expected.length;
  const weights = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "check" } });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: weights } }],
  }));
  pass.dispatchWorkgroups(1);
  pass.end();
  encoder.copyBufferToBuffer(weights, 0, read, 0, size);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const actual = new Float32Array(read.getMappedRange());
  expected.forEach((weight, i) => {
    if (!(Math.abs(actual[i] - weight) < 1e-6)) throw Error("reflection weight " + i + " was " + actual[i]);
  });
  read.unmap();
  weights.destroy();
}

async function main() {
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter!.requestDevice();
  const input = () => device.createTexture({ size: [2, 2], format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const color = input(), motion = input();
  const output = device.createTexture({ size: [4, 4], format: "rgba16float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
  const read = device.createBuffer({ size: 4 * 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const upscale = new TemporalUpscale(new RenderGraph(device));
  const fill = (texture: GPUTexture, pixel: number[]) => device.queue.writeTexture(
    { texture }, new Uint16Array([...pixel, ...pixel, ...pixel, ...pixel]), { bytesPerRow: 16 }, [2, 2]);

  // A uniform changes from red to green while transforms and motion stay still.
  // FP16 encodings for 1 and 8 keep this test independent of Float16Array support.
  const one = 0x3c00;
  fill(motion, [0, 0, 0x4800, 0]);
  fill(color, [one, 0, 0, one]);
  upscale.resolve({ frame: 1, color, motion, output, dx: -0.25, dy: -0.25, reset: true });
  fill(color, [0, one, 0, one]);
  upscale.resolve({ frame: 2, color, motion, output, dx: 0.25, dy: -0.25, reset: false });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture: output }, { buffer: read, bytesPerRow: 256 }, [4, 4]);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const pixels = new Uint16Array(read.getMappedRange());
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
    const i = y * 128 + x * 4;
    if (pixels[i] > 0x2400 || pixels[i + 1] < 0x3b00) throw Error("stale color at " + x + "," + y);
  }
  read.unmap();

  await checkReflectionWeights(device, read);
  const scene = (device as GPUDevice & { createRayScene(): { viewTiming?: ViewTiming; destroy(): void } }).createRayScene();
  const timer = scene.viewTiming;
  if (timer) {
    if (!timer.begin()) throw Error("unable to start view timing");
    if (timer.readMs() !== null || timer.begin() !== null) throw Error("nested timing disturbed the outer sample");
    const clear = () => {
      const enc = device.createCommandEncoder();
      enc.clearBuffer(read);
      device.queue.submit([enc.finish()]);
    };
    clear();
    await device.queue.onSubmittedWorkDone();
    const start = performance.now();
    await new Promise(resolve => setTimeout(resolve, 150));
    const gap = performance.now() - start;
    clear();
    timer.end();
    await device.queue.onSubmittedWorkDone();
    const ms = timer.readMs();
    console.log("view GPU ms", ms, "CPU gap ms", gap);
    if (ms === null || ms <= 0 || ms >= gap) throw Error("invalid split view timing");
  }
  scene.destroy();
  upscale.dispose();
  for (const resource of [color, motion, output, read]) resource.destroy();
  console.log("reconstruction checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
