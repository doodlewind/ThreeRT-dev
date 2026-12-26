/// <reference types="@webgpu/types" />
import type { RayProbe } from "./counters.ts";
import type { RayGrid, RaySampling } from "../settings/options.ts";
import type { Kernel } from "../graph/shader.ts";

/** The switches of the visibility shaders. Together they are the key of a view's program, the options that its text
 * is written with, and what decides its passes. What never changes within a renderer is not a switch. */
export interface VisibilityVariant {
  sampling: RaySampling;
  /** Traced surfaces share their light. */
  radianceCache: boolean;
  /** The diffuse light comes from probes. */
  probes: boolean;
  /** Without probes, the history blurs the new diffuse light over its neighbours. */
  filterIrradiance: boolean;
  /** Reflections have a history of their own. */
  reflectionDenoising: boolean;
  emitterFeedback: boolean;
  coverageRepair: boolean;
  /** Signals with a ray for each pixel also go through the spatial filter. */
  filterFull: boolean;
  /** The hits wait in a queue and are shaded by material. */
  materialBinning: boolean;
  /** Reflections follow the normal map and the roughness of each pixel. */
  guide: boolean;
  thinReflections: boolean;
  /** See-through surfaces take their indirect light from cells in the air. */
  lightVolume: boolean;
  /** The fog of the scene has the light in the air for its color. */
  volumetricFog: boolean;
  /** Shadows have a layer with the color for each light. */
  colored: boolean;
  /** Transparent surfaces tint the shadow rays. */
  tinted: boolean;
  /** The shadow mask has more layers than the one of the first three lights. */
  extraShadows: boolean;
  /** Shadow rays start from a surface of their own. */
  origins: boolean;
  /** Vertices bring their own motion. */
  deformed: boolean;
  /** Ambient occlusion with rays in every shadow cell. */
  occlusion: boolean;
  /** Ambient occlusion with rays in a few cells, which the resolve spreads. */
  interleavedAO: boolean;
  /** The interleaved ray also brings light back. */
  interleavedGI: boolean;
  /** Cut-outs are tested in a second dispatch. */
  cutoutPass: boolean;
}

/** Whose light a path brings, which decides what it asks of the radiance cache. The receivers can also queue their hits. */
export type PathUse = "receivers" | "queue" | "cells" | "probes";

/** What the shaders of a view are written from. Each of them is a program of its own, for one effect. */
export interface ViewProgram extends VisibilityVariant {
  /** The functions that the path tracer has too, and those of its radiance cache. */
  library: string;
  radianceLibrary: string;
  grid: RayGrid;
  bounces: number;
  /** The motion of every pixel is known. */
  motion: boolean;
  /** Metres that traced geometry can enclose the drawn surface by. */
  proxyTolerance?: number;
  /** The test of cut-outs and layers in the way of a ray, or nothing where all is solid. */
  coverage: string;
  /** The same test and the shading of what a ray hits, where there is indirect light. */
  paths?: (use: PathUse) => string;
  counters?: Pick<RayProbe, "sampling">;
}

/** How a view makes each signal, or nothing where it has none. One that was made in another way is no history for it. */
export interface SignalSources { occlusion?: string; diffuse?: string; reflections?: string }

/** Every pass that the shaders of a view can have, by the name of its function. */
export const passLabels = {
  traceShadows: "shadows",
  traceOcclusion: "occlusion",
  resolve: "resolve",
  reproject: "reproject",
  accumulateShadows: "shadow history",
  accumulateDiffuse: "diffuse history",
  accumulateReflections: "reflection history",
  filterReflections: "reflection denoise",
  accumulateGloss: "gloss history",
  mixReflections: "reflection mix",
  traceHits: "trace hits",
  hitOffsets: "hit offsets",
  groupHits: "group hits",
  shadeHits: "shade hits",
  indirectLight: "indirect light",
  resolveRadiance: "radiance resolve",
  chooseCells: "radiance choice",
  gatherLight: "radiance rays",
  shareRows: "radiance rows",
  shareColumns: "radiance columns",
  placeProbes: "probe places",
  markProbes: "probe gaps",
  spawnProbes: "added probes",
  settleProbes: "probe count",
  surveyProbes: "probe lobes",
  markWorld: "world probe places",
  keepWorld: "kept world probes",
  seatWorld: "new world probes",
  rankWorld: "world probe budget",
  pickWorld: "world probe turns",
  spreadWorld: "world probe lobes",
  splitWorld: "world probe tiles",
  traceWorld: "world probe rays",
  filterWorld: "world probe filter",
  traceProbes: "probe rays",
  filterProbes0: "probe filter 1",
  filterProbes1: "probe filter 2",
  filterProbes2: "probe filter 3",
  sumProbes: "probe irradiance",
  measureCells: "cell depth",
  markAir: "air probe places",
  keepAir: "kept air probes",
  seatAir: "new air probes",
  rankAir: "air probe budget",
  pickAir: "air probe turns",
  traceAir: "air probe rays",
  filterAir: "air probe filter",
  lightCells: "cell rays",
  blurCellsX: "cell filter 1",
  blurCellsY: "cell filter 2",
  blurCellsZ: "cell filter 3",
  gatherCells: "cell light",
  lightFog: "fog light",
  sumFog: "fog sum",
  occlude: "ambient occlusion",
  widenRows: "light rows",
  widenColumns: "light columns",
  testCutouts: "cutouts",
  thinHorizontal: "thin reflection horizontal",
  thinVertical: "thin reflection vertical",
} as const;
export type Entry = keyof typeof passLabels;
export const hitEntries = ["traceHits", "hitOffsets", "groupHits", "shadeHits"] as const;
type HitEntry = typeof hitEntries[number];

export type HitBatch = Record<HitEntry | "indirectLight", Kernel>;
export type Batch = Partial<Record<Exclude<Entry, HitEntry>, Kernel>> & { traceShadows: Kernel } &
  (HitBatch | { traceHits?: undefined });
