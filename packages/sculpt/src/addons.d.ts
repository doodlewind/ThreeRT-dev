// The meshoptimizer module that three.js ships without types: the functions mesh.ts calls.
declare module "three/addons/libs/meshopt_simplifier.module.js" {
  export const MeshoptSimplifier: {
    ready: Promise<void>;
    simplifyWithAttributes(indices: Uint32Array, positions: Float32Array, stride: number, attributes: Float32Array, attributeStride: number,
      weights: number[], lock: Uint8Array | null, target: number, error: number, flags?: ("LockBorder" | "Sparse" | "ErrorAbsolute" | "Prune" | "Regularize" | "Permissive")[]): [Uint32Array, number];
    getScale(positions: Float32Array, stride: number): number;
  };
}
