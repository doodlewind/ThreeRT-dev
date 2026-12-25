import {installHUD} from '../../runtime/dom/hud.ts';

const send=(msg:object)=>console.log('TRT:'+JSON.stringify(msg));
// The page's size in its own pixels. A host whose pages have other sizes says so before this script, and when it changes.
const stage=Object.assign({width:960,height:540},(globalThis as any).__stage);
(globalThis as any).applyStage=(width:number,height:number)=>{Object.assign(stage,{width,height});};
installHUD(send,stage);
// A document listener sees the shadow host as event.target. Use the
// original hit path so an icon inside a button and native fields still work.
const field=(e:Event)=>e.composedPath().some(n=>n instanceof Element&&n.matches('input,select,textarea,label,option'));
for(const phase of ['down','move','up','cancel']) {
  document.addEventListener('pointer'+phase,(event)=>{
    const e=event as PointerEvent;
    const node=e.composedPath().find((n):n is Element=>n instanceof Element&&n.hasAttribute('data-trt-id'));
    if(!field(e))e.preventDefault();
    send({type:'touch',phase,pointerType:e.pointerType,pressure:e.pressure,target:Number(node?.getAttribute('data-trt-id')??0),
      id:e.pointerId,x:e.clientX*stage.width/innerWidth,y:e.clientY*stage.height/innerHeight,
      mx:e.movementX*stage.width/innerWidth,my:e.movementY*stage.height/innerHeight});
  },{passive:false,capture:true});
}
document.addEventListener('click',e=>{
  if(!field(e))e.preventDefault();
},true);
