// Inputs to a hybrid surface program, independent of the camera shader.
// A material revision asks us to revalidate all of them. Node identity
// alone misses in-place edits. A WGSL hash misses the bindings captured by
// the compiled program. Only reuse expressions with known, explicit inputs.
import * as T from "three/webgpu";
import {
  batchColor,
  batchIndirectIndex,
  instanceColor,
  instanceIndex,
  normalView,
  normalWorld,
  positionViewDirection,
  positionWorld,
  time,
} from "three/tsl";
import type { Surface } from "../../scene/sections.ts";
import type { Node } from "../../../tsl-compat.ts";
import type { SurfaceFootprint } from "../../../types.ts";
import { environmentTexture } from "../../../three-compat.ts";
import { inactiveScatterSlot } from "../../../tsl.ts";
import { drawnCorners, drawnTriangle } from "../../../virtual/drawn.ts";
import { customLighting } from "./models.ts";

const materials = new Set(
  [
    T.NodeMaterial,
    T.MeshBasicNodeMaterial,
    T.MeshStandardNodeMaterial,
    T.MeshPhysicalNodeMaterial,
    T.MeshPhongNodeMaterial,
    T.MeshLambertNodeMaterial,
    T.MeshToonNodeMaterial,
    T.MeshNormalNodeMaterial,
    T.MeshMatcapNodeMaterial,
    T.ShadowNodeMaterial,
  ].map(type => type.prototype)
);
const values = new Set([T.Color, T.Vector2, T.Vector3, T.Vector4, T.Matrix3, T.Matrix4].map(type => type.prototype));
const maps = new Set([T.Texture, T.DataTexture, T.CanvasTexture].map(type => type.prototype));

// hitInputs substitutes these exact Three singletons with ray inputs.
// Their raster implementations can contain functions or update callbacks.
const rayInputs = new Set<Node>([
  drawnTriangle,
  drawnCorners,
  positionWorld,
  normalWorld,
  normalView,
  positionViewDirection,
  time,
  instanceIndex,
  instanceColor,
  batchColor,
  batchIndirectIndex,
]);

// Receiving shadows and writing extra attachments belong to the camera.
// Light lists are evaluated separately for every draw. For plain NodeMaterial
// the presence of a list can still select the lighting model. A picture as the environment
// is in the record of the material.
function separateSlot(material: Surface, name: string, value: unknown) {
  return (
    name === "lightsNode" ||
    (name === "envNode" && !!environmentTexture(material)) ||
    name === "receivedShadowPositionNode" ||
    (name === "receivedShadowNode" && typeof value === "function") ||
    (name === "mrtNode" && !material.mrtNode?.has("output"))
  );
}

type Revision = { nodes: boolean; inputs?: unknown[] };
const plain: Revision = { nodes: false };
const dynamic: Revision = { nodes: true };

// Inspect the material only on a cache miss or version change. Most draws
// don't need a node compiler. An unknown graph always takes the full path.
export function surfaceRevision(material: Surface, footprint: SurfaceFootprint): Revision {
  if (!material.isNodeMaterial) return plain;
  if (customLighting(material)) return dynamic;
  const fields = material as unknown as Record<string, Node>;
  let graph: ReturnType<typeof snapshot>;
  try {
    for (const slot in fields) {
      if (!slot.endsWith("Node")) continue;
      const node = fields[slot];
      if (node == null || inactiveScatterSlot(material, slot) || separateSlot(material, slot, node)) continue;
      if (typeof node === "function") return dynamic;
      if (!node.isNode) continue;
      if (node.isShaderCallNodeInternal && !rayInputs.has(node)) return dynamic;
      const field = Object.getOwnPropertyDescriptor(material, slot);
      if (!field || !("value" in field)) return dynamic;
      graph ??= snapshot(material, footprint);
      if (!graph) return dynamic;
      graph.inputs.push(slot);
      if (!graph.visit(node)) return dynamic;
    }
  } catch {
    // An application accessor may require a builder. Leave the compiler
    // and its diagnostics in charge whenever inspection fails.
    return dynamic;
  }
  return graph ? { nodes: true, inputs: graph.inputs } : plain;
}

// Keep exact values and references local to the material's weak cache entry.
function snapshot(material: Surface, footprint: SurfaceFootprint) {
  const proto = Object.getPrototypeOf(material);
  if (
    !materials.has(proto) ||
    material.customProgramCacheKey !== proto.customProgramCacheKey ||
    material.setupLightingModel !== proto.setupLightingModel ||
    material.setupLighting !== proto.setupLighting ||
    material.positionNode ||
    material.vertexNode ||
    material.castShadowPositionNode
  )
    return;
  const inputs: unknown[] = [
    proto,
    footprint,
    material.vertexColors,
    material.flatShading,
    material.side,
    material.alphaTest > 0,
    material.lights,
    !!material.lightsNode,
    T.ColorManagement.enabled,
    T.ColorManagement.workingColorSpace,
  ];
  const seen = new Set<Node>();
  function visit(n: Node): boolean {
    inputs.push(n);
    if (n == null || seen.has(n)) return true;
    seen.add(n);
    if (rayInputs.has(n)) {
      inputs.push(n.version);
      return true;
    }
    const type = Object.getPrototypeOf(n);
    if (
      n.isNode !== true ||
      n.updateType !== "none" ||
      n.updateBeforeType !== "none" ||
      n.updateAfterType !== "none" ||
      n.setup !== type.setup ||
      n.generate !== type.generate ||
      n.build !== type.build ||
      n.getNodeType !== type.getNodeType ||
      n.getHash !== type.getHash
    )
      return false;
    inputs.push(type, n.version, n.nodeType, n.name);
    if (type === T.ConstNode.prototype || type === T.UniformNode.prototype) {
      const value = n.value;
      const scalar = typeof value === "number" || typeof value === "boolean";
      const kind = scalar ? typeof value : value && Object.getPrototypeOf(value);
      if (!scalar && !values.has(kind)) return false;
      inputs.push(kind, n.precision, n.isWeak, n.groupNode);
      // Uniform values are read from the live node on every frame.
      if (type === T.ConstNode.prototype) {
        if (scalar) inputs.push(value);
        else inputs.push(...value.toArray());
      } else if (n.getUniformHash !== type.getUniformHash) return false;
      return true;
    }
    if (type === T.AttributeNode.prototype) {
      if (n.getAttributeName !== type.getAttributeName) return false;
      inputs.push(n.getAttributeName());
      return true;
    }
    if (type === T.TextureNode.prototype) {
      const map = n.value;
      if (
        !map?.isTexture ||
        !maps.has(Object.getPrototypeOf(map)) ||
        map.isRenderTargetTexture ||
        n.getUniformHash !== type.getUniformHash ||
        Object.hasOwn(n, "value") ||
        n.biasNode ||
        n.gradNode ||
        n.depthNode ||
        n.compareNode ||
        n.gatherNode ||
        n.offsetNode
      )
        return false;
      inputs.push(
        map,
        map.uuid,
        map.version,
        map.type,
        map.format,
        map.colorSpace,
        map.channel,
        map.flipY,
        map.minFilter,
        map.magFilter,
        n.sampler,
        n.updateMatrix,
        n.mergeable
      );
      return visit(n.referenceNode) && visit(n.uvNode) && visit(n.levelNode);
    }
    if (type === T.OperatorNode.prototype || type === T.MathNode.prototype) {
      inputs.push(n.op, n.method);
      return visit(n.aNode) && visit(n.bNode) && visit(n.cNode);
    }
    if (type === T.SplitNode.prototype || type === T.ConvertNode.prototype) {
      inputs.push(n.components, n.convertTo);
      return visit(n.node);
    }
    if (type === T.JoinNode.prototype) {
      inputs.push(n.nodes.length);
      return n.nodes.every(visit);
    }
    if (type === T.NormalMapNode.prototype) {
      inputs.push(n.normalMapType, n.unpackNormalMode);
      return visit(n.node) && visit(n.scaleNode);
    }
    // In particular Fn() can close over arbitrary application state.
    return false;
  }
  return { inputs, visit };
}

export function sameInputs(a: unknown[], b: unknown[] | undefined) {
  return b !== undefined && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
}
