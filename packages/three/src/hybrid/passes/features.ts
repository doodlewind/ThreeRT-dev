import { InterleavedRays } from "./shadows/interleaved.ts";
import { LightVolume } from "./air/light-volume.ts";
import { ScreenProbes } from "./indirect/probes.ts";
import { RadianceCache } from "./indirect/radiance.ts";
import { VolumetricFog } from "./air/volumetric-fog.ts";
import { PaneReflections } from "./reflections/panes.ts";
import type { HybridStats } from "../settings/options.ts";
import type { Feature, FeatureKind, FeatureScene, FeatureSetup, FeatureView } from "../view/feature.ts";
import type { EffectShader, FeatureName, FeatureSwitches, ViewProgram } from "../shared/program.ts";

/** All features. One that builds on another comes after it. */
const kinds = {
  interleavedAO: InterleavedRays,
  thinReflections: PaneReflections,
  radianceCache: RadianceCache,
  screenProbes: ScreenProbes,
  lightVolume: LightVolume,
  volumetricFog: VolumetricFog,
} satisfies Record<FeatureName, FeatureKind>;
const names = Object.keys(kinds) as FeatureName[];
const kindOf = (name: FeatureName): FeatureKind => kinds[name];
const none = Object.fromEntries(names.map(name => [name, false])) as unknown as FeatureSwitches;

type Parts = { readonly [Name in FeatureName]?: ReturnType<(typeof kinds)[Name]["create"]> };

/** The shaders of those that a view has. */
export function featureShaders(view: ViewProgram): EffectShader[] {
  return names.flatMap(name => view[name] ? kindOf(name).shaders(view) : []);
}

/** Whether a view that wants these can have shaders with those. */
export function hasFeatures(shaders: Readonly<FeatureSwitches>, wanted: Readonly<FeatureSwitches>) {
  return names.every(name => shaders[name] || !wanted[name]);
}

/** Those that are wanted and that the shaders have. */
export function sharedFeatures(shaders: Readonly<FeatureSwitches>, wanted: Readonly<FeatureSwitches>): FeatureSwitches {
  return Object.fromEntries(names.map(name => [name, shaders[name] && wanted[name]])) as unknown as FeatureSwitches;
}

/** The storage buffers that they add to the rays of the receivers. */
export function featureTables(on: Readonly<FeatureSwitches>) {
  return names.reduce((sum, name) => sum + (on[name] ? kindOf(name).tables ?? 0 : 0), 0);
}

/** The features of a renderer. */
export class Features {
  /** By name, for what only one of them has. */
  readonly parts: Parts;
  private readonly list: { name: FeatureName; feature: Feature; stays: FeatureKind["stays"] }[] = [];
  /** Whether the scene has something for them, and whether it ever had. */
  private readonly now = { ...none };
  private readonly once = { ...none };

  constructor(setup: FeatureSetup) {
    const parts: Partial<Record<FeatureName, Feature>> = {};
    for (const name of names) {
      const feature = parts[name] = kindOf(name).create(setup);
      if (feature) this.list.push({ name, feature, stays: kindOf(name).stays });
    }
    this.parts = parts as Parts;
  }

  /** Those that the scene has something for. A preview says it for a scene that is not drawn yet. */
  wanted(scene: FeatureScene, preview: boolean): FeatureSwitches {
    const { list, now, once } = this, wanted = { ...none };
    for (let i = list.length - 1; i >= 0; i--) {
      const { name, feature, stays } = list[i], seen = feature.wanted(scene, wanted);
      if (!preview) {
        now[name] = seen;
        once[name] ||= seen;
      }
      wanted[name] = (seen || (!!stays && once[name])) && (feature.reserve?.(scene) ?? true);
    }
    return wanted;
  }

  /** Those of them that the view gets. */
  allowed(wanted: Readonly<FeatureSwitches>, view: FeatureView): FeatureSwitches {
    const on = { ...none };
    for (const { name, feature } of this.list) on[name] = wanted[name] && feature.allowed(view, on);
    return on;
  }

  /** Those that run in this frame. The others rest. */
  begin(on: Readonly<FeatureSwitches>): Parts {
    const running: Partial<Record<FeatureName, Feature>> = {};
    for (const { name, feature, stays } of this.list) {
      if (on[name] && (stays !== "resting" || this.now[name])) running[name] = feature;
      else feature.rest();
    }
    return running as Parts;
  }

  invalidate() {
    for (const { feature } of this.list) feature.invalidate();
  }

  lightJumped() {
    for (const { feature } of this.list) feature.lightJumped();
  }

  report(stats: HybridStats) {
    for (const { feature } of this.list) feature.report(stats);
  }

  dispose() {
    for (const { feature } of this.list) feature.dispose();
  }
}

/** Tells the application which features it has. */
export function reportFeatures(stats: HybridStats, on: Readonly<FeatureSwitches>) {
  for (const name of names) stats[name] = on[name];
}
