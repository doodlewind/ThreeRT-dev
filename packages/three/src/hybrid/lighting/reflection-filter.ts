/// <reference types="@webgpu/types" />
import type { Handle, RenderGraph, Resources } from "../graph/graph.ts";
import { historyCoordinates, lightPastWGSL, mirrorHistoryWGSL, previousPoseWGSL } from "./history.ts";
import { errorWGSL, neighbourhoodWGSL, SignalHistory } from "./history-filter.ts";
import { pixelsWGSL } from "../view/pixels.ts";
import { probeShareWGSL } from "./probes.ts";
import type { ViewProgram, Batch } from "../view/program.ts";

// What a mirror shows does not move with its surface, and a glossy lobe is noisier than any other light. So the
// reflections have a filter of their own, where the other signals share one (lighting/history-filter.ts).

// The auxiliary history follows the radiance sample, not necessarily the
// receiver. Keep the two log-energy estimates in one word alongside
// deviation, age and last acceptance. Signed HDR radiance stays in FP16.

export const reflectionMoments = /* wgsl */ `
struct ReflectionMoments {
  mean: f32,
  variance: f32,
  age: f32,
  confidence: f32,
  drift: f32,
}

// Low 27 bits keep 11/10/6 bits for mean, deviation and age. Codes 0..14
// in the top five bits store incomplete acceptance. At full acceptance,
// 15..31 store the fast minus slow log energy in sixteenths of a stop.
const REFLECTION_DRIFT_STEP = 1.0/16.0;

fn reflectionDrift(bits: u32) -> f32 {
  let status = bits >> 27u;
  return select(0.0,(f32(status)-23.0)*REFLECTION_DRIFT_STEP,status >= 15u);
}

fn unpackMoments(bits: u32) -> ReflectionMoments {
  let mean = f32(bits & 2047u) * (22.0/2047.0);
  let sigma = f32((bits >> 11u) & 1023u) * (11.0/1023.0);
  let confidence = min(1.0,f32(bits >> 27u)/15.0);
  return ReflectionMoments(mean,sigma*sigma,f32((bits >> 21u) & 63u),confidence,reflectionDrift(bits));
}

fn packMoments(m: ReflectionMoments) -> u32 {
  let confidence = u32(round(saturate(m.confidence)*15.0));
  // Round toward zero so an unsupported change cannot persist forever.
  let offset = u32(trunc(clamp(m.drift,-0.5,0.5)/REFLECTION_DRIFT_STEP)+23.0);
  return u32(round(saturate(m.mean/22.0)*2047.0)) |
    (u32(round(saturate(sqrt(max(0.0,m.variance))/11.0)*1023.0)) << 11u) |
    (u32(m.age) << 21u) | (select(confidence,offset,confidence == 15u) << 27u);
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

export const reflectionWeights = /* wgsl */ `
// Keep a faster log-energy estimate even when local motion has shortened
// the normal window to four frames. Subtracting the two weighted means
// gives the recurrence below. A rejected sample starts both at the same
// value and a changing footprint attenuates their difference.
fn updateReflectionDrift(previous: f32, diff: f32, weight: f32, confidence: f32, count: f32, overlap: f32) -> f32 {
  let window = clamp(0.5*count,2.0,4.0);
  let recent = min(weight,confidence*(1.0-1.0/window));
  return overlap*((weight-recent)*diff+recent*previous);
}

// Use differences from each tap's own long-term level so a gradient does
// not imply motion. Bound zero by the neighborhood interval expanded to
// include the center. Only relax stabilization toward the current value.
fn supportedReflectionDrift(drift: f32, gap: f32, changes: vec2f, taps: f32) -> f32 {
  let shift = changes.x/taps;
  let scatter = sqrt(max(0.0,changes.y/taps-shift*shift));
  let width = max(REFLECTION_DRIFT_STEP,1.5*scatter);
  let correction = clamp(0.0,min(shift-width,drift),max(shift+width,drift));
  return clamp(correction,min(gap,0.0),max(gap,0.0));
}

fn reflectionStability(speed: f32) -> f32 {
  return 1.0-smoothstep(0.2,5.0,speed);
}

// Four changes projected onto the centre's colour shift. Subtract one
// estimated standard error of the mean. A single extreme change then has
// no evidence of coherent motion. Neighbours cannot justify a larger
// change than the one observed at the centre of a broad lobe.
fn reflectionShift(shift: f32, secondMoment: f32, center: f32, broad: f32) -> f32 {
  let variance = max(0.0,secondMoment-shift*shift);
  let supported = clamp(shift-sqrt(variance/3.0),0.0,center);
  return mix(shift,supported,broad);
}

fn reflectionBaseWeight(count: f32, reconstructed: bool, stable: f32, supported: f32, limit: f32) -> f32 {
  // Neither a still camera nor a good match makes a newly visible sample warm.
  let extra = select(0.0,0.5,reconstructed)*max(stable,supported)*smoothstep(4.0,10.0,count);
  return min(limit,1.0-(1.0-extra)/max(count,1.0));
}
`;

export const reflectionTemporal = /* wgsl */ `
${reflectionMoments}
${lightRangeWGSL}
${reflectionWeights}
@group(0) var oldMoments: texture_2d<u32>;
@group(0) var newMoments: texture_storage_2d<r32uint,write>;

struct ReflectionHistory {
  color: vec4f,
  moments: ReflectionMoments,
  pixel: vec2i,
  overlap: f32,
  weight: f32,
  confidence: f32,
}

fn reflectionEnergy(rgb: vec3f) -> f32 {
  // A 1/64 floor preserves relative differences in dim linear lighting.
  // log2(1 + 64 * maxFiniteFP16) fits in 22 stops.
  return log2(1.0 + 64.0*dot(abs(rgb),vec3f(0.2126,0.7152,0.0722)));
}

// A lobe mixes several distances. A single hit/miss transition is a
// disocclusion on a mirror, but the expected sampling noise on a rough wall.
fn hitConfidence(hit: f32, old: f32, rough: f32) -> f32 {
  // Treat hit distances as geometric evidence only while the lobe is
  // narrow enough to track a single feature across the pixel footprint.
  let broad = smoothstep(MIRROR_WIDTH,0.13,rough);
  let gap = abs(hit-old)/max(0.01,max(hit,old));
  return mix(1.0-smoothstep(0.08,0.28,gap),1.0,broad);
}

// The signal may include negative environment corrections. Use relative
// distance so a bright emitter doesn't swamp every other comparison.
fn reflectionMismatch(a: vec3f, b: vec3f) -> f32 {
  return length(a-b)/(0.03+length(a)+length(b));
}

fn reflectionSample(p: vec2i, q: vec2i, mirror: vec4f, rough: f32, age: f32, motion: vec2f) -> ReflectionHistory {
  var history: ReflectionHistory;
  history.pixel = q;
  if (mirror.z <= 0.0 || mirror.w <= 0.0 || rough < 0.0 || age < 2.0) { return history; }
  let size = textureDimensions(specularIn);
  let reconstructed = any(p != gridPixel(p/reflectionStride,size,reflectionStride));
  let current = textureLoad(specularIn,p,0);
  let hit = current.w;
  let speed = length(motion);
  let coord = vec2f(p)+motion+params.jitter-params.previousJitter;
  let surface = previousReflection(coord,q,textureLoad(previousSpecular,q,0));
  let receiver = unpackMoments(textureLoad(oldMoments,q,0).x);
  let valid = hitConfidence(hit,surface.w,rough)*step(1.0,receiver.age);
  var confidence = valid;
  history.color = surface;
  history.moments = receiver;
  let delta = length(mirror.xy-vec2f(q));
  if (delta > 0.01) {
    // mirrorHistory validated the virtual point against the old receiver,
    // normal, hit distance and material. Blend radiance, never coordinates.
    let k = vec2i(floor(mirror.xy+0.5));
    let image = previousReflection(mirror.xy,k,textureLoad(previousSpecular,k,0));
    let other = unpackMoments(textureLoad(oldMoments,k,0).x);
    let support = hitConfidence(hit,image.w,rough)*step(1.0,other.age);
    // A bright reflected feature and the receiver rarely have the same
    // velocity. Compare both validated estimates to the local footprint.
    var local = current.rgb;
    for (var i = 0; i < 4; i++) {
      let d = array<vec2i,4>(vec2i(1,0),vec2i(-1,0),vec2i(0,1),vec2i(0,-1))[i];
      local += textureLoad(specularIn,clamp(p+d,vec2i(0),vec2i(size)-1),0).rgb;
    }
    let gapToSurface = reflectionMismatch(local*0.2,surface.rgb);
    let gapToImage = reflectionMismatch(local*0.2,image.rgb);
    let disagreement = gapToSurface-gapToImage;
    let geometric = 1.0-smoothstep(MIRROR_WIDTH,0.20,rough);
    let preference = mix(geometric,step(0.0,disagreement),smoothstep(0.05,0.4,abs(disagreement)));
    let a = valid*select(1.0-preference,1.0,support == 0.0);
    let b = support*select(preference,1.0,valid == 0.0);
    confidence = a+b;
    let t = b/max(confidence,1e-6);
    history.color = mix(surface,image,t);
    if (t >= 0.5) { history.pixel = k; history.moments = other; }
    let gap = receiver.mean-other.mean;
    history.moments.mean = mix(receiver.mean,other.mean,t);
    history.moments.drift = mix(receiver.drift,other.drift,t);
    history.moments.variance = mix(receiver.variance,other.variance,t)+t*(1.0-t)*gap*gap;
  }
  // Rebuild trust after disocclusion even if the surface has been visible
  // for many frames. Keep the existing subpixel allowance for a warm grid.
  let count = min(age,history.moments.age+1.0);
  let stable = reflectionStability(speed);
  // Interpolated pixels contain fewer independent observations. A
  // validated moving receiver can still borrow its previous footprint.
  let agreement = 1.0-smoothstep(0.08,0.55,reflectionMismatch(current.rgb,history.color.rgb));
  // A validated hit can still have a newly animated material. Attenuate
  // both the displayed signal and the moments that feed the next frame.
  confidence *= mirror.w;
  let supported = agreement*smoothstep(1.0,4.0,count)*confidence;
  history.confidence = confidence;
  // When the projected footprint changes, neighbouring cells no longer
  // sample the same region. Keep the normal radiance history in that case.
  let overlap = saturate(vec2f(1.0)-abs(motion)/f32(reflectionStride));
  history.overlap = overlap.x*overlap.y;
  let noise = smoothstep(0.04,0.35,sqrt(history.moments.variance));
  let allowance = smoothstep(MIRROR_WIDTH,0.18,rough)*stable*noise*smoothstep(3.0,8.0,count);
  let limit = mix(mirror.z,0.96,supported);
  let base = reflectionBaseWeight(count,reconstructed,stable,supported,limit);
  // Limit the extension to one additional history window. For a short
  // user-selected history, keep convergence fast even with noisy input.
  let ceiling = min(0.98,1.0-0.25/count);
  history.weight = confidence*mix(base,max(base,ceiling),allowance);
  return history;
}

// Estimate uncertainty in stops, attenuated near black. A history lost
// to a moving lobe may be cold while the receiver is still warm.
fn reflectionRisk(m: ReflectionMoments) -> f32 {
  let visible = smoothstep(0.0,2.0,m.mean);
  let noise = smoothstep(0.15,1.0,sqrt(m.variance));
  return visible*max(noise,1.0-m.confidence);
}

fn updateReflection(p: vec2i, h: ReflectionHistory, age: f32, acceptance: f32, rough: f32) -> ReflectionMoments {
  // Resolve clears all four channels for unlit objects as well as sky.
  // Zero roughness alone also occurs on valid custom mirrors.
  if (rough < 0.0 || (rough == 0.0 && (textureLoad(depth,p,0) >= 1.0 || receiver(p).w < 0.0))) {
    textureStore(newMoments,p,vec4u(0));
    return ReflectionMoments();
  }
  let energy = reflectionEnergy(textureLoad(specularIn,p,0).rgb);
  let confidence = h.confidence*acceptance;
  // Keep a slower energy reference for display stabilization. Never
  // accumulate through rejection or extend the configured history limit.
  let inertia = confidence*(1.0-1.0/max(1.0,min(age,h.moments.age+1.0)));
  let weight = max(h.weight*acceptance,inertia);
  let diff = energy-h.moments.mean;
  // Weighted central second moment. The between-means term keeps changes
  // visible without subtracting nearly equal squares in bright highlights.
  let variance = weight*(h.moments.variance+(1.0-weight)*diff*diff);
  let count = min(age,1.0+round(h.moments.age*confidence));
  let drift = updateReflectionDrift(h.moments.drift,diff,weight,confidence,count,h.overlap);
  let m = ReflectionMoments(mix(energy,h.moments.mean,weight),variance,count,confidence,drift);
  textureStore(newMoments,p,vec4u(packMoments(m)));
  return m;
}
`;

// Filter only the displayed estimate. The input is the temporal result
// copied into history before this dispatch, so the footprint cannot grow
// through feedback. The guide and moments now refer to the current frame.
export const reflectionSpatial = (guide: boolean, probes = false) => {
  const shown = (value: string) => probes ? `withGloss(p,${value},rough)` : value;
  return /* wgsl */ `
// Limit the log-luminance excursion of a noisy display estimate. Scale
// all signed channels together, and never turn a miss into a reflection.
fn stabilizeReflection(value: vec3f, state: ReflectionMoments, strength: f32,
                       neighborhood: vec3f, changes: vec2f) -> vec3f {
  let energy = reflectionEnergy(value);
  let sigma = sqrt(state.variance);
  let mean = neighborhood.x / neighborhood.z;
  let spread = sqrt(max(neighborhood.y / neighborhood.z - mean*mean,0.0));
  let radius = max(0.08,1.5*spread);
  let correction = supportedReflectionDrift(state.drift,energy-state.mean,changes,neighborhood.z);
  let reference = clamp(state.mean+correction,mean-radius,mean+radius);
  let delta = clamp(reference-energy,-0.5,0.5);
  let support = smoothstep(1.0,4.0,state.age)*state.confidence;
  let inlier = 1.0-smoothstep(1.5,3.0,abs(energy-state.mean)/max(sigma,0.05));
  let gain = exp2(delta*support*inlier*strength);
  return value*gain;
}

@compute @workgroup_size(8,8)
fn filterReflections(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(previousSpecular);
  if (any(gid.xy >= size)) { return; }
  let p = vec2i(gid.xy);
  let center = textureLoad(previousSpecular,p,0);
  let rough = textureLoad(diffuseIn,p,0).a;
  let state = unpackMoments(textureLoad(oldMoments,p,0).x);
  let broad = smoothstep(MIRROR_WIDTH,0.16,rough);
  let cold = 1.0-smoothstep(1.0,12.0,state.age);
  let noise = smoothstep(0.035,0.35,sqrt(state.variance));
  let strength = broad*max(cold,noise*(1.0-0.20*state.confidence));
  // Without a history, a difference between neighbours is mostly noise. Only
  // this image compresses it away. The history keeps the light.
  let unsure = max(cold,noise);
  let compression = params.exposure*mix(0.1,10.0,cold);
  if (${probes ? "rough >= 0.4 || " : ""}strength < 0.02 || state.age == 0.0 || (center.w <= 0.0 && rough < 0.2)) {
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
  var neighborhood = vec3f(0);
  var changes = vec2f(0);
  var peak = 0.0;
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
    let gap = abs(rough-textureLoad(diffuseIn,q,0).a);
    // A broad lobe often alternates between hits and misses. A binary
    // gate here makes the whole filter shimmer. Preserve a true depth
    // boundary when both taps hit and fade in miss support with width.
    let bothHit = min(center.w,c.w) > 0.0;
    let hitGap = select(0.0,abs(center.w-c.w)/max(0.01,max(center.w,c.w)),bothHit);
    // The rays of a broad lobe end at many distances on the same surface.
    if (gap > 0.08 || (hitGap > 0.3 && broad < 1.0)) { continue; }
    let support = select(smoothstep(0.20,0.34,rough),1.0,bothHit);
    // Estimate the local range without the centre, so that a single
    // sparkling texel cannot validate itself. Only count compatible hits.
    if (bothHit) {
      let energy = reflectionEnergy(c.rgb);
      neighborhood += vec3f(energy,energy*energy,1.0);
      if (state.drift != 0.0) {
        let change = reflectionDrift(textureLoad(oldMoments,q,0).x);
        changes += vec2f(change,change*change);
      }
      peak = max(peak,energy);
    }
    // Measure chromatic contrast in the signed signal. Never clamp away
    // negative corrections to the environment, or smooth away a hard edge.
    let contrast = length(center.rgb-c.rgb)/(0.03+length(center.rgb)+length(c.rgb));
    let range = mix(1.0-smoothstep(0.10,0.40+0.35*noise,contrast),1.0,unsure*broad);
    let w = strength*support*range*exp2(-250.0*gap*gap-32.0*(1.0-broad)*hitGap*hitGap);
    total += w;
    sum += compressLight(c.rgb,compression)*w;
  }
  var value = expandLight((sum + compressLight(center.rgb,compression)) / (total+1.0),compression);
  if (neighborhood.z >= 3.0) {
    // Limit isolated flashes only in unstable glossy footprints. Retain
    // the centre's hue and never invent light when the neighbours miss.
    let excursion = clamp(reflectionEnergy(value)-peak-0.5,0.0,1.5);
    value *= exp2(-excursion*strength);
    value = stabilizeReflection(value,state,broad*noise,neighborhood,changes);
  }
  textureStore(specularOut,p,${shown("vec4f(value,center.w)")});
}
`;
};

/** The passes that blend the reflections with their history and, with moments, filter what the picture shows of it. */
export function reflectionFilterWGSL(view: ViewProgram) {
  const { deformed, guide, screenProbes: probes, reflectionDenoising: denoised } = view;
  const adaptive = view.sampling === "adaptive", half = view.grid.reflection === 2;
  return /* wgsl */ `
${pixelsWGSL(view)}
${historyCoordinates}
${previousPoseWGSL(deformed)}
${neighbourhoodWGSL()}
@group(0) var oldGuide: texture_2d<u32>;
// The light of this frame. The diffuse one has the roughness in alpha, and the specular one the distance of the hit.
@group(0) var diffuseIn: texture_2d<f32>;
@group(0) var specularIn: texture_2d<f32>;
@group(0) var previousSpecular: texture_2d<f32>;
@group(0) var specularOut: texture_storage_2d<rgba16float, write>;
${mirrorHistoryWGSL(guide, denoised)}
${denoised ? reflectionTemporal : ""}
${probes ? `${probeShareWGSL}
@group(0) var glossIn: texture_2d<f32>;
// The light of the probes has a history of its own, and joins the rays only in the picture.
fn withGloss(p: vec2i, rays: vec4f, rough: f32) -> vec4f {
  return vec4f(mix(rays.rgb,textureLoad(glossIn,p,0).rgb,probeShare(rough)),rays.w);
}` : ""}
${adaptive ? /* wgsl */ `@group(0) var previousDiffuse: texture_2d<f32>;
@group(0) var reflectionErrorOut: texture_storage_2d<r32uint, write>;
${errorWGSL}` : ""}
// The new reflection, and in alpha how far it agrees with its history.
fn blendReflection(p: vec2i, q: vec2i, last: vec4f, weight: f32, broad: f32, sharp: f32) -> vec4f {
  const dark = 0.006;
  let value = textureLoad(specularIn,p,0);
  if (weight <= 0.0) { return vec4f(value.rgb,0.0); }
  let difference = value.rgb-last.rgb;
  let contrast = dot(difference,difference);
  // A changing reflection can move independently of the reflector.
  let moves = max(sharp,select(0.0,1.0,lightMoves()));
  let reactive = moves > 0.0 && contrast > 1e-5;${denoised ? `
  // Motion tightens the history bounds, but the current samples still
  // share a ray footprint. Estimate changes across it even during a pan.
  let lobe = 1.0-sharp;` : ""}
  // Adjacent resolved pixels share nearly all the same rays. For broad
  // lobes use the radius of the spatial kernel to estimate the range of
  // current light.
  let jump = 1 + i32(round(${denoised ? "max(broad,lobe)" : "broad"} * f32(2*reflectionStride-1)));
  let near = neighbourhood(specularIn,previousSpecular,p,q,value,jump,dark,reactive);
  let old = withinReach(last,near,dark,broad,vec4f(0));
  var kept = weight;
  var trust = 1.0;
  if (reactive) {
    // Opposing errors cancel under sampling noise. A coherent shift
    // across the same taps indicates stale radiance, even for equal
    // luminance color changes or transparent layers at a fixed depth.
    let change = near.change[0]+near.change[1]+near.change[2]+near.change[3];
    ${denoised ? "var" : "let"} shift = max(0.0,dot(difference,change.rgb*0.25))*inverseSqrt(contrast);${denoised ? `
    let centerShift = sqrt(contrast);
    var projectedSquare = 0.0;
    for (var i = 0; i < 4; i++) {
      let projection = dot(difference,near.change[i].rgb);
      projectedSquare += projection*projection;
    }
    shift = reflectionShift(shift,0.25*projectedSquare/contrast,centerShift,lobe);
    // A moving reflected feature can be far outside the receiver's
    // motion bounds. Shorten the radiance tail towards four observations
    // only when the centre and its neighbours agree on a relative shift.
    // The reprojection can still be valid, so keep the variance history.
    if (weight > 0.75) {
      let meanLevel = 0.5*(length(value.rgb)+length(last.rgb))+dark;
      let lag = smoothstep(0.125,0.5,min(shift,centerShift)/meanLevel);
      kept = mix(weight,0.75,lag);
    }` : ""}${denoised && half ? `
    // A broad reflection has already discounted the variation of stochastic
    // coverage using its observed scatter. Applying both allowances leaves trails.` : ""}
    trust -= moves*colorTrust(shift,value.rgb,last.rgb,near,${!half ? "0.0" : denoised ? "1.0-lobe" : "1.0"});
  }
  return vec4f(mix(value.rgb,old.rgb,kept*trust),trust);
}

@compute @workgroup_size(8,8)
fn accumulateReflections(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(velocity);
  if (any(id.xy >= size)) { return; }
  let p = vec2i(id.xy);
  let motion = textureLoad(velocity,p,0);
  let age = min(motion.z,params.reflectionAge);
  let q = historyPixel(p,size,motion.xy);
  let value = textureLoad(specularIn,p,0);
  let rough = textureLoad(diffuseIn,p,0).a;
  // Keep the original tight bounds on fast motion and smooth mirrors.
  let stable = 1.0 - smoothstep(0.2,5.0,length(motion.xy));
  let broad = smoothstep(0.06,0.34,rough) * stable;
  let sharp = 1.0-smoothstep(MIRROR_WIDTH,0.17,rough);
  // In a half-rate view only one phase in four has a ray centred on
  // this pixel. Trust an established, stationary footprint longer. A
  // rejected guide always starts at age one with zero weight.
  let warm = ${half ? "0.5" : "0.0"}*stable*smoothstep(4.0,10.0,age);
  let weight = historyWeight(age,0.94);
  let mirror = mirrorHistory(p,q,size,weight+(1.0-weight)*warm,motion.xy);
  ${denoised ? `let history = reflectionSample(p,q,mirror,rough,age,motion.xy);
  let source = history.pixel;
  let last = history.color;
  let kept = history.weight;` : `let source = vec2i(floor(mirror.xy+0.5));
  var last = textureLoad(previousSpecular,source,0);
  if (sharp > 0.0 && mirror.z > 0.0) { last = previousReflection(mirror.xy,source,last); }
  let kept = mirror.z;`}
  let light = blendReflection(p,source,last,kept,broad,sharp);
  ${denoised ? "let moments = updateReflection(p,history,age,light.w,rough);" : ""}
  ${adaptive ? `// Newly disoccluded or unstable highlights should not have to wait for the average of the errors to catch up.
  let before = u32(textureLoad(previousDiffuse,q,0).a) >> 5u;
  let error = nextError(before,value.rgb,textureLoad(previousSpecular,source,0).rgb,min(age,params.diffuseAge),${denoised ? "reflectionRisk(moments)" : "0.0"});
  textureStore(reflectionErrorOut,p,vec4u(error,0,0,0));` : ""}
  // Reprojection needs the current hit distance, never a trail of old depths.
  textureStore(specularOut,p,vec4f(light.rgb,value.w));
}
${denoised ? reflectionSpatial(guide, probes) : probes ? `@compute @workgroup_size(8,8)
fn mixReflections(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(previousSpecular))) { return; }
  let p = vec2i(id.xy);
  textureStore(specularOut,p,withGloss(p,textureLoad(previousSpecular,p,0),textureLoad(diffuseIn,p,0).a));
}` : ""}
`;
}

/** The reflections as the last frame left them, with the moments of their light. */
export class ReflectionHistory extends SignalHistory {
  private readonly moments: GPUTexture[] = [];

  constructor(device: GPUDevice) { super(device, "specular light"); }

  /** Those of the last frame that was drawn. */
  get state(): GPUTexture | undefined { return this.moments[0]; }

  get bytes() { return this.moments.reduce((sum, { width, height }) => sum + width * height * 4, 0); }

  /** Blends the reflections of this frame in `specularIn` with the history into `output`. */
  record(graph: RenderGraph, { accumulateReflections, filterReflections, mixReflections }: Batch, resources: Resources,
    surfaces: Handle<GPUTexture>, output: Handle<GPUTexture>) {
    const { width, height } = output.resource!, x = Math.ceil(width / 8), y = Math.ceil(height / 8);
    const previousSpecular = this.last(graph, output), table: Resources = { ...resources, previousSpecular, specularOut: output };
    if (filterReflections) {
      for (const i of [0, 1]) this.moments[i] ??= this.device.createTexture({
        size: [width, height], format: "r32uint", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
      });
      table.oldMoments = graph.import("last reflection moments", this.moments[0]);
      table.newMoments = graph.import("reflection moments", this.moments[1]);
      this.moments.reverse();
    }
    graph.addDispatch(accumulateReflections!, table, x, y);
    graph.addTextureCopy(output, previousSpecular);
    if (filterReflections) graph.addDispatch(filterReflections, { ...table, oldGuide: surfaces, oldMoments: table.newMoments }, x, y);
    if (mixReflections) graph.addDispatch(mixReflections, table, x, y);
  }

  /** Goes on from moments that were resampled to a new size. */
  resume(state: GPUTexture) { this.moments.push(state); }

  override release() {
    super.release();
    for (const texture of this.moments) texture.destroy();
    this.moments.length = 0;
  }
}
