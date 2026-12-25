/// <reference types="@webgpu/types" />
import type { Bindable, Blit, Kernel, Program } from "./shader.ts";

// The passes of a frame. They are recorded again for every frame, each with the resources it reads and writes, and run
// in that order. A pass whose results nobody needs is left out, and a texture that only this graph uses exists from its
// first pass to its last one. What outlives the graph, such as a history, belongs to its owner and is imported.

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
interface Use {
  handle: Handle;
  access: Access;
  /** The version it finds. A write makes the next one. */
  version: number;
  usage: number;
}
interface Pass {
  name: string;
  kind: "compute" | "raster" | "unsafe";
  attachments: { handle: Handle<GPUTexture>; access: Access }[];
  culling: boolean;
  uses: Use[];
  run?: (commands: never) => void;
  kept: boolean;
}

/** Declares what a pass uses. Everything its function touches has to be here. */
export class PassBuilder<C extends Commands> {
  private readonly pass: Pass;
  private readonly recording: number;

  /** @internal */
  constructor(pass: Pass, recording: number) {
    this.pass = pass;
    this.recording = recording;
  }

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
    const fail = (reason: string) => new Error(`Pass "${pass.name}" ${reason} "${handle.name}"`);
    if (handle.recording !== this.recording) throw fail("uses a resource of an earlier recording,");
    const version = handle.versions;
    if (access & Access.read && !version && !handle.imported) throw fail("reads what no pass has written,");
    if (access & Access.write) {
      for (const use of pass.uses) if (use.handle === handle && use.access & Access.write) throw fail("writes twice to");
      handle.versions++;
    }
    pass.uses.push({ handle, access, version, usage });
  }
}

// Textures and groups are released after this many frames without a use.
const staleFrames = 10;

interface Pooled { texture: GPUTexture; order: number; used: number }
interface Bound { resources: Bindable[]; versions: (number | undefined)[]; group: GPUBindGroup; used: number }

export class RenderGraph {
  readonly device: GPUDevice;
  private passes: Pass[] = [];
  private recording = 0;
  private frame = 0;
  private running = false;
  private readonly pool = new Map<string, Pooled[]>();
  private readonly taken = new Map<Handle, { key: string; entry: Pooled }>();
  private created = 0;
  private readonly groups = new Map<Program, Bound[]>();

  constructor(device: GPUDevice) {
    this.device = device;
  }

  /** A frame can have several recordings. */
  beginRecording(frame: number) {
    if (this.running) throw new Error("A recording cannot begin while the graph runs");
    this.passes = [];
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

  /** One dispatch of a kernel, which takes the resources that it names. */
  addDispatch(kernel: Kernel, resources: Resources, x: number, y = 1, z = 1) {
    return this.addKernel(kernel, resources, compute => compute.dispatchWorkgroups(x, y, z));
  }

  addDispatchIndirect(kernel: Kernel, resources: Resources, size: Handle<GPUBuffer>, offset = 0) {
    return this.addKernel(kernel, resources, compute => compute.dispatchWorkgroupsIndirect(size.resource!, offset)).useBuffer(size);
  }

  /** Replaces all of the targets. */
  addBlit(blit: Blit, resources: Resources, ...targets: Handle<GPUTexture>[]) {
    const builder = this.addRasterPass(blit.label), bound = this.use(builder, blit, resources);
    targets.forEach((target, i) => builder.setRenderAttachment(target, i, Access.writeAll));
    return builder.setRenderFunc(({ raster }) => {
      raster.setPipeline(blit.pipeline(this.device));
      raster.setBindGroup(0, this.group(blit, bound()));
      raster.draw(3);
    });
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

  addBufferCopy(from: Handle<GPUBuffer>, offset: number, to: Handle<GPUBuffer>, size: number) {
    this.addUnsafePass(`Copy ${from.name}`).useBuffer(from).useBuffer(to, Access.write)
      .setRenderFunc(({ encoder }) => encoder.copyBufferToBuffer(from.resource!, offset, to.resource!, 0, size));
  }

  endRecordingAndExecute(encoder: GPUCommandEncoder) {
    this.running = true;
    try {
      this.compile();
      for (const pass of this.passes) if (pass.kept) this.execute(pass, encoder);
    } finally {
      // Only after an error is something left here.
      for (const handle of this.taken.keys()) this.release(handle);
      this.running = false;
      this.passes = [];
      this.purge();
    }
  }

  dispose() {
    for (const entries of this.pool.values()) for (const { texture } of entries) texture.destroy();
    this.pool.clear();
    this.groups.clear();
  }

  private add<C extends Commands>(name: string, kind: Pass["kind"]) {
    if (this.running) throw new Error(`Pass "${name}" was added while the graph runs`);
    const pass: Pass = { name, kind, attachments: [], culling: true, uses: [], kept: false };
    this.passes.push(pass);
    return new PassBuilder<C>(pass, this.recording);
  }

  // A write comes before its reads, so one walk from the end finds every pass that something visible depends on.
  private compile() {
    for (let i = this.passes.length - 1; i >= 0; i--) {
      const pass = this.passes[i];
      if (!pass.run) throw new Error(`Pass "${pass.name}" has no function`);
      pass.kept = !pass.culling;
      for (const { handle, access, version } of pass.uses)
        if (access & Access.write && (handle.imported || handle.needed[version + 1])) pass.kept = true;
      if (!pass.kept) continue;
      for (const { handle, access, version, usage } of pass.uses) {
        // A write that keeps the rest of the resource needs the version before it only if its own is needed.
        if (access & Access.read || (!(access & Access.discard) && handle.needed[version + 1])) handle.needed[version] = true;
        handle.usage |= usage;
        handle.first = pass;
        handle.last ??= pass;
      }
    }
  }

  private execute(pass: Pass, encoder: GPUCommandEncoder) {
    for (const { handle } of pass.uses) if (handle.first === pass && !handle.resource) this.acquire(handle);
    if (pass.kind === "compute") {
      const compute = encoder.beginComputePass({ label: pass.name });
      pass.run!({ compute } as never);
      compute.end();
    } else if (pass.kind === "raster") {
      const raster = encoder.beginRenderPass({ label: pass.name, colorAttachments: pass.attachments.map(({ handle, access }) =>
        ({ view: handle.resource!.createView(), loadOp: access & Access.discard ? "clear" : "load", storeOp: "store" })) });
      pass.run!({ raster } as never);
      raster.end();
    } else pass.run!({ encoder } as never);
    for (const { handle } of pass.uses) if (handle.last === pass && this.taken.has(handle)) this.release(handle);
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

  private addKernel(kernel: Kernel, resources: Resources, dispatch: (compute: GPUComputePassEncoder) => void) {
    const builder = this.addComputePass(kernel.label), bound = this.use(builder, kernel, resources);
    return builder.setRenderFunc(({ compute }) => {
      compute.setPipeline(kernel.pipeline(this.device));
      compute.setBindGroup(0, this.group(kernel, bound()));
      dispatch(compute);
    });
  }

  // What the program names, once the pass runs.
  private use<C extends Commands>(builder: PassBuilder<C>, program: Program, resources: Resources) {
    const bound = program.resources(resources);
    program.bindings.forEach(({ access, layout }, i) => {
      const resource = bound[i];
      if (!(resource instanceof Handle)) return;
      if (layout.buffer) builder.useBuffer(resource as Handle<GPUBuffer>, access);
      else builder.useTexture(resource as Handle<GPUTexture>, access);
    });
    return () => bound.map(resource => resource instanceof Handle ? resource.resource! : resource);
  }

  private group(program: Program, resources: Bindable[]) {
    let bound = this.groups.get(program);
    if (!bound) this.groups.set(program, bound = []);
    // An acceleration structure stays the same object when it moves to other memory.
    const versions = resources.map(resource => (resource as { version?: number }).version);
    let entry = bound.find(entry => entry.resources.every((resource, i) => resource === resources[i] && entry.versions[i] === versions[i]));
    if (!entry) bound.push(entry = { resources, versions, group: program.group(this.device, resources), used: 0 });
    entry.used = this.frame;
    return entry.group;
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
