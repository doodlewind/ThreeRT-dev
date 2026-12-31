import { RenderTarget, SRGBColorSpace, type WebGPURenderer } from "three/webgpu";
import { preparePipelines } from "./compile.ts";

/** An 8-bit sRGB image of the full view, small enough to read once on entry. */
export type FrameSample = { pixels: Uint8Array; width: number; height: number };
type Renderer = Pick<WebGPURenderer, "backend" | "frameAutoUpdate" | "updateFrame" |
  "getRenderTarget" | "getActiveCubeFace" | "getActiveMipmapLevel" | "setRenderTarget" | "readRenderTargetPixelsAsync">;

/** Keep incomplete shader discovery draws off the presentation surface. A compositor may
 * preserve its first canvas frame even after the GPU finishes the following frames.
 * Draw the final output through the renderer's current target, including post-processing. */
export async function preparePreviewSurface(
  renderer: Renderer, discover: () => void, progress: (done: number, total: number) => void,
  options: { signal?: AbortSignal; check?: { draw: () => void; accept: (sample: FrameSample) => boolean } } = {}
) {
  const { signal, check } = options;
  signal?.throwIfAborted();
  const previous = renderer.getRenderTarget(), face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
  const automatic = renderer.frameAutoUpdate;
  // 512 bytes per row also fits backends requiring 256-byte row alignment.
  const target = new RenderTarget(128, 72, { colorSpace: SRGBColorSpace });
  try {
    renderer.frameAutoUpdate = false;
    renderer.setRenderTarget(target);
    await preparePipelines(renderer.backend, discover, progress, signal);
    signal?.throwIfAborted();
    // The postprocessing graph can memoize its input for the entire animation
    // frame. Two renders can share a frame even with a queue fence in between.
    renderer.updateFrame(0);
    if (check) {
      check.draw();
      const { width, height } = target;
      const raw = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
      signal?.throwIfAborted();
      if (raw.byteLength !== width * height * 4 || !check.accept({
        pixels: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), width, height
      })) throw new Error("Preview frame did not pass its visual check");
      renderer.updateFrame(0);
    }
  } finally {
    renderer.frameAutoUpdate = automatic;
    renderer.setRenderTarget(previous, face, mip);
    target.dispose();
  }
}
