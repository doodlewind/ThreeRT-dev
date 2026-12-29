/// <reference types="@webgpu/types" />
import type { Handle, RenderGraph, Resources } from "../../graph/graph.ts";
import { historyCoordinates, mirrorHistoryWGSL, previousPoseWGSL } from "../history/history.ts";
import { errorWGSL, SignalHistory } from "../history/history-filter.ts";
import { pixelsWGSL } from "../../shared/pixels.ts";
import { probeShareWGSL } from "../indirect/probes.ts";
import type { ViewProgram, Batch } from "../../shared/program.ts";

// What a mirror shows does not move with its surface, and a glossy lobe is noisier than any other light. So the
// reflections have a filter of their own, where the other signals share one (passes/history/history-filter.ts).

export const reflectionState = /* wgsl */ `
// What the history of a reflection knows of itself: the mean and the variance of the log energy of its samples, and how
// many frames it stands for. One that no longer fits counts for fewer of them, so this is not a whole number.
struct ReflectionState { mean: f32, variance: f32, frames: f32 }

// In 11, 10 and 11 bits. All zeros mean that there is no history.
fn unpackState(bits: u32) -> ReflectionState {
  let sigma = f32((bits >> 11u) & 1023u) * (11.0/1023.0);
  return ReflectionState(f32(bits & 2047u) * (22.0/2047.0),sigma*sigma,f32(bits >> 21u)/64.0);
}
fn packState(s: ReflectionState) -> u32 {
  return u32(round(saturate(s.mean/22.0)*2047.0)) |
    (u32(round(saturate(sqrt(max(0.0,s.variance))/11.0)*1023.0)) << 11u) | (u32(round(clamp(s.frames,0.0,31.0)*64.0)) << 21u);
}

fn reflectionEnergy(rgb: vec3f) -> f32 {
  // A 1/64 floor preserves relative differences in dim linear lighting.
  // log2(1 + 64 * maxFiniteFP16) fits in 22 stops.
  return log2(1.0 + 64.0*dot(abs(rgb),vec3f(0.2126,0.7152,0.0722)));
}
`;

export const lightRangeWGSL = /* wgsl */ `
// Average light in a compressed range, where one bright ray cannot outweigh
// all the others. A strength of one maps the brightest displayed white to a
// half. Keep the hue, and the sign of a correction to the environment.
fn compressLight(value: vec3f, strength: f32) -> vec3f {
  return value/(1.0+strength*dot(abs(value),vec3f(0.2126,0.7152,0.0722)));
}
fn expandLight(value: vec3f, strength: f32) -> vec3f {
  return value/max(1e-3,1.0-strength*dot(abs(value),vec3f(0.2126,0.7152,0.0722)));
}
`;

/** The blend of a new reflection with its history. */
export const reflectionBlend = /* wgsl */ `
fn toLumaChroma(c: vec3f) -> vec3f {
  return vec3f(dot(c,vec3f(0.25,0.5,0.25)),dot(c,vec3f(0.5,0.0,-0.5)),dot(c,vec3f(-0.25,0.5,-0.25)));
}
fn fromLumaChroma(c: vec3f) -> vec3f { return vec3f(c.x+c.y-c.z,c.x+c.z,c.x-c.y-c.z); }

// The light around a pixel in this frame, as luma and chroma: its mean, and how far it scatters.
struct Surroundings { center: vec3f, extent: vec3f }
struct HistoryShare { weight: f32, frames: f32, confidence: f32 }

// How many frames a reflection can stand for. All but the sharpest ones need several to average their noise. But once a
// surface moves on the screen, what it shows moves in its own way, and the past is soon in the wrong place: the smoother
// the surface, the more that shows.
fn reflectionFrames(rough: f32, moves: bool, everyPixel: bool) -> f32 {
  // With a ray for every pixel a still mirror has nearly no noise. Without one the frames fill in the pixels between.
  if (!moves) { return select(12.0,mix(3.0,12.0,saturate(rough/0.05)),everyPixel); }
  return clamp(1.0+32.0*rough*(1.0-exp2(-200.0*rough*rough)),3.0,12.0);
}

// How much of the past stays, which had to change from past to held to fit into its surroundings. The farther
// outside it was, the fewer frames it counts for, so a reflection that changes soon follows and one that only has noise
// adds up. Some of it always stays, because the surroundings are an estimate too.
fn historyShare(past: vec3f, held: vec3f, extent: vec3f, unit: f32, frames: f32, most: f32) -> HistoryShare {
  let outside = length((held-past)/max(extent,vec3f(0.1*unit)));
  let confidence = 0.25+0.75*saturate(1.0-outside);
  let count = min(frames*confidence+1.0,most);
  return HistoryShare(1.0-1.0/count,count,confidence);
}

// Moves the past towards the middle of its surroundings until it is within their extent. In a straight line, so that the
// color stays between the two. With luma and chroma held one by one it could be brighter than both, up to a spark.
fn holdPast(past: vec3f, near: Surroundings, unit: f32) -> vec3f {
  let offset = past-near.center;
  // Light of a single hue scatters in luma alone, and the rest is how half floats round it. No past counts as outside for
  // that. The other term is only against a division by zero: in the dark nothing visible may stay of a light that is gone.
  let over = abs(offset)/max(near.extent,vec3f(abs(near.center.x)*exp2(-10.0)+1e-7*unit));
  return near.center+offset/max(1.0,max(over.x,max(over.y,over.z)));
}
`;

// Filter only the displayed estimate. The input is the temporal result as
// the next frame finds it, so the footprint cannot grow
// through feedback. The guide and moments now refer to the current frame.
export const reflectionSpatial = (guide: boolean, probes = false, limited = false) => {
  const bare = (rough: string) => limited ? `${rough} >= params.reflectionLimit` : "";
  const shown = (value: string) => probes ? `withGloss(p,${value},rough)` : value;
  return /* wgsl */ `
@compute @workgroup_size(8,8)
fn filterReflections(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(previousSpecular);
  if (any(gid.xy >= size)) { return; }
  let p = vec2i(gid.xy);
  let center = textureLoad(previousSpecular,p,0);
  let rough = textureLoad(diffuseIn,p,0).a;
  let state = unpackState(textureLoad(oldState,p,0).x);
  let broad = smoothstep(MIRROR_WIDTH,0.16,rough);
  // Without a history, a difference between neighbours is mostly noise. Only
  // this image compresses it away. The history keeps the light.
  let cold = 1.0-saturate(0.5*state.frames);
  let noise = smoothstep(0.035,0.35,sqrt(state.variance));
  // The fewer frames the history stands for, the more of it is the noise of this one.
  let unsure = max(1.0/max(state.frames,1.0),noise);
  let strength = broad*unsure;
  let compression = params.exposure*mix(0.1,10.0,cold);
  if (${probes ? "rough >= 0.4 || " : ""}${limited ? `${bare("rough")} || ` : ""}strength < 0.02 || state.frames == 0.0 || (center.w <= 0.0 && rough < 0.2)) {
    textureStore(specularOut,p,${shown("center")});
    return;
  }

  let surface = textureLoad(oldGuide,p,0);
  let face = decodeOct(unpack2x16snorm(surface.y));
  let pos = unproject(p,size,bitcast<f32>(surface.x));
  // Worn paving is one surface to a broad lobe.
  let tolerance = max(1e-5,abs(pos.w)*length(params.worldFromClip[1].xyz)*mix(1.0,4.0,broad)/f32(size.y));
  let bend = mix(0.975,0.9,broad);
  var sum = vec3f(0);
  var total = 0.0;
  // The resolve has already spread each ray over adjacent cells. Reach well
  // past them in a noisy rough lobe. The disk turns with the pixel and the
  // frame, so what remains is fine grain and not a patch.
  let reach = max(2.0,24.0*smoothstep(0.08,0.35,rough)*unsure);
  let taps = select(4,12,strength > 0.35);
  let turn = 2.0*PI*fract(52.9829189*fract(dot(vec2f(p)+5.588238*f32(params.frame%64u),vec2f(0.06711056,0.00583715))));
  for (var i = 0; i < taps; i++) {
    // The golden angle spaces the taps evenly at any count.
    let angle = turn+2.3999632*f32(i);
    let q = p+vec2i(round(reach*sqrt((f32(i)+0.5)/f32(taps))*vec2f(cos(angle),sin(angle))));
    if (any(q < vec2i(0)) || any(q >= vec2i(size))) { continue; }
    let other = textureLoad(oldGuide,q,0);
    if (shownId(surface) != shownId(other)${guide ? " || !sameReflection(surface.w,other.w)" : ""}) { continue; }
    let n = decodeOct(unpack2x16snorm(other.y));
    let delta = unproject(q,size,bitcast<f32>(other.x)).xyz-pos.xyz;
    if (dot(n,face) < bend || max(abs(dot(n,delta)),abs(dot(face,delta))) > tolerance) { continue; }
    let c = textureLoad(previousSpecular,q,0);
    let there = textureLoad(diffuseIn,q,0).a;
    let gap = abs(rough-there);
    // A broad lobe often alternates between hits and misses. A binary
    // gate here makes the whole filter shimmer. Preserve a true depth
    // boundary when both taps hit and fade in miss support with width.
    let bothHit = min(center.w,c.w) > 0.0;
    let hitGap = select(0.0,abs(center.w-c.w)/max(0.01,max(center.w,c.w)),bothHit);
    // The rays of a broad lobe end at many distances on the same surface.
    if (${limited ? `${bare("there")} || ` : ""}gap > 0.08 || (hitGap > 0.3 && broad < 1.0)) { continue; }
    let support = select(smoothstep(0.20,0.34,rough),1.0,bothHit);
    // Measure chromatic contrast in the signed signal. Never clamp away
    // negative corrections to the environment, or smooth away a hard edge.
    let contrast = length(center.rgb-c.rgb)/(0.03+length(center.rgb)+length(c.rgb));
    let range = mix(1.0-smoothstep(0.10,0.40+0.35*noise,contrast),1.0,unsure*broad);
    let w = strength*support*range*exp2(-250.0*gap*gap-32.0*(1.0-broad)*hitGap*hitGap);
    total += w;
    sum += compressLight(c.rgb,compression)*w;
  }
  let value = expandLight((sum + compressLight(center.rgb,compression)) / (total+1.0),compression);
  textureStore(specularOut,p,${shown("vec4f(value,center.w)")});
}
`;
};

/** The passes that blend the reflections with their history and, with `reflectionDenoising`, filter what the picture shows of it. */
export function reflectionFilterWGSL(view: ViewProgram) {
  const { deformed, guide, screenProbes: probes, reflectionDenoising: denoised, reflectionRoughness } = view, limited = !!reflectionRoughness;
  const adaptive = view.sampling === "adaptive";
  return /* wgsl */ `
${pixelsWGSL(view)}
${historyCoordinates}
${previousPoseWGSL(deformed)}
@group(0) var oldGuide: texture_2d<u32>;
// The light of this frame. The diffuse one has the roughness in alpha, and the specular one the distance of the hit.
@group(0) var diffuseIn: texture_2d<f32>;
@group(0) var specularIn: texture_2d<f32>;
@group(0) var previousSpecular: texture_2d<f32>;
@group(0) var specularOut: texture_storage_2d<rgba16float, write>;
@group(0) var oldState: texture_2d<u32>;
@group(0) var newState: texture_storage_2d<r32uint, write>;
${mirrorHistoryWGSL(guide)}
${reflectionState}
${lightRangeWGSL}
${reflectionBlend}
${probes ? `${probeShareWGSL}
@group(0) var glossIn: texture_2d<f32>;
// The light of the probes has a history of its own, and joins the rays only in the picture.
fn withGloss(p: vec2i, rays: vec4f, rough: f32) -> vec4f {
  return vec4f(mix(rays.rgb,textureLoad(glossIn,p,0).rgb,probeShare(rough)),rays.w);
}` : ""}
${adaptive ? /* wgsl */ `@group(0) var previousDiffuse: texture_2d<f32>;
@group(0) var reflectionErrorOut: texture_storage_2d<r32uint, write>;
${errorWGSL}
// How uncertain a reflection is, less near black. The next frame spends its rays there.
fn reflectionRisk(s: ReflectionState, confidence: f32) -> f32 {
  return smoothstep(0.0,2.0,s.mean)*max(smoothstep(0.15,1.0,sqrt(s.variance)),1.0-confidence);
}` : ""}
// The light of a group of pixels and of the two around it, compressed, with whether it is a reflection at all. All of its
// pixels look at their neighbours, and most of those are the same ones: reading each once is a tenth of the reads.
// Pixels of the same ray cell have the same rays, so next to each other they would agree on their noise. A cell apart they
// show how much of it there is.
const APART = ${view.grid.reflection}i;
const AROUND = 8+4*APART;
var<workgroup> around: array<vec4f, AROUND*AROUND>;
var<workgroup> looksAround: atomic<u32>;
fn readAround(first: vec2i, index: i32, size: vec2i, strength: f32) {
  for (var i = index; i < AROUND*AROUND; i += 64) {
    let q = first+vec2i(i%AROUND,i/AROUND)-2*APART;
    var seen = vec4f(0);
    if (all(q >= vec2i(0)) && all(q < size)) {
      let rough = textureLoad(diffuseIn,q,0).a;
      if (rough >= 0.0${limited ? " && rough < params.reflectionLimit" : ""} && textureLoad(depth,q,0) < 1.0) {
        seen = vec4f(toLumaChroma(compressLight(textureLoad(specularIn,q,0).rgb,strength)),1.0);
      }
    }
    around[i] = seen;
  }
}
// Without the corners of five by five. In a mirror pixels differ in what they show and hardly in noise, so it looks at those
// next to it: farther ones would let more of the past pass.
fn surroundings(at: vec2i, rough: f32) -> Surroundings {
  let apart = select(APART,1,rough < MIRROR_WIDTH);
  var sum = vec4f(0);
  var squares = vec3f(0);
  for (var y = -2; y <= 2; y++) { for (var x = -2; x <= 2; x++) {
    if (abs(x*y) == 4) { continue; }
    let c = around[(at.y+2*APART+y*apart)*AROUND+at.x+2*APART+x*apart];
    sum += c;
    squares += c.xyz*c.xyz;
  } }
  let count = max(sum.w,1.0);
  let mean = sum.xyz/count;
  return Surroundings(mean,sqrt(max(squares/count-mean*mean,vec3f(0))));
}

@compute @workgroup_size(8,8)
fn accumulateReflections(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_id) local: vec3u, @builtin(local_invocation_index) index: u32) {
  let size = textureDimensions(velocity);
  let p = vec2i(id.xy);
  let inside = all(id.xy < size);
  // Nothing past the edge is read: such a pixel has the width of one without reflections.
  var rough = -1.0;
  if (inside) { rough = textureLoad(diffuseIn,p,0).a; }
  let hasPast = params.reflectionAge >= 2.0 && params.accumulates != 0u;
  let value = textureLoad(specularIn,p,0);
  // The picture shows none of this for a rough surface: it has the light of the probes. But the width of a thin edge changes
  // with every frame, so near a ray its history goes on.
  if (hasPast && rough >= 0.0${limited ? " && rough < params.reflectionLimit" : ""}${probes ? " && (rough < 0.4 || any(value != vec4f(0)))" : ""}) { atomicStore(&looksAround,1u); }
  let looks = workgroupUniformLoad(&looksAround) != 0u;
  if (looks) {
    readAround(p-vec2i(local.xy),i32(index),vec2i(size),0.1*params.exposure);
    workgroupBarrier();
  }
  if (!inside) { return; }
  // Resolve clears all four channels for unlit objects as well as sky.
  // Zero roughness alone also occurs on valid custom mirrors.
  if (${probes ? "(hasPast && !looks) || " : ""}${limited ? "rough >= params.reflectionLimit || " : ""}rough < 0.0 || (rough == 0.0 && (textureLoad(depth,p,0) >= 1.0 || receiver(p).w < 0.0))) {
    textureStore(newState,p,vec4u(0));
    textureStore(specularOut,p,value);
    ${adaptive ? "textureStore(reflectionErrorOut,p,vec4u(0));" : ""}
    return;
  }
  let motion = textureLoad(velocity,p,0);
  let q = historyPixel(p,size,motion.xy);
  let energy = reflectionEnergy(value.rgb);
  var light = value.rgb;
  var state = ReflectionState(energy,0.0,1.0);
  ${adaptive ? "var last = value.rgb;\n  var confidence = 0.0;" : ""}
  ${view.grid.reflection === 2 ? "let stays = staysAsItWas(motion.z);" : "const stays = false;"}
  if ((stays || motion.z >= 2.0) && hasPast) {
    // There are two pasts: that of the surface, and that of the place where the last frame showed the same image in it.
    let surface = previousReflection(vec2f(p)+motion.xy+params.jitter-params.previousJitter,q,textureLoad(previousSpecular,q,0));
    let old = unpackState(textureLoad(oldState,q,0).x);
    var image = surface;
    var other = ReflectionState();
    let mirror = mirrorHistory(p,q,size,rough,value.a);
    if (mirror.z > 0.0) {
      let k = vec2i(floor(mirror.xy+0.5));
      image = previousReflection(mirror.xy,k,textureLoad(previousSpecular,k,0));
      other = unpackState(textureLoad(oldState,k,0).x);
    }
    if (stays && old.frames >= 1.0) {
      light = surface.rgb;
      state = old;
    } else if (max(old.frames,other.frames) >= 1.0) {
      let strength = 0.1*params.exposure;
      let unit = 1.0/params.exposure;
      let own = all(p == gridPixel(p/reflectionStride,size,reflectionStride));
      var near = surroundings(vec2i(local.xy),rough);
      // A pixel without a ray of its own has its light from its neighbours, so they say less about it.
      near.extent *= select(2.0,1.0,own);
      let a = toLumaChroma(compressLight(surface.rgb,strength));
      let b = toLumaChroma(compressLight(image.rgb,strength));
      // That of the image, unless the one of the surface suits the surroundings better. They have noise, so a part of the
      // image stays even then.
      var share = select(0.0,0.8,length(near.center-b) > length(near.center-a)+0.01*unit);
      if (other.frames < 1.0) { share = 1.0; } else if (old.frames < 1.0) { share = 0.0; }
      let held = mix(holdPast(b,near,unit),holdPast(a,near,unit),share);
      let moves = length(motion.xy+params.jitter-params.previousJitter) > 0.02;
      let most = min(reflectionFrames(rough,moves,reflectionStride == 1),f32(params.historyLimit));
      let kept = historyShare(mix(b,a,share),held,near.extent,unit,select(other.frames,old.frames,share > 0.5),most);
      light = expandLight(fromLumaChroma(mix(toLumaChroma(compressLight(value.rgb,strength)),held,kept.weight)),strength);
      let diff = energy-mix(other.mean,old.mean,share);
      state = ReflectionState(energy-kept.weight*diff,
        kept.weight*(mix(other.variance,old.variance,share)+(1.0-kept.weight)*diff*diff),kept.frames);
      ${adaptive ? "last = mix(image.rgb,surface.rgb,share);\n      confidence = kept.confidence;" : ""}
    }
  }
  textureStore(newState,p,vec4u(packState(state)));
  ${adaptive ? `// Newly disoccluded or unstable highlights should not have to wait for the average of the errors to catch up.
  let before = u32(textureLoad(previousDiffuse,q,0).a) >> 5u;
  let error = nextError(before,value.rgb,last,min(motion.z,min(params.diffuseAge,params.reflectionAge)),reflectionRisk(state,confidence));
  textureStore(reflectionErrorOut,p,vec4u(error,0,0,0));` : ""}
  // Reprojection needs the current hit distance, never a trail of old depths.
  textureStore(specularOut,p,vec4f(light,value.w));
}
${denoised ? reflectionSpatial(guide, probes, limited) : probes ? `@compute @workgroup_size(8,8)
fn mixReflections(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(previousSpecular))) { return; }
  let p = vec2i(id.xy);
  textureStore(specularOut,p,withGloss(p,textureLoad(previousSpecular,p,0),textureLoad(diffuseIn,p,0).a));
}` : ""}
`;
}

/** The reflections as the last frame left them, with what their history knows of itself. */
export class ReflectionHistory extends SignalHistory {
  private readonly states: GPUTexture[] = [];

  constructor(device: GPUDevice) { super(device, "specular light"); }

  /** That of the last frame that was drawn. */
  get state(): GPUTexture | undefined { return this.states[0]; }

  get bytes() { return this.states.reduce((sum, { width, height }) => sum + width * height * 4, 0); }

  /** Blends the reflections of this frame in `specularIn` with the history into `output`. */
  record(graph: RenderGraph, { accumulateReflections, filterReflections, mixReflections }: Batch, resources: Resources,
    surfaces: Handle<GPUTexture>, output: Handle<GPUTexture>) {
    const { width, height } = output.resource!, x = Math.ceil(width / 8), y = Math.ceil(height / 8);
    for (const i of [0, 1]) this.states[i] ??= this.device.createTexture({
      size: [width, height], format: "r32uint", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    const previousSpecular = this.last(graph, output), kept = this.next(graph, output), oldState = graph.import("last reflection state", this.states[0]);
    const newState = graph.import("reflection state", this.states[1]);
    this.states.reverse();
    graph.addDispatch(accumulateReflections!, { ...resources, previousSpecular, specularOut: kept, oldState, newState }, x, y);
    // What the next frame finds is what has added up, before a filter that only the picture shows.
    const table: Resources = { ...resources, previousSpecular: kept, specularOut: output };
    if (filterReflections) graph.addDispatch(filterReflections, { ...table, oldGuide: surfaces, oldState: newState }, x, y);
    else if (mixReflections) graph.addDispatch(mixReflections, table, x, y);
    else graph.addTextureCopy(kept, output);
    this.turn();
  }

  /** Goes on from a state that was resampled to a new size. */
  resume(state: GPUTexture) { this.states.push(state); }

  override release() {
    super.release();
    for (const texture of this.states) texture.destroy();
    this.states.length = 0;
  }
}
