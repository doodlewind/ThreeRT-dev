import type {State} from './controls.ts';
// What the view has not heard of yet. A new view is given the whole page once, as inert markup. After that it is told
// what has changed and nothing else: the attributes and the text of an element, and which children it has now.
export type Patch={id:number,
  /** It has this text, and no elements. */
  text?:string,
  /** Its children in their order: the number of one that is still as the view knows it, or the markup of what has come. */
  children?:(number|string)[],
  /** These are the children of its shadow tree. */
  shadow?:true,
  attrs?:Record<string,string|null>,choice?:number,
  // What a control has now goes beside its attributes, which only say what it starts with. `start` is for a control
  // that is new to the view: one that is there already has it, or something a person has entered since.
  // `turn` comes back with what a person enters (controls.ts).
  value?:string,checked?:boolean,turn?:number,start?:true,selection?:[number,number,'forward'|'backward'|'none']};
export const patchKey='data-trt-u';
// The elements that have a style sheet.
export const SHEETS='style,link[rel~="stylesheet" i]';
// These two elements live outside the inert fragment. Carry safe presentation
// selectors only. Internal bridge IDs, handlers and URL attributes stay local.
export const rootSelector=(name:string)=>/^(?:lang|dir|id|hidden|role|aria-[a-z0-9_-]+|data-(?!trt-)[a-z0-9_.-]+)$/.test(name);
export const rootAttributes=(el:Element):Record<string,string> =>
  Object.fromEntries(Array.from(el.attributes).filter(a=>rootSelector(a.name)).map(a=>[a.name,a.value]));
/** The numbers of the two that every page has. */
export const BODY=-1,ROOT=-2;

// The view shows nothing of these.
const UNSEEN=/^(?:script|template|meta|iframe|object|embed|audio|video|foreignobject)$/i;
// These have no number. If one of them changes, its markup is sent again.
const NAMELESS=/^(?:style|link|option)$/,SHEET=/^(?:style|link)$/;
const unseen=(node:Node)=>node.nodeType===8||UNSEEN.test((node as Element).localName);
// What makes an element one that is pressed or measured (`Page.came`).
const ROLES=/^(?:role|tabindex|open|data-action)$/;
// Beside the names of attributes these say what of an element has changed.
const CHILDREN=' children',CHOICE=' choice',CONTROL=' control',SELECTION=' selection';

// Linkedom leaves these out of markup where they are empty. Selectors have to find the same on both ways to the view.
const written=(name:string,value:string|null|undefined)=>!value&&/^(?:id|class|style)$/.test(name)?null:value??null;

export interface Page {
  /** What a control has that its attributes do not say. */
  entered?(el:Element):State|undefined;
  /** An element is about to be written for the view, or has taken another role. */
  came?(el:Element):void;
  /** It is not in the page any more. */
  left?(el:Element):void;
}

export class OverlayChanges {
  // Desktop events can arrive late. An element keeps its number while it is
  // in the page, and a stale click never goes to what has taken its place.
  private ids=new WeakMap<Element,number>();
  private nodes=new Map<number,Element>();
  private nextId=0;
  node(id:number):Element|undefined{return id===BODY?this.root.ownerDocument.body:id===ROOT?this.root:this.nodes.get(id);}
  /** Its number, once the view has it. */
  id(el:Element){return el===this.root?ROOT:el===this.root.ownerDocument.body?BODY:this.ids.get(el)??0;}
  // Linkedom does not say where a node was that has gone. This is what the view has each node in.
  private parents=new WeakMap<Node,Node>();
  // And this is what it has of what linkedom does not report as it is: it gives the first class of an element as the
  // one before it, and tells of the first change of a style only.
  private classes=new WeakMap<Element,string|null>();
  private styles=new Map<Element,{attr:Attr,value:string}>();
  private texts=new WeakMap<Element,string>();
  /** What has changed, and what the view has of it. (`undefined`: it is told in any case.) */
  private changes=new Map<Node,Map<string,string|null|undefined>>();
  private added=new Set<Node>();
  private gone=false;
  private shadows=new Set<ShadowRoot>();
  private patches:Patch[]=[];
  /** The view has nothing yet. */
  private whole=true;
  private styled=true;
  generation=1;
  private page:Page;
  private observer:MutationObserver;
  private root:Element;
  constructor(doc:Document,Observer:typeof MutationObserver,page:Page={}){
    this.page=page;
    this.root=doc.documentElement;
    this.observer=new Observer(items=>this.collect(items));
    this.watch();
  }
  // Shadow DOM is not a child subtree of the host.
  private watch(){
    for(const root of [this.root,...this.shadows])
      this.observer.observe(root,{subtree:true,attributes:true,attributeOldValue:true,childList:true,characterData:true});
  }

  // --- what changes
  private collect(items:MutationRecord[]){
    if(items.length)this.generation++;
    // (All of the page is still to be told.)
    if(this.whole)return;
    for(const {type,target,attributeName,oldValue,addedNodes,removedNodes} of items){
      if(type==='attributes'){this.attribute(target as Element,attributeName!,oldValue);continue;}
      for(const node of addedNodes)this.added.add(node);
      // (Linkedom gives a text that is another now as one that was removed.)
      for(const node of [...removedNodes,...addedNodes]){
        if(unseen(node))continue;
        const was=this.parents.get(node),now=node.parentNode;
        if(was)this.note(was,CHILDREN);
        if(was&&was!==now)this.gone=true;
        if(now&&was!==now)this.note(now,CHILDREN);
      }
    }
  }
  private attribute(el:Element,name:string,had:string|null){
    // (The number is ours. A page that takes it away does not change the element.)
    if(name===patchKey)return;
    if(ROLES.test(name)&&this.ids.has(el))this.page.came?.(el);
    const now=el.getAttribute(name),select=name==='selected'&&el.closest('select');
    if(select&&!select.hasAttribute('multiple')){if(had!==now)this.note(select,CHOICE);}
    // (The view may have no field for a file.)
    else if(name==='type'&&had!==now&&(had==='file'||now==='file'))this.renew(el);
    else this.mark(el,name,name==='style'?this.styles.get(el)?.value??null:name==='class'?this.classes.get(el)??null:had);
    // (With another end or other steps a slider may stand somewhere else. A view that was told where follows its attribute no more.)
    if(had!==now&&(el as HTMLInputElement).type==='range'&&/^(?:min|max|step|value|type)$/.test(name))this.note(el,CONTROL);
  }
  /** `had`: what the view has of this attribute, unless something was noted of it before. */
  private mark(el:Element,name:string,had?:string|null){
    if(this.id(el)<0&&!rootSelector(name)&&name!=='class'&&name!=='style')return;
    this.note(el,name,had);
  }
  private note(at:Node,what:string,had?:string|null){
    if(at===this.root.ownerDocument.head){this.styled=true;return;}
    // Another body.
    if(at===this.root&&what===CHILDREN){this.whole=true;return;}
    if(!this.id(at as Element)&&!this.shadows.has(at as ShadowRoot))return this.renew(at);
    let all=this.changes.get(at);
    if(!all)this.changes.set(at,all=new Map());
    if(!all.has(what)||had===undefined)all.set(what,had);
  }
  /** Its markup goes to the view again, if that has it. */
  renew(node:Node){
    const parent=this.parents.get(node),name=(node as Element).localName;
    if(!parent||unseen(node))return;
    if(SHEET.test(name))this.styled=true;
    this.added.add(node);
    this.note(parent,CHILDREN);
  }
  /** What the style sheets of the page say is to be written again. */
  restyle(){this.styled=true;this.generation++;}
  /** An address that the page has means something else now. */
  readdress(url:string){
    const {body}=this.root.ownerDocument;
    this.restyle();
    for(const el of [this.root,body,...this.nodes.values()])for(const {name,value} of el.attributes)
      if(value.includes(url))this.mark(el,name);
    // (Their rules can name it where their text does not.)
    for(const scope of [body,...this.shadows])for(const el of scope.querySelectorAll(SHEETS))this.renew(el);
  }
  /** The view is a new one. */
  invalidate(){this.whole=true;this.generation++;}
  // What a control has can change without its attributes.
  selection(el:HTMLSelectElement){this.generation++;this.note(el,CHOICE);}
  control(el:Element,what:'control'|'selection'){this.generation++;this.note(el,what==='control'?CONTROL:SELECTION);}
  // Linkedom updates the backing Attr directly on subsequent style.left etc.
  // writes. Sample the small set of live style attributes at HUD cadence,
  // including unchanged frames.
  private pollStyles(){
    for(const [el,{attr,value}] of this.styles)if(attr.value!==value)this.note(el,'style',value);
  }
  private trackLook(el:Element){
    this.classes.set(el,el.getAttribute('class'));
    const attr=el.getAttributeNode('style');
    if(attr)this.styles.set(el,{attr,value:attr.value});
    else this.styles.delete(el);
  }
  get dirty(){
    if(!this.changes.size)this.pollStyles();
    return this.whole||this.styled||this.changes.size>0;
  }
  /** Hears at once of what has happened in this very turn. */
  private gather(){
    // (To take an element up can change its attributes.)
    for(let items;(items=this.observer.takeRecords()).length;)this.collect(items);
  }
  /** Whether the view has to hear of something. */
  settle(){
    this.gather();
    return this.dirty;
  }

  // --- what the view is told
  /** All that is new. `body`: the view has nothing yet, and this is what there is. `styled`: its style sheets may be others. */
  take():{body?:string,patches:Patch[],styled:boolean}{
    this.gather();
    this.pollStyles();
    const {whole,root}=this,{head,body}=root.ownerDocument;
    this.patches=[];
    if(whole||this.gone)this.sweep();
    const markup=whole?this.children(body,true).join(''):undefined;
    if(whole)for(const el of [root,body])this.trackLook(el);
    else for(const [at,all] of this.changes)this.patch(at,all);
    const styled=whole||this.styled;
    if(styled)for(const el of head.querySelectorAll(SHEETS)){
      this.parents.set(el,head);
      for(const text of el.childNodes)this.parents.set(text,el);
    }
    this.changes.clear();this.added.clear();
    this.whole=this.styled=this.gone=false;
    // (What was written here is no news.)
    this.observer.disconnect();
    this.watch();
    return {body:markup,patches:this.patches.filter(patch=>Object.keys(patch).length>1),styled};
  }
  private patch(at:Node,all:Map<string,string|null|undefined>){
    const el=(this.shadows.has(at as ShadowRoot)?(at as ShadowRoot).host:at) as Element,id=this.id(el);
    if(!id||!el.isConnected)return;
    // What is in something new goes with that.
    for(let up:Node|null=at;up;up=up.parentNode??(up as ShadowRoot).host??null)if(this.added.has(up))return;
    const patch:Patch={id};
    this.patches.push(patch);
    for(const [what,had] of all){
      if(what===CHILDREN)this.contents(el,at,patch);
      else if(what===CONTROL)Object.assign(patch,this.entry(el));
      else if(what===SELECTION)patch.selection=this.selected(el);
      else if(what===CHOICE)this.choice(el,patch);
      else{
        const value=written(what,el.getAttributeNode(what)?.value);
        if(what==='style'||what==='class')this.trackLook(el);
        if(had===undefined||written(what,had)!==value)(patch.attrs??={})[what]=value;
      }
    }
  }
  private contents(el:Element,at:Node,patch:Patch){
    if(at===el&&!el.firstElementChild){
      const text=el.textContent??'';
      for(const child of el.childNodes)this.parents.set(child,el);
      if(this.texts.get(el)!==text)patch.text=text;
      this.texts.set(el,text);
      return;
    }
    this.texts.delete(el);
    patch.children=this.children(at);
    if(at!==el)patch.shadow=true;
    if(el.localName==='optgroup'||el.localName==='select')this.start(el.closest('select')!);
  }
  /** The children of an element as the view is told of them. `anew`: it has none of them. */
  private children(of:Node,anew=false){
    const list:(number|string)[]=[];
    let markup='';
    for(const child of of.childNodes){
      this.parents.set(child,of);
      if(child.nodeType===3)markup+=child.toString();
      if(child.nodeType!==1)continue;
      const el=child as Element,id=anew||this.added.has(el)?undefined:this.ids.get(el);
      if(id){
        if(markup)list.push(markup);
        markup='';
        list.push(id);
      }else if(!unseen(el)){
        this.number(el);
        markup+=el.outerHTML;
      }
    }
    if(markup)list.push(markup);
    return list;
  }
  /** Readies an element, and what is in it, to be written. */
  private number(top:Element){
    for(const el of [top,...top.querySelectorAll('*')]){
      for(const child of el.childNodes)this.parents.set(child,el);
      if(SHEET.test(el.localName))this.styled=true;
      if(unseen(el)||NAMELESS.test(el.localName))continue;
      const id=this.ids.get(el)??++this.nextId;
      this.ids.set(el,id);
      this.nodes.set(id,el);
      if(el.getAttribute(patchKey)!==String(id))el.setAttribute(patchKey,String(id));
      this.page.came?.(el);
      this.trackLook(el);
      if(el.firstElementChild)this.texts.delete(el);else this.texts.set(el,el.textContent??'');
      this.start(el);
      if(!el.shadowRoot)continue;
      this.shadows.add(el.shadowRoot);
      const patch:Patch={id,shadow:true};
      this.patches.push(patch);
      patch.children=this.children(el.shadowRoot,true);
    }
  }
  /** Forgets what has left the page. */
  private sweep(){
    for(const [id,el] of this.nodes){
      if(el.isConnected)continue;
      this.nodes.delete(id);
      this.ids.delete(el);
      this.styles.delete(el);
      this.parents.delete(el);
      if(el.shadowRoot)this.shadows.delete(el.shadowRoot);
      this.page.left?.(el);
    }
  }

  // --- controls
  /** What a control has when it comes to the view. Its markup only has what it starts with. */
  private start(el:Element){
    const id=this.ids.get(el)!;
    if(el.localName==='select'){
      const patch:Patch={id};
      this.patches.push(patch);
      this.choice(el,patch);
    }
    if(el.localName!=='input'&&el.localName!=='textarea')return;
    const {value,checked,turn,selection}=this.page.entered?.(el)??{},put=this.changes.get(el);
    if(value!==undefined||checked!==undefined||turn)
      this.patches.push({id,...this.entry(el),...(put?.has(CONTROL)?{}:{start:true as const})});
    if(selection&&(el as HTMLInputElement).selectionStart!==null)
      this.patches.push({id,selection:this.selected(el),...(put?.has(CONTROL)||put?.has(SELECTION)?{}:{start:true as const})});
  }
  private choice(el:Element,patch:Patch){
    const choice=(el as HTMLSelectElement).selectedIndex;
    if(!el.hasAttribute('multiple')&&Number.isInteger(choice))patch.choice=choice;
  }
  private selected=(el:any):Patch['selection']=>[el.selectionStart,el.selectionEnd,el.selectionDirection];
  private entry(el:any):Partial<Patch>{
    const turn=this.page.entered?.(el)?.turn;
    return {...(/^(?:checkbox|radio)$/.test(el.type)?{checked:el.checked}:{value:el.value}),...(turn?{turn}:{})};
  }
}
