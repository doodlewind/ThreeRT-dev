// Runtime contracts for the parts of Three's WGSL node builder missing from
// its declarations. Keep the renderer stub and the prototype dispatch here.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { failureDetail } from "./three-compat.ts";

// TSL creates proxy nodes with custom properties, swizzles and application-
// defined methods. Only nodes themselves need unrestricted dynamic access.
export type Node = any;
export const T = TSL as unknown as Record<string, Node>;

// r188 caches each UV matrix uniform by its base TextureNode. Match the
// actual uniform so arbitrary callbacks sharing the same value stay local.
export function textureMatrixUniform(owner: Node, textures: Iterable<Node>) {
  for (const base of textures) {
    if (base.constructor === THREE.TextureNode && base.updateType === "none" && T.textureMatrix(base) === owner) return true;
  }
  return false;
}

// Assignment scope is internal to AssignNode in r188. Follow the target
// through accessors before read overrides turn shader inputs into expressions.
export function assignmentScope(target: Node, builder: THREE.NodeBuilder): Node {
  for (;;) {
    if (target.isSplitNode || target.isContextNode) target = target.node;
    else if (target.isMemberNode) target = target.structNode;
    else if (target.isArrayElementNode) target = target.getOutputNode(builder) ?? target.node;
    else if (target.isStackNode) target = target.outputNode;
    else return target;
  }
}

export type Override = (builder: Pick<BuilderContract, "shaderStage">) => Node;
export interface BuildContext {
  overrideNodes?: Map<Node, Override | null>;
}
export interface Flow {
  code: string;
  result: string;
  vars?: string;
}
export interface Uniform {
  type: string;
  node: Node;
  source?: Node;
  index?: number;
}
export type SampledTexture = THREE.Texture & {
  isCubeTexture?: boolean;
  is3DTexture?: boolean;
  isData3DTexture?: boolean;
  isDepthTexture?: boolean;
  isArrayTexture?: boolean;
  isDataArrayTexture?: boolean;
  isCompressedArrayTexture?: boolean;
  isVideoTexture?: boolean;
  isStorageTexture?: boolean;
  isFramebufferTexture?: boolean;
  renderTarget?: THREE.RenderTarget | null;
};

interface BuilderContract extends THREE.NodeBuilder {
  material: THREE.Material & { positionNode?: THREE.Node | null };
  scene: THREE.Scene | null;
  shaderStage: string;
  globalCache: THREE.NodeCache;
  currentFunctionNode: THREE.Node | null;
  codes: { fragment: { code: string }[] };
  context: BuildContext;
  setContext(context: BuildContext): void;
  setShaderStage(stage: string): void;
  getDataFromNode(node: Node, stage: string, cache: THREE.NodeCache | null): unknown;
  getVarFromNode(node: Node): unknown;
  hasWriteUsage(node: Node): boolean;
  addNode(node: Node): void;
  getStructs(stage: string): string;
  getVars(stage: string, global?: boolean): string;
  globalVars: { fragment?: unknown[] };
  declarations: Record<string, Record<string, Node>>;
  registerDeclaration(node: Node): void;
  buildFunctionNode(shaderNode: Node): Node;
  getCodeFromNode(node: Node, type: string): { code: string };
  _functionNodes: Record<string, unknown>;
  generateConst(type: string): string;
  generateTexture(texture: SampledTexture, property: string, uv: string, depth?: string, offset?: string, stage?: string): string;
  generateTextureLevel(texture: SampledTexture, property: string, uv: string, level: string, depth?: string, offset?: string): string;
  generateTextureLod(texture: SampledTexture, property: string, uv: string, depth?: string, offset?: string, level?: string): string;
  generateTextureLoad(texture: SampledTexture, property: string, texel: string, level?: string | null, depth?: string, offset?: string): string;
  generateTextureSize(texture: SampledTexture, property: string, level: string): string;
  generateTextureGather(texture: SampledTexture, ...args: string[]): string;
  generateTextureGrad(texture: SampledTexture, property: string, uv: string, gradients: [string, string], depth?: string, offset?: string, stage?: string): string;
  generateTextureCompare(texture: SampledTexture, property: string, uv: string, compare: string, depth?: string, offset?: string, stage?: string): string;
  generateTextureDimension(texture: SampledTexture, property: string, level: string): string;
  isAvailable(name: string): boolean;
  _getTextureBindingTypes(node: { value: SampledTexture }, stage: string): { textureType: string };
  _getBufferBindingTypes(node: Node, type: string, stage: string): { valueType: string; access: string | null };
  flowStagesNode(node: Node, type: string): Flow;
  getMethod(method: string, output: string): string;
  getDeclarationName(node: Node): string;
  getPropertyName(node: Node, stage: string): string;
  getUniformFromNode(node: Node, type: string, stage: string, name: string | null): Uniform;
  _getLayoutInputs(shader: Node, inputs: Node): unknown;
}

const WGSLBuilder = (
  THREE as unknown as {
    WGSLNodeBuilder: new (object: THREE.Object3D, renderer: ReturnType<typeof builderRenderer>) => BuilderContract;
  }
).WGSLNodeBuilder;
const NodeBuilder: Pick<BuilderContract, "getUniformFromNode"> = Object.getPrototypeOf(WGSLBuilder.prototype);
export const OverrideContext = (
  THREE as unknown as {
    OverrideContextNode: new (overrides: Map<Node, Override>, flowNode: Node, shaderStage?: string) => Node;
  }
).OverrideContextNode;

export class Builder extends WGSLBuilder {
  // Use NodeBuilder's uniform allocation. The WebGPU subclass also creates
  // bind groups, which are owned by ThreeRT for material functions.
  override getUniformFromNode(node: Node, type: string, stage: string, name: string | null = null) {
    return NodeBuilder.getUniformFromNode.call(this, node, type, stage, name);
  }

  /** Whether the device filters textures of 32-bit floats. */
  protected get filtersFloats() {
    return false;
  }
  // (three.js keeps the answer of the first renderer for all of them. The one here is not a renderer.)
  override isAvailable(name: string) {
    return name === "float32Filterable" ? this.filtersFloats : super.isAvailable(name);
  }

  // Three r187 normally emits a separate WGSL function for setLayout().
  // A retry may request inlining when a helper reads hit-local state.
  inlineLayouts = false;
  protected layouts = false;
  override _getLayoutInputs(shader: Node, inputs: Node) {
    // Only the code of the material itself can tell which of its textures is meant.
    if (shader.layout.inputs.some((input: Node) => /texture/i.test(input.type))) return null;
    // Where a parameter hides what a program reads of the shader around it, the function has to be a part of the program.
    if (shader.layout.inputs.some((input: Node) => /^(hit|vert|m)$/.test(input.name))) return null;
    this.layouts = true;
    return this.inlineLayouts ? null : super._getLayoutInputs(shader, inputs);
  }
}

/** What the builder asks of a renderer while it builds a slot (nothing is drawn). */
class RasterInput extends Error {}

export function buildFailure(err: unknown) {
  if (err instanceof RasterInput) return err.message;
  const message = failureDetail(err, 100);
  return `something three.js could not build outside a rasterizer (${message})`;
}

/** `compares`: whether samplers compare depths. */
export const builderRenderer = (hybrid: boolean, compares: boolean) => ({
  ...(hybrid && { coordinateSystem: THREE.WebGPUCoordinateSystem }),
  backend: {
    utils: { getTextureSampleData: () => ({ primarySamples: 1 }) },
    capabilities: { getUniformBufferLimit: () => 65536 },
    compatibilityMode: false,
  },
  debug: { diagnostics: { keywords: false } },
  hasFeature: () => false,
  hasCompatibility: () => compares,
  getRenderTarget: () => null,
  getCanvasTarget() {
    throw new RasterInput("the current viewport texture (screen space)");
  },
  getDrawingBufferSize() {
    throw new RasterInput("an active camera pass or drawing buffer (screen space)");
  },
  getMRT: () => null,
  contextNode: null,
  library: null,
});
