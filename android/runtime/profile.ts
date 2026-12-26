// Unified O(N+M) declarative quality profile and trial protocol exposed on
// globalThis.ThreeRT (with a legacy globalThis.threeRT alias).
//
// Works identically for:
// 1. Declarative threert.json manifests (`__boot.game.quality.gpu` / `cpu`) on
//    unmodified external games, automatically driving live DrawLimits, object
//    omission, shadow modes and meshopt LOD levels as FrameBudget steps.
// 2. First-party / ported games subscribing via `ThreeRT.quality.onChange(...)`
//    or `ThreeRT.quality.register(...)` to adapt internal game-engine workloads.
import { defaults, type DrawLimits } from './budget.ts';
import type { RenderPolicy } from './policy.ts';
import type { Declared, Hands, Plan } from './stats.ts';
import { MAX_QUALITY_STEPS, type CpuQualityStep, type GpuQualityStep, type GeometryLodSpec, type QualityLadderSpec } from '../catalog/manifest.ts';

export type DeviceTierName = 'low' | 'mid' | 'high';
export type QualityModeName = 'auto' | 'quality' | 'performance' | 'fixed';

export type ProfileState = {
  readonly gpu?: Readonly<GpuQualityStep>;
  readonly cpu?: Readonly<CpuQualityStep>;
  gpuLevel: number;
  cpuLevel: number;
  maxGpuLevel: number;
  maxCpuLevel: number;
  renderHeight: number;
  targetFps: number;
  qualityMode: QualityModeName;
  deviceTier: DeviceTierName;
  tileBandwidthConstrained: boolean;
  reason: string;
};

export type GameProfileSpec = {
  gpuLevels?: number;
  cpuLevels?: number;
  apply?: (state: ProfileState) => void;
  warmup?: (state: ProfileState) => Promise<void> | void;
};

export type GuestTrialDriver = {
  start: (status: any, pad?: any) => any;
  stop?: (reason: string, status?: any, pad?: any) => void;
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? Math.trunc(value) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function initialGpuPrior(tier: DeviceTierName, mode: QualityModeName, maxLevel: number): number {
  if (maxLevel <= 0) return 0;
  let wanted = 0;
  if (tier === 'high') {
    // Start a deep ladder one step below its most expensive effects.
    // Quality still starts at the top, and small ladders keep their detail.
    wanted = mode === 'performance' || mode === 'auto' && maxLevel >= 3 ? 1 : 0;
  } else if (tier === 'mid') {
    wanted = mode === 'quality' ? 0 : mode === 'auto' ? 1 : 2;
  } else {
    wanted = mode === 'performance' ? maxLevel
      : mode === 'quality' ? (maxLevel >= 3 ? 2 : 1) : 2;
  }
  return clampInt(wanted, 0, maxLevel, 0);
}

export function initialCpuPrior(tier: DeviceTierName, mode: QualityModeName, maxLevel: number): number {
  if (maxLevel <= 0) return 0;
  let wanted = 0;
  if (tier === 'high') {
    wanted = 0;
  } else if (tier === 'mid') {
    wanted = mode === 'quality' ? 0 : 1;
  } else {
    wanted = mode === 'quality' ? 1 : mode === 'auto' ? Math.min(2, maxLevel) : maxLevel;
  }
  return clampInt(wanted, 0, maxLevel, 0);
}

function resolveMode(boot: any): QualityModeName {
  if (!boot?.adaptive) return 'fixed';
  const q = boot?.quality;
  if (q === 'quality' || q === 'performance') return q;
  return 'auto';
}

function resolveTier(boot: any): DeviceTierName {
  const t = boot?.deviceProfile?.tier;
  if (t === 'high' || t === 'mid' || t === 'low') return t;
  return 'mid';
}

function applyDeclarativeGpuStep(target: DrawLimits, step: GpuQualityStep | undefined) {
  target.detailPixels = typeof step?.detailPixels === 'number' ? step.detailPixels : defaults.detailPixels;
  target.instancePixels = typeof step?.instancePixels === 'number' ? step.instancePixels : defaults.instancePixels;
  target.reflectionHz = typeof step?.reflectionHz === 'number' ? step.reflectionHz : defaults.reflectionHz;
  target.probeHz = typeof step?.probeHz === 'number' ? step.probeHz : defaults.probeHz;
  target.localLights = typeof step?.localLights === 'number' ? step.localLights : defaults.localLights;
  target.particleLayers = typeof step?.particleLayers === 'number' ? step.particleLayers : defaults.particleLayers;
  target.omitDecorations = step?.omitObjects ?? [];
}

function createDeclarativePolicy(
  steps: GpuQualityStep[],
  getGpuLevel: () => number,
): {
  policy: RenderPolicy;
  sync: (level: number) => void;
} {
  const liveLimits: DrawLimits = { ...defaults };
  const sync = (level: number) => {
    const step = steps[clampInt(level, 0, steps.length - 1, 0)];
    applyDeclarativeGpuStep(liveLimits, step);
  };
  sync(getGpuLevel());
  const current = () => steps[clampInt(getGpuLevel(), 0, steps.length - 1, 0)];
  const hasAnyLod = steps.some(s => !!s.geometryLod);
  const hasAnyBatching = steps.some(s => !!s.staticBatching);
  const policy: RenderPolicy = {
    levels: Object.freeze(steps),
    get current() { return current(); },
    drawLimits: liveLimits,
    get directColor() { return current()?.post === 'inline-tonemap'; },
    get exposure() { return current()?.exposure; },
    get shadowsOff() { return current()?.shadows === 'off'; },
    get stableShadows() { return current()?.shadows === 'stable'; },
    get discardSamples() { return current()?.rasterQuality === 'performance'; },
    get rasterQuality() { return current()?.rasterQuality; },
    get shaderFastMath() { return !!current()?.shaderFastMath; },
    get staticBatching() { return !!current()?.staticBatching; },
    ...(hasAnyLod || hasAnyBatching ? {
      geometry: {
        // Equal index recipes share one meshopt result across lighting/post changes.
        get level() {
          const lod=current().geometryLod;
          return steps.findIndex(step=>step.geometryLod===lod);
        },
        ...(hasAnyBatching ? {
          exclude: (g: any) => !!g?.__threeRTBatch,
        } : {}),
        get indexedAttributes() { return current()?.geometryLod?.preserveAttributes; },
        budget(_object: any, g: any) {
          const lod = current()?.geometryLod;
          if (!lod || lod.unindexedOnly && g.index) return undefined;
          return {
            ratio: lod.ratio,
            tolerance: lod.tolerance,
            ...(lod.minIndices ? { minimumIndices: lod.minIndices } : {}),
          };
        },
      },
    } : {}),
  };
  return { policy, sync };
}

export function installProfileBridge(host: any, post: (msg: unknown) => void, declare?: (plan: Plan, hands: Hands) => Declared) {
  const boot = host.__boot ?? {};
  let state: ProfileState | null = null;
  let warmHandler: ((s: ProfileState) => Promise<void> | void) | null = null;
  let warmPromise: Promise<void> | null = null;
  let syncDeclarative: ((gpuLevel: number) => void) | null = null;
  const listeners = new Set<(s: ProfileState) => void>();
  // Capture a private immutable copy. A consumer may keep a state across
  // changes but cannot mutate a future level or the renderer's draw limits.
  const manifestQuality: QualityLadderSpec | undefined = !boot.generic ? boot.game?.quality : undefined;
  const streams = new Map<string, GeometryLodSpec>();
  function geometryStream(lod: GeometryLodSpec) {
    const key = JSON.stringify([lod.ratio, lod.tolerance, lod.minIndices, !!lod.unindexedOnly, lod.preserveAttributes]);
    let stream = streams.get(key);
    if (!stream) {
      stream = Object.freeze({
        ...lod,
        ...(lod.preserveAttributes && {preserveAttributes: Object.freeze([...lod.preserveAttributes]) as string[]}),
      });
      streams.set(key, stream);
    }
    return stream;
  }
  const gpuSteps = manifestQuality?.gpu?.map(step => Object.freeze({
    ...step,
    ...(step.omitObjects && {omitObjects: Object.freeze([...step.omitObjects]) as string[]}),
    ...(step.geometryLod && {geometryLod: geometryStream(step.geometryLod)}),
  }));
  const cpuSteps = manifestQuality?.cpu?.map(step => Object.freeze({...step}));
  const selected = (gpu: number, cpu: number) => ({
    ...(gpuSteps && {gpu: gpuSteps[gpu]}),
    ...(cpuSteps && {cpu: cpuSteps[cpu]}),
  });

  const buildInitialState = (maxGpuLevel: number, maxCpuLevel: number): ProfileState => {
    const dev = boot.deviceProfile ?? {};
    const deviceTier = resolveTier(boot);
    const qualityMode = resolveMode(boot);
    const tileBandwidthConstrained = typeof dev.tileBandwidthConstrained === 'boolean'
      ? dev.tileBandwidthConstrained
      : deviceTier === 'low';
    const renderHeight = clampInt(
      boot.adaptive ? boot.initialHeight : boot.resolution,
      270, 2160, 720,
    );
    const rawTarget = clampInt(boot.targetFps, 0, 240, 0);
    const targetFps = rawTarget > 0 ? rawTarget : (deviceTier === 'high' || qualityMode === 'performance' ? 60 : 30);

    let gpuLevel = qualityMode === 'fixed' ? 0 : initialGpuPrior(deviceTier, qualityMode, maxGpuLevel);
    let cpuLevel = qualityMode === 'fixed' ? 0 : initialCpuPrior(deviceTier, qualityMode, maxCpuLevel);
    let reason = 'prior';

    const cal = boot.calibration;
    if (boot.adaptive && cal && typeof cal === 'object') {
      if (Number.isInteger(cal.gpuLevel)) {
        gpuLevel = clampInt(cal.gpuLevel, 0, maxGpuLevel, gpuLevel);
        reason = 'calibrated';
      }
      if (Number.isInteger(cal.cpuLevel)) {
        cpuLevel = clampInt(cal.cpuLevel, 0, maxCpuLevel, cpuLevel);
        reason = 'calibrated';
      }
    }

    return Object.freeze({
      ...selected(gpuLevel, cpuLevel),
      gpuLevel,
      cpuLevel,
      maxGpuLevel,
      maxCpuLevel,
      renderHeight,
      targetFps,
      qualityMode,
      deviceTier,
      tileBandwidthConstrained,
      reason,
    });
  };

  const notifyAll = (next: ProfileState) => {
    syncDeclarative?.(next.gpuLevel);
    for (const fn of listeners) fn(next);
  };

  const applyIfChanged = (next: ProfileState) => {
    const prev = state;
    if (
      prev &&
      prev.gpuLevel === next.gpuLevel &&
      prev.cpuLevel === next.cpuLevel &&
      prev.renderHeight === next.renderHeight &&
      prev.targetFps === next.targetFps
    ) {
      return prev;
    }
    state = next;
    notifyAll(next);
    return next;
  };

  const activateLevels = (gpuCount: number, cpuCount: number) => {
    const maxGpuLevel = gpuCount - 1;
    const maxCpuLevel = cpuCount - 1;
    warmPromise = null;
    const initial = buildInitialState(maxGpuLevel, maxCpuLevel);
    state = initial;
    syncDeclarative?.(initial.gpuLevel);
    post({
      type: 'profile',
      maxGpuLevel,
      maxCpuLevel,
      gpuLevel: initial.gpuLevel,
      cpuLevel: initial.cpuLevel,
    });
    return initial;
  };

  // Auto-install declarative quality ladder from threert.json (`__boot.game.quality`) if present.
  if (gpuSteps?.length) {
    const decl = createDeclarativePolicy(gpuSteps, () => state?.gpuLevel ?? 0);
    syncDeclarative = decl.sync;
    boot.renderPolicy = decl.policy;
  }
  if (gpuSteps?.length || cpuSteps?.length) {
    activateLevels(gpuSteps?.length ?? 1, cpuSteps?.length ?? 1);
  }

  const getDevice = () => {
    const dev = boot.deviceProfile ?? {};
    const tier = resolveTier(boot);
    const caps: readonly string[] = Array.isArray(boot.input?.capabilities) ? boot.input.capabilities : [];
    const scheme = boot.input?.scheme ?? boot.input?.mode;
    const inputScheme: 'touch' | 'keyboard' | 'gamepad' =
      scheme === 'touch' || scheme === 'keyboard' ? scheme : 'gamepad';
    return Object.freeze({
      tier,
      soc: typeof dev.soc === 'string' ? dev.soc : '',
      tileBandwidthConstrained: typeof dev.tileBandwidthConstrained === 'boolean'
        ? dev.tileBandwidthConstrained
        : tier === 'low',
      ramMb: typeof dev.ramMb === 'number' ? dev.ramMb : 0,
      maxRefreshHz: typeof dev.maxRefreshHz === 'number' ? dev.maxRefreshHz : 60,
      anisotropyCap: typeof dev.anisotropyCap === 'number' ? dev.anisotropyCap : 4,
      capabilities: Object.freeze([...caps]),
      inputScheme,
    });
  };

  const registerQuality = (nextSpec: GameProfileSpec): ProfileState => {
    if (!nextSpec || typeof nextSpec !== 'object' || Array.isArray(nextSpec) ||
        (nextSpec.apply !== undefined && typeof nextSpec.apply !== 'function') ||
        (nextSpec.warmup !== undefined && typeof nextSpec.warmup !== 'function')) {
      throw new TypeError('ThreeRT.quality.register requires a valid spec object');
    }
    // The first handshake defines the axes for this session. Later
    // registrations subscribe without resetting calibration or live levels.
    const count = (key: 'gpuLevels'|'cpuLevels', max?: number) => {
      const n = nextSpec[key] ?? (max === undefined ? 1 : max + 1);
      if (!Number.isInteger(n) || n < 1 || n > MAX_QUALITY_STEPS)
        throw new RangeError(`ThreeRT.quality.${key} must be 1..${MAX_QUALITY_STEPS}`);
      if (max !== undefined && n !== max + 1)
        throw new RangeError(`ThreeRT.quality.${key} conflicts with the active ladder (${max+1})`);
      return n;
    };
    const gpuCount = count('gpuLevels', state?.maxGpuLevel);
    const cpuCount = count('cpuLevels', state?.maxCpuLevel);
    if (nextSpec.apply) {
      listeners.add(nextSpec.apply);
    }
    if (nextSpec.warmup && nextSpec.warmup !== warmHandler) {
      warmHandler = nextSpec.warmup;
      warmPromise = null;
    }
    if (state) {
      nextSpec.apply?.(state);
      return state;
    }
    const initial = activateLevels(gpuCount, cpuCount);
    notifyAll(initial);
    return initial;
  };

  const runWarmup = (force = false): Promise<void> => {
    if (!warmHandler || !state) return Promise.resolve();
    if (!warmPromise || force) {
      const snapshot = state;
      const handler = warmHandler;
      warmPromise = Promise.resolve().then(() => handler(snapshot));
    }
    return warmPromise;
  };

  const registerTrial = (driver: GuestTrialDriver) => {
    if (!driver || typeof driver.start !== 'function') {
      throw new TypeError('ThreeRT.trial.register requires a start(status, pad) function');
    }
    host.__guestTrial = driver;
  };

  const qualityApi = Object.freeze({
    getState(): ProfileState | null {
      return state;
    },
    register: registerQuality,
    onChange(listener: (s: ProfileState) => void): () => void {
      if (typeof listener !== 'function') throw new TypeError('ThreeRT.quality.onChange requires a function');
      listeners.add(listener);
      if (state) listener(state);
      return () => { listeners.delete(listener); };
    },
    onWarmup(handler: (s: ProfileState) => Promise<void> | void) {
      if (typeof handler !== 'function') throw new TypeError('ThreeRT.quality.onWarmup requires a function');
      if (handler !== warmHandler) warmPromise = null;
      warmHandler = handler;
    },
    warmup: runWarmup,
    // Axes for the controller that all backends share (docs/STATS.md). The launcher's frame budget, where it runs,
    // already moves the ladder above, and two controllers must not pull at one game.
    ...(declare && !boot.adaptive ? { declare } : {}),
  });

  const trialApi = Object.freeze({
    register: registerTrial,
  });

  const rt = host.ThreeRT ?? (host.ThreeRT = {});
  Object.defineProperties(rt, {
    version: { value: 1, configurable: true, enumerable: true },
    device: { get: getDevice, configurable: true, enumerable: true },
    quality: { value: qualityApi, configurable: true, enumerable: true },
    trial: { value: trialApi, configurable: true, enumerable: true },
  });

  // Backwards-compatible alias for earlier drafts and unit tests.
  const legacyApi = Object.freeze({
    version: 1,
    get device() { return getDevice(); },
    getState: () => state,
    registerProfile(nextSpec: GameProfileSpec): ProfileState {
      if (!nextSpec || typeof nextSpec.apply !== 'function') {
        throw new TypeError('ThreeRT.quality.register requires an apply(state) callback');
      }
      return registerQuality(nextSpec);
    },
    warmup: runWarmup,
    registerTrial,
  });
  host.threeRT = legacyApi;

  return {
    api: rt,
    legacyApi,
    onBudgetEvent(event: any) {
      if (!state || !boot.adaptive) return;
      const nextGpu = Number.isInteger(event.gpuLevel)
        ? clampInt(event.gpuLevel, 0, state.maxGpuLevel, state.gpuLevel)
        : state.gpuLevel;
      const nextCpu = Number.isInteger(event.cpuLevel)
        ? clampInt(event.cpuLevel, 0, state.maxCpuLevel, state.cpuLevel)
        : state.cpuLevel;
      const nextHeight = Number.isInteger(event.height) && event.height >= 270
        ? event.height
        : state.renderHeight;
      const nextFps = Number.isInteger(event.targetFps) && event.targetFps > 0
        ? event.targetFps
        : state.targetFps;
      const nextReason = typeof event.reason === 'string' && event.reason ? event.reason : 'budget';
      applyIfChanged(Object.freeze({
        ...state,
        ...selected(nextGpu, nextCpu),
        gpuLevel: nextGpu,
        cpuLevel: nextCpu,
        renderHeight: nextHeight,
        targetFps: nextFps,
        reason: nextReason,
      }));
    },
  };
}
