// Vertex and particle placement share the surface compiler's binding rules
// but have their own inputs and parameter blocks.
import * as THREE from "three/webgpu";
import { pointLens, pointSize, pointsDrawn } from "./points.ts";
import { spriteQuad } from "./sprites.ts";
import type { CompiledNodeMaterial, CompiledParticleFunction, NodeMaterialContext } from "./types.ts";
import { OverrideContext, T, buildFailure, type Flow, type Node } from "./tsl-compat.ts";
import { HitBuilder, fnv1a, block } from "./tsl-builder.ts";
import { ownNames } from "./tsl-names.ts";
import {
  VERTEX_ATTRIBUTES,
  expression,
  placeInputs,
  vertexInputs,
  PART_PARAMS,
  particleInputs,
  toFloats,
  PART,
  type Carried,
  type Row,
} from "./tsl-inputs.ts";
import { paramsOf } from "./tsl-bindings.ts";

export type TSLVertex = NonNullable<CompiledNodeMaterial["vertex"]> & {
  readonly inputs: {
    readonly uv: boolean;
    readonly normal: boolean;
    readonly restPosition: boolean;
    readonly restNormal: boolean;
    readonly time: boolean;
  };
};

export type TSLParticle = CompiledParticleFunction & {
  readonly inputs: { readonly time: boolean };
  /** How many vec4s of the parameters it reads. */
  readonly slots: number;
};

type MeshNodes = THREE.Material & { normalNode?: Node; positionNode?: Node; vertexNode?: Node };

/** The material's normalNode, which the graph of the position can set as it is set up. So this has to come after it. */
class VertexNormal extends THREE.Node {
  private readonly material: MeshNodes;
  constructor(material: MeshNodes) {
    super("vec3");
    this.material = material;
  }
  override setup(): Node {
    return this.material.normalNode ?? T.expression("vert.n", "vec3");
  }
}

/** A normal in view space is taken from the mesh's own space by this. Without it the normal stays in the latter. */
const ownSpace = expression("mat4x4f(1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1)", "mat4", "viewNormal");

type Frame = { object: THREE.Object3D; camera: THREE.Camera };
type MatrixUniform = { value: THREE.Matrix4 };

/** The projection of the camera without the jitter of its pixels, so that vertices rest while the camera does. */
const centred = ({ camera }: Frame, { value }: MatrixUniform) => {
  value.copy(camera.projectionMatrix).elements.fill(0, 8, 10);
  return value;
};
const projection = T.uniform(new THREE.Matrix4()).onRenderUpdate(centred);
const projectionInverse = T.uniform(new THREE.Matrix4()).onRenderUpdate((frame: Frame, self: MatrixUniform) =>
  centred(frame, self).invert()
);
/** Not zero for a perspective, which has the distance in the fourth component. */
const perspective = T.uniform(0).onRenderUpdate(({ camera }: Frame) => camera.projectionMatrix.elements[11]);
const world = new THREE.Matrix4();
/** From x, y and distance on the screen to the space of the object. */
const fromScreen = T.uniform(new THREE.Matrix4()).onObjectUpdate(({ object, camera }: Frame, { value }: MatrixUniform) => {
  const p = camera.projectionMatrix.elements;
  value.makeScale(1 / p[0]!, 1 / p[5]!, 1 / (p[11] || p[10]!));
  if (!p[11]) value.setPosition(-p[12]! / p[0]!, -p[13]! / p[5]!, -p[14]! / p[10]!);
  value.premultiply(camera.matrixWorld).premultiply(world.copy(object.matrixWorld).invert());
});

/**
 * Where a vertexNode shows a vertex, in the object's own space. It runs after the positionNode. The third component of
 * its result only orders what is drawn, and far away it is not exact. So the distance is taken from the fourth.
 */
const placedOnScreen = ({ positionNode, vertexNode }: MeshNodes): Node =>
  T.Fn(() => {
    let local = T.positionLocal;
    if (positionNode) {
      local = T.property("vec3");
      local.assign(positionNode);
    }
    const inputs = new Map([
      ...(positionNode ? placeInputs(() => local) : []),
      [T.cameraProjectionMatrix, () => projection],
      [T.cameraProjectionMatrixInverse, () => projectionInverse],
      [T.modelViewProjection, () => projection.mul(T.vec4(T.positionView, 1)).toVar()],
    ]);
    const clip = T.vec4(new OverrideContext(inputs, vertexNode)).toVar();
    return fromScreen.mul(T.vec4(clip.xy, T.select(perspective.notEqual(0), clip.w, clip.z), 1)).xyz;
  })();

/**
 * A node material's positionNode as a vertex function (skin.wgsl `vf_<name>`): the body that sets `p`, the corner's
 * new position in the mesh's own space, from `i: VertIn` and the function's parameters `mp`. Null, with what it
 * needed in `needs`, where it reads what a vertex function is not given.
 *
 * `normals`: with the material's normalNode, which then has to be one that the vertex stage can compute. A
 * positionNode that sets the normalNode itself has it in any case, if it can.
 *
 * Its vertexNode too, for the hybrid pass. The camera draws with the vertexNode itself.
 */
export function compileVertex(
  material: THREE.Material,
  node: Node,
  needs: string[],
  hybrid?: NodeMaterialContext["hybrid"],
  normals = false
): TSLVertex | null {
  const fields: MeshNodes = material, before = fields.normalNode;
  const withNormal = () => vertexFunction(material, node, [], hybrid, true);
  let made = normals ? withNormal() : null;
  if (!made?.normal) made = vertexFunction(material, node, needs, hybrid);
  if (!made || fields.normalNode === before) return made;
  // The camera still needs a graph that writes to the material, and rays the normal that it has written.
  const lit = made.normal ? made : withNormal();
  return { ...(lit?.normal ? lit : made), writesVaryings: true };
}

function vertexFunction(
  material: THREE.Material,
  node: Node,
  needs: string[],
  hybrid?: NodeMaterialContext["hybrid"],
  normals = false
): TSLVertex | null {
  const builder = new HitBuilder(material, "vertex", hybrid);
  const onScreen = !!hybrid && node === (material as MeshNodes).vertexNode;
  if (onScreen) node = placedOnScreen(material);
  if (normals) {
    builder.normalSpace = ownSpace;
    const position = node;
    node = T.Fn(() => {
      const moved = T.property("vec3");
      moved.assign(position);
      T.expression("normalOut", "vec3").assign(new VertexNormal(material));
      return moved;
    })();
  }
  builder.mp = hybrid ? "motion.params" : "mp";
  const getAttribute = (name: string): Node => {
    if (hybrid && (name === "position" || name === "normal")) {
      return name === "position"
        ? expression("vert.restP", "vec3", "restPosition")
        : expression("vert.restN", "vec3", "normal", "restNormal");
    }
    const a = VERTEX_ATTRIBUTES[name];
    if (!a) {
      const extra = builder.extra(name);
      if (extra) return extra;
    }
    if (a) return expression(...a);
    builder.missing(`the vertex attribute "${name}"`);
    return T.expression("vec4<f32>(0.0)", "vec4");
  };
  let flow: Flow | null = null;
  try {
    flow = builder.flowAs(node, "vec3", vertexInputs(builder, material), getAttribute);
  } catch (err) {
    builder.missing(buildFailure(err));
  }
  if (onScreen && !builder.hit.params.some(p => p.uniform.node === projection))
    builder.missing("a place in the world (the program does not use the projection of the camera)");
  if (builder.hit.missing.length > 0 || flow === null) {
    needs.push(...builder.hit.missing);
    return null;
  }
  let helpers: string = builder.helpers();
  // (`vert`, not `i`: three.js names a loop's counter `i`. A program can write to its `positionLocal`.)
  let body = `    var vert = i;\n${(flow.vars ?? "").replace(/^\t*/gm, "    ")}\n${flow.code.replace(/^\t+/gm, "    ")}    p = ${flow.result};\n`;
  const types = builder.gpuReads.map(r => r.name + r.space + r.type).join();
  const name = `tslv_${fnv1a(body + helpers + types)}`;
  const own = ownNames(helpers, name);
  helpers = own.helpers;
  body = own.rename(body);
  const { uv, normal: normalInput, restPosition, restNormal, time } = builder.inputs;
  return {
    name,
    inputs: { uv, normal: normalInput, restPosition, restNormal, time },
    code: body,
    helpers,
    params: paramsOf(builder),
    ...(hybrid && builder.writesVaryings && { writesVaryings: true }),
    ...(normals && builder.inputs.viewNormal && { normal: true }),
    ...(hybrid && {
      parameterSlots: Math.max(8, builder.hit.slots.length),
      resources: builder.gpuReads.map(r => ({ ...r, type: own.rename(r.type) })),
      perObject: builder.perObject,
      attributes: builder.attributes,
    }),
  };
}

/** The slots of a sprite node material that say where its quads are: a particle function's (`sizeNode`: a points material's). */
// Accept the exact sum of a mesh corner and an instance-wide expression.
// compileParticle independently rejects per-vertex terms in that expression.
export function translatedOffset(material: THREE.Material) {
  if (!(material instanceof THREE.MeshBasicNodeMaterial)) return;
  const local = material.positionNode as Node;
  const corner = (n: Node) => n === T.positionGeometry || n === T.positionLocal;
  if (local?.op === "+") return corner(local.aNode) ? local.bNode : corner(local.bNode) ? local.aNode : undefined;
}

// Recognize the actual r187 TSL entry point, never arbitrary shader text.
export function billboardAxes(material: THREE.Material) {
  const node = (material as unknown as Record<string, Node>).vertexNode;
  if (!node?.shaderNode || node.shaderNode !== T.billboarding?.shaderNode) return;
  const input = node.rawInputs?.[0] ?? {};
  const { horizontal = true, vertical = false, horizontalRotation = false, position = null } = input;
  if (![horizontal, vertical, horizontalRotation].every(x => typeof x === "boolean")) return;
  const facing = horizontalRotation
    ? "normalize(vec3f(i.cam.z - q_at.z, 0.0, q_at.x - i.cam.x))"
    : horizontal
      ? "cross(i.fwd,i.up)"
      : "normalize(i.matrix[0].xyz)";
  const up = horizontalRotation ? "vec3f(0,1,0)" : vertical ? "i.up" : "normalize(i.matrix[1].xyz)";
  // r187 derives the implicit center by subtracting the original corner
  // from positionWorld. Strip that exact term, leaving an emitter-local
  // translation. Other per-vertex transforms cannot place a quad as a unit.
  const translation = position === null ? translatedOffset(material) : undefined;
  return { facing, up, position, translation };
}

export const PLACEMENT = ["positionNode", "scaleNode", "rotationNode", "sizeNode"];

/** Half of what the renderer draws to, across and up, in three.js's logical units: a point's size is in them. */
const HALF_SCREEN = T.uniform(new THREE.Vector2(1, 1)).onRenderUpdate(
  ({ renderer }: { renderer: { getSize(v: THREE.Vector2): THREE.Vector2 } }, self: { value: THREE.Vector2 }) => {
    renderer.getSize(self.value).multiplyScalar(0.5);
  }
);

/** The camera's projection across and up, and whether it is a perspective (points.ts `pointLens`). */
const LENS = T.uniform(new THREE.Vector3(1, 1, 1)).onRenderUpdate(
  ({ camera }: { camera: THREE.Camera }, self: { value: THREE.Vector3 }) => {
    pointLens(camera, self.value);
  }
);

/** The points drawn of a `THREE.Points`' geometry, from one up to another (its `drawRange`): the object's. */
const DRAWN = T.uniform(new THREE.Vector2(0, 0)).onObjectUpdate(
  ({ object }: { object: THREE.Points }, self: { value: THREE.Vector2 }) => {
    const d = pointsDrawn(object.geometry);
    self.value.set(d.first, d.end);
  }
);

/**
 * A sprite node material's vertex stage as a particle function (particles.wgsl `pf_<name>`): where three.js puts the
 * quad of each instance, by the material's positionNode (in the object's space), scaleNode (times the object's
 * scale) and rotationNode (the material's `rotation` without one), in the plane of the view. `carried`: what the
 * material's surface reads of an instance or of the object, which the function writes into the particle's custom
 * floats. A slot that needs what the function is not given is dropped: the quad is placed without it.
 *
 * A points node material's (`on.points`) quad has a size in pixels instead: its sizeNode or the material's `size`,
 * times the scaleNode, in the renderer's logical pixels; with `sizeAttenuation`, under a perspective camera, times
 * half the renderer's height over the depth along the view, as three.js has it from its WebGL renderer (so a size
 * of 1 spans the tangent of half the view's angle, at any distance). What a pixel spans in the world is the
 * camera's projection's to say, not the engine's output's: the size is three.js's whatever resolution is traced.
 * The quad is turned by a rotationNode only, before it is sized (three.js turns the corner, then scales it along
 * the screen's axes), and the object's scale is not its.
 */
export function compileParticle(
  material: THREE.Material,
  on: NonNullable<NodeMaterialContext["particles"]>,
  instanced: Record<string, number> | undefined,
  carried: Carried[],
  used: string[],
  dropped: CompiledNodeMaterial["dropped"],
  hybrid?: NodeMaterialContext["hybrid"]
): TSLParticle {
  const source = material as unknown as Record<string, Node>;
  const builder = new HitBuilder(material, "particle", hybrid);
  builder.mp = PART_PARAMS;
  builder.carries = !!hybrid;
  const getAttribute = (name: string): Node => {
    if (hybrid) {
      const v = builder.extra(name);
      if (v) return v;
    }
    const size = instanced?.[name];
    if (size !== undefined && size >= 1 && size <= 4) {
      const type = ["float", "vec2", "vec3", "vec4"][size - 1]!;
      return T.expression(builder.row(name, type), type);
    }
    builder.missing(
      `the vertex attribute "${name}" (a value of each corner: a particle function places the quad whole)`
    );
    return T.expression("vec4<f32>(0.0)", "vec4");
  };
  // Each value in a block of its own (three.js's names are a block's), written to a variable of the function.
  const blocks: string[] = [];
  const value = (node: Node, type: string, write: (v: string) => string, needs: string[] = []): boolean => {
    const back = builder.keep();
    builder.hit.missing = [];
    let flow: Flow | null = null;
    try {
      flow = builder.flowAs(node, type, particleInputs(builder), getAttribute);
    } catch (err) {
      builder.missing(buildFailure(err));
    }
    if (builder.hit.missing.length > 0 || flow === null) {
      needs.push(...builder.hit.missing);
      back();
      return false;
    }
    blocks.push(
      `${block(`${(flow.vars ?? "").replace(/^\t*/gm, "    ")}\n${flow.code.replace(/^\t+/gm, "    ")}\n    ${write(flow.result)}`)}\n`
    );
    return true;
  };
  const slot = (name: string, node: Node, type: string, write: (v: string) => string) => {
    const needs: string[] = [];
    if (value(node, type, write, needs)) used.push(name);
    else dropped.push({ slot: name, needs, alternative: true });
  };
  const has = (name: string) => source[name] !== null && source[name] !== undefined;
  const vertices = on.vertices === true;
  builder.vertices = vertices;
  const axes = hybrid && !vertices ? billboardAxes(material) : undefined;
  const translation = on.translated ? translatedOffset(material) : axes?.translation;
  const placed =
    has("positionNode") &&
    (slot("positionNode", T.vec3(translation ?? source.positionNode), "vec3", v => `q_position = ${v};`),
    used.includes("positionNode"));
  // (A point of a `THREE.Points` is where its vertex is, unless a positionNode says.)
  const nativePoint = !!hybrid && vertices;
  if (axes) {
    if (axes.position !== null) slot("vertexNode", T.vec3(axes.position), "vec3", v => `q_position = ${v};`);
    else used.push("vertexNode");
  }
  if (!placed && vertices)
    value(
      hybrid ? getAttribute("position") : T.expression(builder.row("position", "vec3"), "vec3"),
      "vec3",
      v => `q_position = ${v};`
    );
  // WebGPU point-list draws one physical pixel. The size, rotation and
  // scale nodes only run on PointsNodeMaterial's billboard branch in r187.
  if (nativePoint)
    for (const slot of ["scaleNode", "rotationNode", "sizeNode"]) {
      if (has(slot))
        dropped.push({ slot, needs: ["WebGPU point-list ignores quad sizing. Use Sprite with PointsNodeMaterial."] });
    }
  if (!nativePoint && has("scaleNode")) slot("scaleNode", T.vec2(source.scaleNode), "vec2", v => `q_scale = ${v};`);
  const points = !nativePoint && on.points === true;
  const attenuated = (material as unknown as { sizeAttenuation?: boolean }).sizeAttenuation !== false;
  // (Without a rotationNode, or where it could not be built: the material's `rotation`, as three.js has it. A points
  // material's quad is turned by a node only.)
  const turned =
    !nativePoint &&
    has("rotationNode") &&
    (slot("rotationNode", T.float(source.rotationNode), "float", v => `q_turn = ${v};`), used.includes("rotationNode"));
  if (!on.translated && !axes && !nativePoint && !turned && !points)
    value(T.float(T.materialRotation), "float", v => `q_turn = ${v};`);
  if (points) {
    const sized =
      has("sizeNode") &&
      (slot("sizeNode", T.vec2(source.sizeNode), "vec2", v => `q_pixels = ${v};`), used.includes("sizeNode"));
    if (!sized) value(T.vec2(T.materialPointSize), "vec2", v => `q_pixels = ${v};`);
    value(HALF_SCREEN, "vec2", v => `q_screen = ${v};`);
    value(LENS, "vec3", v => `q_lens = ${v};`);
  }
  if (vertices && !nativePoint) value(DRAWN, "vec2", v => `q_drawn = ${v};`);
  // The point the quad is held at (a sprite's `center`), and the quad's extent where it is a geometry's.
  if (on.center) value(T.reference("center", "vec2"), "vec2", v => `q_center = ${v};`);
  if (on.rect) {
    const quadBounds = hybrid ? new THREE.Box3() : null;
    const rect = T.uniform(new THREE.Vector4(-0.5, -0.5, 0.5, 0.5)).onObjectUpdate(
      ({ object }: { object: THREE.Mesh | null }, self: { value: THREE.Vector4 }) => {
        const g = object?.geometry;
        if (!g) return;
        // A hybrid quad was validated from its four current corners. Do not
        // mutate or depend on a potentially stale application bounding box.
        if (!quadBounds && g.boundingBox === null) g.computeBoundingBox();
        const b =
          quadBounds?.setFromBufferAttribute(g.getAttribute("position") as THREE.BufferAttribute) ?? g.boundingBox!;
        if (b.isEmpty()) self.value.set(-0.5, -0.5, 0.5, 0.5);
        else self.value.set(b.min.x, b.min.y, b.max.x, b.max.y);
      }
    );
    value(rect, "vec4", v => `q_rect = ${v};`);
  }
  // What the surface reads of the instance or the object: the same nodes, built here, into the custom floats.
  for (const c of carried) {
    const needs: string[] = [];
    const ok = value(
      c.source,
      c.type,
      v =>
        `let q_value = ${v};\n${toFloats(c.type, "q_value")
          .map((f, k) => `    q_custom.${"xyzw"[c.at + k]} = ${f};`)
          .join("\n")}`,
      needs
    );
    // (The surface built it; a particle function is given less of some things, and says so: the surface reads zero.)
    if (!ok) dropped.push({ slot: "what the surface reads of each instance or object", needs, alternative: true });
  }
  let helpers: string = builder.helpers();
  // A sprite's unit is the object's scale; a point's is pixels (points.ts `pointSize`).
  const sized = nativePoint
    ? { size: "i.diameter", onScreen: "i.pixelDepth" }
    : points
      ? pointSize({
          pixels: "q_pixels * q_scale",
          screen: "q_screen",
          lens: "q_lens",
          attenuated: attenuated ? "true" : "false",
        })
      : {
          size: "vec2<f32>(length(i.matrix[0].xyz), length(i.matrix[1].xyz)) * q_scale",
          onScreen: attenuated ? "false" : hybrid ? "i.perspective" : "true",
        };
  let body =
    `    let ${PART} = i;\n    let ${PART_PARAMS} = p;\n    var q_position = vec3<f32>(0.0);\n    var q_scale = vec2<f32>(1.0);\n    var q_turn = 0.0;\n    var q_center = vec2<f32>(0.5);\n    var q_rect = vec4<f32>(-0.5, -0.5, 0.5, 0.5);\n    var q_custom = vec4<f32>(0.0);\n${points ? "    var q_pixels = vec2<f32>(1.0);\n    var q_screen = vec2<f32>(1.0);\n    var q_lens = vec3<f32>(1.0);\n" : ""}${vertices && !nativePoint ? "    var q_drawn = vec2<f32>(0.0);\n" : ""}${blocks.join("")}` +
    (on.translated
      ? `    o.center = q_position;
    o.visible = true;
`
      : axes
        ? `    let q_at = ${axes.position !== null ? "q_position" : axes.translation ? "(i.matrix * vec4f(q_position,1.0)).xyz" : "i.pivot"};
    let q_right = ${axes.facing} * length(i.matrix[0].xyz);
    let q_up = ${axes.up} * length(i.matrix[1].xyz);
    o.center = q_at + q_right * (q_rect.x+q_rect.z)*0.5 + q_up * (q_rect.y+q_rect.w)*0.5;
    o.u = q_right * (q_rect.z-q_rect.x)*0.5;
    o.v = q_up * (q_rect.w-q_rect.y)*0.5;
    o.visible = true;
`
        : `    let q_at = (i.matrix * vec4<f32>(q_position, 1.0)).xyz;\n` +
          spriteQuad({
            at: "q_at",
            turn: "q_turn",
            size: sized.size,
            onScreen: sized.onScreen,
            offset: "0.5 * (q_rect.xy + q_rect.zw) - (q_center - vec2<f32>(0.5))",
            extent: "q_rect.zw - q_rect.xy",
            sizedAfter: points,
            ...(vertices && !nativePoint ? { visible: "f32(i.index) >= q_drawn.x && f32(i.index) < q_drawn.y" } : {}),
          })) +
    `    o.custom = q_custom;\n`;
  const name = `tslp_${fnv1a(body + helpers)}`;
  const own = ownNames(helpers, name);
  helpers = own.helpers;
  body = own.rename(body);

  const rows = builder.hit.rows;
  const count = builder.hit.rowsUsed.length;
  /** The buffer attribute a row is read from on an object: the node's own, or the geometry's by name. */
  const attributeOf = (
    r: Row,
    object: THREE.Object3D
  ): { get(k: number, c: number): number; count: number; version: number } | null => {
    if (typeof r.source === "string") {
      const a = (object as THREE.Mesh).geometry?.getAttribute(r.source) as THREE.BufferAttribute | undefined;
      return a ? { get: (k, c) => a.getComponent(k, c), count: a.count, version: a.version } : null;
    }
    const n = r.source;
    const a = (n.attribute ?? (n.value?.isBufferAttribute === true ? n.value : null)) as
      | THREE.BufferAttribute
      | THREE.InterleavedBufferAttribute
      | null;
    if (a !== null)
      return {
        get: (k, c) => a.getComponent(k, c),
        count: a.count,
        version:
          (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute === true
            ? (a as THREE.InterleavedBufferAttribute).data.version
            : (a as THREE.BufferAttribute).version,
      };
    // (An array given as it is: `stride` numbers an instance, the value `offset` into them.)
    const array = n.value as ArrayLike<number> | null;
    if (array === null || typeof array.length !== "number") return null;
    const stride = n.bufferStride || r.size;
    return {
      get: (k, c) => array[k * stride + n.bufferOffset + c] ?? 0,
      count: Math.floor(array.length / stride),
      version: 0,
    };
  };
  return {
    name,
    code: body,
    helpers,
    params: paramsOf(builder),
    slots: builder.hit.slots.length,
    inputs: { time: builder.inputs.time },
    ...(hybrid && { attributes: builder.attributes }),
    rows: count,
    data(object, particles, element) {
      const out = new Float32Array(particles * count * 4);
      for (const r of rows) {
        const a = attributeOf(r, object);
        if (a === null) continue;
        for (let k = 0; k < particles; k++) {
          const e = element ? element(k) : k;
          if (!(e >= 0 && e < a.count)) continue;
          for (let c = 0; c < r.size; c++) out[(k * count + r.row) * 4 + r.at + c] = a.get(e, c);
        }
      }
      return out;
    },
    dataVersion(object) {
      return rows.map(r => attributeOf(r, object)?.version ?? -1).join(",");
    },
    own: points || PLACEMENT.some(has) || carried.length > 0,
  };
}
