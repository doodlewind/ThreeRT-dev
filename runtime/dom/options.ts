// Linkedom models selection as a single attribute. In the HTML API the
// attribute is the default, while the current choice can differ from it.
export function installOptions(doc:Document, target:any, changed:(el:HTMLSelectElement)=>void){
  const proto=Object.getPrototypeOf(doc.createElement('option'));
  const select=Object.getPrototypeOf(doc.createElement('select'));
  const selected=new WeakMap<HTMLOptionElement,boolean>();
  const dirty=new WeakSet<HTMLOptionElement>();
  // A negative selectedIndex clears the options that exist at that time.
  // A later replacement menu can still select its first enabled option.
  const cleared=new WeakSet<HTMLOptionElement>();
  const options=(s:HTMLSelectElement)=>Array.from(s.options).filter(o=>o.localName==='option');
  const current=(o:HTMLOptionElement)=>selected.get(o)??o.hasAttribute('selected');
  function owner(o:HTMLOptionElement){
    let p=o.parentElement;
    if(p?.localName==='optgroup')p=p.parentElement;
    return p?.localName==='select'?p as HTMLSelectElement:null;
  }
  function index(s:HTMLSelectElement){
    const multiple=s.hasAttribute('multiple');
    let first=-1,chosen=-1,i=0,automatic=false;
    for(const o of s.options){
      if(o.localName!=='option')continue;
      if(!cleared.has(o))automatic=true;
      if(current(o)){
        if(multiple)return i;
        chosen=i;
      }
      if(first<0&&!o.hasAttribute('disabled')&&
        !(o.parentElement?.localName==='optgroup'&&o.parentElement.hasAttribute('disabled')))first=i;
      i++;
    }
    if(chosen>=0||multiple||!automatic||Number(s.getAttribute('size'))>1)return chosen;
    return first;
  }
  function choose(s:HTMLSelectElement,i:number){
    const entries=options(s),before=index(s);
    const clear=i<0||i>=entries.length;
    let n=0;
    for(const o of entries){
      const match=n++===i;
      selected.set(o,match);
      if(match)dirty.add(o);
      if(clear)cleared.add(o);else cleared.delete(o);
    }
    if(s.isConnected&&index(s)!==before)changed(s);
  }
  function text(el:Element):string{
    let value='';
    for(let node=el.firstChild;node;node=node.nextSibling){
      if(node.nodeType===3)value+=node.nodeValue;
      else if(node.nodeType===1&&(node as Element).localName!=='script')value+=text(node as Element);
    }
    return value;
  }
  function property(el:object,name:string,get:(this:any)=>unknown,set?:(this:any,v:any)=>void){
    Object.defineProperty(el,name,{get,set,configurable:true,enumerable:true});
  }
  property(proto,'text',function(){
    return text(this).replace(/[\t\n\f\r ]+/g,' ').replace(/^ | $/g,'');
  },function(v){this.textContent=String(v);});
  for(const name of ['value','label']){
    property(proto,name,function(){return this.getAttribute(name)??this.text;},
      function(v){this.setAttribute(name,String(v));});
  }
  property(proto,'index',function(){
    const s=owner(this);
    return s?Math.max(0,options(s).indexOf(this)):0;
  });
  property(proto,'defaultSelected',function(){return this.hasAttribute('selected');},function(v){
    if(!dirty.has(this)){
      selected.delete(this);
      cleared.delete(this);
    }
    this.toggleAttribute('selected',!!v);
  });
  property(proto,'selected',function(){
    const s=owner(this);
    return s&&!s.hasAttribute('multiple')?index(s)===this.index:current(this);
  },function(v){
    const s=owner(this);
    dirty.add(this);
    if(s&&v&&!s.hasAttribute('multiple'))return choose(s,this.index);
    selected.set(this,!!v);
    if(s?.isConnected)changed(s);
  });
  property(select,'selectedIndex',function(){return index(this);},function(i){choose(this,Number(i)|0);});
  property(select,'value',function(){
    const chosen=index(this);
    if(chosen<0)return '';
    return options(this)[chosen]?.value??'';
  },function(v){
    const value=String(v);
    choose(this,options(this).findIndex(o=>o.value===value));
  });
  property(select,'length',function(){return options(this).length;});
  property(select,'selectedOptions',function(){return options(this).filter(o=>o.selected);});
  Object.defineProperty(select,'add',{configurable:true,enumerable:true,writable:true,value(this:HTMLSelectElement,option:HTMLElement,before:HTMLElement|number|null=null){
    const at=typeof before==='number'?options(this)[before]??null:before;
    (at?.parentNode??this).insertBefore(option,at);
  }});
  function Option(label:unknown='',value?:unknown,byDefault=false,active=false){
    if(!new.target)throw new TypeError('Option requires new');
    const option=doc.createElement('option');
    const content=String(label);
    if(content)option.appendChild(doc.createTextNode(content));
    if(value!==undefined)option.value=String(value);
    if(byDefault)option.setAttribute('selected','');
    if(!!active!==!!byDefault)selected.set(option,!!active);
    return option;
  }
  Option.prototype=proto;
  target.Option=Option;
  // Back to what the page has selected.
  return (s:HTMLSelectElement)=>{
    for(const o of options(s)){
      selected.delete(o);
      dirty.delete(o);
      cleared.delete(o);
    }
    if(s.isConnected)changed(s);
  };
}
