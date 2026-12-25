import * as Three from "three/webgpu";
import { T, type Node } from "../../tsl-compat.ts";

// Raster derivatives have no neighboring invocation at a secondary hit.
// Project a pixel on the local surface plane and evaluate a bounded, pure
// position expression at that offset. Never replay application callbacks,
// assignments, texture fetches, control flow or an arbitrary shader graph.
const math = new Set([
  "abs",
  "sign",
  "floor",
  "ceil",
  "round",
  "fract",
  "sin",
  "cos",
  "atan",
  "sqrt",
  "exp",
  "exp2",
  "min",
  "max",
  "clamp",
  "saturate",
  "step",
  "smoothstep",
  "mix",
  "oneMinus",
  "length",
  "dot",
  "distance",
  "negate",
]);
const operators = new Set(["+", "-", "*", "/", "%"]);

export function surfaceDifferential(
  node: Node,
  attribute?: (name: string) => [Node, Node] | undefined,
  locals?: Set<Node>
) {
  const { method, aNode: input } = node;
  const memo = new Map<Node, [Node, Node]>();
  let budget = 40;
  const shifted = (v: Node): [Node, Node] | undefined => {
    if (!v) return;
    const known = memo.get(v);
    if (known) return known;
    if (--budget < 0) return;
    const local = v === T.positionLocal || v === T.positionGeometry;
    let pair: [Node, Node];
    if (local || v === T.positionWorld || v === T.positionView) {
      const at = (axis: number) => {
        const step = `rtPixelDelta(hit,${axis}u)`;
        const delta = T.expression(local ? `rayInverse * vec4f(${step},0)` : step, "vec3");
        return v.add(delta);
      };
      pair = [at(0), at(1)];
    } else if (v.isVarNode && locals) {
      // The builder rejects this flow if it finds a write to the local,
      // including an assignment discovered later in a nested Fn().
      const initial = shifted(v.node);
      if (!initial) return;
      locals.add(v);
      pair = initial;
    } else if (v.constructor === Three.AttributeNode) {
      const offsets = attribute?.(v.getAttributeName());
      if (!offsets) return;
      pair = [v.add(offsets[0]), v.add(offsets[1])];
    } else if (v.isConstNode || (v.isUniformNode && !v.isTextureNode) || v === T.time || v === T.cameraPosition) {
      pair = [v, v];
    } else if (v instanceof Three.SplitNode || v instanceof Three.ConvertNode) {
      const a = shifted(v.node);
      if (!a) return;
      const select =
        v instanceof Three.SplitNode
          ? (x: Node) => new Three.SplitNode(x, v.components)
          : (x: Node) => new Three.ConvertNode(x, v.convertTo);
      pair = [select(a[0]), select(a[1])];
    } else if (v instanceof Three.JoinNode) {
      const args = v.nodes.map(shifted);
      if (args.some(a => !a)) return;
      pair = [new Three.JoinNode(args.map(a => a![0])), new Three.JoinNode(args.map(a => a![1]))];
      for (const joined of pair) joined.nodeType = v.nodeType;
    } else if (v.isOperatorNode && operators.has(v.op)) {
      const a = shifted(v.aNode),
        b = shifted(v.bNode);
      if (!a || !b) return;
      pair = [new Three.OperatorNode(v.op, a[0], b[0]), new Three.OperatorNode(v.op, a[1], b[1])];
    } else if (v.isMathNode && math.has(v.method)) {
      const a = shifted(v.aNode),
        b = shifted(v.bNode),
        c = shifted(v.cNode);
      if (!a || (v.bNode && !b) || (v.cNode && !c)) return;
      // min/max are variadic. Even an explicit undefined third operand
      // creates an extra binary operation in r187.
      const at = (axis: 0 | 1) =>
        c
          ? new Three.MathNode(v.method, a[axis], b![axis], c[axis])
          : b
            ? new Three.MathNode(v.method, a[axis], b[axis])
            : new Three.MathNode(v.method, a[axis]);
      pair = [at(0), at(1)];
    } else return;
    memo.set(v, pair);
    return pair;
  };
  const pair = shifted(input);
  if (!pair) return;
  const dx = pair[0].sub(input),
    dy = pair[1].sub(input);
  return method === "fwidth" ? dx.abs().add(dy.abs()) : method === "dFdx" ? dx : dy;
}

// Same world scale as alpha hashing. Bound the grazing-angle extension
// to keep thin, edge-on geometry from producing unbounded differences.
export const footprintWGSL = /* wgsl */ `
fn rtPixelDelta(hit: MatIn, axis: u32) -> vec3f {
  let size = vec2f(textureDimensions(depth));
  let distanceToEye = max(1e-4,length(params.eye - hit.wp*params.perspective));
  let scale = select(2.0,-2.0,axis==1u)*distanceToEye / max(size[axis],1.0);
  let offset = params.worldFromClip[axis].xyz * scale;
  let facing = dot(hit.ng,hit.view);
  let divisor = select(-1.0,1.0,facing>=0.0)*max(.1,abs(facing));
  return offset-hit.view*(dot(hit.ng,offset)/divisor);
}
// Convert the estimated footprint to two barycentric coordinates in the
// source triangle. Interpolate the authored attribute in that basis, so
// UV seams and nonuniform object transforms need no screen-space neighbors.
fn rtAttributeDelta(hit: MatIn, pos: u32, column: u32, axis: u32) -> vec4f {
  var q = hit;
  q.bary = vec2f(0);
  let a = hitAttribute(q,pos).xyz;
  let v = hitAttribute(q,column);
  q.bary = vec2f(1,0);
  let u = hitAttribute(q,pos).xyz-a;
  q.bary = vec2f(0,1);
  let w = hitAttribute(q,pos).xyz-a;
  let n = cross(u,w);
  let area = dot(n,n);
  if (area < 1e-24) { return vec4f(0); }
  let d = rayInverse * vec4f(rtPixelDelta(hit,axis),0);
  q.bary = vec2f(dot(cross(d,w),n),dot(cross(u,d),n))/area;
  return hitAttribute(q,column)-v;
}
`;
