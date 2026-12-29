import type * as THREE from "three/webgpu";
import { Fn, cameraNear, ivec2, positionView, screenCoordinate, textureLoad, vec4 } from "three/tsl";
import { pixelsWGSL } from "../../shared/pixels.ts";
import type { ViewProgram } from "../../shared/program.ts";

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
fn thinEye(pixel: vec2i, size: vec2u) -> vec3f {
  return select(unproject(pixel,size,0.0).xyz,params.eye,params.perspective>0.5);
}
`;
export const thinDeclarations = thinTargets + /* wgsl */ `
struct PaneRay { position: vec3f, bias: f32, normal: vec3f }
// Where the ray of a pixel leaves its pane, if nothing solid is in front of it.
fn paneRay(pixel: vec2i, size: vec2u, ray: ptr<function,PaneRay>) -> bool {
  let z = textureLoad(thinDepth,pixel,0);
  if (z>=textureLoad(depth,pixel,0)) { return false; }
  let n = decodeOct(textureLoad(thinGuide,pixel,0).xy);
  let p = unproject(pixel,size,z);
  // A bump can face away from the eye.
  if (dot(n,thinEye(pixel,size)-p.xyz)<=0.0) { return false; }
  *ray = PaneRay(p.xyz,receiverBias(p,n,size),n);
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
@group(0) var thinCells: texture_2d<f32>;

// The slope is what the normal turns by from one pixel to the next where both see the same distant thing.
struct Pane { position: vec3f, normal: vec3f, view: vec3f, rough: f32, range: f32, slope: f32 }
fn paneAt(pixel: vec2i) -> Pane {
  let size = textureDimensions(thinGuide);
  let guide = textureLoad(thinGuide,pixel,0);
  let p = unproject(pixel,size,textureLoad(thinDepth,pixel,0));
  let away = thinEye(pixel,size)-p.xyz;
  let halfPixel = abs(p.w)*length(params.worldFromClip[1].xyz)/f32(size.y);
  return Pane(p.xyz,decodeOct(guide.xy),normalize(away),guide.z,length(away),halfPixel/length(away));
}

// A lobe that lies within a pixel needs no blur, like that of a mirror. One that reaches a pixel to each side has all of it.
fn blurred(c: Pane) -> f32 { return saturate(2.0*c.rough*c.rough/c.slope-1.0); }

// How well a pixel fits into the surface of a pane, however flat it is seen.
fn beside(c: Pane, q: Pane) -> f32 {
  return saturate(1.0-abs(dot(c.normal,q.position-c.position))/(c.range*0.014+0.002));
}

// The blur adds up the lobe for cells of 2x2 pixels, which it is wider than. The first pixel that shows a pane stands for
// its cell: at an edge that is not always the first of the four.
fn pixelOf(cell: vec2i) -> vec2i {
  let last = vec2i(textureDimensions(thinGuide))-1;
  for (var i=0; i<3; i++) {
    let pixel = min(cell*2+vec2i(i&1,i>>1),last);
    if (textureLoad(thinDepth,pixel,0)<textureLoad(depth,pixel,0)) { return pixel; }
  }
  return min(cell*2+1,last);
}

// Each cell has the mean of its rays.
@compute @workgroup_size(8,8)
fn thinHalf(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy>=textureDimensions(thinOutput))) { return; }
  let first = pixelOf(vec2i(id.xy));
  var sum = vec4f(0);
  var count = 0.0;
  if (textureLoad(thinInput,first,0).a>0.0) {
    let c = paneAt(first);
    if (blurred(c)>0.0) {
      for (var i=0; i<4; i++) {
        let at = min(vec2i(id.xy)*2+vec2i(i&1,i>>1),vec2i(textureDimensions(thinInput))-1);
        let ray = textureLoad(thinInput,at,0);
        if (ray.a<=0.0 || beside(c,paneAt(at))<=0.0) { continue; }
        sum += vec4f(ray.rgb,1.0/ray.a);
        count += 1.0;
      }
    }
  }
  textureStore(thinOutput,id.xy,select(vec4f(0),vec4f(sum.rgb/count,min(count/sum.a,MISSED)),count>0.0));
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
  let q = paneAt(pixelOf(at));
  return abs(q.range-range)<=max(0.002,c.range*0.022)*f32(away) && abs(q.rough-c.rough)<=0.08;
}

// Adds up the lobe of a pane over the slopes of its facets, from the mirror direction outward to each side. Every cell
// counts for the slopes between its two edges, so that a small lamp neither drops out nor repeats. Something near takes
// larger steps than what is behind it. The slopes it skips belong to the background, and it hides those it runs ahead
// of. Farther out more cells share the shape of the pane, but each keeps the distance of its own hit. Gaps, folds and
// other panes end the row at the very cell. What was seen last then stands for the rest, but only as far as the row has
// shown of the lobe: next to an edge the other side counts.
fn filterThin(cell: vec2i, axis: vec2i) {
  let size = vec2i(textureDimensions(thinInput));
  if (any(cell>=size)) { return; }
  let centre = textureLoad(thinInput,cell,0);
  if (centre.a<=0.0) { textureStore(thinOutput,cell,vec4f(0)); return; }
  let c = paneAt(pixelOf(cell));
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
        let q = paneAt(pixelOf(cell+axis*side*(k+cells)));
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
  textureStore(thinOutput,cell,vec4f(sum.rgb,min(1.0/sum.a,MISSED)));
}
@compute @workgroup_size(8,8)
fn thinHorizontal(@builtin(global_invocation_id) id: vec3u) { filterThin(vec2i(id.xy),vec2i(1,0)); }
@compute @workgroup_size(8,8)
fn thinVertical(@builtin(global_invocation_id) id: vec3u) { filterThin(vec2i(id.xy),vec2i(0,1)); }

// Every pixel has its own ray, or the blur between the cells around it.
@compute @workgroup_size(8,8)
fn thinFull(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(thinInput);
  if (any(id.xy>=size)) { return; }
  let ray = textureLoad(thinInput,id.xy,0);
  if (ray.a<=0.0) { textureStore(thinOutput,id.xy,vec4f(0)); return; }
  let c = paneAt(vec2i(id.xy));
  var light = ray.rgb;
  let blur = blurred(c);
  if (blur>0.0) {
    let place = vec2f(id.xy)*0.5-0.25;
    let base = vec2i(floor(place));
    let part = fract(place);
    var sum = vec4f(0);
    for (var i=0; i<4; i++) {
      let side = vec2i(i&1,i>>1);
      let cell = base+side;
      if (any(cell<vec2i(0)) || any(cell>=vec2i(textureDimensions(thinCells)))) { continue; }
      let tap = textureLoad(thinCells,cell,0);
      if (tap.a<=0.0) { continue; }
      let near = select(1.0-part,part,side==vec2i(1));
      sum += vec4f(tap.rgb,1.0)*near.x*near.y*beside(c,paneAt(pixelOf(cell)));
    }
    light = mix(light,sum.rgb/max(sum.a,1e-4),select(0.0,blur,sum.a>1e-4));
  }
  // The camera pass finds its own pane by the range.
  textureStore(thinOutput,id.xy,vec4f(light,min(c.range,MISSED)));
}
`;

// Only the front pane owns the sample, which its range tells. Three's radiance stays on deeper layers and where no ray fits.
export function resolveThinRadiance(target: THREE.StorageTexture, ortho: boolean) {
  return Fn(() => {
    const range = (ortho ? positionView.z.negate().sub(cameraNear) : positionView.length()).toVar();
    const light = textureLoad(target,ivec2(screenCoordinate.xy)).toVar();
    const error = range.sub(light.a).abs().div(range.mul(0.002).add(0.002));
    return vec4(light.rgb, light.a.greaterThan(0).select(error.oneMinus().mul(5).saturate(),0));
  })();
}
