// What a mesh is raised by: its own displacement map, a map that its material names, or the relief that its normal map
// stands for.
import * as THREE from "three/webgpu";

/** `userData.threeRTTessellation` of a mesh or of its material. False leaves it as it is. */
export interface TessellationSettings {
  /** A height map, as `displacementMap` has it: the first channel. */
  map?: THREE.Texture;
  /** Units of length between black and white, and at black. */
  scale?: number;
  bias?: number;
  /** Take the heights from the normal map, which has to tile. */
  normalMap?: boolean;
  /** How much deeper than the normal map says. Default 1. */
  depth?: number;
  /** Rounds a mesh between its normals, from 0 to 1 (Phong tessellation; 0.75 is a good value). */
  smooth?: number;
  /** Relief begins this far from where the surface ends, folds or has a seam in its uv. Default 0.02 for a normal map, and none
   *  for a displacement map, which moves these places too. */
  seam?: number;
  /** Where relief ends, in units from the camera. Default: where it is less than a pixel deep, and that of the options for a normal map. */
  distance?: number;
}

export interface Relief {
  kind: "map" | "normals" | "smooth";
  texture: THREE.Texture | null;
  scale: number;
  bias: number;
  smooth: number;
  seam: number;
  distance: number;
  /** The shading has the slopes already. */
  shaded: boolean;
}

type Lit = THREE.MeshPhysicalNodeMaterial;
const tiles = (t: THREE.Texture) => t.wrapS !== THREE.ClampToEdgeWrapping && t.wrapT !== THREE.ClampToEdgeWrapping;

export interface ReliefDefaults { normalMaps: boolean; depth: number; seam: number; distance: number }

/** Nothing if a mesh is not to be tessellated, or a word for why it cannot be. */
export function reliefOf(mesh: THREE.Mesh, options: ReliefDefaults): Relief | string | undefined {
  const { material, geometry: g } = mesh;
  if (Array.isArray(material)) {
    return material.some(m => (m as Lit).displacementMap || m.userData.threeRTTessellation) ? "material-groups" : undefined;
  }
  const m = material as Lit;
  const own = mesh.userData.threeRTTessellation ?? m?.userData.threeRTTessellation as TessellationSettings | boolean | undefined;
  if (!m || own === false) return;
  const set: TessellationSettings = own && typeof own === "object" ? own : {};
  const map = set.map ?? m.displacementMap ?? null, asked = own !== undefined || !!m.displacementMap;
  const normals = !map && !!m.normalMap && (set.normalMap ?? options.normalMaps);
  if (!map && !normals && !set.smooth) return asked && own !== true ? "nothing-to-raise" : undefined;
  // Those that nobody has asked for are left without a word.
  const issue = issueOf(mesh, m, g);
  if (issue) return asked ? issue : undefined;
  const base = { smooth: set.smooth ?? 0, shaded: !!(m.normalMap || m.normalNode) };
  if (map) {
    const native = map === m.displacementMap;
    return { ...base, kind: "map", texture: map, scale: set.scale ?? (native ? m.displacementScale : 1), bias: set.bias ?? (native ? m.displacementBias : 0),
      seam: set.seam ?? 0, distance: set.distance ?? Infinity };
  }
  if (normals) {
    const texture = m.normalMap!;
    if (!tiles(texture)) return set.normalMap ? "normal-map-does-not-tile" : undefined;
    if (m.normalMapType !== THREE.TangentSpaceNormalMap) return set.normalMap ? "normal-map-space" : undefined;
    // (`normalScale` is about the light: a wet street has a lower one, and its stones stay as they are.)
    return { ...base, kind: "normals", texture, scale: (set.depth ?? 1) * options.depth, bias: 0, seam: set.seam ?? options.seam,
      distance: set.distance ?? options.distance };
  }
  return { ...base, kind: "smooth", texture: null, scale: 0, bias: 0, seam: set.seam ?? options.seam, distance: set.distance ?? options.distance };
}

const known = /^(position|normal|tangent|color|uv[1-3]?)$/;
function issueOf(mesh: THREE.Mesh, m: Lit, g: THREE.BufferGeometry) {
  const o = mesh as THREE.Mesh & { isSkinnedMesh?: boolean; isInstancedMesh?: boolean; isBatchedMesh?: boolean };
  if (o.isSkinnedMesh) return "skinned";
  if (o.isInstancedMesh || (g as THREE.InstancedBufferGeometry).isInstancedBufferGeometry) return "instanced";
  if (o.isBatchedMesh) return "batched";
  if (mesh.morphTargetInfluences?.length) return "morph-targets";
  if ((g as { isVirtualGeometry?: boolean }).isVirtualGeometry) return "virtual-geometry";
  if ((g as { isStreamedGeometry?: boolean }).isStreamedGeometry || g.indirect) return "gpu-geometry";
  if (m.positionNode) return "position-node";
  if (m.wireframe) return "wireframe";
  const p = g.getAttribute("position"), n = g.getAttribute("normal");
  if (!p || !n || p.itemSize !== 3) return "attributes";
  // Rays read the colour, the normal and the uv of the triangles that compute makes, and no other attribute. A program that
  // may ask for one would show something else in a mirror than on the screen.
  if ((m as { isNodeMaterial?: boolean }).isNodeMaterial && Object.keys(g.attributes).some(name => !known.test(name)) &&
      Object.entries(m).some(([key, v]) => key.endsWith("Node") && v?.isNode)) return "node-attributes";
  for (const a of Object.values(g.attributes)) {
    if ((a as { isStorageBufferAttribute?: boolean }).isStorageBufferAttribute || (a as { isInstancedBufferAttribute?: boolean }).isInstancedBufferAttribute) return "gpu-geometry";
    if (a.count < p.count) return "attributes";
    // Some pages give the arrays back once the GPU has them.
    const data = (a as THREE.InterleavedBufferAttribute).data, { array } = data ?? a;
    if (array.length < (data ? data.count * data.stride : a.count * a.itemSize)) return "released";
  }
}
