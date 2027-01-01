// three.js node materials (TSL) on the path tracer: a material's slots compiled into a ThreeRT material function
// (docs/MATERIAL_FUNCTIONS.md), by three.js's own WGSL node builder.
//
//   import { PathTracedRenderer } from "@threert/three/tsl";   // in place of three.js's WebGPURenderer
//   const renderer = new PathTracedRenderer();
//
// three.js has its node materials and their renderer in `three/webgpu`, apart from `three`; this entry is the same
// split. The renderer of `@threert/three/path` (and `@threert/three`) is the same class without the compiler (it can be given one:
// `new PathTracedRenderer({ nodeMaterials: compileNodeMaterial })`), so an application of standard materials does not
// load three.js's node system (433 KiB of 785, minified, in a one-box scene).
//
// A rasterizer runs a material's nodes in a vertex and a fragment shader and lights the result itself. The path
// tracer asks a surface for its properties at a ray's hit and does the lighting. So what is compiled is the part of
// a node material that says what the surface is (colorNode, opacityNode, roughnessNode, metalnessNode, emissiveNode,
// normalNode), as the body of `fn mf_<name>(i: MatIn, m: Material, base: MatOut) -> MatOut`; and the part that says
// where the mesh's vertices are (positionNode), as a vertex function of the engine's skinning pass. A material that says
// what colour it shows instead (an unlit type such as MeshBasicNodeMaterial, or any material with an outputNode or a
// fragmentNode) is the engine's unlit material with that colour: shown to the camera and in mirrors, lit by nothing,
// lighting nothing.
//   - what a rasterizer interpolates from the vertices is read at the hit (three.js's `overrideNodes`, `inlineVaryings`
//     and `getAttribute` context: the way its meshlet pipeline example evaluates a material on a surface it
//     reconstructs);
//   - a uniform occupies parameter floats and a texture occupies a map binding. The limits depend on the target.
//   - a function written in WGSL (`wgslFn`) and the functions three.js generates (MaterialX noise) are its helpers;
//   - a slot that needs what a hit does not have (screen space, a vertex attribute the engine does not carry) is not
//     compiled: the standard material shows there, and `dropped` says what it needed. What stands in for it under
//     the path tracer is the material's to say: `rayTraced(raster, traced)` (`@threert/three/nodes`) is its second
//     node here (the builder's `isRayTraced`), and the first, which is never built, in a rasterizer.
// A sprite node material draws quads that face the view, and its vertex stage says where each is (positionNode,
// scaleNode, rotationNode): that part is compiled into a particle function of the engine (particles.wgsl
// `pf_<name>`), which places the quads on the GPU every frame.
//   - a value of each instance (`instanceIndex`, an instanced buffer attribute) is the particle's index and its rows
//     of the system's data; a value of each object (`userData`, a uniform with `onObjectUpdate`) one of the
//     function's parameters, which each object's system has its own of;
//   - what the surface reads of either is carried to the hit by the particle function, in the particle's four
//     custom floats (a rasterizer's varyings).
import * as THREE from "three/webgpu";
import { PathTracedRenderer as PathRenderer } from "./renderer.ts";
import { environmentTexture, failureDetail } from "./three-compat.ts";
import { customLighting } from "./hybrid/tables/materials/models.ts";
import type { CompiledNodeMaterial, NodeMaterialContext, PathTracedRendererParameters } from "./types.ts";
import { T, buildFailure, type Flow, type Node } from "./tsl-compat.ts";
import { HitBuilder, block, fnv1a, type BindingReads } from "./tsl-builder.ts";
import { paramsOf } from "./tsl-bindings.ts";
import { ownNames } from "./tsl-names.ts";
import {
  ATTRIBUTES,
  GeometryRead,
  TO_ENGINE_UV,
  POINT_PLACE,
  expression,
  hitInputs,
  quadPosition,
} from "./tsl-inputs.ts";
import { ColorCheck, SurfaceOutputs } from "./tsl-overrides.ts";
import {
  PLACEMENT,
  billboardAxes,
  compileParticle,
  compileVertex,
  type TSLParticle,
  type TSLVertex,
} from "./tsl-placement.ts";

export { withPositionVaryings } from "./tsl-builder.ts";
export { translatedOffset, billboardAxes } from "./tsl-placement.ts";

/** The surface slots of a node material, the type each is built as, and what it writes of `MatOut`. */
const SLOTS: [slot: string, type: string, write: (value: string, builder: HitBuilder) => string][] = [
  ["colorNode", "vec4", v => `o.base = (${v}).rgb;\n    o.opacity = (${v}).a;`],
  // three.js: the colour's alpha times the opacity.
  ["opacityNode", "float", v => `o.opacity = o.opacity * (${v});`],
  ["roughnessNode", "float", v => `o.roughness = ${v};`],
  ["metalnessNode", "float", v => `o.metallic = ${v};`],
  // The unit of emission is the engine's: what it made of the material's own emissive colour, which the renderer
  // sends as 1 for a material whose emission is a node.
  ["emissiveNode", "vec3", v => `o.emissive = (${v}) * base.emissive;`],
  ["normalNode", "vec3", v => `o.normal = normalize(${v});`],
];

// Additional outputs owned by the hybrid caller. Keep MatOut's public ABI
// unchanged for path-traced materials and existing hand-written functions.
const HYBRID_SLOTS: typeof SLOTS = [
  ...SLOTS,
  ["clearcoatNode", "float", v => `coat.x = saturate(${v});`],
  ["clearcoatRoughnessNode", "float", v => `coat.y = saturate(${v});`],
  [
    "clearcoatNormalNode",
    "vec3",
    (v, builder) => {
      // The fallback reads the surface normal even when the node is constant.
      builder.inputs.normal = true;
      return `fx.coatNormal = unitOr(${v}, hit.n);`;
    },
  ],
  ["specularColorNode", "vec3", v => `fx.specular = ${v};`],
  ["specularIntensityNode", "float", v => `o.specular = saturate(${v});`],
  ["diffuseRoughnessNode", "float", v => `fx.diffuseRoughness = saturate(${v});`],
  ["retroreflectivityNode", "float", v => `fx.retro = saturate(${v});`],
  ["sheenNode", "vec3", v => `fx.sheen = ${v};`],
  ["sheenRoughnessNode", "float", v => `fx.sheenRoughness = saturate(${v});`],
  ["iridescenceNode", "float", v => `fx.film.x = saturate(${v});`],
  ["iridescenceIORNode", "float", v => `fx.film.y = max(1.0, ${v});`],
  ["iridescenceThicknessNode", "float", v => `fx.film.z = max(0.0, ${v});`],
  ["anisotropyNode", "vec2", v => `fx.grain = ${v};`],
  ["maskNode", "bool", v => "fx.keep = fx.keep && (" + v + ");"],
  ["maskShadowNode", "bool", v => "fx.shadowKeep = " + v + ";"],
  ["castShadowNode", "vec4", v => "fx.shadowInk = " + v + ";"],
  ["alphaTestNode", "float", v => "fx.cut = " + v + ";"],
  ["lightMapNode", "vec3", v => "fx.irradiance = " + v + ";"],
  ["aoNode", "float", v => `fx.ao = saturate(${v});`],
  // Three replaces only diffuse light. Preserve specular, coat and emission.
  ["backdropNode", "vec3", v => `fx.backdrop = vec4f(${v}, 1.0);`],
  ["backdropAlphaNode", "float", v => `fx.backdrop.a *= ${v};`],
  ["iorNode", "float", v => `fx.ior = max(1.0, ${v});`],
  ["transmissionNode", "float", v => `fx.transmission = saturate(${v});`],
  ["thicknessNode", "float", v => `fx.thickness = max(0.0, ${v});`],
  ["attenuationColorNode", "vec3", v => `fx.attenuation = vec4f(${v}, fx.attenuation.w);`],
  ["attenuationDistanceNode", "float", v => `fx.attenuation.w = max(0.0, ${v});`],
  ["dispersionNode", "float", v => `fx.dispersion = max(0.0, ${v});`],
  ["envNode", "vec3", v => `localEnv = vec4f(${v}, 1.0);`],
];

// These slots have a meaning only in their own Three lighting models.
// Keep path-traced MatOut and unrelated materials on their existing ABI.
const PHONG_SLOTS: typeof SLOTS = [
  ...HYBRID_SLOTS,
  ["specularNode", "vec3", v => "fx.specular = " + v + ";"],
  ["shininessNode", "float", v => "fx.model.z = max(0.0001, " + v + ");"],
];

const SSS_SLOTS: typeof SLOTS = [
  ...HYBRID_SLOTS,
  ["thicknessColorNode", "vec3", v => "fx.scatter = vec4f(" + v + ",fx.scatter.w);"],
  ["thicknessDistortionNode", "float", v => "fx.scatter.w = " + v + ";"],
  ["thicknessAmbientNode", "float", v => "fx.scatterParams.x = " + v + ";"],
  ["thicknessAttenuationNode", "float", v => "fx.scatterParams.y = " + v + ";"],
  ["thicknessPowerNode", "float", v => "fx.scatterParams.z = " + v + ";"],
  ["thicknessScaleNode", "float", v => "fx.scatterParams.w = " + v + ";"],
];

// r187 constructs five non-null default nodes even with scattering disabled.
// In particular thicknessNode is the separate physical transmission input.
export function inactiveScatterSlot(material: THREE.Material, name: string) {
  return (
    name.startsWith("thickness") &&
    name !== "thicknessNode" &&
    material instanceof THREE.MeshSSSNodeMaterial &&
    !material.thicknessColorNode &&
    SSS_SLOTS.some(([slot]) => slot === name)
  );
}

/** Slots a material function has nothing for. */
const NO_SLOT = [
  "vertexNode",
  "lightsNode",
  "envNode",
  "aoNode",
  "backdropNode",
  "maskNode",
  "geometryNode",
  "depthNode",
];

/** The slots that say the colour a material shows, whatever lights it: the first that is set is the material's. */
const FINAL = ["fragmentNode", "outputNode"];
const WHITE = new THREE.Color(0xffffff);

/**
 * What a material that shows its colour writes: the colour as emission, in the unit the engine gives an unlit
 * material's own colour (which the renderer sends as 1) and only where it shows one (the camera's ray, a mirror's),
 * and nothing for light to fall on.
 */
const shows = (v: string, unit = " * base.emissive") =>
  `o.emissive = (${v}).rgb${unit};\n    o.base = vec3<f32>(0.0);\n    o.metallic = 0.0;\n    o.specular = 0.0;`;

// Direct-only lighting models consume the shaded surface and one light
// at a time. Keep their uniforms, texture slots and helper functions on
// the same material as the surface. A model with other hooks needs the
// full Three lighting context and cannot use this path.
function compileDirect(model: Node, builder: HitBuilder, getAttribute: (name: string) => Node) {
  const base = THREE.LightingModel.prototype;
  if (
    !(model instanceof THREE.LightingModel) ||
    model.direct === base.direct ||
    model.start !== base.start ||
    model.finish !== base.finish ||
    model.indirect !== base.indirect ||
    model.directRectArea !== base.directRectArea ||
    model.ambientOcclusion !== base.ambientOcclusion
  ) {
    builder.missing("a LightingModel overriding only direct()");
    return "";
  }
  const graph = T.Fn((context: Node) => {
    const data = {
      lightDirection: T.expression("rtLightDirection", "vec3"),
      lightColor: T.expression("rtLightColor", "vec3"),
      get lightNode() {
        builder.missing("a raster light node");
        return null;
      },
      reflectedLight: {
        directDiffuse: T.expression("rtResponse.diffuse", "vec3"),
        directSpecular: T.expression("rtResponse.specular", "vec3"),
        get indirectDiffuse() {
          builder.missing("indirect diffuse in direct()");
          return T.vec3(0);
        },
        get indirectSpecular() {
          builder.missing("indirect specular in direct()");
          return T.vec3(0);
        },
      },
    };
    model.direct(data as Node, context);
    return T.float(0);
  })();
  const inputs = hitInputs(builder);
  inputs.push(
    [T.diffuseColor, () => T.expression("vec4f(rtSurface.base,rtSurface.opacity)", "vec4")],
    [T.normalView, () => T.expression("rtSurface.normal", "vec3")],
    [T.normalWorld, () => T.expression("rtSurface.normal", "vec3")],
    [T.roughness, () => T.expression("rtSurface.roughness", "float")],
    [T.metalness, () => T.expression("rtSurface.metallic", "float")],
    [
      T.screenUV,
      () => {
        // A reflected point can lie outside the camera frustum. Preserve
        // screen-space lighting gradients using a bounded camera projection.
        builder.approx("lighting screenUV uses the camera projection clamped to the screen");
        const clip = T.expression("params.clipFromWorld", "mat4").mul(T.vec4(T.positionWorld, 1)).toVar();
        const uv = clip.xy.div(clip.w.max(1e-6)).mul(T.vec2(0.5, -0.5)).add(0.5).saturate();
        return clip.w.greaterThan(1e-6).select(uv, T.vec2(0.5));
      },
    ]
  );
  builder.directInputs = new Set(inputs.map(([node]) => node));
  let flow;
  try {
    flow = builder.flowAs(graph, "float", inputs, getAttribute);
  } finally {
    builder.directInputs = undefined;
  }
  if (/\bdiscard\b/.test(flow.code)) builder.missing("discard in direct()");
  if (!/\brtResponse\.(diffuse|specular)\b\s*(?:\.\w+\s*)?=/.test(flow.code)) {
    builder.missing("a write to directDiffuse or directSpecular");
  }
  return (flow.vars ?? "") + flow.code;
}

/** Whether a material is a three.js node material with a surface slot set. */
export function hasNodeSlots(material: THREE.Material): boolean {
  const m = material as unknown as Record<string, unknown>;
  return m.isNodeMaterial === true && SLOTS.some(([slot]) => m[slot] !== null && m[slot] !== undefined);
}

// Keep the path renderer's user-supplied material compiler contract intact.
// ThreeRT's compiler also reports the inputs emitted for each program.
export interface TSLMaterial extends CompiledNodeMaterial {
  /** The emitted surface can be evaluated by the hybrid secondary pass. */
  readonly hybridSurface: boolean;
  readonly inputs: {
    readonly uv: boolean;
    readonly tangentFrame: boolean;
    readonly normal: boolean;
    readonly instanceIndex: boolean;
    readonly time: boolean;
    readonly particleDepth: boolean;
    readonly tint: boolean;
  };
  /** The program multiplies by the material's color itself, so that the record of a hit only has that of the copy. */
  readonly ownColor?: boolean;
  /** Visibility runs the surface body without direct or post-lighting code. */
  readonly bindings?: Readonly<BindingReads>;
  vertex: TSLVertex | null;
  shadowVertex?: TSLVertex;
  particle: TSLParticle | null;
}

/**
 * Compiles a node material's surface slots into a material function. Pass it to the renderer
 * (`new PathTracedRenderer({ nodeMaterials: compileNodeMaterial })`), which compiles each node material once, again
 * when `material.needsUpdate` is set, and sends the parameters a frame as its uniforms change.
 *
 * Materials with the same nodes get the same function (its name is a hash of its code), each with its own
 * parameter values and textures.
 */
export function compileNodeMaterial(material: THREE.Material, on: NodeMaterialContext = {}): TSLMaterial {
  return compileSurface(material, on, !!on.hybrid);
}

function surfaceAttributes(builder: HitBuilder, on: NodeMaterialContext) {
  // An attribute that is a value of each instance: among the instance's four custom floats (the engine's
  // per-instance data, `MatIn.custom`), each after the one before it. On quads a particle function places, that
  // function carries it there with whatever else the surface reads of the instance.
  const instanced: CompiledNodeMaterial["instanced"] = [];
  const named = new Map<string, Node>();
  const getAttribute = (name: string): Node => {
    if (on.hybrid && !builder.carries && (name === "position" || name === "normal")) return new GeometryRead(name);
    // (Where a point of a `THREE.Points` is in its object's space: the particle's centre taken back, not carried.)
    if (on.hybrid && builder.carries) {
      if (builder.vertices) {
        if (name === "position") return T.expression("object_local_point(hit,hit.op)", "vec3");
        const v = builder.extra(name);
        if (v) return v;
      } else if (name === "position") return quadPosition();
    }
    if (builder.vertices && name === "position") {
      builder.hit.places = true;
      return T.expression("point_place(hit)", "vec3");
    }
    const size = on.instanced?.[name];
    if (size !== undefined && on.particles !== undefined && size >= 1 && size <= 4) {
      const type = ["float", "vec2", "vec3", "vec4"][size - 1]!;
      if (!named.has(name)) named.set(name, T.attribute(name, type));
      return T.expression(builder.carry(named.get(name), type), type);
    }
    if (size !== undefined) {
      let slot = instanced.find(k => k.name === name);
      if (!slot) {
        const at = instanced.reduce((n, k) => n + k.size, 0);
        if (size < 1 || at + size > 4) {
          builder.missing(`more than four floats of per-instance attributes ("${name}")`);
          return T.expression("vec4<f32>(0.0)", "vec4");
        }
        slot = { name, at, size };
        instanced.push(slot);
      }
      return T.expression(
        `hit.custom${size === 4 ? "" : "." + "xyzw".slice(slot.at, slot.at + size)}`,
        ["float", "vec2", "vec3", "vec4"][size - 1]!
      );
    }
    const a = ATTRIBUTES[name];
    if (!a) {
      const extra = builder.extra(name);
      if (extra) return extra;
    }
    if (name === "color") builder.hit.colors = true;
    if (a) return expression(...a);
    // (A value stands in so that three.js builds the rest of the slot without a warning of its own; the slot is dropped.)
    builder.missing(`the vertex attribute "${name}"`);
    return T.expression("vec4<f32>(0.0)", "vec4");
  };
  return { instanced, named, getAttribute };
}

/** What `dropped` has for a slot that leaves out pixels and is none of those that say what a material covers. */
export const LATE_DISCARD = "discard outside a candidate coverage graph";

// A failed graph must release every resource it reserved before another slot is compiled.
function buildSlot(
  builder: HitBuilder,
  slot: string,
  type: string,
  value: Node,
  getAttribute: (name: string) => Node,
  check?: ColorCheck
): Flow | null {
  const back = builder.keep();
  builder.hit.missing = [];
  let flow: Flow | null = null;
  try {
    flow = builder.flowAs(value, type, hitInputs(builder, !!builder.hybrid && slot === "outputNode"), getAttribute);
    if (check && /\b(?:discard|return|textureStore|atomic\w+)\b/.test(flow.code + "\n" + flow.result))
      check.safe = false;
    // Ray queries can reject a candidate, never discard an invocation.
    // The shadow override evaluates colorNode and its selected mask,
    // but never a custom camera fragment or opacity graph.
    if (builder.hybrid && /\bdiscard\b/.test(flow.code)) {
      if (slot === "castShadowNode" || slot === "maskShadowNode") {
        flow.code = flow.code.replace(/\bdiscard\s*;/g, "fx.shadowDrop = true;");
      } else if (slot === "maskNode") {
        flow.code = flow.code.replace(/\bdiscard\s*;/g, "fx.keep = false;");
      } else if (["colorNode", "fragmentNode", "opacityNode", "alphaTestNode"].includes(slot)) {
        const reject = slot === "colorNode" ? "fx.drop = true; fx.shadowDrop = true;" : "fx.drop = true;";
        flow.code = flow.code.replace(/\bdiscard\s*;/g, reject);
      }
      if (/\bdiscard\b/.test(flow.code)) builder.missing(LATE_DISCARD);
    }
  } catch (err) {
    builder.missing(buildFailure(err));
  }
  if (check) {
    check.writing = false;
    if (check.footprint && (!check.rgb || !check.safe)) builder.missing("a screen derivative affecting coverage");
    // Allow only completed flows with a known, value-only limitation.
    // Failed helpers, missing inputs and build exceptions remain unsafe.
    if (
      !flow ||
      !check.rgb ||
      !check.safe ||
      !builder.hit.missing.every(
        n =>
          /^more than (32|128) parameter floats$/.test(n) || /^(dFdx|dFdy|fwidth) \(screen-space derivatives\)$/.test(n)
      )
    ) {
      builder.colorCheck = undefined;
    }
  }
  if (builder.hit.missing.length > 0 || flow === null) {
    back();
    return null;
  }
  return flow;
}

function pointColors(
  builder: HitBuilder,
  on: NodeMaterialContext,
  tinted: boolean,
  final: string | undefined,
  named: Map<string, Node>,
  lines: string[],
  dropped: CompiledNodeMaterial["dropped"]
) {
  // The points of a `THREE.Points` whose material shows its geometry's colours: three.js multiplies what the material
  // shows by the vertex's colour, here a value of each point that its particle function carries to the hit (a
  // mesh's vertex colours are the engine's to multiply by).
  let tints = false;
  if (on.hybrid && builder.vertices && tinted && !final) {
    const value = builder.extra("color");
    if (value) {
      const index = builder.attributes.findIndex(a => a.name === "color");
      const tint = `particleAttribute(hit, ${index}u)`;
      lines.push(
        `    // vertexColors\n    o.emissive *= ${tint}.rgb;\n    o.base *= ${tint}.rgb;` +
          (builder.attributes[index]!.size === 4 ? `\n    o.opacity *= ${tint}.a;` : "")
      );
      tints = true;
    }
  }
  const colours = !on.hybrid && on.particles?.vertices === true && tinted ? on.instanced?.color : undefined;
  if (colours === 3 || colours === 4) {
    const type = colours === 4 ? "vec4" : "vec3";
    if (!named.has("color")) named.set("color", T.attribute("color", type));
    const back = builder.keep();
    builder.hit.missing = [];
    const c = builder.carry(named.get("color"), type);
    if (builder.hit.missing.length > 0) {
      dropped.push({ slot: "vertexColors", needs: builder.hit.missing });
      back();
    } else {
      lines.push(
        `    // vertexColors\n    o.emissive = o.emissive * (${c}).rgb;\n    o.base = o.base * (${c}).rgb;${colours === 4 ? `\n    o.opacity = o.opacity * (${c}).a;` : ""}`
      );
      tints = true;
    }
  }
  return tints;
}

function surfaceCode(
  builder: HitBuilder,
  lines: string[],
  used: string[],
  surface: boolean,
  discards: boolean,
  afterLighting: string,
  directLighting: string
) {
  // (`hit`, not `i`: three.js names a loop's counter `i`.)
  let helpers: string = surface
    ? (builder.hit.samples ? TO_ENGINE_UV : "") + (builder.hit.places ? POINT_PLACE : "") + builder.helpers()
    : "";
  let body = lines.map(block).join("\n");
  const rgb = builder.colorCheck;
  // Each slot has its own lexical block. Only a proven vec3 result has
  // unit alpha and can be omitted from an alpha-only intersection test.
  // Keep all other blocks, parameter offsets and mask overrides intact.
  const mask =
    rgb?.safe && rgb.line >= 0 && used.includes("opacityNode") && !discards
      ? lines.map((line, i) => block(i === rgb.line ? "    o.opacity = 1.0;" : line)).join("\n")
      : "";
  const animated = builder.inputs.time;
  // The helpers of every material share one module in the kernel: their names are made this function's own.
  const name = `tsl_${fnv1a(
    body +
      helpers +
      afterLighting +
      (directLighting && "\n// direct\n" + directLighting) +
      (mask && "\n// mask\n" + mask)
  )}`;
  const own = ownNames(helpers, name),
    rename = own.rename;
  helpers = own.helpers;
  body = rename(body);
  const code = `    let hit = i;\n${body}\n${animated ? "    o.animated = true;\n" : ""}`;

  return { name, code, helpers, mask, rename };
}

// Raw WGSL can refer to symbols outside the hybrid hit interface. Keep
// this compatibility check at compilation, separate from the node reads
// that determine which data to bind.
const unsupportedCall =
  /\bobject_(?!(local_position|local_normal|local_point|matrix|matrix_inverse|normal_matrix)\()\w+\(/;
// Only for the program itself. A helper has no `m` and no `hit` but its own.
const unsupportedHit =
  /\bm\.(?!(mp|mt|spill)\b)|\bhit\.(?!(wp|op|n|ng|view|uv|t|b|uvd|time|bary|depth|power|inst|tri)\b)/;

function compileSurface(
  material: THREE.Material,
  on: NodeMaterialContext,
  combine: boolean,
  inline = false,
  partial?: TSLMaterial
): TSLMaterial {
  const source = material as unknown as Record<string, Node>;
  const builder = new HitBuilder(material, "hit", on.hybrid);
  builder.inlineLayouts = inline;
  builder.carries = on.particles !== undefined;
  builder.vertices = on.particles?.vertices === true;
  builder.translated = on.particles?.translated === true;
  const { instanced, named, getAttribute } = surfaceAttributes(builder, on);
  // Each slot's code, with what is written of its value after it: a block of the function.
  // A hit reads that from the record of the material.
  const mapped = on.hybrid && !!environmentTexture(material);
  const lines: string[] = [];
  const used: string[] = [];
  const dropped: CompiledNodeMaterial["dropped"] = [];
  const has = (slot: string) => source[slot] !== null && source[slot] !== undefined && !(slot === "envNode" && mapped);
  let discards = false;
  /** Builds one slot; null (and the slot in `dropped`, what it took given back) where it needs what a hit does not have. */
  const slotValue = (slot: string, type: string): string | null => {
    const check =
      slot === "colorNode" && on.hybrid && !on.particles && !final && has("opacityNode")
        ? (builder.colorCheck = new ColorCheck(source[slot]))
        : undefined;
    const flow = buildSlot(builder, slot, type, check ?? source[slot], getAttribute, check);
    if (!flow) {
      dropped.push({ slot, needs: builder.hit.missing, alternative: true });
      return null;
    }
    if (on.hybrid && flow.code.includes("fx.drop = true;")) discards = true;
    if (check) check.line = lines.length;
    used.push(slot);
    lines.push(
      `    // ${slot}\n${(flow.vars ?? "").replace(/^\t*/gm, "    ")}\n${flow.code.replace(/^\t+/gm, "    ")}`
    );
    return flow.result;
  };
  const write = (text: string) => {
    lines[lines.length - 1] += `\n    ${text}`;
  };

  // A material that shows a colour: a final colour (fragmentNode replaces the whole material, outputNode its result),
  // or the colour of a type no light falls on.
  // A plain NodeMaterial with lighting disabled displays diffuseColor.
  // A derived class can provide its own lighting, even with lights=false.
  const definition = material instanceof THREE.NodeMaterialInstance ? material.nodeMaterial : material;
  const plainColor =
    on.hybrid &&
    definition.constructor === THREE.NodeMaterial &&
    !source.lights &&
    !source.lightsNode &&
    !source.backdropNode &&
    !source.emissiveNode;
  const unlitType =
    plainColor ||
    source.isMeshBasicNodeMaterial === true ||
    source.isLineBasicNodeMaterial === true ||
    source.isPointsNodeMaterial === true ||
    source.isSpriteNodeMaterial === true;
  const slots = !on.hybrid
    ? SLOTS
    : source.isMeshPhongNodeMaterial
      ? PHONG_SLOTS
      : material instanceof THREE.MeshSSSNodeMaterial && material.thicknessColorNode
        ? SSS_SLOTS
        : HYBRID_SLOTS;
  const final = FINAL.find(has);
  // (three.js multiplies a colour node by the vertex colours where the material has `vertexColors`. A colour that is
  // shown takes them with its unit: the engine's unlit colour has them already.)
  const tinted = material.vertexColors === true;
  let shown = false;
  // A hybrid hit receives vertex and instance tints in the base row,
  // including the per-instance color when vertexColors is false.
  const litColor = (v: string) =>
    "o.base = (" +
    v +
    ").rgb * " +
    (on.hybrid ? "base.base" : "vertex_color(hit)") +
    ";\n    o.opacity = (" +
    v +
    ").a;";
  const combined =
    combine && !unlitType && !final
      ? slots.filter(([name]) => has(name) && (!partial || partial.used.includes(name)))
      : [];
  if (partial) dropped.push(...partial.dropped.filter(d => slots.some(([name]) => d.slot === name)));
  if (combined.length > 1) {
    const outputs = new SurfaceOutputs(source, combined);
    try {
      const flow = builder.flowAs(outputs, "float", hitInputs(builder), getAttribute);
      if (!builder.hit.missing.length && outputs.values.length === combined.length && !/\bdiscard\b/.test(flow.code)) {
        const body = combined.map(([slot, , lit], index) => {
          used.push(slot);
          const v = outputs.values[index]!;
          if (slot === "colorNode" && tinted) builder.hit.colors = true;
          const assignment = slot === "colorNode" && (tinted || on.hybrid) ? litColor(v) : lit(v, builder);
          return `    // ${slot}\n    ${assignment}`;
        });
        lines.push(
          `${(flow.vars ?? "").replace(/^\t*/gm, "    ")}\n${flow.code.replace(/^\t+/gm, "    ")}${body.join("\n")}`
        );
      }
    } catch {
      /* Retry the slots separately, including their diagnostics. */
    }
    if (!lines.length || builder.retryInline) {
      if (partial) return partial;
      if (builder.retryInline && !inline) return compileSurface(material, on, true, true);
      // First isolate failures with a clean builder. If e.g. the normal
      // needs screen derivatives, the other outputs may still share an
      // entire texture/atlas graph. Preserve their common subexpressions
      // instead of inlining that graph separately for every PBR channel.
      const separate = compileSurface(material, on, false, inline);
      const valid = combined.filter(([name]) => separate.used.includes(name));
      if (
        valid.length < 2 ||
        valid.length === combined.length ||
        separate.discards ||
        separate.rgbFallback ||
        on.particles
      )
        return separate;
      return compileSurface(material, on, true, inline, separate);
    }
  }
  let afterLighting = "";
  const replacesAlpha =
    on.hybrid && final === "outputNode" && !source.alphaTestNode && !source.maskNode && !(material.alphaTest > 0);
  if (final !== undefined) {
    const v = slotValue(final, "vec4");
    if (v !== null && final === "outputNode" && on.hybrid && builder.inputs.litOutput) {
      // Hold this flow until after the secondary BRDF. Its uniforms, maps,
      // attributes and helpers still belong to the same material program.
      afterLighting = lines.pop() + "\n    return " + v + ";";
    } else if (v !== null) {
      shown = true;
      // It replaces all that the material shows, the colors of vertices and copies as well, which a hybrid hit has in the
      // unit. That is one otherwise.
      const alpha = final === "fragmentNode" || replacesAlpha ? `\n    o.opacity = (${v}).a;` : "";
      write(shows(v, on.hybrid ? "" : undefined) + alpha);
    }
  }
  if (combined.length <= 1) {
    for (const [slot, type, lit] of slots) {
      if (!has(slot)) continue;
      if (
        shown &&
        (final === "fragmentNode" || replacesAlpha) &&
        slot !== "castShadowNode" &&
        slot !== "maskShadowNode"
      )
        continue;
      const colour = slot === "colorNode",
        opacity = slot === "opacityNode";
      // Under a final colour, and on an unlit type, only what cuts the surface out is the material's still: the
      // colour's alpha and the opacity. (three.js lights a material with an outputNode and throws the result away.)
      if (
        (shown || unlitType) &&
        !colour &&
        !opacity &&
        slot !== "maskNode" &&
        slot !== "alphaTestNode" &&
        slot !== "maskShadowNode" &&
        slot !== "castShadowNode"
      ) {
        if (unlitType && !shown)
          dropped.push({ slot, needs: ["a lit material (this type shows its colour, no light falls on it)"] });
        continue;
      }
      const v = slotValue(slot, type);
      if (v === null) continue;
      if (colour && shown) write(`o.opacity = (${v}).a;`);
      else if (colour && unlitType) {
        shown = true;
        write(`${shows(v)}\n    o.opacity = (${v}).a;`);
      } else if (colour && (tinted || on.hybrid)) {
        if (tinted) builder.hit.colors = true;
        write(litColor(v));
      } else write(lit(v, builder));
    }
  }
  let directLighting = "";
  const custom = on.hybrid && !shown && !unlitType && customLighting(material);
  if (custom) {
    const back = builder.keep();
    const stack = T.getCurrentStack();
    builder.hit.missing = [];
    try {
      directLighting = compileDirect((custom as Node).setupLightingModel(builder), builder, getAttribute);
    } catch (err) {
      builder.missing(`custom direct lighting (${failureDetail(err, 100)})`);
    } finally {
      T.setCurrentStack(stack);
    }
    if (builder.hit.missing.length) {
      dropped.push({ slot: "setupLightingModel", needs: builder.hit.missing });
      directLighting = "";
      back();
    } else {
      used.push("setupLightingModel");
    }
  }
  for (const slot of NO_SLOT) {
    if (on.hybrid && slot === "vertexNode" && (!on.particles || billboardAxes(material))) continue;
    if (on.hybrid && (slot === "lightsNode" || slots.some(([name]) => name === slot))) continue;
    if (source[slot] !== null && source[slot] !== undefined)
      dropped.push({ slot, needs: ["a slot a material function does not have"] });
  }
  const ownColor = builder.inputs.tint && !shown && !used.includes("colorNode");
  if (ownColor) {
    const color = T.uniform(new THREE.Color()).onObjectUpdate(
      ({ material: m }: { material: THREE.MeshStandardMaterial }) => m.color ?? WHITE
    );
    const { result } = builder.flowAs(color, "vec3", [], getAttribute);
    lines.push(`    // color\n    o.${unlitType ? "emissive" : "base"} *= ${result};`);
  }
  const tints = pointColors(builder, on, tinted, final, named, lines, dropped);
  // positionNode: the mesh's vertices moved in its own space, by a vertex function of the engine's skinning pass.
  // (Of quads that face the view it is where each quad is: the particle function's, below.)
  // For a hybrid view a vertexNode says it, which runs after the positionNode.
  const placing = on.hybrid && has("vertexNode") ? "vertexNode" : "positionNode";
  let vertex: TSLVertex | null = null;
  if (has(placing) && on.particles === undefined) {
    const needs: string[] = [];
    // A normal that no hit can evaluate, such as one of data by the number of the vertex, comes with the vertices.
    const normal = dropped.findIndex(d => d.slot === "normalNode");
    vertex = compileVertex(material, source[placing], needs, on.hybrid, normal >= 0);
    if (vertex === null) dropped.push({ slot: placing, needs, alternative: true });
    else if (vertex.normal && normal >= 0) {
      dropped.splice(normal, 1);
      used.push("normalNode");
      builder.approx("normalNode is evaluated at the vertices");
    }
  }
  let shadowVertex: TSLVertex | undefined;
  if (on.hybrid && has("castShadowPositionNode")) {
    const needs: string[] = [];
    shadowVertex =
      (source.castShadowPositionNode === source.positionNode && placing === "positionNode"
        ? vertex
        : compileVertex(material, source.castShadowPositionNode, needs, on.hybrid)) ?? undefined;
    if (!shadowVertex) dropped.push({ slot: "castShadowPositionNode", needs, alternative: true });
  }
  if (builder.retryInline) return partial ?? compileSurface(material, on, false, true);
  const surface = used.length > 0 || tints;
  if (vertex !== null) used.push(...["positionNode", "vertexNode"].filter(slot => slot === placing || (on.hybrid && has(slot))));
  // The placement of quads that face the view, with what the surface reads of each instance and of the object.
  const particle =
    on.particles === undefined
      ? null
      : compileParticle(material, on.particles, on.instanced, builder.hit.carried, used, dropped, on.hybrid);
  // Any other slot a material type has (a sprite's scaleNode, the physical material's clearcoatNode, mrtNode): said,
  // not passed over in silence.
  for (const slot in source) {
    const node = source[slot];
    if (!slot.endsWith("Node") || node == null || (on.hybrid && inactiveScatterSlot(material, slot))) continue;
    // TSL Fn is callable. Object-only enumeration silently lost shadow
    // callbacks. Receiving is evaluated by the camera's TSL lighting graph.
    if (
      on.hybrid &&
      (slot === "castShadowPositionNode" ||
        slot === "receivedShadowPositionNode" ||
        (slot === "receivedShadowNode" && typeof node === "function"))
    )
      continue;
    if (typeof node !== "function" && (typeof node !== "object" || node.isNode !== true)) continue;
    if (on.hybrid && slot === "mrtNode") {
      // Extra attachments are evaluated by the real MRT pass. A replacement
      // for output itself may change the color expected in a reflection.
      if (node.has?.("output")) dropped.push({ slot, needs: ["camera-only material MRT color"] });
      continue;
    }
    if (on.hybrid && slot === "contextNode") {
      dropped.push({ slot, needs: ["material-local camera context at a secondary hit"] });
      continue;
    }
    if (
      slots.some(([known]) => known === slot) ||
      NO_SLOT.includes(slot) ||
      FINAL.includes(slot) ||
      slot === "positionNode" ||
      (particle !== null && PLACEMENT.includes(slot))
    )
      continue;
    dropped.push({ slot, needs: ["a slot the compiler does not know"] });
  }

  const { name, code, helpers, mask, rename } = surfaceCode(
    builder,
    lines,
    used,
    surface,
    discards,
    afterLighting,
    directLighting
  );
  const hit = builder.hit;
  const params = paramsOf(builder);
  const fields = builder.fields;
  // A later opacity or shadow graph can read a variable assigned in RGB.
  // Reject the entire approximation if that dependency was discovered.
  if (builder.colorCheck?.footprint && !builder.colorCheck.safe) {
    return compileSurface(material, { ...on, hybrid: { ...on.hybrid, surfaceFootprint: "levels" } }, false, inline);
  }
  const rgbFallback =
    builder.colorCheck?.safe &&
    !used.includes("colorNode") &&
    used.includes("opacityNode") &&
    ["alphaTestNode", "maskNode", "maskShadowNode", "castShadowNode"].every(slot => !has(slot) || used.includes(slot));
  if (rgbFallback) builder.approx("standard material RGB with independent opacityNode coverage");
  if (afterLighting) afterLighting = rename(afterLighting);
  if (directLighting) directLighting = rename(directLighting);
  const hybridSurface =
    !!on.hybrid &&
    surface &&
    !instanced.length &&
    !unsupportedCall.test(code + helpers + afterLighting + directLighting) &&
    !unsupportedHit.test(code + afterLighting + directLighting);
  const { uv, tangentFrame, normal, instanceIndex, time, particleDepth, tint } = builder.inputs;
  return {
    name,
    hybridSurface,
    inputs: { uv, tangentFrame, normal, instanceIndex, time, particleDepth, tint },
    ...(ownColor && { ownColor: true }),
    ...(builder.bindingsUsed && { bindings: builder.bindingsUsed }),
    code,
    helpers,
    params,
    ...(discards ? { discards: true } : {}),
    ...(builder.cameraUpdates && { cameraUpdates: true }),
    ...(afterLighting && { afterLighting }),
    ...(mask && { coverageCode: "    let hit = i;\n" + rename(mask) }),
    ...(rgbFallback && { rgbFallback: true }),
    ...(directLighting && { directLighting }),
    ...(on.hybrid && { attributes: builder.attributes, perObject: builder.perObject }),
    ...(builder.storage.length && { storage: builder.storage }),
    get textures() {
      for (let i = 0; i < fields.length; i++) if (fields[i]) hit.textures[i] = fields[i].value;
      return hit.textures;
    },
    used,
    dropped,
    approximations: hit.approximations,
    shown,
    surface,
    vertex,
    ...(shadowVertex && { shadowVertex }),
    vertexColors: hit.colors,
    instanced,
    particle,
  };
}

/**
 * `PathTracedRenderer` with node materials compiled: what an application written for three.js's `WebGPURenderer`
 * (`three/webgpu`) makes in its place. `nodeMaterials: null` in its parameters turns the compiler off.
 */
export class PathTracedRenderer extends PathRenderer {
  constructor(parameters: PathTracedRendererParameters = {}) {
    super({ nodeMaterials: compileNodeMaterial, ...parameters });
  }
}
