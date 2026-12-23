/// <reference types="@webgpu/types" />
// Draw into single slices of a 3D texture. Three.js bakes the light probes of
// a LightProbeGrid this way.
import * as T from "three/webgpu";
import { LightProbeGrid } from "three/addons/lighting/LightProbeGrid.js";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const width = 4;
const depth = 8;
const format = "rgba8unorm";
const old = [10, 20, 30, 40];

async function slices(device: GPUDevice) {
  const { RENDER_ATTACHMENT, COPY_SRC, COPY_DST, TEXTURE_BINDING } = GPUTextureUsage;
  const usage = RENDER_ATTACHMENT | COPY_SRC | COPY_DST | TEXTURE_BINDING;
  const volume = device.createTexture({ size: [width, width, depth], dimension: "3d", mipLevelCount: 2, format, usage });
  check(volume.usage === usage, "the texture lost a usage");
  const start = new Uint8Array(4 * width * width * depth).map((_, i) => old[i % 4]!);
  device.queue.writeTexture({ texture: volume }, start, { bytesPerRow: 4 * width, rowsPerImage: width }, [width, width, depth]);
  const module = device.createShaderModule({ code: `
    @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
      return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
    }
    @fragment fn fs() -> @location(0) vec4f { return vec4f(0.0, 1.0, 0.0, 1.0); }` });
  const pipeline = device.createRenderPipeline({
    layout: "auto", vertex: { module, entryPoint: "vs" }, fragment: { module, entryPoint: "fs", targets: [{ format }] },
  });
  const view = volume.createView({ baseMipLevel: 0, mipLevelCount: 1 });
  const small = volume.createView({ baseMipLevel: 1, mipLevelCount: 1 });
  const clear = (target: GPUTextureView, depthSlice: number | undefined, clearValue: number[]): GPURenderPassColorAttachment =>
    ({ view: target, depthSlice, loadOp: "clear", storeOp: "store", clearValue });

  const encoder = device.createCommandEncoder();
  encoder.beginRenderPass({ colorAttachments: [clear(view, 5, [1, 0, 0, 1])] }).end();
  encoder.beginRenderPass({ colorAttachments: [clear(view, 0, [0, 0, 1, 1]), null, clear(view, 7, [1, 1, 0, 1])] }).end();
  encoder.beginRenderPass({ colorAttachments: [clear(small, 3, [1, 0, 1, 1])] }).end();
  const pass = encoder.beginRenderPass({ colorAttachments: [{ view, depthSlice: 2, loadOp: "load", storeOp: "store" }] });
  pass.setPipeline(pipeline);
  pass.setViewport(0, 0, width / 2, width, 0, 1);
  pass.draw(3);
  pass.end();
  const row = 256;
  const read = device.createBuffer({ size: row * width * depth * 2, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  encoder.copyTextureToBuffer({ texture: volume }, { buffer: read, bytesPerRow: row, rowsPerImage: width }, [width, width, depth]);
  encoder.copyTextureToBuffer({ texture: volume, mipLevel: 1 },
    { buffer: read, offset: row * width * depth, bytesPerRow: row, rowsPerImage: width / 2 }, [width / 2, width / 2, depth / 2]);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const bytes = new Uint8Array(read.getMappedRange());
  const same = (name: string, offset: number, expected: number[]) => {
    const value = [...bytes.subarray(offset, offset + 4)];
    check(value.join() === expected.join(), `${name}: ${value} instead of ${expected}`);
  };
  for (let z = 0; z < depth; z++) for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
    const drawn = z === 2 && x < width / 2;
    same(`slice ${z} at ${x} ${y}`, row * (width * z + y) + 4 * x,
      z === 0 ? [0, 0, 255, 255] : z === 5 ? [255, 0, 0, 255] : z === 7 ? [255, 255, 0, 255] : drawn ? [0, 255, 0, 255] : old);
  }
  for (let z = 0; z < depth / 2; z++)
    same(`level 1 slice ${z}`, row * (width * depth + width / 2 * z), z === 3 ? [255, 0, 255, 255] : [0, 0, 0, 0]);
  read.unmap();

  // A 3D view needs a slice inside its level, and a 2D view takes none.
  const flat = device.createTexture({ size: [width, width], format, usage }).createView();
  for (const [name, target, slice] of [
    ["no slice", view, undefined], ["slice 8", view, 8], ["slice 4 of level 1", small, 4], ["2D slice", flat, 0],
  ] as const) {
    device.pushErrorScope("validation");
    const bad = device.createCommandEncoder();
    bad.beginRenderPass({ colorAttachments: [clear(target, slice, [0, 0, 0, 0])] }).end();
    device.queue.submit([bad.finish()]);
    check(await device.popErrorScope(), name + " passed validation");
  }
}

const size = 64;

// A lamp under the ceiling. All of the light on the floor has bounced.
async function probes(renderer: T.WebGPURenderer) {
  const scene = new T.Scene();
  const material = new T.MeshStandardMaterial({ color: 0xbbbbbb, roughness: 1, side: T.DoubleSide });
  const room = new T.Mesh(new T.BoxGeometry(8, 4, 8), material);
  room.position.y = 2;
  room.castShadow = room.receiveShadow = true;
  const lamp = new T.SpotLight(0xffffff, 60, 0, 0.6, 0.3);
  lamp.position.set(2, 0.5, 0);
  lamp.target.position.set(2, 4, 0);
  lamp.castShadow = true;
  const camera = new T.PerspectiveCamera(60, 1, 0.1, 60);
  camera.position.set(0, 2, 3.5);
  camera.lookAt(0, 0, -1);
  scene.add(room, lamp, lamp.target);
  const target = new T.RenderTarget(size, size, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(size, size) });
  const floor = async (render: () => void, frames: number) => {
    for (let i = 0; i < frames; i++) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      renderer.setRenderTarget(target);
      render();
      renderer.setRenderTarget(null);
    }
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 16, 32, 32, 16) as Uint16Array;
    const stride = pixels.length / 16;
    let sum = 0;
    for (let y = 0; y < 16; y++) for (let x = 0; x < 32; x++) sum += T.DataUtils.fromHalfFloat(pixels[y * stride + 4 * x]!);
    return sum / 512;
  };
  const traced = async (options: HybridOptions, frames: number) => {
    const pass = createHybridPass(renderer, { shadows: true, aoSamples: 0, rayScale: 1, denoiser: "off", upscaler: "off", ...options });
    const value = await floor(() => pass.render(scene, camera), frames);
    check(pass.stats.active, "tracing inactive " + pass.stats.rasterReason);
    pass.dispose();
    return value;
  };
  const reference = await traced({ diffuseSamples: 64, diffuseBounces: 4, reflectionSamples: 0 }, 2);
  const dark = await floor(() => renderer.render(scene, camera), 1);
  check(reference > 0.02 && dark < 0.01 * reference, `reference ${reference}, without bounced light ${dark}`);

  const grid = new LightProbeGrid(8, 4, 8, 8, 4, 8);
  grid.position.set(0, 2, 0);
  scene.add(grid);
  grid.bake(renderer, scene, { bounces: 4, cubemapSize: 16 });
  const raster = await floor(() => renderer.render(scene, camera), 1);
  const direct = await traced({ diffuseSamples: 0, reflectionSamples: 0 }, 1);
  console.log("probe light", raster.toFixed(4), direct.toFixed(4), "/", reference.toFixed(4));
  for (const [name, value] of [["raster", raster], ["hybrid", direct]] as const)
    check(Math.abs(value / reference - 1) < 0.15, `${name} probe light ${value} instead of ${reference}`);
  grid.dispose();
  target.dispose();
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const { device } = renderer.backend as unknown as { device: GPUDevice };
  const errors: string[] = [];
  device.addEventListener("uncapturederror", event => errors.push((event as GPUUncapturedErrorEvent).error.message));
  await slices(device);
  await probes(renderer);
  check(!errors.length, "device error " + errors[0]);
  console.log("slice target checks passed");
  __native.sys.exit(0);
}
main().catch(error => {
  console.error("slice target check failed", error);
  __native.sys.exit(1);
});
