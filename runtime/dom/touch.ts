// Translate the two platform input sources (SurfaceView and inert CSS HUD)
// into a single set of DOM pointer, touch and compatibility mouse events.
import { fire } from '../js/core/fire.ts';

export type Contact = {
  phase:'down'|'move'|'up'|'cancel'; x:number; y:number;
  id?:number; target?:number; mx?:number; my?:number;
  pointerType?:string; pressure?:number;
};
type Point={target:any;identifier:number;clientX:number;clientY:number;force:number};
type Finger={touch:Point; primary:boolean; mouse:boolean; startX:number; startY:number; dragged:boolean};

function list(points:Point[]) {
  return Object.assign(points,{item:(i:number)=>points[i]??null});
}

export function installTouch(host:any, hit:(e:Contact)=>any, captures:Map<number,any>, clicked:(el:any)=>void){
  const fingers=new Map<number,Finger>();
  const TouchPoint=class {
    constructor(data:Point){Object.assign(this,data);}
  };
  const TouchEvent=class extends host.UIEvent {
    constructor(type:string,init:any={}){
      super(type,init);
      Object.assign(this,{touches:list([]),targetTouches:list([]),changedTouches:list([]),
        ctrlKey:false,shiftKey:false,altKey:false,metaKey:false}, {
        touches:init.touches??list([]),targetTouches:init.targetTouches??list([]),
        changedTouches:init.changedTouches??list([])
      });
    }
  };
  host.Touch=TouchPoint;
  host.TouchEvent=TouchEvent;
  function send(e:Contact){
    const {x,y,phase}=e;
    // Mouse input from the virtual gamepad cursor uses pointerId 1.
    const id=(e.id??0)+2;
    const down=phase==='down',end=phase==='up'||phase==='cancel';
    const old=fingers.get(id);
    if(!old&&!down)return;
    const target=old?.touch.target??hit(e);
    if(!target)return;
    const finger=old??{primary:fingers.size===0,mouse:true,startX:x,startY:y,dragged:false} as Finger;
    const p={
      clientX:x,clientY:y,screenX:x,screenY:y,pointerId:id,pointerType:e.pointerType||'touch',
      isPrimary:finger.primary,button:phase==='move'?-1:0,buttons:end?0:1,
      movementX:old?x-old.touch.clientX:0,movementY:old?y-old.touch.clientY:0,
      pressure:end?0:e.pressure??.5,bubbles:true,cancelable:true,composed:true,view:host
    };
    const contact=Object.assign(new TouchPoint({target,identifier:id,clientX:x,clientY:y,force:p.pressure}),
      {target,identifier:id,clientX:x,clientY:y,force:p.pressure,pageX:x,pageY:y,screenX:x,screenY:y,radiusX:1,radiusY:1,rotationAngle:0});
    finger.touch=contact;
    if(Math.hypot(x-finger.startX,y-finger.startY)>10)finger.dragged=true;
    if(end)fingers.delete(id);else fingers.set(id,finger);
    const current=captures.get(id)??target;
    const b=current.getBoundingClientRect?.();
    const dispatch=(ev:any)=>{
      if(b){ev.offsetX=x-b.left;ev.offsetY=y-b.top;}
      return fire(current,ev);
    };
    if(!dispatch(new host.PointerEvent('pointer'+phase,p))&&down)finger.mouse=false;
    const all=Array.from(fingers.values(),f=>f.touch);
    const name=down?'start':phase==='up'?'end':phase;
    const touch=new TouchEvent('touch'+name,{
      bubbles:true,cancelable:true,composed:true,view:host,touches:list(all),changedTouches:list([contact]),
      targetTouches:list(all.filter(pt=>pt.target===target))
    });
    if(!fire(target,touch))finger.mouse=false;
    if(finger.primary&&finger.mouse&&phase!=='cancel'){
      dispatch(new host.MouseEvent('mouse'+phase,{...p,button:0}));
      if(phase==='up'&&!finger.dragged&&!current.disabled&&dispatch(new host.MouseEvent('click',p)))clicked(current);
    }
    if(end){
      const owner=captures.get(id);
      if(owner){
        captures.delete(id);
        fire(owner,new host.PointerEvent('lostpointercapture',{...p,cancelable:false}));
      }
    }
  }
  function cancel(){
    for(const [id,{touch}] of fingers)send({phase:'cancel',id:id-2,x:touch.clientX,y:touch.clientY});
    captures.clear();
  }
  return {send,cancel};
}
