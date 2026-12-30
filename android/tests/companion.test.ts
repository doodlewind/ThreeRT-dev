import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DOMParser} from 'linkedom';
import {installCompanion,keyOf} from '../runtime/companion.ts';

// The guest half of the game menu, against a linkedom page and a stand-in
// for dom.ts's bridge (hit testing and pointer capture).
const g=globalThis as any;
const nativeEvent=g.Event;
const html=`<html><body>
  <canvas id="stage"></canvas>
  <div id="hud"><button id="play">Play</button></div></body></html>`;

// Linkedom dispatches its own Event class; on a device dom.ts routes every
// node through the runtime's EventTarget instead. Its fields are getters.
const sample:any=new DOMParser().parseFromString('<html></html>','text/html');
const DomEvent:any=sample.defaultView.Event;
let nodes=sample;
while(!Object.hasOwn(nodes,'dispatchEvent'))nodes=Object.getPrototypeOf(nodes);
nodes._fire=nodes.dispatchEvent;
const own=(e:any,init:any)=>{for(const k in init)if(!(k in DomEvent.prototype))e[k]=init[k];};
class Mouse extends DomEvent {
  constructor(type:string,init:any={}){super(type,init);own(this,{button:0,buttons:0,clientX:0,clientY:0,...init});}
}

function page(game:object={slug:'test'}){
  const doc:any=new DOMParser().parseFromString(html,'text/html');
  const posts:any[]=[],acted:string[]=[];
  Object.assign(g,{
    document:doc,innerWidth:960,innerHeight:540,
    MouseEvent:Mouse,PointerEvent:Mouse,WheelEvent:Mouse,
    Event:DomEvent,
    KeyboardEvent:class extends DomEvent{constructor(t:string,i:any={}){super(t,i);own(this,i);}},
    __boot:{companion:true,game},
    __androidPost:(s:string)=>posts.push(JSON.parse(s)),
    __domBridge:{
      captures:new Map(),
      pick:(x:number,y:number)=>x>=100&&x<180&&y>=200&&y<240?doc.getElementById('play'):doc.getElementById('stage'),
      clicked:(el:any)=>acted.push(el.id),
      keyed:(e:any)=>acted.push(e.type+':'+e.key),
    },
  });
  doc.exitPointerLock=()=>{doc.pointerLockElement=null;doc.dispatchEvent(new DomEvent('pointerlockchange'));};
  const dispose=installCompanion();
  return {doc,posts,acted,dispose:()=>{dispose?.();g.Event=nativeEvent;}};
}

test('the touchpad clicks what is under the pointer and drags without clicking',()=>{
  const {doc,acted,dispose}=page();
  const play:string[]=[],stage:string[]=[];
  for(const t of ['pointerdown','pointerup','click','pointermove','mousemove'])doc.getElementById('play').addEventListener(t,()=>play.push(t));
  for(const t of ['pointerdown','click','contextmenu','wheel'])doc.getElementById('stage').addEventListener(t,(e:any)=>stage.push(t+(e.deltaY?':'+e.deltaY:'')));
  g.__companion({op:'pointer',phase:'move',x:120,y:210,dx:3,dy:1,buttons:0});
  g.__companion({op:'pointer',phase:'down',x:120,y:210,button:0,buttons:1});
  g.__companion({op:'pointer',phase:'up',x:120,y:210,button:0,buttons:0});
  assert.deepEqual(play,['pointermove','mousemove','pointerdown','pointerup','click']);
  g.__companion({op:'pointer',phase:'down',x:500,y:300,button:0,buttons:1});
  g.__companion({op:'pointer',phase:'move',x:560,y:300,dx:60,dy:0,buttons:1});
  g.__companion({op:'pointer',phase:'up',x:560,y:300,button:0,buttons:0});
  g.__companion({op:'pointer',phase:'down',x:500,y:300,button:2,buttons:2});
  g.__companion({op:'pointer',phase:'up',x:500,y:300,button:2,buttons:0});
  g.__companion({op:'wheel',x:500,y:300,dx:0,dy:-40});
  assert.deepEqual(stage,['pointerdown','pointerdown','contextmenu','wheel:-40']);
  doc.getElementById('play').addEventListener('click',(e:any)=>e.preventDefault());
  for(const phase of ['down','up'])g.__companion({op:'pointer',phase,x:120,y:210,button:0,buttons:0});
  assert.deepEqual(acted,['play'],'a click that is not prevented does what it does');
  dispose();
});

test('keycaps send key events with modifiers, and Escape releases pointer lock',()=>{
  const {doc,acted,dispose}=page();
  const keys:string[]=[];
  doc.addEventListener('keydown',(e:any)=>keys.push(`${e.key}/${e.code}${e.shiftKey?'+shift':''}`));
  g.__companion({op:'key',code:'ShiftLeft',down:true});
  g.__companion({op:'key',code:'KeyE',down:true});
  g.__companion({op:'key',code:'KeyE',down:true});
  g.__companion({op:'key',code:'KeyE',down:false});
  g.__companion({op:'key',code:'ShiftLeft',down:false});
  assert.deepEqual(keys,['Shift/ShiftLeft+shift','E/KeyE+shift']);
  assert.deepEqual(acted,['keydown:Shift','keydown:E','keyup:E','keyup:Shift']);
  doc.pointerLockElement=doc.getElementById('stage');
  doc.dispatchEvent(new DomEvent('pointerlockchange'));
  g.__companion({op:'key',code:'Escape',down:true});
  assert.equal(doc.pointerLockElement,null);
  dispose();
});

test('pointer lock changes are reported to the menu once each',()=>{
  const {doc,posts,dispose}=page();
  doc.pointerLockElement=doc.getElementById('stage');
  doc.dispatchEvent(new DomEvent('pointerlockchange'));
  doc.dispatchEvent(new DomEvent('pointerlockchange'));
  doc.exitPointerLock();
  assert.deepEqual(posts.filter(p=>'pointerLock' in p).map(p=>p.pointerLock),[true,false]);
  dispose();
});

test('keys type what a US keyboard types, with and without Shift',()=>{
  assert.deepEqual(['KeyQ','Digit1','Minus','Quote','Backslash','Space','Enter','F5'].map(c=>keyOf(c)),['q','1','-',"'",'\\',' ','Enter','F5']);
  assert.deepEqual(['KeyQ','Digit1','Digit0','Slash','Backquote'].map(c=>keyOf(c,true)),['Q','!',')','?','~']);
});

// A local or packaged project and the built-in sample have a document that only
// makes canvases (runtime/js): no body, no querySelector, no hit testing.
test('without a DOM the touchpad and keys reach the window and never throw',()=>{
  const target=new EventTarget();
  const minimal=Object.assign(target,{createElement:(tag:string)=>{if(tag!=='canvas')throw Error('no DOM');return {};}});
  const seen:string[]=[];
  const win=new EventTarget();
  const saved={_fire:g._fire,addEventListener:g.addEventListener};
  Object.assign(g,{
    document:minimal,innerWidth:960,innerHeight:540,
    MouseEvent:Event,PointerEvent:Event,WheelEvent:Event,KeyboardEvent:class extends Event{constructor(t:string,i:any={}){super(t,i);Object.assign(this,{key:i.key,code:i.code});}},
    __boot:{companion:true,game:{slug:'showcase'}},
    __androidPost:()=>{},
    __domBridge:undefined,
    _fire:(e:Event)=>win.dispatchEvent(e),
  });
  for(const t of ['pointermove','pointerdown','pointerup','click','wheel','keydown','keyup'])
    win.addEventListener(t,(e:any)=>seen.push(e.type+(e.key?':'+e.key:'')));
  const dispose=installCompanion();
  g.__companion({op:'pointer',phase:'move',x:300,y:200,dx:2,dy:0,buttons:0});
  g.__companion({op:'pointer',phase:'down',x:300,y:200,button:0,buttons:1});
  g.__companion({op:'pointer',phase:'up',x:300,y:200,button:0,buttons:0});
  g.__companion({op:'wheel',x:300,y:200,dx:0,dy:10});
  g.__companion({op:'key',code:'KeyW',down:true});
  g.__companion({op:'key',code:'KeyW',down:false});
  assert.deepEqual(seen,['pointermove','pointerdown','pointerup','click','wheel','keydown:w','keyup:w']);
  dispose?.();
  Object.assign(g,saved);
});

test('the named action deck uses manifest indices, releases on blur and ignores unknown keys',()=>{
  const {dispose}=page({companion:{deck:[{label:'Map',action:'KeyM'}]}});
  const received:any[]=[];
  delete g.__boot;
  g.__pad=(event:unknown)=>received.push(event);
  try{
    for(const index of [-1,1,0,0,'0'])g.__companion({op:'deck',index,down:true});
    g.__companionRelease();
    assert.deepEqual(received,[
      {type:'deck',index:0,down:true},
      {type:'deck',index:0,down:false},
    ]);
  }finally{delete g.__pad;dispose();}
});
