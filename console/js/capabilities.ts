// Console backend registration into ThreeRT's unified capability & plugin registry.
// Automatically detects PS3 (`__rsx3d`), PS Vita (`__gxm3d`), Nintendo 3DS (`__pica3d`), or VideoCore IV (`__v3d3d`)
// and registers the matching `ConsoleRenderer` backend without pulling in any desktop or RT code.
import {
  installThreeRTCapabilities,
  type ComputeCapabilities,
  type HostInfo,
  type PlatformId,
  type RendererDescriptor,
  type ThreeRTRuntimeAPI,
} from "../../runtime/js/core/capabilities.ts";
import { ConsoleRenderer } from "./renderer.ts";

export interface ConsoleBackendProfile {
  readonly platform: PlatformId;
  readonly descriptor: RendererDescriptor;
  readonly compute: ComputeCapabilities;
  /** For `ThreeRT.host` and `ThreeRT.has`: a console with a contract in hosts/. */
  readonly host?: HostInfo;
}

export function detectConsoleBackend(): ConsoleBackendProfile | null {
  if (globalThis.__rsx3d) {
    return {
      platform: "ps3",
      descriptor: {
        id: "rsx",
        paradigm: "raster",
        priority: 50,
        features: ["fp16-hdr", "bayer-lod", "spu-mlaa", "slab-stream", "npr"],
        installed: true,
        label: "PlayStation 3 RSX (NV40 + 6x Cell SPU)",
        vramBudgetMB: 256,
      },
      compute: { backend: "cell-spu", workers: 6 },
    };
  }
  if (globalThis.__gxm3d) {
    return {
      platform: "vita",
      descriptor: {
        id: "gxm",
        paradigm: "raster",
        priority: 40,
        features: ["npr", "custom-postfx"],
        installed: true,
        label: "PlayStation Vita GXM (SGX543MP4+ + 3x Cortex-A9)",
        vramBudgetMB: 128,
      },
      compute: { backend: "cpu-workers", workers: 3 },
    };
  }
  if (globalThis.__pica3d) {
    return {
      platform: "3ds",
      descriptor: {
        id: "pica",
        paradigm: "raster",
        priority: 30,
        features: ["stereo-3d", "npr"],
        installed: true,
        label: "Nintendo 3DS PICA200 (6-Stage TEV + Stereo 3D)",
        vramBudgetMB: 6,
      },
      compute: { backend: "none", workers: 0 },
    };
  }
  if (globalThis.__v3d3d) {
    return {
      platform: "linux",
      descriptor: {
        id: "vc4",
        paradigm: "raster",
        priority: 35,
        features: ["custom-postfx"],
        installed: true,
        label: "VideoCore IV V3D (12 QPUs, no OpenGL ES)",
        vramBudgetMB: 64,
      },
      compute: { backend: "cpu-workers", workers: 4 },
      host: { id: "videocore", platform: "linux", form: "takeover", capabilities: globalThis.__v3d3d.capabilities ?? [] },
    };
  }
  return null;
}

/**
 * Registers the active console backend (`rsx`, `gxm`, `pica`, or `vc4`) on `globalThis.ThreeRT`
 * (or a caller-supplied runtime instance for isolated testing).
 */
export function registerConsoleRenderer(
  rt: ThreeRTRuntimeAPI = installThreeRTCapabilities(),
): ConsoleBackendProfile | null {
  const profile = detectConsoleBackend();
  if (!profile) return null;
  rt.setPlatform(profile.platform);
  if (profile.host) rt.setHost(profile.host);
  rt.setComputeCapabilities(profile.compute);
  rt.registerRenderer<ConsoleRenderer>({
    descriptor: profile.descriptor,
    create() {
      return new ConsoleRenderer();
    },
  });
  return profile;
}
