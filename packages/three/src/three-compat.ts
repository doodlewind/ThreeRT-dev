/// <reference types="@webgpu/types" />
// r187 integration points absent from the public types. Keep feature tests
// here so a changed Three implementation can decline an optional operation.
import * as T from "three/webgpu";
import { pmremTexture } from "three/tsl";
import type { JointDenoiser, Upscaler } from "./hybrid/settings/options.ts";

// A shader builder can throw a full source dump or a non-Error value.
export function failureDetail(cause: unknown, limit = 240) {
  const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "unexpected error";
  return detail.replace(/\s+/g, " ").slice(0, limit);
}

// Keep one bounded, single-line cause in reports even if a third-party
// shader builder throws the full source text or a non-Error value.
export function failureMessage(stage: string, cause: unknown): string {
  return stage + ": " + failureDetail(cause);
}

export type Analytic = T.AnalyticLightNode<T.Light>;
export type Registered = new (light: T.Light) => Analytic;

export function registeredLightNode(light: T.Light): Registered | undefined {
  const ctor = (light as T.Light & { _lightNode?: Registered })._lightNode;
  if (
    typeof ctor === "function" &&
    ctor.prototype instanceof T.AnalyticLightNode &&
    ctor.prototype.setup !== T.AnalyticLightNode.prototype.setup
  )
    return ctor;
}

interface RendererFrame {
  time?: number;
  frameId: number;
  updateBeforeMap?: WeakMap<object, { frameId: number }>;
}

function rendererFrame(renderer: T.WebGPURenderer) {
  return (renderer as T.WebGPURenderer & { _nodes?: { nodeFrame?: RendererFrame } })._nodes?.nodeFrame;
}

// r187 schedules PassNode once per frame. Changing MSAA and repainting in
// that frame would bind the old depth view. Expire only this producer.
export function invalidatePassSamples(renderer: T.WebGPURenderer, pass: T.PassNode) {
  const frame = rendererFrame(renderer);
  const cache = frame?.updateBeforeMap;
  if (frame && cache?.get(pass)?.frameId === frame.frameId) cache.delete(pass);
}

export interface NativeWorld {
  beginFrame(): number;
  /** Publish after a successful ray build, including empty and unchanged frames. */
  commitFrame(): void;
  /** Physical instance-buffer offsets can move independently of ray slots. */
  bindSlots(id: number, slots: Int32Array, count: number): boolean;
  /** The same when only these copies of a bound batch have come or gone. False: all have to be bound. */
  rebindSlots(id: number, slots: Int32Array, copies: readonly number[]): boolean;
  /** Before `syncInstanced` with `SYNC_UNWRITTEN`: copies that someone has written to after all, as pairs of the first and
   * the one after the last. */
  written(id: number, copies: readonly number[]): void;
  /** Whether the committed slots are still those of the batch alone. */
  holds(id: number, slots: Int32Array): boolean;
  /** Visit the committed slots as one group. Undefined requests individual submission. */
  retainBatch(id: number, slots: Int32Array, moved: boolean): number | undefined;
  /** One copy of a group visited in this frame is gone. */
  leave(slot: number): void;
  /** The GPU can place the copies of a batch (`SYNC_PLACE`). */
  readonly places: boolean;
  /** How many copies have moved of a batch that the GPU places. Adds where they are and were to `regions`, which begins
   * with the number of balls in it, four numbers each, or gets `~` of that if there was no room for all. `balls` has the
   * one around the shape, or one for each copy. */
  moved(id: number, balls: Float32Array, regions: Float64Array): number;
  /** Where the copies stood when the batch was last synchronized, as matrices. Leaves out those that were not there. */
  poses(id: number, out: Float32Array): boolean;
  /** Has the GPU write how far the copies came since the last frame. `rows` has pairs of a batch and its first row, and
   * `movers` for each slot one more than the row while the copy moves, or zero. */
  writeMotion(movement: GPUBuffer, movers: GPUBuffer | undefined, rows: Uint32Array, length: number): void;
  /** Discard incomplete membership without changing the already built ray scene. */
  discardBindings(): void;
  upsertMesh(
    id: number,
    pos: GPUBuffer,
    posRev: number,
    verts: number,
    idx: GPUBuffer | null,
    idxRev: number,
    idxCount: number,
    idxWidth: number
  ): number;
  removeMesh(id: number): void;
  upsertMaterial(id: number, flags: number, version: number, tableRow: number): number;
  removeMaterial(id: number): void;
  upsertPrimitive(
    id: number,
    objectId: number,
    flags: number,
    layers: number,
    rtMask: number,
    meshId: number,
    matId: number,
    count: number
  ): number;
  removePrimitive(id: number): void;
  syncInstanced(
    primId: number,
    syncFlags: number,
    worldMat: Float64Array,
    localMats: Float32Array,
    localCols: Float32Array | null,
    count: number,
    outWords: Uint32Array
  ): number;
}

// Device time is the sum of actual queue batches. A pair of JS submits
// cannot distinguish GPU work from the time the CPU spends recording it.
export interface ViewTiming {
  /** A nested sample returns null. False means timing is unavailable. */
  begin(): boolean | null;
  end(): void;
  /** null while pending, zero for an incomplete sample, negative on failure. */
  readMs(): number | null;
}

/** What the host made of a request to reconstruct a view. */
export type ReconstructionStatus = { method: Exclude<Upscaler, "auto" | "off"> | JointDenoiser; version?: string | null; reason: string | null; input: [number, number] };

export interface ReconstructionAPI {
  readonly hasOidn: boolean;
  readonly viewTiming?: ViewTiming;
  prepareReconstruction(mode: string, iw: number, ih: number, w: number, h: number): ReconstructionStatus;
  reconstruct(color: GPUTexture, output: GPUTexture, depth: GPUTexture, normals: GPUTexture,
    velocity: GPUTexture | undefined, movement: GPUBuffer | undefined, specular: GPUTexture | undefined,
    camera: Float32Array, reflectionSurface?: GPUTexture, materialAlbedo?: GPUTexture): ReconstructionStatus;
  denoiseHdr(color: GPUTexture, exposure: number): boolean;
}

export const crowdReport = 5 + 4 * 1024;

/** `written` has pairs of the first and the one after the last copy that someone may have written to. Without it that can
 * be anywhere. */
export interface Crowds {
  add(): number;
  remove(crowd: number): void;
  /** Where the copies are, and the ball around the shape: three numbers for its center, and its radius. */
  look(crowd: number, matrices: Float32Array, count: number, ball: Float32Array, written?: Uint32Array): void;
  /** Finds those that there is room for. `eyes` has six numbers for each crowd: where the camera is in its space, and how
   * long its axes are in the world. Leaves a zero in `crowds` for each that has nothing to `take` if nobody has written to its
   * arrays. Returns how many copies will be in. */
  choose(crowds: Uint32Array, eyes: Float64Array, room: number): number;
  /** Brings the arrays of those that are in up to date: their matrices, their colors, and which copy is at each place.
   * `numbers` has the place of each copy, or what `MotionTable` takes for none. At most `most` copies come in. `report` gets
   * the first place of those that are all free, how many copies are in and have come, how many ranges of places and of numbers
   * have changed, and after these five numbers the ranges. It has room for `crowdReport` numbers. */
  take(crowd: number, matrices: Float32Array, near: Float32Array, colors: Float32Array | null, tints: Float32Array | null,
    copies: Uint32Array, numbers: Uint32Array | null, moved: Uint32Array | undefined, tinted: Uint32Array | undefined, most: number,
    report: Uint32Array): void;
}

export interface RayScene extends ReconstructionAPI {
  readonly library: string;
  readonly radianceLibrary: string;
  readonly version: number;
  readonly prepassBundles?: boolean;
  readonly world: NativeWorld;
  begin(): void;
  abort(): void;
  readonly changes: number;
  readonly blasCount: number;
  readonly blasRefits: number;
  readonly blasQualityRebuilds: number;
  profileHybrid?(pass: object): void;
  prepareShader(descriptor: { code: string; label: string }): Promise<GPUShaderModule>;
  /** What is wrong with what `make` creates, or null, without waiting. */
  errorOf(make: () => void): string | null;
  /** The triangles of several meshes, split into chunks that lie apart in space. */
  readonly chunks: {
    add(positions: Float32Array, index: Uint16Array | Uint32Array | null): boolean;
    sort(limit: number): number;
    size(chunk: number): number;
    /** Nine coordinates and an origin, mesh << 20 | triangle, for every triangle of a chunk. */
    take(chunk: number, positions: Float32Array, origins: Uint32Array): boolean;
    end(): void;
  };
  /** Which copies of large instanced meshes rays meet, when a scene has more than there is room for. Those that look largest
   * are in, whole cells of a grid at a time. */
  readonly crowds: Crowds;
  /** Rays can meet the clusters of virtual meshes that the camera draws: on GeForce RTX with a driver that has
   * `VK_NV_cluster_acceleration_structure`. */
  readonly clusters?: {
    /** They are in these buffers, `count` at most. False: not on this device. */
    open(vertices: GPUBuffer, triangles: GPUBuffer, count: number): boolean;
    /** From `first` on there are others than before, with these tables (`Resident`). False: there is no room for them. */
    write(first: number, chunks: Float32Array, errors: Float32Array, errorScale: number): boolean;
    discard(first: number, count: number): void;
    /** After `build`: gives `count` instances, of five numbers each, the clusters that are to be seen from `view`. */
    build(view: Float32Array, instances: Uint32Array, count: number): readonly number[] | undefined;
  };
  /** How many instances can come before the next build. What goes makes room only after it. */
  readonly room: number;
  retain(slot: number): void;
  /** Mark a run of unchanged copies and return the highest slot visited. */
  retainRange(slots: Int32Array, start: number, end: number): number;
  /** An instance can keep to one side for rays that cull. Above the eight bits of its mask, one says so, and the next
   * one that it is the back. */
  add(
    key: number,
    position: GPUBuffer,
    vertices: number,
    positionVersion: number,
    index: GPUBuffer | null,
    indices: number,
    indexSize: number,
    indexVersion: number,
    mask: number,
    world: ArrayLike<number>,
    sections?: Uint32Array,
    deforming?: boolean | "skin"
  ): number;
  addRowMajor(
    key: number,
    position: GPUBuffer,
    vertices: number,
    positionVersion: number,
    index: GPUBuffer | null,
    indices: number,
    indexSize: number,
    indexVersion: number,
    mask: number,
    world3x4: Float32Array,
    offset: number,
    sections?: Uint32Array,
    deforming?: boolean | "skin"
  ): number;
  build(): number;
  destroy(): void;
}

export interface NativeBackend {
  device?: GPUDevice & { createRayScene?(): RayScene };
  get(a: T.BufferAttribute): { buffer: GPUBuffer };
  get(t: T.Texture): { texture: GPUTexture };
}

export function nativeBackend(renderer: T.WebGPURenderer) {
  return renderer.backend as unknown as NativeBackend;
}

interface TextureMaker extends NativeBackend {
  createDefaultTexture(texture: T.Texture): void;
  createTexture(texture: T.Texture, options: { width: number; height: number; depth: number; format: GPUTextureFormat }): void;
}
const filled = new WeakSet<object>();

/** Until a texture is loaded, r188 binds a black texel in its place: a cube for a cube, a 2D texture for everything
 * else. A 3D texture can't be bound with that one, and all that the frame has drawn is lost. Give it a 3D texel. */
export function fillVolumes(renderer: T.WebGPURenderer) {
  const backend = renderer.backend as unknown as TextureMaker;
  if (filled.has(backend)) return;
  filled.add(backend);
  const { createDefaultTexture } = backend, texels = new Map<GPUTextureFormat, T.Texture>();
  backend.createDefaultTexture = function (texture) {
    createDefaultTexture.call(this, texture);
    if (!(texture instanceof T.Data3DTexture)) return;
    const data = this.get(texture), { format } = data.texture;
    let texel = texels.get(format);
    if (!texel) {
      texels.set(format, texel = new T.Data3DTexture());
      this.createTexture(texel, { width: 1, height: 1, depth: 1, format });
    }
    data.texture = this.get(texel).texture;
  };
}

export function geometryManagers(renderer: T.WebGPURenderer) {
  return renderer as unknown as { _geometries?: { attributeCall: WeakMap<T.BufferAttribute,number> }; _attributes: {
    has(a: T.BufferAttribute): boolean;
    get(a: T.BufferAttribute): { version?: number };
    update(a: T.BufferAttribute, type: number): void;
    delete(a: T.BufferAttribute): void;
  } };
}

// Update off-camera casters and storage through Three’s own manager.
export function attributeBuffer(renderer: T.WebGPURenderer, attribute: T.BufferAttribute, type: 1 | 2 | 3) {
  const { _attributes: attributes } = geometryManagers(renderer);
  // The condition of its update, which leaves an object behind even when there is nothing to do.
  if (attributes.get(attribute).version !== attribute.version || attribute.usage === T.DynamicDrawUsage) attributes.update(attribute, type);
  return nativeBackend(renderer).get(attribute).buffer;
}

type Environment = T.Material & { envMap?: T.Texture | null; envNode?: T.Node | null; isMeshStandardMaterial?: boolean };
type TextureInput = T.Node & { isTextureNode?: boolean; uvNode?: T.Node | null; levelNode?: T.Node | null; value: T.Texture };
/** The picture around a material that has one of its own. Three reads a texture node like an `envMap`, and standard
 * materials do so whatever coordinates it has. Any other node has to run at the hit. */
export function environmentTexture(material: T.Material) {
  const { envMap, envNode, isMeshStandardMaterial } = material as Environment, node = envNode as TextureInput | null | undefined;
  if (!node) return envMap;
  if (node.isTextureNode ? isMeshStandardMaterial || !node.uvNode : node.type === "PMREMNode" && !node.uvNode && !node.levelNode) return node.value;
}

const filters = new WeakMap<T.Texture, T.Node>();
/** The copy of an environment that Three makes for its standard materials: a cube with a level for each roughness, shared
 * with the camera. None while the picture is still loading. */
export function prefiltered(map: T.Texture, renderer: T.WebGPURenderer) {
  let node = filters.get(map);
  if (!node) filters.set(map, node = pmremTexture(map) as unknown as T.Node);
  node.updateBefore({ renderer } as unknown as T.NodeFrame);
  const { _texture, _maxLod } = node as T.Node & { _texture?: { value: T.CubeTexture }; _maxLod?: { value: number } };
  return _texture && _maxLod?.value ? { texture: _texture.value, last: _maxLod.value } : undefined;
}

type Target = { textures?: T.Texture[] | null; depthTexture?: T.Texture | null } | null;
type Bound = { access?: string; attribute?: T.BufferAttribute; isStorageBuffer?: boolean; store?: boolean; texture?: T.Texture };
interface Writers {
  beginRender(target: Target): void;
  clear(color: boolean, depth: boolean, stencil: boolean, target?: Target): void;
  compute(nodes: unknown, node: unknown, groups: { bindings: Bound[] }[], ...rest: unknown[]): void;
  copyTextureToTexture(from: T.Texture, to: T.Texture, ...rest: unknown[]): void;
  copyFramebufferToTexture(to: T.Texture, ...rest: unknown[]): void;
}
const written = new WeakMap<object, WeakMap<T.BufferAttribute | T.Texture, number>>();
/**
 * How often a shader or a copy has written a buffer or a texture, which three.js gives no new version for it. This
 * counts from the first time that anything asks.
 */
export function writes(renderer: T.WebGPURenderer, to: T.BufferAttribute | T.Texture) {
  const backend = renderer.backend as unknown as Writers;
  let counts = written.get(backend);
  if (!counts) {
    const calls = counts = new WeakMap(), { beginRender, clear, compute, copyTextureToTexture, copyFramebufferToTexture } = backend;
    const count = (what?: T.BufferAttribute | T.Texture | null) => { if (what) calls.set(what, (calls.get(what) ?? 0) + 1); };
    const all = (target?: Target) => { target?.textures?.forEach(count); count(target?.depthTexture); };
    Object.assign(backend, {
      beginRender(target) { all(target); beginRender.call(this, target); },
      clear(color, depth, stencil, target) { all(target); clear.call(this, color, depth, stencil, target); },
      compute(nodes, node, groups, ...rest) {
        for (const { bindings } of groups) for (const bound of bindings) {
          if (bound.access !== "readOnly") count(bound.isStorageBuffer ? bound.attribute : bound.store ? bound.texture : null);
        }
        compute.call(this, nodes, node, groups, ...rest);
      },
      copyTextureToTexture(from, to, ...rest) { count(to); copyTextureToTexture.call(this, from, to, ...rest); },
      copyFramebufferToTexture(to, ...rest) { count(to); copyFramebufferToTexture.call(this, to, ...rest); },
    } satisfies Writers);
    written.set(backend, counts);
  }
  return counts.get(to) ?? 0;
}

export function rendererTime(renderer: T.WebGPURenderer) {
  const frame = rendererFrame(renderer);
  return frame?.time ?? performance.now() / 1000;
}

export type Draw = NonNullable<ReturnType<T.WebGPURenderer["getRenderObjectFunction"]>>;
export type Context = T.WebGPURenderer["contextNode"];
export type Builder = {
  context: LightingHooks;
  renderer: T.WebGPURenderer;
  material: T.Material;
  object: T.Object3D;
  scene: T.Scene;
  camera: T.Camera;
};
export type LightingHooks = {
  shadow?: T.Node;
  shadowLight?: T.Light;
  ao?: T.Node<"float">;
  /** Set while a material with any occlusion computes its light. */
  ambientOcclusion?: T.Node<"float">;
  indirectDiffuse?: T.Node<"vec4">;
  indirectSpecular?: T.Node<"vec4">;
  /** What a surface that is too rough to have rays reflects. `environment` is what it would, if nothing stood in front. */
  softRadiance?(builder: Builder, environment: T.Node<"vec3">): T.Node<"vec3">;
  /** Of the material being built, with the environment and the light map it brings along. */
  lightingModel?: T.LightingModel;
  materialLightings?: T.Node[];
  /** What builds in place of a node, or null for a node that stays as it is. */
  overrideNodes?: Map<T.Node, ((b: Builder) => T.Node) | null>;
  getTextureBias?: GetTextureBias;
  getOutput?(input: T.Node<"vec4">, builder: Builder): T.Node<"vec4">;
};

/** Levels of detail to add to a sample whose level follows from the picture. */
export type GetTextureBias = (node: T.TextureNode, builder: TextureBuilder) => T.Node<"float"> | null;
export type TextureBuilder = Pick<Builder, "context"> & {
  material: T.Material | null;
  shaderStage: string | null;
  isUnfilterable(texture: T.Texture): boolean;
  getNodeProperties(node: T.Node): Record<string, T.Node | null | undefined>;
};
let biased = false;

/** WebGPU samplers have no LOD bias, and r188 has no hook for one: `getTextureGradient` leaves out every texture with
 * coordinates of its own. Let a context add a bias to the samples of a material. Without the hook nothing changes. */
export function allowTextureBias() {
  if (biased) return;
  biased = true;
  const { prototype } = T.TextureNode, { setup } = prototype;
  prototype.setup = function (this: T.TextureNode, builder: T.NodeBuilder) {
    const result = setup.call(this, builder);
    const b = builder as unknown as TextureBuilder;
    const bias = b.context.getTextureBias?.(this, b);
    if (!bias) return result;
    const sample = b.getNodeProperties(this);
    if (sample.levelNode || sample.compareNode || sample.compareStepNode || sample.gatherNode) return result;
    // Three takes the bias before the gradients, and has no function with both.
    if (sample.gradNodeX && !sample.biasNode) {
      for (const axis of ["gradNodeX", "gradNodeY"]) sample[axis] = (sample[axis] as T.Node<"vec2">).mul(bias.exp2());
    } else sample.biasNode = sample.biasNode ? bias.add(sample.biasNode as T.Node<"float">) : bias;
    return result;
  };
}

// ContextNode.getFlowContextData is part of r188, missing in its declarations.
export function flow(node: Context) {
  return (node as Context & { getFlowContextData(): LightingHooks }).getFlowContextData();
}

export type ShadowGraphs = {
  colorNode: T.Node | null;
  depthNode: T.Node | null;
  positionNode: T.Node | null;
};
type ShadowRenderer = T.WebGPURenderer & { _getShadowNodes?(source: T.Material): ShadowGraphs };

export function mapShadowGraphs(
  renderer: ShadowRenderer,
  map: (source: T.Material, base: ShadowGraphs) => ShadowGraphs
) {
  const original = renderer._getShadowNodes;
  if (!original) return () => {};
  const own = Object.hasOwn(renderer, "_getShadowNodes");
  function graphs(this: ShadowRenderer, source: T.Material) {
    return map(source, original!.call(this, source));
  }
  renderer._getShadowNodes = graphs;
  return () => {
    if (renderer._getShadowNodes !== graphs) return;
    if (own) renderer._getShadowNodes = original;
    else Reflect.deleteProperty(renderer, "_getShadowNodes");
  };
}

/** Whether a draw does without the shadow map that its material could read. */
export type SkipsMap = (light: T.Light, frame: T.NodeFrame) => boolean;
/** Of every pass in use. */
export const mapSkips = new Set<SkipsMap>();
const skippable = new WeakSet<T.Node>();

/** Leave a light's shadow map alone for the draws that skip it. A node that returns false from updateBefore is asked
 * again by the next draw, so that the first one which needs the map renders it. */
export function skippableMap(node: T.Node) {
  if (skippable.has(node)) return;
  skippable.add(node);
  const shadow = node as T.Node & { light: T.Light };
  const update = shadow.updateBefore;
  shadow.updateBefore = function (frame) {
    for (const skips of mapSkips) if (skips(shadow.light, frame)) return false;
    return update.call(this, frame);
  };
}

interface Compiler extends T.WebGPURenderer {
  _getPrecompilationState?(): object;
  _beginPreCompile?(state: object): void;
  _finishPreCompile?(): void;
}

type RenderList = { bundles: unknown[]; unshift(...item: unknown[]): void };

/** A pipeline that lists the objects as Three does for a view in which each draw is asked for, and has its own draws for
 * shadow maps. `enableBatching` is one. */
export interface ListingPipeline extends T.StandardDrawingPipeline {
  readonly listsObjects: true;
  /** The scene may have changed. */
  renew(): void;
}

export const listingPipeline = (pipeline?: T.StandardDrawingPipeline): pipeline is ListingPipeline =>
  (pipeline as ListingPipeline | undefined)?.listsObjects === true;

/** Three's own pipeline, which can draw something of ours before all else. */
export class LeadingDraw extends T.StandardDrawingPipeline {
  protected lead?: T.Mesh;
  private list?: RenderList;
  /** The last list had it. */
  led = false;

  /** In the next list. Three replays the bundles of a list before its draws and tells nobody what is in them, so a list
   * with bundles goes without. */
  protected begins(lead?: T.Mesh) {
    this.lead = lead;
    this.list = undefined;
    this.led = false;
  }

  override beginRenderList(list: unknown) {
    super.beginRenderList(list);
    this.list ??= list as RenderList;
  }

  override finishRenderList(list: unknown) {
    const { lead } = this;
    if (lead && list === this.list) {
      this.lead = undefined;
      this.led = !this.list!.bundles.length;
      if (this.led) this.list!.unshift(lead, lead.geometry, lead.material, -Infinity, 0, null, null);
    }
    super.finishRenderList(list);
  }
}

/** Leaves nothing out, wherever it is. */
class EveryDraw extends LeadingDraw {
  start(lead?: T.Mesh) { this.begins(lead); }
  override isCulled() { return false; }
}

/** Puts something in place and gives back what takes it away again. */
export type Enter = () => () => void;
const enters = new WeakMap<object, Enter>();
const compilers = new WeakMap<T.WebGPURenderer, EveryDraw>();

/** Whether `compileDraws` can stand in for the renderer's own compile. */
export function compilesDraws(renderer: T.WebGPURenderer) {
  const { _getPrecompilationState, _beginPreCompile, _finishPreCompile } = renderer as Compiler;
  return !!_getPrecompilationState && !!_beginPreCompile && !!_finishPreCompile && !!T.StandardDrawingPipeline;
}

/** Has Three make everything that `draw` needs for its objects, those outside the picture included. r188 collects the
 * draws before `compile` returns. It then prepares one after the other between the frames, each with the target, the
 * outputs and the context that it was collected with. `enter` is for whatever else a shader is built from, and `lead` is
 * drawn before the objects. */
export function compileDraws(renderer: T.WebGPURenderer, compile: () => Promise<void>, draw: Draw, enter: Enter, lead?: T.Mesh) {
  const r = renderer as Compiler;
  let every = compilers.get(renderer);
  if (!every) {
    compilers.set(renderer, every = new EveryDraw());
    const { _beginPreCompile: begin, _finishPreCompile: finish } = r, leave: ((() => void) | undefined)[] = [];
    r._beginPreCompile = function (state) {
      begin!.call(this, state);
      leave.push(enters.get(state)?.());
    };
    r._finishPreCompile = function () {
      leave.pop()?.();
      finish!.call(this);
    };
  }
  const { drawingPipeline, renderObject, _getPrecompilationState: stateOf } = r;
  const own = Object.hasOwn(r, "renderObject"), ownState = Object.hasOwn(r, "_getPrecompilationState");
  let inside = false;
  // The compile calls this one for every object, whatever function has been set for the frames.
  r.renderObject = function (...args: Parameters<Draw>) {
    if (inside) return renderObject.apply(this, args);
    inside = true;
    try {
      draw(...args);
    } finally {
      inside = false;
    }
  };
  r._getPrecompilationState = function () {
    const state = stateOf!.call(this);
    enters.set(state, enter);
    return state;
  };
  try {
    renderer.drawingPipeline = every;
    every.start(lead);
    return compile();
  } finally {
    renderer.drawingPipeline = drawingPipeline;
    if (own) r.renderObject = renderObject;
    else Reflect.deleteProperty(r, "renderObject");
    if (ownState) r._getPrecompilationState = stateOf;
    else Reflect.deleteProperty(r, "_getPrecompilationState");
  }
}

/** What the shader of every draw in a render depends on, as in RenderObject.getDynamicCacheKey(). */
export function programKey(renderer: T.WebGPURenderer, scene: T.Scene, lights: unknown) {
  const { _nodes, contextNode } = renderer as T.WebGPURenderer & { _nodes?: { getCacheKey?(scene: T.Scene, lights: unknown): number } };
  return [_nodes?.getCacheKey?.(scene, lights), contextNode.id, contextNode.version, renderer.getMRT()?.id].join();
}
