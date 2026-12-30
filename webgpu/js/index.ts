// ThreeRT WebGPU runtime entrypoint: mounts the shared web-platform runtime (runtime/js)
// followed by native WebGPU (navigator.gpu + __threertGpuCanvas) and registers the `webgpu`
// renderer backend in `globalThis.ThreeRT`.
//
// Strictly zero path-tracer code: the ~10 MB `--renderer webgpu` build never links or bundles
// `renderer/` (`threert-path`, OIDN, DLSS, MetalFX, or voxel/physics crates).
import { installRuntime, installThreeRTCapabilities, installWorker } from "../../runtime/js/index.ts";
import { defineHandlers } from "../../runtime/js/core/events.ts";
import { surfaces } from "../../runtime/js/shared/surfaces.ts";
import { installWebGPU } from "./webgpu.ts";
import { supportsRayQueries } from "./admission.ts";

// (A worker runs this bundle too. It has no part in what is drawn.)
if (__boot.worker === undefined) installPage(); else installWorker();

function installPage() {
  installRuntime();
  installWebGPU();
  // The application is a separate bundle. Its document must use the factories
  // installed here, including the native canvas and image registries.
  if (__native.sys.readAsset) Object.assign(__native.sys, { surfaces, defineHandlers });

  const rt = installThreeRTCapabilities();
  const native = (globalThis as { __native?: {
    gpu?: { createRayScene?: unknown; rayLibrary?: string }; sys?: { mode?: string };
  } }).__native;
  const rays = supportsRayQueries(native?.gpu) && native?.sys?.mode !== "raster" && native?.sys?.mode !== "maps";
  if (native?.gpu) rt.setComputeCapabilities({ backend: "webgpu-compute", workers: 1 });
  if (native?.gpu) rt.registerRenderer({
    descriptor: {
      id: "webgpu",
      paradigm: "raster",
      priority: 80,
      features: ["tsl", "compute", "custom-postfx", "npr", "fp16-hdr", ...(rays ? ["hw-rt"] : [])],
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
}
