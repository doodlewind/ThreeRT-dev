// Blocks of BC1 (DXT1) from a linear radiance picture, on the GPU, with all
// smaller levels. The endpoints lie along the main axis of a block's colours and
// are fitted once more to the choice of each texel.
const SHADER=`
struct Params{size:vec2u, gain:f32, first:u32};
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var<uniform> params:Params;
@group(0) @binding(2) var<storage,read_write> blocks:array<vec2u>;
fn encode(c:vec3f)->vec3f{
  let v=clamp(c*params.gain,vec3f(0.),vec3f(1.));
  return select(1.055*pow(v,vec3f(1./2.4))-.055,12.92*v,v<vec3f(.0031308));
}
fn pack(c:vec3f)->u32{
  let q=vec3u(clamp(round(c*vec3f(31.,63.,31.)),vec3f(0.),vec3f(31.,63.,31.)));
  return (q.x<<11u)|(q.y<<5u)|q.z;
}
fn unpack(v:u32)->vec3f{return vec3f(f32(v>>11u)/31.,f32((v>>5u)&63u)/63.,f32(v&31u)/31.);}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
  let count=max((params.size+3u)/4u,vec2u(1u));
  if(any(id.xy>=count)){return;}
  var t:array<vec3f,16>;
  var mean=vec3f(0.);
  for(var i=0u;i<16u;i++){
    let at=min(id.xy*4u+vec2u(i%4u,i/4u),params.size-1u);
    t[i]=encode(textureLoad(source,vec2i(at),0).rgb);
    mean+=t[i]/16.;
  }
  var xx=vec3f(0.);var xy=vec3f(0.);
  for(var i=0u;i<16u;i++){let d=t[i]-mean;xx+=d*d;xy+=vec3f(d.x*d.y,d.y*d.z,d.z*d.x);}
  let m=mat3x3f(xx.x,xy.x,xy.z,xy.x,xx.y,xy.y,xy.z,xy.y,xx.z);
  var axis=vec3f(.55,.65,.5);
  for(var k=0;k<8;k++){axis=m*axis;let n=max(abs(axis.x),max(abs(axis.y),abs(axis.z)));if(n<1e-9){axis=vec3f(.577);break;}axis/=n;}
  axis=normalize(axis);
  var lo=1e9;var hi=-1e9;
  for(var i=0u;i<16u;i++){let d=dot(t[i]-mean,axis);lo=min(lo,d);hi=max(hi,d);}
  let inset=(hi-lo)/32.;
  var a=clamp(mean+axis*(hi-inset),vec3f(0.),vec3f(1.));
  var b=clamp(mean+axis*(lo+inset),vec3f(0.),vec3f(1.));
  var best=1e9;var chosen=vec2u(0u);
  for(var pass_=0;pass_<3;pass_++){
    var pa=pack(a);var pb=pack(b);
    if(pa<pb){let s=pa;pa=pb;pb=s;}
    let ca=unpack(pa);let cb=unpack(pb);
    var bits=0u;var err=0.;
    var aa=0.;var bb=0.;var ab=0.;var ax=vec3f(0.);var bx=vec3f(0.);
    for(var i=0u;i<16u;i++){
      var e=1e9;var pick=0u;
      for(var k=0u;k<4u;k++){
        if(pa==pb&&k>0u){break;}
        let w=array<f32,4>(1.,0.,2./3.,1./3.)[k];
        let d=t[i]-mix(cb,ca,w);
        let v=dot(d*d,vec3f(.9,1.3,.8));
        if(v<e){e=v;pick=k;}
      }
      err+=e;bits|=(pick<<(2u*i));
      let w=array<f32,4>(1.,0.,2./3.,1./3.)[pick];
      aa+=w*w;bb+=(1.-w)*(1.-w);ab+=w*(1.-w);ax+=w*t[i];bx+=(1.-w)*t[i];
    }
    if(err<best){best=err;chosen=vec2u(pa|(pb<<16u),bits);}
    let det=aa*bb-ab*ab;
    if(abs(det)<1e-6){break;}
    a=clamp((ax*bb-bx*ab)/det,vec3f(0.),vec3f(1.));
    b=clamp((bx*aa-ax*ab)/det,vec3f(0.),vec3f(1.));
  }
  blocks[params.first+id.y*count.x+id.x]=chosen;
}`
const HALF=`
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var to:texture_storage_2d<rgba16float,write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
  let size=textureDimensions(to);
  if(any(id.xy>=size)){return;}
  let last=vec2i(textureDimensions(source))-1;
  let p=vec2i(id.xy)*2;
  // Texels nothing was drawn to have no weight.
  var sum=vec4f(0.);
  for(var i=0;i<4;i++){
    let c=textureLoad(source,min(p+vec2i(i&1,i>>1),last),0);
    sum+=vec4f(c.rgb*c.a,c.a);
  }
  textureStore(to,vec2i(id.xy),vec4f(sum.rgb/max(sum.a,1e-6),select(0.,1.,sum.a>0.)));
}`
// Grows what was drawn into the empty texels around it.
const GROW=`
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var to:texture_storage_2d<rgba16float,write>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
  let size=vec2i(textureDimensions(to));
  let p=vec2i(id.xy);
  if(any(p>=size)){return;}
  var c=textureLoad(source,p,0);
  if(c.a<.5){
    var sum=vec4f(0.);
    for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
      let q=p+vec2i(x,y);
      if(any(q<vec2i(0))||any(q>=size)){continue;}
      let v=textureLoad(source,q,0);
      if(v.a>.5){sum+=vec4f(v.rgb,1.);}
    }}
    if(sum.a>0.){c=vec4f(sum.rgb/sum.a,1.);}
  }
  textureStore(to,p,max(c,vec4f(0.)));
}`
// How bright it is: texels by the logarithm of their greatest channel.
const COUNT=`
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var<storage,read_write> bins:array<atomic<u32>,256>;
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
  if(any(id.xy>=textureDimensions(source))){return;}
  let c=textureLoad(source,vec2i(id.xy),0);
  if(c.a<.5){return;}
  let v=log2(max(max(c.r,max(c.g,c.b)),1e-4))*12.+160.;
  atomicAdd(&bins[u32(clamp(v,0.,255.))],1u);
}`
export function compressor(device){
  const make=(code,label)=>device.createComputePipeline({layout:'auto',label,compute:{module:device.createShaderModule({code,label}),entryPoint:'main'}})
  const pipe=make(SHADER,'BC1'),half=make(HALF,'half'),grow=make(GROW,'grow'),count=make(COUNT,'count')
  function picture(w,h){
    return device.createTexture({size:[w,h],format:'rgba16float',usage:GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.TEXTURE_BINDING})
  }
  function run(enc,p,entries,w,h){
    const pass=enc.beginComputePass()
    pass.setPipeline(p)
    pass.setBindGroup(0,device.createBindGroup({layout:p.getBindGroupLayout(0),entries:entries.map((resource,binding)=>({binding,resource}))}))
    pass.dispatchWorkgroups(Math.ceil(w/8),Math.ceil(h/8));pass.end()
  }
  // The gain that leaves all but one texel in two thousand below 1.
  async function fitting(texture,w,h){
    const bins=device.createBuffer({size:1024,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC})
    const back=device.createBuffer({size:1024,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})
    const enc=device.createCommandEncoder()
    run(enc,count,[texture.createView({baseMipLevel:0,mipLevelCount:1}),{buffer:bins}],w,h)
    enc.copyBufferToBuffer(bins,0,back,0,1024)
    device.queue.submit([enc.finish()])
    await back.mapAsync(GPUMapMode.READ)
    const n=new Uint32Array(back.getMappedRange().slice(0));back.unmap();bins.destroy();back.destroy()
    let over=n.reduce((a,b)=>a+b,0)/2000,i=255
    while(i>0&&(over-=n[i])>0)i--
    return Math.min(64,Math.max(1/64,2**((160-i-1)/12)))
  }
  // texture: rgba16float radiance, alpha 1 where drawn. Returns all levels down to 4 texels, one after another.
  return async function compress(texture,w,h,gain,{levels=99,dilate=8}={}){
    gain??=await fitting(texture,w,h)
    const junk=[],enc=device.createCommandEncoder()
    let from=texture
    for(let i=0;i<dilate;i++){
      const to=picture(w,h);junk.push(to)
      run(enc,grow,[from.createView({baseMipLevel:0,mipLevelCount:1}),to.createView()],w,h)
      from=to
    }
    const list=[]
    let first=0
    for(let l=0,x=w,y=h;l<levels&&(l===0||Math.min(x,y)>=4);l++,x>>=1,y>>=1){
      list.push({w:x,h:y,first})
      first+=Math.max(1,x+3>>2)*Math.max(1,y+3>>2)
    }
    const out=device.createBuffer({size:first*8,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC})
    const back=device.createBuffer({size:first*8,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})
    for(const [i,l] of list.entries()){
      if(i){
        const to=picture(l.w,l.h);junk.push(to)
        run(enc,half,[from.createView({baseMipLevel:0,mipLevelCount:1}),to.createView()],l.w,l.h)
        from=to
      }
      const params=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});junk.push(params)
      const data=new ArrayBuffer(16)
      new Uint32Array(data).set([l.w,l.h,0,l.first]);new Float32Array(data)[2]=gain
      device.queue.writeBuffer(params,0,data)
      run(enc,pipe,[from.createView({baseMipLevel:0,mipLevelCount:1}),{buffer:params},{buffer:out}],l.w+3>>2,l.h+3>>2)
    }
    enc.copyBufferToBuffer(out,0,back,0,first*8)
    device.queue.submit([enc.finish()])
    await back.mapAsync(GPUMapMode.READ)
    const bytes=new Uint8Array(back.getMappedRange().slice(0))
    back.unmap()
    for(const j of [...junk,out,back])j.destroy()
    return {bytes,levels:list,gain}
  }
}
