// Test the white balance in isolation: a grey wall under bluish light, the
// same with a red shop front over a third of it, half of the way back to
// neutral light, and a light that is stronger than the limit.
import * as T from "three/webgpu";
import { texture, vec4 } from "three/tsl";
import type {createWhiteBalance} from "@threert/three/hybrid";
declare const __native:{sys:{shot(path:string):void}};

const renderer=new T.WebGPURenderer({antialias:false}) as T.WebGPURenderer & {
  createWhiteBalance: typeof createWhiteBalance;
};
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.setSize(innerWidth,innerHeight);
renderer.outputColorSpace=T.SRGBColorSpace;
renderer.toneMapping=T.NoToneMapping;
const data=new Uint8Array(64*36*4);
const image=new T.DataTexture(data,64,36);
image.needsUpdate=true;
const source=texture(image);
const balance=renderer.createWhiteBalance(source,{strength:.5,limit:.5,settle:.5});
// The gain of red and of blue, a quarter as bright.
const pipeline=new T.RenderPipeline(renderer,vec4(balance.gain.mul(.25),1));
const options=(globalThis as typeof globalThis & {whiteBalanceTest?:string}).whiteBalanceTest;
const fill=(blue:number,sign:boolean)=>{
  for(let i=0;i<data.length;i+=4) {
    const red=sign&&(i/4)%64<21;
    data.set(red?[160,8,8,255]:[64,Math.round(64*Math.SQRT2**Math.log2(blue)),Math.round(64*blue),255],i);
  }
  image.needsUpdate=true;
};
let frame=0;
await renderer.setAnimationLoop(()=>{
  // Blue twice as strong as red: a cast of one stop, of which half goes.
  if(frame===0)fill(2**.75,false);
  if(frame===1){fill(2**.75,true);balance.reset();}
  if(frame===2){fill(2**.75,false);balance.reset();}
  if(frame===3)fill(1,false);
  if(frame===4){fill(2**1.9,false);balance.reset();}
  balance.advance(frame===3?.5:0);
  pipeline.render();
  if(options)__native.sys.shot(options+"/"+frame+".png");
  frame++;
});
