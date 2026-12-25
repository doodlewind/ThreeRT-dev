import * as T from "three/webgpu";

// A secondary ray visits layers front to back. Carry the accumulated RGB
// and a multiplier for the unseen background. Each accepted blend must be
// expressible as constant + weight * background for every background RGB.
// No destination alpha or screen buffer is available to the ray.
const factors: readonly number[] = [T.ZeroFactor, T.OneFactor, T.SrcColorFactor, T.OneMinusSrcColorFactor,
  T.SrcAlphaFactor, T.OneMinusSrcAlphaFactor, T.DstColorFactor, T.OneMinusDstColorFactor];
const equations: readonly number[] = [T.AddEquation, T.SubtractEquation, T.ReverseSubtractEquation];

// optics.z uses groups of three for the face selection. Codes up to 16
// belong to the built-in blending modes. All numbers are exact in f32.
export function customBlendCode(m: T.Material) {
  if (m.blending !== T.CustomBlending) return;
  const eq = equations.indexOf(m.blendEquation);
  const src = factors.indexOf(m.blendSrc), dst = factors.indexOf(m.blendDst);
  if (eq < 0 || src < 0 || dst < 0 || dst >= 6) return;
  return 17 + 3 * (src + dst*8 + eq*64 + Number(m.premultipliedAlpha)*256);
}

export const customBlendWGSL = /* wgsl */ `
struct LayerBlend { added: vec3f, weight: vec3f }
fn sourceFactor(code: u32, color: vec3f, a: f32) -> vec3f {
  switch code {
    case 0u: { return vec3f(0); }
    case 1u: { return vec3f(1); }
    case 2u: { return color; }
    case 3u: { return 1.0-color; }
    case 4u: { return vec3f(a); }
    default: { return vec3f(1.0-a); }
  }
}
fn customBlend(z: f32, radiance: vec3f, a: f32) -> LayerBlend {
  let code = (u32(z)-17u)/3u;
  let src = code & 7u;
  let eq = (code >> 6u) & 3u;
  let color = select(radiance,radiance*a,(code & 256u) != 0u);
  let term = select(color,-color,eq == 2u);
  let dst = sourceFactor((code >> 3u) & 7u,color,a);
  let weight = select(dst,-dst,eq == 1u);
  // When a source factor reads destination RGB its contribution belongs
  // in the throughput of the continuation ray.
  if (src == 6u) { return LayerBlend(vec3f(0),weight+term); }
  if (src == 7u) { return LayerBlend(term,weight-term); }
  return LayerBlend(term*sourceFactor(src,color,a),weight);
}
`;
