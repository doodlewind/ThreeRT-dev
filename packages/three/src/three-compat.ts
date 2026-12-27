/// <reference types="@webgpu/types" />
// r187 integration points absent from the public types. Keep feature tests
// here so a changed Three implementation can decline an optional operation.
import * as T from "three/webgpu";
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
  /** Older hosts take f32 parents and cannot preserve the precision of Matrix4.elements. */
  readonly parentMatrixBytes?: number;
  beginFrame(): number;
  /** Publish after a successful ray build, including empty and unchanged frames. */
  commitFrame?(): void;
  /** Physical instance-buffer offsets can move independently of ray slots. */
  bindSlots?(id: number, slots: Int32Array, count: number): boolean;
  /** Visit the committed slots as one group. Undefined requests individual submission. */
  retainBatch?(id: number, slots: Int32Array, count: number, moved: boolean): number | undefined;
  /** Discard incomplete membership without changing the already built ray scene. */
  discardBindings?(): void;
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

export interface RayScene extends ReconstructionAPI {
  readonly library: string;
  readonly radianceLibrary: string;
  readonly version: number;
  readonly prepassBundles?: boolean;
  readonly world?: NativeWorld;
  begin(): void;
  abort?(): void;
  readonly changes: number;
  readonly blasCount?: number;
  readonly blasRefits?: number;
  readonly blasQualityRebuilds?: number;
  readonly tlasRefit?: boolean;
  readonly supportsSections?: boolean;
  /** An instance can keep to one side for rays that cull. Above the eight bits of its mask, one says so, and the next
   * one that it is the back. */
  readonly supportsSides?: boolean;
  profileHybrid?(pass: object): void;
  prepareShader?(descriptor: { code: string; label: string }): Promise<GPUShaderModule>;
  /** What is wrong with what `make` creates, or null, without waiting. */
  errorOf?(make: () => void): string | null;
  /** The triangles of several meshes, split into chunks that lie apart in space. */
  readonly chunks?: {
    add(positions: Float32Array, index: Uint16Array | Uint32Array | null): boolean;
    sort(limit: number): number;
    size(chunk: number): number;
    /** Nine coordinates and an origin, mesh << 20 | triangle, for every triangle of a chunk. */
    take(chunk: number, positions: Float32Array, origins: Uint32Array): boolean;
    end(): void;
  };
  retain?(slot: number): void;
  /** Mark a run of unchanged copies and return the highest slot visited. */
  retainRange?(slots: Int32Array, start: number, end: number): number;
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
    deforming?: boolean
  ): number;
  addRowMajor?(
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
    deforming?: boolean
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

// Use the render object's own builder cache, as in r187 getShaderAsync.
// Only the current render context has the exact MRT, camera and light list.
// Do not submit a synthetic draw, update uniforms or run render callbacks.
export function prepareNodeState(
  renderer: T.WebGPURenderer,
  mesh: T.Mesh,
  material: T.Material,
  scene: T.Scene,
  camera: T.Camera,
  lights: unknown,
  pass: string
) {
  const { _objects, _currentRenderContext: context, _currentRenderBundle, _currentSourceMaterial } = renderer as unknown as {
    _objects?: { get(...args: unknown[]): { getNodeBuilderState?(): unknown } };
    _currentRenderContext?: { clippingContext?: object };
    _currentRenderBundle?: object;
    _currentSourceMaterial?: T.Material;
  };
  if (!context?.clippingContext || typeof _objects?.get !== "function" || _currentRenderBundle || _currentSourceMaterial)
    return false;
  const draw = _objects.get(mesh, material, scene, camera, lights, context, context.clippingContext, pass);
  return typeof draw?.getNodeBuilderState === "function" && !!draw.getNodeBuilderState();
}
