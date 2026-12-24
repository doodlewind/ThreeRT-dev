// The bridge sends a complete inert snapshot when the DOM shape changes.
// Scores, meters, timers and runs can update in place. No HTML, arbitrary
// attribute names, selectors or URL-bearing attributes in a patch.
// Only text and a class on existing inert inline children can change.
type Inline = Array<string | [tag:string, cls:string|null, text:string]>;
const inlineTag = /^(span|b|strong|i|em|small|sub|sup|code|mark|s|u)$/;
export type Patch={id:number,text?:string,inline?:Inline,range?:string,choice?:number,attrs?:Record<string,string|null>};
export const patchKey='data-trt-u';
// The elements that have a style sheet.
export const SHEETS='style,link[rel~="stylesheet" i]';
// These two elements live outside the inert fragment. Carry safe presentation
// selectors only. Internal bridge IDs, handlers and URL attributes stay local.
export const rootSelector=(name:string)=>/^(?:lang|dir|id|hidden|role|aria-[a-z0-9_-]+|data-(?!trt-)[a-z0-9_.-]+)$/.test(name);
export const rootAttributes=(el:Element):Record<string,string> =>
  Object.fromEntries(Array.from(el.attributes).filter(a=>rootSelector(a.name)).map(a=>[a.name,a.value]));
export const allowedAttribute=(name:string)=>/^(style|class|hidden|disabled|aria-hidden|aria-pressed|transform|opacity|stroke-dashoffset|d|fill|stroke)$/.test(name);
export const rangeValue=(s:unknown):s is string=>typeof s==='string'&&s.length<=40&&
  /^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/.test(s)&&Number.isFinite(Number(s));

function singleChoice(select:Element){
  if(select.localName!=='select'||select.hasAttribute('multiple'))return -1;
  const active=(select as HTMLSelectElement).selectedIndex;
  if(Number.isInteger(active))return active;
  let index=-1,i=0;
  for(let option=select.firstElementChild;option;option=option.nextElementSibling,i++){
    if(option.localName!=='option')return -1;
    if(option.hasAttribute('selected')){
      if(index!==-1||option.getAttribute('selected')!=='')return -1;
      index=i;
    }
  }
  return index;
}

// Linkedom omits empty style and class attributes when serializing a snapshot.
// Keep [class] and [style] selectors identical on both delivery paths.
function attribute(el:Element,name:string){
  const value=el.getAttributeNode(name)?.value??null;
  return !value&&(name==='class'||name==='style')?null:value;
}

// An innerHTML assignment can replace every node without changing the
// shape. Diff short flat text runs, never transmit markup or create nodes.
export function inlineText(el:Element):Inline|undefined {
  if (!el.firstElementChild || el.childNodes.length > 16 ||
      !/^(div|p|li|span|section|aside|button|label|h[1-6])$/.test(el.localName)) return;
  const result:Inline=[];
  for(let child=el.firstChild;child;child=child.nextSibling){
    if(child.nodeType===3){ result.push(child.nodeValue??''); continue; }
    const item=child as Element;
    if(!inlineTag.test(item.localName)||item.namespaceURI!=='http://www.w3.org/1999/xhtml'||
       item.firstChild&&(item.firstChild!==item.lastChild||item.firstChild.nodeType!==3))return;
    for(const a of item.attributes)if(a.name!=='class'&&a.name!==patchKey)return;
    result.push([item.localName,attribute(item,'class'),item.textContent??'']);
  }
  return result;
}

function tag(run:Inline[number]){return typeof run==='string'?'':run[0];}

export class OverlayChanges {
  private ids=new WeakMap<Element,number>();
  // Desktop events can arrive one snapshot late. Keep a stable id while
  // a node lives and never route a stale click to its replacement.
  private nextId=0;
  private nodes?:Map<number,Element>;
  node(id:number){return this.nodes?.get(id);}
  private owners=new WeakMap<Node,Element>();
  private changes=new Map<Element,Set<string>>();
  private previous=new WeakMap<Element,Map<string,string|null>>();
  private runs=new WeakMap<Element,Inline>();
  private inlineOwners=new WeakMap<Element,Element>();
  private addedSinceFlush=new WeakSet<Node>();
  private styles=new Map<Element,{attr:Attr,value:string}>();
  private full=true;
  private body:Element;
  private observer:MutationObserver;
  private root:Element;
  // Shadow DOM is not a child subtree of the host. Keep the same private
  // element id space for snapshots, incremental patches and hit testing.
  readonly shadows:ShadowRoot[]=[];
  private *elements(){
    this.shadows.length=0;
    const queue:Array<Element|ShadowRoot>=[this.body];
    for(const root of queue)for(const el of root.querySelectorAll('*')){
      if(el.shadowRoot){
        this.shadows.push(el.shadowRoot);
        queue.push(el.shadowRoot);
      }
      yield el;
    }
  }
  generation=1;
  constructor(doc:Document, Observer:typeof MutationObserver, eventTargets=false){
    if(eventTargets)this.nodes=new Map();
    this.body=doc.body;
    this.root=doc.documentElement;
    this.observer=new Observer(items=>this.collect(items));
    this.watch();
  }
  private watch(){
    const config={subtree:true,attributes:true,childList:true,characterData:true};
    this.observer.observe(this.root,config);
    for(const shadow of this.shadows)this.observer.observe(shadow,config);
  }
  // Linkedom updates the backing Attr directly on subsequent style.left etc.
  // writes. MutationObserver only sees the first assignment. Sample the small
  // set of live style attributes at HUD cadence, including unchanged frames.
  private pollStyles(){
    if(!this.full)for(const [el,item] of this.styles){
      if(item.attr.value!==item.value)this.note(el,'style');
    }
  }
  private trackStyle(el:Element){
    const attr=el.getAttributeNode('style');
    if(attr)this.styles.set(el,{attr,value:attr.value});
    else this.styles.delete(el);
  }
  get dirty(){if(!this.changes.size)this.pollStyles();return this.full||this.changes.size>0;}
  invalidate(){this.full=true;this.generation++;}
  // Live selection can change without a mutation of the default attribute.
  choices:Patch[]=[];
  selection(el:HTMLSelectElement){this.note(el,'choice');}
  private note(element:Element|undefined,field:string){
    const parent=element&&this.inlineOwners.get(element);
    if(parent){
      if(field&&field!=='class'){this.full=true;return;}
      element=parent;field='';
    }
    if(!element||!this.ids.has(element)){this.full=true;return;}
    let fields=this.changes.get(element);
    if(!fields){fields=new Set();this.changes.set(element,fields);}
    fields.add(field);
  }
  private child(node:Node){
    const ephemeral=!node.isConnected&&this.addedSinceFlush.has(node);
    if(node.nodeType!==3){
      const span=node as Element,parent=span.parentElement,old=this.inlineOwners.get(span);
      // Ephemeral layout-measurement nodes inserted after the last snapshot/flush
      // and already detached leave the live DOM identical to before.
      if(ephemeral&&!old&&!parent&&!this.ids.has(span))return;
      if(!inlineTag.test(span.localName)||(!old&&this.ids.has(span))||
         (parent&&(!this.runs.has(parent)||(old&&old!==parent)))||(!old&&!parent)){
        this.full=true;return;
      }
      if(old&&old!==parent)this.note(old,'');
      if(parent){this.inlineOwners.set(span,parent);this.note(parent,'');}
      return;
    }
    // Linkedom reports the observed root as the childList target and
    // detached nodes have no parent. Remember the previous owner of each
    // visible text node. Intermediate values in the same turn can disappear.
    const old=this.owners.get(node),current=node.parentElement;
    if(ephemeral&&!old&&!current)return;
    if(old&&old!==current)this.note(old,'');
    if(current){
      this.owners.set(node,current);
      this.note(current,'');
    }
  }
  private collect(items:MutationRecord[]){
    if(items.length)this.generation++;
    for(const change of items){
      if(change.type==='childList'){
        for(const node of change.addedNodes)this.addedSinceFlush.add(node);
      }
    }
    for(const change of items){
      if(this.full)return;
      if(change.type==='attributes'){
        const name=change.attributeName??'';
        const el=change.target as Element;
        // The timeline and single-choice menus are live form controls.
        // Use typed values, never admit arbitrary form attributes in attrs.
        if(name==='value'&&el.localName==='input'&&el.getAttribute('type')==='range'){
          this.note(el,'range');continue;
        }
        if(name==='selected'&&el.localName==='option'&&el.parentElement?.localName==='select'){
          this.note(el.parentElement,'choice');continue;
        }
        if(!allowedAttribute(name)){this.full=true;return;}
        this.note(el,name);
      }else if(change.type==='childList'){
        for(const node of change.removedNodes)this.child(node);
        for(const node of change.addedNodes)this.child(node);
      }else this.child(change.target);
    }
  }
  // Call with the observer detached so assigning private lookup keys does
  // not produce a second, spurious snapshot.
  snapshot(prepare:()=>void) {
    this.observer.disconnect();
    try{
      this.body=this.root.ownerDocument.body;
      // Discover roots before measuring press targets. A shadow host can
      // itself be inside a shadow tree.
      const elements=Array.from(this.elements());
      prepare();
      const previousIds=this.ids;
      this.ids=new WeakMap();
      this.nodes?.clear();
      this.owners=new WeakMap();
      this.previous=new WeakMap();
      this.inlineOwners=new WeakMap();
      this.runs=new WeakMap();
      this.addedSinceFlush=new WeakSet();
      this.styles.clear();
      this.trackStyle(this.root);this.trackStyle(this.body);
      this.choices=[];
      let index=0;
      for(const el of elements){
        if(/^(?:script|style|meta|link|iframe|object|embed|template|audio|video|foreignobject|textarea|option)$/i.test(el.localName))continue;
        const n=this.nodes?(previousIds.get(el)??++this.nextId):++index;
        this.ids.set(el,n);
        this.nodes?.set(n,el);
        // A snapshot serializes defaultSelected. Send the current selection
        // with it, including on a newly created HUD after a reconnect.
        if(el.localName==='select'&&!el.hasAttribute('multiple')){
          const choice=(el as HTMLSelectElement).selectedIndex;
          if(Number.isInteger(choice))this.choices.push({id:n,choice});
        }
        if(el.getAttribute(patchKey)!==String(n))el.setAttribute(patchKey,String(n));
        this.trackStyle(el);
        const runs=inlineText(el);
        if(runs){
          this.runs.set(el,runs);
          for(const child of el.children)this.inlineOwners.set(child,el);
        }
        for(const child of el.childNodes)if(child.nodeType===3)this.owners.set(child,el);
      }
      this.changes.clear();this.full=false;this.generation++;
    }finally{this.watch();}
  }
  take():Patch[]|null{
    this.pollStyles();
    if(this.full)return null;
    const patches:Patch[]=[];
    for(const [el,fields] of this.changes){
      const id=this.ids.get(el);
      if(!id||!el.isConnected||el.getAttribute(patchKey)!==String(id))return null;
      let last=this.previous.get(el);
      if(!last){last=new Map();this.previous.set(el,last);}
      const patch:Patch={id};
      for(const field of fields){
        if(field==='range'){
          const value=el.getAttribute('value');
          if(el.localName!=='input'||el.getAttribute('type')!=='range'||!rangeValue(value))return null;
          patch.range=value;continue;
        }
        if(field==='choice'){
          const index=singleChoice(el);
          if(index<0)return null;
          patch.choice=index;continue;
        }
        if(field==='style')this.trackStyle(el);
        if(!field&&this.runs.has(el)){
          const before=this.runs.get(el)!,next=inlineText(el);
          if(!next||before.length!==next.length||next.some((v,i)=>tag(v)!==tag(before[i])))return null;
          for(const item of el.children){
            // A new desktop event target needs a fresh snapshot and key.
            if(this.nodes&&!this.ids.has(item))return null;
            if(item.hasAttribute(patchKey)&&(!this.ids.has(item)||item.getAttribute(patchKey)!==String(this.ids.get(item))))return null;
          }
          if(next.some((v,i)=>{
            const old=before[i];
            return typeof v==='string'||typeof old==='string'?v!==old:v[1]!==old[1]||v[2]!==old[2];
          }))patch.inline=next;
          this.runs.set(el,next);
          continue;
        }
        if(!field&&el.childElementCount!==0)return null;
        const value=field?attribute(el,field):el.textContent??'';
        if(last.has(field)&&last.get(field)===value)continue;
        if(field)(patch.attrs??={})[field]=value;
        else patch.text=value??'';
        last.set(field,value);
      }
      if(patch.text!==undefined||patch.inline||patch.attrs||patch.range!==undefined||patch.choice!==undefined)
        patches.push(patch);
    }
    this.changes.clear();
    this.addedSinceFlush=new WeakSet();
    return patches;
  }
}
