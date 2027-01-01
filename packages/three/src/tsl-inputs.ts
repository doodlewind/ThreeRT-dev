// Map Three's built-in nodes onto the inputs available at a hit, a vertex
// or a particle. These maps are per compilation, never shared between runs.
import * as THREE from "three/webgpu";
import { OverrideContext, T, type Node } from "./tsl-compat.ts";
import type { HitBuilder } from "./tsl-builder.ts";
import { drawnCorners, drawnTriangle } from "./virtual/drawn.ts";

type Input = keyof HitBuilder["inputs"];
type Expression = [code: string, type: string, ...reads: Input[]];

// Setup and analysis can visit a node that is never emitted. Record reads
// in generate(), in the same builder transaction as its texture bindings.
class InputRead extends THREE.ExpressionNode {
  readonly reads: Input[];
  constructor(code: string, type: string, ...reads: Input[]) {
    super(code, type);
    this.reads = reads;
  }
  override generate(builder: HitBuilder, output?: string | null) {
    for (const key of this.reads) builder.inputs[key] = true;
    return super.generate(builder, output);
  }
}

export function expression(...args: Expression): Node {
  return args.length > 2 ? new InputRead(...args) : T.expression(args[0], args[1]);
}

const e =
  (...args: Expression) =>
  () =>
    expression(...args);
export const quadPosition = e("vec3f(hit.uv.x-0.5,0.5-hit.uv.y,0)", "vec3", "uv");

/**
 * The vertex attributes a hit carries (`hit` is the function's `i`). The engine keeps a mesh's uv with v down (it
 * turns three.js's over when it takes the mesh in, and a texture with it): three.js's own is 1 - v of it.
 */
export const ATTRIBUTES: Record<string, Expression> = {
  uv: ["vec2<f32>(hit.uv.x, 1.0 - hit.uv.y)", "vec2", "uv"],
  // The mesh's own position and normal: the hit's, taken back to the object's space by the object's matrix (the
  // kernel's `object_local_...`; a scene with a function that calls them keeps each object's matrix).
  position: ["object_local_position(hit)", "vec3"],
  normal: ["object_local_normal(hit)", "vec3", "normal"],
  // The geometry's vertex colours (the kernel's `vertex_color`; the renderer has the mesh carry them).
  color: ["vertex_color(hit)", "vec3"],
};

/**
 * `position` or `normal` as the geometry of the mesh has it. (three.js also asks for the type of a value that a
 * program does not read: what the read takes is taken where it is written.)
 */
export class GeometryRead extends THREE.Node {
  readonly attribute: "position" | "normal";
  constructor(attribute: "position" | "normal") {
    super("vec3");
    this.attribute = attribute;
  }
  override generate(builder: HitBuilder) {
    const node = builder.original(this.attribute) ?? expression(...ATTRIBUTES[this.attribute]!);
    return node.build(builder, "vec3");
  }
}

/** three.js's texture coordinate -> the engine's, for a lookup (a helper of the function that samples a texture). */
export const TO_ENGINE_UV = "fn engine_uv ( uv : vec2<f32> ) -> vec2<f32> { return vec2<f32>( uv.x, 1.0 - uv.y ); }\n";

/**
 * Where a point of a `THREE.Points` is in its object's space: the particle's centre (the pivot the engine gives a
 * hit on a particle) taken back by the object's matrix. A helper of the function that reads it, as the kernel's
 * `object_local_position` is of the hit's own place.
 */
export const POINT_PLACE = "fn point_place ( i : MatIn ) -> vec3<f32> { return object_local_point( i, i.op ); }\n";

/** The matrix of the object itself, without that of an instance. */
const objectMatrix: Node = T.uniform(new THREE.Matrix4()).onObjectUpdate(
  ({ object }: { object: THREE.Object3D }) => object.matrixWorld
);

/** What takes a normal from the object's space: a ray has no view space, so to the world's. */
export const normalViewMatrix = (builder: HitBuilder): Node =>
  T.Fn(() =>
    builder.has("instances")
      ? T.modelWorldMatrixInverse.transpose()
      : T.expression("transpose(object_matrix_inverse(hit))", "mat4")
  )();

/** `normalLocal` as the vertex stage leaves it: of the pose, and turned by the matrix of the instance. */
export function vertexNormal(builder: HitBuilder): Node {
  const normal = expression("object_local_normal(hit)", "vec3", "normal");
  if (!builder.has("instances")) return normal;
  return T.mat3(objectMatrix)
    .transpose()
    .mul(T.expression("object_normal_matrix(hit)", "mat3").mul(normal))
    .normalize();
}

/** What the vertex stage of three.js has of a vertex whose `positionLocal` is `local`. */
export const placeInputs = (local: () => Node): [Node, () => Node][] => [
  [T.positionLocal, local],
  [T.positionWorld, () => T.modelWorldMatrix.mul(T.vec4(local(), 1)).xyz],
  [T.positionWorldDirection, () => T.modelWorldMatrix.mul(T.vec4(local(), 0)).xyz.normalize()],
  [T.modelViewMatrix, () => T.cameraViewMatrix.mul(T.modelWorldMatrix)],
  [T.positionView, () => T.cameraViewMatrix.mul(T.vec4(T.positionWorld, 1)).xyz],
  [T.positionViewDirection, () => T.positionView.negate().normalize()],
];

/** `positionLocal` as the vertex stage leaves it: where the hit is, by the matrix of the object itself. */
function vertexPosition(builder: HitBuilder): Node {
  // A `vertexNode` moves the vertices on the screen only. Its values are what they were before.
  const { vertexNode, positionNode } = builder.material as THREE.NodeMaterial;
  const before = vertexNode && !builder.has("instances") && !builder.has("pose") && builder.original("position");
  if (before) return positionNode ? new OverrideContext(positionInputs(builder), positionNode) : before;
  if (!builder.has("instances")) return T.expression("object_local_position(hit)", "vec3");
  return T.modelWorldMatrixInverse.mul(T.vec4(T.expression("hit.wp", "vec3"), 1)).xyz;
}

/** What a `positionNode` finds. (With a pose or an instance a hit only knows the place that the vertex has after it.) */
export function positionInputs(builder: HitBuilder): Map<Node, () => Node> {
  const placed = () => builder.has("instances") || builder.has("pose");
  return new Map([
    [T.positionLocal, () => (!placed() && builder.original("position")) || vertexPosition(builder)],
    [T.normalLocal, () => vertexNormal(builder)],
  ]);
}

/** What a `vertexNode` finds at a hit. View space has the axes of the world there, and there is no screen. */
export function screenInputs(builder: HitBuilder): Map<Node, () => Node> {
  const axes = [T.vec4(1, 0, 0, 0), T.vec4(0, 1, 0, 0), T.vec4(0, 0, 1, 0)];
  return new Map([
    ...positionInputs(builder),
    ...placeInputs(() => vertexPosition(builder)),
    [T.cameraViewMatrix, () => T.mat4(...axes, T.vec4(T.cameraPosition.negate(), 1))],
    [T.cameraProjectionMatrix, () => T.mat4(...axes, T.vec4(0, 0, 0, 1))],
    [T.modelViewProjection, () => T.vec4(T.positionView, 1).toVar()],
  ]);
}

/** three.js's standard surface inputs -> what the path tracer knows at a hit. */
export function hitInputs(builder: HitBuilder, afterLighting = false): [Node, () => Node][] {
  // The matrix at a hit is that of the instance and the object. three.js keeps the object's own.
  const object = (hit: () => Node, own: () => Node) => () => (builder.has("instances") ? own() : hit());
  const list: [string, () => Node][] = [
    // (A point of a `THREE.Points` is one vertex: what three.js has of it is the same all over its quad, and its
    // place the particle's centre, which the engine gives a hit on a particle as the object's pivot.)
    [
      "positionWorld",
      builder.hybrid && !builder.carries && (builder.material as THREE.NodeMaterial).vertexNode
        ? () => T.modelWorldMatrix.mul(T.vec4(vertexPosition(builder), 1)).xyz
        : e(builder.vertices === true ? "hit.op" : "hit.wp", "vec3"),
    ],
    ["normalWorld", e("hit.n", "vec3", "normal")],
    ...(builder.hybrid
      ? ([
          ["screenSize", e("vec2f(textureDimensions(depth))", "vec2")],
          ["viewportSize", e("vec2f(textureDimensions(depth))", "vec2")],
          ["reflectVector", e("reflect(-hit.view, hit.n)", "vec3", "normal")],
          ["TBNViewMatrix", e("mat3x3f(hit.t, hit.b, hit.n)", "mat3", "tangentFrame", "normal")],
          ["tangentViewFrame", e("hit.t", "vec3", "tangentFrame")],
          ["bitangentViewFrame", e("hit.b", "vec3", "tangentFrame")],
          ["normalFlat", e("hit.ng", "vec3", "normal")],
          [
            "positionGeometry",
            builder.translated
              ? e("object_local_position(hit) - object_local_point(hit,hit.op)", "vec3")
              : !builder.carries
                ? () => new GeometryRead("position")
                : builder.vertices
                  ? e("object_local_point(hit,hit.op)", "vec3")
                  : quadPosition,
          ],
          ["normalGeometry", () => new GeometryRead("normal")],
          [
            "modelDirection",
            object(e("normalize(object_matrix(hit)[2].xyz)", "vec3"), () => objectMatrix.element(2).xyz.normalize()),
          ],
          ...(builder.carries
            ? []
            : [
                // Where the vertices were moved to, by each instance's matrix too.
                ["positionLocal", () => vertexPosition(builder)],
                // Black where the mesh has no such colors, as nothing writes them.
                [
                  "instanceColor",
                  () => (builder.has("instanceColor") ? expression("rayTint.rgb", "vec3", "tint") : T.vec3(0)),
                ],
                ["batchColor", () => (builder.has("batchColor") ? expression("rayTint", "vec4", "tint") : T.vec4(0))],
              ]),
        ] as [string, () => Node][])
      : []),
    ["normalWorldGeometry", e("hit.ng", "vec3", "normal")],
    // There is no one view space for a ray that has bounced. Directions are given in the world's axes, which keeps
    // every product of two of them (a Fresnel term, a matcap's coordinates) what it was; what reads one axis of view
    // space (depth as positionView.z) is not this.
    ["normalView", e("hit.n", "vec3", "normal")],
    ["normalViewGeometry", e("hit.ng", "vec3", "normal")],
    ["positionViewDirection", e("hit.view", "vec3")],
    [
      "positionWorldDirection",
      object(e(builder.hybrid ? "normalize(hit.wp - object_matrix(hit)[3].xyz)" : "(-hit.view)", "vec3"), () =>
        T.expression("hit.wp", "vec3").sub(objectMatrix.element(3).xyz).normalize()
      ),
    ],
    [
      "positionView",
      () => {
        builder.approx("positionView has the world's axes (its direction is right, its z is not depth)");
        return T.expression("hit.wp", "vec3").sub(T.cameraPosition);
      },
    ],
    ["tangentWorld", e("hit.t", "vec3", "tangentFrame")],
    ["bitangentWorld", e("hit.b", "vec3", "tangentFrame")],
    ["tangentView", e("hit.t", "vec3", "tangentFrame")],
    ["bitangentView", e("hit.b", "vec3", "tangentFrame")],
    ["time", e("hit.time", "float", "time")],
    // Which copy of an instanced mesh the hit is on is the engine's to say (three.js would carry it from the vertices).
    ["instanceIndex", () => expression(builder.getInstanceIndex(), "uint", "instanceIndex")],
    // To rays the objects of a batch are copies.
    ["batchIndirectIndex", () => expression(builder.getInstanceIndex(), "uint", "instanceIndex")],
    ...["vertexIndex", "drawIndex"].map((name): [string, () => Node] => [
      name,
      () => {
        if (name === "vertexIndex" && builder.vertices && builder.hybrid) return T.expression("hit.tri", "uint");
        builder.missing(`${name} (a rasterizer's count)`);
        return T.expression("0u", "uint");
      },
    ]),
    // Only the hybrid pass has an explicit per-hit lighting result.
    [
      "output",
      () => {
        if (afterLighting) return expression("litOutput", "vec4", "litOutput");
        builder.missing("the lit colour (output)");
        return T.expression("vec4<f32>(0.0)", "vec4");
      },
    ],
    // What three.js keeps for each object: the object's matrix is the engine's own (`object_matrix`), its position
    // the object's pivot, its scale the lengths of the matrix's columns.
    ["modelWorldMatrix", object(e("object_matrix(hit)", "mat4"), () => objectMatrix)],
    // (At a hit on a particle the pivot is the particle's own centre: its object's place is the matrix's.)
    [
      "modelPosition",
      object(
        e(builder.carries === true ? "object_matrix(hit)[3].xyz" : "hit.op", "vec3"),
        () => objectMatrix.element(3).xyz
      ),
    ],
    [
      "modelScale",
      object(
        e(
          "vec3<f32>(length(object_matrix(hit)[0].xyz), length(object_matrix(hit)[1].xyz), length(object_matrix(hit)[2].xyz))",
          "vec3"
        ),
        () => T.vec3(...[0, 1, 2].map(i => objectMatrix.element(i).xyz.length()))
      ),
    ],
    ["modelWorldMatrixInverse", object(e("object_matrix_inverse(hit)", "mat4"), () => T.modelWorldMatrixInverse)],
    // (three.js's takes a normal to view space, which here has the world's axes.)
    ["modelNormalMatrix", object(e("object_normal_matrix(hit)", "mat3"), () => T.modelNormalMatrix)],
    // The others are made with the camera's matrix.
    [
      "modelViewMatrix",
      () => {
        builder.missing("modelViewMatrix (a matrix made with the camera's)");
        return T.expression("mat4x4<f32>()", "mat4");
      },
    ],
    ...(builder.hybrid ? ["modelViewPosition"] : ["modelDirection", "modelViewPosition"]).map(
      (name): [string, () => Node] => [
        name,
        () => {
          builder.missing(`${name} (a value of each object)`);
          return T.expression("vec3<f32>(0.0)", "vec3");
        },
      ]
    ),
  ];
  const found = list
    .filter(([name]) => T[name] !== undefined && T[name] !== null)
    .map(([name, f]): [Node, () => Node] => [T[name], f]);
  // The number of a triangle of the pool has a mark in its highest bit.
  if (builder.hybrid && !builder.carries && builder.material.userData?.threeRTDrawn)
    found.push(
      [drawnTriangle, () => T.expression("(hit.tri & 0x7fffffffu)", "uint")],
      [drawnCorners, () => T.expression("vec3f(1.0 - hit.bary.x - hit.bary.y, hit.bary)", "vec3")]
    );
  return found;
}

/** The vertex attributes a vertex function is given (`vert` is the function's `i`: skin.wgsl `VertIn`). */
export const VERTEX_ATTRIBUTES: Record<string, Expression> = {
  position: ["vert.p", "vec3"],
  normal: ["vert.n", "vec3", "normal"],
  uv: ["vec2<f32>(vert.uv.x, 1.0 - vert.uv.y)", "vec2", "uv"],
};

/**
 * three.js's inputs -> what a vertex function knows: the corner in the mesh's own space, and the clock. The mesh's
 * current transform is available to the hybrid dispatch before placement.
 */
export function vertexInputs(builder: HitBuilder, material: THREE.Material): [Node, () => Node][] {
  // Hybrid geometry arrives with current skin/morph already evaluated.
  // Attribute nodes still read the original, undeformed mesh. A built-in
  // displacement modifies positionLocal before a custom positionNode runs.
  let local: Node;
  const current = () => {
    if (local) return local;
    local = T.expression("vert.p", "vec3");
    const map = (material as THREE.MeshStandardMaterial).displacementMap;
    if (map) {
      const scale = T.uniform(1).onObjectUpdate(
        ({ material: m }: { material: THREE.MeshStandardMaterial }) => m.displacementScale ?? 1
      );
      const bias = T.uniform(0).onObjectUpdate(
        ({ material: m }: { material: THREE.MeshStandardMaterial }) => m.displacementBias ?? 0
      );
      local = local.add(
        expression("vert.displacementAxis", "vec3", "normal").mul(T.texture(map).r.mul(scale).add(bias))
      );
    }
    return local;
  };
  const world = (name: string, type = "vec3", zero = "vec3<f32>(0.0)"): [string, () => Node] => [
    name,
    () => {
      builder.missing(`${name} (a vertex function is given the mesh's own space, not its place in the world)`);
      return T.expression(zero, type);
    },
  ];
  const inWorld = () => T.modelNormalMatrix.mul(expression("vert.n", "vec3", "normal")).normalize();
  const inView = () => T.cameraViewMatrix.mul(T.vec4(inWorld(), 0)).xyz.normalize();
  const list: [string, () => Node][] = [
    ["time", e("vert.time", "float", "time")],
    // The hybrid compute dispatch has the original vertex number. The
    // shared path skinning interface has no such field.
    ...(builder.hybrid
      ? ([
          ["vertexIndex", () => T.expression("vert.id", "uint")],
          ["instanceIndex", () => T.expression("vert.copy", "uint")],
          ["batchIndirectIndex", () => T.expression("vert.copy", "uint")],
          ["normalLocal", e("vert.n", "vec3", "normal")],
        ] as [string, () => Node][])
      : []),
    ...(builder.hybrid ? ["drawIndex"] : ["instanceIndex", "vertexIndex", "drawIndex"]).map(
      (name): [string, () => Node] => [
        name,
        () => {
          builder.missing(name === "instanceIndex" ? "the instance's index" : `${name} (a rasterizer's count)`);
          return T.expression("0u", "uint");
        },
      ]
    ),
    ...["tangentWorld", "bitangentWorld", "tangentView", "bitangentView"].map(name => world(name)),
    // The hybrid dispatch has the matrices of the object and of the camera.
    ...(builder.hybrid
      ? ([
          ["modelWorldMatrix", () => objectMatrix],
          ["modelPosition", () => objectMatrix.element(3).xyz],
          ["modelScale", () => T.vec3(...[0, 1, 2].map(i => objectMatrix.element(i).xyz.length()))],
          ["modelDirection", () => objectMatrix.element(2).xyz.normalize()],
          ["modelViewPosition", () => T.cameraViewMatrix.mul(objectMatrix.element(3)).xyz],
          ["normalWorld", inWorld],
          ["normalWorldGeometry", inWorld],
          // (A normal that the program itself gives stays in the space of the object.)
          ...["normalView", "normalViewGeometry"].map(name => (builder.normalSpace ? world(name) : [name, inView])),
        ] as [string, () => Node][])
      : [
          ...[
            "positionWorld",
            "normalWorld",
            "normalWorldGeometry",
            "normalView",
            "normalViewGeometry",
            "positionView",
            "positionViewDirection",
            "positionWorldDirection",
            "modelPosition",
            "modelScale",
            "modelDirection",
            "modelViewPosition",
          ].map(name => world(name)),
          ...["modelWorldMatrix", "modelWorldMatrixInverse", "modelViewMatrix"].map(name =>
            world(name, "mat4", "mat4x4<f32>()")
          ),
          world("modelNormalMatrix", "mat3", "mat3x3<f32>()"),
        ]),
  ];
  const known = list.filter(([name]) => T[name] !== undefined && T[name] !== null);
  return [...known.map(([name, f]): [Node, () => Node] => [T[name], f]), ...(builder.hybrid ? placeInputs(current) : [])];
}

/** A particle function's input and parameters as the compiled code names them (three.js names a loop's counter `i`). */
export const PART = "threert_i";

export const PART_PARAMS = "threert_p";

/**
 * three.js's inputs -> what a particle function knows: which of the object's quads it places, the object's matrix,
 * the camera, and the clock. It places a quad whole, so what differs from one corner to the next is not its.
 */
export function particleInputs(builder: HitBuilder): [Node, () => Node][] {
  const corner = (name: string, type: string, zero: string): [string, () => Node] => [
    name,
    () => {
      builder.missing(`${name} (a value of each corner: a particle function places the quad whole)`);
      return T.expression(zero, type);
    },
  ];
  // (The quads of a `THREE.Points` are its vertices: where one is in the object's space is a row of its data.)
  const vertex = (name: string): [string, () => Node] =>
    builder.vertices === true
      ? [
          name,
          () => (builder.hybrid ? builder.extra("position") : T.expression(builder.row("position", "vec3"), "vec3")),
        ]
      : corner(name, "vec3", "vec3<f32>(0.0)");
  const list: [string, () => Node][] = [
    ["time", e(`${PART}.time`, "float", "time")],
    ["instanceIndex", e(builder.hybrid && builder.vertices ? "0u" : `${PART}.index`, "uint")],
    ...(builder.hybrid && builder.vertices
      ? [["vertexIndex", e(`${PART}.index`, "uint")] as [string, () => Node]]
      : []),
    ...(builder.hybrid && builder.vertices ? ["drawIndex"] : ["vertexIndex", "drawIndex"]).map(
      (name): [string, () => Node] => [
        name,
        () => {
          builder.missing(`${name} (a rasterizer's count)`);
          return T.expression("0u", "uint");
        },
      ]
    ),
    ["modelWorldMatrix", e(`${PART}.matrix`, "mat4")],
    ["modelPosition", e(`${PART}.pivot`, "vec3")],
    [
      "modelScale",
      e(
        `vec3<f32>(length(${PART}.matrix[0].xyz), length(${PART}.matrix[1].xyz), length(${PART}.matrix[2].xyz))`,
        "vec3"
      ),
    ],
    ["cameraPosition", e(`${PART}.cam`, "vec3")],
    // (The camera's matrix is one of three.js's uniforms: a parameter.)
    ["modelViewMatrix", () => T.cameraViewMatrix.mul(T.expression(`${PART}.matrix`, "mat4"))],
    ...["positionLocal", "positionGeometry"].map(vertex),
    ...[
      "positionWorld",
      "positionView",
      "positionViewDirection",
      "positionWorldDirection",
      "normalLocal",
      "normalGeometry",
      "normalWorld",
      "normalWorldGeometry",
      "normalView",
      "normalViewGeometry",
      "tangentWorld",
      "bitangentWorld",
      "tangentView",
      "bitangentView",
    ].map(name => corner(name, "vec3", "vec3<f32>(0.0)")),
    ...["modelWorldMatrixInverse"].map((name): [string, () => Node] => [
      name,
      () => {
        builder.missing(`${name} (a particle function is given the object's matrix, not its inverse)`);
        return T.expression("mat4x4<f32>()", "mat4");
      },
    ]),
    ...["modelDirection", "modelViewPosition"].map((name): [string, () => Node] => [
      name,
      () => {
        builder.missing(`${name} (a value a particle function is not given)`);
        return T.expression("vec3<f32>(0.0)", "vec3");
      },
    ]),
  ];
  return list.filter(([name]) => T[name] !== undefined && T[name] !== null).map(([name, f]) => [T[name], f]);
}

/** A value the surface reads of an instance or of the object, among the particle's four custom floats. */
export interface Carried {
  source: Node;
  type: string;
  at: number;
  size: number;
}

/** An attribute that is a value of each instance, among a particle's rows of data. */
export interface Row {
  source: Node | string;
  row: number;
  at: number;
  size: number;
}

/** Floats a value of a type takes where it is carried or kept in a row; an integer of 32 bits is two halves, kept whole. */
export const FLOATS: Record<string, number> = {
  float: 1,
  bool: 1,
  int: 2,
  uint: 2,
  vec2: 2,
  vec3: 3,
  color: 3,
  vec4: 4,
  ivec2: 2,
  ivec3: 3,
  ivec4: 4,
  uvec2: 2,
  uvec3: 3,
  uvec4: 4,
};

/** The WGSL that reads a value of `type` from floats (`f`: a float or a vector of the type's `FLOATS`). */
export function fromFloats(type: string, f: string): string {
  if (type === "uint") return `(u32((${f}).x) | (u32((${f}).y) << 16u))`;
  if (type === "int") return `bitcast<i32>(u32((${f}).x) | (u32((${f}).y) << 16u))`;
  if (type === "bool") return `((${f}) != 0.0)`;
  const n = /^([iu])vec([234])$/.exec(type);
  return n ? `vec${n[2]}<${n[1]}32>(${f})` : f;
}

/** The floats of a value `v` of `type`, each as WGSL. */
export function toFloats(type: string, v: string): string[] {
  if (type === "uint") return [`f32((${v}) & 0xffffu)`, `f32((${v}) >> 16u)`];
  if (type === "int") return [`f32(bitcast<u32>(${v}) & 0xffffu)`, `f32(bitcast<u32>(${v}) >> 16u)`];
  if (type === "bool") return [`select(0.0, 1.0, ${v})`];
  if (type === "float") return [v];
  const n = FLOATS[type]!;
  return [..."xyzw".slice(0, n)].map(c => (/^[iu]vec/.test(type) ? `f32((${v}).${c})` : `(${v}).${c}`));
}
