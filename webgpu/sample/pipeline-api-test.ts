/// <reference types="@webgpu/types" />
// Exercise completion multiplexing alongside mapAsync and workDone, and make
// sure a worker validation failure rejects only its own WebGPU promise.
export {};
declare const __native: {sys:{exit(code:number):void};gpu:{queuePipeline?:unknown}};
function check(ok: unknown, reason:string) { if(!ok)throw Error(reason); }
async function main() {
  const adapter = await navigator.gpu.requestAdapter();
  const device = await adapter!.requestDevice();
  const module = device.createShaderModule({code:`
    @group(0) @binding(0) var<storage,read_write> result: array<u32>;
    @compute @workgroup_size(1) fn main() { result[0]=12345u; }
    @vertex fn vs() -> @builtin(position) vec4f { return vec4f(0,0,0,1); }
    @fragment fn fs() -> @location(0) vec4f { return vec4f(1,0,1,1); }
  `});
  const compute: GPUComputePipelineDescriptor = {label:"original",layout:"auto",compute:{module,entryPoint:"main"}};
  const draw: GPURenderPipelineDescriptor = {
    layout:"auto", vertex:{module,entryPoint:"vs"},
    fragment:{module,entryPoint:"fs",targets:[{format:"rgba8unorm"}]},
  };
  device.pushErrorScope("validation");
  let settled = false;
  const started = performance.now();
  const pending = device.createComputePipelineAsync(compute).then(p=>{settled=true;return p});
  compute.label = "mutated";
  compute.compute.entryPoint = "missing";
  const invalid = device.createComputePipelineAsync(compute).then(()=>null,e=>e);
  const render = device.createRenderPipelineAsync(draw);
  const invalidRender = device.createRenderPipelineAsync({...draw,vertex:{module,entryPoint:"unavailable"}}).then(()=>null,e=>e);
  const work = device.queue.onSubmittedWorkDone();
  const submitMs = performance.now()-started;
  await Promise.resolve();
  if (__native.gpu.queuePipeline) check(!settled,"settled before native poll");
  const [compiled,bad,pipeline,badRender] = await Promise.all([pending,invalid,render,invalidRender,work]);
  const readyMs = performance.now()-started;
  check(compiled.label==="original" && !!pipeline,"descriptor was not captured at invocation");
  for (const error of [bad,badRender]) {
    check(error?.name==="GPUPipelineError" && error.reason==="validation","bad pipeline rejection "+error);
  }
  check((await device.popErrorScope())===null,"worker errors leaked to WebGPU error scope");
  const dst = device.createBuffer({size:4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
  const read = device.createBuffer({size:4,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
  const entries = [{binding:0,resource:{buffer:dst}}];
  const group = device.createBindGroup({layout:compiled.getBindGroupLayout(0),entries});
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(compiled);
  pass.setBindGroup(0,group);
  pass.dispatchWorkgroups(1);
  pass.end();
  enc.copyBufferToBuffer(dst,0,read,0,4);
  device.queue.submit([enc.finish()]);
  const order: string[] = [];
  const first = device.queue.onSubmittedWorkDone().then(() => order.push("first"));
  const mapped = read.mapAsync(GPUMapMode.READ).then(() => order.push("map"));
  const last = device.queue.onSubmittedWorkDone().then(() => order.push("last"));
  await Promise.all([first, mapped, last, device.createRenderPipelineAsync(draw)]);
  check(order[2] === "last", "queue completion order " + order);
  check(new Uint32Array(read.getMappedRange())[0]===12345,"wrong pipeline binding or completion");
  read.unmap(); read.destroy();
  // A pipeline that is made at once may compile later. Its error still belongs to the scope that it was created in, and
  // to none that is open by the time it is known.
  const make = (entryPoint: string) => device.createComputePipeline({layout:"auto",compute:{module,entryPoint}});
  device.pushErrorScope("validation");
  device.pushErrorScope("validation");
  const wrong = make("nowhere");
  const inner = device.popErrorScope();
  const right = make("main");
  const outer = device.popErrorScope();
  device.pushErrorScope("validation");
  const drawing = device.createRenderPipeline({...draw,vertex:{module,entryPoint:"unavailable"}});
  const drawn = device.popErrorScope();
  check(drawing instanceof GPURenderPipeline,"a pipeline is there at once");
  for (const error of [await inner, await drawn]) check(error instanceof GPUValidationError,"bad pipeline in a scope "+error);
  check((await outer)===null,"an error reached a scope around its own");
  // Commands with the bad one fail alone.
  const run = (pipeline: GPUComputePipeline, words: Uint32Array<ArrayBuffer>) => {
    device.queue.writeBuffer(dst,0,words);
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0,device.createBindGroup({layout:right.getBindGroupLayout(0),entries}));
    pass.dispatchWorkgroups(1);
    pass.end();
    device.queue.submit([encoder.finish()]);
  };
  const result = async () => {
    const buffer = device.createBuffer({size:4,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST}), encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(dst,0,buffer,0,4);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    return new Uint32Array(buffer.getMappedRange())[0];
  };
  device.pushErrorScope("validation");
  run(wrong,new Uint32Array([7]));
  const failed = device.popErrorScope();
  check(await result()===7,"commands with a bad pipeline ran");
  check(await failed instanceof GPUValidationError,"commands with a bad pipeline have no error");
  run(right,new Uint32Array([7]));
  check(await result()===12345,"commands after a bad pipeline");
  dst.destroy();
  console.log("pipeline API checks passed",!!__native.gpu.queuePipeline,submitMs,readyMs);
  __native.sys.exit(0);
}
main().catch(e=>{console.error(String(e),e.stack);__native.sys.exit(1)});
