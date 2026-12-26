/// <reference types="@webgpu/types" />
import type { Handle, RenderGraph, Resources } from "../graph/graph.ts";
import { historyCoordinates, lightPastWGSL } from "./history.ts";
import { pixelsWGSL } from "../view/pixels.ts";
import type { Kernel } from "../graph/shader.ts";
import type { ViewProgram, Entry } from "../view/program.ts";

// One frame has few rays, so every signal is blended with what the last frames left at the same surface. The pass
// that finds this surface runs once for all of them (lighting/temporal.ts). Then each signal takes a pass of its own with
// a history of its own, and brings the blend that suits it. One that is made in a new way starts over alone.

/** What a signal has around a pixel, now and in the last frame, and how far the last value may be from it. A `layered`
 * signal is an array of textures, and takes the one that the variable `layer` says. */
export const neighbourhoodWGSL = (layered = false) => /* wgsl */ `
${layered ? "var<private> layer: u32;" : ""}
struct Neighbourhood {
  now: array<vec4f,4>,
  change: array<vec4f,4>,
  lo: vec4f,
  hi: vec4f,
}
const CROSS = array<vec2i,4>(vec2i(0,1),vec2i(0,-1),vec2i(1,0),vec2i(-1,0));

fn neighbourhood(image: ${layered ? "texture_2d_array<f32>, previous: texture_2d_array<f32>" : "texture_2d<f32>, previous: texture_2d<f32>"}, p: vec2i, q: vec2i, value: vec4f,
    jump: i32, dark: f32, changes: bool) -> Neighbourhood {
  var near: Neighbourhood;
  near.lo = value;
  near.hi = value;
  let limit = vec2i(textureDimensions(image)) - 1;
  for (var i = 0; i < 4; i++) {
    let d = CROSS[i]*jump;
    let c = textureLoad(image,clamp(p+d,vec2i(0),limit)${layered ? ",layer" : ""},0);
    near.now[i] = c;
    if (changes) { near.change[i] = c-textureLoad(previous,clamp(q+d,vec2i(0),limit)${layered ? ",layer" : ""},0); }
    near.lo = min(near.lo,c);
    near.hi = max(near.hi,c);
  }
  // A sparse emitter can miss the whole local footprint. Only when it is
  // nearly black, check a wider ring before discarding a valid weak signal.
  if (jump > 1 && all(max(abs(near.lo.rgb),abs(near.hi.rgb)) <= vec3f(dark))) {
    for (var i = 0; i < 4; i++) {
      let d = array<vec2i,4>(vec2i(1,1),vec2i(1,-1),vec2i(-1,1),vec2i(-1,-1))[i];
      let c = textureLoad(image,clamp(p+d*(2*jump),vec2i(0),limit)${layered ? ",layer" : ""},0);
      near.lo = min(near.lo,c);
      near.hi = max(near.hi,c);
    }
  }
  return near;
}

// A rapidly changing light or reflection can move independently of the
// receiving surface. Limit its old radiance to the current neighbourhood.
// A black neighbourhood must remain black when a light goes out.
// Bound the absolute tolerance by the observed signal in each channel.
fn withinReach(last: vec4f, near: Neighbourhood, dark: f32, spread: f32, slack: vec4f) -> vec4f {
  let magnitudeBound = max(abs(near.lo),abs(near.hi));
  let pad = (near.hi-near.lo) * mix(0.25,0.5,spread) + min(vec4f(dark),magnitudeBound) + magnitudeBound * (0.12 * spread);
  return clamp(last,near.lo-pad-slack,near.hi+pad+slack);
}

// How much of a colour's history survives a shift that its neighbours share.
// The rotating 2x2 grid needs a wider tolerance for stochastic coverage.
fn colorTrust(shift: f32, value: vec3f, last: vec3f, near: Neighbourhood, coverage: f32) -> f32 {
  let footprint = length(near.hi.rgb-near.lo.rgb);
  let magnitude = 0.05+max(length(value),length(last))+mix(0.20,0.48,coverage)*footprint;
  let threshold = mix(0.18,0.35,coverage);
  return smoothstep(threshold,threshold+0.24,shift/magnitude);
}

// Something in the light of the scene is new, so a difference can be more than noise.
fn lightMoves() -> bool { return params.lightChanged != 0u || params.regionCount > 0u; }

// The share of the history in a plain average over the age of a receiver.
fn historyWeight(age: f32, most: f32) -> f32 {
  return select(0.0, min(1.0 - 1.0/max(1.0,age), most), params.accumulates != 0u);
}
`;

/** How far an estimate was off, in 5 bits, for the sampling of the next frame. */
export const errorWGSL = /* wgsl */ `
// Error relative to the last estimate before neighbourhood clamping. Keep
// negative environment corrections. A small dark-region floor avoids
// allocating extra samples to imperceptible changes near black.
fn residual2(current: vec3f, previous: vec3f) -> f32 {
  let weights = vec3f(0.2126,0.7152,0.0722);
  let magnitude = dot(max(abs(current),abs(previous)),weights);
  let e = saturate(dot(abs(current-previous),weights) / (0.06 + magnitude));
  return e*e;
}
fn nextError(before: u32, now: vec3f, last: vec3f, age: f32, least: f32) -> u32 {
  if (age < 2.0) { return 31u; }
  let rms = f32(before) / 31.0;
  let error = sqrt(mix(rms*rms,residual2(now,last),max(0.25,1.0/(age-1.0))));
  return u32(round(31.0 * max(error,least)));
}
`;

/** One signal with a history. */
export interface Signal {
  entry: Entry;
  format: GPUTextureFormat;
  /** Defines `fn blend(p: vec2i, q: vec2i, size: vec2u, motion: vec4f, last: vec4f) -> vec4f`: the new value at the pixel
   * `p`. The surface was at `q` in the last frame and had the value `last`. `motion` holds its way and, in `z`, its age.
   * The shader reads `signalIn`, and `signalBefore` around `q`. */
  blend: string;
  /** WGSL for the most frames that can have added up. */
  age?: string;
  /** The signal is light from all around, which belongs to a whole pixel. */
  light?: boolean;
  /** The signal has several layers, which are blended one by one. The shader reads the one of the variable `layer`. */
  layered?: boolean;
  /** Alpha keeps the errors of this signal and of the reflections, where the sampling adapts to them. */
  errors?: boolean;
}

/** The pass that blends a signal with its history. */
export function historyWGSL(view: ViewProgram, { entry, format, blend, age, light, layered, errors }: Signal) {
  const image = layered ? "texture_2d_array<f32>" : "texture_2d<f32>";
  return /* wgsl */ `
${pixelsWGSL(view)}
${light ? lightPastWGSL : historyCoordinates}
${neighbourhoodWGSL(layered)}
@group(0) var signalIn: ${image};
@group(0) var signalBefore: ${image};
@group(0) var signalOut: texture_storage_2d${layered ? "_array" : ""}<${format}, write>;
${errors ? `@group(0) var reflectionError: texture_2d<u32>;
${errorWGSL}` : ""}
${blend}
@compute @workgroup_size(8,8)
fn ${entry}(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(velocity);
  if (any(id.xy >= size)) { return; }
  let p = vec2i(id.xy);
  var motion = textureLoad(velocity,p,0);
  ${light ? `motion.z = lightAge(p);
  let past = pastOf(p,motion.xy);
  let q = mainPixel(p,past);
  let last = pastLight(signalBefore,past);` : `let q = historyPixel(p,size,motion.xy);
  ${layered ? "" : "let last = textureLoad(signalBefore,q,0);"}`}
  ${age ? `motion.z = min(motion.z,${age});` : ""}
  ${errors ? `let value = blend(p,q,size,motion,last);
  let error = nextError(u32(textureLoad(signalBefore,q,0).w) & 31u,textureLoad(signalIn,p,0).rgb,last.rgb,motion.z,0.0);
  textureStore(signalOut,p,vec4f(value.rgb,f32(error | (textureLoad(reflectionError,p,0).x << 5u))));` :
  layered ? `// A history takes small steps to the light of each frame. The last ones are less than one of 8 bits, and would
  // all round to nothing. So the rounding is at random, which is right on average.
  let random = progressivePoint(0u,1u,id.xy,53u).x;
  for (layer = 0u; layer < textureNumLayers(signalOut); layer++) {
    let value = blend(p,q,size,motion,textureLoad(signalBefore,q,layer,0));
    textureStore(signalOut,p,layer,floor(value*255.0+random)/255.0);
  }` : "textureStore(signalOut,p,blend(p,q,size,motion,last));"}
}
`;
}

/** For layers of four values that have nothing to do with each other, such as the shadows of lights and the occlusion. One
 * that changes leaves the history of the others alone. `kept` is WGSL for how much of the history each channel may have,
 * and `slack` for what the noise of a frame adds to its range. */
export const separateBlendWGSL = (spacing: 1 | 2, kept = "vec4f(1)", slack = "vec4f(0)") => /* wgsl */ `
fn blend(p: vec2i, q: vec2i, size: vec2u, motion: vec4f, last: vec4f) -> vec4f {
  let value = textureLoad(signalIn,p,layer,0);
  let weight = historyWeight(motion.z,0.94);
  if (weight <= 0.0) { return value; }
  // Most lights reach a small part of the picture. Outside there is nothing to blend.
  if (all(value == vec4f(1)) && all(last == vec4f(1))) { return value; }
  let difference = value.rgb-last.rgb;
  let reactive = lightMoves() && (dot(difference,difference) > 1e-5 || value.a != last.a);
  let near = neighbourhood(signalIn,signalBefore,p,q,value,1,0.025,reactive);
  let old = withinReach(last,near,0.025,0.0,${slack});
  let channels = min(vec4f(weight),${kept});
  if (!reactive) { return mix(value,old,channels); }
  // The one-dimensional counterpart of the shift of a colour is a signed
  // one, with an independent footprint and scale per channel.
  let change = near.change[0]+near.change[1]+near.change[2]+near.change[3];
  let shift = max(vec4f(0),sign(value-last)*change*0.25);
  let magnitude = vec4f(0.05)+max(abs(value),abs(last))+${spacing === 2 ? "0.48" : "0.20"}*(near.hi-near.lo);
  const threshold = vec4f(${spacing === 2 ? "0.35" : "0.18"});
  let trust = vec4f(1)-smoothstep(threshold,threshold+vec4f(0.24),shift/magnitude);
  return mix(value,old,channels*trust);
}
`;

/** Light on a surface from rays that lie `spacing` pixels apart. With `footprint`, this frame's light is first averaged
 * over the pixels around that see the same surface. */
export const lightBlendWGSL = (spacing: 1 | 2, footprint: boolean) => /* wgsl */ `
${footprint ? /* wgsl */ `
// Filter only this frame's incident estimate. Never diffuse history,
// material colour, direct shadows or a view-dependent lobe.
fn footprint(p: vec2i, size: vec2u, value: vec3f, near: Neighbourhood, jump: i32) -> vec3f {
  let z = textureLoad(depth,p,0);
  if (z >= 1.0) { return value; }
  let attr = textureLoad(normals,p,0);
  let face = decodeOct(attr.xy);
  let world = unproject(p,size,z);
  // A third of a pixel in world units at the receiver.
  let tolerance = max(1e-5,abs(world.w)*length(params.worldFromClip[1].xyz)*(2.0/3.0)/f32(size.y));
  var irradiance = value;
  var support = 1.0;
  for (var i = 0; i < 4; i++) {
    let tap = clamp(p+CROSS[i]*jump,vec2i(0),vec2i(size)-1);
    let other = textureLoad(depth,tap,0);
    let surface = textureLoad(normals,tap,0);
    if (other >= 1.0 || rowId(attr) != rowId(surface)) { continue; }
    let n = decodeOct(surface.xy);
    let delta = unproject(tap,size,other).xyz-world.xyz;
    let error = max(abs(dot(delta,n)),abs(dot(delta,face)));
    if (dot(n,face) > 0.955 && error < tolerance) {
      let c = near.now[i].rgb;
      let contrastRatio = length(c-value)/(0.08+length(c+value));
      let w = 0.65*(1.0-smoothstep(0.5,0.96,contrastRatio));
      support += w;
      irradiance += c*w;
    }
  }
  return irradiance/support;
}` : ""}
fn blend(p: vec2i, q: vec2i, size: vec2u, motion: vec4f, last: vec4f) -> vec4f {
  const dark = 0.015;
  let value = textureLoad(signalIn,p,0);
  let weight = historyWeight(motion.z,0.94);
  ${footprint ? "" : "if (weight <= 0.0) { return value; }"}
  let difference = value.rgb-last.rgb;
  let contrast = dot(difference,difference);
  let reactive = lightMoves() && contrast > 1e-5;
  // Keep the original tight bounds on fast motion.
  let stable = 1.0 - smoothstep(0.2,5.0,length(motion.xy));
  // Adjacent resolved pixels share nearly all the same rays. Use the radius
  // of the spatial kernel to estimate the range of current light.
  let jump = ${footprint ? 3 * spacing : `1 + i32(round(stable * ${2 * spacing - 1}.0))`};
  let near = neighbourhood(signalIn,signalBefore,p,q,value,jump,dark,reactive);
  let old = withinReach(last,near,dark,stable,vec4f(0));
  var trust = 1.0;
  if (reactive) {
    // Opposing errors cancel under sampling noise. A coherent shift across
    // the same taps indicates stale light, even at equal luminance.
    let change = near.change[0]+near.change[1]+near.change[2]+near.change[3];
    let shift = max(0.0,dot(difference,change.rgb*0.25))*inverseSqrt(contrast);
    trust -= colorTrust(shift,value.rgb,last.rgb,near,${spacing - 1}.0);
  }
  return vec4f(mix(${footprint ? "footprint(p,size,value.rgb,near,jump)" : "value.rgb"},old.rgb,weight*trust),value.a);
}
`;

/** Counts the frames in which a signal was made in the same way. A surface can be older than that. */
export class SignalAge {
  source?: string | number;
  private frames = 0;

  /** For the next frame with this source: how many frames can add up, itself included. Zero without a source. When all
   * of the light `restarts`, the ages of the surfaces start over as well, and bound the signal from there on. */
  next(source: string | number | undefined, restarts: boolean, limit: number) {
    const kept = !restarts && this.source === source;
    this.source = source;
    this.frames = restarts ? limit : kept ? Math.min(this.frames + 1, limit + 1) : 1;
    return source === undefined ? 0 : restarts ? 1 : this.frames;
  }
}

/** One signal as the last frame left it. */
export class SignalHistory {
  protected readonly device: GPUDevice;
  readonly name: string;
  texture?: GPUTexture;
  private readonly age = new SignalAge();

  constructor(device: GPUDevice, name: string) {
    this.device = device;
    this.name = name;
  }

  /** Begins a frame that makes the signal from this source, and says how many frames can add up. */
  begin(source: string | undefined, restarts: boolean, limit: number) {
    if (this.age.source !== source) this.release();
    return this.age.next(source, restarts, limit);
  }

  /** The next frame begins without a past. */
  renew() {
    this.release();
    this.age.source = undefined;
  }

  /** The last value, as large as the `output` that shows the signal. */
  last(graph: RenderGraph, output: Handle<GPUTexture>) {
    const { width, height, layers, format } = output.shape;
    this.texture ??= this.device.createTexture({
      size: [width, height, layers], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    return graph.import("last " + this.name, this.texture);
  }

  /** Blends the `input` of this frame with the history into `output`, and keeps the result. */
  accumulate(graph: RenderGraph, kernel: Kernel, resources: Resources, input: Handle<GPUTexture>, output: Handle<GPUTexture>) {
    const { width, height } = output.shape, before = this.last(graph, output);
    graph.addDispatch(kernel, { ...resources, signalIn: input, signalBefore: before, signalOut: output },
      Math.ceil(width / 8), Math.ceil(height / 8));
    graph.addTextureCopy(output, before);
  }

  release() {
    this.texture?.destroy();
    this.texture = undefined;
  }
}
