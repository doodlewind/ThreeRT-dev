// A transparent CSS view with no game script or Java interface. Only styles,
// text, inert presentation elements and input geometry cross this boundary.
import {BODY,ROOT,SHEETS,rootSelector,patchKey,type Patch} from './changes.ts';
import {target} from './actions.ts';
import {installMeasures} from './measure.ts';
import {installPlays} from './plays.ts';
import {toView} from './address.ts';
import type {Asked} from './layout.ts';
interface HUD extends Asked {pointer?:'coarse'|'fine';bodyAttrs?:Record<string,string>;htmlAttrs?:Record<string,string>;patches?:Patch[];images?:Array<[number,string]>;head?:string;body?:string;cls?:string;style?:string;htmlClass?:string;htmlStyle?:string;focus?:number;asked?:number;still?:boolean;modals?:number[];exact?:boolean;}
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
  /** The value that an attribute of the page has here. Without one it stays out: it would run something, lead away or take the focus. */
  function clean(el:Element,name:string,value:string|null){
    if(value===null||/^on|^(?:nonce|srcdoc|target|action|formaction|contenteditable|autofocus|ping)$/i.test(name)||
      /href$/i.test(name)&&!['link','use'].includes(el.localName)||/^\s*(javascript|vbscript):/i.test(value))return null;
    return /^(?:src|srcset|(?:xlink:)?href|style)$/i.test(name)?files(value):value;
  }
  const SVG='http://www.w3.org/2000/svg',XLINK='http://www.w3.org/1999/xlink';
  function parse(markup:string,parent?:Node):DocumentFragment|Element{
    const t=document.createElement('template');
    if(!(parent instanceof Element&&parent.namespaceURI===SVG)){
      t.innerHTML=markup;
      return t.content;
    }
    const like=t.content.ownerDocument.createElementNS(SVG,parent.localName);
    like.innerHTML=markup;
    return like;
  }
  /** What markup of the page makes in `parent`. */
  function inert(markup:string,parent?:Node):Node[]{
    const into=parse(markup,parent);
    for(const el of into.querySelectorAll(denied))el.remove();
    for(const el of into.querySelectorAll('*')){
      if(!stage&&el instanceof HTMLInputElement&&el.type==='file'){el.remove();continue;}
      for(const attr of Array.from(el.attributes)){
        const value=clean(el,attr.name,attr.value);
        if(value===null)el.removeAttribute(attr.name);else if(value!==attr.value)attr.value=value;
      }
      if(el.localName==='style')el.textContent=files(el.textContent!);
    }
    return Array.from(into.childNodes);
  }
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
  // `next` has elements that are here already, and new nodes.
  function sync(parent:Node,next:Node[]){
    const at=new Map<Node|undefined,number>(Array.from(parent.childNodes,(old,i)=>[old,i])),same=next.map(fresh=>{
      const known=nodes.get(id(fresh));
      return known?.nodeName===fresh.nodeName?known:undefined;
    });
    const still=rising(same.map(known=>at.get(known)??-1)),kept=new Set<Node|undefined>(same),changed:[old:Node,fresh:Node][]=[];
    let child=parent.firstChild;
    const drop=()=>{const old=child!;child=old.nextSibling;if(!kept.has(old))parent.removeChild(old);};
    next.forEach((fresh,i)=>{
      const known=same[i];
      if(known){
        if(still.has(i))while(child!==known)drop();
        if(child===known)child=known.nextSibling;else parent.insertBefore(known,child);
        if(known!==fresh)changed.push([known,fresh]);
      }else if(!child||kept.has(child)){
        parent.insertBefore(fresh,child);
        index(fresh);
      }else{
        const old=child;
        child=old.nextSibling;
        // On the handheld a new element may continue one that the page has no more. It must not inherit entered text or a place on top.
        if(old.nodeName===fresh.nodeName&&(id(old)===id(fresh)||stage&&!/^(?:INPUT|TEXTAREA|DIALOG)$/.test(old.nodeName)&&!(old as Element).shadowRoot))changed.push([old,fresh]);
        else{
          parent.replaceChild(fresh,old);
          index(fresh);
        }
      }
    });
    while(child)drop();
    // (What is in one of them may come from another.)
    for(const [old,fresh] of changed)morph(old,fresh);
  }
  function morph(old:Node,fresh:Node){
    if(!(old instanceof Element&&fresh instanceof Element)){
      if(old.nodeValue!==fresh.nodeValue)old.nodeValue=fresh.nodeValue;
      return;
    }
    for(const {name} of Array.from(old.attributes))if(!fresh.hasAttribute(name))put(old,name,null);
    for(const {name,value} of Array.from(fresh.attributes))put(old,name,value);
    // Read form defaults before sync moves the fresh children.
    const choice=fresh instanceof HTMLSelectElement?fresh.selectedIndex:-1;
    sync(old,Array.from(fresh.childNodes));
    if(old instanceof HTMLSelectElement&&old!==document.activeElement)old.selectedIndex=choice;
  }
  /** Gives an element the attribute that it has in the page, and says whether it had another. */
  function put(el:Element,name:string,value:string|null){
    if(name==='style'&&own.has(el)?own.get(el)===(value??''):el.getAttribute(name)===value)return false;
    if(name===patchKey){
      if(nodes.get(id(el))===el)nodes.delete(id(el));
      if(value)nodes.set(Number(value),el);
    }
    if(value===null)el.removeAttribute(name);
    else if(name.startsWith('xlink:'))el.setAttributeNS(XLINK,name,value);
    else el.setAttribute(name,value);
    if(name==='style'&&own.has(el))show(el);
    if(name==='data-trt-surface')surface(el);
    return true;
  }
  function syncRoot(el:Element,attributes:Record<string,string>={},cls='',style=''){
    for(const {name} of Array.from(el.attributes))if(rootSelector(name)&&!Object.hasOwn(attributes,name))put(el,name,null);
    for(const [name,value] of Object.entries(attributes))if(rootSelector(name)&&typeof value==='string')put(el,name,value);
    put(el,'class',cls||null);
    put(el,'style',files(style)||null);
    if(!stage&&!own.has(el))show(el);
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
  let roots:ShadowRoot[]=[];
  function* all<T extends Element=Element>(selector:string):Generator<T>{
    for(const scope of [document,...roots])yield* scope.querySelectorAll<T>(selector);
  }
  function first<T extends Element=Element>(selector:string):T|undefined{
    for(const scope of [document,...roots]){
      const match=scope.querySelector<T>(selector);
      if(match)return match;
    }
  }
  /** Knows what has come. */
  function index(top:Node){
    if(top instanceof Element)for(const el of [top,...top.querySelectorAll('*')]){
      if(id(el))nodes.set(id(el),el);
      if(el.hasAttribute('data-trt-surface'))surface(el);
    }
  }
  /** Forgets what has gone. */
  function sweep(){
    for(const [id,el] of nodes)if(!el.isConnected)nodes.delete(id);
    for(const el of own.keys())if(!el.isConnected)own.delete(el);
    roots=roots.filter(root=>root.host.isConnected);
  }
  /** The shadow tree of an element that has one in the page. */
  function shadowOf(host:Element){
    if(host.shadowRoot)return host.shadowRoot;
    // (Not every element can have one.)
    try{host.attachShadow({mode:'open'});}catch{return;}
    plays.watch(host.shadowRoot!);
    roots.push(host.shadowRoot!);
    return host.shadowRoot!;
  }
  // What the page's own styles say of an element that this view shows in another way.
  const quiet=document.createElement('style');
  quiet.textContent='html,body,canvas[data-trt-surface]{transition:none!important}';
  const own=new Map<Element,string>();
  /** The window shows through these, and none of them scrolls. */
  function show(el:Element){
    own.set(el,el.getAttribute('style')??'');
    const {style}=el as HTMLElement;
    if(el.localName==='canvas')style.setProperty('opacity','0','important');
    else style.setProperty('background','transparent','important');
  }
  /** The window's canvas is one of these, and another element may take its place. */
  function surface(el:Element){
    if(stage||el.localName!=='canvas')return;
    const given=own.get(el);
    own.delete(el);
    if(given!==undefined)el.setAttribute('style',given);
    if(el.hasAttribute('data-trt-surface'))show(el);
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
  const id=(el:Node|null)=>el===document.body?BODY:el===document.documentElement?ROOT:el instanceof Element?Number(el.getAttribute(patchKey)??0):0;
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
    // (Whether one is open at all is an attribute like another.)
    const close=(those:HTMLDialogElement[])=>{for(const el of those.reverse()){el.close();el.setAttribute('open','');}};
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
  // What changes neither the place nor the size of anything. (On the handheld each measurement costs a frame.)
  const QUIET=/^(?:title|alt|disabled|inert|value|max|aria-(?:label|pressed|value[a-z]+)|opacity|stroke-dashoffset|d|fill|stroke|data-trt-.*)$/;
  let wanted:number[]=[],pointer:HUD['pointer'];
  function apply(msg:HUD){
    const whole=msg.body!==undefined,patches=msg.patches??[],at=focused();
    const known=patches.some(patch=>patch.start)?new Set(all('input,textarea')):undefined;
    // What of the page is another now: its sheets, its elements, or something about its root or its body.
    let styled=false,built=whole,rooted=whole;
    // What is to be measured again, and whether it can wait.
    let moved=false,urgent=whole;
    wanted=msg.modals??wanted;
    closeModals(wanted);
    if(msg.head!==undefined&&head!==msg.head){
      head=msg.head;
      syncStyles(inert(head));
      styled=rooted=urgent=true;
    }
    if(whole){
      exact=!!msg.exact;
      pointer=msg.pointer;
      syncRoot(document.body,msg.bodyAttrs,msg.cls,msg.style);
      syncRoot(document.documentElement,msg.htmlAttrs,msg.htmlClass,msg.htmlStyle);
      sync(document.body,inert(msg.body!));
    }
    for(const patch of patches){
      const el=node(patch.id);
      if(!el)continue;
      const into=patch.shadow?shadowOf(el):el;
      if(patch.children&&into){
        // Apply identical sanitization at every shadow boundary. The page
        // cannot execute scripts or register event handlers in the HUD.
        sync(into,patch.children.flatMap(child=>typeof child==='string'?inert(child,into):nodes.get(child)??[]));
        built=urgent=true;
      }
      if(typeof patch.text==='string'&&(el.firstElementChild||el.textContent!==patch.text)){
        if(el.firstElementChild)built=urgent=true;
        el.textContent=patch.text;
        if(!stage||el.hasAttribute('data-trt-range'))moved=true;
      }
      for(const [name,said] of Object.entries(patch.attrs??{})){
        const root=patch.id<0;
        if(root&&!rootSelector(name)&&name!=='class'&&name!=='style'||!put(el,name,clean(el,name,said))||QUIET.test(name))continue;
        rooted||=root;
        moved=true;
        if(name!=='style'&&name!=='transform')urgent=true;
      }
      // (A slider takes no value that is past its end.)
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
    }
    if(built)sweep();
    openModals(wanted);
    // Opening and closing them moves the focus, and so does what comes and goes. In the page it has moved only if this says so.
    const now=focused();
    if(msg.focus===undefined&&now!==at){
      const same=at?.isConnected?at:at&&idOf(at)?first('[data-trt-id="'+idOf(at)+'"]'):undefined;
      if(same)(same as HTMLElement).focus();
      else (now as HTMLElement|null)?.blur();
    }
    if(stage&&pointer&&(styled||built))applyPointer(pointer);
    if(!stage&&rooted)hold();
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
    plays.heed(msg,built);
    measures?.heed(msg,built);
    if(moved||urgent){
      const now=Date.now();
      const elapsed=now-lastPatchMeasure;
      if(!stage||urgent||elapsed>=220||typeof setTimeout!=='function'){
        if(trailingMeasure!==null&&typeof clearTimeout==='function'){clearTimeout(trailingMeasure);trailingMeasure=null;}
        lastPatchMeasure=now;
        measure(styled);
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
