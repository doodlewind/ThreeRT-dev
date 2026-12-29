// Volumes, layers, integers, depths and floats without a filter have a binding each, which all programs of a view share.
// A Storage3DTexture written by renderer.compute is already in the same
// queue. Bind its sampled view without staging, flattening or copying it.
import * as T from "three/webgpu";
import type { Resources } from "../../graph/graph.ts";
import { ownReads, shapeOf } from "../../../tsl-textures.ts";

/** What the shaders have to know of such a texture: the type of its binding and the number of its mip levels. */
export interface Field { type: string; levels: number }
interface Entry { gpu: GPUTexture; sampler: GPUSampler; compare?: GPUSampler }
const address=(v:T.Wrapping):GPUAddressMode=>v===T.RepeatWrapping?"repeat":
  v===T.MirroredRepeatWrapping?"mirror-repeat":"clamp-to-edge";
const comparisons:Record<number,GPUCompareFunction>={[T.NeverCompare]:"never",[T.LessCompare]:"less",[T.EqualCompare]:"equal",
  [T.LessEqualCompare]:"less-equal",[T.GreaterCompare]:"greater",[T.NotEqualCompare]:"not-equal",
  [T.GreaterEqualCompare]:"greater-equal",[T.AlwaysCompare]:"always"};
const first=9; // negative slots -1 to -8 belong to cube maps
export class FieldTextures {
  private samplers=new Map<string,GPUSampler>();
  private entries:Entry[]=[];
  private bound:Entry[]=[];
  readonly fields:Field[]=[];
  get count(){return this.entries.length}
  begin(){this.entries.length=this.fields.length=0}
  add(device:GPUDevice,t:T.Texture,gpu:GPUTexture,type:string) {
    const {wrapR=T.ClampToEdgeWrapping,compareFunction=null}=t as T.Texture & {wrapR?:T.Wrapping; compareFunction?:T.TextureComparisonFunction|null};
    const compare=type.includes("depth") ? compareFunction : null;
    const nearest=t.minFilter===T.NearestFilter || t.minFilter===T.NearestMipmapLinearFilter ||
      t.minFilter===T.NearestMipmapNearestFilter;
    const mip=t.minFilter===T.LinearMipmapLinearFilter || t.minFilter===T.NearestMipmapLinearFilter;
    const maxAnisotropy=type.includes("array") && mip && !nearest && t.magFilter!==T.NearestFilter ? Math.min(16,t.anisotropy) : 1;
    const sampler=(compare?:GPUCompareFunction)=>{
      const key=[t.wrapS,t.wrapT,wrapR,t.magFilter,t.minFilter,maxAnisotropy,compare].join("/");
      let found=this.samplers.get(key);
      if(!found) this.samplers.set(key,found=device.createSampler({
        addressModeU:address(t.wrapS),addressModeV:address(t.wrapT),addressModeW:address(wrapR),
        magFilter:t.magFilter===T.NearestFilter?"nearest":"linear",
        minFilter:nearest?"nearest":"linear",mipmapFilter:mip?"linear":"nearest",
        ...maxAnisotropy>1 && {maxAnisotropy},...compare && {compare},
      }));
      return found;
    };
    const slot=-first-this.count;
    this.entries.push({gpu,sampler:sampler(),...compare!==null && {compare:sampler(comparisons[compare])}});
    this.fields.push({type,levels:gpu.mipLevelCount ?? 1});
    return slot;
  }
  changed() {
    if(this.bound.length===this.count && this.bound.every(({gpu,sampler,compare},i)=>
      gpu===this.entries[i].gpu && sampler===this.entries[i].sampler && compare===this.entries[i].compare)) return false;
    this.bound=this.entries.slice();
    return true;
  }
  resources() {
    const found:Resources={};
    this.bound.forEach(({gpu,sampler,compare},i)=>{
      found[`fieldMap${i}`]=gpu;
      found[`fieldSampler${i}`]=sampler;
      if(compare) found[`fieldCompare${i}`]=compare;
    });
    return found;
  }
  dispose() {
    this.samplers.clear();
    this.entries.length=this.bound.length=this.fields.length=0;
  }
}

const volume="texture_3d<f32>";
/** Floats that the device does not filter. Programs read them like the textures of the table. */
export const loadedMap="texture_2d<f32>";
/** `code`: the programs that read them. The numbers of levels are constants here, because NVIDIA's compiler for Vulkan
 * (driver 616.56) crashes on `textureNumLevels` of a 3D texture in the program of a hit. */
export function fieldsWGSL(fields:readonly Field[], code="") {
  const reads=ownReads(fields.some(({type})=>type===loadedMap) ? code+" rtLoad_2d_f32 rtDimensions_2d_f32" : code);
  const volumes=fields.flatMap(({type,levels},i)=>type===volume ? [{i,levels}] : []);
  const takes=(type:string,sampler:RegExp)=>reads.some(({kind,shape})=>shape===shapeOf(type) && sampler.test(kind));
  return /* wgsl */ `
${fields.map(({type},i)=>`@group(0) var fieldMap${i}: ${type};${type===volume || takes(type,/^Sample(Level|Grad)|^Gather\d?$/) ? `
@group(0) var fieldSampler${i}: sampler;` : ""}${takes(type,/Compare/) ? `
@group(0) var fieldCompare${i}: sampler_comparison;` : ""}`).join("\n")}
fn fieldSize(slot:f32, level:u32) -> vec3u {
  switch u32(-slot) {
    ${volumes.map(({i,levels})=>`case ${first+i}u: {return textureDimensions(fieldMap${i},min(level,${levels-1}u));}`).join("\n")}
    default: {return vec3u(1);}
  }
}
fn sampleField(slot:f32, p:vec3f, level:f32) -> vec4f {
  switch u32(-slot) {
    ${volumes.map(({i})=>`case ${first+i}u: {return textureSampleLevel(fieldMap${i},fieldSampler${i},p,level);}`).join("\n")}
    default: {return vec4f(0);}
  }
}
${reads.map(read=>readWGSL(read,fields)).join("\n")}`;
}

/** A kind of read, for all the textures of its shape. */
function readWGSL({name,kind,shape}:{name:string; kind:string; shape:string}, fields:readonly Field[]) {
  const depth=shape.startsWith("depth"), n=/3d|cube/.test(shape) ? 3 : 2, channel=/\d$/.exec(kind)?.[0];
  const [layer,l]=shape.includes("array") ? [", layer: i32",", layer"] : ["",""], p=`, p: vec${n}f${layer}`;
  const texel=`vec4<${depth ? "f32" : shape.slice(-3)}>`, value=depth ? "f32" : texel;
  const reads:Record<string,[inputs:string, result:string, read:(i:number)=>string]>={
    Load:[`, p: vec${n}i${layer}, level: i32`,value,i=>`textureLoad(fieldMap${i}, p${l}, level)`],
    SampleLevel:[`${p}, level: f32`,value,i=>`textureSampleLevel(fieldMap${i}, fieldSampler${i}, p${l}, ${depth ? "i32(level)" : "level"})`],
    // (An upscaler gets finer textures, like in the view.)
    SampleGrad:[`${p}, dx: vec${n}f, dy: vec${n}f`,value,
      i=>`textureSampleGrad(fieldMap${i}, fieldSampler${i}, p${l}, dx*exp2(params.textureBias), dy*exp2(params.textureBias))`],
    SampleCompareLevel:[`${p}, depth: f32`,"f32",i=>`textureSampleCompareLevel(fieldMap${i}, fieldCompare${i}, p${l}, depth)`],
    GatherCompare:[`${p}, depth: f32`,"vec4<f32>",i=>`textureGatherCompare(fieldMap${i}, fieldCompare${i}, p${l}, depth)`],
    Gather:[p,texel,i=>`textureGather(${channel ? channel+", " : ""}fieldMap${i}, fieldSampler${i}, p${l})`],
    Dimensions:[", level: i32",shape.startsWith("3d") ? "vec3<u32>" : "vec2<u32>",i=>`textureDimensions(fieldMap${i}, clamp(level, 0, ${fields[i]!.levels-1}))`],
    NumLayers:["","u32",i=>`textureNumLayers(fieldMap${i})`],
    NumLevels:["","u32",i=>`${fields[i]!.levels}u`],
  };
  const [inputs,result,read]=reads[kind.replace(/\d$/,"")]!;
  return `fn ${name}(slot: f32${inputs}) -> ${result} {
  switch u32(-slot) {
    ${fields.flatMap(({type},i)=>shapeOf(type)===shape ? [`case ${first+i}u: { return ${read(i)}; }`] : []).join("\n    ")}
    default: { return ${result}(0); }
  }
}`;
}
