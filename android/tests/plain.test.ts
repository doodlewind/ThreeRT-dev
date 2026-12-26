import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three/webgpu';
import {plainMaterials} from '../runtime/plain.ts';

/** A renderer that notes with which material the one object of its scene is drawn, or compiled ahead. */
function stage(){
  const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(),paint=new THREE.MeshStandardMaterial();
  const drawn:string[]=[],compiled:string[]=[],depths:number[]=[];
  let done=()=>{};
  const kind=(m:any)=>m===paint?'own':'plain';
  const renderer:any={
    _compilationPromises:null,contextNode:null,_callDepth:-1,
    getRenderTarget:()=>null,setRenderTarget(){},getMRT:()=>null,setMRT(){},
    renderObject(_object:any,_scene:any,_camera:any,_geometry:any,material:any){(this._compilationPromises?compiled:drawn).push(kind(material));},
    render(s:any,c:any){this.renderObject({},s,c,null,paint);},
    compileAsync(s:any,c:any){
      this._compilationPromises=[];
      depths.push(this._callDepth);
      this.renderObject({},s,c,null,paint);
      this._compilationPromises=null;
      return new Promise<void>(resolve=>{done=resolve;});
    },
  };
  const set=plainMaterials(renderer);
  return {set,compiled,depths,renderer,draw(){renderer.render(scene,camera);return drawn.at(-1);},async built(){done();await new Promise(resolve=>setTimeout(resolve));}};
}
const turn=()=>new Promise(resolve=>setTimeout(resolve));

test('plain materials take over when they are built, and the own ones come back at once',async()=>{
  const s=stage();
  assert.equal(s.draw(),'own');
  s.set(true);
  await turn();
  assert.deepEqual([s.compiled,s.draw()],[['plain'],'own']);
  await s.built();
  assert.equal(s.draw(),'plain');
  s.set(false);
  assert.deepEqual([s.compiled,s.draw()],[['plain'],'own']);
});

test('a game that began with plain materials builds its own ones beside the frames',async()=>{
  const s=stage();
  s.set(true);
  assert.equal(s.draw(),'plain');
  s.set(false);
  await turn();
  assert.deepEqual([s.compiled,s.draw()],[['own'],'plain']);
  await s.built();
  assert.equal(s.draw(),'own');
});

test('a change of mind while they are built changes nothing on the screen',async()=>{
  const s=stage();
  s.draw();
  s.set(true);
  await turn();
  s.set(false);
  await s.built();
  assert.equal(s.draw(),'own');
  s.set(true);
  assert.deepEqual([s.compiled,s.draw()],[['plain'],'plain']);
});

test('they are compiled as deep in other renders as the scene is drawn',async()=>{
  const s=stage();
  s.renderer._callDepth=0; // In the pass of a RenderPipeline.
  s.draw();
  s.renderer._callDepth=-1;
  s.set(true);
  await turn();
  assert.deepEqual([s.depths,s.renderer._callDepth],[[0],-1]);
});
