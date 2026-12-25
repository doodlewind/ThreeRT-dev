/// <reference types="@webgpu/types" />

import type { RadianceEntry } from "./hybrid-radiance.ts";
import type { ProbeEntry } from "./hybrid-probes.ts";
import { Shader, type Kernel } from "./hybrid-shader.ts";
import type { EffectShader } from "./hybrid-view-shaders.ts";
import type { RayScene } from "./three-compat.ts";

export type PipelineSource = "render" | "compileAsync" | "cache";
export const hitEntries = ["traceHits", "hitOffsets", "groupHits", "shadeHits"] as const;
type HitEntry = typeof hitEntries[number];
type ViewEntry = "traceShadows" | "traceOcclusion" | "filterReflections" | "resolve" | "reproject" | "accumulateShadows" | "accumulateDiffuse" | "accumulateReflections" | "indirectLight" | RadianceEntry | ProbeEntry | "occlude" | "widenRows" | "widenColumns" | "testCutouts" | "thinHorizontal" | "thinVertical";
export type Entry = HitEntry | ViewEntry;
type Source = () => EffectShader[];

export type HitBatch = Record<HitEntry | "indirectLight", Kernel>;
export type Batch = Partial<Record<ViewEntry, Kernel>> & { traceShadows: Kernel } &
  (HitBatch | { traceHits?: undefined });
/** The passes of a view, and the shaders they come from by their text. */
interface Program { batch: Batch; shaders: Map<string, Shader> }
type Job = { key: string; promise: Promise<void>; result?: Program };
const labels: Record<Entry, string> = {
  traceShadows: "shadows",
  traceOcclusion: "occlusion",
  resolve: "resolve",
  reproject: "reproject",
  accumulateShadows: "shadow history",
  accumulateDiffuse: "diffuse history",
  accumulateReflections: "reflection history",
  filterReflections: "reflection denoise",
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
  occlude: "ambient occlusion",
  widenRows: "light rows",
  widenColumns: "light columns",
  testCutouts: "cutouts",
  thinHorizontal: "thin reflection horizontal",
  thinVertical: "thin reflection vertical",
};

// A transient effect or alternate view can disappear and reappear. Keep a
// small set of recent variants in addition to a pending explicit compile.
export class VisibilityPipelines {
  private readonly device: GPUDevice;
  private readonly prepareShader: RayScene["prepareShader"];
  private active?: { key: string; program: Program };
  private next?: Job;
  private deferred?: {key:string; failed:boolean};
  private pendingView?: {key:string; first:number; since:number};
  private readonly recent = new Map<string,Program>();

  constructor(device: GPUDevice, prepareShader?: RayScene["prepareShader"]) {
    this.device = device;
    this.prepareShader = prepareShader;
  }

  // Views mostly differ in a few of their effects. Every other one keeps its shader, with the pipelines it has.
  private program(effects: EffectShader[]): Program {
    const ready = [this.active?.program, this.next?.result, ...this.recent.values()];
    const shaders = new Map<string, Shader>(), batch: Partial<Record<Entry, Kernel>> = {};
    for (const { label, code, entries } of effects) {
      const shader = ready.map(program => program?.shaders.get(code)).find(Boolean) ?? new Shader(label, code);
      shaders.set(code, shader);
      for (const name of entries) batch[name] = shader.kernel(name, "ThreeRT " + labels[name]);
    }
    return { batch: batch as Batch, shaders };
  }

  async compileAsync(key: string, code: Source) {
    this.pendingView = undefined;
    if (this.active?.key === key || this.recent.has(key)) return;
    if (this.next?.key === key) return this.next.promise;
    if (this.deferred?.failed && this.deferred.key === key) this.deferred = undefined;
    // Snapshot the code before yielding. The next gather can reuse
    // every input table while the worker validates these modules.
    const program = this.program(code());
    const build = async () => {
      if (this.prepareShader) {
        const fresh = [...program.shaders.values()].filter(shader => !shader.hasModule(this.device));
        const modules = await Promise.all(fresh.map(({ label, code }) => this.prepareShader!({ label, code })));
        if (this.next !== job) return;
        for (const [i, shader] of fresh.entries()) shader.useModule(this.device, modules[i]);
      }
      await Promise.all(Object.values(program.batch).map(kernel => kernel.compileAsync(this.device)));
      // An intervening draw, disposal or newer compile request wins.
      if (this.next === job) job.result = program;
    };
    const job: Job = {
      key,
      promise: build().catch(error => {
        if (this.next === job) this.next = undefined;
        throw error;
      }),
    };
    this.next = job;
    return job.promise;
  }

  private remember(key:string, program:Program) {
    this.recent.set(key,program);
    if (this.recent.size>3) this.recent.delete(this.recent.keys().next().value!);
  }

  // Only continuous draws can present a raster frame and try again. Keep
  // at most one driver job in flight even if effects change every frame.
  defer(key:string, code:Source, draw?:number): "pipeline-compiling" | "pipeline-error" | null {
    if (!this.device.createComputePipelineAsync || this.active?.key === key ||
        this.recent.has(key) || (this.next?.key === key && this.next.result)) return null;
    if (this.deferred?.key === key && this.deferred.failed) return "pipeline-error";
    if (this.next) {
      if (!this.next.result) return "pipeline-compiling";
      this.remember(this.next.key,this.next.result);
      this.next = undefined;
    }
    // A loader may reveal successive materials on adjacent draws. Once
    // we have a usable pipeline, wait for two unchanged intervals, bounded
    // to four draws even if the graph keeps changing. Keep only a key:
    // code() closes over the live material tables for the current draw.
    if (draw !== undefined && (this.active || this.recent.size)) {
      const pending = this.pendingView ??= {key,first:draw,since:draw};
      if (pending.key !== key) { pending.key = key; pending.since = draw; }
      if (draw - pending.since < 2 && draw - pending.first < 4) return "pipeline-compiling";
    }
    const request = this.deferred = {key,failed:false};
    this.compileAsync(key,code).catch(error=>{
      if (this.deferred !== request) return;
      this.deferred.failed = true;
      console.error("ThreeRT background pipeline failed. Using raster for this variant.",error);
    });
    return "pipeline-compiling";
  }

  reuse() {
    if (!this.active) throw new Error("No active visibility pipeline");
    return {source:"cache" as const,batch:this.active.program.batch,switched:false};
  }

  use(key: string, code: Source): {source: PipelineSource; batch: Batch; switched: boolean} {
    if (this.active?.key === key) return this.reuse();
    const cached = this.recent.get(key);
    const ready = this.next?.key === key ? this.next.result : undefined;
    let program = cached ?? ready;
    if (!program) {
      program = this.program(code());
      for (const kernel of Object.values(program.batch)) kernel.pipeline(this.device);
    }
    if (this.next?.key === key) this.next = undefined;
    if (cached) this.recent.delete(key);
    if (this.active) this.remember(this.active.key,this.active.program);
    this.active = {key,program};
    return {source:cached ? "cache" : ready ? "compileAsync" : "render",batch:program.batch,switched:true};
  }

  dispose() {
    this.recent.clear();
    this.pendingView = undefined;
    this.deferred = undefined;
    this.active = undefined;
    this.next = undefined;
  }
}
