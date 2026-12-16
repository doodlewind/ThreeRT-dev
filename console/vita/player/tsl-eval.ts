// Fast, DAG-memoized & constant-folded TSL (`NodeMaterial`) property & uniform extractor for PS Vita (`__gxm3d`).
// Evaluates TSL node graphs (`colorNode`, `emissiveNode`, `roughnessNode`, `metalnessNode`,
// `normalNode`, `opacityNode`) WITHOUT running Three.js's WGSL `NodeBuilder`.
//
// Key optimizations for 444 MHz Cortex-A9 QuickJS:
// 1. Direct generation-stamped DAG memoization (`__vpGen` / `__veGen`) prevents exponential 2^N
//    re-traversal on diamond TSL shader graphs (`O(|V|)` instead of `O(2^14)`).
// 2. Bottom-up `__vDyn` constant-subgraph folding pre-evaluates every static sub-DAG once at
//    material compile time: materials with no `UniformNode`s (95%+) do ZERO node walks per frame,
//    and materials mixing a `UniformNode` with a procedural mask only evaluate the 1-3 dynamic ops.
// 3. Flat preallocated `EVAL_BUF` Float32Array stack eliminates all per-frame `[0, 0, 0]` JS array allocations.

export interface ExtractedTslInfo {
  hasColorNode: boolean;
  hasEmissiveNode: boolean;
  hasVertexColorAttr: boolean;
  customColorAttr: string | null;
  arrayLayerAttr: string | null;
  skipShellMask: boolean;
  map: any | null;
  normalMap: any | null;
  roughnessMap: any | null;
  emissiveMap: any | null;
  worldXzUv: boolean;
  uvScaleX: number;
  uvScaleY: number;
  constColor: Float32Array | null;
  constEmissive: Float32Array | null;
  constOpacity: number | null;
  constRoughness: number | null;
  constMetalness: number | null;
  evalColor: ((out: Float32Array) => boolean) | null;
  evalEmissive: ((out: Float32Array) => boolean) | null;
  evalOpacity: (() => number | null) | null;
  evalRoughness: (() => number | null) | null;
  evalMetalness: (() => number | null) | null;
}

const MAX_DAG_DEPTH = 22;
// 12 floats per depth frame: [out0..2, a0..2, b0..2, c0..2]
const EVAL_BUF = new Float32Array((MAX_DAG_DEPTH + 2) * 12);
let nextPrepGen = 1;
let frameEvalGen = 1;
let activeUniformSet: Set<any> | null = null;

/** Bump once at the start of each rendered frame so all shared TSL DAG nodes across
 *  `colorNode` / `emissiveNode` / `roughnessNode` / `metalnessNode` and across materials
 *  sharing common TSL subgraphs are evaluated at most ONCE per frame! */
export function beginTslEvalFrame(): number {
  frameEvalGen = (frameEvalGen + 1) | 0 || 1;
  return frameEvalGen;
}

function readNodeVec3Buf(val: any, base: number): boolean {
  if (typeof val === "number" && Number.isFinite(val)) {
    EVAL_BUF[base] = val;
    EVAL_BUF[base + 1] = val;
    EVAL_BUF[base + 2] = val;
    return true;
  }
  if (val && typeof val === "object") {
    if (typeof val.r === "number" && typeof val.g === "number" && typeof val.b === "number") {
      EVAL_BUF[base] = val.r;
      EVAL_BUF[base + 1] = val.g;
      EVAL_BUF[base + 2] = val.b;
      return true;
    }
    if (typeof val.x === "number" && typeof val.y === "number") {
      EVAL_BUF[base] = val.x;
      EVAL_BUF[base + 1] = val.y;
      EVAL_BUF[base + 2] = typeof val.z === "number" ? val.z : val.y;
      return true;
    }
  }
  return false;
}

function readNodeScalar(val: any): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (val && typeof val === "object") {
    if (typeof val.x === "number") return val.x;
    if (typeof val.r === "number") return val.r;
  }
  return null;
}

function isMutableUniform(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (node.value?.isTexture || node.isTextureNode || node.type === "TextureNode") return false;
  if (node.isConstNode === true || node.type === "ConstNode") return false;
  return !!(
    node.isUniformNode === true ||
    node.type === "UniformNode" ||
    node.isReferenceNode === true ||
    node.type === "ReferenceNode"
  );
}

// Compile-time DAG preparation + constant folding (`O(|V|)` linear in unique DAG nodes)
function prepareVec3Dag(node: any, gen: number, depth: number, outBase: number): number {
  // Bit 0 (1) = ok, Bit 1 (2) = dynamic
  if (node === null || node === undefined || depth > MAX_DAG_DEPTH) return 0;
  if (typeof node === "number") {
    if (!Number.isFinite(node)) return 0;
    EVAL_BUF[outBase] = EVAL_BUF[outBase + 1] = EVAL_BUF[outBase + 2] = node;
    return 1;
  }
  if (typeof node !== "object") return 0;

  if (node.__vpGen === gen) {
    if (node.__vcOk) {
      EVAL_BUF[outBase] = node.__vc0;
      EVAL_BUF[outBase + 1] = node.__vc1;
      EVAL_BUF[outBase + 2] = node.__vc2;
    }
    return (node.__vcOk ? 1 : 0) | (node.__vDyn ? 2 : 0);
  }

  let ok = false;
  const selfUniform = isMutableUniform(node);
  if (selfUniform && activeUniformSet) {
    activeUniformSet.add(node);
  }
  let dyn = selfUniform;
  const childFrame = (depth + 1) * 12;
  const aBase = childFrame;
  const bBase = childFrame + 3;
  const cBase = childFrame + 6;

  if (!node.isNode) {
    ok = readNodeVec3Buf(node, outBase);
  } else if ("value" in node && node.value !== undefined && node.value !== null && !node.value?.isTexture) {
    ok = readNodeVec3Buf(node.value, outBase);
  } else if (
    node.type === "AttributeNode" ||
    node.isTextureNode ||
    node.type === "TextureNode" ||
    node.value?.isTexture
  ) {
    EVAL_BUF[outBase] = EVAL_BUF[outBase + 1] = EVAL_BUF[outBase + 2] = 1.0;
    ok = true;
  } else if (node.node && typeof node.components === "string") {
    const rSub = prepareVec3Dag(node.node, gen, depth + 1, aBase);
    if (rSub & 2) dyn = true;
    if (rSub & 1) {
      const c = node.components;
      if (c.length === 1) {
        const idx = c === "g" || c === "y" ? 1 : c === "b" || c === "z" ? 2 : 0;
        const v = EVAL_BUF[aBase + idx]!;
        EVAL_BUF[outBase] = EVAL_BUF[outBase + 1] = EVAL_BUF[outBase + 2] = v;
      } else {
        EVAL_BUF[outBase] = EVAL_BUF[aBase]!;
        EVAL_BUF[outBase + 1] = EVAL_BUF[aBase + 1]!;
        EVAL_BUF[outBase + 2] = EVAL_BUF[aBase + 2]!;
      }
      ok = true;
    }
  } else if (Array.isArray(node.nodes) && node.nodes.length > 0) {
    if (node.nodes.length >= 3) {
      const r0 = prepareVec3Dag(node.nodes[0], gen, depth + 1, aBase);
      const x0 = EVAL_BUF[aBase]!;
      const r1 = prepareVec3Dag(node.nodes[1], gen, depth + 1, bBase);
      const y0 = EVAL_BUF[bBase]!;
      const r2 = prepareVec3Dag(node.nodes[2], gen, depth + 1, cBase);
      const z0 = EVAL_BUF[cBase]!;
      if ((r0 | r1 | r2) & 2) dyn = true;
      if ((r0 & 1) && (r1 & 1) && (r2 & 1)) {
        EVAL_BUF[outBase] = x0;
        EVAL_BUF[outBase + 1] = y0;
        EVAL_BUF[outBase + 2] = z0;
        ok = true;
      }
    } else {
      const r0 = prepareVec3Dag(node.nodes[0], gen, depth + 1, outBase);
      if (r0 & 2) dyn = true;
      ok = !!(r0 & 1);
    }
  } else if (node.op && node.aNode) {
    const rA = prepareVec3Dag(node.aNode, gen, depth + 1, aBase);
    const ax = EVAL_BUF[aBase]!, ay = EVAL_BUF[aBase + 1]!, az = EVAL_BUF[aBase + 2]!;
    const rB = node.bNode ? prepareVec3Dag(node.bNode, gen, depth + 1, bBase) : 0;
    const bx = EVAL_BUF[bBase]!, by = EVAL_BUF[bBase + 1]!, bz = EVAL_BUF[bBase + 2]!;
    if ((rA | rB) & 2) dyn = true;
    const okA = !!(rA & 1);
    const okB = !!(rB & 1);
    if (node.op === "*") {
      if (okA && okB) {
        EVAL_BUF[outBase] = ax * bx;
        EVAL_BUF[outBase + 1] = ay * by;
        EVAL_BUF[outBase + 2] = az * bz;
        ok = true;
      } else if (okA && !okB) {
        EVAL_BUF[outBase] = ax * 0.65;
        EVAL_BUF[outBase + 1] = ay * 0.65;
        EVAL_BUF[outBase + 2] = az * 0.65;
        ok = true;
      } else if (!okA && okB) {
        EVAL_BUF[outBase] = bx * 0.65;
        EVAL_BUF[outBase + 1] = by * 0.65;
        EVAL_BUF[outBase + 2] = bz * 0.65;
        ok = true;
      }
    } else if (node.op === "+" && (okA || okB)) {
      EVAL_BUF[outBase] = (okA ? ax : 0) + (okB ? bx : 0);
      EVAL_BUF[outBase + 1] = (okA ? ay : 0) + (okB ? by : 0);
      EVAL_BUF[outBase + 2] = (okA ? az : 0) + (okB ? bz : 0);
      ok = true;
    } else if (node.op === "-" && okA && okB) {
      EVAL_BUF[outBase] = ax - bx;
      EVAL_BUF[outBase + 1] = ay - by;
      EVAL_BUF[outBase + 2] = az - bz;
      ok = true;
    } else if (node.op === "/" && okA && okB) {
      EVAL_BUF[outBase] = Math.abs(bx) > 1e-5 ? ax / bx : ax;
      EVAL_BUF[outBase + 1] = Math.abs(by) > 1e-5 ? ay / by : ay;
      EVAL_BUF[outBase + 2] = Math.abs(bz) > 1e-5 ? az / bz : az;
      ok = true;
    }
  } else if (typeof node.method === "string") {
    if (node.method === "mix" && node.aNode && node.bNode) {
      const rA = prepareVec3Dag(node.aNode, gen, depth + 1, aBase);
      const ax = EVAL_BUF[aBase]!, ay = EVAL_BUF[aBase + 1]!, az = EVAL_BUF[aBase + 2]!;
      const rB = prepareVec3Dag(node.bNode, gen, depth + 1, bBase);
      const bx = EVAL_BUF[bBase]!, by = EVAL_BUF[bBase + 1]!, bz = EVAL_BUF[bBase + 2]!;
      let tx = 0.5, ty = 0.5, tz = 0.5;
      let rC = 0;
      if (node.cNode) {
        rC = prepareVec3Dag(node.cNode, gen, depth + 1, cBase);
        if (rC & 1) {
          tx = EVAL_BUF[cBase]!;
          ty = EVAL_BUF[cBase + 1]!;
          tz = EVAL_BUF[cBase + 2]!;
        } else {
          tx = ty = tz = 0.35;
        }
      }
      if ((rA | rB | rC) & 2) dyn = true;
      const okA = !!(rA & 1);
      const okB = !!(rB & 1);
      if (okA && okB) {
        EVAL_BUF[outBase] = ax + (bx - ax) * Math.max(0, Math.min(1, tx));
        EVAL_BUF[outBase + 1] = ay + (by - ay) * Math.max(0, Math.min(1, ty));
        EVAL_BUF[outBase + 2] = az + (bz - az) * Math.max(0, Math.min(1, tz));
        ok = true;
      } else if (okA) {
        EVAL_BUF[outBase] = ax; EVAL_BUF[outBase + 1] = ay; EVAL_BUF[outBase + 2] = az;
        ok = true;
      } else if (okB) {
        EVAL_BUF[outBase] = bx; EVAL_BUF[outBase + 1] = by; EVAL_BUF[outBase + 2] = bz;
        ok = true;
      }
    } else if ((node.method === "clamp" || node.method === "saturate") && node.aNode) {
      const rA = prepareVec3Dag(node.aNode, gen, depth + 1, aBase);
      if (rA & 2) dyn = true;
      if (rA & 1) {
        EVAL_BUF[outBase] = Math.max(0, Math.min(1, EVAL_BUF[aBase]!));
        EVAL_BUF[outBase + 1] = Math.max(0, Math.min(1, EVAL_BUF[aBase + 1]!));
        EVAL_BUF[outBase + 2] = Math.max(0, Math.min(1, EVAL_BUF[aBase + 2]!));
        ok = true;
      }
    } else if (node.method === "oneMinus" && node.aNode) {
      const rA = prepareVec3Dag(node.aNode, gen, depth + 1, aBase);
      if (rA & 2) dyn = true;
      if (rA & 1) {
        EVAL_BUF[outBase] = 1 - EVAL_BUF[aBase]!;
        EVAL_BUF[outBase + 1] = 1 - EVAL_BUF[aBase + 1]!;
        EVAL_BUF[outBase + 2] = 1 - EVAL_BUF[aBase + 2]!;
        ok = true;
      }
    }
  }

  node.__vpGen = gen;
  node.__vDyn = dyn;
  node.__vcOk = ok;
  if (ok) {
    node.__vc0 = EVAL_BUF[outBase]!;
    node.__vc1 = EVAL_BUF[outBase + 1]!;
    node.__vc2 = EVAL_BUF[outBase + 2]!;
  } else {
    node.__vc0 = node.__vc1 = node.__vc2 = 0;
  }
  return (ok ? 1 : 0) | (dyn ? 2 : 0);
}

// Per-frame evaluator ONLY invoked on roots that actually contain a mutable `UniformNode`.
// Prunes all `!node.__vDyn` sub-DAGs in O(1) using pre-folded `__vc0..2`, and memoizes shared dynamic DAG nodes!
function evalDynamicVec3Dag(node: any, gen: number, depth: number, outBase: number): boolean {
  if (node === null || node === undefined || depth > MAX_DAG_DEPTH) return false;
  if (typeof node === "number") {
    EVAL_BUF[outBase] = EVAL_BUF[outBase + 1] = EVAL_BUF[outBase + 2] = node;
    return true;
  }
  if (typeof node !== "object") return false;

  // Instant O(1) short-circuit on static constant-folded sub-DAG!
  if (node.__vDyn === false) {
    if (!node.__vcOk) return false;
    EVAL_BUF[outBase] = node.__vc0;
    EVAL_BUF[outBase + 1] = node.__vc1;
    EVAL_BUF[outBase + 2] = node.__vc2;
    return true;
  }

  // Memoized dynamic DAG hit within current frame evaluation
  if (node.__veGen === gen) {
    if (!node.__veOk) return false;
    EVAL_BUF[outBase] = node.__ve0;
    EVAL_BUF[outBase + 1] = node.__ve1;
    EVAL_BUF[outBase + 2] = node.__ve2;
    return true;
  }

  let ok = false;
  const childFrame = (depth + 1) * 12;
  const aBase = childFrame;
  const bBase = childFrame + 3;
  const cBase = childFrame + 6;

  if (!node.isNode) {
    ok = readNodeVec3Buf(node, outBase);
  } else if ("value" in node && node.value !== undefined && node.value !== null && !node.value?.isTexture) {
    ok = readNodeVec3Buf(node.value, outBase);
  } else if (
    node.type === "AttributeNode" ||
    node.isTextureNode ||
    node.type === "TextureNode" ||
    node.value?.isTexture
  ) {
    EVAL_BUF[outBase] = EVAL_BUF[outBase + 1] = EVAL_BUF[outBase + 2] = 1.0;
    ok = true;
  } else if (node.node && typeof node.components === "string") {
    if (evalDynamicVec3Dag(node.node, gen, depth + 1, aBase)) {
      const c = node.components;
      if (c.length === 1) {
        const idx = c === "g" || c === "y" ? 1 : c === "b" || c === "z" ? 2 : 0;
        const v = EVAL_BUF[aBase + idx]!;
        EVAL_BUF[outBase] = EVAL_BUF[outBase + 1] = EVAL_BUF[outBase + 2] = v;
      } else {
        EVAL_BUF[outBase] = EVAL_BUF[aBase]!;
        EVAL_BUF[outBase + 1] = EVAL_BUF[aBase + 1]!;
        EVAL_BUF[outBase + 2] = EVAL_BUF[aBase + 2]!;
      }
      ok = true;
    }
  } else if (Array.isArray(node.nodes) && node.nodes.length > 0) {
    if (node.nodes.length >= 3) {
      const ok0 = evalDynamicVec3Dag(node.nodes[0], gen, depth + 1, aBase);
      const x0 = EVAL_BUF[aBase]!;
      const ok1 = evalDynamicVec3Dag(node.nodes[1], gen, depth + 1, bBase);
      const y0 = EVAL_BUF[bBase]!;
      const ok2 = evalDynamicVec3Dag(node.nodes[2], gen, depth + 1, cBase);
      const z0 = EVAL_BUF[cBase]!;
      if (ok0 && ok1 && ok2) {
        EVAL_BUF[outBase] = x0;
        EVAL_BUF[outBase + 1] = y0;
        EVAL_BUF[outBase + 2] = z0;
        ok = true;
      }
    } else {
      ok = evalDynamicVec3Dag(node.nodes[0], gen, depth + 1, outBase);
    }
  } else if (node.op && node.aNode) {
    const okA = evalDynamicVec3Dag(node.aNode, gen, depth + 1, aBase);
    const ax = EVAL_BUF[aBase]!, ay = EVAL_BUF[aBase + 1]!, az = EVAL_BUF[aBase + 2]!;
    const okB = node.bNode ? evalDynamicVec3Dag(node.bNode, gen, depth + 1, bBase) : false;
    const bx = EVAL_BUF[bBase]!, by = EVAL_BUF[bBase + 1]!, bz = EVAL_BUF[bBase + 2]!;
    if (node.op === "*") {
      if (okA && okB) {
        EVAL_BUF[outBase] = ax * bx;
        EVAL_BUF[outBase + 1] = ay * by;
        EVAL_BUF[outBase + 2] = az * bz;
        ok = true;
      } else if (okA) {
        EVAL_BUF[outBase] = ax * 0.65;
        EVAL_BUF[outBase + 1] = ay * 0.65;
        EVAL_BUF[outBase + 2] = az * 0.65;
        ok = true;
      } else if (okB) {
        EVAL_BUF[outBase] = bx * 0.65;
        EVAL_BUF[outBase + 1] = by * 0.65;
        EVAL_BUF[outBase + 2] = bz * 0.65;
        ok = true;
      }
    } else if (node.op === "+" && (okA || okB)) {
      EVAL_BUF[outBase] = (okA ? ax : 0) + (okB ? bx : 0);
      EVAL_BUF[outBase + 1] = (okA ? ay : 0) + (okB ? by : 0);
      EVAL_BUF[outBase + 2] = (okA ? az : 0) + (okB ? bz : 0);
      ok = true;
    } else if (node.op === "-" && okA && okB) {
      EVAL_BUF[outBase] = ax - bx;
      EVAL_BUF[outBase + 1] = ay - by;
      EVAL_BUF[outBase + 2] = az - bz;
      ok = true;
    } else if (node.op === "/" && okA && okB) {
      EVAL_BUF[outBase] = Math.abs(bx) > 1e-5 ? ax / bx : ax;
      EVAL_BUF[outBase + 1] = Math.abs(by) > 1e-5 ? ay / by : ay;
      EVAL_BUF[outBase + 2] = Math.abs(bz) > 1e-5 ? az / bz : az;
      ok = true;
    }
  } else if (typeof node.method === "string") {
    if (node.method === "mix" && node.aNode && node.bNode) {
      const okA = evalDynamicVec3Dag(node.aNode, gen, depth + 1, aBase);
      const ax = EVAL_BUF[aBase]!, ay = EVAL_BUF[aBase + 1]!, az = EVAL_BUF[aBase + 2]!;
      const okB = evalDynamicVec3Dag(node.bNode, gen, depth + 1, bBase);
      const bx = EVAL_BUF[bBase]!, by = EVAL_BUF[bBase + 1]!, bz = EVAL_BUF[bBase + 2]!;
      let tx = 0.5, ty = 0.5, tz = 0.5;
      if (node.cNode) {
        if (evalDynamicVec3Dag(node.cNode, gen, depth + 1, cBase)) {
          tx = EVAL_BUF[cBase]!;
          ty = EVAL_BUF[cBase + 1]!;
          tz = EVAL_BUF[cBase + 2]!;
        } else {
          tx = ty = tz = 0.35;
        }
      }
      if (okA && okB) {
        EVAL_BUF[outBase] = ax + (bx - ax) * Math.max(0, Math.min(1, tx));
        EVAL_BUF[outBase + 1] = ay + (by - ay) * Math.max(0, Math.min(1, ty));
        EVAL_BUF[outBase + 2] = az + (bz - az) * Math.max(0, Math.min(1, tz));
        ok = true;
      } else if (okA) {
        EVAL_BUF[outBase] = ax; EVAL_BUF[outBase + 1] = ay; EVAL_BUF[outBase + 2] = az;
        ok = true;
      } else if (okB) {
        EVAL_BUF[outBase] = bx; EVAL_BUF[outBase + 1] = by; EVAL_BUF[outBase + 2] = bz;
        ok = true;
      }
    } else if ((node.method === "clamp" || node.method === "saturate") && node.aNode) {
      if (evalDynamicVec3Dag(node.aNode, gen, depth + 1, aBase)) {
        EVAL_BUF[outBase] = Math.max(0, Math.min(1, EVAL_BUF[aBase]!));
        EVAL_BUF[outBase + 1] = Math.max(0, Math.min(1, EVAL_BUF[aBase + 1]!));
        EVAL_BUF[outBase + 2] = Math.max(0, Math.min(1, EVAL_BUF[aBase + 2]!));
        ok = true;
      }
    } else if (node.method === "oneMinus" && node.aNode) {
      if (evalDynamicVec3Dag(node.aNode, gen, depth + 1, aBase)) {
        EVAL_BUF[outBase] = 1 - EVAL_BUF[aBase]!;
        EVAL_BUF[outBase + 1] = 1 - EVAL_BUF[aBase + 1]!;
        EVAL_BUF[outBase + 2] = 1 - EVAL_BUF[aBase + 2]!;
        ok = true;
      }
    }
  }

  node.__veGen = gen;
  node.__veOk = ok;
  if (ok) {
    node.__ve0 = EVAL_BUF[outBase]!;
    node.__ve1 = EVAL_BUF[outBase + 1]!;
    node.__ve2 = EVAL_BUF[outBase + 2]!;
  }
  return ok;
}

function compileVec3Slot(root: any): {
  constVal: Float32Array | null;
  evalFn: ((out: Float32Array) => boolean) | null;
} {
  if (!root) return { constVal: null, evalFn: null };
  const gen = nextPrepGen = (nextPrepGen + 1) | 0 || 1;
  const bits = prepareVec3Dag(root, gen, 0, 0);
  if (!(bits & 2)) {
    return {
      constVal: bits & 1 ? new Float32Array([EVAL_BUF[0]!, EVAL_BUF[1]!, EVAL_BUF[2]!]) : null,
      evalFn: null,
    };
  }
  // Fast specialized 1-UniformNode shortcut when root itself is a direct UniformNode!
  if (isMutableUniform(root)) {
    return {
      constVal: null,
      evalFn: (out: Float32Array) => {
        if (!readNodeVec3Buf(root.value, 0)) return false;
        out[0] = EVAL_BUF[0]!;
        out[1] = EVAL_BUF[1]!;
        out[2] = EVAL_BUF[2]!;
        return true;
      },
    };
  }
  return {
    constVal: null,
    evalFn: (out: Float32Array) => {
      if (!evalDynamicVec3Dag(root, frameEvalGen, 0, 0)) return false;
      out[0] = EVAL_BUF[0]!;
      out[1] = EVAL_BUF[1]!;
      out[2] = EVAL_BUF[2]!;
      return true;
    },
  };
}

function compileScalarSlot(root: any): {
  constVal: number | null;
  evalFn: (() => number | null) | null;
} {
  if (!root) return { constVal: null, evalFn: null };
  const gen = nextPrepGen = (nextPrepGen + 1) | 0 || 1;
  const bits = prepareVec3Dag(root, gen, 0, 0);
  if (!(bits & 2)) {
    return {
      constVal: bits & 1 ? EVAL_BUF[0]! : null,
      evalFn: null,
    };
  }
  if (isMutableUniform(root)) {
    return {
      constVal: null,
      evalFn: () => readNodeScalar(root.value),
    };
  }
  return {
    constVal: null,
    evalFn: () => (evalDynamicVec3Dag(root, frameEvalGen, 0, 0) ? EVAL_BUF[0]! : null),
  };
}

function inspectUvForWorldXz(uvNode: any): { worldXz: boolean; sx: number; sy: number } {
  let worldXz = false;
  let sx = 1;
  let sy = 1;
  const seen = new Set<any>();
  const stack = [uvNode];
  while (stack.length > 0 && seen.size < 64) {
    const n = stack.pop();
    if (!n || typeof n !== "object" || seen.has(n)) continue;
    seen.add(n);
    if (n.scope === "world" || n.type === "PositionNode") {
      worldXz = true;
    }
    if (n.op === "*" || n.op === "/") {
      const sB = readNodeScalar(n.bNode?.value ?? n.bNode);
      if (sB !== null && sB > 0) {
        const factor = n.op === "/" ? 1 / sB : sB;
        sx = factor;
        sy = factor;
      }
    }
    if (typeof n.getChildren === "function") {
      try {
        for (const ch of n.getChildren()) stack.push(ch);
      } catch {}
    } else {
      for (const k of ["node", "aNode", "bNode", "cNode", "uvNode"]) {
        if (n[k]) stack.push(n[k]);
      }
    }
  }
  return { worldXz, sx, sy };
}

function scanTreeFeatures(root: any): {
  texture: any | null;
  worldXz: boolean;
  sx: number;
  sy: number;
  hasVertColor: boolean;
  customColorAttr: string | null;
  arrayLayerAttr: string | null;
} {
  let texture: any | null = null;
  let worldXz = false;
  let sx = 1;
  let sy = 1;
  let hasVertColor = false;
  let customColorAttr: string | null = null;
  let arrayLayerAttr: string | null = null;

  if (!root) {
    return { texture, worldXz, sx, sy, hasVertColor, customColorAttr, arrayLayerAttr };
  }

  const seen = new Set<any>();
  const stack = [root];
  while (stack.length > 0 && seen.size < 384) {
    const n = stack.pop();
    if (!n || typeof n !== "object" || seen.has(n)) continue;
    seen.add(n);

    if (n.value?.isTexture && !texture) {
      texture = n.value;
      if (n.uvNode) {
        const uvInfo = inspectUvForWorldXz(n.uvNode);
        if (uvInfo.worldXz) {
          worldXz = true;
          sx = uvInfo.sx;
          sy = uvInfo.sy;
        }
      }
      if (n.depthNode) {
        const dStack = [n.depthNode];
        const dSeen = new Set<any>();
        while (dStack.length > 0 && dSeen.size < 32) {
          const dn = dStack.pop();
          if (!dn || typeof dn !== "object" || dSeen.has(dn)) continue;
          dSeen.add(dn);
          const attrName = dn.getAttributeName?.() ?? dn._attributeName;
          if (typeof attrName === "string") {
            arrayLayerAttr = attrName;
            break;
          }
          if (typeof dn.getChildren === "function") {
            try {
              for (const ch of dn.getChildren()) dStack.push(ch);
            } catch {}
          } else {
            for (const k of ["node", "aNode", "bNode"]) if (dn[k]) dStack.push(dn[k]);
          }
        }
      }
    }

    const attrName = n.getAttributeName?.() ?? (n.type === "AttributeNode" ? n._attributeName : null);
    if (typeof attrName === "string") {
      if (attrName === "color") hasVertColor = true;
      else if (attrName === "tone") customColorAttr = "tone";
    }

    if (typeof n.getChildren === "function") {
      try {
        for (const ch of n.getChildren()) stack.push(ch);
      } catch {}
    } else {
      for (const k of ["node", "aNode", "bNode", "cNode", "uvNode", "depthNode"]) {
        if (n[k]) stack.push(n[k]);
      }
      if (Array.isArray(n.nodes)) {
        for (const sub of n.nodes) stack.push(sub);
      }
    }
  }

  return { texture, worldXz, sx, sy, hasVertColor, customColorAttr, arrayLayerAttr };
}

function checkUniformDirty(u: any, snap: Float64Array, base: number): boolean {
  const v = u.value;
  let a = 0, b = 0, c = 0;
  if (typeof v === "number") {
    a = v;
  } else if (v && typeof v === "object") {
    if (typeof v.r === "number") {
      a = v.r; b = v.g ?? 0; c = v.b ?? 0;
    } else if (typeof v.x === "number") {
      a = v.x; b = v.y ?? 0; c = v.z ?? 0;
    }
  }
  if (snap[base] === a && snap[base + 1] === b && snap[base + 2] === c) {
    return false;
  }
  snap[base] = a;
  snap[base + 1] = b;
  snap[base + 2] = c;
  return true;
}

let nextTslMatSlot = 0;

export function extractTslMaterial(material: any): ExtractedTslInfo | null {
  if (!material) return null;
  if (
    material.__vitaTslCached === true &&
    material.__vitaCN === material.colorNode &&
    material.__vitaEN === material.emissiveNode &&
    material.__vitaRN === material.roughnessNode &&
    material.__vitaMN === material.metalnessNode &&
    material.__vitaNN === material.normalNode &&
    material.__vitaON === material.opacityNode &&
    material.__vitaKN === material.maskNode
  ) {
    return material.__vitaTslInfo as ExtractedTslInfo | null;
  }

  material.__vitaTslCached = true;
  material.__vitaCN = material.colorNode;
  material.__vitaEN = material.emissiveNode;
  material.__vitaRN = material.roughnessNode;
  material.__vitaMN = material.metalnessNode;
  material.__vitaNN = material.normalNode;
  material.__vitaON = material.opacityNode;
  material.__vitaKN = material.maskNode;

  const hasAnyNode =
    material.colorNode ||
    material.emissiveNode ||
    material.roughnessNode ||
    material.metalnessNode ||
    material.normalNode ||
    material.opacityNode ||
    material.maskNode;
  if (!hasAnyNode) {
    material.__vitaTslInfo = null;
    return null;
  }

  const colScan = scanTreeFeatures(material.colorNode);
  const nrmScan = scanTreeFeatures(material.normalNode);
  const rghScan = scanTreeFeatures(material.roughnessNode);
  const emiScan = scanTreeFeatures(material.emissiveNode);

  const skipShellMask = !!(material.maskNode && material.positionNode);

  const uSet = new Set<any>();
  activeUniformSet = uSet;
  const cSlot = compileVec3Slot(material.colorNode);
  const eSlot = compileVec3Slot(material.emissiveNode);
  const oSlot = compileScalarSlot(material.opacityNode);
  const rSlot = compileScalarSlot(material.roughnessNode);
  const mSlot = compileScalarSlot(material.metalnessNode);
  activeUniformSet = null;

  let evalColor = cSlot.evalFn;
  let evalEmissive = eSlot.evalFn;
  let evalOpacity = oSlot.evalFn;
  let evalRoughness = rSlot.evalFn;
  let evalMetalness = mSlot.evalFn;

  if (uSet.size > 0 && (evalColor || evalEmissive || evalOpacity || evalRoughness || evalMetalness)) {
    const deps = Array.from(uSet);
    const snap = new Float64Array(deps.length * 3);
    snap.fill(NaN);
    const stagger = nextTslMatSlot++ & 7;
    let checkedGen = -99;
    const cachedC = new Float32Array(3);
    const cachedE = new Float32Array(3);
    let cachedCOk = false;
    let cachedEOk = false;
    let cachedO: number | null = null;
    let cachedR: number | null = null;
    let cachedM: number | null = null;
    const cRaw = evalColor;
    const eRaw = evalEmissive;
    const oRaw = evalOpacity;
    const rRaw = evalRoughness;
    const mRaw = evalMetalness;

    const ensureSynced = () => {
      if (checkedGen > 0 && frameEvalGen - checkedGen < 8 && (frameEvalGen & 7) !== stagger) {
        return;
      }
      checkedGen = frameEvalGen;
      let dirty = false;
      for (let i = 0; i < deps.length; i++) {
        if (checkUniformDirty(deps[i], snap, i * 3)) dirty = true;
      }
      if (!dirty) return;
      if (cRaw) cachedCOk = cRaw(cachedC);
      if (eRaw) cachedEOk = eRaw(cachedE);
      if (oRaw) cachedO = oRaw();
      if (rRaw) cachedR = rRaw();
      if (mRaw) cachedM = mRaw();
    };

    if (cRaw) {
      evalColor = (out: Float32Array) => {
        ensureSynced();
        if (!cachedCOk) return false;
        out[0] = cachedC[0]!;
        out[1] = cachedC[1]!;
        out[2] = cachedC[2]!;
        return true;
      };
    }
    if (eRaw) {
      evalEmissive = (out: Float32Array) => {
        ensureSynced();
        if (!cachedEOk) return false;
        out[0] = cachedE[0]!;
        out[1] = cachedE[1]!;
        out[2] = cachedE[2]!;
        return true;
      };
    }
    if (oRaw) evalOpacity = () => (ensureSynced(), cachedO);
    if (rRaw) evalRoughness = () => (ensureSynced(), cachedR);
    if (mRaw) evalMetalness = () => (ensureSynced(), cachedM);
  }

  const info: ExtractedTslInfo = {
    hasColorNode: !!material.colorNode,
    hasEmissiveNode: !!material.emissiveNode,
    hasVertexColorAttr: colScan.hasVertColor,
    customColorAttr: colScan.customColorAttr,
    arrayLayerAttr: colScan.arrayLayerAttr,
    skipShellMask,
    map: colScan.texture,
    normalMap: nrmScan.texture,
    roughnessMap: rghScan.texture,
    emissiveMap: emiScan.texture,
    worldXzUv: colScan.worldXz,
    uvScaleX: colScan.sx,
    uvScaleY: colScan.sy,
    constColor: cSlot.constVal,
    constEmissive: eSlot.constVal,
    constOpacity: oSlot.constVal,
    constRoughness: rSlot.constVal,
    constMetalness: mSlot.constVal,
    evalColor,
    evalEmissive,
    evalOpacity,
    evalRoughness,
    evalMetalness,
  };

  material.__vitaTslInfo = info;
  return info;
}
