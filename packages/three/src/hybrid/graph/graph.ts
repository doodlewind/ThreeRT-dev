/// <reference types="@webgpu/types" />
import type { Bindable, Blit, Kernel, Program } from "./shader.ts";

// The passes of a frame. They are recorded again for every frame, each with the resources it reads and writes, and run
// in that order. A pass whose results nobody needs is left out, and a texture that only this graph uses exists from its
// first pass to its last one. What outlives the graph, such as a history, belongs to its owner and is imported.
//
// Whoever records may send data to the GPU at once: that is there before the first pass. Everything else that a frame has
// the GPU do is a pass.

/** A plain write keeps the rest of the resource. Add `discard` if the pass replaces all of it. */
export const Access = { read: 1, write: 2, readWrite: 3, discard: 4, writeAll: 6 } as const;
export type Access = typeof Access[keyof typeof Access];

export interface TextureDescriptor {
  name: string;
  width: number;
  height: number;
  layers?: number;
  format: GPUTextureFormat;
}
type Resource = GPUTexture | GPUBuffer;
/** What a program can bind, by the names in its shader. The graph follows only the handles. */
export type Resources = Record<string, Handle | Bindable | undefined>;

/** A resource in one recording. Import or create it again in the next. */
export class Handle<R extends Resource = Resource> {
  readonly name: string;
  readonly imported: boolean;
  /** For a texture of the graph, only while its passes run. */
  resource?: R;
  /** The size and format of a texture, known before its passes run. */
  get shape(): Required<Omit<TextureDescriptor, "name">> {
    const texture = this.resource as GPUTexture | undefined, { width, height, format } = texture ?? this.descriptor!;
    return { width, height, format, layers: texture?.depthOrArrayLayers ?? this.descriptor?.layers ?? 1 };
  }
  /** @internal */ readonly recording: number;
  /** @internal */ readonly descriptor?: TextureDescriptor;
  /** @internal Each write makes a version. This many there are. */
  versions = 0;
  /** @internal The versions that a remaining pass reads. */
  readonly needed: boolean[] = [];
  /** @internal */ usage = 0;
  /** @internal */ first?: Pass;
  /** @internal */ last?: Pass;

  /** @internal */
  constructor(name: string, recording: number, resource?: R, descriptor?: TextureDescriptor) {
    this.name = name;
    this.recording = recording;
    this.resource = resource;
    this.imported = !!resource;
    this.descriptor = descriptor;
  }
}

type Commands = { compute: GPUComputePassEncoder } | { raster: GPURenderPassEncoder } | { encoder: GPUCommandEncoder };
type Kind = "compute" | "raster" | "unsafe" | "external";

/** Later recordings use the same passes again, so that a frame leaves few objects behind. */
class Pass {
  name = "";
  kind: Kind = "compute";
  culling = true;
  kept = false;
  run?: (commands: never) => void;
  readonly attachments: { handle: Handle<GPUTexture>; access: Access }[] = [];
  // One entry for each resource it uses.
  readonly handles: Handle[] = [];
  readonly accesses: Access[] = [];
  /** The version it finds. A write makes the next one. */
  readonly versions: number[] = [];
  readonly usages: number[] = [];
  /** Instead of a function, a program with what it binds. */
  kernel?: Kernel;
  blit?: Blit;
  readonly bound: (Handle | Bindable)[] = [];
  /** The workgroups of the kernel, or the buffer that has them at the offset `x`. */
  x = 0;
  y = 1;
  z = 1;
  size?: Handle<GPUBuffer>;

  clear() {
    this.run = this.kernel = this.blit = this.size = undefined;
    this.attachments.length = this.handles.length = this.accesses.length = this.versions.length = this.usages.length = this.bound.length = 0;
  }
}

/** Declares what a pass uses. Everything its function touches has to be here. */
export class PassBuilder<C extends Commands> {
  /** @internal */ readonly pass = new Pass();
  /** @internal */ recording = 0;

  /** For a shader, unless there is another `usage`. */
  useTexture(handle: Handle<GPUTexture>, access: Access = Access.read, usage = (access & Access.read ? GPUTextureUsage.TEXTURE_BINDING : 0) |
      (access & Access.write ? GPUTextureUsage.STORAGE_BINDING : 0)) {
    this.use(handle, access, usage);
    return this;
  }

  /** A target of a raster pass. Without `discard` it starts with what it had. */
  setRenderAttachment(handle: Handle<GPUTexture>, index: number, access: Access = Access.write) {
    if (this.pass.kind !== "raster") throw new Error(`Pass "${this.pass.name}" is not a raster pass`);
    this.use(handle, access, GPUTextureUsage.RENDER_ATTACHMENT);
    this.pass.attachments[index] = { handle, access };
    return this;
  }

  useBuffer(handle: Handle<GPUBuffer>, access: Access = Access.read) {
    this.use(handle, access, 0);
    return this;
  }

  /** For a pass with an effect that the graph cannot see. */
  allowPassCulling(value: boolean) {
    this.pass.culling = value;
    return this;
  }

  setRenderFunc(run: (commands: C) => void) {
    this.pass.run = run;
    return this;
  }

  private use(handle: Handle, access: Access, usage: number) {
    const { pass } = this;
    if (handle.recording !== this.recording) throw this.error("uses a resource of an earlier recording,", handle);
    const version = handle.versions;
    if (access & Access.read && !version && !handle.imported) throw this.error("reads what no pass has written,", handle);
    if (access & Access.write) {
      for (let i = 0; i < pass.handles.length; i++)
        if (pass.handles[i] === handle && pass.accesses[i] & Access.write) throw this.error("writes twice to", handle);
      handle.versions++;
    }
    pass.handles.push(handle);
    pass.accesses.push(access);
    pass.versions.push(version);
    pass.usages.push(usage);
  }

  private error(reason: string, handle: Handle) {
    return new Error(`Pass "${this.pass.name}" ${reason} "${handle.name}"`);
  }
}

// Textures and groups are released after this many frames without a use.
const staleFrames = 10;

interface Pooled { texture: GPUTexture; order: number; used: number }
interface Bound { resources: Bindable[]; versions: (number | undefined)[]; groups: GPUBindGroup[]; used: number }

// Handles have their resources once the pass runs.
const resolved = (resource: Handle | Bindable) => resource instanceof Handle ? resource.resource! : resource;
/** An acceleration structure stays the same object when it moves to other memory. */
const versionOf = (resource: Bindable) => (resource as { version?: number }).version;

function binds(entry: Bound, bound: readonly (Handle | Bindable)[]) {
  for (let i = 0; i < bound.length; i++) {
    const resource = resolved(bound[i]);
    if (resource !== entry.resources[i] || versionOf(resource) !== entry.versions[i]) return false;
  }
  return true;
}

export class RenderGraph {
  readonly device: GPUDevice;
  private readonly builders: PassBuilder<Commands>[] = [];
  /** So many of them belong to this recording. */
  private count = 0;
  private recording = 0;
  private frame = 0;
  private running = false;
  private readonly pool = new Map<string, Pooled[]>();
  private readonly taken = new Map<Handle, { key: string; entry: Pooled }>();
  private created = 0;
  private readonly groups = new Map<Program, Bound[]>();
  /** With the commands that are not submitted yet. */
  private encoder?: GPUCommandEncoder;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  /** A frame can have several recordings. */
  beginRecording(frame: number) {
    if (this.running) throw new Error("A recording cannot begin while the graph runs");
    this.clear();
    this.recording++;
    this.frame = frame;
  }

  import<R extends Resource>(name: string, resource: R) {
    return new Handle(name, this.recording, resource);
  }

  /** A texture for this recording alone. It starts with whatever was in its memory. */
  createTexture(descriptor: TextureDescriptor) {
    return new Handle<GPUTexture>(descriptor.name, this.recording, undefined, descriptor);
  }

  addComputePass(name: string) {
    return this.add<{ compute: GPUComputePassEncoder }>(name, "compute");
  }

  addRasterPass(name: string) {
    return this.add<{ raster: GPURenderPassEncoder }>(name, "raster");
  }

  /** For copies, clears and code with passes of its own. */
  addUnsafePass(name: string) {
    return this.add<{ encoder: GPUCommandEncoder }>(name, "unsafe");
  }

  /** For what submits its commands itself, such as a draw of three.js. Everything before it is submitted by then. The graph
   * does not see what it does, and never leaves it out. */
  addExternalPass(name: string, run: () => void) {
    this.add(name, "external").allowPassCulling(false).setRenderFunc(run);
  }

  /** One dispatch of a kernel, which takes the resources that it names. */
  addDispatch(kernel: Kernel, resources: Resources, x: number, y = 1, z = 1) {
    const builder = this.addKernel(kernel, resources), { pass } = builder;
    pass.x = x;
    pass.y = y;
    pass.z = z;
    return builder;
  }

  addDispatchIndirect(kernel: Kernel, resources: Resources, size: Handle<GPUBuffer>, offset = 0) {
    const builder = this.addKernel(kernel, resources), { pass } = builder;
    pass.size = size;
    pass.x = offset;
    return builder.useBuffer(size);
  }

  /** Replaces all of the targets. */
  addBlit(blit: Blit, resources: Resources, ...targets: Handle<GPUTexture>[]) {
    const builder = this.addRasterPass(blit.label);
    builder.pass.blit = blit;
    this.bind(builder, blit, resources);
    for (let i = 0; i < targets.length; i++) builder.setRenderAttachment(targets[i], i, Access.writeAll);
    return builder;
  }

  addClear(buffer: Handle<GPUBuffer>, offset?: number, size?: number) {
    this.addUnsafePass(`Clear ${buffer.name}`).useBuffer(buffer, Access.write)
      .setRenderFunc(({ encoder }) => encoder.clearBuffer(buffer.resource!, offset, size));
  }

  /** Of the whole texture. */
  addTextureCopy(from: Handle<GPUTexture>, to: Handle<GPUTexture>) {
    this.addUnsafePass(`Copy ${from.name}`)
      .useTexture(from, Access.read, GPUTextureUsage.COPY_SRC).useTexture(to, Access.writeAll, GPUTextureUsage.COPY_DST)
      .setRenderFunc(({ encoder }) => encoder.copyTextureToTexture({ texture: from.resource! }, { texture: to.resource! },
        [to.resource!.width, to.resource!.height, to.resource!.depthOrArrayLayers]));
  }

  addBufferCopy(from: Handle<GPUBuffer>, offset: number, to: Handle<GPUBuffer>, size: number, place = 0) {
    this.addUnsafePass(`Copy ${from.name}`).useBuffer(from).useBuffer(to, Access.write)
      .setRenderFunc(({ encoder }) => encoder.copyBufferToBuffer(from.resource!, offset, to.resource!, place, size));
  }

  endRecordingAndExecute() {
    this.running = true;
    try {
      this.compile();
      for (let i = 0; i < this.count; i++) if (this.builders[i].pass.kept) this.execute(this.builders[i].pass);
      this.submit();
    } finally {
      // Only after an error is something left here.
      this.encoder = undefined;
      for (const handle of this.taken.keys()) this.release(handle);
      this.running = false;
      this.clear();
      this.purge();
    }
  }

  dispose() {
    for (const entries of this.pool.values()) for (const { texture } of entries) texture.destroy();
    this.pool.clear();
    this.groups.clear();
  }

  private add<C extends Commands = Commands>(name: string, kind: Kind) {
    if (this.running) throw new Error(`Pass "${name}" was added while the graph runs`);
    const builder = this.builders[this.count++] ??= new PassBuilder(), { pass } = builder;
    builder.recording = this.recording;
    pass.name = name;
    pass.kind = kind;
    pass.culling = true;
    pass.kept = false;
    return builder as PassBuilder<C>;
  }

  private clear() {
    for (let i = 0; i < this.count; i++) this.builders[i].pass.clear();
    this.count = 0;
  }

  // A write comes before its reads, so one walk from the end finds every pass that something visible depends on.
  private compile() {
    for (let i = this.count - 1; i >= 0; i--) {
      const { pass } = this.builders[i], { handles, accesses, versions } = pass;
      if (!pass.run && !pass.kernel && !pass.blit) throw new Error(`Pass "${pass.name}" has no function`);
      pass.kept = !pass.culling;
      for (let k = 0; k < handles.length; k++)
        if (accesses[k] & Access.write && (handles[k].imported || handles[k].needed[versions[k] + 1])) pass.kept = true;
      if (!pass.kept) continue;
      for (let k = 0; k < handles.length; k++) {
        const handle = handles[k], access = accesses[k], version = versions[k];
        // A write that keeps the rest of the resource needs the version before it only if its own is needed.
        if (access & Access.read || (!(access & Access.discard) && handle.needed[version + 1])) handle.needed[version] = true;
        handle.usage |= pass.usages[k];
        handle.first = pass;
        handle.last ??= pass;
      }
    }
  }

  private submit() {
    const { encoder } = this;
    this.encoder = undefined;
    if (encoder) this.device.queue.submit([encoder.finish()]);
  }

  private execute(pass: Pass) {
    for (const handle of pass.handles) if (handle.first === pass && !handle.resource) this.acquire(handle);
    if (pass.kind === "external") {
      this.submit();
      pass.run!(undefined as never);
    } else this.encode(pass, this.encoder ??= this.device.createCommandEncoder());
    for (const handle of pass.handles) if (handle.last === pass && this.taken.has(handle)) this.release(handle);
  }

  private encode(pass: Pass, encoder: GPUCommandEncoder) {
    const { kernel, blit, size } = pass;
    if (pass.kind === "compute") {
      const compute = encoder.beginComputePass({ label: pass.name });
      if (kernel) {
        compute.setPipeline(kernel.pipeline(this.device));
        this.bindGroups(compute, kernel, pass.bound);
        if (size) compute.dispatchWorkgroupsIndirect(size.resource!, pass.x);
        else compute.dispatchWorkgroups(pass.x, pass.y, pass.z);
      } else pass.run!({ compute } as never);
      compute.end();
    } else if (pass.kind === "raster") {
      const raster = encoder.beginRenderPass({ label: pass.name, colorAttachments: pass.attachments.map(({ handle, access }) =>
        ({ view: handle.resource!.createView(), loadOp: access & Access.discard ? "clear" : "load", storeOp: "store" })) });
      if (blit) {
        raster.setPipeline(blit.pipeline(this.device));
        this.bindGroups(raster, blit, pass.bound);
        raster.draw(3);
      } else pass.run!({ raster } as never);
      raster.end();
    } else pass.run!({ encoder } as never);
  }

  private acquire(handle: Handle) {
    const { width, height, layers = 1, format } = handle.descriptor!, { usage } = handle;
    const key = `${width},${height},${layers},${format},${usage}`;
    let free = this.pool.get(key);
    if (!free) this.pool.set(key, free = []);
    // Always the newest one, so that a frame like the last gets the same textures and keeps its groups.
    let entry = free.reduce<Pooled | undefined>((best, next) => !best || next.order > best.order ? next : best, undefined);
    if (entry) free.splice(free.indexOf(entry), 1);
    else entry = { order: this.created++, used: 0,
      texture: this.device.createTexture({ label: handle.name, size: [width, height, layers], format, usage }) };
    entry.used = this.frame;
    handle.resource = entry.texture;
    this.taken.set(handle, { key, entry });
  }

  private release(handle: Handle) {
    const { key, entry } = this.taken.get(handle)!;
    this.pool.get(key)!.push(entry);
    this.taken.delete(handle);
    handle.resource = undefined;
  }

  private addKernel(kernel: Kernel, resources: Resources) {
    const builder = this.addComputePass(kernel.label);
    builder.pass.kernel = kernel;
    this.bind(builder, kernel, resources);
    return builder;
  }

  private bind<C extends Commands>(builder: PassBuilder<C>, program: Program, resources: Resources) {
    const { bound } = builder.pass;
    program.resources(resources, bound);
    for (let i = 0; i < bound.length; i++) {
      const resource = bound[i], { access, layout } = program.bindings[i];
      if (!(resource instanceof Handle)) continue;
      if (layout.buffer) builder.useBuffer(resource as Handle<GPUBuffer>, access);
      else builder.useTexture(resource as Handle<GPUTexture>, access);
    }
  }

  private bindGroups(commands: GPUComputePassEncoder | GPURenderPassEncoder, program: Program, bound: readonly (Handle | Bindable)[]) {
    const groups = this.groupsOf(program, bound);
    for (let i = 0; i < groups.length; i++) commands.setBindGroup(i, groups[i]);
  }

  private groupsOf(program: Program, bound: readonly (Handle | Bindable)[]) {
    let entries = this.groups.get(program);
    if (!entries) this.groups.set(program, entries = []);
    for (const entry of entries) {
      if (!binds(entry, bound)) continue;
      entry.used = this.frame;
      return entry.groups;
    }
    const resources = bound.map(resolved), groups = program.groups(this.device, resources);
    entries.push({ resources, versions: resources.map(versionOf), groups, used: this.frame });
    return groups;
  }

  private purge() {
    const stale = ({ used }: { used: number }) => used + staleFrames < this.frame;
    for (const [key, entries] of this.pool) {
      if (!entries.some(stale)) continue;
      for (const entry of entries) if (stale(entry)) entry.texture.destroy();
      this.pool.set(key, entries.filter(entry => !stale(entry)));
    }
    for (const [program, bound] of this.groups) if (bound.some(stale)) this.groups.set(program, bound.filter(entry => !stale(entry)));
  }
}
