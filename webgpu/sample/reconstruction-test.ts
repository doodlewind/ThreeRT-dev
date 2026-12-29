/// <reference types="@webgpu/types" />
import { PerspectiveCamera, WebGPUCoordinateSystem } from "three/webgpu";
import { reflectionPdfWGSL } from "../../packages/three/src/hybrid/passes/reflections/emitter-sampling.ts";
import { lightRangeWGSL, reflectionBlend, reflectionState } from "../../packages/three/src/hybrid/passes/reflections/reflection-filter.ts";
import { RenderGraph } from "../../packages/three/src/hybrid/graph/graph.ts";
import { SuperResolution } from "../../packages/three/src/hybrid/passes/upscale/superres.ts";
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
  weights[5] = round(8.0*(reflectionFrames(0.03,true,true)+reflectionFrames(0.2,true,true)+reflectionFrames(0.7,true,false)))/8.0;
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
  weights[24] = reflectionFrames(0.0,false,true);
  weights[25] = reflectionFrames(0.025,false,true);
  weights[26] = reflectionFrames(0.2,false,true);
  // With one ray for four pixels even a sharp mirror needs all of them.
  weights[31] = reflectionFrames(0.0,false,false);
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
    3, 7.5, 12, 0, 0, 0, 0, 12];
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

// A wall that fills the view, at rest. `at` gives the brightness of the red and the green light at a place on the
// picture, from 0 to 1 on both axes.
async function checkSuperResolution(device: GPUDevice) {
  const INPUT = 8, OUTPUT = 12, { TEXTURE_BINDING, COPY_DST, COPY_SRC, RENDER_ATTACHMENT } = GPUTextureUsage;
  const texture = (size: number, format: GPUTextureFormat, usage: number) => device.createTexture({ size: [size, size], format, usage });
  const output = texture(OUTPUT, "rgba16float", RENDER_ATTACHMENT | COPY_SRC);
  const read = device.createBuffer({ size: OUTPUT * 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const inputs = (size: number) => {
    const color = texture(size, "rgba16float", TEXTURE_BINDING | COPY_DST), velocity = texture(size, "rgba16float", TEXTURE_BINDING);
    const depth = texture(size, "depth32float", TEXTURE_BINDING | RENDER_ATTACHMENT), encoder = device.createCommandEncoder();
    encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
      view: depth.createView(), depthClearValue: 0.99, depthLoadOp: "clear", depthStoreOp: "store" } }).end();
    device.queue.submit([encoder.finish()]);
    return { color, velocity, depth };
  };
  const usual = inputs(INPUT), small = inputs(6);
  const camera = new PerspectiveCamera(50, 1, 0.1, 100);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  const filter = new SuperResolution(device), graph = new RenderGraph(device);
  const show = (frame: number, at: (x: number, y: number) => [number, number], input = usual) => {
    const { width } = input.color;
    const radical = (i: number, base: number) => { let f = 1, r = 0; for (; i; i = Math.floor(i / base)) r += (f /= base) * (i % base); return r - 0.5; };
    const dx = radical(frame % 18 + 1, 2), dy = radical(frame % 18 + 1, 3), pixels = new Uint16Array(width * width * 4);
    // Half floats of 0 and 1 are all that it needs.
    for (let y = 0, i = 0; y < width; y++) for (let x = 0; x < width; x++, i += 4) {
      const [red, green] = at((x + 0.5 + dx) / width, (y + 0.5 + dy) / width);
      pixels.set([red * 0x3c00, green * 0x3c00, 0, 0x3c00], i);
    }
    device.queue.writeTexture({ texture: input.color }, pixels, { bytesPerRow: width * 8 }, [width, width]);
    graph.beginRecording(frame);
    filter.record(graph, { ...input, motionScale: [1, 1], output, camera, projection: camera.projectionMatrix, dx, dy, exposure: 1, reset: frame === 0 });
    graph.endRecordingAndExecute();
  };
  const half = (bits: number) => { const e = bits >> 10 & 31, m = bits & 1023; return e ? 2 ** (e - 15) * (1 + m / 1024) : m * 2 ** -24; };
  const pixels = async () => {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: output }, { buffer: read, bytesPerRow: 256 }, [OUTPUT, OUTPUT]);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const data = new Uint16Array(read.getMappedRange().slice(0));
    read.unmap();
    return (x: number, y: number) => [half(data[y * 128 + x * 4]!), half(data[y * 128 + x * 4 + 1]!)] as const;
  };

  // The wall turns from red to green while nothing moves.
  show(0, () => [1, 0]);
  show(1, () => [0, 1]);
  const turned = await pixels();
  for (let y = 0; y < OUTPUT; y++) for (let x = 0; x < OUTPUT; x++) {
    const [red, green] = turned(x, y);
    if (red > 0.016 || green < 0.875) throw Error("stale color at " + x + "," + y);
  }

  // A line that covers a quarter of a sample is hit in every fourth frame or so. It has to be there in all of them.
  const line = 5.5 / OUTPUT, width = 0.25 / INPUT;
  let least = 1, most = 0;
  for (let frame = 0; frame < 108; frame++) {
    show(frame, x => [0, Math.abs(x - line) < width / 2 ? 1 : 0]);
    if (frame < 90) continue;
    const drawn = await pixels();
    for (let y = 2; y < OUTPUT - 2; y++) {
      least = Math.min(least, drawn(5, y)[1]);
      most = Math.max(most, drawn(5, y)[1]);
    }
  }
  console.log("thin line", least.toFixed(3), most.toFixed(3));
  if (least < 0.05) throw Error("a thin line fades to " + least);

  // Fewer samples in a frame go on with the picture of the frames before.
  const edge = (x: number): [number, number] => [0, x < 0.5 ? 1 : 0];
  for (let frame = 0; frame < 60; frame++) show(frame, edge);
  const before = await pixels();
  show(60, edge, small);
  const after = await pixels();
  let change = 0;
  for (let x = 0; x < OUTPUT; x++) change = Math.max(change, Math.abs(after(x, 6)[1] - before(x, 6)[1]));
  console.log("another size changes the picture by", change.toFixed(3));
  if (change > 0.1) throw Error("another input size changes the picture by " + change);
  filter.dispose();
  graph.dispose();
  for (const resource of [...Object.values(usual), ...Object.values(small), output, read]) resource.destroy();
}

async function main() {
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter!.requestDevice();
  const read = device.createBuffer({ size: 4 * 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  await checkSuperResolution(device);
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
  read.destroy();
  console.log("reconstruction checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
