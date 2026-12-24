/// <reference types="@webgpu/types" />

import { radianceEntries, type RadianceEntry } from "./hybrid-radiance.ts";
import { probeEntries, tracesProbes, type ProbeEntry } from "./hybrid-probes.ts";
import type { RayScene } from "./three-compat.ts";

export type PipelineSource = "render" | "compileAsync" | "cache";
const hitEntries = ["traceHits", "hitOffsets", "groupHits", "shadeHits"] as const;
type HitEntry = typeof hitEntries[number];
type ViewEntry = "filterReflections" | "main" | "resolve" | "reproject" | "accumulate" | "indirectLight" | RadianceEntry | ProbeEntry | "occlude" | "widenRows" | "widenColumns" | "testCutouts" | "thinHorizontal" | "thinVertical";
type Entry = HitEntry | ViewEntry;
type ViewSource = {
  code: string;
  traceLayout?: GPUPipelineLayout;
  hitLayout?: GPUPipelineLayout;
  /** The indirect light has a dispatch of its own. */
  split?: boolean;
  radianceCache?: boolean;
  probes?: boolean;
  thin?: boolean;
  occlusion?: boolean;
  /** The occlusion rays also bring light. */
  sparseLight?: boolean;
  /** A second module, with the entry testCutouts. */
  cutouts?: string;
  reflectionDenoising?: boolean;
};
type Source = () => string | ViewSource;

function snapshot(source: Source): ViewSource {
  const view = source();
  return typeof view === "string" ? { code: view } : view;
}

function shader(view: ViewSource) {
  return { label: "ThreeRT visibility", code: view.code };
}

export type HitBatch = Record<HitEntry | "indirectLight", GPUComputePipeline>;
type Batch = Partial<Record<ViewEntry, GPUComputePipeline>> & { main: GPUComputePipeline } &
  (HitBatch | { traceHits?: undefined });
type Job = { key: string; promise: Promise<void>; result?: Batch };
const labels: Record<Entry, string> = {
  main: "visibility",
  resolve: "visibility resolve",
  reproject: "reproject",
  accumulate: "accumulate",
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
// Switching between cached variants must still replace the bind groups.
export class VisibilityPipelines {
  private readonly device: GPUDevice;
  private readonly prepareShader: RayScene["prepareShader"];
  private readonly entries: ViewEntry[] = ["main"];
  private active?: { key: string; batch: Batch };
  private next?: Job;
  private deferred?: {key:string; failed:boolean};
  private pendingView?: {key:string; first:number; since:number};
  private readonly recent = new Map<string,Batch>();

  constructor(device: GPUDevice, resolve: boolean, temporal?: { accumulateLighting: boolean },
      prepareShader?: RayScene["prepareShader"]) {
    this.device = device;
    this.prepareShader = prepareShader;
    if (resolve) this.entries.push("resolve");
    if (temporal) this.entries.push("reproject");
    if (temporal?.accumulateLighting) this.entries.push("accumulate");
  }

  private descriptors(view: ViewSource, module = this.device.createShaderModule(shader(view)),
    cutouts = view.cutouts ? this.device.createShaderModule(shader({ code: view.cutouts })) : undefined) {
    const { traceLayout, hitLayout, radianceCache } = view;
    // Queue the expensive indirect entry last. Resolve and the temporal
    // passes keep their own inferred layouts in either variant.
    const entry = (entryPoint: Entry, layout: GPUPipelineLayout | "auto" = "auto"): GPUComputePipelineDescriptor => ({
      label: "ThreeRT " + labels[entryPoint],
      layout,
      compute: { module, entryPoint },
    });
    const descriptors = this.entries.map(name => entry(name, name === "main" ? traceLayout : undefined));
    if (radianceCache) for (const name of radianceEntries) descriptors.push(entry(name, name === "gatherLight" ? traceLayout : undefined));
    if (view.probes) for (const name of probeEntries) descriptors.push(entry(name, tracesProbes(name) ? traceLayout : undefined));
    if (cutouts) descriptors.push({ label: "ThreeRT cutouts", layout: "auto", compute: { module: cutouts, entryPoint: "testCutouts" } });
    if (view.occlusion) descriptors.push(entry("occlude"));
    if (view.sparseLight) descriptors.push(entry("widenRows"), entry("widenColumns"));
    if (view.reflectionDenoising) descriptors.push(entry("filterReflections"));
    if (view.thin) descriptors.push(entry("thinHorizontal"), entry("thinVertical"));
    if (hitLayout) for (const name of hitEntries) descriptors.push(entry(name, hitLayout));
    if (view.split) descriptors.push(entry("indirectLight", hitLayout ?? traceLayout));
    return descriptors;
  }

  private batch(descriptors: GPUComputePipelineDescriptor[], pipelines: GPUComputePipeline[]) {
    return Object.fromEntries(descriptors.map((d, i) => [d.compute.entryPoint!, pipelines[i]])) as Batch;
  }

  async compileAsync(key: string, code: Source) {
    this.pendingView = undefined;
    if (this.active?.key === key || this.recent.has(key)) return;
    if (this.next?.key === key) return this.next.promise;
    if (this.deferred?.failed && this.deferred.key === key) this.deferred = undefined;
    // Snapshot code and layouts before yielding. The next gather can reuse
    // every input table while the worker validates this module.
    const view = snapshot(code);
    const build = async () => {
      let module: GPUShaderModule | undefined, cutouts: GPUShaderModule | undefined;
      if (this.prepareShader) {
        [module, cutouts] = await Promise.all([this.prepareShader(shader(view)),
          view.cutouts ? this.prepareShader(shader({ code: view.cutouts })) : undefined]);
        if (this.next !== job) return;
      }
      const descriptors = this.descriptors(view, module, cutouts);
      const pipelines = await Promise.all(descriptors.map(async descriptor => this.device.createComputePipelineAsync
        ? this.device.createComputePipelineAsync(descriptor) : this.device.createComputePipeline(descriptor)));
      // An intervening draw, disposal or newer compile request wins.
      if (this.next === job) job.result = this.batch(descriptors, pipelines);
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

  private remember(key:string, batch:Batch) {
    this.recent.set(key,batch);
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
    return {source:"cache" as const,batch:this.active.batch,switched:false};
  }

  use(key: string, code: Source): {source: PipelineSource; batch: Batch; switched: boolean} {
    if (this.active?.key === key) return this.reuse();
    const cached = this.recent.get(key);
    const ready = this.next?.key === key ? this.next.result : undefined;
    let batch = cached ?? ready;
    if (!batch) {
      const descriptors = this.descriptors(snapshot(code));
      batch = this.batch(descriptors, descriptors.map(d => this.device.createComputePipeline(d)));
    }
    if (this.next?.key === key) this.next = undefined;
    if (cached) this.recent.delete(key);
    if (this.active) this.remember(this.active.key,this.active.batch);
    this.active = {key,batch};
    return {source:cached ? "cache" : ready ? "compileAsync" : "render",batch,switched:true};
  }

  dispose() {
    this.recent.clear();
    this.pendingView = undefined;
    this.deferred = undefined;
    this.active = undefined;
    this.next = undefined;
  }
}

// Shared by vertex and effect compute passes. A sync draw may race a
// prepare. Once its pipeline is installed, a late async result is ignored.
export class ComputePrograms {
  private readonly ready = new Map<string,GPUComputePipeline>();
  private readonly pending = new Map<string,Promise<void>>();

  private descriptor(device: GPUDevice, label: string, code: () => string): GPUComputePipelineDescriptor {
    const module=device.createShaderModule({label,code:code()});
    return {label,layout:"auto",compute:{module,entryPoint:"main"}};
  }

  compileAsync(device: GPUDevice, key: string, code: () => string) {
    if (this.ready.has(key)) return Promise.resolve();
    let job=this.pending.get(key);
    if (!job) {
      const descriptor=this.descriptor(device,key,code);
      const result=device.createComputePipelineAsync ? device.createComputePipelineAsync(descriptor)
        : Promise.resolve(device.createComputePipeline(descriptor));
      job=result.then(p=>{
        if (this.pending.get(key)===job && !this.ready.has(key)) this.ready.set(key,p);
      }).finally(()=>{if (this.pending.get(key)===job) this.pending.delete(key);});
      this.pending.set(key,job);
    }
    return job;
  }

  use(device: GPUDevice, key: string, code: () => string) {
    let pipeline=this.ready.get(key);
    if (!pipeline) {
      pipeline=device.createComputePipeline(this.descriptor(device,key,code));
      this.ready.set(key,pipeline);
    }
    return pipeline;
  }

  clear() {
    this.ready.clear();
    this.pending.clear();
  }
}
