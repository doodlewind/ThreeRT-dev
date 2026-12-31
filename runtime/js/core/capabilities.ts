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
  | "android"
  | "linux"
  | "windows"
  | "web"
  | "ps3"
  | "vita"
  | "3ds"
  | "unknown";

export type RendererId = "path" | "raster" | "webgpu" | "rsx" | "gxm" | "pica" | "vc4" | (string & {});

export type RenderParadigm = "path-tracing" | "raster";

export type RendererFeature =
  | "meshlet"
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

/**
 * What a host's Web Audio can do: `"output"` (it reaches a loudspeaker), `"graph"` (sources, gains, filters, delays,
 * automation), `"spatial"` (`PannerNode` and the listener), `"convolution"`, `"analyser"`, `"decode"`, `"media"` (`<audio>`).
 */
export type AudioFeature = "output" | "graph" | "spatial" | "convolution" | "analyser" | "decode" | "media" | (string & {});

/** What becomes of a page's `localStorage`: `"local"` (it has one), `"persistent"` (which is there on the next visit). */
export type StorageFeature = "local" | "persistent" | (string & {});

/** What a page can reach of the network: `"fetch"` (any http(s) address), `"websocket"`. */
export type NetworkFeature = "fetch" | "websocket" | (string & {});

/** How parts of the program's own files can reach the GPU beside `fetch`: `"direct"` (`GPUDevice.streaming`: the host reads
 *  and unpacks them on threads of its own, into buffers that the GPU copies from). */
export type StreamingFeature = "direct" | (string & {});

/**
 * What `ThreeRT.memory` can say: `"footprint"` (how much memory the page's process takes), `"gpu"` (that number has in
 * it what the GPU holds for the page), `"available"` (how much more the page can take), `"available-gpu"` (how much more
 * the GPU can hold for it). In a browser there are `"budget"` and `"held"` instead
 * (packages/three/src/start.ts): an estimate, and a count.
 */
export type MemoryFeature = "footprint" | "gpu" | "available" | "available-gpu" | "budget" | "held" | (string & {});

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
  /** OS asset providers the host implements (`ThreeRT.os`, runtime/js/os.ts); empty without one */
  readonly os: readonly string[];
  /** what Web Audio can do here; empty on a host without it */
  readonly audio: readonly AudioFeature[];
  /** what a game can keep here; without `"persistent"`, only until the page ends */
  readonly storage: readonly StorageFeature[];
  /** what a page can reach of the network; empty on a host that decides over each address itself */
  readonly network: readonly NetworkFeature[];
  /** how its own files can reach the GPU beside `fetch`; empty where script does that, as in every browser */
  readonly streaming: readonly StreamingFeature[];
  /** what `ThreeRT.memory` can say; empty on a host that does not count */
  readonly memory: readonly MemoryFeature[];
}

/** The page's own weight, and the room it has (docs/CAPABILITIES.md). */
export interface MemoryAPI {
  /**
   * Bytes the page's process takes, as the system counts them, or null where nobody tells. A cheap call, but a system
   * call: for a gauge a few times a second. With `"gpu"` in `ThreeRT.capabilities.memory`, textures and buffers count.
   */
  footprint(): number | null;
  /**
   * Bytes of main memory the page can still take before the system swaps, or ends the app, or null where nobody tells.
   * Other programs take and give back meanwhile: it is a fact of this moment.
   */
  available(): number | null;
  /**
   * Bytes of textures and buffers the GPU can still take before it has to move something out, or null where nobody
   * tells. Where the GPU has no memory of its own, both numbers are of the same memory.
   */
  availableGpu(): number | null;
  /**
   * Has the engine collect what the page has dropped, which may take a tenth of a second. For the end of a loading
   * screen: what loading leaves behind would be collected some seconds into the game. Does nothing in a browser.
   */
  collect(): void;
  /**
   * Bytes the page may plan with in all, scripts and GPU together. Only with `"budget"` in `ThreeRT.capabilities.memory`:
   * in a browser, which tells none of the numbers above. It is an estimate.
   */
  budget?(): number;
  /** Bytes the page's textures and buffers take, as they were made. Only with `"held"`, in a browser. */
  held?(): number;
}

/** What a host can say of memory, and the calls that say it. */
export interface MemorySource extends Partial<MemoryAPI> {
  readonly features: readonly MemoryFeature[];
}

/**
 * What runs the page (docs/HOSTS.md): the id of its contract, how it shows a page, and the capabilities it has here and
 * now. Ids are in contracts/capabilities.ts, or the host's own.
 */
export interface HostInfo {
  readonly id: string;
  readonly platform: PlatformId;
  readonly form: "takeover" | "window" | "widget" | "embedded";
  readonly capabilities: readonly string[];
}

export interface ThreeRTRuntimeAPI {
  /** Application-private content, where the host supports installation. */
  readonly content?: import("./content.ts").ContentStore;
  /** Native player loading card. Use before the first frame, with a fraction in [0,1]. */
  readonly loading?: (progress: { stage: string; fraction: number }) => void;
  /** Opaque, untrusted selection for this launch. Resolve only against an application-owned list. */
  readonly entry?: string;
  readonly version: 1;
  readonly capabilities: ThreeRTCapabilitiesSnapshot;
  readonly host: HostInfo;
  /** Whether the host has a capability: `ThreeRT.has("widget.shape")`. */
  has(capability: string): boolean;
  setHost(host: HostInfo): void;
  setPlatform(platform: PlatformId): void;
  setComputeCapabilities(caps: ComputeCapabilities): void;
  setAudioFeatures(features: readonly AudioFeature[]): void;
  setStorageFeatures(features: readonly StorageFeature[]): void;
  setNetworkFeatures(features: readonly NetworkFeature[]): void;
  setStreamingFeatures(features: readonly StreamingFeature[]): void;
  readonly memory: MemoryAPI;
  /** Sources add up: the system tells of main memory, the renderer's device of the GPU's. */
  addMemorySource(source: MemorySource): void;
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
  /** the host OS's own assets (app icons, wallpaper, appearance, ...): `OSAssets` from
   *  runtime/js/os.ts, mounted by installOS(). Typed structurally here so this core module
   *  (also compiled for consoles and packages, without the DOM library) does not depend on it. */
  readonly os?: { readonly providers: ReadonlySet<string> };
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
  // A native host supplies a browser-compatible UA which need not match its OS.
  if (g.__native) {
    const os = (g.__boot as { platform?: unknown } | undefined)?.platform;
    if (os === "macos" || os === "windows" || os === "linux" || os === "android" || os === "ios") return os;
    return "unknown";
  }
  const nav = g.navigator as { userAgent?: string; platform?: string } | undefined;
  const ua = `${nav?.userAgent ?? ""} ${nav?.platform ?? ""}`.toLowerCase();
  if (ua.includes("android")) return "android";
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ios")) return "ios";
  if (ua.includes("mac")) return "macos";
  if (ua.includes("win")) return "windows";
  if (ua.includes("linux")) return "linux";
  if (typeof g.window !== "undefined" && !g.__native) return "web";
  return "unknown";
}

/** A browser has all of Web Audio; a native host says what it has (runtime/js/audio.ts). */
function detectAudioFeatures(): readonly AudioFeature[] {
  const g = globalThis as Record<string, unknown>;
  if (g.__native || typeof g.AudioContext !== "function") return [];
  return ["output", "graph", "spatial", "convolution", "analyser", "decode", "media"];
}

/** A browser's page reaches what its servers allow; a native host says what it has (runtime/js/net.ts). */
function detectNetworkFeatures(): readonly NetworkFeature[] {
  const g = globalThis as { __native?: unknown; fetch?: unknown; WebSocket?: unknown };
  if (g.__native) return [];
  return [...typeof g.fetch === "function" ? ["fetch"] : [], ...typeof g.WebSocket === "function" ? ["websocket"] : []];
}

/** A browser's page keeps what it stores, unless it is refused storage altogether; a native host says. */
function detectStorageFeatures(): readonly StorageFeature[] {
  const g = globalThis as Record<string, unknown>;
  try {
    return g.__native || !g.localStorage ? [] : ["local", "persistent"];
  } catch {
    return [];
  }
}

/** A failed match permits the host to try another build. Invalid metadata does not. */
export class RendererUnavailable extends Error {}

/** Same selection for the runtime and for a host with only a device snapshot. */
export function matchRenderer(
  platform: PlatformId,
  renderers: readonly RendererDescriptor[],
  preference?: RendererPreference,
): Omit<RendererResolution, "plugin"> {
  const pref = preference ?? {};
  const paradigm = pref.paradigm ?? "auto";
  const required = pref.requiredFeatures;
  const fallbackMode = pref.fallback ?? "best";

  const installed = renderers.filter(d => d.installed).sort((a, b) => b.priority - a.priority);
  if (installed.length === 0) {
    throw new RendererUnavailable(
      `No ThreeRT renderer backend is installed on platform "${platform}".`,
    );
  }

  const eligible = installed.filter((p) => hasAllFeatures(p, required));
  if (eligible.length === 0) {
    const reqStr = (required ?? []).join(", ");
    const availStr = installed.map((p) => `${p.id}[${p.features.join(",")}]`).join(" | ");
    throw new RendererUnavailable(
      `No installed ThreeRT renderer on "${platform}" satisfies requiredFeatures=[${reqStr}]. Installed: ${availStr}`,
    );
  }

  // 1. Explicit ordered preference chain (`prefer: ["webgpu", "rsx"]` etc.)
  if (pref.prefer && pref.prefer.length > 0) {
    for (const wantedId of pref.prefer) {
      const match = eligible.find((p) => p.id === wantedId);
      if (match && (paradigm === "auto" || match.paradigm === paradigm)) {
        return {
          descriptor: match,
          matchedBy: "prefer",
          reason: `Matched preferred installed renderer "${match.id}".`,
        };
      }
    }
  }

  // 2. Paradigm selection (`paradigm: "raster"` or `"path-tracing"`)
  if (paradigm !== "auto") {
    const byParadigm = eligible.find((p) => p.paradigm === paradigm);
    if (byParadigm) {
      return {
        descriptor: byParadigm,
        matchedBy: "paradigm",
        reason: `Matched installed "${paradigm}" renderer "${byParadigm.id}".`,
      };
    }
    if (fallbackMode === "throw") {
      const unbundled = renderers
        .filter((d) => !d.installed && d.paradigm === paradigm)
        .map((d) => (d.bundleId ? `${d.id} (bundle: ${d.bundleId})` : d.id));
      const hint =
        unbundled.length > 0
          ? ` Unbundled candidate(s): ${unbundled.join(", ")}.`
          : "";
      throw new RendererUnavailable(
        `No installed renderer satisfies paradigm "${paradigm}" on platform "${platform}".${hint}`,
      );
    }
  } else if (pref.prefer && pref.prefer.length > 0 && fallbackMode === "throw") {
    const missing = pref.prefer.join(", ");
    const avail = eligible.map((p) => p.id).join(", ");
    throw new RendererUnavailable(
      `None of the preferred renderers [${missing}] are installed on platform "${platform}" (installed: [${avail}]).`,
    );
  }

  // 3. Default `"auto"` or `"best"` fallback: pick highest-priority eligible installed renderer.
  const best = eligible[0]!;
  const wasExplicit = paradigm !== "auto" || (pref.prefer && pref.prefer.length > 0);
  return {
    descriptor: best,
    matchedBy: wasExplicit ? "fallback" : "auto",
    reason: wasExplicit
      ? `Fell back to highest-priority installed renderer "${best.id}".`
      : `Auto-selected highest-priority installed renderer "${best.id}".`,
  };
}

export function createThreeRTRuntime(initialPlatform?: PlatformId): ThreeRTRuntimeAPI {
  let platform: PlatformId = initialPlatform ?? detectDefaultPlatform();
  let computeCaps: ComputeCapabilities = { backend: "js-fallback", workers: 1 };
  let audioFeatures: readonly AudioFeature[] = detectAudioFeatures();
  let storageFeatures: readonly StorageFeature[] | undefined;
  let host: HostInfo | undefined;
  let networkFeatures: readonly NetworkFeature[] | undefined;
  let streamingFeatures: readonly StreamingFeature[] = [];
  let memorySource: MemorySource = { features: [] };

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

  function resolveRenderer<T = unknown>(preference?: RendererPreference): RendererResolution<T> {
    const match = matchRenderer(platform, allDescriptors(), preference);
    return { ...match, plugin: plugins.get(match.descriptor.id)! };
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
        os: [...(api.os?.providers ?? [])],
        audio: [...audioFeatures],
        storage: [...storageFeatures ?? detectStorageFeatures()],
        network: [...networkFeatures ?? detectNetworkFeatures()],
        streaming: [...streamingFeatures],
        memory: [...memorySource.features],
      };
    },
    get host() {
      return host ?? { id: "", platform, form: "window", capabilities: [] };
    },
    has(capability) {
      return host?.capabilities.includes(capability) ?? false;
    },
    setHost(next) {
      host = Object.freeze({ ...next, capabilities: Object.freeze([...next.capabilities]) });
    },
    setPlatform(next) {
      platform = next;
    },
    setComputeCapabilities(caps) {
      computeCaps = { ...caps };
    },
    setAudioFeatures(features) {
      audioFeatures = [...features];
    },
    setNetworkFeatures(features) {
      networkFeatures = [...features];
    },
    setStreamingFeatures(features) {
      streamingFeatures = [...features];
    },
    memory: Object.freeze({
      footprint: () => memorySource.footprint?.() ?? null,
      available: () => memorySource.available?.() ?? null,
      availableGpu: () => memorySource.availableGpu?.() ?? null,
      collect: () => { memorySource.collect?.(); },
    }),
    addMemorySource(source) {
      memorySource = { ...memorySource, ...source, features: [...memorySource.features, ...source.features] };
    },
    setStorageFeatures(features) {
      storageFeatures = [...features];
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
