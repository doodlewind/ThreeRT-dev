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
