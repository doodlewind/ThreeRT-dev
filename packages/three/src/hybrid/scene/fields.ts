// A Storage3DTexture written by renderer.compute is already in the same
// queue. Bind its sampled view without staging, flattening or copying it.
import * as T from "three/webgpu";
import type { Resources } from "../graph/graph.ts";

type Field = T.Data3DTexture | T.Storage3DTexture;
const address=(v:T.Wrapping):GPUAddressMode=>v===T.RepeatWrapping?"repeat":
  v===T.MirroredRepeatWrapping?"mirror-repeat":"clamp-to-edge";
const first=9; // negative slots -1 to -8 belong to cube maps
export function isField(t:T.Texture):t is Field {
  return !!((t as T.Data3DTexture).isData3DTexture || (t as T.Storage3DTexture).is3DTexture);
}

export class FieldTextures {
  private samplers=new Map<string,GPUSampler>();
  private entries:{gpu:GPUTexture; sampler:GPUSampler}[]=[];
  private bound:{gpu:GPUTexture; sampler:GPUSampler}[]=[];
  get count(){return this.entries.length}
  begin(){this.entries.length=0}
  add(device:GPUDevice,t:Field,gpu:GPUTexture) {
    const nearest=t.minFilter===T.NearestFilter || t.minFilter===T.NearestMipmapLinearFilter ||
      t.minFilter===T.NearestMipmapNearestFilter;
    const mip=t.minFilter===T.LinearMipmapLinearFilter || t.minFilter===T.NearestMipmapLinearFilter;
    const key=[t.wrapS,t.wrapT,t.wrapR,t.magFilter,t.minFilter].join("/");
    let sampler=this.samplers.get(key);
    if(!sampler){
      sampler=device.createSampler({
        addressModeU:address(t.wrapS),addressModeV:address(t.wrapT),addressModeW:address(t.wrapR),
        magFilter:t.magFilter===T.NearestFilter?"nearest":"linear",
        minFilter:nearest?"nearest":"linear",mipmapFilter:mip?"linear":"nearest",
      });
      this.samplers.set(key,sampler);
    }
    const slot=-first-this.count;
    this.entries.push({gpu,sampler});
    return slot;
  }
  changed() {
    if(this.bound.length===this.count && this.bound.every(({gpu,sampler},i)=>
      gpu===this.entries[i].gpu && sampler===this.entries[i].sampler)) return false;
    this.bound=this.entries.slice();
    return true;
  }
  resources() {
    const found:Resources={};
    this.bound.forEach(({gpu,sampler},i)=>{ found[`fieldMap${i}`]=gpu; found[`fieldSampler${i}`]=sampler; });
    return found;
  }
  dispose() {
    this.samplers.clear();
    this.entries.length=this.bound.length=0;
  }
}

export function fieldsWGSL(count:number) {
  const indices=Array.from({length:count},(_,i)=>i);
  return /* wgsl */ `
${indices.map(i=>`@group(0) var fieldMap${i}: texture_3d<f32>;
@group(0) var fieldSampler${i}: sampler;`).join("\n")}
fn fieldSize(slot:f32, level:u32) -> vec3u {
  switch u32(-slot) {
    ${indices.map(i=>`case ${first+i}u: {return textureDimensions(fieldMap${i},min(level,textureNumLevels(fieldMap${i})-1u));}`).join("\n")}
    default: {return vec3u(1);}
  }
}
fn sampleField(slot:f32, p:vec3f, level:f32) -> vec4f {
  switch u32(-slot) {
    ${indices.map(i=>`case ${first+i}u: {return textureSampleLevel(fieldMap${i},fieldSampler${i},p,level);}`).join("\n")}
    default: {return vec4f(0);}
  }
}
`;
}
