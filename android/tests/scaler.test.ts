import {test} from 'node:test';
import assert from 'node:assert/strict';
import {installViewport,resizeViewport} from '../runtime/scaler.ts';
import {pinViewport} from '../bench/viewport.ts';

function mock(){
  return {
    ratio:0, width:0,height:0,
    setPixelRatio(r:number){this.ratio=r;},
    setDrawingBufferSize(w:number,h:number,r:number){this.ratio=r;this.width=w;this.height=h;}
  };
}
test('fixed play, device benchmark and reference pin both sizing APIs, retaining logical dimensions',()=>{
  for(const benchmark of [false,true]){
    for(const reference of [false,true]){
      const r=mock();
      const boot={benchmark,fixed:true,resolution:900};
      if(reference)pinViewport(r,boot);
      else installViewport(r,boot);
      const pinned=benchmark||!reference;
      r.setPixelRatio(.5);
      assert.equal(r.ratio,pinned?900/540:.5);
      r.setDrawingBufferSize(960,540,1);
      assert.deepEqual([r.width,r.height,r.ratio],[960,540,pinned?900/540:1]);
    }
  }
});

test('automatic resolution preserves the logical stage and unregisters disposed renderers',()=>{
  const boot:any={adaptive:true,fixed:false,resolution:720,initialHeight:540};
  let cleanup!:()=>void;
  const r={...mock(),addEventListener(type:string,fn:()=>void){if(type==='dispose')cleanup=fn;}};
  installViewport(r,boot);
  assert.equal(r.ratio,1);
  for(const resize of boot.viewportUpdates)resize(414);
  r.setDrawingBufferSize(960,540,1);
  assert.deepEqual([r.width,r.height,r.ratio],[960,540,414/540]);
  cleanup();
  assert.equal(boot.viewportUpdates.size,0);
});

test('composers observe one coherent resize after a backing change across renderers',()=>{
  const boot={adaptive:true,resolution:720,initialHeight:540};
  const a=mock(),b=mock();
  installViewport(a,boot);
  installViewport(b,boot);
  const host=Object.assign(new EventTarget(),{_fire(event:Event){return (this as any).dispatchEvent(event);},devicePixelRatio:1,innerWidth:960,innerHeight:540});
  const targets:number[]=[];
  host.addEventListener('resize',()=>{
    assert.equal(a.ratio,b.ratio);
    assert.equal(host.devicePixelRatio,a.ratio);
    assert.deepEqual([host.innerWidth,host.innerHeight],[960,540]);
    targets.push(Math.round(540*a.ratio));
  });
  for(const h of [540,414,414,270,0,720,900])resizeViewport(boot,h,host);
  resizeViewport({...boot,adaptive:false},540,host);
  assert.deepEqual(targets,[414,270,720]);
});
