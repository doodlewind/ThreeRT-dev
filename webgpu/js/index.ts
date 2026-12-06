// ThreeRT WebGPU runtime entrypoint: mounts the shared web-platform runtime (runtime/js)
// followed by native WebGPU (navigator.gpu + __threertGpuCanvas) and registers the `webgpu`
// renderer backend in `globalThis.ThreeRT`.
//
// Strictly zero path-tracer code: the ~10 MB `--renderer webgpu` build never links or bundles
// `renderer/` (`threert-path`, OIDN, DLSS, MetalFX, or voxel/physics crates).
import { installRuntime, installThreeRTCapabilities } from "../../runtime/js/index.ts";
import { installWebGPU } from "./webgpu.ts";

installRuntime();
installWebGPU();

const rt = installThreeRTCapabilities();
rt.setComputeCapabilities({ backend: "webgpu-compute", workers: 1 });
rt.registerRenderer({
  descriptor: {
    id: "webgpu",
    paradigm: "raster",
    priority: 80,
    features: ["tsl", "compute", "custom-postfx", "npr", "fp16-hdr"],
    installed: true,
    label: "Native WebGPU (wgpu)",
  },
  create(options?: Record<string, unknown>) {
    const g = globalThis as Record<string, unknown>;
    return {
      id: "webgpu" as const,
      canvas: g.__threertGpuCanvas,
      gpu: (g.navigator as { gpu?: unknown } | undefined)?.gpu,
      options: options ?? {},
    };
  },
});
