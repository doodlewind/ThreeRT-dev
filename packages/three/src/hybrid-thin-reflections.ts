import type * as THREE from "three/webgpu";
import { Fn, cameraNear, float, ivec2, positionView, screenCoordinate, textureLoad, vec2, vec3, vec4 } from "three/tsl";
import { pixelsWGSL } from "./hybrid-pixels.ts";
import type { ViewProgram } from "./hybrid-variant.ts";

// A second depth buffer keeps alpha-blended geometry out of the opaque
// motion history and the screen-space shadow mask.
const thinTargets = /* wgsl */ `
@group(0) var thinGuide: texture_2d<f32>;
@group(0) var thinOutput: texture_storage_2d<rgba16float,write>;
`;
export const thinDeclarations = thinTargets + /* wgsl */ `
@group(0) var thinDepth: texture_depth_2d;
struct EyeRay {
  position: vec3f, bias: f32, normal: vec3f, gloss: vec3f,
  rough: f32, metal: f32, diffuse: u32, specular: u32
}
`;

export const thinFilterWGSL = (view: ViewProgram) => /* wgsl */ `
${pixelsWGSL(view)}
${thinTargets}
@group(0) var thinInput: texture_2d<f32>;

// The opaque denoiser cannot reproject this layer. Use the actual guide
// tap for each interleaved ray, widen the support with GGX alpha, and
// stop on gaps, corners, roughness and range discontinuities.
fn filterThin(cell: vec2i, axis: vec2i) {
  let size = textureDimensions(thinInput);
  if (any(vec2u(cell)>=size)) { return; }
  let centre = textureLoad(thinInput,cell,0);
  if (centre.a<=0.0) { textureStore(thinOutput,cell,vec4f(0)); return; }
  let full = textureDimensions(thinGuide);
  let guide = textureLoad(thinGuide,gridPixel(cell,full,reflectionStride),0);
  let normal = decodeOct(guide.xy);
  let sigma = clamp(0.36 + guide.w*guide.w*40.0,0.38,6.0);
  let support = i32(ceil(sigma*2.0));
  var sum = vec4f(centre.rgb,1.0);
  for (var side = -1; side<=1; side+=2) {
    var previous = centre.a;
    for (var k=1; k<=support; k++) {
      let q = cell + axis*(side*k);
      if (any(q<vec2i(0)) || any(vec2u(q)>=size)) { break; }
      let tap = textureLoad(thinInput,q,0);
      if (tap.a<=0.0 || abs(tap.a-previous)>max(0.002,centre.a*0.022)) { break; }
      let g = textureLoad(thinGuide,gridPixel(q,full,reflectionStride),0);
      if (abs(g.w-guide.w)>0.08 || dot(decodeOct(g.xy),normal)<0.985) { break; }
      let d = f32(k)/sigma;
      sum += vec4f(tap.rgb,1.0)*exp(-0.5*d*d);
      previous = tap.a;
    }
  }
  textureStore(thinOutput,cell,vec4f(sum.rgb/sum.a,centre.a));
}
@compute @workgroup_size(8,8)
fn thinHorizontal(@builtin(global_invocation_id) id: vec3u) { filterThin(vec2i(id.xy),vec2i(1,0)); }
@compute @workgroup_size(8,8)
fn thinVertical(@builtin(global_invocation_id) id: vec3u) { filterThin(vec2i(id.xy),vec2i(0,1)); }
`;

// Share the indirect call site with opaque receivers. A second call can
// double the complete inlined secondary material program on real devices.
// Sky behind a pane is valid, even when no opaque guide was generated.
export const thinTrace = (recover = false) => /* wgsl */ `
  var reflected = vec4f(0);
  let paneZ = textureLoad(thinDepth,pixel,0);
  for (var layer=0u; layer<${recover ? "select(2u,1u,repair)" : "2u"}; layer++) {
    if (layer==0u) {
      if (query.specular+query.diffuse==0u) { continue; }
    } else {
      if (!traceReflection || paneZ>=z) { break; }
      let guide = textureLoad(thinGuide,pixel,0);
      let n = decodeOct(guide.xy);
      let p = unproject(pixel,size,paneZ);
      let eye = select(unproject(pixel,size,0.0).xyz,params.eye,params.perspective>0.5);
      reflected.a = min(length(eye-p.xyz),65504.0);
      query = EyeRay(p.xyz,receiverBias(p,n,size),n,n,guide.w,guide.z,0u,params.reflectionRays);
    }
    // A pane stores depth in alpha. Only opaque taps share the PDF weight.
    let light = indirect(layer==1u,query.position,query.bias,query.normal,query.gloss,query.rough,query.metal,
                         id.xy,query.diffuse,query.specular,layer==0u${recover ? " && !repair" : ""});
    if (layer==0u) { radiance=light; }
    else { reflected=vec4f(light[1].rgb,reflected.a); }
  }
  ${recover ? "if (!repair && traceReflection) { textureStore(thinOutput,reflectionCell,reflected); }" : "if (traceReflection) { textureStore(thinOutput,reflectionCell,reflected); }"}`;

// Only the front pane owns the sample. Depth-gate each tap and retain
// Three's radiance on deeper layers, at silhouettes or when no ray fits.
export function resolveThinRadiance(
  target: THREE.StorageTexture, half: boolean, ortho: boolean, visible: THREE.Node<"float">
) {
  return Fn(() => {
    const range = (ortho ? positionView.z.negate().sub(cameraNear) : positionView.length()).toVar();
    const coord = screenCoordinate.xy.mul(half ? 0.5 : 1).sub(0.5).toVar();
    const base = coord.floor().toVar(), delta = coord.fract().toVar();
    const sum = vec3(0).toVar(), mass = float(0).toVar();
    for (let i=0;i<(half?4:1);i++) {
      const x=i&1, y=i>>1;
      const tap = textureLoad(target,ivec2(base.add(vec2(x,y)))).toVar();
      const spatial = (x?delta.x:delta.x.oneMinus()).mul(y?delta.y:delta.y.oneMinus());
      const error = range.sub(tap.a).abs().div(range.mul(half?0.014:0.002).add(0.002));
      const w = tap.a.greaterThan(0).select(spatial.mul(error.oneMinus().saturate()),0).toVar();
      sum.addAssign(tap.rgb.mul(w));
      mass.addAssign(w);
    }
    const radiance = sum.div(mass.max(0.0001)).mul(visible);
    return vec4(radiance, mass.mul(5).saturate());
  })();
}
