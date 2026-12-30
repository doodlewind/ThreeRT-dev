// Desktop clients (ThreeRT for macOS and Windows, macos/README.md) play the same
// pages with a keyboard and a mouse. Pointer positions come from the HUD view,
// which relays the mouse as contacts with pointerType "mouse" (runtime/dom/touch.ts),
// exactly as on Android. The window adds what a view cannot: keys, hovering,
// and relative motion and buttons while the page holds pointer lock.
//
// Events from the shell:
//   {type:"key", code, key, down, repeat, mods}      mods: 1 shift, 2 ctrl, 4 alt, 8 meta
//   {type:"hover", x, y}                             stage coordinates, no button held
//   {type:"motion", dx, dy}                          device deltas while locked
//   {type:"mouse", down, button}                     buttons while locked
//   {type:"wheel", x, y, dx, dy}
//   {type:"pointerLock", active}                     the window grabbed (or released) the cursor
// Messages to the shell: {type:"cursor", grab}. The ray tracing switch is not
// desktop-only: dom.ts answers it for every client (ThreeRT for iPhone too).
import {sessionBoot} from './launch.ts';
import { installPointerLock } from '../../webgpu/entry/pointer-lock.ts';
import { fire } from '../../runtime/js/core/fire.ts';

interface Dom {
  input(e:any):boolean;
  primary():any;
  pick(x:number,y:number):any;
  captures:Map<number,any>;
  clicked(el:any):void;
  keyed(event:any):void;
}

const flags=(mask:number)=>({shiftKey:!!(mask&1),ctrlKey:!!(mask&2),altKey:!!(mask&4),metaKey:!!(mask&8)});

export function installDesktopInput(dom:Dom,post:(message:object)=>void){
  const g=globalThis as any;
  const host:any={
    setCursorGrab(grab:boolean){post({type:'cursor',grab});},
    pointerLockChanged(){},
  };
  const lock=installPointerLock(host,dom.primary,dom.captures);
  const mods={shiftKey:false,ctrlKey:false,altKey:false,metaKey:false};
  const at={clientX:0,clientY:0,screenX:0,screenY:0};
  let buttons=0;
  // (A host that rests between frames has no pointer lock to watch.)
  if(!sessionBoot?.demand)setInterval(()=>lock.check(),250);
  addEventListener('blur',()=>{buttons=0;});

  function point(target:any,type:string,init:Record<string,unknown>){
    const box=target.getBoundingClientRect?.();
    const event:any=type.startsWith('pointer')?new PointerEvent(type,init):type==='wheel'?new WheelEvent(type,init):new MouseEvent(type,init);
    if(box){event.offsetX=(init.clientX as number)-box.left;event.offsetY=(init.clientY as number)-box.top;}
    return fire(target,event);
  }
  function mouse(target:any,type:string,extra:Record<string,unknown>){
    const init={...mods,...at,bubbles:true,cancelable:true,composed:true,view:g,pointerId:1,pointerType:'mouse',isPrimary:true,buttons,...extra};
    const allowed=point(target,type,init);
    if(type.startsWith('pointer')&&allowed)point(target,type.replace('pointer','mouse'),init);
    return allowed;
  }
  const locked=()=>document.pointerLockElement as any;

  return function event(e:any):boolean{
    switch(e.type){
      case 'key':{
        const down=!!e.down;
        if(down&&!e.repeat)lock.activate();
        Object.assign(mods,flags(e.mods|0));
        const target=document.activeElement??document;
        const event=new KeyboardEvent(down?'keydown':'keyup',{...mods,code:String(e.code??''),key:String(e.key??''),
          repeat:!!e.repeat,bubbles:true,cancelable:true,composed:true});
        fire(target,event);
        dom.keyed(event);
        return true;
      }
      case 'pointerLock':
        host.pointerLockChanged(!!e.active);
        return true;
      case 'motion':{
        const target=locked();
        if(target)mouse(target,'pointermove',{button:-1,movementX:Number(e.dx)||0,movementY:Number(e.dy)||0});
        return true;
      }
      case 'mouse':{
        const target=locked();
        if(!target)return true;
        const button=e.button|0,bit=button===0?1:button===1?4:button===2?2:0;
        buttons=e.down?buttons|bit:buttons&~bit;
        mouse(target,e.down?'pointerdown':'pointerup',{button});
        if(!e.down&&point(target,button===0?'click':button===2?'contextmenu':'auxclick',{...mods,...at,bubbles:true,cancelable:true,composed:true,view:g,button,buttons})&&button===0)dom.clicked(target);
        return true;
      }
      case 'hover':{
        // A contact holds the pointer while a button is down (touch.ts). Between
        // presses the page still sees the mouse move, as in a browser.
        Object.assign(at,{clientX:+e.x||0,clientY:+e.y||0,screenX:+e.x||0,screenY:+e.y||0});
        if(locked()||buttons)return true;
        const target=dom.pick(at.clientX,at.clientY)??dom.primary()??document.body;
        mouse(target,'pointermove',{button:-1,movementX:+e.mx||0,movementY:+e.my||0});
        return true;
      }
      case 'wheel':{
        const target=locked()??dom.pick(+e.x||0,+e.y||0)??dom.primary()??document.body;
        point(target,'wheel',{...mods,...at,bubbles:true,cancelable:true,composed:true,view:g,deltaX:+e.dx||0,deltaY:+e.dy||0,deltaMode:0});
        return true;
      }
      case 'touch':
        // Mouse presses arrive from the HUD view as contacts.
        if(e.phase==='down'){lock.activate();buttons=1;}
        else if(e.phase==='up'||e.phase==='cancel')buttons=0;
        Object.assign(at,{clientX:+e.x||0,clientY:+e.y||0,screenX:+e.x||0,screenY:+e.y||0});
        if(locked())return true;
        return false;
    }
    return false;
  };
}
