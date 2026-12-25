// The window's own canvas as an element of the page. A renderer that made no canvas draws on it (webgpu/js,
// WindowGpuCanvas); once the page has put it somewhere, presses arrive at it, and a page asks their target what it would
// ask any element: closest(), tagName, classList. It is no node of the document's tree, which would look for children in
// it, so what an element knows is kept by one that stands beside the tree.

const READ=['nodeName','tagName','localName','namespaceURI','classList','dataset','children','childNodes','childElementCount','firstChild','lastChild','firstElementChild','lastElementChild','textContent','innerHTML'];
const WRITE=['id','className','title'];
const CALL=['getAttribute','getAttributeNames','setAttribute','removeAttribute','hasAttribute','toggleAttribute','querySelector','querySelectorAll','getElementsByTagName','getElementsByClassName'];

export function windowCanvasElement(canvas:any,doc:any){
  const like=doc.createElement('canvas');
  for(const [name,value] of canvas.attributes??[])like.setAttribute(name,value);
  if(canvas.id)like.id=canvas.id;
  const add=(name:string,d:PropertyDescriptor)=>Object.defineProperty(canvas,name,{configurable:true,...d});
  for(const name of READ)add(name,{get:()=>like[name]});
  for(const name of WRITE)add(name,{get:()=>like[name]??'',set:(value:unknown)=>{like[name]=String(value);}});
  for(const name of CALL)add(name,{value:(...a:unknown[])=>like[name](...a),writable:true});
  add('attributes',{get:()=>like.attributes});
  // Selectors look at what the element is and at what it lies in ("#app canvas").
  const matches=(selector:string)=>{
    like.parentNode=canvas.parentNode??null;
    try{return like.matches(selector);}finally{like.parentNode=null;}
  };
  add('matches',{value:matches,writable:true});
  add('closest',{value:(selector:string)=>matches(selector)?canvas:canvas.parentNode?.closest?.(selector)??null,writable:true});
  add('contains',{value:(node:unknown)=>node===canvas,writable:true});
  add('parentElement',{get:()=>canvas.parentNode?.nodeType===1?canvas.parentNode:null});
  add('getClientRects',{value:()=>[canvas.getBoundingClientRect()],writable:true});
  if(!canvas.blur)add('blur',{value(){},writable:true});
  canvas._eventParent=()=>canvas.parentNode??doc;
}
