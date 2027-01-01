/// <reference types="@webgpu/types" />

import type { PipelineSource } from "../settings/options.ts";
import type { Batch, EffectShader } from "../shared/program.ts";
import { Shader, type ErrorOf, type Kernel } from "../graph/shader.ts";
import type { RayScene } from "../../three-compat.ts";

type Source = () => EffectShader[];

/** The passes of a view, and the shaders they come from by their text. `view` is what the view says of itself. */
interface Program<View> { batch: Batch; shaders: Map<string, Shader>; view?: View }
type Job<View> = { key: string; promise: Promise<void>; result?: Program<View> };

// A transient effect or alternate view can disappear and reappear. Keep a
// small set of recent variants in addition to a pending explicit compile.
export class VisibilityPipelines<View = unknown> {
  private readonly device: GPUDevice;
  private readonly prepareShader: RayScene["prepareShader"];
  private readonly errorOf: ErrorOf;
  private active?: { key: string; program: Program<View> };
  private next?: Job<View>;
  private failure?: { key: string; code: Source; error: unknown; told?: boolean };
  /** For the frame that has asked for it. */
  private made?: { key: string; program: Program<View> };
  private pendingView?: {key:string; first:number; since:number};
  private readonly recent = new Map<string,Program<View>>();

  constructor(device: GPUDevice, prepareShader: RayScene["prepareShader"], errorOf: ErrorOf) {
    this.device = device;
    this.prepareShader = prepareShader;
    this.errorOf = errorOf;
  }

  // Views mostly differ in a few of their effects. Every other one keeps its shader, with the pipelines it has.
  private program(effects: EffectShader[], view?: View): Program<View> {
    const ready = [this.active?.program, this.next?.result, ...this.recent.values()];
    const shaders = new Map<string, Shader>(), batch: Record<string, Kernel> = {};
    for (const { label, code, passes } of effects) {
      const shader = ready.map(program => program?.shaders.get(code)).find(Boolean) ?? new Shader("ThreeRT " + label, code);
      shaders.set(code, shader);
      for (const name in passes) batch[name] = shader.kernel(name, "ThreeRT " + passes[name]);
    }
    return { batch: batch as unknown as Batch, shaders, view };
  }

  /** The views that have their passes, first the one in use. */
  get views() {
    const views: View[] = [];
    for (const program of [this.active?.program, this.next?.result, ...[...this.recent.values()].reverse()])
      if (program?.view !== undefined) views.push(program.view);
    return views;
  }
  /** The one in use, and the one that has been finished since. */
  get latest() {
    return [this.next?.result?.view, this.active?.program.view].filter(view => view !== undefined);
  }

  async compileAsync(key: string, code: Source, view?: View) {
    this.pendingView = undefined;
    if (this.active?.key === key || this.recent.has(key)) return;
    if (this.next?.key === key) return this.next.promise;
    if (this.failure?.key === key) this.failure = undefined;
    // Snapshot the code before yielding. The next gather can reuse
    // every input table while the worker validates these modules.
    const program = this.program(code(), view);
    const build = async () => {
      const fresh = [...program.shaders.values()].filter(shader => !shader.hasModule(this.device));
      const modules = await Promise.all(fresh.map(({ label, code }) => this.prepareShader({ label, code })));
      if (this.next !== job) return;
      for (const [i, shader] of fresh.entries()) shader.useModule(this.device, modules[i]);
      await Promise.all(Object.values(program.batch).map(kernel => kernel.compileAsync(this.device)));
      // An intervening draw, disposal or newer compile request wins.
      if (this.next === job) job.result = program;
    };
    const job: Job<View> = {
      key,
      promise: build().catch(error => {
        if (this.next === job) this.next = undefined;
        this.failure = { key, code, error };
        throw error;
      }),
    };
    this.next = job;
    return job.promise;
  }

  private remember(key:string, program:Program<View>) {
    this.recent.set(key,program);
    if (this.recent.size>3) this.recent.delete(this.recent.keys().next().value!);
  }

  // Only continuous draws can present a raster frame and try again. Keep
  // at most one driver job in flight even if effects change every frame.
  defer(key:string, code:Source, draw?:number, view?:View): "pipeline-compiling" | "pipeline-error" | null {
    if (!this.device.createComputePipelineAsync || this.active?.key === key ||
        this.recent.has(key) || (this.next?.key === key && this.next.result)) return null;
    if (this.failure?.key === key) return "pipeline-error";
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
    this.compileAsync(key,code,view).catch(()=>{}); // The next draw hears of it.
    return "pipeline-compiling";
  }

  /** Makes the shaders for a frame that cannot wait. Returns false if they do not compile. */
  make(key: string, code: Source, view?: View) {
    if (this.active?.key === key || this.recent.has(key) || (this.next?.key === key && this.next.result)) return true;
    if (this.failure?.key === key) return false;
    const program = this.program(code(), view);
    const error = this.errorOf(() => { for (const shader of program.shaders.values()) shader.module(this.device); });
    if (error === null) this.made = { key, program };
    else this.failure = { key, code, error };
    return error === null;
  }

  /** After a failure. `leaveOut` takes something out of the view, asking whether it compiles now, and returns whether it
   * has found what was wrong. If not, the application hears of the failure, once. */
  recover(leaveOut: (errorOf: () => string | null) => boolean) {
    const { failure } = this;
    if (!failure || failure.told) return false;
    const errorIn = ({ label, code }: EffectShader) => this.errorOf(() => new Shader("ThreeRT " + label, code).module(this.device));
    // One of its shaders is enough to ask. What is wrong with another one shows when the view is made again.
    const failed = failure.code().find(effect => errorIn(effect) !== null)?.label;
    if (failed !== undefined && leaveOut(() => errorIn(failure.code().find(({ label }) => label === failed)!))) return true;
    failure.told = true;
    console.error("ThreeRT: a view does not compile. It is drawn without rays.", failure.error);
    return false;
  }

  use(key: string, code: Source, view?: View): {source: PipelineSource; batch: Batch; switched: boolean} {
    if (this.active?.key === key) return {source:"cache",batch:this.active.program.batch,switched:false};
    const cached = this.recent.get(key);
    const ready = this.next?.key === key ? this.next.result : undefined;
    let program = cached ?? ready;
    if (!program) {
      program = this.made?.key === key ? this.made.program : this.program(code(), view);
      for (const kernel of Object.values(program.batch)) kernel.pipeline(this.device);
    }
    this.made = undefined;
    if (this.next?.key === key) this.next = undefined;
    if (cached) this.recent.delete(key);
    if (this.active) this.remember(this.active.key,this.active.program);
    this.active = {key,program};
    return {source:cached ? "cache" : ready ? "compileAsync" : "render",batch:program.batch,switched:true};
  }

  dispose() {
    this.recent.clear();
    this.pendingView = undefined;
    this.failure = undefined;
    this.active = undefined;
    this.next = undefined;
  }
}
