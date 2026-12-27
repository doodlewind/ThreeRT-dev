import type * as THREE from "three/webgpu";
import { Fn, cameraNear, float, ivec2, positionView, screenCoordinate, textureLoad, vec2, vec3, vec4 } from "three/tsl";
import { pixelsWGSL } from "../view/pixels.ts";
import type { ViewProgram } from "../view/program.ts";

// Reflections in see-through surfaces. The nearest one of a pixel sends a single ray in the mirror direction, and a
// filter widens the image to what the roughness makes of it. A few rays spread over the lobe would each find a lamp
// or miss it, and without a history that shows as sparks around every small light.

// A second depth buffer keeps alpha-blended geometry out of the opaque
// motion history and the screen-space shadow mask.
const thinTargets = /* wgsl */ `
@group(0) var thinGuide: texture_2d<f32>;
@group(0) var thinDepth: texture_depth_2d;
@group(0) var thinOutput: texture_storage_2d<rgba16float,write>;
// How far a ray went that met nothing.
const MISSED = 65504.0;
// Without a history the layer keeps to one pixel of each cell. Taking turns would only shake the image.
fn thinPixel(cell: vec2i) -> vec2i { return cell*reflectionStride; }
fn thinEye(pixel: vec2i, size: vec2u) -> vec3f {
  return select(unproject(pixel,size,0.0).xyz,params.eye,params.perspective>0.5);
}
`;
export const thinDeclarations = thinTargets + /* wgsl */ `
struct EyeRay {
  position: vec3f, bias: f32, normal: vec3f, gloss: vec3f,
  rough: f32, metal: f32, diffuse: u32, specular: u32
}
// The pane of a cell and the ray in its mirror direction, if nothing solid is in front of it.
fn paneRay(cell: vec2i, size: vec2u, ray: ptr<function,EyeRay>) -> bool {
  let spot = thinPixel(cell);
  let z = textureLoad(thinDepth,spot,0);
  if (z>=textureLoad(depth,spot,0)) { return false; }
  let n = decodeOct(textureLoad(thinGuide,spot,0).xy);
  let p = unproject(spot,size,z);
  // A bump can face away from the eye.
  if (dot(n,thinEye(spot,size)-p.xyz)<=0.0) { return false; }
  *ray = EyeRay(p.xyz,receiverBias(p,n,size),n,n,0.0,0.0,0u,1u);
  return true;
}
// The light, and how far away it is.
fn paneLight(light: vec4f) -> vec4f { return vec4f(light.rgb,select(MISSED,min(light.w,0.99*MISSED),light.w>0.0)); }
`;

/** Cells the filter reaches to each side. */
const reach = 1024;

export const thinFilterWGSL = (view: ViewProgram) => /* wgsl */ `
${pixelsWGSL(view)}
${thinTargets}
@group(0) var thinInput: texture_2d<f32>;

struct Pane { position: vec3f, normal: vec3f, view: vec3f, rough: f32, range: f32 }
fn paneAt(cell: vec2i) -> Pane {
  let size = textureDimensions(thinGuide);
  let pixel = thinPixel(cell);
  let guide = textureLoad(thinGuide,pixel,0);
  let position = unproject(pixel,size,textureLoad(thinDepth,pixel,0)).xyz;
  let away = thinEye(pixel,size)-position;
  return Pane(position,decodeOct(guide.xy),normalize(away),guide.z,length(away));
}

// The slope a facet of c needs to show it what the ray of q has found.
fn facet(c: Pane, q: Pane, distance: f32) -> f32 {
  let light = normalize(q.position+reflect(-q.view,q.normal)*distance-c.position);
  let cosine = saturate(dot(c.normal,normalize(c.view+light)));
  return sqrt(1.0-cosine*cosine)/max(cosine,1e-3);
}

// How much of one side of a GGX lobe lies below a slope, measured in alpha and seen along one axis.
fn within(slope: f32) -> f32 { return slope/sqrt(1.0+slope*slope); }

// Whether a cell is part of the same pane, this many cells away from one that is.
fn samePane(c: Pane, range: f32, at: vec2i, away: i32) -> bool {
  if (any(at<vec2i(0)) || any(at>=vec2i(textureDimensions(thinInput))) || textureLoad(thinInput,at,0).a<=0.0) { return false; }
  let q = paneAt(at);
  return abs(q.range-range)<=max(0.002,c.range*0.022)*f32(away) && abs(q.rough-c.rough)<=0.08;
}

// Adds up the lobe of a pane over the slopes of its facets, from the mirror direction outward to each side. Every cell
// counts for the slopes between its two edges, so that a small lamp neither drops out nor repeats. Something near takes
// larger steps than what is behind it. The slopes it skips belong to the background, and it hides those it runs ahead
// of. Farther out more cells share the shape of the pane, but each keeps the distance of its own hit. Gaps, folds and
// other panes end the row at the very cell. What was seen last then stands for the rest, but only as far as the row has
// shown of the lobe: next to an edge the other side counts.
fn filterThin(cell: vec2i, axis: vec2i, last: bool) {
  let size = vec2i(textureDimensions(thinInput));
  if (any(cell>=size)) { return; }
  let centre = textureLoad(thinInput,cell,0);
  if (centre.a<=0.0) { textureStore(thinOutput,cell,vec4f(0)); return; }
  let c = paneAt(cell);
  let alpha = c.rough*c.rough;
  var mass = 1e-4;
  var sum = mass*vec4f(centre.rgb,1.0/centre.a);
  for (var side=-1; side<=1; side+=2) {
    var range = c.range;
    var covered = 0.0;
    var light = vec4f(centre.rgb,1.0/centre.a);
    var k = 0;
    while (k<${reach} && covered<0.97) {
      let part = max(1,k/4);
      var cells = part;
      if (!samePane(c,range,cell+axis*side*(k+part),part)) {
        // The last one that is still on the pane.
        cells = 0;
        var beyond = part;
        while (beyond-cells>1) {
          let half = (cells+beyond)/2;
          if (samePane(c,range,cell+axis*side*(k+half),half)) { cells = half; } else { beyond = half; }
        }
      }
      if (cells>0) {
        let q = paneAt(cell+axis*side*(k+cells));
        range = q.range;
        // For each cell, from the pane itself and from how close the hit is.
        let bend = facet(c,q,MISSED)/(alpha*f32(k+cells));
        let near = max(0.0,facet(c,q,c.range)/(alpha*f32(k+cells))-bend)*c.range;
        for (var i=1; i<=cells; i++) {
          let tap = textureLoad(thinInput,cell+axis*side*(k+i),0);
          // A bar in front of the pane can be thinner than the step.
          if (tap.a<=0.0) { cells = 0; break; }
          let step = bend+near/tap.a;
          let hit = vec4f(tap.rgb,1.0/tap.a);
          let inner = max(covered,within((f32(k+i)-0.5)*step));
          let outer = max(inner,within((f32(k+i)+0.5)*step));
          sum += (inner-covered)*light+(outer-inner)*hit;
          covered = outer;
          light = mix(light,hit,1.0/f32(part));
        }
      }
      if (cells<part) { break; }
      k += part;
    }
    let rest = (1.0-covered)*covered;
    sum += rest*light;
    mass += covered+rest;
  }
  sum /= mass;
  // The camera pass finds its own pane by the range.
  textureStore(thinOutput,cell,vec4f(sum.rgb,select(min(1.0/sum.a,MISSED),min(c.range,MISSED),last)));
}
@compute @workgroup_size(8,8)
fn thinHorizontal(@builtin(global_invocation_id) id: vec3u) { filterThin(vec2i(id.xy),vec2i(1,0),false); }
@compute @workgroup_size(8,8)
fn thinVertical(@builtin(global_invocation_id) id: vec3u) { filterThin(vec2i(id.xy),vec2i(0,1),true); }
`;

// Share the indirect call site with opaque receivers. A second call can
// double the complete inlined secondary material program on real devices.
// Sky behind a pane is valid, even when no opaque guide was generated.
export const thinTrace = /* wgsl */ `
  var reflected = vec4f(0);
  for (var layer=0u; layer<2u; layer++) {
    if (layer==0u) {
      if (query.specular+query.diffuse==0u) { continue; }
    } else {
      if (!traceReflection || !paneRay(vec2i(reflectionCell),size,&query)) { break; }
    }
    // Only opaque taps share the PDF weight.
    let light = indirect(query.position,query.bias,query.normal,query.gloss,query.rough,query.metal,
                         id.xy,query.diffuse,query.specular,layer==0u);
    if (layer==0u) { radiance=light; }
    else { reflected=paneLight(light[1]); }
  }
  if (traceReflection) { textureStore(thinOutput,reflectionCell,reflected); }`;

// Only the front pane owns the sample. Depth-gate each tap and retain
// Three's radiance on deeper layers, at silhouettes or when no ray fits.
export function resolveThinRadiance(
  target: THREE.StorageTexture, half: boolean, ortho: boolean
) {
  return Fn(() => {
    const range = (ortho ? positionView.z.negate().sub(cameraNear) : positionView.length()).toVar();
    // The first pixel of a cell has its sample.
    const coord = screenCoordinate.xy.sub(0.5).mul(half ? 0.5 : 1).toVar();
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
    return vec4(sum.div(mass.max(0.0001)), mass.mul(5).saturate());
  })();
}
