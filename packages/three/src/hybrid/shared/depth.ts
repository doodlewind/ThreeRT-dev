import type { Camera, Matrix4 } from "three/webgpu";

// Invert the projection the GPU actually used. For a distant perspective
// receiver, M[2]*z and M[3] are large and nearly cancel. Collect their sum
// in double precision before upload, then evaluate in powers of (z - 1).
// Preserve the ordinary orthographic origin and the two footprint vectors.
export function depthTransform(camera: Camera, out: Matrix4) {
  // Orthographic depth has no perspective divide. Retain the exact
  // inverse supplied by the camera, including its off-centre translation.
  if (camera.projectionMatrixInverse.elements[11] === 0) {
    return out.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
  }
  const a = out.copy(camera.projectionMatrix).elements;
  for (let i = 0; i < 16; i++) a[i] = Math.fround(a[i]);
  out.invert().premultiply(camera.matrixWorld);
  for (let i = 12; i < 16; i++) a[i] += a[i - 4];
  return out;
}

export const depthWGSL = /* wgsl */ `
fn worldFromDepth(m: mat4x4f, uv: vec2f, z: f32) -> vec4f {
  let d = select(z, z - 1.0, m[2].w != 0.0);
  return m * vec4f(uv * vec2f(2, -2) + vec2f(-1, 1), d, 1.0);
}
`;
