// A transparent CSS view with no game script or Java interface. Only styles,
// text, inert presentation elements and input geometry cross this boundary.
import {BODY,ROOT,SHEETS,rootSelector,allowedAttribute,patchKey,type Patch} from './changes.ts';
import {target} from './actions.ts';
import {installMeasures} from './measure.ts';
import {installPlays} from './plays.ts';
import {toView} from './address.ts';
import type {Asked} from './layout.ts';
interface HUD extends Asked {pointer?:'coarse'|'fine';shadows?:Array<[number,string]>;bodyAttrs?:Record<string,string>;htmlAttrs?:Record<string,string>;patches?:Patch[];images?:Array<[number,string]>;head?:string;body?:string;cls?:string;style?:string;htmlClass?:string;htmlStyle?:string;focus?:number;asked?:number;still?:boolean;modals?:number[];exact?:boolean;}
// Only the handheld uses a fixed stage. Desktop CSS coordinates follow
// the window, including changes to the monitor backing scale.
export function installHUD(send:(msg:object)=>void,stage?:{width:number;height:number}){
  const sheet=document.createElement('style');
  sheet.textContent=[
    'html,body{background:transparent!important;touch-action:none}',
    stage?'html,body{overflow:hidden!important;margin:0}':
      'html[data-trt-still],html:not([data-trt-still])>body{overflow:hidden!important}',
    'canvas[data-trt-surface]{background:transparent!important;opacity:0!important}',
    stage?'*{-webkit-tap-highlight-color:transparent;user-select:none;-webkit-user-select:none}':''
  ].join('\n');
  document.head.appendChild(sheet);
  const denied='script,iframe,frame,object,embed,base,meta,portal,source,track,audio,video,foreignObject,template,link:not([rel~="stylesheet" i])';
  const files=stage?(said:string)=>said:toView;
  function inert(markup:string){
    const t=document.createElement('template');
    t.innerHTML=markup;
    for(const el of t.content.querySelectorAll(denied))el.remove();
    for(const el of t.content.querySelectorAll('*')){
      if(!stage&&el instanceof HTMLInputElement&&el.type==='file'){el.remove();continue;}
      for(const attr of Array.from(el.attributes)){
        if(/^on|^(?:nonce|srcdoc|target|action|formaction|contenteditable|autofocus|ping)$/i.test(attr.name)||
          /href$/i.test(attr.name)&&!['link','use'].includes(el.localName)||
          /^\s*(javascript|vbscript):/i.test(attr.value))el.removeAttribute(attr.name);
        else if(/^(?:src|srcset|(?:xlink:)?href|style)$/i.test(attr.name))attr.value=files(attr.value);
      }
      if(el.localName==='style')el.textContent=files(el.textContent!);
    }
    return t.content;
  }
  // The name that an element of the page keeps from one snapshot to the next.
  const keyOf=(node:Node)=>node instanceof Element?node.getAttribute(stage?'data-trt-id':patchKey):null;
  // The longest rising run of these places, as positions in the list. (A negative place is none.)
  function rising(places:number[]){
    const ends:number[]=[],before:number[]=[],run=new Set<number>();
    places.forEach((place,i)=>{
      if(place<0)return;
      let low=0,high=ends.length;
      while(low<high){const middle=low+high>>1;if(places[ends[middle]]<place)low=middle+1;else high=middle;}
      before[i]=low?ends[low-1]:-1;
      ends[low]=i;
    });
    for(let i=ends.at(-1)??-1;i>=0;i=before[i])run.add(i);
    return run;
  }
  // An element that the page still has stays the same one here, whatever comes, goes or moves around it. So it keeps its
  // CSS animations, scrolling, captured fingers, focus, entered text and place on top. As few as possible are moved, since
  // to move one takes most of that away.
  function sync(parent:Node,fragment:Node){
    const next=Array.from(fragment.childNodes),olds=Array.from(parent.childNodes),at=new Map<string,number>();
    olds.forEach((old,i)=>{const key=keyOf(old);if(key)at.set(key,i);});
    const places=next.map(fresh=>{
      const key=keyOf(fresh)??'',i=at.get(key)??-1;
      at.delete(key);
      return i>=0&&olds[i].nodeName===fresh.nodeName?i:-1;
    });
    const still=rising(places),kept=new Set<Node|null>(places.map(i=>olds[i]));
    let child=parent.firstChild;
    const drop=()=>{const old=child!;child=old.nextSibling;if(!kept.has(old))parent.removeChild(old);};
    next.forEach((fresh,i)=>{
      const same=olds[places[i]];
      if(same){
        if(still.has(i))while(child!==same)drop();
        if(child===same)child=same.nextSibling;else parent.insertBefore(same,child);
        morph(same,fresh);
      }else if(!child||kept.has(child))parent.insertBefore(fresh,child);
      else{
        const old=child;
        child=old.nextSibling;
        // On the handheld a new element may continue one that the page has no more. It must not inherit entered text or a place on top.
        if(old.nodeName===fresh.nodeName&&(keyOf(old)===keyOf(fresh)||stage&&!/^(?:INPUT|TEXTAREA|DIALOG)$/.test(old.nodeName)))morph(old,fresh);
        else parent.replaceChild(fresh,old);
      }
    });
    while(child)drop();
  }
  function morph(old:Node,fresh:Node){
    if(old.nodeType===Node.TEXT_NODE){
      if(old.nodeValue!==fresh.nodeValue) old.nodeValue=fresh.nodeValue;
    }else if(old instanceof Element&&fresh instanceof Element){
      for(const a of Array.from(old.attributes))if(!fresh.hasAttribute(a.name))old.removeAttribute(a.name);
      for(const a of Array.from(fresh.attributes))if(old.getAttribute(a.name)!==a.value)old.setAttribute(a.name,a.value);
      // Read form defaults before sync moves the fresh children.
      const choice=fresh instanceof HTMLSelectElement&&!fresh.hasAttribute('data-trt-unselected')?fresh.selectedIndex:-1;
      sync(old,fresh);
      if(old instanceof HTMLSelectElement&&fresh instanceof HTMLSelectElement&&old!==document.activeElement)
        old.selectedIndex=choice;
    }
  }
  function syncRoot(el:Element,attributes:Record<string,string>={}){
    for(const attr of Array.from(el.attributes)){
      if(rootSelector(attr.name)&&!Object.hasOwn(attributes,attr.name))el.removeAttribute(attr.name);
    }
    for(const [name,value] of Object.entries(attributes)){
      if(rootSelector(name)&&typeof value==='string'&&el.getAttribute(name)!==value)el.setAttribute(name,value);
    }
  }
  // A touchscreen WebView may still be presenting a controller session.
  // Align CSS pointer tests with the guest's matchMedia without altering
  // width, orientation, motion preferences or access to real touch input.
  const adjusted=new WeakSet<CSSStyleSheet>();
  const waiting=new WeakSet<Element>();
  function applyPointer(pointer:'coarse'|'fine'){
    if(typeof matchMedia!=='function'||matchMedia('(pointer: '+pointer+')').matches)return;
    function visit(rules:CSSRuleList){
      for(const rule of rules){
        if(rule instanceof CSSMediaRule){
          const media=rule.media, before=media.mediaText;
          const after=before.replace(/\((?:any-)?(pointer|hover)\s*:\s*(fine|coarse|none|hover)\)/gi,(_,key,value)=>{
            const test=key.toLowerCase()==='pointer'?pointer:pointer==='fine'?'hover':'none';
            return test===value.toLowerCase()?'(min-width: 0px)':'(max-width: 0px)';
          });
          if(after!==before)media.mediaText=after;
        }
        if('cssRules' in rule)visit((rule as CSSGroupingRule).cssRules);
      }
    }
    for(const tag of all<HTMLStyleElement|HTMLLinkElement>(SHEETS)){
      const css=tag.sheet;
      if(!css){
        if(tag.localName==='link'&&!waiting.has(tag)){
          waiting.add(tag);
          tag.addEventListener('load',()=>{applyPointer(pointer);measure(true);},{once:true});
        }
        continue;
      }
      if(adjusted.has(css))continue;
      adjusted.add(css);
      try{visit(css.cssRules);}catch{/* An opaque stylesheet keeps its browser defaults. */}
    }
  }
  const nodes=new Map<number,Element>();
  const roots:ShadowRoot[]=[];
  function* all<T extends Element=Element>(selector:string):Generator<T>{
    for(const scope of [document,...roots])yield* scope.querySelectorAll<T>(selector);
  }
  function first<T extends Element=Element>(selector:string):T|undefined{
    for(const scope of [document,...roots]){
      const match=scope.querySelector<T>(selector);
      if(match)return match;
    }
  }
  function index(root:Element|ShadowRoot){
    for(const el of root.querySelectorAll('['+patchKey+']'))nodes.set(Number(el.getAttribute(patchKey)),el);
  }
  // What the page's own styles say of an element that this view shows in another way.
  const quiet=document.createElement('style');
  quiet.textContent='html,body,canvas[data-trt-surface]{transition:none!important}';
  const own=new Map<Element,string>();
  /** The window shows through these, and none of them scrolls. */
  function show(el:Element&ElementCSSInlineStyle){
    own.set(el,el.getAttribute('style')??'');
    if(el.localName==='canvas')el.style.setProperty('opacity','0','important');
    else el.style.setProperty('background','transparent','important');
  }
  function plain<T>(el:Element,read:()=>T):T{
    if(!own.has(el))return read();
    // (Without a transition from one to the other.)
    const settle=()=>{for(const one of own.keys())void getComputedStyle(one).opacity;};
    document.head.appendChild(quiet);
    settle();
    sheet.disabled=true;
    const given=Array.from(own.keys(),one=>[one,one.getAttribute('style')??''] as const);
    for(const [one,css] of own)one.setAttribute('style',css);
    try{return read();}
    finally{
      sheet.disabled=false;
      for(const [one,css] of given)one.setAttribute('style',css);
      settle();
      quiet.remove();
    }
  }
  // The window does not scroll. What counts for a window is what its root has, or else what the body has, which then
  // has nothing itself. So this has to be on the same one, or the body would be laid out in another way.
  function hold(){
    const html=document.documentElement;
    html.removeAttribute('data-trt-still');
    html.toggleAttribute('data-trt-still',getComputedStyle(html).overflow!=='visible');
  }
  const node=(id:number)=>id===BODY?document.body:id===ROOT?document.documentElement:nodes.get(id);
  const id=(el:Element|null)=>el===document.body?BODY:el===document.documentElement?ROOT:Number(el?.getAttribute(patchKey)??0);
  const plays=installPlays({node,id,send,files});
  const measures=stage?undefined:installMeasures({node,id,send,plain,animations:plays.found});
  // The page asks when it wants to know. It does not have to be told of every place.
  let exact=false;
  let head='',last='',layout=false,lastPatchMeasure=-1e3;
  let styles:Node[]=[];
  // A sheet that is as it was stays in place. A link that is taken out and put
  // back loads again, and until then the page stands without its styles.
  function syncStyles(fresh:Node[]){
    let from=0;
    const next=fresh.map(node=>{
      const at=styles.findIndex((old,i)=>i>=from&&old.isEqualNode(node));
      if(at<0)return node;
      from=at+1;
      return styles[at];
    });
    for(const old of styles)if(!next.includes(old))old.parentNode?.removeChild(old);
    let before:Node=sheet;
    for(const node of Array.from(next).reverse()){
      if(node.parentNode!==document.head||node.nextSibling!==before)document.head.insertBefore(node,before);
      before=node;
    }
    styles=next;
  }
  // Chromium before 128 reports boxes inside a CSS `zoom` in unzoomed pixels, and
  // pages zoom a dialog to fit. Boxes must say where the
  // page draws a node, or the touchpad lands on its neighbour.
  let unzoomed:boolean|undefined,dprZoom=1;
  function zoomsBoxes(){
    if(unzoomed===undefined){
      const rootZ=typeof getComputedStyle==='function'?parseFloat(getComputedStyle(document.documentElement).zoom):1;
      const outer=document.createElement('div'),inner=document.createElement('div');
      outer.style.cssText='position:fixed;left:0;top:0;visibility:hidden;zoom:2';
      inner.style.cssText='width:10px;height:10px';
      outer.appendChild(inner);
      document.documentElement.appendChild(outer);
      unzoomed=inner.getBoundingClientRect().width<15;
      if(unzoomed&&rootZ>0)dprZoom=rootZ;
      outer.remove();
    }
    return !unzoomed;
  }
  if(typeof getComputedStyle==='function')zoomsBoxes();
  let trailingMeasure:ReturnType<typeof setTimeout>|null=null;
  let reflow=false;
  function measure(stylesChanged=false){
    reflow ||= stylesChanged;
    if(layout||exact)return;
    layout=true;
    requestAnimationFrame(()=>{
      layout=false;
      const boxes:number[][]=[],covered:number[]=[];
      const zooms=new Map<Element,number>(),native=zoomsBoxes();
      const zoomOf=(e:Element|null):number=>{
        if(native||!e)return 1;
        let z=zooms.get(e);
        if(z===undefined){
          const raw=parseFloat(getComputedStyle(e).zoom);
          const own=(raw>0?raw:1)/(e===document.documentElement?dprZoom:1);
          zooms.set(e,z=own*zoomOf(e.parentElement));
        }
        return z;
      };
      for(const node of all('[data-trt-id]')){
        const z=zoomOf(node),raw=node.getBoundingClientRect();
        const r={left:raw.left*z,top:raw.top*z,width:raw.width*z,height:raw.height*z};
        const id=Number(node.getAttribute('data-trt-id'));
        const sx=stage?stage.width/innerWidth:1,sy=stage?stage.height/innerHeight:1;
        const box=[id,r.left*sx,r.top*sy,r.width*sx,r.height*sy];
        // A press at its centre would land elsewhere: a dialog covers it, or CSS
        // turns its pointer events off. The game menu's touchpad skips it (hit.ts).
        if(r.width>0&&r.height>0){
          const x=r.left+r.width/2,y=r.top+r.height/2;
          let top=document.elementFromPoint(x,y);
          while(top?.shadowRoot?.elementFromPoint){
            const deeper=top.shadowRoot.elementFromPoint(x,y);
            if(!deeper||deeper===top)break;
            top=deeper;
          }
          if(!top||!node.contains(top))covered.push(id);
        }
        if(node.hasAttribute('data-trt-range')){
          const range=new Range();
          range.selectNodeContents(node);
          const tr=range.getBoundingClientRect();
          box.push(tr.left*z*sx,tr.top*z*sy,tr.width*z*sx,tr.height*z*sy);
        }
        boxes.push(box.map(n=>Math.round(n*10)/10));
      }
      const settled=styles.every(n=>n.nodeName!=='LINK'||!!(n as HTMLLinkElement).sheet);
      const key=JSON.stringify(boxes)+covered+settled;
      if(last!==key){last=key;send({type:'layout',boxes,covered,reflow,settled});}
      reflow=false;
    });
  }
  // How often a script had put something into a control when a person did.
  const turns=new WeakMap<Element,number>();
  // The page says which dialogs are modal, and in what order they stand above everything else.
  let modals:HTMLDialogElement[]=[];
  const idOf=(el:Element)=>Number(el.getAttribute('data-trt-id')??0);
  function closeModals(wanted:number[]){
    const close=(those:HTMLDialogElement[])=>{for(const el of those.reverse())el.close();};
    modals=modals.filter(el=>el.isConnected&&el.matches(':modal'));
    close(modals.filter(el=>!wanted.includes(idOf(el))));
    modals=modals.filter(el=>el.open);
    const other=modals.findIndex((el,i)=>idOf(el)!==wanted[i]);
    if(other>=0)close(modals.splice(other));
  }
  function openModals(wanted:number[]){
    // (One that was moved or made anew is not on top any more.)
    closeModals(wanted);
    for(const id of wanted.slice(modals.length)){
      const el=first<HTMLDialogElement>('dialog[data-trt-id="'+Number(id)+'"]');
      if(!el)continue;
      el.removeAttribute('open');
      el.showModal();
      modals.push(el);
    }
  }
  function focused(){
    let el=document.activeElement;
    while(el?.shadowRoot?.activeElement)el=el.shadowRoot.activeElement;
    return el;
  }
  let applying=false,asked=0;
  (globalThis as any).applyHUD=(msg:HUD)=>{
    applying=true;
    try{apply(msg);}finally{applying=false;}
  };
  function apply(msg:HUD){
    const known=msg.body===undefined?undefined:new Set(all('input,textarea'));
    if(msg.body!==undefined){
      exact=!!msg.exact;
      const newStyles=msg.head!==undefined&&head!==msg.head;
      if(newStyles&&msg.head!==undefined){
        head=msg.head;
        syncStyles(Array.from(inert(head).childNodes));
      }
      syncRoot(document.body,msg.bodyAttrs);
      syncRoot(document.documentElement,msg.htmlAttrs);
      document.body.className=msg.cls??'';
      document.body.style.cssText=files(msg.style??'');
      document.documentElement.className=msg.htmlClass??'';
      document.documentElement.style.cssText=files(msg.htmlStyle??'');
      const at=focused();
      closeModals(msg.modals??[]);
      sync(document.body,inert(msg.body));
      nodes.clear();
      const previous=new Set(roots);
      roots.length=0;
      index(document.body);
      for(const [id,markup] of msg.shadows??[]){
        const host=nodes.get(id);
        if(!host||typeof markup!=='string'||!(host instanceof HTMLElement))continue;
        let shadow:ShadowRoot;
        const known=host.shadowRoot;
        try{shadow=known??host.attachShadow({mode:'open'});}catch{continue;}
        if(!known)plays.watch(shadow);
        // Apply identical sanitization at every shadow boundary. The page
        // cannot execute scripts or register event handlers in the HUD.
        sync(shadow,inert(markup));
        index(shadow);
        roots.push(shadow);
        previous.delete(shadow);
      }
      for(const stale of previous)if(stale.host.isConnected)stale.replaceChildren();
      openModals(msg.modals??[]);
      // Opening and closing them moves the focus. In the page it has moved only if this says so.
      const now=focused();
      if(msg.focus===undefined&&now!==at){
        const same=at?.isConnected?at:at&&idOf(at)?first('[data-trt-id="'+idOf(at)+'"]'):undefined;
        if(same)(same as HTMLElement).focus();
        else (now as HTMLElement|null)?.blur();
      }
      if(stage&&msg.pointer)applyPointer(msg.pointer);
      for(const el of all<HTMLSelectElement>('select[data-trt-unselected]'))el.selectedIndex=-1;
      if(!stage){
        own.clear();
        hold();
        for(const el of [document.documentElement,document.body,...document.querySelectorAll<HTMLElement>('canvas[data-trt-surface]')])show(el);
      }
      if(trailingMeasure!==null&&typeof clearTimeout==='function'){clearTimeout(trailingMeasure);trailingMeasure=null;}
      lastPatchMeasure=Date.now();
      measure(newStyles);
    }
    let needMeasure=false,urgentMeasure=false;
    for(const patch of msg.patches??[]){
      const el=nodes.get(patch.id);
      if(!el)continue;
      if(typeof patch.text==='string'&&el.childElementCount===0&&el.textContent!==patch.text){
        el.textContent=patch.text;
        if(!stage||el.hasAttribute('data-trt-range'))needMeasure=true;
      }
      if((el instanceof HTMLInputElement||el instanceof HTMLTextAreaElement)&&!(patch.start&&known?.has(el))){
        if(patch.turn)turns.set(el,patch.turn);
        if(patch.checked!==undefined)(el as HTMLInputElement).checked=patch.checked;
        // A slider stays where it is dragged to.
        if(patch.value!==undefined&&el.value!==patch.value&&!(el.type==='range'&&el.matches(':active')))el.value=patch.value;
        if(patch.selection)el.setSelectionRange(...patch.selection);
      }
      const index=patch.choice;
      if(index!==undefined&&Number.isInteger(index)&&el instanceof HTMLSelectElement&&!el.multiple&&
         index>=-1&&index<el.options.length){
        const options=el.options;
        for(let i=0;i<options.length;i++){
          const opt=options[i];
          if(opt.hasAttribute('selected')!==(i===index))opt.toggleAttribute('selected',i===index);
        }
        if(el!==document.activeElement&&el.selectedIndex!==index)el.selectedIndex=index;
      }
      if(patch.inline && el.childNodes.length===patch.inline.length){
        for(const [i,value] of patch.inline.entries()){
          const child=el.childNodes[i];
          if(typeof value==='string'){
            if(child.nodeType===Node.TEXT_NODE&&child.nodeValue!==value)child.nodeValue=value;
          }else if(child.nodeType===Node.ELEMENT_NODE){
            const [tag,cls,text]=value,item=child as Element;
            if(item.localName!==tag||item.childElementCount)continue;
            if(item.getAttribute('class')!==cls){
              if(cls===null)item.removeAttribute('class');else item.setAttribute('class',cls);
              needMeasure=true;
            }
            if(item.textContent!==text)item.textContent=text;
          }
        }
        if(el.hasAttribute('data-trt-range'))needMeasure=true;
      }
      for(const [name,said] of Object.entries(patch.attrs??{})){
        const value=name==='style'&&said?files(said):said;
        if(!allowedAttribute(name)||el.getAttribute(name)===value)continue;
        if(value===null)el.removeAttribute(name);
        else el.setAttribute(name,value);
        if(!stage&&name==='style'&&el instanceof HTMLCanvasElement&&el.hasAttribute('data-trt-surface'))
          show(el);
        if(name==='class'||name==='hidden'||name==='aria-hidden'){needMeasure=true;urgentMeasure=true;}
        else if(name==='style'||name==='transform')needMeasure=true;
      }
    }
    if(!stage&&msg.focus!==undefined){
      asked=msg.asked??0;
      const to=msg.focus?first<HTMLElement>('[data-trt-id="'+Number(msg.focus)+'"]'):undefined;
      // (The page took it away and gave it back.)
      if(to&&to===focused()&&!msg.still)to.blur();
      if(msg.focus)to?.focus({preventScroll:msg.still});
      else if(document.activeElement instanceof HTMLElement)document.activeElement.blur();
      // The page does not see what its styles hide. Such an element does not take the focus.
      const at=focused();
      if(!at||at===document.body){if(msg.focus)send({type:'focus',target:msg.focus,node:0,focused:false,asked});}
      else if(idOf(at)!==msg.focus)send({type:'focus',target:idOf(at),node:Number(at.getAttribute(patchKey)??0),focused:true,asked});
    }
    plays.heed(msg,msg.body!==undefined);
    measures?.heed(msg,msg.body!==undefined);
    if(needMeasure){
      const now=Date.now();
      const elapsed=now-lastPatchMeasure;
      if(!stage||urgentMeasure||elapsed>=220||typeof setTimeout!=='function'){
        if(trailingMeasure!==null&&typeof clearTimeout==='function'){clearTimeout(trailingMeasure);trailingMeasure=null;}
        lastPatchMeasure=now;
        measure();
      }else if(trailingMeasure===null){
        trailingMeasure=setTimeout(()=>{
          trailingMeasure=null;
          lastPatchMeasure=Date.now();
          measure();
        },Math.max(16,220-elapsed));
        (trailingMeasure as any)?.unref?.();
      }
    }
    for(const [id,src] of msg.images??[]){
      const canvas=first<HTMLCanvasElement>('canvas[data-trt-id="'+Number(id)+'"]');
      if(!canvas||!src.startsWith('data:image/'))continue;
      const img=new Image();
      img.onload=()=>{
        const sized=canvas.hasAttribute('width')&&canvas.hasAttribute('height')&&
          Math.abs(canvas.width*img.naturalHeight-canvas.height*img.naturalWidth)<=Math.max(canvas.width,canvas.height);
        if(!sized&&img.naturalWidth>0&&img.naturalHeight>0&&(canvas.width!==img.naturalWidth||canvas.height!==img.naturalHeight)){
          canvas.width=img.naturalWidth;
          canvas.height=img.naturalHeight;
        }
        const ctx=canvas.getContext('2d');
        ctx?.clearRect(0,0,canvas.width,canvas.height);
        ctx?.drawImage(img,0,0,canvas.width,canvas.height);
      };
      img.src=src;
    }
  }
  const remeasure=()=>{if(!stage)hold();measure(true);};
  addEventListener('resize',remeasure);
  // The page's own load is told to the window. That of a sheet or a picture comes as far as the document.
  addEventListener('load',remeasure);
  document.addEventListener('load',remeasure,true);
  document.fonts?.addEventListener?.('loadingdone',remeasure);
  if(!stage){
    addEventListener('scroll',()=>measure(),true);
  }
  const selected=(el:any)=>el.selectionStart==null?undefined:[el.selectionStart,el.selectionEnd,el.selectionDirection];
  // A box is on before the listeners of its click run.
  document.addEventListener('click',e=>{
    const el=(e.composedPath?.()[0]??e.target) as Element;
    // The page does what a click on these does (actions.ts), and answers with what it has changed.
    if(target(el))e.preventDefault();
    if(el instanceof HTMLInputElement&&/^(?:checkbox|radio)$/.test(el.type))
      send({type:'form',event:'click',target:Number(el.getAttribute('data-trt-id')??0),turn:turns.get(el),checked:el.checked});
  },true);
  document.addEventListener('selectionchange',()=>{
    let el:any=document.activeElement;
    while(el?.shadowRoot?.activeElement)el=el.shadowRoot.activeElement;
    const selection=el&&/^(?:INPUT|TEXTAREA)$/.test(el.nodeName)?selected(el):undefined;
    if(selection)send({type:'form',event:'select',target:Number(el.getAttribute('data-trt-id')??0),turn:turns.get(el),selection});
  });
  for(const event of ['input','change']){
    document.addEventListener(event,e=>{
      const el=(e.composedPath?.()[0]??e.target) as HTMLInputElement;
      if(!el?.matches('input,select,textarea'))return;
      const edit=!stage&&e instanceof InputEvent?{
        data:e.data?.slice(0,16384)??null,inputType:e.inputType,isComposing:e.isComposing,
      }:undefined;
      send({type:'form',event,target:Number(el.getAttribute('data-trt-id')??0),turn:turns.get(el),edit,
        selectedIndex:el instanceof HTMLSelectElement?el.selectedIndex:undefined,
        value:el.value.slice(0,16384),selection:selected(el),checked:/^(checkbox|radio)$/.test(el.type)?el.checked:undefined});
    },true);
  }
  // Nothing is sent from here, and no dialog closes by itself.
  for(const event of ['submit','cancel'])document.addEventListener(event,e=>e.preventDefault(),true);
  return {
    /** Whether the view is doing what the page said: what comes of it is no news to the page. */
    applying:()=>applying,
    /** Which of the page's requests for the focus was the last to arrive. */
    asked:()=>asked,
    answer:measures?.answer,
  };
}
