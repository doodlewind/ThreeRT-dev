// A transparent CSS view with no game script or Java interface. Only styles,
// text, inert presentation elements and input geometry cross this boundary.
import {SHEETS,rootSelector,allowedAttribute,patchKey,type Patch} from './changes.ts';
interface HUD {pointer?:'coarse'|'fine';shadows?:Array<[number,string]>;bodyAttrs?:Record<string,string>;htmlAttrs?:Record<string,string>;patches?:Patch[];images?:Array<[number,string]>;head?:string;body?:string;cls?:string;style?:string;htmlClass?:string;htmlStyle?:string;focus?:number;}
// Only the handheld uses a fixed stage. Desktop CSS coordinates follow
// the window, including changes to the monitor backing scale.
export function installHUD(send:(msg:object)=>void,stage?:{width:number;height:number}){
  const sheet=document.createElement('style');
  sheet.textContent=[
    'html,body{background:transparent!important;overflow:hidden!important;margin:0;touch-action:none}',
    'canvas[data-trt-surface]{background:transparent!important;opacity:0!important}',
    stage?'*{-webkit-tap-highlight-color:transparent;user-select:none;-webkit-user-select:none}':''
  ].join('\n');
  document.head.appendChild(sheet);
  const denied='script,iframe,frame,object,embed,base,meta,portal,source,track,audio,video,foreignObject,template,link:not([rel~="stylesheet" i])';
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
        // new URL(relative, import.meta.url) in the guest resolves to the
        // asset host. Resolve the same path against the private view origin.
        else if(!stage&&/^(?:src|href)$/i.test(attr.name)&&attr.value.startsWith('http://localhost/'))
          attr.value=attr.value.slice('http://localhost'.length);
      }
    }
    return t.content;
  }
  // Keep matching controls/canvases alive across changes to text, timers or meters.
  // This preserves CSS animations, scrolling and captured fingers.
  function sync(parent:Node,fragment:Node){
    let child=parent.firstChild;
    for(const fresh of Array.from(fragment.childNodes)){
      if(!child){parent.appendChild(fresh);continue;}
      const old=child;
      child=old.nextSibling;
      // (Another control does not take over what was entered in this one.)
      if(old.nodeName!==fresh.nodeName||/^(?:INPUT|TEXTAREA)$/.test(old.nodeName)&&
        (old as Element).getAttribute('data-trt-id')!==(fresh as Element).getAttribute('data-trt-id')){parent.replaceChild(fresh,old);continue;}
      if(old.nodeType===Node.TEXT_NODE){
        if(old.nodeValue!==fresh.nodeValue) old.nodeValue=fresh.nodeValue;
      }else if(old instanceof Element&&fresh instanceof Element){
        if(!stage&&old.getAttribute(patchKey)!==fresh.getAttribute(patchKey)){
          parent.replaceChild(fresh,old);
          continue;
        }
        for(const a of Array.from(old.attributes))if(!fresh.hasAttribute(a.name))old.removeAttribute(a.name);
        for(const a of Array.from(fresh.attributes))if(old.getAttribute(a.name)!==a.value)old.setAttribute(a.name,a.value);
        // Read form defaults before sync moves the fresh children.
        const choice=fresh instanceof HTMLSelectElement&&!fresh.hasAttribute('data-trt-unselected')?fresh.selectedIndex:-1;
        sync(old,fresh);
        if(old instanceof HTMLSelectElement&&fresh instanceof HTMLSelectElement&&old!==document.activeElement)
          old.selectedIndex=choice;
      }
    }
    while(child){const next=child.nextSibling;parent.removeChild(child);child=next;}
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
    if(layout)return;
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
  (globalThis as any).applyHUD=(msg:HUD)=>{
    const known=msg.body===undefined?undefined:new Set(all('input,textarea'));
    if(msg.body!==undefined){
      const newStyles=msg.head!==undefined&&head!==msg.head;
      if(newStyles&&msg.head!==undefined){
        head=msg.head;
        syncStyles(Array.from(inert(head).childNodes));
      }
      syncRoot(document.body,msg.bodyAttrs);
      syncRoot(document.documentElement,msg.htmlAttrs);
      document.body.className=msg.cls??'';
      document.body.style.cssText=msg.style??'';
      document.documentElement.className=msg.htmlClass??'';
      document.documentElement.style.cssText=msg.htmlStyle??'';
      sync(document.body,inert(msg.body));
      nodes.clear();
      const previous=new Set(roots);
      roots.length=0;
      index(document.body);
      for(const [id,markup] of msg.shadows??[]){
        const host=nodes.get(id);
        if(!host||typeof markup!=='string'||!(host instanceof HTMLElement))continue;
        let shadow:ShadowRoot;
        try{shadow=host.shadowRoot??host.attachShadow({mode:'open'});}catch{continue;}
        // Apply identical sanitization at every shadow boundary. The page
        // cannot execute scripts or register event handlers in the HUD.
        sync(shadow,inert(markup));
        index(shadow);
        roots.push(shadow);
        previous.delete(shadow);
      }
      for(const stale of previous)if(stale.host.isConnected)stale.replaceChildren();
      if(stage&&msg.pointer)applyPointer(msg.pointer);
      for(const el of all<HTMLSelectElement>('select[data-trt-unselected]'))el.selectedIndex=-1;
      if(!stage){
        for(const el of [document.documentElement,document.body])
          el.style.setProperty('background','transparent','important');
        for(const el of document.querySelectorAll<HTMLElement>('canvas[data-trt-surface]'))
          el.style.setProperty('opacity','0','important');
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
      for(const [name,value] of Object.entries(patch.attrs??{})){
        if(!allowedAttribute(name)||el.getAttribute(name)===value)continue;
        if(value===null)el.removeAttribute(name);
        else el.setAttribute(name,value);
        if(!stage&&name==='style'&&el instanceof HTMLCanvasElement&&el.hasAttribute('data-trt-surface'))
          el.style.setProperty('opacity','0','important');
        if(name==='class'||name==='hidden'||name==='aria-hidden'){needMeasure=true;urgentMeasure=true;}
        else if(name==='style'||name==='transform')needMeasure=true;
      }
    }
    if(!stage&&msg.focus!==undefined){
      if(msg.focus)first<HTMLElement>('[data-trt-id="'+Number(msg.focus)+'"]')?.focus();
      else if(document.activeElement instanceof HTMLElement)document.activeElement.blur();
    }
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
  };
  const remeasure=()=>measure(true);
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
    const el=e.composedPath?.()[0]??e.target;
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
}
