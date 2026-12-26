// Work added to every frame on purpose, to see what the statistics say of it and what the controller does (docs/STATS.md):
// `gpu` is an amount of work, millions of multiply-adds, which a slower clock takes longer for. `script` is ms of this thread.
export interface Load { gpu?:number; script?:number }

const GROUP=64,STEPS=512,UNIT=GROUP*STEPS/1e6;
const WGSL=`@group(0) @binding(0) var<storage,read_write> out:array<vec4f>;
@compute @workgroup_size(${GROUP}) fn main(@builtin(global_invocation_id) id:vec3u){
  var v=vec4f(vec3f(id),1.0)*0.001;
  for(var i=0u;i<${STEPS/4}u;i++){v=fma(v,vec4f(0.999),v.yzwx*0.001);}
  out[id.x%${GROUP}u]=v;
}`;

export function installLoad(g:any){
  let load:Load={},running=false,burn:((groups:number)=>void)|undefined,asked=false;
  const prepare=async()=>{
    asked=true;
    const device=await (await g.navigator.gpu.requestAdapter()).requestDevice();
    const module=device.createShaderModule({label:'load',code:WGSL});
    const pipeline=await device.createComputePipelineAsync({label:'load',layout:'auto',compute:{module,entryPoint:'main'}});
    const buffer=device.createBuffer({size:16*GROUP,usage:0x80});
    const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer}}]});
    burn=groups=>{
      const encoder=device.createCommandEncoder({label:'load'}),pass=encoder.beginComputePass({label:'load'});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,group);
      // A dispatch has at most 65535 groups in each direction.
      const rows=Math.ceil(groups/4096);
      pass.dispatchWorkgroups(Math.ceil(groups/rows),rows);
      pass.end();
      device.queue.submit([encoder.finish()]);
    };
  };
  const frame=()=>{
    running=!!(load.gpu||load.script);
    if(!running)return;
    g.requestAnimationFrame(frame);
    if(load.script){
      const until=g.performance.now()+load.script;
      while(g.performance.now()<until);
    }
    if(load.gpu)burn?.(Math.max(1,Math.round(load.gpu/UNIT)));
  };
  return{
    get now(){return load;},
    set(next:Load){
      load={gpu:Math.max(0,next.gpu??0),script:Math.max(0,next.script??0)};
      if(load.gpu&&!asked)prepare().catch(error=>console.error(`load: ${error}`));
      if(!running)frame();
    },
  };
}
