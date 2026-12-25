/// <reference types="@webgpu/types" />
import { reflectionAngular } from "../../packages/three/src/hybrid/lighting/history.ts";
import { reflectionPdfWGSL } from "../../packages/three/src/hybrid/lights/emitter-sampling.ts";
import { lightRangeWGSL, reflectionMoments, reflectionWeights } from "../../packages/three/src/hybrid/lighting/reflection-filter.ts";
import { RenderGraph } from "../../packages/three/src/hybrid/graph/graph.ts";
import { TemporalUpscale } from "../../packages/three/src/hybrid/upscaling/upscale.ts";
import type { ViewTiming } from "../../packages/three/src/three-compat.ts";

declare const __native: { sys: { exit(code: number): void } };

// Use the production WGSL so a static camera cannot bypass per-pixel warm-up.
async function checkReflectionWeights(device: GPUDevice, read: GPUBuffer) {
  const module = device.createShaderModule({ code: `
${reflectionMoments}
${lightRangeWGSL}
${reflectionWeights}
${reflectionPdfWGSL}
${reflectionAngular}
@group(0) @binding(0) var<storage,read_write> weights: array<f32>;
@compute @workgroup_size(1) fn check() {
  weights[0] = reflectionBaseWeight(2.0,true,1.0,0.0,1.0);
  weights[1] = reflectionBaseWeight(4.0,true,0.0,1.0,1.0);
  weights[2] = reflectionBaseWeight(7.0,true,1.0,1.0,1.0);
  weights[3] = reflectionBaseWeight(10.0,true,0.0,1.0,1.0);
  weights[4] = reflectionBaseWeight(10.0,true,0.0,0.0,1.0);
  weights[5] = reflectionBaseWeight(10.0,false,1.0,1.0,1.0);
  // Compression keeps even light and the sign of a correction. A lone ray
  // counts for less than its share, and little compression leaves most of it.
  weights[6] = expandLight(compressLight(vec3f(0.5),1.0),1.0).x;
  weights[7] = expandLight(compressLight(vec3f(-0.5),1.0),1.0).x;
  weights[8] = expandLight(0.25*compressLight(vec3f(0.5),1.0),1.0).x;
  weights[9] = expandLight(0.25*compressLight(vec3f(0.5),0.1),0.1).x;
  weights[10] = expandLight(0.25*compressLight(vec3f(0.5),0.0),0.0).x;
  // Four equal shifts and one outlier have the same mean but different variance.
  weights[11] = reflectionShift(1.0,1.0,1.0,1.0);
  weights[12] = reflectionShift(1.0,4.0,1.0,1.0);
  weights[13] = reflectionShift(1.0,4.0,1.0,0.0);
  // At normal incidence this cap has four times the reflected GGX
  // density. The same direction must receive the same weight either way.
  let cone = vec4f(0,0,1,0.125);
  var p: EmitterCones;
  p.a = cone;
  p.mass.x = 1.0;
  weights[14] = reflectionPdfRatio(p, cone.xyz, 4u, 4u, 0.25, 1.0, 2.0);
  p.b = vec4f(0,0,1,0.25);
  p.mass = vec4f(0.25,0.75,0,0);
  // At the center both caps contribute, even when drawn via GGX.
  weights[15] = reflectionPdfRatio(p, cone.xyz, 4u, 4u, 0.25, 1.0, 2.0);
  weights[16] = reflectionPdfRatio(p, vec3f(1,0,0), 4u, 4u, 0.25, 0.7071, 2.0);

  // A four-frame history under motion still needs a faster response.
  // Rejection and non-overlapping footprints must clear the difference.
  weights[17] = updateReflectionDrift(0.0,2.0,0.75,1.0,4.0,1.0);
  weights[18] = updateReflectionDrift(0.5,2.0,0.0,0.0,1.0,1.0);
  weights[19] = updateReflectionDrift(0.5,2.0,0.875,1.0,8.0,0.0);
  // Packing preserves both signs, caps extreme changes and never lets
  // a partial acceptance masquerade as a lighting change.
  var m = ReflectionMoments(3.0,0.25,32.0,1.0,-0.5);
  let dim = unpackMoments(packMoments(m));
  weights[20] = dim.drift;
  weights[21] = dim.age;
  weights[22] = dim.confidence;
  m.drift = 4.0;
  weights[23] = unpackMoments(packMoments(m)).drift;
  m.confidence = 0.8;
  let partial = unpackMoments(packMoments(m));
  weights[24] = partial.drift;
  weights[25] = partial.confidence;
  m.confidence = 1.0;
  m.drift = updateReflectionDrift(REFLECTION_DRIFT_STEP,0.0,0.95,1.0,12.0,1.0);
  weights[26] = unpackMoments(packMoments(m)).drift;
  // Four agreeing taps, a lone spike, an opposing center, and a small
  // negative gap. Even coherent change must stop at the displayed value.
  weights[27] = supportedReflectionDrift(0.5,1.0,vec2f(2.0,1.0),4.0);
  weights[28] = supportedReflectionDrift(0.5,1.0,vec2f(0.5,0.25),4.0);
  weights[29] = supportedReflectionDrift(-0.5,1.0,vec2f(2.0,1.0),4.0);
  weights[30] = supportedReflectionDrift(-0.5,-0.125,vec2f(-2.0,1.0),4.0);
  // Just outside A by rounding, still inside B. Include both densities
  // when A drew the sample. A regular sample there only sees B.
  let rim = vec3f(sqrt(1.0 - 0.874999*0.874999), 0.0, 0.874999);
  weights[31] = reflectionPdfRatio(p, rim, 0u, 4u, 0.25, 1.0, 2.0);
  weights[32] = reflectionPdfRatio(p, rim, 4u, 4u, 0.25, 1.0, 2.0);
  weights[33] = reflectionPdfRatio(p, cone.xyz, 1u, 4u, 0.25, 1.0, 2.0);
  // A one-ray draw must retain both the overlapping and the GGX-only support.
  weights[34] = reflectionPdfRatio(p, cone.xyz, 0u, 1u, 0.25, 1.0, 2.0);
  weights[35] = reflectionPdfRatio(p, cone.xyz, 4u, 1u, 0.25, 1.0, 2.0);
  weights[36] = reflectionPdfRatio(p, vec3f(1,0,0), 4u, 1u, 0.25, 0.7071, 2.0);
  let z = vec3f(0,0,1);
  // Slopes of zero, one lobe width and an undefined half-vector.
  weights[37] = lobeOverlap(-z, z, z, 0.5);
  weights[38] = lobeOverlap(-z, vec3f(8,0,15)/17.0, z, 0.5);
  weights[39] = lobeOverlap(-z, -z, z, 0.5);
  let ortho = mat4x4f(vec4f(1,0,0,0),vec4f(0,1,0,0),vec4f(0,0,-2,0),vec4f(4,5,6,1));
  weights[40] = dot(historyRay(ortho,vec2f(0)),historyRay(ortho,vec2f(1)));
  let camera = mat4x4f(ortho[0],ortho[1],vec4f(-4,-5,-6,-1),vec4f(0,0,-1,0));
  weights[41] = dot(historyRay(camera,vec2f(0.5)), -z);
  // A bright neighbour crossing a dim centre must not reset it.
  weights[42] = reflectionShift(1.0,1.0,0.125,1.0);
  weights[43] = reflectionShift(1.0,1.0,0.125,0.0);
}` });
  const expected = [0.5, 0.75, 1 - 0.75 / 7, 0.95, 0.9, 0.9,
    0.5, -0.5, 1 / 11, 10 / 83, 0.125, 1, 0, 1, 4 / 7, 4 / 5.5, 4 / 3,
    0.5, 0, 0, -0.5, 32, 1, 0.5, 0, 0.8, 0, 0.4375, 0, 0, -0.125, 4 / 5.5, 4 / 4.5, 4 / 5.5,
    2 / 3.5, 2 / 3.5, 2, 1, 0.25, 0, 1, 1, 0.125, 1];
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
