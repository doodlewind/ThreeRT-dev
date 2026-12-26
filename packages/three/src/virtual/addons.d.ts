// The meshoptimizer modules that three.js ships without types: the few functions build.ts calls.
declare module "three/addons/libs/meshopt_clusterizer.module.js" {
  type Meshlet = { vertices: Uint32Array; triangles: Uint8Array };
  type Buffers = { meshlets: Uint32Array; vertices: Uint32Array; triangles: Uint8Array; meshletCount: number };
  type Bounds = { centerX: number; centerY: number; centerZ: number; radius: number; coneAxisX: number; coneAxisY: number; coneAxisZ: number; coneCutoff: number };
  export const MeshoptClusterizer: {
    ready: Promise<void>;
    buildMeshlets(indices: Uint32Array, positions: Float32Array, stride: number, maxVertices: number, maxTriangles: number, coneWeight?: number): Buffers;
    extractMeshlet(buffers: Buffers, index: number): Meshlet;
    computeClusterBounds(indices: Uint32Array, positions: Float32Array, stride: number): Bounds;
    computeMeshletBounds(buffers: Buffers, positions: Float32Array, stride: number): Bounds | Bounds[];
  };
}
declare module "three/addons/libs/meshopt_simplifier.module.js" {
  type Flags = "LockBorder" | "Sparse" | "ErrorAbsolute" | "Prune" | "Regularize" | "Permissive";
  export const MeshoptSimplifier: {
    ready: Promise<void>;
    simplify(indices: Uint32Array, positions: Float32Array, stride: number, target: number, error: number, flags?: Flags[]): [Uint32Array, number];
    simplifyWithAttributes(indices: Uint32Array, positions: Float32Array, stride: number, attributes: Float32Array, attributeStride: number,
      weights: number[], lock: Uint8Array | null, target: number, error: number, flags?: Flags[]): [Uint32Array, number];
    simplifySloppy(indices: Uint32Array, positions: Float32Array, stride: number, lock: Uint8Array | null, target: number, error: number): [Uint32Array, number];
    getScale(positions: Float32Array, stride: number): number;
  };
}
