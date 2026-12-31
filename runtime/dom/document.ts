// DOM surface for the JS realm. Three.js still owns its scene and materials.
// HTML writes are mirrored as presentation data. GPU commands never cross a WebView.
/// <reference path="./css-tree.d.ts" />
import { OverlayChanges, SHEETS, rootAttributes } from './changes.ts';
import { CanvasPreviews, widgetPixels, widgetSourcePixels, installHudBlobs } from './previews.ts';
import { installTouch } from './touch.ts';
import { pick, PRESS_EVENTS } from './hit.ts';
import { svgPathProperties } from 'svg-path-properties';
import { DOMParser, NodeFilter } from 'linkedom';
import { aliases, pseudos } from 'css-select';
import { textBox, canvasMeasure, approximate } from './text-box.ts';
import { installOptions } from './options.ts';
import { installFullscreen } from './fullscreen.ts';
import { elementClasses } from './elements.ts';
import { installReflection } from './reflect.ts';
import { installControls } from './controls.ts';
import { installActions, within } from './actions.ts';
import { installSheets } from './sheets.ts';
import { DOMRect, DOMRectReadOnly, installLayout, rect, simple, type View } from './layout.ts';
import { installAnimations } from './animations.ts';
import { installMedia } from './media.ts';
import { ident } from 'css-tree/utils';
import { windowCanvasElement } from './window-canvas.ts';
import { fire } from '../js/core/fire.ts';
const g=globalThis as any;
const set=(o:any,k:string,d:{get?:(this:any)=>any;set?:(this:any,value:any)=>void;value?:any})=>Object.defineProperty(o,k,{configurable:true,...d});

// DOMStringMap uses ASCII capitals only. A CSS hyphenator splits digits
// (data-i18n) and runs of capitals, and misses attributes added after access.
function installDataset(proto:object) {
  const maps=new WeakMap<Element, DOMStringMap>();
  const attr=(key:string)=>'data-'+key.replace(/[A-Z]/g,c=>'-'+c.toLowerCase());
  const prop=(name:string)=>name.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase());
  set(proto,'dataset',{get(this:Element) {
    const previous=maps.get(this);
    if(previous)return previous;
    const el=this;
    const map:DOMStringMap=new Proxy(Object.create(null),{
      get(_,key){return typeof key==='string'?el.getAttribute(attr(key))??undefined:undefined;},
      has(_,key){return typeof key==='string'&&el.hasAttribute(attr(key));},
      set(_,key,value){
        if(typeof key!=='string')return false;
        if(/-[a-z]/.test(key))throw new SyntaxError('Invalid dataset property');
        el.setAttribute(attr(key),String(value));
        return true;
      },
      deleteProperty(_,key){
        if(typeof key==='string')el.removeAttribute(attr(key));
        return true;
      },
      ownKeys(){return el.getAttributeNames().filter(k=>k.startsWith('data-')).map(prop);},
      getOwnPropertyDescriptor(_,key){
        if(typeof key!=='string')return;
        const value=el.getAttribute(attr(key));
        if(value!==null)return {value,writable:true,enumerable:true,configurable:true};
      }
    });
    maps.set(el,map);
    return map;
  }});
}

const flatTag=/^(?:div|p|li|span|section|aside|button|label|h[1-6])$/,inlineTag=/^(?:span|b|strong|i|em|small|sub|sup|code|mark|s|u)$/;
/** Whether there is only text in it, some of it in plain inline elements. */
const isInlineText=(el:Element)=>flatTag.test(el.localName)&&!!el.firstElementChild&&el.childNodes.length<=16&&
  Array.from(el.children).every(item=>inlineTag.test(item.localName)&&!item.firstElementChild&&Array.from(item.attributes).every(a=>a.name==='class'));
// Reuse the result of parsing repeated, inert inline text. Keep detached
// copies: the guest may mutate a node after retaining a reference to it.
function cacheInlineText(doc:Document,element:any){
  const descriptor=Object.getOwnPropertyDescriptor(element,'innerHTML');
  if(!descriptor?.configurable||!descriptor.set)return;
  const parse=descriptor.set,replace=element.replaceChildren;
  const previous=new WeakMap<Element,{source:string,nodes:Node[]}>();
  Object.defineProperty(element,'innerHTML',{...descriptor,set(this:Element,value:string){
    if(this.ownerDocument!==doc||this.replaceChildren!==replace||
        typeof value!=='string'||value.length>512)return parse.call(this,value);
    const entry=previous.get(this);
    if(entry?.source===value){
      this.replaceChildren(...entry.nodes.map(node=>node.cloneNode(true)));
      return;
    }
    parse.call(this,value);
    if(isInlineText(this))previous.set(this,{source:value,nodes:Array.from(this.childNodes,n=>n.cloneNode(true))});
  }});
}

interface DocumentHost {
  surfaces: typeof import('../js/shared/surfaces.ts').surfaces;
  post(message:object):void;
  optimize?:boolean;
  // The desktop renderer explicitly adopts a canvas. Other WebGPU canvases
  // remain offscreen even when created before the renderer.
  desktop?:boolean;
  pointer?:'coarse'|'fine';
  hudCanvases?:string[];
  // The text of a file in the package, where the host can read one at once.
  read?(url:URL):string|undefined;
  // The view of the page, where a script can wait for what it says.
  view?:View;
}
// The grammar of CSS takes a while to set up, and few pages ask for it.
declare const require:(module:'./css-supports.ts')=>typeof import('./css-supports.ts');

export function installDocument(html:string, {surfaces,post,optimize,desktop,pointer,hudCanvases,read,view}:DocumentHost) {
  if(!g.requestIdleCallback) {
    let lastRafAt=0;
    const origRaf=g.requestAnimationFrame;
    if(typeof origRaf==='function'){
      g.requestAnimationFrame=function(cb:FrameRequestCallback){
        return origRaf.call(g,(t:number)=>{lastRafAt=performance.now();return cb(t);});
      };
    }
    let nextIdleId=1;
    const idleTimers=new Map<number,any>();
    g.requestIdleCallback=function(cb:(deadline:{didTimeout:boolean;timeRemaining:()=>number})=>void,opts?:{timeout?:number}){
      const id=nextIdleId++;
      const created=performance.now();
      const maxWait=typeof opts?.timeout==='number'&&opts.timeout>0?opts.timeout:2500;
      const poll=()=>{
        const now=performance.now();
        const sinceRaf=now-lastRafAt;
        const timedOut=now-created>=maxWait;
        if(sinceRaf<48&&!timedOut){
          idleTimers.set(id,setTimeout(poll,Math.min(120,Math.max(32,maxWait-(now-created)))));
          return;
        }
        idleTimers.delete(id);
        const budget=timedOut&&sinceRaf<48?2:Math.min(16,Math.max(4,sinceRaf-16));
        const start=now;
        cb({didTimeout:timedOut,timeRemaining:()=>Math.max(0,budget-(performance.now()-start))});
      };
      idleTimers.set(id,setTimeout(poll,32));
      return id;
    };
    g.cancelIdleCallback=function(id:number){
      const t=idleTimers.get(id);
      if(t!==undefined){clearTimeout(t);idleTimers.delete(id);}
    };
  }
  const classes=elementClasses();
  const doc:any=new DOMParser().parseFromString(html,'text/html');
  const parsed=doc.defaultView;
  for(const [name,made] of classes)g[name]=made;
  for(const name of ['Element','Node','SVGElement','MutationObserver','DOMParser','Document','DocumentFragment','CharacterData','Text','Comment','XMLSerializer'])
    if(parsed[name]){
      g[name]=parsed[name];
      set(parsed[name].prototype.constructor,'name',{value:name});
    }
  Object.assign(g,{NodeFilter,DOMRect,DOMRectReadOnly});
  // SVG artwork remains in the overlay. Games place labels and checkpoints
  // along the same paths in their JS realm, often many times for one curve.
  const curves=new WeakMap<Element,{d:string;path:InstanceType<typeof svgPathProperties>}>();
  const curve=(el:Element)=>{
    const d=el.getAttribute('d')||'M0 0';
    let entry=curves.get(el);
    if(entry?.d!==d)curves.set(el,entry={d,path:new svgPathProperties(d)});
    return entry.path;
  };
  const svg=g.SVGElement?.prototype;
  if(svg&&!svg.getTotalLength){
    svg.getTotalLength=function(){return curve(this).getTotalLength();};
    svg.getPointAtLength=function(distance:number){return curve(this).getPointAtLength(distance);};
  }
  set(doc,'referrer',{value:g.document?.referrer??''});
  g.document=doc;
  set(doc,'defaultView',{value:g});
  set(doc,'baseURI',{get:()=>g.location.href});
  set(doc,'URL',{get:()=>g.location.href});
  set(doc,'location',{value:g.location});
  const fonts=surfaces.fonts;
  Object.assign(doc,{readyState:'interactive',hasFocus:()=>true,fonts});
  // The host says when the window cannot be seen (windowEvent, runtime/js/core/window.ts).
  set(doc,'hidden',{get:()=>!!doc._hidden});
  set(doc,'visibilityState',{get:()=>doc._hidden?'hidden':'visible'});
  g.visualViewport=Object.assign(new EventTarget(),{width:innerWidth,height:innerHeight,scale:1,offsetLeft:0,offsetTop:0});
  // What little can be said without a view.
  const inline=(el:any)=>new Proxy(el.style,{get(s,key){if(key==="getPropertyValue")return (k:string)=>s.getPropertyValue(k)??"";return Reflect.get(s,key)||({display:'block',visibility:'visible',opacity:'1',pointerEvents:'auto'} as any)[key]||'';}});
  g.getComputedStyle=inline;
  g.CSS={supports:(...said:string[])=>require('./css-supports.ts').supports(...said),escape:(v:string)=>ident.encode(String(v))};
  const resizeObservers=new Set<{ro:any;cb:Function;targets:Map<any,{w:number;h:number}>}>();
  g.ResizeObserver=class {
    cb:Function;
    entry:{ro:any;cb:Function;targets:Map<any,{w:number;h:number}>};
    constructor(cb:Function){
      this.cb=cb;
      this.entry={ro:this,cb,targets:new Map()};
      resizeObservers.add(this.entry);
    }
    observe(target:any){
      if(!target)return;
      this.entry.targets.set(target,{w:-1,h:-1});
      queueMicrotask(()=>{
        if(!this.entry.targets.has(target))return;
        const r=target.getBoundingClientRect();
        this.entry.targets.set(target,{w:r.width,h:r.height});
        this.cb([{target,contentRect:r}],this);
      });
    }
    unobserve(target:any){this.entry.targets.delete(target);}
    disconnect(){this.entry.targets.clear();resizeObservers.delete(this.entry);}
  };
  g.IntersectionObserver=class extends g.ResizeObserver {
    observe(target:any){queueMicrotask(()=>this.cb([{target,isIntersecting:true,intersectionRatio:1}],this));}
  };
  const nodeProto=Object.getPrototypeOf(Object.getPrototypeOf(doc.createTextNode('')));
  // Linkedom facades don't expose the internal Node prototype on every platform.
  let common=Object.getPrototypeOf(doc);
  while(common&&!common.isPrototypeOf(doc.body))common=Object.getPrototypeOf(common);
  const both=common??nodeProto;
  let win:EventTarget|undefined;
  addEventListener('threert:window',e=>{win=e.currentTarget!;},{once:true});
  fire(g,new Event('threert:window'));
  Object.assign(both,{addEventListener:EventTarget.prototype.addEventListener,
    removeEventListener:EventTarget.prototype.removeEventListener,
    dispatchEvent:EventTarget.prototype.dispatchEvent,
    _fire:(EventTarget.prototype as any)._fire,
    _eventParent(this:any,e:Event){return this===doc?win:this.parentNode??(this.nodeType===11&&e.composed?this.host:undefined);}});
  const element=g.Element.prototype;
  installDataset(element);
  if(optimize)cacheInlineText(doc,element);
  const he=g.HTMLElement.prototype;
  const lp=Object.getPrototypeOf(doc.createElement('link'));
  // A link loads when it comes into the page or moves in it, and when it is given something else to load.
  const notifyLink=(el:any)=>{
    if(el.isConnected)styles.linked(el,ok=>fire(el,new Event(ok?'load':'error')));
  };
  installReflection(doc,new Map([...classes,['Element',g.Element],['SVGElement',g.SVGElement]]));
  for(const name of ['setAttribute','removeAttribute','toggleAttribute']){
    const own=lp[name];
    set(lp,name,{value(this:any,...said:any[]){
      const before=this.getAttribute(said[0]);
      const result=own.apply(this,said);
      if(/^(?:href|rel|type|disabled)$/i.test(said[0])&&this.getAttribute(said[0])!==before)notifyLink(this);
      return result;
    }});
  }
  for(const fn of ['appendChild','insertBefore'] as const){
    const orig=both[fn];
    if(typeof orig==='function')both[fn]=function(this:any,...args:any[]){
      // (Looked for before: a fragment is empty once it has been put in.)
      const child=args[0],links=child?.localName==='link'?[child]:child?.firstElementChild?Array.from(child.getElementsByTagName('link')):[];
      const res=orig.apply(this,args);
      links.forEach(notifyLink);
      return res;
    };
  }
  const windowCanvas=g.__threertGpuCanvas;
  // The window's canvas is no node of this document, and append() would put its name there as a text.
  const nodes=(list:any[])=>list.map(n=>n&&typeof n==='object'?n:doc.createTextNode(String(n)));
  for(const fn of ['append','prepend'] as const){
    const own=both[fn];
    if(typeof own==='function')both[fn]=function(this:any,...list:any[]){
      if(!list.includes(windowCanvas))return own.apply(this,list);
      const before=fn==='prepend'?this.firstChild:null;
      for(const n of nodes(list))this.insertBefore(n,before);
    };
  }
  const range=Object.getPrototypeOf(doc.createRange());
  range.getBoundingClientRect=function(){
    const p=this.commonAncestorContainer;
    const el=p?.nodeType===1?p:p?.parentElement;
    if(!el)return rect(0,0,0,0);
    if(layout)return contents(this)[0]??rect(0,0,0,0);
    if(!el.hasAttribute('data-trt-range'))el.setAttribute('data-trt-range','');
    return textBoxes.get(el)??box(el);
  };
  range.getClientRects=function(){return layout?contents(this).slice(1):[this.getBoundingClientRect()];};
  /** The boxes of a range, which is all that is in an element or one text of it. */
  const contents=(of:any)=>{
    const p=of.commonAncestorContainer;
    if(p?.nodeType!==3)return p?layout!.text(p):[];
    let from=0;
    for(let before=p.previousSibling;before;before=before.previousSibling)if(before.nodeType===3)from+=before.length;
    return p.parentElement?layout!.text(p.parentElement,from,from+p.length):[];
  };
  const controls=installControls(doc,classes,(el,what)=>mutations.control(el,what),el=>resetSelect(el));
  // An element that is hidden loses the focus. The desktop's view says so, a phone's only measures it.
  const actions=installActions(doc,classes,controls,el=>{const b=desktop?undefined:boxes.get(el);return !!b&&!b.width&&!b.height;},()=>focus);
  const mutations=new OverlayChanges(doc,g.MutationObserver,{entered:controls.state,came,left});
  if(optimize){
    let nodeCur=element;
    while(nodeCur&&!Object.hasOwn(nodeCur,'textContent'))nodeCur=Object.getPrototypeOf(nodeCur);
    const tc=nodeCur&&Object.getOwnPropertyDescriptor(nodeCur,'textContent');
    if(tc?.configurable&&tc.set&&tc.get){
      set(nodeCur,'textContent',{get:tc.get,set(this:any,value:any){
        const s=value==null?'':String(value);
        const first=this.firstChild;
        if(first&&first===this.lastChild&&first.nodeType===3){
          if(first.nodeValue===s)return;
          first.nodeValue=s;
          return;
        }
        if(!first&&s==='')return;
        tc.set!.call(this,s);
      }});
    }
    const tokenProto=doc.body?.classList&&Object.getPrototypeOf(doc.body.classList);
    if(tokenProto&&typeof tokenProto.toggle==='function'&&typeof tokenProto.contains==='function'){
      const origToggle=tokenProto.toggle,origAdd=tokenProto.add,origRemove=tokenProto.remove;
      tokenProto.toggle=function(token:string,force?:boolean){
        if(force!==undefined){
          const want=!!force;
          if(this.contains(token)===want)return want;
        }
        return origToggle.call(this,token,force);
      };
      if(typeof origAdd==='function')tokenProto.add=function(...tokens:string[]){
        if(tokens.length===1&&this.contains(tokens[0]))return;
        return origAdd.apply(this,tokens);
      };
      if(typeof origRemove==='function')tokenProto.remove=function(...tokens:string[]){
        if(tokens.length===1&&!this.contains(tokens[0]))return;
        return origRemove.apply(this,tokens);
      };
    }
  }
  const innerText=Object.getOwnPropertyDescriptor(element,'innerText');
  if(innerText?.get&&!innerText.set)set(element,'innerText',{get:innerText.get,set(value:string){this.textContent=value;}});
  const textBoxes=new WeakMap<any,ReturnType<typeof rect>>();
  const boxes=new WeakMap<any,ReturnType<typeof rect>>();
  const estimates=new WeakMap<any,ReturnType<typeof rect>>();
  const sizeReaders=new WeakSet<Element>();
  let notifyingLayout=false;
  const active=new Map<number,any>();
  const captures=new Map<number,any>();
  // Tracked nodes the HUD found under something else, or with pointer events off.
  let covered=new Set<any>();
  const display=()=>rect(0,0,innerWidth,innerHeight);
  if(desktop)addEventListener('resize',()=>{
    Object.assign(g.visualViewport,{width:innerWidth,height:innerHeight});
    fire(g.visualViewport,new Event('resize'));
  });
  let tick=0;
  function track(el:any){
    if(!el.__trtKey){el.__trtKey=++tick;el.setAttribute('data-trt-id',String(tick));}
    // (The view only speaks of what it has.)
    if(mutations.id(el))active.set(el.__trtKey,el);
  }
  const pressed=/^(?:button|a|input|select|textarea|label|summary|dialog|canvas)$/;
  /** The view is about to have this element, or it has taken another role. */
  function came(el:any){
    if(pressed.test(el.localName)||el.getAttribute('role')==='button'||el.hasAttribute('data-action')||el.hasAttribute('tabindex')||el.hasAttribute('data-trt-id'))track(el);
    // A press on a phone is given to the nearest element that is measured. One in a dialog is not one beside it.
    const open=(at:any)=>!desktop&&at?.localName==='dialog'&&at.open;
    if(open(el.parentNode))track(el);
    if(open(el))for(const inside of el.children)if(mutations.id(inside))track(inside);
    if(el.localName==='canvas')follow(el);
  }
  function left(el:any){
    active.delete(el.__trtKey);
    widgets.delete(el);
  }
  const animations=installAnimations(doc,g,{
    id:el=>mutations.id(el),node:id=>mutations.node(id)??null,found:(el,deep)=>layout?.animations(el,deep),
    style:(el,name)=>g.getComputedStyle(el).getPropertyValue(name),
  });
  // Any element that listens for presses is a press target: the HUD measures it,
  // and touch and the menu's touchpad can land on it (hit.ts). onclick goes
  // through addEventListener in linkedom too.
  const listen=both.addEventListener;
  both.addEventListener=function(this:any,type:string,listener:any,options:any){
    if(this.nodeType===1&&!this.__trtPress&&PRESS_EVENTS.has(type)&&this!==doc.body&&this!==doc.documentElement){
      this.__trtPress=true;
      track(this);
    }
    if(desktop)animations.listen(type);
    return listen.call(this,type,listener,options);
  };
  if(desktop){
    const listen=g.addEventListener;
    g.addEventListener=(type:string,...said:any[])=>{animations.listen(type);listen(type,...said);};
  }
  const initialMounts=new WeakSet<any>();
  for(const el of doc.body?.querySelectorAll?.('div,main,section')??[]){
    if(!(el.textContent??'').trim())initialMounts.add(el);
  }
  const nativeText=canvasMeasure(()=>typeof g.OffscreenCanvas==='function'?
    new g.OffscreenCanvas(1,1).getContext('2d'):doc.createElement('canvas').getContext('2d'),()=>fonts?._version??0);
  const measureText=(font:string,text:string)=>nativeText(font,text)??approximate(font,text);
  const box=(el:any)=>{
    if(el===doc.body||el===doc.documentElement)return display();
    if(!el.__trtKey&&el.isConnected)track(el);
    if(desktop&&el===primary)return display();
    if(el.isConnected&&el.localName!=='canvas')sizeReaders.add(el);
    const measured=boxes.get(el);
    if(measured)return measured;
    // The app's first tick precedes CSS layout. Empty mount containers in static HTML and canvases span the stage.
    if(el.localName==='canvas')return display();
    const px=(v:string,f:number)=>v?.endsWith('px')?parseFloat(v):f;
    const text=textBox(el,measureText);
    const estimate=el.parentElement===doc.body||initialMounts.has(el)?display():
      rect(0,0,px(el.style?.width,text?text.width:16),px(el.style?.height,text?text.height:24));
    if(el.isConnected&&!notifyingLayout)estimates.set(el,estimate);
    return estimate;
  };
  // Under a modal dialog nothing else can be hit.
  const chosen=(x:number,y:number)=>{
    const top=actions.modals().at(-1),all=top?Array.from(active.values()).filter(el=>within(top,el)):active.values();
    return pick(all,el=>boxes.get(el),x,y,covered)||top||doc.querySelector('canvas')||stage()||doc.body;
  };
  doc.elementFromPoint=(x:number,y:number)=>layout?layout.at(+x,+y):chosen(x,y);
  if(view)doc.elementsFromPoint=(x:number,y:number)=>layout!.allAt(+x,+y);
  element.getBoundingClientRect=function(){return layout?layout.box(this):box(this);};
  element.getClientRects=function(){
    if(layout)return layout.boxes(this);
    if(!this.isConnected||this.hidden||this.style?.display==='none')return [];
    const b=box(this);return b.width||b.height?[b]:[];
  };
  // (Where nothing can be asked, an element just fits into its box, and is where it was last scrolled to.)
  const measures=(el:any)=>layout?layout.measures(el):simple(box(el));
  const scroll=(el:any,how:'scrollTo'|'scrollBy'|'scrollIntoView',options:any)=>layout?.scroll(el,how,options);
  for(const [i,side] of ['Left','Top','Width','Height'].entries()){
    set(he,'offset'+side,{get(){return measures(this)[4+i];}});
    set(element,'client'+side,{get(){return this===doc.documentElement&&i>1?i===2?innerWidth:innerHeight:measures(this)[8+i];}});
    if(i>1){set(element,'scroll'+side,{get(){return measures(this)[12+i];}});continue;}
    const places=new WeakMap<object,number>();
    set(element,'scroll'+side,{get(){return layout?measures(this)[12+i]:places.get(this)??0;},set(value:any){
      if(layout)scroll(this,'scrollTo',{[side.toLowerCase()]:Number(value)||0});
      else places.set(this,Number(value)||0);
    }});
  }
  set(he,'offsetParent',{get(){return layout?layout.parent(this):!this.isConnected||this===doc.body||this.hidden||this.style.display==='none'?null:doc.body;}});
  element.setPointerCapture=function(id:number){captures.set(id,this);};
  element.hasPointerCapture=function(id:number){return captures.get(id)===this;};
  element.releasePointerCapture=function(id:number){
    if(captures.get(id)!==this)return;
    captures.delete(id);
    fire(this,new g.PointerEvent('lostpointercapture',{pointerId:id,bubbles:true,composed:true}));
  };
  // The Android companion turns its touchpad into a relative input device.
  // Desktop entries wait for the window system to grant the lock.
  if(!desktop){
    doc.exitPointerLock=()=>{doc.pointerLockElement=null;fire(doc,new Event('pointerlockchange'));};
    element.requestPointerLock=async function(){doc.pointerLockElement=this;fire(doc,new Event('pointerlockchange'));};
    installFullscreen(doc,element,{},true);
  }
  element.scrollTo=element.scroll=function(...said:any[]){scroll(this,'scrollTo',layout?.to(said));};
  element.scrollBy=function(...said:any[]){scroll(this,'scrollBy',layout?.to(said));};
  element.scrollIntoView=function(how?:any){scroll(this,'scrollIntoView',how);};
  // A key that presses a button clicks it for the person. A script's `click()` is its own.
  const click=(el:any,person:boolean)=>{
    if(el.disabled)return;
    const event=new MouseEvent('click',{bubbles:true,cancelable:true,composed:true});
    const done=controls.press(el),allowed=person?fire(el,event):el.dispatchEvent(event);
    done(allowed);
    if(allowed)actions.clicked(el);
  };
  he.click=function(){click(this,false);};
  he._click=function(){click(this,true);};
  // Linkedom delegates matches(), closest() and querySelector to css-select.
  // Its default adapter has no focus state. Use the active element of each
  // tree, including the host of an open shadow tree, for all three APIs.
  let keyboardFocus=true;
  doc.addEventListener('keydown',()=>{keyboardFocus=true;},true);
  doc.addEventListener('pointerdown',()=>{keyboardFocus=false;},true);
  // What has the focus, however deep in shadow trees. Each tree is told of it what is its own: itself, or the host that it is in.
  let focus:any=null;
  const holder=(root:any)=>{
    // (Once it is out of the page it has lost it. The desktop's own takes it away at the next turn.)
    if(!desktop&&focus&&!focus.isConnected)focus=null;
    let at=focus;
    while(at&&at.getRootNode()!==root)at=at.getRootNode().host;
    return at??null;
  };
  // A page can poll the active element before its first interaction or
  // after an entire menu has been removed. The document falls back to
  // its body in both cases. That fallback is not an explicit :focus.
  set(doc,'activeElement',{get:()=>holder(doc)??doc.body??doc.documentElement});
  const focused=(el:any)=>el.isConnected&&holder(el.getRootNode())===el;
  delete (aliases as any).checked;
  Object.assign(pseudos,{
    checked:(el:any)=>(el.localName==='option'?el.selected:el.localName==='input'&&/^(?:checkbox|radio)$/.test(el.type)&&el.checked),
    focus:focused,
    modal:(el:any)=>actions.modals().includes(el),
    // (A host has the focus with what is in it, and only that shows it.)
    'focus-visible':(el:any)=>focus===el&&focused(el)&&(keyboardFocus||el.matches('input,textarea,[contenteditable]')),
    'focus-within':(el:any)=>el.contains(holder(el.getRootNode())),
  });
  // (The desktop has its own, which goes on to the control of the view.)
  he.focus=function(){
    if(!focus?.isConnected)focus=null;
    if(actions.barred(this)||focus===this)return;
    const prior=focus;
    if(prior)leave(this);
    // A listener of that may have given it to another, or taken this one out.
    if(focus||!this.isConnected||actions.barred(this))return;
    focus=this;
    fire(this,new FocusEvent('focus',{composed:true,relatedTarget:prior}));
    fire(this,new FocusEvent('focusin',{bubbles:true,composed:true,relatedTarget:prior}));
  };
  he.blur=function(){if(focused(this))leave(null);};
  function leave(relatedTarget:any){
    const last=focus;
    focus=null;
    fire(last,new FocusEvent('blur',{composed:true,relatedTarget}));
    fire(last,new FocusEvent('focusout',{bubbles:true,composed:true,relatedTarget}));
  }
  // Route every ordinary 2D canvas to the same ThreeRT canvas implementation used on desktop.
  const cp=Object.getPrototypeOf(doc.createElement('canvas'));
  const previews=new CanvasPreviews();
  let primary:any;
  // A renderer made without a canvas draws on the window's own. Put into the page it is an element like another: presses
  // reach it, and what it does not stop goes on to its parent.
  const stage=()=>primary??(!desktop&&windowCanvas?._ctx&&windowCanvas.parentNode?windowCanvas:undefined);
  if(!desktop&&windowCanvas)windowCanvasElement(windowCanvas,doc);
  if(desktop)cp._eventParent=function(){return this.parentNode??(this===primary?doc:null);};
  function bindWindow(canvas:any){
    if(!(canvas instanceof cp.constructor)||canvas.ownerDocument!==doc)
      throw new Error("Provide a document canvas or omit canvas");
    if(primary===canvas)return canvas;
    if(primary)throw new Error("The native window supports one active presentation canvas");
    if(canvas._context)throw new Error("Cannot present a canvas that already has an offscreen context");
    primary=canvas;
    canvas.setAttribute('data-trt-surface','');
    windowCanvas.width=canvas.width;
    windowCanvas.height=canvas.height;
    return canvas;
  }
  function unbindWindow(canvas:any){
    if(!primary||primary!==canvas)return;
    primary.removeAttribute('data-trt-surface');
    primary._context=primary._kind=undefined;
    primary=undefined;
  }
  for(const k of ['width','height']){
    // Linkedom's backing canvas has a fixed 300 x 150 initial size, even
    // when a parsed page or a shadow template specifies a HiDPI canvas.
    const d=Object.getOwnPropertyDescriptor(cp,k)!;
    set(cp,k,{get(this:any){
      const value=this.getAttribute(k);
      const size=value===null?NaN:parseInt(value,10);
      return size>=0?Math.max(1,Math.min(8192,size)):k==='width'?300:150;
    },set(this:any,n:number){
      n=Math.max(1,Math.min(8192,Math.floor(+n||0)));
      d.set!.call(this,n);
      if(primary===this)windowCanvas[k]=n;
      else this._onResize?.(this.width,this.height);
    }});
  }
  cp._setSurface=function(_:string,id:number){this._surface=id;};
  cp.toBlob=function(callback:(blob:Blob|null)=>void,type:string,q:number){
    if(typeof callback!=='function')throw new TypeError('toBlob requires a callback');
    type=type===undefined?"image/png":String(type);
    if(typeof g.Blob==="function" && surfaces.encodeBlob?.(this,(bytes:Uint8Array|undefined,mime:string)=>{
      callback(bytes?new g.Blob([bytes],{type:mime}):null);
    },type,q)){
      previews.mark(this);
      return;
    }
    const data=this.toDataURL(type,q);
    previews.mark(this);
    fetch(data).then(r=>r.blob()).then(callback,()=>callback(null));
  };
  cp.toDataURL=function(type:string,q:number){return surfaces.toDataURL!(this,type,q);};
  cp.getContext=function(kind:string,opts:any){
    if(this._context)return this._kind===kind?this._context:null;
    if(!desktop&&kind==='webgpu'&&!primary&&this.__trtStage!==false)bindWindow(this);
    if(primary===this){
      if(kind!=='webgpu')return null;
      this._kind=kind;
      this._context=windowCanvas.getContext(kind);
      this._context.canvas=this;
      return this._context;
    }
    const make=surfaces.contextFactories.get(kind);
    if(!make)return null;
    this._kind=kind;
    if(kind==='2d'&&hudCanvases?.includes(this.id)&&this.isConnected&&!opts?.willReadFrequently){
      const pixels=this.width*this.height;
      this._hudHalfSize=pixels>widgetPixels&&pixels<=widgetSourcePixels&&!(this.width%2||this.height%2);
    }
    const ctx=this._context=make(this,opts);
    if(kind==='2d'&&mutations.id(this))follow(this);
    if(kind==='webgpu'&&ctx&&typeof ctx.getCurrentTexture==='function'){
      const canvas=this;
      const origGet=ctx.getCurrentTexture.bind(ctx);
      ctx.getCurrentTexture=function(){
        canvas.__trtGpuDirty=true;
        previews.watchGpu(canvas);
        return origGet();
      };
      previews.watchGpu(canvas);
    }
    return ctx;
  };
  const ip=Object.getPrototypeOf(doc.createElement('img'));
  // The picture of an image in this realm, `null` while it is on its way. Its attribute says which, however it was
  // written. The view loads for itself what is on the page, so here one that is in markup waits until something asks.
  const pictures=new WeakMap<object,{id:number;width:number;height:number}|null>();
  // Who has asked to be told of the picture that is on its way. When another takes its place it does not come any more.
  const decoding=new WeakMap<object,(()=>void)[]>();
  const settle=(el:object)=>{
    const asked=decoding.get(el);
    decoding.delete(el);
    asked?.forEach(tell=>tell());
  };
  const load=(el:any)=>{
    const old=pictures.get(el)?.id??0,src=el.getAttribute('src');
    if(src===null)pictures.delete(el);else pictures.set(el,null);
    settle(el);
    surfaces.loadImage?.(el,src,old);
  };
  const arrived=(el:any,event:string,id=0,width=0,height=0)=>{
    pictures.set(el,{id,width,height});
    settle(el);
    fire(el,new Event(event));
  };
  const picture=(el:any)=>{
    if(!pictures.has(el)&&el.getAttribute('src'))load(el);
    return pictures.get(el);
  };
  for(const name of ['setAttribute','removeAttribute','toggleAttribute']){
    const own=ip[name];
    set(ip,name,{value(this:any,...said:any[]){
      const result=own.apply(this,said);
      if(/^src$/i.test(said[0]))load(this);
      return result;
    }});
  }
  set(ip,'_imageId',{get(){return picture(this)?.id??0;}});
  ip._loaded=function(id:number,width:number,height:number){arrived(this,'load',id,width,height);};
  ip._failed=function(){arrived(this,'error');};
  set(ip,'complete',{get(){return !this.getAttribute('src')||picture(this)!==null;}});
  for(const side of ['width','height'] as const){
    const natural=side==='width'?'naturalWidth':'naturalHeight';
    set(ip,natural,{get(){return picture(this)?.[side]??0;}});
    // As it stands on the page, or else as it is.
    const said=Object.getOwnPropertyDescriptor(ip,side)!;
    set(ip,side,{get(){
      const size=layout?.image(this);
      if(size)return size[side==='width'?0:1];
      const shown=this.isConnected&&boxes.get(this);
      return shown?Math.round(shown[side]):this.hasAttribute(side)?said.get!.call(this):this[natural];
    },set:said.set});
  }
  ip.decode=function(){return new Promise<void>((res,rej)=>{
    const tell=()=>pictures.get(this)?.id?res():rej(new DOMException('The source image cannot be decoded.','EncodingError'));
    if(this.complete)tell();
    else decoding.set(this,[...decoding.get(this)??[],tell]);
  });};
  g.Image=function(w?:number,h?:number){const im=doc.createElement('img');if(w!==undefined)im.width=w;if(h!==undefined)im.height=h;return im;};
  g.Image.prototype=ip;
  installMedia(doc);

  // The realm's canvases draw with the fonts of the page's style sheets, and
  // the HUD's text with those a script adds.
  const styles=installSheets(doc,{read,changed(el){mutations.restyle();mutations.renew(el);}});
  const pageBody=()=>doc.body.innerHTML.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi,'');
  const syncFonts=()=>fonts?._sheets(styles.fonts(),pageBody);
  if(fonts){
    fonts._refresh=syncFonts;
    fonts._overlay=()=>mutations.restyle();
    syncFonts();
  }
  const attach=element.attachShadow;
  if(attach)element.attachShadow=function(options:any){
    const root=attach.call(this,options);
    set(root,'mode',{value:options.mode});
    set(root,'activeElement',{get:()=>holder(root)});
    if(options.mode==='open')mutations.renew(this);
    return root;
  };
  const resetSelect=installOptions(doc,g,el=>mutations.selection(el));
  const rewriteHudBlobs=installHudBlobs(g,url=>mutations.readdress(url));
  if(optimize){
    for(const target of [Object.getPrototypeOf(doc),element]){
      if(!target)continue;
      const qs=target.querySelector,qsa=target.querySelectorAll;
      if(typeof qs==='function'&&Object.hasOwn(target,'querySelector')){
        let gen=-1;
        let map=new WeakMap<object,Map<string,any>>();
        target.querySelector=function(sel:string){
          if(typeof sel!=='string'||sel.length>96)return qs.call(this,sel);
          if(gen!==mutations.generation){gen=mutations.generation;map=new WeakMap();}
          let m=map.get(this);
          if(!m)map.set(this,m=new Map());
          else if(m.has(sel))return m.get(sel);
          const res=qs.call(this,sel);
          if(m.size<64)m.set(sel,res);
          return res;
        };
      }
      if(typeof qsa==='function'&&Object.hasOwn(target,'querySelectorAll')){
        let gen=-1;
        let map=new WeakMap<object,Map<string,any[]>>();
        target.querySelectorAll=function(sel:string){
          if(typeof sel!=='string'||sel.length>96||sel===SHEETS)return qsa.call(this,sel);
          if(gen!==mutations.generation){gen=mutations.generation;map=new WeakMap();}
          let m=map.get(this);
          if(!m)map.set(this,m=new Map());
          else if(m.has(sel))return m.get(sel)!;
          const res=Array.from(qsa.call(this,sel));
          if(m.size<32)m.set(sel,res);
          return res;
        };
      }
    }
  }
  // Leave a canvas-only application on the original direct window path.
  // No WebView, no serialization and no readback of the stage. (Before there
  // is a renderer any canvas may be its own.)
  let started=false;
  const content=()=>Array.from(doc.body.childNodes).some((node:any)=>node!==primary&&
    (node.nodeType===3?node.nodeValue.trim():node.nodeType===1&&node.localName!=='script'));
  const start=()=>{started=true;};
  const layout=view&&installLayout(doc,g,{
    view,id:el=>mutations.id(el),node:id=>mutations.node(id),stage:()=>primary,
    show:start,
    shows(){
      if(!started&&content()&&(primary||Array.from(doc.body.children).some((el:any)=>!/^(?:canvas|script)$/.test(el.localName))))start();
      return started;
    },
    changes:()=>mutations.settle()||animations.due(true)?news(true):undefined,
    fonts:()=>fonts?.status!=='loading',
    guess:{box,style:(el,name)=>(inline(el) as any)[name]},
  });
  if(layout)g.getComputedStyle=layout.computed;
  /** The 2D canvases of the page, and what the view has of each. */
  const widgets=new Map<any,{version?:number,data?:string}>();
  /** Whether there are some that the view has nothing of. */
  let blank=false;
  /** The view has a new element for this canvas, or an empty one. */
  function follow(c:any){
    if(c===primary)return;
    if(c._kind==='2d')widgets.set(c,{});
    previews.renew(c);
    blank=true;
  }
  const thumbnails=new WeakMap<HTMLCanvasElement,HTMLCanvasElement>();
  function widgetImage(c:HTMLCanvasElement){
    // Keep bridge traffic bounded even for high-density 2D instruments.
    const scale=Math.sqrt(widgetPixels/(c.width*c.height));
    if(scale>=1||(c as any)._context?._hudHalfSize)return c.toDataURL();
    let out=thumbnails.get(c);
    if(!out){out=c.ownerDocument.createElement('canvas');thumbnails.set(c,out);}
    const w=Math.max(1,Math.floor(c.width*scale)),h=Math.max(1,Math.floor(c.height*scale));
    if(out.width!==w)out.width=w;
    if(out.height!==h)out.height=h;
    const ctx=out.getContext('2d');
    if(!ctx)return '';
    ctx.clearRect(0,0,w,h);
    ctx.drawImage(c,0,0,w,h);
    return out.toDataURL();
  }
  let sentHead:string|undefined,sentModals='';
  /** What there was when the fonts of a page without a view were last looked at. */
  let looked=0;
  let lastTime=-1e3,lastCanvasTime=-1e3,lastGpuTime=-1e3;
  function flush(time:number) {
    // Reduce bridge work on unchanged HUDs. Only the DOM, never a captured 3D frame, is sent.
    if(time-lastTime<(desktop?15:80))return;
    const dueCanvases=widgets.size>0&&time-lastCanvasTime>=160;
    const dueGpu=previews.hasDirtyGpu()&&time-lastGpuTime>=110;
    if(!mutations.dirty&&!dueCanvases&&!dueGpu&&!previews.pending&&!blank&&!layout?.due()&&!animations.due(false))return;
    lastTime=time;
    const message=news();
    if(desktop&&!started)return;
    const images:Array<[number,string]>=[];
    if(previews.pending)previews.take(images);
    if(dueGpu||blank){
      lastGpuTime=time;
      previews.takeGpu(images);
    }
    // A game's tiny 2D widgets (such as a radar) are independent of its GPU surface.
    if(dueCanvases)lastCanvasTime=time;
    if(blank||dueCanvases)for(const [c,shown] of widgets){
      if(!dueCanvases&&shown.data!==undefined||c.width*c.height>widgetSourcePixels)continue;
      const version=surfaces.version?.(c);
      if(version!==undefined&&version===shown.version)continue;
      shown.version=version;
      const data=widgetImage(c);
      if(data&&data!==shown.data){shown.data=data;images.push([c.__trtKey,data]);}
    }
    blank=false;
    if(message||images.length)post({type:'overlay',...message,images});
  }
  /** Goes with it, and counts for the elements as they are after that. */
  function beside(watch:object|undefined,asked:boolean):object|undefined{
    const played=!desktop||started?animations.take(asked):undefined;
    return watch||played?{...watch,...played}:undefined;
  }
  /** The style sheets of the page, with the fonts that its scripts have added. */
  function headMarkup(){
    syncFonts();
    const rules=fonts?._rules(),sheets=styles.mirror(()=>Array.from(doc.head.querySelectorAll(SHEETS),(e:any)=>e.outerHTML).join(''));
    return rewriteHudBlobs(sheets)+(rules?`<style>${rules}</style>`:'');
  }
  /** What the view has not heard of yet. (`asked`: a script waits for an answer.) */
  function news(asked=false):object|undefined {
    if(desktop&&!started){
      if(!content()){
        // (The canvases of such a page draw with the fonts of its sheets too.)
        if(looked!==mutations.generation)syncFonts();
        looked=mutations.generation;
        return;
      }
      started=true;
    }
    const {body,patches,styled}=styles.mirror(()=>mutations.take()),message:Record<string,unknown>={};
    if(body!==undefined){
      const {body:el,documentElement:root}=doc;
      Object.assign(message,{body:rewriteHudBlobs(body),pointer,cls:el.className,style:rewriteHudBlobs(el.getAttribute('style')||''),
        htmlClass:root.className,htmlStyle:rewriteHudBlobs(root.getAttribute('style')||''),bodyAttrs:rootAttributes(el),htmlAttrs:rootAttributes(root),exact:layout?true:undefined});
    }
    for(const {id,children,attrs} of patches){
      children?.forEach((child,i)=>{if(typeof child==='string')children[i]=rewriteHudBlobs(child);});
      for(const [name,value] of Object.entries(attrs??{}))if(value)attrs![name]=rewriteHudBlobs(value);
      // (Another size empties a canvas.)
      const el=attrs&&('width' in attrs||'height' in attrs)&&mutations.node(id);
      if(el&&el.localName==='canvas')follow(el);
    }
    if(patches.length)message.patches=patches;
    // A structural HUD change does not invalidate a previously sent
    // stylesheet. Keep an empty string significant when styles are removed.
    const head=styled?headMarkup():sentHead;
    if(head!==sentHead)message.head=sentHead=head;
    const modals=actions.modals().map(el=>el.__trtKey),order=modals.join();
    if(order!==sentModals)message.modals=modals;
    sentModals=order;
    // (An element that has come may be one that is watched.)
    const watch=layout&&(body!==undefined||layout.due()||patches.some(patch=>patch.children))?layout.watching():undefined;
    Object.assign(message,beside(watch,asked));
    return Object.keys(message).length?{type:'overlay',...message}:undefined;
  }
  // Module scripts run after the initial HTML and its blocking stylesheets.
  // Supply measured boxes for static controls and mounts before a scene can
  // use them to place objects just once. A missing HUD must never block boot.
  let layoutReady:(()=>void)|undefined;
  async function prepareLayout(){
    if(!doc.head.querySelector(SHEETS))return;
    let late:any;
    const limit=new Promise<void>(resolve=>{late=setTimeout(resolve,600);});
    const sheets=styles.settled();
    const targets=Array.from(doc.body.querySelectorAll('[id],main,header,footer,section'))
      .filter((el:any)=>!['script','style','template','canvas'].includes(el.localName)).slice(0,96);
    if(targets.length){
      for(const el of targets)track(el);
      const ready=new Promise<void>(resolve=>{layoutReady=resolve;});
      flush(performance.now());
      await Promise.race([ready,limit]);
      layoutReady=undefined;
    }
    await Promise.race([sheets,limit]);
    clearTimeout(late);
  }
  const touch=installTouch(g,e=>active.get(e.target??0)??chosen(e.x,e.y),captures,actions.clicked);
  /** The view is a new one, and has nothing of the page. */
  function reset(){
    mutations.invalidate();sentHead=undefined;sentModals='';lastTime=-1e3;lastCanvasTime=-1e3;lastGpuTime=-1e3;
    previews.reset();
    layout?.reset();
    animations.reset();
  }
  function inputEvent(e:any){
    if(e.type==='hud-ready'){
      reset();
      flush(performance.now());
    }else if(e.type==='animation')animations.heard(e);
    else if(layout?.heard(e))return true;
    else if(e.type==='layout'){
      let resized=false;
      covered=new Set((e.covered??[]).map((id:number)=>active.get(id)).filter(Boolean));
      for(const [id,x,y,w,h,tx,ty,tw,th] of e.boxes){
        const el=active.get(id);
        if(el){
          const guessed=estimates.get(el)??(e.reflow&&sizeReaders.has(el)?boxes.get(el):undefined);
          if(guessed&&el.isConnected){
            estimates.delete(el);
            if(guessed.x!==x||guessed.y!==y||guessed.width!==w||guessed.height!==h)resized=true;
          }
          boxes.set(el,rect(x,y,w,h));
          if(tw!==undefined)textBoxes.set(el,rect(tx,ty,tw,th));
        }
      }
      if(e.settled&&e.boxes.length)layoutReady?.();
      // A camera can be fitted once before CSS resolves. Publish the whole
      // measured batch before notifying listeners, once per provisional read.
      // Later animated HUD updates must not trigger a resize feedback loop.
      if(resized&&!notifyingLayout){
        notifyingLayout=true;
        try { fire(g,new Event('resize')); }
        finally { notifyingLayout=false; }
      }
      for(const obs of resizeObservers){
        const changed:any[]=[];
        for(const [target,prev] of obs.targets){
          if(!target.isConnected)continue;
          const r=target.getBoundingClientRect();
          if(r.width!==prev.w||r.height!==prev.h){
            prev.w=r.width;prev.h=r.height;
            changed.push({target,contentRect:r});
          }
        }
        if(changed.length)obs.cb(changed,obs.ro);
      }
    }else if(e.type==='touch'){
      touch.send(e);
    }else if(e.type==='suspend')touch.cancel();
    else if(e.type==='form'){
      const el=active.get(e.target);
      if(!el?.isConnected||!el.matches('input,select,textarea')||el.disabled)return true;
      if(el.localName!=='select'){if(!controls.entered(el,e))return true;}
      else if(Number.isInteger(e.selectedIndex))el.selectedIndex=e.selectedIndex;
      else if(typeof e.value==='string')el.value=e.value;
      if(e.event==='input'&&desktop&&e.edit)fire(el,new InputEvent('input',{...e.edit,bubbles:true,composed:true}));
      else if(e.event==='input'||e.event==='change')fire(el,new Event(e.event,{bubbles:true,composed:e.event==='input'}));
    }else return false;
    return true;
  }
  // The game menu's touchpad uses the same hit testing and pointer capture as touch.
  function pickAt(x:number,y:number){
    const hit=chosen(x,y);
    return hit===doc.body||hit?.localName==='canvas'?primary??hit:hit;
  }
  return {
    /** What has the focus, also in a shadow tree. The desktop puts it here. */
    get focused(){return focus;},set focused(el:any){focus=el;},
    doc,flush,changed:()=>mutations.dirty||animations.due(false),prepareLayout,primary:stage,input:inputEvent,pick:pickAt,captures,clicked:actions.clicked,keyed:actions.keyed,barred:actions.barred,leave:controls.leave,
    target:(id:number,key:number)=>id?active.get(id):mutations.node(key),
    track,bindWindow,unbindWindow,reset,
    /** Something has changed that is not in the document, such as the focus. */
    forget:()=>layout?.forget()};
}
