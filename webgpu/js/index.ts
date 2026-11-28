// ThreeRT WebGPU runtime entrypoint: mounts the shared web-platform runtime (runtime/js)
// followed by native WebGPU (navigator.gpu + __threertGpuCanvas).
import { installRuntime } from "../../runtime/js/index.ts";
import { installWebGPU } from "./webgpu.ts";

installRuntime();
installWebGPU();
