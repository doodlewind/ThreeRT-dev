// Minimal native three.js r188 WebGPURenderer + TSL sample scene for ThreeRT `--renderer webgpu`.
// Renders a lit studio scene with TSL node materials into `globalThis.__threertGpuCanvas` over
// native `navigator.gpu` (wgpu), with zero path-tracer code.
import { createStudio } from "./studio.ts";

declare const __native: { sys: { exit(code?: number): void } };

async function main() {
  const { renderer, scene, camera, knot } = await createStudio();

  // Render a few frames so pipelines compile and steady-state draws complete cleanly.
  let frame = 0;
  const totalFrames = 4;
  const step = () => {
    knot.rotation.y = 0.45 + frame * 0.15;
    knot.rotation.x = 0.25 + frame * 0.05;
    renderer.render(scene, camera);
    frame++;
    if (frame >= totalFrames) {
      __native.sys.exit(0);
      return;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

main().catch((err) => {
  console.error("webgpu sample failed:", err);
  __native.sys.exit(1);
});
