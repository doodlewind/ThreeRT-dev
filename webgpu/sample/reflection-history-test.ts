/// <reference types="@webgpu/types" />
// A tiny synthetic old frame isolates receiver visibility from reflected
// distance. Run the same WGSL as the temporal filter, including its packing.
import { depthWGSL } from "../../packages/three/src/hybrid/view/depth.ts";
import { decodeNormal, reflectionGuide, shownWGSL } from "../../packages/three/src/hybrid/view/guide.ts";
import { historyCoordinates, reflectionFootprint } from "../../packages/three/src/hybrid/lighting/history.ts";
import { Shader, type Bindable } from "../../packages/three/src/hybrid/graph/shader.ts";
import { skyMotionWGSL } from "../../packages/three/src/hybrid/lighting/sky-motion.ts";
import { ViewParams } from "../../packages/three/src/hybrid/view/view.ts";

declare const __native: { sys: { exit(code: number): void } };

const kernel = new Shader("reflection history check", `
${ViewParams.wgsl}
var<private> params: ViewParams;
@group(0) var oldGuide: texture_2d<u32>;
@group(0) var previousSpecular: texture_2d<f32>;
@group(0) var<storage,read_write> result: array<f32>;
${depthWGSL}
${decodeNormal}
${reflectionGuide}
${shownWGSL}
${historyCoordinates}
${skyMotionWGSL}
${reflectionFootprint(true,true)}

fn red(q: vec2i, delta: vec2f) -> f32 {
  return previousReflection(vec2f(q)+delta,q,textureLoad(previousSpecular,q,0)).r;
}

@compute @workgroup_size(1)
fn check() {
  params.jitter = vec2f(0.125,0.25);
  params.previousJitter = vec2f(-0.125,-0.25);
  let motion = historyVelocity(vec2f(8.499,-8.501));
  let q = historyPixel(vec2i(16),vec2u(32),motion);
  result[0] = f32(q.x);
  result[1] = f32(q.y);

  // Infinite far plane, near = 1. World depth is -1 / (1 - z).
  let x = vec4f(0.125,0,0,0);
  let y = vec4f(0,0.0625,0,0);
  params.previousWorldFromClip = mat4x4f(x,y,vec4f(0,0,0,-1),vec4f(0,0,-1,0));
  result[2] = red(vec2i(0,0),vec2f(0.49,0));
  result[3] = red(vec2i(0,1),vec2f(0.49,0));
  result[4] = red(vec2i(2,0),vec2f(0.49,0));
  result[5] = red(vec2i(0,0),vec2f(0.4,0.25));
  result[6] = materialSupport(vec2i(0),vec2u(4,2),textureLoad(oldGuide,vec2i(0),0),109u << 8u);

  // Orthographic view. A shift of 0.025 in device depth is 4 pixels
  // along Z, but still in the same plane with normal (4, 0, 1).
  params.previousWorldFromClip = mat4x4f(x,y,vec4f(0,0,-10,0),vec4f(0,0,0,1));
  result[7] = red(vec2i(0,0),vec2f(0.49,0));
  result[8] = red(vec2i(2,1),vec2f(0.49,0));

  // The centre ray of a 9x9 view. Neither camera's translation nor
  // opposite quarter-pixel jitters should contribute to sky motion.
  let right = vec4f(1,0,0,0);
  let up = vec4f(0,1,0,0);
  let shift = vec4f(7,-3,5,6);
  let eye = vec4f(2,-3,4,1);
  params.eye = eye.xyz;
  params.perspective = eye.w;
  params.jitter = vec2f(0.25,-0.25);
  params.previousJitter = vec2f(-0.25,0.25);
  let j = 0.5/9.0;
  let origin = eye*0.25;
  params.worldFromClip = mat4x4f(right,up,-eye,origin+vec4f(j,j,-1,0));
  params.previousClipFromWorld = mat4x4f(right,up,vec4f(-j,-j,-1,-1),shift);
  let stationary = skyVelocity(vec2i(4),vec2u(9));
  result[9] = stationary.x;
  result[10] = stationary.y;
  // Turn left and up. The old coordinate moves left and up in image space.
  params.jitter = vec2f(0);
  params.previousJitter = vec2f(0);
  params.worldFromClip[3] = origin+vec4f(normalize(vec3f(-0.25,0.5,-1)),0);
  params.previousClipFromWorld[2] = vec4f(0,0,-1,-1);
  let rotated = skyVelocity(vec2i(4),vec2u(9));
  result[11] = rotated.x;
  result[12] = rotated.y;
}
`).kernel("check");

async function main() {
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter!.requestDevice();
  const size: GPUExtent3D = [4, 2];
  const texture = (format: GPUTextureFormat) => device.createTexture({
    size, format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const guide = texture("rgba32uint");
  const light = texture("rgba16float");
  const depth = new Float32Array([0.5, 0.9, 0.5, 1 - 0.625 / 1.75, 0.5, 0.5, 0.5, 0.525]);
  const bits = new Uint32Array(depth.buffer);
  const guides = new Uint32Array(32);
  const radiance = new Uint16Array(32);
  for (let i = 0; i < 8; i++) {
    const octX = i % 4 < 2 ? 0 : Math.round(0.8 * 32767);
    guides.set([bits[i], octX, 1, ((i % 2 ? 109 : 100) << 8) | 8], 4 * i);
    radiance.set([i % 2 ? 0x3c00 : 0, 0, 0, 0x3c00], 4 * i);
  }
  device.queue.writeTexture({ texture: guide }, guides, { bytesPerRow: 64 }, size);
  device.queue.writeTexture({ texture: light }, radiance, { bytesPerRow: 32 }, size);

  // For the diagonal footprint discard only the right tap (weight 0.3).
  const expected = [25, 8, 0, 0.49, 0.49, 0.1 / 0.7, 0, 0, 0.49, 0, 0, -1.125, -2.25];
  const bytes = expected.length * 4;
  const output = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size: bytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const resources: Record<string, Bindable> = { oldGuide: guide, previousSpecular: light, result: output };
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(kernel.pipeline(device));
  pass.setBindGroup(0, kernel.group(device, kernel.bindings.map(({ name }) => resources[name])));
  pass.dispatchWorkgroups(1);
  pass.end();
  encoder.copyBufferToBuffer(output, 0, read, 0, bytes);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const actual = new Float32Array(read.getMappedRange());
  expected.forEach((value, i) => {
    if (!(Math.abs(actual[i] - value) < 1e-5)) throw Error(`history probe ${i} returned ${actual[i]}, expected ${value}`);
  });
  read.unmap();
  for (const resource of [guide, light, output, read]) resource.destroy();
  console.log("reflection history checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
