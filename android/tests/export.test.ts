import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';

function canvas(c2d:Record<string,unknown>) {
  const bundle=(path:string)=>buildSync({
    entryPoints:[fileURLToPath(new URL(path,import.meta.url))],
    platform:'browser',format:'iife',globalName:'api',bundle:true,write:false
  }).outputFiles[0].text;
  const {Event,UIEvent,EventTarget}=runInNewContext(bundle('../../runtime/js/core/events.ts')+'\napi;',
    {__native:{sys:{now:()=>performance.now()}}});
  const events=new EventTarget();
  const guest:any={Event,UIEvent,EventTarget,Blob,performance,atob,btoa,navigator:{},location:{href:'https://example.test/'},
    innerWidth:960,innerHeight:540,addEventListener:events.addEventListener.bind(events),
    dispatchEvent:events.dispatchEvent.bind(events),_fire:events._fire.bind(events),__androidPost:()=>{},
    fetch:(url:string)=>{assert.match(url,/^data:image\//);return fetch(url);},
    __native:{c2d:{_writeFile:true,create:()=>71,release:()=>{},...c2d}}};
  runInNewContext(bundle('../../runtime/js/canvas2d.ts'),guest);
  guest.api.installCanvas2D();
  guest.__androidSurfaces=guest.__c2dSurfaces;
  runInNewContext(bundle('../runtime/dom.ts'),guest);
  const {doc}=guest.api.installDocument('<html><head></head><body></body></html>');
  const canvas=doc.createElement('canvas');
  canvas.width=16;
  canvas.height=12;
  return canvas;
}

test('toBlob flushes before scheduling a snapshot and forwards bytes and actual encoding',async()=>{
  const calls:string[]=[];
  const c=canvas({
    fillRect:()=>calls.push('paint'),
    encodeBlob:(id:number,type:string,q:number,done:(a:Uint8Array,b:string)=>void)=>{
      calls.push('snapshot');
      assert.deepEqual([id,type,q],[71,'image/unsupported',0.75]);
      queueMicrotask(()=>done(new Uint8Array([0,3,255]),'image/png'));
      return true;
    },
    toDataURL:()=>assert.fail('unexpected sync encoding')
  });
  const ctx=c.getContext('2d');
  ctx.fillRect(0,0,4,2);
  const result=new Promise<Blob>(resolve=>c.toBlob((b:Blob)=>{calls.push('callback');resolve(b);},'image/unsupported',.75));
  assert.deepEqual(calls,['paint','snapshot']);
  const b=await result;
  assert.deepEqual(calls,['paint','snapshot','callback']);
  assert.equal(b.type,'image/png');
  assert.deepEqual([...new Uint8Array(await b.arrayBuffer())],[0,3,255]);
});

test('an unavailable or busy encoder falls back once, with a single MIME coercion',async()=>{
  for(const available of [false,true]){
    let calls=0,conversions=0;
    const c=canvas({
      ...(available?{encodeBlob:()=>false}:{}),
      toDataURL:(id:number,t:string,q:number)=>{
        assert.equal(id,71);
        assert.equal(t,'image/jpeg');
        assert.ok(Number.isNaN(q));
        calls++;
        return 'data:image/jpeg;base64,AAH/';
      }
    });
    c.getContext('2d');
    const b=await new Promise<Blob>(resolve=>c.toBlob(resolve,{toString(){conversions++;return 'image/jpeg';}}));
    assert.deepEqual([b.type,b.size,calls,conversions],['image/jpeg',3,1,1]);
  }
});

test('a failed background encode reports null and non-2D canvases use ordinary export',async()=>{
  let queued=0;
  const c=canvas({
    encodeBlob:(_:number,t:string,q:number,done:(bytes:undefined,mime:string)=>void)=>{
      queued++;
      assert.equal(t,'image/png');
      assert.ok(Number.isNaN(q));
      queueMicrotask(()=>done(undefined,t));
      return true;
    },
    blankDataURL:()=> 'data:image/png;base64,AAH/'
  });
  const blank=await new Promise<Blob>(resolve=>c.toBlob(resolve));
  assert.equal(blank.size,3);
  assert.equal(queued,0);
  c.getContext('2d');
  assert.throws(()=>c.toBlob(null),/callback/);
  assert.equal(queued,0);
  const b=await new Promise<Blob|null>(resolve=>c.toBlob(resolve));
  assert.equal(b,null);
  assert.equal(queued,1);
});
