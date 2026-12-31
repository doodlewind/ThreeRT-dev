import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {buildSync} from 'esbuild';

// Run the DOM bridge and Canvas2D against the same factory table as a game.
// Use a separate realm so installing the native hooks cannot affect other tests.
const bundle=buildSync({
  stdin:{contents:[
    "export {installDocument} from './runtime/dom/document.ts';",
    "export {installCanvas2D} from './runtime/js/canvas2d.ts';",
    "export {surfaces} from './runtime/js/shared/surfaces.ts';",
    "export * from './runtime/js/core/events.ts';",
  ].join('\n'),resolveDir:fileURLToPath(new URL('../../',import.meta.url))},
  platform:'browser',bundle:true,format:'iife',write:false,globalName:'api',
}).outputFiles[0].text;

function fixture(){
  const calls:unknown[][]=[];
  const draw=(name:string)=>(...args:unknown[])=>{calls.push([name,...args]);return 42;};
  const host:any={__native:{sys:{now:()=>performance.now()},c2d:{
    create:draw('create'),setTransform:draw('matrix'),reset:draw('reset'),resize:draw('resize'),
  }},atob,btoa,performance,innerWidth:960,innerHeight:540,addEventListener:()=>{},dispatchEvent:()=>true,_fire:()=>true,navigator:{},location:{href:'https://example.test/'}};
  runInNewContext(bundle+';Object.assign(globalThis,api);',host);
  host.installCanvas2D();
  const markup='<html><body><canvas width="480" height="548" id="dial"></canvas></body></html>';
  const {doc}=host.installDocument(markup,{post:()=>{},surfaces:host.surfaces,hudCanvases:['dial']});
  return {calls,dial:doc.querySelector('canvas')};
}

test('a display-only instrument keeps logical coordinates and scales its native bitmap once',()=>{
  const {dial,calls}=fixture();
  const ctx=dial.getContext('2d');
  assert.deepEqual(calls.shift(),['create',240,274]);
  assert.deepEqual(calls.shift(),['matrix',42,.5,0,0,.5,0,0]);
  assert.equal(ctx.canvas,dial);
  assert.deepEqual([dial.width,dial.height],[480,548]);
  ctx.setTransform(2,0,0,2,10,20);
  assert.deepEqual(calls.shift(),['matrix',42,1,0,0,1,5,10]);
  const m=ctx.getTransform();
  assert.deepEqual([m.a,m.d,m.e,m.f],[2,2,10,20]);
  ctx.reset();
  assert.deepEqual(calls.pop(),['matrix',42,.5,0,0,.5,0,0]);
  dial.width=400;
  ctx.resetTransform();
  assert.deepEqual(calls.pop(),['matrix',42,1,0,0,1,0,0]);
  assert.deepEqual(calls.pop(),['resize',42,400,548]);
});

test('ordinary, detached, odd, small and readback canvases use a full-size bitmap',()=>{
  for (const shape of ['ordinary','detached','odd','small','readback']) {
    const {dial,calls}=fixture();
    if(shape==='ordinary')dial.id='editor';
    if(shape==='detached')dial.remove();
    if(shape==='odd')dial.width=481;
    if(shape==='small'){dial.width=120;dial.height=120;}
    dial.getContext('2d',{willReadFrequently:shape==='readback'});
    assert.deepEqual(calls,[['create',dial.width,dial.height]],shape);
  }
});

test('a canvas is encoded when something was drawn on it, and at once where the view has none of it',async()=>{
  // (Each drawing gives the bitmap another version, and its picture is what it was filled with.)
  const versions=new Map<number,number>(),shown=new Map<number,string>();
  let ids=0,encoded=0,style='';
  const drawn=(id:number,what=style)=>{versions.set(id,(versions.get(id)??0)+1);shown.set(id,what);};
  const c2d:any={
    create(){drawn(++ids,'blank');return ids;},resize:(id:number)=>drawn(id,'blank'),fillRect:(id:number)=>drawn(id),fill:(id:number)=>drawn(id),
    setFillColor(_:number,...color:number[]){style=color.join();},version:(id:number)=>versions.get(id)??0,toDataURL(id:number){encoded++;return shown.get(id);},
  };
  const host:any={__native:{sys:{now:()=>performance.now()},c2d:new Proxy(c2d,{get:(natives,name)=>natives[name]??(()=>1)})},atob,btoa,performance,innerWidth:960,innerHeight:540,addEventListener:()=>{},dispatchEvent:()=>true,_fire:()=>true,navigator:{},location:{href:'https://example.test/'}};
  runInNewContext(bundle+';Object.assign(globalThis,api);',host);
  host.installCanvas2D();
  const messages:any[]=[],{doc,flush,input}=host.installDocument('<html><body><p>1</p><canvas id="map" width="20" height="20"></canvas></body></html>',{post:(message:any)=>messages.push(message),surfaces:host.surfaces});
  let time=0;
  /** What the view is told in a second of the page. */
  const second=async(each=()=>{})=>{
    messages.length=encoded=0;
    for(let i=0;i<10;i++){each();await Promise.resolve();flush(time+=100);}
    return messages.flatMap(message=>message.images.map(([,data]:any)=>data));
  };
  const map=doc.getElementById('map'),ctx=map.getContext('2d');
  const fill=(color:string)=>{ctx.fillStyle=color;ctx.fillRect(0,0,20,20);};
  fill('#ff0000');
  const [red]=await second();
  assert.ok(red);
  assert.deepEqual([await second(),encoded],[[],0],'nothing is encoded while nothing is drawn');
  // However much the page changes beside it.
  assert.deepEqual([await second(()=>{doc.querySelector('p').innerHTML=`<b>${time}</b>`;}),encoded,messages.length],[[],0,10]);
  assert.deepEqual(await second(()=>fill('#ff0000')),[],'the same picture again is not sent');
  assert.ok(encoded>0&&encoded<8,`${encoded} in a second`);
  fill('#00ff00');
  const [green]=await second();
  assert.notEqual(green,red);
  // One that comes is there with its element, and one that is another size is drawn again.
  const other=doc.createElement('canvas');
  other.getContext('2d').fillRect(0,0,1,1);
  doc.body.append(other);
  await second();
  assert.equal(messages[0].images.length,1);
  assert.ok(messages[0].patches.some((patch:any)=>patch.children));
  map.width=30;
  fill('#00ff00');
  await second();
  assert.equal(JSON.stringify([messages[0].images,messages[0].patches[0].attrs]),JSON.stringify([[[map.__trtKey,green]],{width:'30'}]));
  // A context that comes later, and a view that is new.
  const late=doc.createElement('canvas');
  doc.body.append(late);
  await second();
  late.getContext('2d').fillRect(0,0,1,1);
  assert.equal((await second()).length,1);
  messages.length=0;
  input({type:'hud-ready'});
  assert.equal(messages[0].images.length,3);
});
