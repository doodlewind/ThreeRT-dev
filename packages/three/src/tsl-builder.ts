// Compile a graph against the resources of one material, vertex or particle
// function. Keep resource allocation and rollback in the same builder.
import * as THREE from "three/webgpu";
import type { HybridAttribute, NodeMaterialContext, StorageInput, VertexResource } from "./types.ts";
import {
  Builder,
  OverrideContext,
  builderRenderer,
  assignmentScope,
  textureMatrixUniform,
  T,
  type BuildContext,
  type Flow,
  type Node,
  type SampledTexture,
  type Uniform,
} from "./tsl-compat.ts";
import {
  Overrides,
  NestedOverrides,
  ColorCheck,
  SurfaceOutputs,
  UniformRead,
  isUniformElement,
} from "./tsl-overrides.ts";
import {
  ATTRIBUTES,
  VERTEX_ATTRIBUTES,
  FLOATS,
  PART,
  expression,
  fromFloats,
  normalViewMatrix,
  vertexNormal,
  positionInputs,
  screenInputs,
  type Carried,
  type Row,
} from "./tsl-inputs.ts";
import { ofEachObject, type Param } from "./tsl-bindings.ts";
import { StorageRead, isStorageElement, isStorageMember, storageValue } from "./tsl-buffers.ts";
import { TAKEN } from "./tsl-names.ts";
import { gradientLevel, isFlat, numberedTextures, offsetUV, ownType, readTable, texture3D } from "./tsl-textures.ts";

const onlyOnGPU = (a: Node) => a?.isStorageBufferAttribute === true || a?.isStorageInstancedBufferAttribute === true;

// A surface read needs the binding during visibility and lighting. A
// lighting-only read belongs to direct() or a post-lighting output.
export interface BindingReads {
  fields?: "surface" | "lighting";
  storage?: "surface" | "lighting";
}

export class HitBuilder extends Builder {
  constructor(material: THREE.Material, kind: HitBuilder["kind"], hybrid?: NodeMaterialContext["hybrid"]) {
    // These objects supply input types for Three. The result can be shared across meshes.
    super(new THREE.Mesh(new THREE.BoxGeometry(), material), builderRenderer(!!hybrid, !!hybrid && kind === "hit"));
    this.camera = new THREE.PerspectiveCamera();
    this.scene = new THREE.Scene();
    this.setShaderStage("fragment");
    this.kind = kind;
    this.hybrid = hybrid;
  }

  override setContext(context: BuildContext) {
    const outer = this.context?.overrideNodes;
    if (
      context.overrideNodes?.constructor === Map &&
      (outer instanceof Overrides || outer instanceof NestedOverrides)
    ) {
      const root = outer instanceof Overrides ? outer : outer.root;
      context = { ...context, overrideNodes: new NestedOverrides(context.overrideNodes, root) };
    }
    super.setContext(context);
  }
  /**
   * What is built is evaluated at the hits of rays, not by a rasterizer: what a node reads to say which of two
   * things it is here (`rayTraced` of `@threert/three/nodes`, or a function of an application's own).
   */
  // The hybrid vertex program drives both the camera and ray geometry.
  get isRayTraced() {
    return !(this.hybrid && this.kind === "vertex");
  }
  perObject = false;
  cameraUpdates = false;
  inputs = {
    uv: false,
    tangentFrame: false,
    normal: false,
    restPosition: false,
    restNormal: false,
    instanceIndex: false,
    time: false,
    particleDepth: false,
    litOutput: false,
    viewNormal: false,
    tint: false,
  };
  bindingsUsed?: BindingReads;
  private readsField = false;
  private readsStorage = false;
  readonly attributes: HybridAttribute[] = [];
  readonly storage: StorageInput[] = [];
  /** Where `transformNormalToView` takes a normal of a vertex program. */
  normalSpace?: Node;
  /** What a hybrid vertex program reads of the GPU, each under a name of its own. */
  readonly gpuReads: VertexResource[] = [];
  /** The parameters' array as the function names it: a material function's material's, a vertex or particle function's own. */
  mp = "m.mp";
  /** What is built: a material function (at a hit), a vertex function, or a particle function. */
  readonly kind: "hit" | "vertex" | "particle";
  readonly hybrid?: NodeMaterialContext["hybrid"];
  /**
   * A material function of quads that a particle function places: what it reads of an instance or of the object is
   * carried to the hit by that function, in the particle's four custom floats.
   */
  carries = false;
  /**
   * The functions of a `THREE.Points`, a quad each vertex: a particle function's `positionLocal` is the vertex's
   * row of the data, and a material function's the particle's centre.
   */
  vertices = false;
  translated = false;
  writesVaryings = false;
  private unboundVarying = false;
  // Bind the same texture uniform as WebGPU, including the base of a
  // texture3D(...).sample(...).level(...) chain. A fluid simulation can
  // swap read/write views every tick without invalidating the shader.
  private readonly textureUniforms = new Map<string, Node>();
  readonly fields: Node[] = [];
  // Three resets declarations in flowStagesNode(), but keeps global nodes
  // (notably toVar()) across flows. Each of our slots owns a WGSL block,
  // even when the preceding block was discarded. Only module code and the
  // builder's explicit global lookups for resource bindings can be shared.
  private readonly resources = this.globalCache;
  override getDataFromNode(node: Node, stage = this.shaderStage, cache: THREE.NodeCache | null = null) {
    return super.getDataFromNode(node, stage, node.isCodeNode || cache === this.globalCache ? this.resources : cache);
  }
  // A compute entry has no vertex/fragment interface. Plain varying()
  // is normally inlined by Three. Explicit varyingProperty() requires a
  // genuine writer in the same flow before we can make it a local variable.
  getVaryingFromNode(node: Node) {
    if (node.isPropertyNode && node.varying && !this.currentFunctionNode && this.hasWriteUsage(node)) {
      if (this.kind !== "hit") this.writesVaryings = true;
    } else {
      if (node.isPropertyNode && node.varying) this.unboundVarying = true;
      if (this.currentFunctionNode && this.kind === "hit" && !this.inlineLayouts) this.retryInline = true;
      this.missing(
        `a vertex writer for ${node.isPropertyNode ? "varyingProperty" : "varying"} ${node.name ?? "(unnamed)"}`
      );
    }
    return this.getVarFromNode(node);
  }
  hit: {
    params: Param[];
    slots: number[];
    textures: THREE.Texture[];
    missing: string[];
    approximations: string[];
    samples: number;
    places: boolean;
    colors: boolean;
    carried: Carried[];
    rows: Row[];
    rowsUsed: number[];
    updates: Set<Node>;
  } = {
    params: [],
    slots: [],
    textures: [],
    missing: [],
    approximations: [],
    samples: 0,
    places: false,
    colors: false,
    carried: [],
    rows: [],
    rowsUsed: [],
    updates: new Set(),
  };

  /** Whether three.js writes the reads of textures and buffers itself: a hybrid vertex program has them as resources. */
  private get binds() {
    return this.kind === "vertex" && !!this.hybrid;
  }
  protected override get filtersFloats() {
    return !!this.hybrid?.float32Filterable;
  }

  /** The nodes three.js updates as a frame, a render or an object begins, as the slots built have them. */
  override addNode(node: Node): void {
    super.addNode(node);
    // The camera draws what the program has computed, so nothing of the graph itself runs before the draw.
    if (this.binds && node.updateBeforeType && node.updateBeforeType !== "none")
      this.missing(`a node that renders or computes before the draw (${node.type})`);
    const target = node.isAssignNode ? assignmentScope(node.targetNode, this) : undefined;
    this.colorCheck?.visit(node, target);
    if (target) this.assigned.add(target);
    if (target?.isStorageBufferNode && !this.binds) this.missing("a write to a storage buffer");
    if (this.directInputs) {
      // A TSL assignment target is resolved before overrideNodes replaces
      // the corresponding read with an immutable function parameter.
      if (target) {
        if (
          this.directInputs.has(target) ||
          (!target.isVarNode &&
            !target.isPropertyNode &&
            target.snippet !== "rtResponse.diffuse" &&
            target.snippet !== "rtResponse.specular")
        ) {
          this.missing("a write to a read-only lighting input in direct()");
        }
      } else if (node.isPropertyNode && !node.varying && node.name) {
        this.missing("an unbound lighting property in direct(): " + node.name);
      }
    }
    if (typeof node.updateType !== "string" || node.updateType === "none") return;
    // Three owns render/frame updates of material uniforms. A hit has no
    // NodeFrame of its own. Read the last published value instead of
    // advancing application state before the camera (also during warmup).
    // Three's shared camera and clock accessors use render/frame groups.
    if (
      this.hybrid && this.kind === "hit" && node.isUniformNode &&
      (node.updateType === "render" || node.updateType === "frame") &&
      node.groupNode === T.objectGroup && Object.hasOwn(node, "update")
    ) {
      this.cameraUpdates = true;
      this.approx("camera-updated uniform uses the last published value at a secondary hit");
    } else this.hit.updates.add(node);
  }
  colorCheck?: ColorCheck;
  private readonly assigned = new Set<Node>();
  directInputs?: Set<Node>;
  /** What the builder has taken for the slots built so far: given back when a slot is dropped. */
  keep(): () => void {
    const h = this.hit;
    const kept = {
      inputs: { ...this.inputs },
      bindingsUsed: this.bindingsUsed && { ...this.bindingsUsed },
      attributes: this.attributes.length,
      storage: this.storage.length,
      gpuReads: this.gpuReads.length,
      perObject: this.perObject,
      samples: h.samples,
      colors: h.colors,
      places: h.places,
      approx: h.approximations.length,
      params: h.params.length,
      slots: [...h.slots],
      textures: h.textures.length,
      carried: h.carried.length,
      rows: h.rows.length,
      rowsUsed: [...h.rowsUsed],
      updates: new Set(h.updates),
    };
    return () => {
      this.inputs = kept.inputs;
      this.bindingsUsed = kept.bindingsUsed;
      this.attributes.length = kept.attributes;
      this.storage.length = kept.storage;
      this.gpuReads.length = kept.gpuReads;
      this.perObject = kept.perObject;
      h.samples = kept.samples;
      h.colors = kept.colors;
      h.places = kept.places;
      h.approximations.length = kept.approx;
      h.params.length = kept.params;
      h.slots = kept.slots;
      h.textures.length = kept.textures;
      if (this.fields.length > kept.textures) this.fields.length = kept.textures;
      h.carried.length = kept.carried;
      h.rows.length = kept.rows;
      h.rowsUsed = kept.rowsUsed;
      h.updates = kept.updates;
    };
  }

  /**
   * A value the surface reads of an instance or of the object (`source`: the node that is it), read at the hit from
   * the particle's custom floats; the particle function builds the same node and writes it there.
   */
  carry(source: Node, type: string): string {
    let c = this.hit.carried.find(k => k.source === source);
    if (!c) {
      const size = FLOATS[type];
      const at = this.hit.carried.reduce((n, k) => n + k.size, 0);
      if (size === undefined) {
        this.missing(`a value of type ${type} of each instance or object`);
        return this.generateConst(type);
      }
      if (at + size > 4) {
        this.missing("more than four floats of each instance's and the object's values at a hit");
        return this.generateConst(type);
      }
      c = { source, type, at, size };
      this.hit.carried.push(c);
    }
    return fromFloats(c.type, `hit.custom${c.size === 4 ? "" : "." + "xyzw".slice(c.at, c.at + c.size)}`);
  }
  /** An attribute that is a value of each instance (`source`: its node, or its name in the geometry), read from the particle's rows of data. */
  row(source: Node | string, type: string): string {
    // (Two nodes of one buffer attribute are one place in the rows.)
    const same = (a: Node | string, b: Node | string) =>
      a === b ||
      (typeof a !== "string" &&
        typeof b !== "string" &&
        a.value === b.value &&
        a.bufferStride === b.bufferStride &&
        a.bufferOffset === b.bufferOffset);
    let r = this.hit.rows.find(k => same(k.source, source));
    if (!r) {
      const size = {
        float: 1,
        int: 1,
        uint: 1,
        vec2: 2,
        vec3: 3,
        vec4: 4,
        ivec2: 2,
        ivec3: 3,
        ivec4: 4,
        uvec2: 2,
        uvec3: 3,
        uvec4: 4,
      }[type];
      if (size === undefined) {
        this.missing(`an attribute of type ${type} of each instance`);
        return this.generateConst(type);
      }
      let row = this.hit.rowsUsed.findIndex(used => used + size <= 4);
      if (row < 0) row = this.hit.rowsUsed.push(0) - 1;
      if (row >= 8) {
        this.hit.rowsUsed.length = 8;
        this.missing("more than 8 vec4 of attributes of each instance");
        return this.generateConst(type);
      }
      r = { source, row, at: this.hit.rowsUsed[row]!, size };
      this.hit.rowsUsed[row]! += size;
      this.hit.rows.push(r);
    }
    const read = `pdata(${PART}, ${r.row}u)${r.size === 4 ? "" : "." + "xyzw".slice(r.at, r.at + r.size)}`;
    // (The rows are floats: an attribute of integers is read back as them.)
    const cast =
      type === "int" ? "i32" : type === "uint" ? "u32" : /^[iu]vec/.test(type) ? `vec${type[4]}<${type[0]}32>` : "";
    return cast === "" ? read : `${cast}(${read})`;
  }
  retryInline = false;
  // What three.js writes of a `Fn` with a layout. All other functions are WGSL of the application, as it is.
  private readonly written = new WeakSet<Node>();
  private readonly verbatim = new WeakSet<object>();
  override buildFunctionNode(shaderNode: Node): Node {
    const fn = super.buildFunctionNode(shaderNode);
    this.written.add(fn);
    return fn;
  }
  override getCodeFromNode(node: Node, type: string) {
    const code = super.getCodeFromNode(node, type);
    if (!this.written.has(node)) this.verbatim.add(code);
    return code;
  }

  private readonly blocked = new Map<string, string>();
  private readonly excluded = new Set<{ code: string }>();

  // The functions of all slots meet in one module, with the variables that they share with their callers.
  private readonly declared: Record<string, Node> = Object.fromEntries(TAKEN.map(name => [name, true]));
  override registerDeclaration(node: Node) {
    Object.assign((this.declarations[this.shaderStage] ??= {}), this.declared);
    super.registerDeclaration(node);
    if (node.isNodeCode || node.addressSpace) this.declared[node.name] = node;
  }

  /** What the program declares for the whole module: structs, variables and functions. */
  helpers(): string {
    const functions = this.codes.fragment?.filter(n => !this.excluded.has(n)).map(n => n.code + "\n") ?? [];
    return [this.getStructs("fragment"), this.getVars("fragment", true), functions.join("")].filter(Boolean).join("\n");
  }

  // A dropped slot can leave several includes in the builder. Exclude the
  // offending WGSL helper and its callers, while retaining other slots.
  private computeFlow(code: string) {
    // `own`: whatever such a function calls `hit` or `m` is its own. It cannot see a local of its caller.
    const reason = (text: string, helper: boolean, own = false) => {
      const src = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
      const op = /\b((?:dpdx|dpdy|fwidth)(?:Fine|Coarse)?|textureSample(?:Bias|Compare)?)\s*\(/.exec(src);
      if (op) return "fragment derivatives for " + op[1];
      if ((helper || this.kind !== "hit") && /\bdiscard\b/.test(src))
        return "a fragment-stage discard in a helper or placement function";
      if (
        helper &&
        !own &&
        /\b(?:(?:hit|vert)\.|m\.(?:mp|mt|spill)\b|litOutput\b|rt(?:Surface|Response|LightDirection|LightColor|ArrayElement|Storage)\b)/.test(
          src
        )
      )
        return "function-local shader inputs";
      const unread = helper && this.kind === "hit" && /\btexture_\w+/.exec(src);
      if (unread) return `what a WGSL function reads of its ${unread[0]}`;
      if (this.blocked.size)
        for (const call of src.matchAll(/\b(\w+)\s*\(/g)) {
          const issue = this.blocked.get(call[1]!);
          if (issue) return issue;
        }
    };
    const functions: { code: string }[] = this.codes.fragment ?? [];
    for (const f of functions) f.code = this.bound(this.kind === "hit" ? numberedTextures(f.code) : f.code);
    // Includes normally precede their callers. Iterate to cover forward
    // references in user-supplied WGSL too.
    let changed: boolean;
    do {
      changed = false;
      for (const f of functions) {
        if (this.excluded.has(f)) continue;
        const issue = reason(f.code, true, this.verbatim.has(f));
        if (!issue) continue;
        if (this.layouts && !this.inlineLayouts && this.kind === "hit") this.retryInline = true;
        for (const name of f.code.matchAll(/\bfn\s+(\w+)\s*\(/g)) this.blocked.set(name[1]!, issue);
        this.excluded.add(f);
        changed = true;
      }
    } while (changed);
    const issue = reason(code, false);
    if (issue) this.missing(issue);
  }

  /**
   * Builds `node` as a value of `type` in the function: `inputs` in place of three.js's own inputs, `getAttribute`
   * for the geometry's attributes by name, the nodes of buffer attributes as `attributeBuffer` has them.
   */
  flowAs(node: Node, type: string, inputs: [Node, () => Node][], getAttribute: (name: string) => Node): Flow {
    const build = (value: Node, levels = true): Flow => {
      const restore = this.keep();
      this.globalCache = new THREE.NodeCache();
      // Each slot sets the outer variables of its functions itself, so it needs functions that read these.
      if (this.globalVars.fragment?.length) this._functionNodes = {};
      this.unboundVarying = false;
      // Only the emitted flow determines the scope of a resource. A
      // retry can read different bindings from the rejected expression.
      this.inputs.litOutput = false;
      this.readsField = false;
      this.readsStorage = false;
      const overrides = new Overrides(this, inputs, n => this.attributeBuffer(n));
      const mode = this.hybrid?.surfaceFootprint;
      const checked = mode === "rgb" && value instanceof ColorCheck ? value : undefined;
      if (levels) overrides.uvLocals = new Set();
      if ((mode === true || checked) && !this.carries && this.kind === "hit" && !this.directInputs) {
        overrides.footprint = derivative => {
          if (checked && derivative) checked.footprint = true;
          this.approx("surface derivatives use a projected surface footprint");
        };
        overrides.delta = name => {
          const attr = this.column(name);
          if (!attr) return;
          const width = attr.a.size;
          const type = ["float", "vec2", "vec3", "vec4"][width - 1]!;
          if (attr.a.instanced) return this.same(attr.a);
          const p = this.column("position");
          if (!p || p.a.size !== 3 || p.a.instanced) return;
          const at = (axis: number) =>
            T.expression(
              `rtAttributeDelta(hit,${p.index}u,${attr.index}u,${axis}u)` +
                (width < 4 ? "." + "xyzw".slice(0, width) : ""),
              type
            );
          return [at(0), at(1)];
        };
      }
      if (this.hybrid && this.kind === "hit" && !this.directInputs && (this.carries || mode))
        overrides.pixel = name => this.pixel(name);
      if (this.hybrid && !this.carries && this.kind === "hit") overrides.vertexNormal = () => vertexNormal(this);
      overrides.vertexStage = this.binds;
      if (this.hybrid && this.carries && this.kind === "hit")
        overrides.depth = () => {
          this.approx("soft particle gap uses the next opaque hit along the secondary ray");
          return expression("hit.power", "float", "particleDepth");
        };
      // Three's transformNormalToView consults this context hook. Ray
      // lighting uses world axes, so the camera rotation must not enter
      // a normal and then be dotted with world-space light directions.
      const context =
        this.hybrid && this.kind === "hit"
          ? { getAttribute, modelNormalViewMatrix: normalViewMatrix(this) }
          : { getAttribute, ...(this.normalSpace && { modelNormalViewMatrix: this.normalSpace }) };
      // A variable from outside of all functions is set in the outermost block.
      const block = T.stack();
      block.outputNode = value;
      const result = this.flowStagesNode(new OverrideContext(overrides, T.context(block, context), "fragment"), type);
      const modified = (local: Node) => this.assigned.has(local) || local.isAssign(this);
      if (overrides.uvLocals && [...overrides.uvLocals].some(modified)) {
        restore();
        this.hit.missing = [];
        return build(value, false);
      }
      if ([...overrides.differentialLocals].some(modified)) this.missing("a screen derivative of a modified local");
      return result;
    };
    const { positionNode, vertexNode } = this.material as THREE.NodeMaterial;
    const position = this.hybrid && this.kind === "hit" && (positionNode || vertexNode);
    const back = position && this.keep();
    let flow = build(node);
    if (back && this.unboundVarying) {
      // Retry only consumers of a vertex property. Expressions nonlinear
      // in a vertex attribute need not commute with interpolation.
      back();
      this.hit.missing = [];
      let written = node;
      if (vertexNode) written = withPositionVaryings(new OverrideContext(screenInputs(this), vertexNode), written, "vec4");
      if (positionNode) written = withPositionVaryings(new OverrideContext(positionInputs(this), positionNode), written);
      flow = build(written);
      this.approx("varyingProperty is evaluated at the hit using interpolated vertex inputs");
    }
    if (this.hybrid) {
      flow.code = this.bound(flow.code);
      flow.result = this.bound(flow.result);
      if (node instanceof SurfaceOutputs) node.values = node.values.map(value => this.bound(value));
      this.computeFlow(flow.code + "\n" + (node instanceof SurfaceOutputs ? node.values.join("\n") : flow.result));
    }
    if (this.readsField || this.readsStorage) {
      const scope = this.directInputs || this.inputs.litOutput ? "lighting" : "surface";
      const used = (this.bindingsUsed ??= {});
      if (this.readsField && used.fields !== "surface") used.fields = scope;
      if (this.readsStorage && used.storage !== "surface") used.storage = scope;
    }
    return flow;
  }
  /** What a pixel covers of an attribute that has one value on all of a surface. */
  private same({ size }: HybridAttribute): [Node, Node] {
    const type = ["float", "vec2", "vec3", "vec4"][size - 1]!;
    const zero = T.expression(this.generateConst(type), type);
    return [zero, zero];
  }
  /** What a pixel covers of an attribute, where the hits know that. */
  private pixel(name: string): [Node, Node] | undefined {
    const sides = (of: string): [Node, Node] => [T.expression(`${of}[0]`, "vec2"), T.expression(`${of}[1]`, "vec2")];
    const a = name === "uv" && !this.vertices ? undefined : this.hybrid?.attribute?.(name);
    if (a && (a.instanced || this.vertices)) return this.same(a);
    if (name === "uv") return sides("uvPixel");
    const column = !this.carries && a?.size === 2 && /^uv[1-3]$/.test(name) && this.column(name);
    if (column) return sides(`attributePixel(hit,${column.index}u)`);
  }
  /** Whether the hit is on a mesh with a pose, or with a matrix or a color of each instance or object of a batch. */
  has(trait: "instances" | "pose" | "instanceColor" | "batchColor") {
    return this.kind === "hit" && !this.carries && !!this.hybrid?.mesh?.(trait);
  }
  /** An attribute as the geometry has it, where the triangles that rays meet have another value of it. */
  original(name: "position" | "normal") {
    if (!this.hybrid || this.kind !== "hit" || this.carries) return;
    const { positionNode, vertexNode, displacementMap } = this.material as THREE.MeshStandardNodeMaterial;
    // Vertices moved by a program are in the triangles with the matrix of their instance, and so are their normals.
    const moved = !!(positionNode || vertexNode || displacementMap) && (name === "position" || this.has("instances"));
    if (moved || this.has("pose")) return this.extra(name);
  }
  // Resolve by the actual geometry rather than guessing a vec4 layout.
  // Only the read order and type are shader inputs. Names, data, instance
  // divisors and indices live in the bound attribute table.
  private column(name: string, source?: HybridAttribute["source"], instanced?: boolean) {
    const a = this.hybrid?.attribute?.(name, source, instanced);
    if (!a || a.size < 1 || a.size > 4) return;
    if (a.storage && (this.binds || (a.instanced && this.bindsBuffers))) return { a, index: -1 };
    // (The hits have the attributes of the CPU.)
    if (a.storage instanceof THREE.StorageBufferAttribute || a.storage instanceof THREE.StorageInstancedBufferAttribute) return;
    let index = this.attributes.findIndex(k => k.name === name && k.source === a.source && k.instanced === a.instanced);
    if (index < 0) index = this.attributes.push(a) - 1;
    return { a, index };
  }
  extra(name: string, source?: HybridAttribute["source"], instanced?: boolean): Node | undefined {
    const resolved = this.column(name, source, instanced);
    if (!resolved) return;
    const a = resolved.a;
    let index = resolved.index;
    if (index < 0) return this.stored(a.storage!, a.instanced, name);
    // Vertex and instance attributes have different divisors. Keep each
    // densely packed in its own buffer, including interleaved declarations.
    if (this.kind === "vertex")
      index = this.attributes.slice(0, index).filter(k => !!k.instanced === !!a.instanced).length;
    const load =
      this.kind === "particle"
        ? `partInput(${PART}, ${index}u)`
        : this.carries
          ? `particleAttribute(hit, ${index}u)`
          : this.kind === "vertex"
            ? (a.instanced ? "placement[vert.copy]" : "source[vert.id]") + ".extra[" + index + "u]"
            : "hitAttribute(hit, " + index + "u)";
    return T.expression(
      load + (a.size < 4 ? "." + "xyzw".slice(0, a.size) : ""),
      ["float", "vec2", "vec3", "vec4"][a.size - 1]
    );
  }

  /** The value that a vertex or an instance has of an attribute which is only on the GPU. The geometry has it by `name`, if any. */
  private stored(a: THREE.BufferAttribute, instanced: boolean, name = "", type?: string): Node {
    const kind = a.array instanceof Uint32Array ? "u" : a.array instanceof Int32Array ? "i" : "";
    type ??= a.itemSize > 1 ? `${kind}vec${a.itemSize}` : { u: "uint", i: "int", "": "float" }[kind];
    const buffer = T.storage(a, type);
    if (name) {
      this.named.set(buffer, name);
      this.perObject = true;
    }
    const divisor = (a as THREE.InstancedBufferAttribute).meshPerAttribute ?? 1;
    if (!instanced) return buffer.element(T.vertexIndex);
    return buffer.element(divisor > 1 ? T.instanceIndex.div(divisor) : T.instanceIndex);
  }
  private readonly named = new Map<Node, string>();

  /** (`onObjectUpdate` gives every object a resource of its own.) */
  private follow(resource: Node) {
    if (resource.updateType === "object" && Object.hasOwn(resource, "update")) this.perObject = true;
  }

  /** Whether a hit has bindings for buffers, by the number of the instance or any other. */
  private get bindsBuffers() {
    return this.kind === "hit" && !this.carries && !!this.hybrid?.extraResources;
  }
  /** The number of a buffer that the program reads at a hit. */
  private buffer(node: Node): number {
    this.readsStorage = true;
    const attribute = this.named.get(node);
    const known = this.storage.findIndex(b => b.node.value === node.value && b.attribute === attribute);
    if (known >= 0) return known;
    if (this.storage.length >= 8) {
      this.missing("more than eight storage buffers per surface");
      return 0;
    }
    return this.storage.push({ node, attribute }) - 1;
  }

  /** The name of the array that a vertex program reads. */
  private bufferOf({ node, type }: Uniform): string {
    let found = this.gpuReads.find(r => r.node === node);
    if (!found) {
      this.follow(node);
      const { valueType, access } = this._getBufferBindingTypes(node, type, "vertex");
      const name = `vertexBuffer${this.gpuReads.filter(r => r.space).length}`;
      found = { name, node, space: access ? "storage,read" : "uniform", type: valueType, attribute: this.named.get(node) };
      this.gpuReads.push(found);
    }
    return found.name;
  }

  /** What stands for the node of a buffer attribute (`Overrides`). */
  attributeBuffer(node: Node): Node {
    const type: string = node.getNodeType(this);
    const zero = () => T.expression((this as Node).getStructTypeNode(type) ? `${type}()` : this.generateConst(type), type);
    if (isUniformElement(node)) {
      const source = node.node,
        length = source.array.length;
      const element: string = source.elementType;
      const known = /^(float|int|uint|vec[234]|color)$/.test(element);
      if (this.binds && length && (!known || length > this.parameterLimit)) return node;
      if (!this.hybrid || this.kind === "particle" || !known || !length) {
        this.missing(`a uniformArray of type ${element} in a ${this.kind} function`);
        return zero();
      }
      // A literal lookup in a large palette needs just one live value.
      const index = node.indexNode;
      if (index.isConstNode) {
        const k = index.value;
        if (!Number.isInteger(k) || k < 0 || k >= length) {
          this.missing("a constant uniformArray index outside its bounds");
          return zero();
        }
        const existing = this.hit.params.find(p => p.uniform.source === source && p.uniform.index === k);
        const uniform = existing?.uniform ?? {
          type: element,
          source,
          index: k,
          node: {
            get value() {
              return source.array[k];
            },
          },
        };
        return T.expression(this.param(uniform), type);
      }
      const width = FLOATS[element]!;
      let p = this.hit.params.find(q => q.array?.source === source);
      if (!p) {
        const slot = this.hit.slots.length;
        if (slot + length > this.parameterLimit) {
          this.missing(`more than ${this.parameterLimit * 4} parameter floats including uniformArray`);
          return zero();
        }
        for (let j = 0; j < length; j++) this.hit.slots.push(4);
        p = { uniform: source, slot, at: 0, width, array: { source, length } };
        this.hit.params.push(p);
      }
      const integer = element === "int" || element === "uint";
      const read = T.nodeObject(
        new UniformRead(index, p.slot, length, this.kind === "vertex", integer ? element : undefined)
      );
      return integer || width === 4 ? read : read["xyzw".slice(0, width)];
    }
    const member = isStorageMember(node);
    if (member || isStorageElement(node)) {
      const element = member ? node.structNode : node;
      const buffer = element.node;
      if (this.binds) {
        if (!buffer.isAtomic) return node;
        this.missing("an atomic storage buffer (the vertex stage has none)");
        return zero();
      }
      // The direct element of a particle comes with it. It can be written
      // by the particle pass itself, and takes no binding.
      const input = buffer.value;
      if (
        this.hybrid &&
        this.carries &&
        element.indexNode === (this.vertices ? T.vertexIndex : T.instanceIndex) &&
        input?.isBufferAttribute &&
        /^(float|vec[234])$/.test(type)
      ) {
        const v = this.extra("", input, !this.vertices);
        if (v) return type === "vec3" && input.itemSize === 4 ? v.xyz : v;
      }
      if (!this.hybrid?.extraResources || this.kind !== "hit") {
        this.missing("storage indexed directly by this particle");
        return zero();
      }
      if (this.hybrid.unavailable?.has(input)) this.missing("more storage buffers than the device binds");
      const value =
        !buffer.isAtomic &&
        storageValue(node, type, (index, stride, offset, part) =>
          T.nodeObject(new StorageRead(index, () => this.buffer(buffer), stride, offset, part))
        );
      if (value) return value;
      this.missing("a storage buffer of scalars, vectors, matrices or structs of these, without atomics");
      return zero();
    }
    if (this.hybrid?.attribute) {
      if (!node.attribute) node.setup(this);
      const a = node.attribute;
      if (this.binds && onlyOnGPU(a)) return this.stored(a, node.instanced === true);
      if (this.bindsBuffers && onlyOnGPU(a) && node.instanced === true) return this.stored(a, true, "", type);
      if (a && (FLOATS[type] === a.itemSize || (this.carries && type === "vec3" && a.itemSize === 4))) {
        const v = this.extra("", a, node.instanced === true);
        if (v) return v;
      }
      this.missing("a CPU-readable attribute buffer covering this draw");
      return zero();
    }
    if (node.instanced !== true) {
      this.missing("a vertex attribute given as a buffer (bufferAttribute)");
      return zero();
    }
    if (this.kind === "particle") return T.expression(this.row(node, type), type);
    if (this.kind === "hit" && this.carries) return T.expression(this.carry(node, type), type);
    this.missing(
      "an attribute of each instance given as a buffer (instancedBufferAttribute): quads that face the view have them, a mesh's copies their geometry's attributes by name"
    );
    return zero();
  }

  /** What the slot being compiled needs and a hit does not have: the slot is dropped. */
  missing(text: string): void {
    if (!this.hit.missing.includes(text)) this.hit.missing.push(text);
  }
  /** What is carried over as something close. */
  approx(text: string): void {
    if (!this.hit.approximations.includes(text)) this.hit.approximations.push(text);
  }

  // -- uniforms: the function's parameter floats (8 vec4; a matrix takes a vec4 a column)
  override getPropertyName(node: Node, shaderStage: string = this.shaderStage): string {
    if (this.binds && node.isNodeUniform === true && /buffer/i.test(node.type)) return this.bufferOf(node);
    if (node.isNodeUniform === true && !/texture/i.test(node.type)) return this.param(node);
    if (!this.hybrid || !node.isNodeUniform || !node.node?.isTextureNode) return super.getPropertyName(node, shaderStage);
    // (`bound` writes what this stands for. No parameter of a WGSL function has such a name.)
    const property = `rtTexture_${node.name}`;
    this.textureUniforms.set(property, node.node.getBase());
    return property;
  }
  /**
   * What a uniform is declared as is its own name, not where the function reads it: two that have no place among
   * the parameters read the same constant, and three.js renames a declaration until no other has its name.
   */
  override getDeclarationName(node: Node): string {
    if (node.isNodeUniform === true && !/texture/i.test(node.type)) return node.name;
    return super.getDeclarationName(node);
  }
  private get parameterLimit() {
    // The portable 16 KiB WebGPU uniform binding minus the motion header.
    if (this.hybrid && this.kind === "vertex") return 1023;
    // The full secondary material table stores long palettes in consecutive
    // property rows. Small standalone compilers retain their original ABI.
    if (this.kind === "hit" && this.hybrid?.extraParameters && this.hybrid.extraResources) return 1024;
    return this.kind === "hit" && this.hybrid?.extraParameters ? 32 : 8;
  }
  param(uniform: Uniform): string {
    let p = this.hit.params.find(q => q.uniform === uniform);
    if (!p) {
      // A value of each object (three.js updates it as it draws each): a particle function's parameters are its
      // object's; a material's are not, and what its function reads of the object is carried or not there.
      let owner: Node = null;
      for (const n of this.hit.updates)
        if (n === uniform.node || n.node === uniform.node) {
          owner = n;
          break;
        }
      if (owner && this.hybrid && this.kind !== "particle") {
        // Do not probe a gameplay callback with synthetic objects. The
        // compute path can allocate a distinct output per mesh when needed.
        if (owner.updateType === "object" && !owner.isTextureNode && !owner.isMaterialReferenceNode &&
            !(this.kind === "hit" && uniform.type === "mat3" && textureMatrixUniform(owner, this.textureUniforms.values()))) {
          this.perObject = true;
        }
      } else if (owner !== null && this.kind !== "particle" && ofEachObject(owner, this)) {
        if (this.kind === "hit" && this.carries) return this.carry(owner, uniform.type);
        this.missing(
          "a value of each object (userData, a uniform updated for each object): a material's parameters are the material's"
        );
        return this.generateConst(uniform.type);
      }
      const integers = Number(/^[iu]vec([234])$/.exec(uniform.type)?.[1]);
      const columns = integers > 2 ? 2 : ({ mat3: 3, mat4: 4 } as Record<string, number>)[uniform.type];
      // (An integer is two floats, its halves of 16 bits: a float keeps 24 of its 32.)
      const width =
        columns || integers
          ? 4
          : (
              { float: 1, int: 2, uint: 2, bool: 1, vec2: 2, vec3: 3, color: 3, vec4: 4, mat2: 4 } as Record<
                string,
                number
              >
            )[uniform.type];
      if (width === undefined) {
        this.missing(`a uniform of type ${uniform.type}`);
        return this.generateConst(uniform.type);
      }
      let slot = columns ? -1 : this.hit.slots.findIndex(used => used + width <= 4);
      if (slot < 0) {
        slot = this.hit.slots.length;
        for (let c = 0; c < (columns ?? 1); c++) this.hit.slots.push(0);
      }
      const limit = this.parameterLimit;
      if (this.hit.slots.length > limit) {
        this.hit.slots.length = slot;
        this.missing(`more than ${limit * 4} parameter floats`);
        return this.generateConst(uniform.type);
      }
      p = { uniform, slot, at: this.hit.slots[slot]!, width, columns, integers: integers || Number(uniform.type === "int" || uniform.type === "uint") };
      for (let c = 0; c < (columns ?? 1); c++) this.hit.slots[slot + c]! += width;
      this.hit.params.push(p);
    }
    // A matrix may straddle a block boundary. Resolve each column separately.
    const at = (s: number) =>
      s < 8 || this.kind === "vertex"
        ? `${this.mp}[${s}]`
        : s < 32
          ? `properties[u32(m.spill[${(s >> 3) - 1}])].mp[${s & 7}]`
          : `properties[u32(m.spill.x)+${(s >> 3) - 1}u].mp[${s & 7}]`;
    const integer = /^([iu])vec([234])$/.exec(uniform.type);
    if (integer) {
      const [, sign, n] = integer, high = p.columns ? `${at(p.slot + 1)}.${"xyzw".slice(0, Number(n))}` : `${at(p.slot)}.zw`;
      const low = `${at(p.slot)}.${"xyzw".slice(0, Number(n))}`;
      return `vec${n}<${sign}32>(vec${n}<u32>(${low}) | (vec${n}<u32>(${high}) << vec${n}<u32>(16u)))`;
    }
    if (uniform.type === "mat2") return `mat2x2<f32>(${at(p.slot)}.xy, ${at(p.slot)}.zw)`;
    if (p.columns === 3) return `mat3x3<f32>(${at(p.slot)}.xyz, ${at(p.slot + 1)}.xyz, ${at(p.slot + 2)}.xyz)`;
    if (p.columns === 4) return `mat4x4<f32>(${at(p.slot)}, ${at(p.slot + 1)}, ${at(p.slot + 2)}, ${at(p.slot + 3)})`;
    const read = at(p.slot) + (p.width === 4 ? "" : "." + "xyzw".slice(p.at, p.at + p.width));
    return uniform.type === "int" || uniform.type === "uint" || uniform.type === "bool"
      ? fromFloats(uniform.type, read)
      : read;
  }

  // -- textures: the function's slots, the mip from the ray's footprint
  /** The WGSL type of a texture that has a binding of its own at a hit. three.js writes the reads of it, and `bound` turns
   * them into calls that find the binding. */
  private ownType(texture: SampledTexture) {
    return this.hybrid && this.kind === "hit" ? ownType(texture, this.filtersFloats) : undefined;
  }
  /** The slot of a texture that the function reads, if it can. `sampled`: at coordinates, not only texels. */
  private slotOf(texture: SampledTexture, property: string, sampled = true): number | undefined {
    if (this.binds) {
      if (this.hybrid!.unavailable?.has(texture) || texture.isVideoTexture || texture.isFramebufferTexture) {
        this.missing("a video or a copy of the screen in a vertex program");
        return;
      }
      // The live node: a texture can be swapped at any time, without a new version of the material.
      const node = this.textureUniforms.get(property);
      let k = this.fields.indexOf(node);
      if (k >= 0) return k;
      k = this.fields.length;
      if (k >= 16) {
        this.missing("more than 16 vertex textures");
        return;
      }
      this.fields.push(node);
      this.hit.textures.push(texture);
      this.follow(node);
      // (What a program loads from a storage texture, it can load from a sampled one.)
      const type = this._getTextureBindingTypes({ value: texture }, "vertex").textureType;
      this.gpuReads.push({ name: `vertexMap${k}`, node, type }, { name: `vertexSampler${k}`, node, type: "sampler" });
      return k;
    }
    if (this.kind !== "hit") {
      this.missing(`a texture (a ${this.kind} function has none)`);
      return;
    }
    if (
      this.hybrid &&
      (this.hybrid.unavailable?.has(texture) ||
        texture.isFramebufferTexture ||
        (!texture.isCubeTexture &&
          (texture.isVideoTexture ||
            (texture.isRenderTargetTexture && (!this.hybrid.extraResources || !texture.renderTarget)))))
    ) {
      this.missing("an unavailable texture or screen render target");
      return;
    }
    const own = !!this.ownType(texture);
    if (!this.hybrid && (texture.isCubeTexture || /3d|array|depth/.test(ownType(texture, true) ?? ""))) {
      this.missing("a cube, 3D, array or depth texture");
      return;
    }
    // Keep a live reference for ping-pong render targets as well as 3D
    // fields. The texture can change without a material version change.
    const node = this.hybrid && this.textureUniforms.get(property);
    if (node instanceof THREE.ViewportTextureNode) {
      this.missing("a copy of the screen");
      return;
    }
    const fieldNode = own || texture.isRenderTargetTexture || texture.isStorageTexture ? node : undefined;
    let k = fieldNode ? this.fields.indexOf(fieldNode) : this.hit.textures.indexOf(texture);
    if (k < 0) k = this.hit.textures.push(texture) - 1;
    if (k >= this.mapLimit) {
      this.hit.textures.length = this.mapLimit;
      this.missing(`more than ${this.mapLimit} textures`);
      return;
    }
    if (fieldNode) this.fields[k] = fieldNode;
    if (own) this.readsField = true;
    else if (sampled && (!this.hybrid || !texture.isCubeTexture)) this.hit.samples++;
    return k;
  }
  /** (`lod` can be a function of the texture in the table.) */
  sample(
    texture: SampledTexture,
    uv: string,
    lod: string | ((map: string) => string) = "",
    property = "",
    offset?: string | null
  ): string {
    const k = this.slotOf(texture, property);
    if (k === undefined) return "vec4<f32>(0.0)";
    if (typeof lod === "function") lod = lod(this.mapAt(k));
    const level = lod ? "f32(" + lod + ")" : "0.0";
    if (this.hybrid && (texture.is3DTexture || texture.isData3DTexture)) {
      return texture3D(this.mapAt(k), uv, level, offset);
    }
    if (this.hybrid && texture.isCubeTexture) return `msample_cube(m, ${k}u, ${uv}, ${level})`;
    if (offset) {
      if (this.hybrid) uv = offsetUV(this.mapAt(k), uv, level, offset);
      else this.approx("a texture is read without the offset in texels");
    }
    if (this.hybrid && lod) return `msample_level(m, hit, ${k}u, engine_uv(${uv}), ${level})`;
    const f = texture.colorSpace === THREE.SRGBColorSpace ? "msample_color" : "msample";
    return `${f}(m, hit, ${k}u, engine_uv(${uv}), exp2(hit.uvd${lod === "" ? "" : ` + (${lod})`}))`;
  }
  /** `code` with the textures and samplers that it hands to functions: a vertex program binds them, a hit has their slot. */
  private bound(code: string): string {
    if (this.kind === "hit" && /\btexture[A-Z]\w*\s*\(/.test(code)) {
      const types = [...this.textureUniforms].map(([property, { value }]) => [property, this.ownType(value) ?? "texture_2d<f32>"] as const);
      code = readTable(code, new Map(types));
      if (/\btexture[A-Z]\w*\s*\([^(]*?\brtTexture_/.test(code)) this.missing("a read of a texture that a hit does not have");
    }
    return code.replace(/\b(rtTexture_\w+?)(_sampler)?\b/g, (_, property: string, sampler?: string) => {
      if (sampler && this.kind === "hit") return "0.0";
      const texture = this.textureUniforms.get(property).value, k = this.slotOf(texture, property);
      if (k === undefined) return "0.0";
      if (sampler && texture.type === THREE.FloatType && !this.filtersFloats)
        this.missing("a sampler for 32-bit floats, which this device does not filter");
      return this.kind === "hit" ? this.mapAt(k) : `${sampler ? "vertexSampler" : "vertexMap"}${k}`;
    });
  }
  private get mapLimit() {
    return this.hybrid?.extraResources && this.kind === "hit" ? 16 : 8;
  }
  private mapAt(k: number) {
    const table = k < 8 ? "m.mt" : "properties[u32(m.spill.w)].mp";
    return table + "[" + Math.floor((k % 8) / 4) + "]." + "xyzw"[k % 4];
  }
  needsToWorkingColorSpace(): boolean {
    return false;
  }
  override generateTexture(
    texture: SampledTexture,
    _property: string,
    uv: string,
    depth?: string,
    offset?: string
  ): string {
    if (this.binds || this.reads(texture)) return super.generateTexture(texture, _property, uv, depth, offset, "vertex");
    return this.sample(texture, uv, "", _property, offset);
  }
  generateTextureBias(
    texture: SampledTexture,
    _property: string,
    uv: string,
    bias: string,
    depth?: string,
    offset?: string
  ): string {
    if (this.hybrid) this.approx("the bias of a texture read is taken as its level");
    if (this.binds || this.reads(texture)) return super.generateTextureLevel(texture, _property, uv, bias, depth, offset);
    return this.sample(texture, uv, bias, _property, offset);
  }
  override generateTextureLevel(
    texture: SampledTexture,
    _property: string,
    uv: string,
    level: string,
    depth?: string,
    offset?: string
  ): string {
    if (this.binds || this.reads(texture)) return super.generateTextureLevel(texture, _property, uv, level, depth, offset);
    if (!this.hybrid) this.approx("an explicit mip level is read as a bias on the ray's mip");
    return this.sample(texture, uv, level, _property, offset);
  }
  override generateTextureGrad(
    texture: SampledTexture,
    _property: string,
    uv: string,
    [dx, dy]: [string, string],
    depth?: string,
    offset?: string
  ): string {
    if (this.reads(texture)) return super.generateTextureGrad(texture, _property, uv, [dx, dy], depth, offset, "fragment");
    const exact = this.hybrid && this.kind === "hit" && isFlat(texture);
    if (!exact) this.approx("explicit texture derivatives: the ray's footprint is used");
    if (this.binds) return super.generateTexture(texture, _property, uv, depth, offset, "vertex");
    if (exact && !offset) {
      const k = this.slotOf(texture, _property);
      return k === undefined ? "vec4<f32>(0.0)" : `msample_grad(m, ${k}u, engine_uv(${uv}), mat2x2f(${dx}, ${dy}))`;
    }
    return this.sample(texture, uv, exact ? map => gradientLevel(map, dx, dy) : "", _property, offset);
  }
  override generateTextureLod(
    texture: SampledTexture,
    _property: string,
    uv: string,
    depth?: string,
    offset?: string,
    level?: string
  ): string {
    if (this.binds || this.reads(texture)) return super.generateTextureLod(texture, _property, uv, depth, offset, level);
    return this.sample(texture, uv, "", _property);
  }
  override generateTextureCompare(
    texture: SampledTexture,
    property: string,
    uv: string,
    compare: string,
    depth?: string,
    offset?: string
  ): string {
    return super.generateTextureCompare(texture, property, uv, compare, depth, offset, this.reads(texture) ? "fragment" : undefined);
  }
  /** Whether three.js writes the reads of a texture at a hit, because it has a binding of its own there. A volume has some
   * reads that are the same for all programs (`texture3D`). */
  private reads(texture: SampledTexture) {
    const type = this.ownType(texture);
    return !!type && type !== "texture_3d<f32>";
  }
  /** three.js would keep the size in a variable, which the block of another slot does not see. */
  override generateTextureDimension(texture: SampledTexture, property: string, level: string): string {
    if (this.kind !== "hit") return super.generateTextureDimension(texture, property, level);
    return `textureDimensions( ${property}, u32( ${level || "0u"} ) )`;
  }
  private texelSource(t: SampledTexture, name: string) {
    return this.hybrid && this.kind === "hit" && t?.isTexture && isFlat(t) ? this.slotOf(t, name, false) : undefined;
  }
  override generateTextureSize(t: SampledTexture, _name: string, level: string) {
    if (this.binds || (this.ownType(t) && isFlat(t))) return super.generateTextureSize(t, _name, level || "0u");
    const k = this.texelSource(t, _name);
    if (k === undefined) {
      this.missing("the dimensions of an unavailable texture");
      return "vec2u(1)";
    }
    const mip = "u32(" + (level || "0") + ")";
    return "mapSize(" + this.mapAt(k) + ", " + mip + ")";
  }
  override generateTextureLoad(
    t: SampledTexture,
    _name: string,
    p: string,
    level?: string | null,
    depth?: string,
    offset?: string
  ): string {
    if (this.binds || this.ownType(t)) return super.generateTextureLoad(t, _name, p, level ?? null, depth, offset);
    const k = this.texelSource(t, _name);
    if (k === undefined || depth) {
      this.missing("a texel read by its index");
      return "vec4<f32>(0.0)";
    }
    const texel = "vec2i(" + p + ")" + (offset ? " + vec2i(" + offset + ")" : "") + ", u32(" + (level || "0") + ")";
    return "loadAt(" + this.mapAt(k) + ", " + texel + ")";
  }
  override generateTextureGather(t: SampledTexture, ...args: string[]): string {
    if (this.kind === "vertex" || this.hybrid) return super.generateTextureGather(t, ...args);
    this.missing("four texels gathered at once");
    return "vec4<f32>(0.0)";
  }
  generateStorageTextureLoad(
    t: SampledTexture,
    name: string,
    p: string,
    level?: string | null,
    depth?: string,
    offset?: string
  ): string {
    // (A texture that a shader can load as storage, it can load as a sampled one.)
    return this.generateTextureLoad(t, name, p, level, depth, offset);
  }
  isFlipY(): boolean {
    return false;
  }

  // -- what only a rasterizer has
  override getMethod(method: string, output: string): string {
    if (/^(dFdx|dFdy|fwidth)$/.test(method)) {
      this.missing(`${method} (screen-space derivatives)`);
      return "0.0 * abs";
    }
    return super.getMethod(method, output);
  }
  getFragCoord(): string {
    this.missing("the pixel's coordinate (screen space)");
    return "vec4<f32>(0.0)";
  }
  getFrontFacing(): string {
    if (this.hybrid && this.kind === "hit") return "rayFront";
    this.approx("front facing is always true (a hit's normal already faces the ray)");
    return "true";
  }
  getInstanceIndex(): string {
    // Which copy of an instanced mesh a hit is on is the engine's to say (`object_copy_index`), and which of its
    // node's particles. A hybrid vertex dispatch has a copy axis as well.
    if (this.kind === "vertex" && this.hybrid) return "vert.copy";
    if (this.kind === "hit" && this.hybrid) return "hit.inst";
    if (this.kind === "particle" && this.hybrid) return this.vertices ? "0u" : `${PART}.index`;
    if (this.kind === "vertex" || this.hybrid) {
      this.missing("the instance's index");
      return "0u";
    }
    return this.kind === "particle" ? `${PART}.index` : "object_copy_index(hit)";
  }
  getVertexIndex(): string {
    if (this.hybrid && this.vertices) return this.kind === "particle" ? `${PART}.index` : "hit.tri";
    if (this.kind === "vertex" && this.hybrid) return "vert.id";
    this.missing("the vertex's index");
    return "0u";
  }
  getDrawIndex(): string {
    this.missing("the draw's index");
    return "0u";
  }
  hasGeometryAttribute(name: string): boolean {
    return this.kind === "particle" ? false : name in (this.kind === "vertex" ? VERTEX_ATTRIBUTES : ATTRIBUTES);
  }
}

export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let k = 0; k < text.length; k++) {
    h ^= text.charCodeAt(k);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * A slot's code as a block of the function (`inner`: its lines, indented as the function's own). three.js names what
 * a slot declares by a count that starts again with each slot (`nodeVar0`): in a block each slot's names are its own.
 */
export function block(inner: string): string {
  const lines = inner.split("\n").filter(l => l.trim() !== "");
  return `    {\n${lines.map(l => `    ${l}`).join("\n")}\n    }`;
}

// Run the authored position graph for its writes while retaining the
// supplied output. Consuming the result prevents Three from pruning a
// position expression or emitting a bare, invalid WGSL expression.
export function withPositionVaryings(position: THREE.Node, output: THREE.Node, type = "vec3") {
  return T.Fn(() => {
    T.property(type).assign(position);
    return output;
  })();
}
