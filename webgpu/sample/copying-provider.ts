import type * as T from "three/webgpu";

/** What `create` makes with a display provider that says it denoises and only copies the picture. `method` can change
 * while it runs. */
export function withCopyingProvider<R>(renderer: T.WebGPURenderer, { width, height }: T.RenderTarget, method: () => string, create: () => R) {
  const { device } = renderer.backend as unknown as { device: GPUDevice & { createRayScene(): object } };
  const own = device.createRayScene;
  const status = () => ({ method: method(), reason: null, input: [width, height] });
  device.createRayScene = () => Object.assign(own.call(device), {
    prepareReconstruction: status,
    reconstruct(color: GPUTexture, output: GPUTexture) {
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToTexture({ texture: color }, { texture: output }, [width, height]);
      device.queue.submit([encoder.finish()]);
      return status();
    },
  });
  try {
    return create();
  } finally {
    device.createRayScene = own;
  }
}
