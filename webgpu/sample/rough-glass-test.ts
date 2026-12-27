// A rough pane blurs one mirror image over many pixels. The blur has to stay
// even up to the edges of the pane, and where near and distant things meet.
import * as T from "three/webgpu";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";
import { withCopyingProvider } from "./copying-provider.ts";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const size = 512;

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const target = new T.RenderTarget(size, size, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(size, size) });
  const scene = new T.Scene();
  const add = (geometry: T.BufferGeometry, light: number, x: number, y: number, z: number) => {
    const mesh = new T.Mesh(geometry, new T.MeshBasicMaterial({ color: new T.Color(light, light, light) }));
    mesh.rotation.y = Math.PI;
    mesh.position.set(x, y, z);
    scene.add(mesh);
  };
  // Without any light three.js skips the lighting of a material.
  scene.add(new T.AmbientLight(0xffffff, 1e-3));
  // Behind the camera: a dim wall, a bright sign on it, and a post and a rail close to the glass.
  // All of them face it, so the camera does not see them.
  add(new T.PlaneGeometry(40, 40), 0.2, 0, 0, 9);
  add(new T.PlaneGeometry(2, 0.6), 4, 1, 0.8, 8);
  add(new T.PlaneGeometry(0.03, 3), 0.02, -0.52, 0, 0.12);
  add(new T.PlaneGeometry(3, 0.03), 0.02, 0, -0.5, 0.1);
  const pane = new T.Mesh(new T.PlaneGeometry(1.6, 1.4), new T.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.38, transparent: true }));
  scene.add(pane);
  const camera = new T.PerspectiveCamera(60, 1, 0.05, 30);
  camera.position.z = 1.3;
  const read = async () => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, size, size) as Uint16Array, stride = pixels.length / size / 4;
    return (x: number, y: number) => T.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4 + 1]!);
  };
  const setup = (options: HybridOptions) => createHybridPass(renderer, { shadows: false, aoSamples: 0, diffuseSamples: 1, reflectionSamples: 1, ...options });
  const plain = setup({ denoiser: "off", upscaler: "off", materialBinning: false });
  // Here the hits wait in a queue, in a run of its own for the glass.
  const queued = setup({ denoiser: "off", upscaler: "off", materialBinning: true });
  // The provider gets the reflection of the pane in the picture, with a ray for every pixel whatever the scale asks for.
  const joint = withCopyingProvider(renderer, target, () => "dlss-rr", () => setup({ rayScale: 0.5, denoiser: "dlss-rr", renderScale: 1 }));
  // A thin bar in front of the glass parts it in two. Only the camera sees it, the glass looks through its back.
  const bar = new T.Mesh(new T.PlaneGeometry(0.02, 3), new T.MeshBasicMaterial({ color: 0x333333 }));
  bar.position.set(0.24, 0, 0.004);
  scene.add(bar);
  // Straight on, and turned so that its edges cross the rows of pixels.
  for (const [turn, parted, pass] of [[0, false, plain], [0.06, false, plain], [0, true, plain], [0, true, queued], [0.06, false, joint]] as const) {
    pane.rotation.z = turn;
    bar.visible = parted;
    for (let i = 0; i < 3; i++) {
      await next();
      renderer.setRenderTarget(target);
      pass.render(scene, camera);
      renderer.setRenderTarget(null);
    }
    if (!pass.stats.active || !pass.stats.thinReflections) throw Error("no traced glass " + pass.stats.rasterReason);
    if (pass.stats.materialBinning !== (pass !== plain)) throw Error("wrong queue " + pass.stats.materialBinningReason);
    if (pass === joint && pass.stats.denoiser !== "dlss-rr") throw Error("no joint provider " + pass.stats.reconstructionFallback);
    const light = await read();
    let sum = 0, count = 0, worst = 0;
    // How far a pixel is from the middle between those some way to each side.
    for (let y = 40; y < size - 40; y += 3) for (let x = 40; x < size - 40; x++) {
      // The post and the rail have edges of their own.
      if (Math.abs(x - 93) < 40 || Math.abs(y - 414) < 40 || (parted && Math.abs(x - 338) < 24)) continue;
      const v = light(x, y);
      sum += v;
      count++;
      for (const [dx, dy] of [[4, 0], [0, 4]] as const) {
        worst = Math.max(worst, Math.abs(light(x - dx, y - dy) + light(x + dx, y + dy) - 2 * v) / (2 * v));
      }
    }
    console.log("rough glass", turn, parted ? "parted" : "whole", pass.stats.denoiser, "mean", (sum / count).toFixed(4), "unevenness", (100 * worst).toFixed(2) + "%");
    if (sum / count < 0.1 || worst > 0.03) throw Error("stripes on rough glass");
  }
  console.log("rough glass checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
