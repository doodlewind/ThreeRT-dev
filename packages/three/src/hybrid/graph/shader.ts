/// <reference types="@webgpu/types" />
import { Access } from "./graph.ts";

// A shader declares each of its resources by name, `@group(0) var depth: texture_depth_2d;`, and code binds them by that
// name. The numbers, the resources of each entry point, their layouts and what a pass reads and writes all follow from
// the text of the shader, so nothing else has to agree with it. A table, `binding_array<sampler, 8>`, takes a list. It
// cannot be in a group with uniform buffers.

export interface Binding {
  readonly name: string;
  readonly group: number;
  readonly number: number;
  readonly access: Access;
  readonly layout: Omit<GPUBindGroupLayoutEntry, "binding" | "visibility"> & { accelerationStructure?: object; count?: number };
  readonly view?: GPUTextureViewDescriptor;
}
/** Textures and buffers bind as a whole. */
export type Bindable = GPUTexture | GPUBuffer | GPUTextureView | GPUSampler | GPUBindingResource | readonly GPUTexture[] | readonly GPUSampler[];

const declaration = /@group\((\d)\)\s+var(?:<([^>]*)>)?\s+(\w+)\s*:\s*([^;]+);/g;
const dimensions: Record<string, GPUTextureViewDimension | undefined> = {
  "2d": undefined, "2d_array": "2d-array", "3d": "3d", cube: "cube", cube_array: "cube-array",
};

function describe(space: string, type: string): Omit<Binding, "name" | "group" | "number"> {
  const { read, write, readWrite } = Access;
  const [, element, count] = /^binding_array<\s*(.+?)\s*,\s*(\d+)\s*>$/.exec(type) ?? [];
  if (element) {
    const { layout, ...one } = describe(space, element);
    return { ...one, layout: { ...layout, count: Number(count) } };
  }
  if (space === "uniform") return { access: read, layout: { buffer: { type: "uniform" } } };
  if (space) return space.includes("read_write") ? { access: readWrite, layout: { buffer: { type: "storage" } } }
    : { access: read, layout: { buffer: { type: "read-only-storage" } } };
  if (type === "acceleration_structure") return { access: read, layout: { accelerationStructure: {} } };
  if (type === "sampler") return { access: read, layout: { sampler: {} } };
  if (type === "sampler_comparison") return { access: read, layout: { sampler: { type: "comparison" } } };
  const depth = /^texture_depth_(\w+)$/.exec(type)?.[1];
  if (depth && depth in dimensions) {
    const viewDimension = dimensions[depth];
    return { access: read, layout: { texture: { sampleType: "depth", ...viewDimension && { viewDimension } } },
      view: { aspect: "depth-only", ...viewDimension && { dimension: viewDimension } } };
  }
  const [, storage, shape, format] = /^texture_(storage_)?(\w+?)<\s*(\w+)/.exec(type) ?? [];
  if (!shape || !(shape in dimensions)) throw new Error(`"${type}" is not a type of a resource here`);
  const viewDimension = dimensions[shape], dimension = viewDimension && { viewDimension };
  return storage ? { access: write, layout: { storageTexture: { format: format as GPUTextureFormat, ...dimension } }, view: dimension && { dimension: viewDimension } }
    : { access: read, layout: { texture: { sampleType: format === "u32" ? "uint" : format === "i32" ? "sint" : "float", ...dimension } }, view: dimension && { dimension: viewDimension } };
}

/** Runs `make` and says at once what is wrong with what it creates, or null. */
export type ErrorOf = (make: () => void) => string | null;
/** For a host that cannot say it. */
export const unchecked: ErrorOf = make => { make(); return null; };

export function tellRefused(error: string) {
  console.error("ThreeRT: rays do without a program that does not compile.\n" + error);
}

/** `filtered`: the resources that are not only loaded, each with the functions that take it. */
interface Reach { calls: Set<string>; resources: Set<string>; filtered: Map<string, Set<string>> }

// Which functions and resources a function names. Its parameters and variables can hide them.
function reach(text: string, functions: ReadonlyMap<string, unknown>, resources: ReadonlyMap<string, unknown>): Reach {
  const found: Reach = { calls: new Set(), resources: new Set(), filtered: new Map() };
  const body = text.indexOf("{"), scopes = [new Set([...text.slice(0, body).matchAll(/(\w+)\s*:/g)].map(match => match[1]))];
  const declared: string[] = [];
  let last = "";
  for (const [token, name] of text.slice(body).matchAll(/[{};]|\b(?:let|const|var)\b(?:\s*<[^>]*>)?\s+(\w+)|\.?\b[A-Za-z_]\w*/g)) {
    if (token === "{") scopes.push(new Set());
    else if (token === "}") scopes.pop();
    // What a variable starts with is still outside of its own scope.
    else if (token === ";") for (const own of declared.splice(0)) scopes.at(-1)!.add(own);
    else if (name) declared.push(name);
    else if (!token.startsWith(".")) {
      if (!scopes.some(scope => scope.has(token))) {
        if (functions.has(token)) found.calls.add(token);
        if (resources.has(token)) {
          found.resources.add(token);
          if (!/^texture(Load|Dimensions|NumLevels|NumLayers)$/.test(last)) {
            const takers = found.filtered.get(token);
            if (takers) takers.add(last);
            else found.filtered.set(token, new Set([last]));
          }
        }
      }
      last = token;
    }
  }
  return found;
}

export class Shader {
  readonly label: string;
  /** With a number for every resource. */
  readonly code: string;
  private readonly bindings = new Map<string, Binding>();
  private readonly functions = new Map<string, string>();
  private readonly reached = new Map<string, Reach>();
  private readonly kernels = new Map<string, Kernel>();
  private readonly blits = new Map<string, Blit>();
  private readonly modules = new WeakMap<GPUDevice, GPUShaderModule>();

  constructor(label: string, source: string) {
    this.label = label;
    const numbers: number[] = [];
    const code = source.replace(declaration, (_, group: string, space: string | undefined, name: string, type: string) => {
      if (this.bindings.has(name)) throw new Error(`"${label}" declares "${name}" twice`);
      const number = numbers[Number(group)] ??= 0;
      numbers[Number(group)]++;
      this.bindings.set(name, { name, group: Number(group), number, ...describe(space ?? "", type.trim()) });
      return `@group(${group}) @binding(${number}) var${space ? `<${space}>` : ""} ${name}: ${type};`;
    });
    this.code = Array.from(this.bindings.values()).some(({ layout }) => layout.count) ? "enable wgpu_binding_array;" + code : code;
    const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
    for (const match of text.matchAll(/\bfn\s+(\w+)\s*\(/g)) {
      let at = text.indexOf("{", match.index), depth = 0;
      const brace = /[{}]/g;
      brace.lastIndex = at;
      for (let next = brace.exec(text); next; next = brace.exec(text)) {
        depth += next[0] === "{" ? 1 : -1;
        at = next.index;
        if (!depth) break;
      }
      this.functions.set(match[1], text.slice(match.index, at + 1));
    }
  }

  module(device: GPUDevice) {
    let module = this.modules.get(device);
    if (!module) this.modules.set(device, module = device.createShaderModule(this));
    return module;
  }

  hasModule(device: GPUDevice) { return this.modules.has(device); }

  /** A module that was made elsewhere from this label and code. */
  useModule(device: GPUDevice, module: GPUShaderModule) {
    this.modules.set(device, module);
  }

  kernel(entryPoint: string, label = this.label) {
    let kernel = this.kernels.get(entryPoint);
    if (!kernel) this.kernels.set(entryPoint, kernel = new Kernel(this, entryPoint, label, this.resources(entryPoint)));
    return kernel;
  }

  /** Draws `fragments` over whole targets of these formats. `corners` places the three corners of a triangle. */
  blit(corners: string, fragments: string, formats: readonly GPUTextureFormat[], label = this.label) {
    const key = [corners, fragments, ...formats].join();
    let blit = this.blits.get(key);
    if (!blit) this.blits.set(key, blit = new Blit(this, corners, fragments, formats, label, this.resources(fragments)));
    return blit;
  }

  private reach(name: string) {
    let found = this.reached.get(name);
    if (!found) this.reached.set(name, found = reach(this.functions.get(name)!, this.functions, this.bindings));
    return found;
  }

  /** A function and all those that it calls. */
  private called(name: string) {
    const seen = new Set([name]);
    for (const one of seen) for (const call of this.reach(one).calls) seen.add(call);
    return seen;
  }

  /** Whether what takes a texture may sample it. One of the shader's own functions can do nothing but load. */
  private samples(name: string) {
    return !this.functions.has(name) || [...this.called(name)].some(one => /\btexture(Sample|Gather)/.test(this.functions.get(one)!));
  }

  private resources(entryPoint: string) {
    if (!this.functions.has(entryPoint)) throw new Error(`"${this.label}" has no entry point "${entryPoint}"`);
    const used = new Set<string>(), filtered = new Set<string>();
    for (const name of this.called(entryPoint)) {
      const found = this.reach(name);
      for (const resource of found.resources) used.add(resource);
      for (const [resource, takers] of found.filtered) for (const taker of takers) if (this.samples(taker)) filtered.add(resource);
    }
    return [...this.bindings.values()].filter(({ name }) => used.has(name)).map(binding => {
      const { texture } = binding.layout;
      return texture?.sampleType === "float" && !filtered.has(binding.name)
        ? { ...binding, layout: { ...binding.layout, texture: { ...texture, sampleType: "unfilterable-float" as const } } } : binding;
    });
  }
}

function bindingResource({ layout, view }: Binding, bound: Bindable): GPUBindingResource {
  const one = (resource: Bindable) => (layout.texture || layout.storageTexture) && "createView" in resource ? resource.createView(view) : resource as GPUBindingResource;
  // (The runtime takes a list, which WebGPU does not have.)
  if (Array.isArray(bound)) return bound.map(one) as unknown as GPUBindingResource;
  return layout.buffer && !("buffer" in bound) ? { buffer: bound as GPUBuffer } : one(bound);
}

/** What a pass runs, with exactly the resources that its entry point uses. */
export abstract class Program<P extends GPUPipelineBase = GPUPipelineBase> {
  readonly label: string;
  readonly bindings: readonly Binding[];
  protected readonly shader: Shader;
  protected readonly entryPoint: string;
  protected abstract get stage(): GPUShaderStageFlags;
  private readonly layouts = new WeakMap<GPUDevice, GPUBindGroupLayout[]>();
  private readonly pipelines = new WeakMap<GPUDevice, P>();
  private readonly pending = new WeakMap<GPUDevice, Promise<void>>();

  /** @internal */
  constructor(shader: Shader, entryPoint: string, label: string, bindings: readonly Binding[]) {
    this.shader = shader;
    this.entryPoint = entryPoint;
    this.label = label;
    this.bindings = bindings;
  }

  pipeline(device: GPUDevice) {
    let pipeline = this.pipelines.get(device);
    if (!pipeline) this.pipelines.set(device, pipeline = this.create(device));
    return pipeline;
  }

  /** A pass that cannot wait makes the pipeline at once. The one from here then comes too late and is left out. */
  compileAsync(device: GPUDevice) {
    if (this.pipelines.has(device)) return Promise.resolve();
    let pending = this.pending.get(device);
    if (!pending) {
      pending = this.createAsync(device).then(pipeline => {
        if (!this.pipelines.has(device)) this.pipelines.set(device, pipeline);
      }).finally(() => this.pending.delete(device));
      this.pending.set(device, pending);
    }
    return pending;
  }

  /** Its own ones of a table of named resources, in the order of the bindings. */
  resources<R>(table: Readonly<Record<string, R | undefined>>, found: R[] = []) {
    found.length = 0;
    for (const { name } of this.bindings) {
      const resource = table[name];
      if (!resource) throw new Error(`"${this.label}" has no resource for "${name}"`);
      found.push(resource);
    }
    return found;
  }

  /** The resources in the order of the bindings. */
  groups(device: GPUDevice, resources: readonly Bindable[]) {
    return this.groupLayouts(device).map((layout, group) => device.createBindGroup({ label: this.label, layout, entries: this.bindings.flatMap((binding, i) =>
      binding.group === group ? [{ binding: binding.number, resource: bindingResource(binding, resources[i]) }] : []) }));
  }

  /** For a program with a single one. */
  group(device: GPUDevice, resources: readonly Bindable[]) { return this.groups(device, resources)[0]; }

  protected abstract create(device: GPUDevice): P;
  protected abstract createAsync(device: GPUDevice): Promise<P>;

  // Said in full, because all resources that a pass declares are bound, whatever the compiler of the shader leaves out.
  private groupLayouts(device: GPUDevice) {
    let layouts = this.layouts.get(device);
    if (!layouts) this.layouts.set(device, layouts = Array.from({ length: 1 + Math.max(0, ...this.bindings.map(({ group }) => group)) }, (_, group) =>
      device.createBindGroupLayout({ label: this.label, entries: this.bindings.flatMap(binding =>
        binding.group === group ? [{ binding: binding.number, visibility: this.stage, ...binding.layout }] : []) })));
    return layouts;
  }

  protected pipelineLayout(device: GPUDevice) {
    return device.createPipelineLayout({ label: this.label, bindGroupLayouts: this.groupLayouts(device) });
  }
}

export class Kernel extends Program<GPUComputePipeline> {
  protected get stage() { return GPUShaderStage.COMPUTE; }

  /** At once, without a graph. */
  dispatch(device: GPUDevice, resources: Readonly<Record<string, Bindable | undefined>>, x: number, y = 1) {
    const encoder = device.createCommandEncoder(), compute = encoder.beginComputePass({ label: this.label });
    compute.setPipeline(this.pipeline(device));
    compute.setBindGroup(0, this.group(device, this.resources(resources)));
    compute.dispatchWorkgroups(x, y);
    compute.end();
    device.queue.submit([encoder.finish()]);
  }

  protected create(device: GPUDevice) { return device.createComputePipeline(this.descriptor(device)); }

  protected async createAsync(device: GPUDevice) {
    return device.createComputePipelineAsync ? device.createComputePipelineAsync(this.descriptor(device)) : this.create(device);
  }

  private descriptor(device: GPUDevice): GPUComputePipelineDescriptor {
    const { label, entryPoint, shader } = this;
    return { label, layout: this.pipelineLayout(device), compute: { module: shader.module(device), entryPoint } };
  }
}

/** One triangle over all of its targets. Only the fragments have resources. */
export class Blit extends Program<GPURenderPipeline> {
  protected get stage() { return GPUShaderStage.FRAGMENT; }
  private readonly corners: string;
  private readonly formats: readonly GPUTextureFormat[];

  /** @internal */
  constructor(shader: Shader, corners: string, fragments: string, formats: readonly GPUTextureFormat[], label: string, bindings: readonly Binding[]) {
    super(shader, fragments, label, bindings);
    this.corners = corners;
    this.formats = formats;
  }

  protected create(device: GPUDevice) { return device.createRenderPipeline(this.descriptor(device)); }

  protected async createAsync(device: GPUDevice) {
    return device.createRenderPipelineAsync ? device.createRenderPipelineAsync(this.descriptor(device)) : this.create(device);
  }

  private descriptor(device: GPUDevice): GPURenderPipelineDescriptor {
    const { label, entryPoint, corners, formats } = this, module = this.shader.module(device);
    return { label, layout: this.pipelineLayout(device), vertex: { module, entryPoint: corners },
      fragment: { module, entryPoint, targets: formats.map(format => ({ format })) } };
  }
}

/** Kernels of a family, each written when it is first needed. The key says everything that its text depends on. */
export class Kernels {
  private readonly kernels = new Map<string, Kernel>();
  private readonly refused = new Set<string>();
  private readonly errorOf: ErrorOf;

  constructor(errorOf: ErrorOf = unchecked) { this.errorOf = errorOf; }

  get(key: string) { return this.kernels.get(key); }

  add(key: string, shader: Shader) {
    const kernel = shader.kernel("main");
    this.kernels.set(key, kernel);
    return kernel;
  }

  use(key: string, shader: () => Shader) { return this.get(key) ?? this.add(key, shader()); }

  /** One that the graph of an application writes, or nothing if it does not compile. */
  make(key: string, shader: () => Shader, device: GPUDevice) {
    const known = this.kernels.get(key);
    if (known || this.refused.has(key)) return known;
    const made = shader(), error = this.errorOf(() => made.module(device));
    if (error === null) return this.add(key, made);
    this.refused.add(key);
    tellRefused(error);
  }

  clear() { this.kernels.clear(); }
}
