// ThreeRT Capability Discovery, Renderer Negotiation, and Pluggable Extension Registry.
//
// Architectural invariants:
//   1. Zero dependency on any concrete renderer (`renderer/`, `webgpu/`, or `console/`).
//      This module lives in `runtime/js/core/` and ships in every ThreeRT build (~6 KB JS).
//   2. Hard binary-size isolation: advertising a renderer in the capability schema (e.g.
//      `installed: false, bundleId: "threert-path"` for future on-demand bundles) NEVER links
//      that renderer's code into a lean `--renderer webgpu` (~10 MB) or console build.
//   3. Zero domain/game leakage: app-specific acceleration (traffic AI, custom city streaming,
//      heightfield shadows, NPR passes) registers through the generic `compute` and `extensions`
//      registries rather than adding domain methods to core renderers.

export type PlatformId =
  | "macos"
  | "ios"
  | "linux"
  | "windows"
  | "web"
  | "ps3"
  | "vita"
  | "3ds"
  | "unknown";

export type RendererId = "path" | "webgpu" | "rsx" | "gxm" | "pica" | (string & {});

export type RenderParadigm = "path-tracing" | "raster";

export type RendererFeature =
  | "hw-rt"
  | "metalfx"
  | "dlss"
  | "oidn"
  | "physical-gi"
  | "tsl"
  | "compute"
  | "custom-postfx"
  | "npr"
  | "fp16-hdr"
  | "bayer-lod"
  | "spu-mlaa"
  | "slab-stream"
  | "stereo-3d"
  | (string & {});

export type ComputeBackendId =
  | "webgpu-compute"
  | "metal-compute"
  | "cell-spu"
  | "cpu-workers"
  | "js-fallback"
  | "none";

export type ExtensionSlot = "streaming" | "shadow" | "shader" | "postfx" | "custom";

export interface RendererDescriptor {
  readonly id: RendererId;
  readonly paradigm: RenderParadigm;
  /** Higher priority wins under `paradigm: "auto"` (e.g. path=100, webgpu=80, rsx=50, gxm=40, pica=30). */
  readonly priority: number;
  readonly features: readonly RendererFeature[];
  /**
   * True iff this renderer backend is actually linked/loaded in the current runtime.
   * A lean ~10 MB `--renderer webgpu` build only installs `webgpu` (`installed: true`) and never
   * bundles `path`; future on-demand bundle hosts may advertise unbundled backends with
   * `installed: false` + `bundleId`.
   */
  readonly installed: boolean;
  readonly bundleId?: string;
  readonly label?: string;
  readonly vramBudgetMB?: number;
}

export interface RendererPlugin<T = unknown> {
  readonly descriptor: RendererDescriptor;
  create(options?: Record<string, unknown>): T | Promise<T>;
}

export interface RendererPreference {
  /**
   * High-level rendering paradigm:
   *   - `"auto"` (default): select the highest-priority installed renderer on this device.
   *   - `"raster"`: prefer rasterization (e.g. NPR/toon/custom post-FX even on hardware-RT Macs).
   *   - `"path-tracing"`: prefer hardware path tracing when installed.
   */
  readonly paradigm?: "auto" | RenderParadigm;
  /** Ordered backend preference chain, e.g. `["webgpu", "rsx"]` or `["path", "webgpu", "rsx"]`. */
  readonly prefer?: readonly RendererId[];
  /** Capabilities that the chosen renderer must support. */
  readonly requiredFeatures?: readonly RendererFeature[];
  /**
   * Behavior when `prefer` or `paradigm` cannot be directly satisfied by installed renderers:
   *   - `"best"` (default): fall back to the highest-priority installed renderer that satisfies `requiredFeatures`.
   *   - `"throw"`: throw a structured diagnostic Error instead of falling back across paradigms.
   */
  readonly fallback?: "best" | "throw";
}

export interface RendererResolution<T = unknown> {
  readonly plugin: RendererPlugin<T>;
  readonly descriptor: RendererDescriptor;
  readonly matchedBy: "prefer" | "paradigm" | "auto" | "fallback";
  readonly reason: string;
}

export interface ComputeCapabilities {
  readonly backend: ComputeBackendId;
  readonly workers: number;
  readonly maxWorkgroups?: number;
}

export type ComputeBufferMap = Record<string, ArrayBufferView>;

export interface ComputeJob {
  readonly readBuffers?: ComputeBufferMap;
  readonly writeBuffers?: ComputeBufferMap;
  readonly uniforms?: Float32Array | Uint32Array | Readonly<Record<string, number>>;
  readonly count: number;
}

export interface ComputeResult {
  readonly backend: ComputeBackendId;
  readonly dispatched: number;
  readonly elapsedMs?: number;
}

export interface ComputeKernelPlugin {
  readonly id: string;
  readonly backend: ComputeBackendId;
  /** Higher priority wins when multiple backends register the same kernel id. */
  readonly priority?: number;
  run(job: ComputeJob): ComputeResult;
}

export interface ComputeRegistry {
  register(plugin: ComputeKernelPlugin): void;
  unregister(id: string, backend?: ComputeBackendId): void;
  has(id: string): boolean;
  list(): readonly { id: string; backend: ComputeBackendId; priority: number }[];
  dispatch(
    id: string,
    job: ComputeJob,
    fallback?: (job: ComputeJob) => ComputeResult | number | void,
  ): ComputeResult;
}

export interface RenderExtension<THooks = Record<string, unknown>> {
  readonly id: string;
  readonly slot: ExtensionSlot;
  /** Optional list of renderer ids this extension applies to; omit for renderer-agnostic extensions. */
  readonly targetRenderers?: readonly RendererId[];
  readonly hooks: THooks;
}

export interface ExtensionRegistry {
  register<THooks = Record<string, unknown>>(ext: RenderExtension<THooks>): void;
  unregister(id: string): void;
  get<THooks = Record<string, unknown>>(id: string): RenderExtension<THooks> | undefined;
  list(slot?: ExtensionSlot, rendererId?: RendererId): readonly RenderExtension[];
}

export interface ThreeRTManifest {
  readonly schemaVersion: 1;
  readonly renderer?: RendererPreference;
  readonly extensions?: readonly string[];
}

export interface ThreeRTCapabilitiesSnapshot {
  readonly platform: PlatformId;
  readonly renderers: readonly RendererDescriptor[];
  readonly installedRenderers: readonly RendererId[];
  readonly compute: ComputeCapabilities;
  readonly extensions: readonly { id: string; slot: ExtensionSlot }[];
}

export interface ThreeRTRuntimeAPI {
  readonly version: 1;
  readonly capabilities: ThreeRTCapabilitiesSnapshot;
  setPlatform(platform: PlatformId): void;
  setComputeCapabilities(caps: ComputeCapabilities): void;
  /**
   * Advertise an unbundled renderer descriptor (e.g. `installed: false, bundleId: "threert-path"`)
   * without linking or loading any of its implementation code.
   */
  advertiseRenderer(descriptor: RendererDescriptor): void;
  registerRenderer<T = unknown>(plugin: RendererPlugin<T>): void;
  unregisterRenderer(id: RendererId): void;
  resolveRenderer<T = unknown>(preference?: RendererPreference): RendererResolution<T>;
  createRenderer<T = unknown>(
    preference?: RendererPreference,
    options?: Record<string, unknown>,
  ): T | Promise<T>;
  readonly compute: ComputeRegistry;
  readonly extensions: ExtensionRegistry;
}

function hasAllFeatures(
  descriptor: RendererDescriptor,
  required?: readonly RendererFeature[],
): boolean {
  if (!required || required.length === 0) return true;
  for (const feat of required) {
    if (!descriptor.features.includes(feat)) return false;
  }
  return true;
}

function detectDefaultPlatform(): PlatformId {
  const g = globalThis as Record<string, unknown>;
  if (g.__rsx3d) return "ps3";
  if (g.__gxm3d) return "vita";
  if (g.__pica3d) return "3ds";
  const nav = g.navigator as { userAgent?: string; platform?: string } | undefined;
  const ua = `${nav?.userAgent ?? ""} ${nav?.platform ?? ""}`.toLowerCase();
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ios")) return "ios";
  if (ua.includes("mac")) return "macos";
  if (ua.includes("win")) return "windows";
  if (ua.includes("linux")) return "linux";
  if (typeof g.window !== "undefined" && !g.__native) return "web";
  return "unknown";
}

export function createThreeRTRuntime(initialPlatform?: PlatformId): ThreeRTRuntimeAPI {
  let platform: PlatformId = initialPlatform ?? detectDefaultPlatform();
  let computeCaps: ComputeCapabilities = { backend: "js-fallback", workers: 1 };

  const plugins = new Map<RendererId, RendererPlugin<any>>();
  const advertised = new Map<RendererId, RendererDescriptor>();
  const kernels = new Map<string, ComputeKernelPlugin[]>();
  const extensionsMap = new Map<string, RenderExtension<any>>();

  const compute: ComputeRegistry = {
    register(plugin) {
      const list = kernels.get(plugin.id) ?? [];
      const filtered = list.filter((k) => k.backend !== plugin.backend);
      filtered.push(plugin);
      filtered.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      kernels.set(plugin.id, filtered);
    },
    unregister(id, backend) {
      if (!backend) {
        kernels.delete(id);
        return;
      }
      const list = kernels.get(id);
      if (!list) return;
      const next = list.filter((k) => k.backend !== backend);
      if (next.length === 0) kernels.delete(id);
      else kernels.set(id, next);
    },
    has(id) {
      const list = kernels.get(id);
      return !!list && list.length > 0;
    },
    list() {
      const out: { id: string; backend: ComputeBackendId; priority: number }[] = [];
      for (const [id, list] of kernels.entries()) {
        for (const k of list) {
          out.push({ id, backend: k.backend, priority: k.priority ?? 0 });
        }
      }
      return out;
    },
    dispatch(id, job, fallback) {
      const list = kernels.get(id);
      if (list && list.length > 0) {
        return list[0]!.run(job);
      }
      if (fallback) {
        const res = fallback(job);
        if (res && typeof res === "object" && "backend" in res) {
          return res;
        }
        return {
          backend: "js-fallback",
          dispatched: typeof res === "number" ? res : job.count,
        };
      }
      throw new Error(
        `ThreeRT compute kernel "${id}" is not registered on platform "${platform}" and no JS fallback was provided.`,
      );
    },
  };

  const extensions: ExtensionRegistry = {
    register(ext) {
      extensionsMap.set(ext.id, ext);
    },
    unregister(id) {
      extensionsMap.delete(id);
    },
    get<THooks = Record<string, unknown>>(id: string) {
      return extensionsMap.get(id) as RenderExtension<THooks> | undefined;
    },
    list(slot, rendererId) {
      const out: RenderExtension[] = [];
      for (const ext of extensionsMap.values()) {
        if (slot && ext.slot !== slot) continue;
        if (rendererId && ext.targetRenderers && !ext.targetRenderers.includes(rendererId)) {
          continue;
        }
        out.push(ext);
      }
      return out;
    },
  };

  function allDescriptors(): RendererDescriptor[] {
    const merged = new Map<RendererId, RendererDescriptor>();
    for (const [id, desc] of advertised.entries()) {
      merged.set(id, { ...desc, installed: false });
    }
    for (const [id, plugin] of plugins.entries()) {
      merged.set(id, { ...plugin.descriptor, installed: true });
    }
    return [...merged.values()].sort((a, b) => b.priority - a.priority);
  }

  function installedPluginsSorted(): RendererPlugin<any>[] {
    return [...plugins.values()].sort((a, b) => b.descriptor.priority - a.descriptor.priority);
  }

  function resolveRenderer<T = unknown>(preference?: RendererPreference): RendererResolution<T> {
    const pref = preference ?? {};
    const paradigm = pref.paradigm ?? "auto";
    const required = pref.requiredFeatures;
    const fallbackMode = pref.fallback ?? "best";

    const installed = installedPluginsSorted();
    if (installed.length === 0) {
      throw new Error(
        `No ThreeRT renderer backend is installed on platform "${platform}".`,
      );
    }

    const eligible = installed.filter((p) => hasAllFeatures(p.descriptor, required));
    if (eligible.length === 0) {
      const reqStr = (required ?? []).join(", ");
      const availStr = installed.map((p) => `${p.descriptor.id}[${p.descriptor.features.join(",")}]`).join(" | ");
      throw new Error(
        `No installed ThreeRT renderer on "${platform}" satisfies requiredFeatures=[${reqStr}]. Installed: ${availStr}`,
      );
    }

    // 1. Explicit ordered preference chain (`prefer: ["webgpu", "rsx"]` etc.)
    if (pref.prefer && pref.prefer.length > 0) {
      for (const wantedId of pref.prefer) {
        const match = eligible.find((p) => p.descriptor.id === wantedId);
        if (match && (paradigm === "auto" || match.descriptor.paradigm === paradigm)) {
          return {
            plugin: match as RendererPlugin<T>,
            descriptor: { ...match.descriptor, installed: true },
            matchedBy: "prefer",
            reason: `Matched preferred installed renderer "${match.descriptor.id}".`,
          };
        }
      }
    }

    // 2. Paradigm selection (`paradigm: "raster"` or `"path-tracing"`)
    if (paradigm !== "auto") {
      const byParadigm = eligible.find((p) => p.descriptor.paradigm === paradigm);
      if (byParadigm) {
        return {
          plugin: byParadigm as RendererPlugin<T>,
          descriptor: { ...byParadigm.descriptor, installed: true },
          matchedBy: "paradigm",
          reason: `Matched installed "${paradigm}" renderer "${byParadigm.descriptor.id}".`,
        };
      }
      if (fallbackMode === "throw") {
        const unbundled = allDescriptors()
          .filter((d) => !d.installed && d.paradigm === paradigm)
          .map((d) => (d.bundleId ? `${d.id} (bundle: ${d.bundleId})` : d.id));
        const hint =
          unbundled.length > 0
            ? ` Unbundled candidate(s): ${unbundled.join(", ")}.`
            : "";
        throw new Error(
          `No installed renderer satisfies paradigm "${paradigm}" on platform "${platform}".${hint}`,
        );
      }
    } else if (pref.prefer && pref.prefer.length > 0 && fallbackMode === "throw") {
      const missing = pref.prefer.join(", ");
      const avail = eligible.map((p) => p.descriptor.id).join(", ");
      throw new Error(
        `None of the preferred renderers [${missing}] are installed on platform "${platform}" (installed: [${avail}]).`,
      );
    }

    // 3. Default `"auto"` or `"best"` fallback: pick highest-priority eligible installed renderer.
    const best = eligible[0]!;
    const wasExplicit = paradigm !== "auto" || (pref.prefer && pref.prefer.length > 0);
    return {
      plugin: best as RendererPlugin<T>,
      descriptor: { ...best.descriptor, installed: true },
      matchedBy: wasExplicit ? "fallback" : "auto",
      reason: wasExplicit
        ? `Fell back to highest-priority installed renderer "${best.descriptor.id}".`
        : `Auto-selected highest-priority installed renderer "${best.descriptor.id}".`,
    };
  }

  const api: ThreeRTRuntimeAPI = {
    version: 1,
    get capabilities(): ThreeRTCapabilitiesSnapshot {
      const renderers = allDescriptors();
      return {
        platform,
        renderers,
        installedRenderers: renderers.filter((r) => r.installed).map((r) => r.id),
        compute: { ...computeCaps },
        extensions: [...extensionsMap.values()].map((e) => ({ id: e.id, slot: e.slot })),
      };
    },
    setPlatform(next) {
      platform = next;
    },
    setComputeCapabilities(caps) {
      computeCaps = { ...caps };
    },
    advertiseRenderer(descriptor) {
      advertised.set(descriptor.id, { ...descriptor, installed: false });
    },
    registerRenderer(plugin) {
      plugins.set(plugin.descriptor.id, {
        ...plugin,
        descriptor: { ...plugin.descriptor, installed: true },
      });
    },
    unregisterRenderer(id) {
      plugins.delete(id);
    },
    resolveRenderer,
    createRenderer<T = unknown>(
      preference?: RendererPreference,
      options?: Record<string, unknown>,
    ): T | Promise<T> {
      const { plugin } = resolveRenderer<T>(preference);
      return plugin.create(options);
    },
    compute,
    extensions,
  };

  return api;
}

export function installThreeRTCapabilities(initialPlatform?: PlatformId): ThreeRTRuntimeAPI {
  const g = globalThis as { ThreeRT?: ThreeRTRuntimeAPI };
  if (!g.ThreeRT) {
    g.ThreeRT = createThreeRTRuntime(initialPlatform);
  }
  return g.ThreeRT;
}
