import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import {DOMParser} from 'linkedom';
import {OverlayChanges,type Page} from '../../runtime/dom/changes.ts';
import {installControls} from '../../runtime/dom/controls.ts';
import {installOptions} from '../../runtime/dom/options.ts';

const page=(body:string,head='')=>new DOMParser().parseFromString(`<html><head>${head}</head><body>${body}</body></html>`,'text/html') as unknown as Document;
function fixture(body='<div id="timer">0</div><div id="bar"></div><div id="menu"><a href="/home">home</a></div>',told:Page={}) {
  const doc=page(body,'<style></style>'),batch=new OverlayChanges(doc,doc.defaultView!.MutationObserver,told);
  const first=batch.take();
  /** What is new after a turn of the page. */
  const next=async()=>{
    await Promise.resolve();
    const {body,patches}=batch.take();
    assert.equal(body,undefined,'the whole page is told once');
    assert.equal(batch.dirty,false);
    return patches;
  };
  return {doc,batch,first,next,timer:doc.getElementById('timer')!,bar:doc.getElementById('bar')!};
}

test('a new view is given the whole page, and after that only what has changed',async()=>{
  const {batch,first,next,timer}=fixture();
  assert.deepEqual(first,{styled:true,patches:[],body:'<div data-trt-u="1" id="timer">0</div><div data-trt-u="2" id="bar"></div>'+
    '<div data-trt-u="3" id="menu"><a data-trt-u="4" href="/home">home</a></div>'});
  assert.deepEqual(await next(),[]);
  timer.textContent='1';
  assert.deepEqual(await next(),[{id:1,text:'1'}]);
  batch.invalidate();
  const again=batch.take();
  assert.equal(again.body,first.body!.replace('>0<','>1<'));
  assert.deepEqual(again.patches,[]);
});
test('HUD coalesces fast text updates, keeps only the last style and does not resend a steady state',async()=>{
  const {next,timer,bar}=fixture();
  for(let n=0;n<10;n++){
    timer.textContent=String(n);
    bar.style.width=n+'%';
  }
  assert.deepEqual(await next(),[{id:1,text:'9'},{id:2,attrs:{style:'width:9%'}}]);
  timer.textContent='9';
  assert.deepEqual(await next(),[]);
  timer.textContent='';
  assert.deepEqual(await next(),[{id:1,text:''}]);
  timer.append('a','b');
  timer.firstChild!.nodeValue='2';
  assert.deepEqual(await next(),[{id:1,text:'2b'}]);
});
test('ephemeral measurement nodes appended and removed in the same turn are no news',async()=>{
  const {doc,next,timer}=fixture();
  timer.textContent='42';
  const probe=doc.createElement('div');
  probe.textContent='measure';
  doc.body.appendChild(probe);
  probe.remove();
  assert.deepEqual(await next(),[{id:1,text:'42'}]);
});
test('any attribute is told by itself, and one that has the same value again is not told',async()=>{
  const {next,timer,bar}=fixture();
  for(const name of ['title','data-state','aria-label','src','href','width','constructor','onclick']){
    bar.setAttribute(name,'a');
    assert.deepEqual(await next(),[{id:2,attrs:{[name]:'a'}}]);
    bar.setAttribute(name,'a');
    bar.setAttribute(name,'b');
    bar.setAttribute(name,'a');
    assert.deepEqual(await next(),[]);
    bar.removeAttribute(name);
    assert.deepEqual(await next(),[{id:2,attrs:{[name]:null}}]);
  }
  bar.className='first';
  timer.hidden=true;
  assert.deepEqual(await next(),[{id:2,attrs:{class:'first'}},{id:1,attrs:{hidden:''}}]);
  bar.className='first';
  timer.hidden=true;
  assert.deepEqual(await next(),[]);
  // (Markup leaves an empty class out.)
  bar.className='';
  assert.deepEqual(await next(),[{id:2,attrs:{class:null}}]);
  bar.removeAttribute('data-trt-u');
  assert.deepEqual(await next(),[]);
  bar.className='on';
  assert.deepEqual(await next(),[{id:2,attrs:{class:'on'}}]);
});
test('a label that is written again sends that label',async()=>{
  const {next,timer}=fixture();
  timer.innerHTML='Player<span class="ready"></span>';
  assert.deepEqual(await next(),[{id:1,children:['Player<span data-trt-u="5" class="ready"></span>']}]);
  timer.firstChild!.nodeValue='A<b>';
  timer.lastElementChild!.textContent='9';
  assert.deepEqual(await next(),[{id:1,children:['A&lt;b&gt;',5]},{id:5,text:'9'}]);
  timer.innerHTML='<b>High</b> score <em>5</em>';
  assert.deepEqual(await next(),[{id:1,children:['<b data-trt-u="6">High</b> score <em data-trt-u="7">5</em>']}]);
  timer.textContent='8';
  assert.deepEqual(await next(),[{id:1,text:'8'}]);
});
test('a list sends the entries that are new, and the numbers of the others',async()=>{
  const {doc,batch,next}=fixture('<ul><li>a</li><li>b</li><li>c</li></ul><p></p>');
  const list=doc.querySelector('ul')!,[a,b,c]=list.children,entry=doc.createElement('li');
  entry.innerHTML='<i>d</i>';
  b.remove();
  list.prepend(entry);
  assert.deepEqual(await next(),[{id:1,children:['<li data-trt-u="6"><i data-trt-u="7">d</i></li>',2,4]}]);
  assert.equal(batch.node(3),undefined,'one that has gone has no number any more');
  // What has changed in an entry that moves goes with its markup.
  a.textContent='A';
  list.append(a);
  assert.deepEqual(await next(),[{id:1,children:[6,4,'<li data-trt-u="2">A</li>']}]);
  // Nobody hears of what happens to one that is not in the page.
  c.remove();
  c.className='late';
  c.append(doc.createElement('b'));
  doc.querySelector('p')!.append(c);
  assert.deepEqual(await next(),[{id:1,children:[6,2]},{id:5,children:['<li class="late" data-trt-u="4">c<b data-trt-u="8"></b></li>']}]);
  b.append(' again');
  list.replaceChildren(b,a);
  assert.deepEqual(await next(),[{id:1,children:['<li data-trt-u="9">b again</li><li data-trt-u="2">A</li>']}]);
});
test('what the view shows nothing of is not told',async()=>{
  const {doc,next}=fixture('<div><p>a</p></div>');
  for(const name of ['script','template','audio','iframe']){
    const el=doc.createElement(name);
    doc.querySelector('div')!.append(el,doc.createComment('x'));
    el.setAttribute('src','b');
    assert.deepEqual(await next(),[],name);
    el.remove();
    assert.deepEqual(await next(),[],name);
  }
  doc.querySelector('div')!.append(doc.createElement('script'),'text');
  assert.deepEqual(await next(),[{id:1,children:[2,'text']}]);
});
test('a HUD style remains live after the first mutation and through removal and reset',async()=>{
  const {doc,batch,next,bar}=fixture();
  bar.style.left='1px';
  assert.deepEqual(await next(),[{id:2,attrs:{style:'left:1px'}}]);
  bar.style.left='2px';
  assert.equal(batch.dirty,true);
  assert.deepEqual(await next(),[{id:2,attrs:{style:'left:2px'}}]);
  // (Linkedom has not told of the change between, so that both of these have the same text.)
  bar.style.left='3px';
  bar.setAttribute('style','left:3px');
  assert.deepEqual(await next(),[{id:2,attrs:{style:'left:3px'}}]);
  bar.removeAttribute('style');
  assert.deepEqual(await next(),[{id:2,attrs:{style:null}}]);
  bar.style.top='3px';
  doc.body.style.width='100%';
  await Promise.resolve();
  batch.invalidate();
  batch.take();
  bar.style.top='4px';
  doc.body.style.width='50%';
  assert.deepEqual(await next(),[{id:2,attrs:{style:'top:4px'}},{id:-1,attrs:{style:'width:50%'}}]);
});
test('the root and the body tell of what a selector can name, and of their classes and styles',async()=>{
  const {doc,next}=fixture();
  doc.documentElement.dataset.theme='dark';
  doc.documentElement.className='open';
  doc.body.setAttribute('onload','go()');
  doc.body.setAttribute('data-trt-id','7');
  doc.body.dir='rtl';
  assert.deepEqual(await next(),[{id:-2,attrs:{'data-theme':'dark',class:'open'}},{id:-1,attrs:{dir:'rtl'}}]);
});
test('a shadow tree is told of like any other',async()=>{
  const {doc,next,batch,bar}=fixture();
  const root=bar.attachShadow({mode:'open'});
  root.innerHTML='<style>.a{}</style><p>1</p>';
  batch.renew(bar);
  assert.deepEqual(await next(),[{id:-1,children:[1,'<div data-trt-u="2" id="bar"></div>',3]},{id:2,shadow:true,children:['<style>.a{}</style><p data-trt-u="5">1</p>']}]);
  root.querySelector('p')!.textContent='2';
  assert.deepEqual(await next(),[{id:5,text:'2'}]);
  root.append(doc.createElement('i'));
  assert.deepEqual(await next(),[{id:2,shadow:true,children:['<style>.a{}</style>',5,'<i data-trt-u="6"></i>']}]);
  // It goes with its host, and comes back with it.
  bar.remove();
  assert.deepEqual(await next(),[{id:-1,children:[1,3]}]);
  doc.body.append(bar);
  const [,shadow]=await next();
  assert.deepEqual(shadow,{id:7,shadow:true,children:['<style>.a{}</style><p data-trt-u="8">2</p><i data-trt-u="9"></i>']});
});
test('a style sheet is markup that is sent again, and says that the sheets have changed',async()=>{
  const {doc,batch}=fixture('<div><style>.a{}</style></div>');
  const told=async()=>{await Promise.resolve();const {patches,styled}=batch.take();return [styled,patches];};
  doc.querySelector('div style')!.textContent='.b{}';
  assert.deepEqual(await told(),[true,[{id:1,children:['<style>.b{}</style>']}]]);
  doc.querySelector('head style')!.textContent='.c{}';
  assert.deepEqual(await told(),[true,[]]);
  doc.head.append(doc.createElement('style'));
  assert.deepEqual(await told(),[true,[]]);
  doc.querySelector('head style')!.remove();
  assert.deepEqual(await told(),[true,[]]);
  doc.body.className='x';
  assert.deepEqual(await told(),[false,[{id:-1,attrs:{class:'x'}}]]);
});
test('an address that means something else now is told wherever it stands',async()=>{
  const {doc,batch,next,timer,bar}=fixture('<div id="timer"></div><div id="bar"><style>.a{background:url(blob:1)}</style></div>');
  bar.style.background='url(blob:1)';
  timer.title='blob:2';
  await next();
  batch.readdress('blob:1');
  assert.deepEqual(await next(),[{id:2,attrs:{style:'background:url(blob:1)'},children:['<style>.a{background:url(blob:1)}</style>']}]);
  assert.ok(doc);
});
test('what comes and what goes is told to the page, once',async()=>{
  const heard:string[]=[],{doc,next,timer}=fixture(undefined,{came:el=>heard.push('+'+el.localName),left:el=>heard.push('-'+el.localName)});
  assert.deepEqual(heard.splice(0),['+div','+div','+div','+a']);
  timer.innerHTML='<b><i></i></b>';
  await next();
  assert.deepEqual(heard.splice(0),['+b','+i']);
  timer.setAttribute('role','button');
  await next();
  assert.deepEqual(heard.splice(0),['+div']);
  doc.body.append(timer.firstChild!);
  await next();
  assert.deepEqual(heard.splice(0),['+b','+i'],'one that has moved is written again');
  timer.remove();
  doc.body.lastChild!.remove();
  await next();
  assert.deepEqual(heard.splice(0),['-div','-b','-i']);
});
test('form patches carry what a control has now, and exactly one selected direct option',async()=>{
  const doc=page('<input type="range" value="1"><select><option selected>1</option><option>2</option></select>');
  const controls=installControls(doc,{get:(name:string)=>(doc.defaultView as any)[name]} as any,(el,what)=>batch.control(el,what),()=>{});
  const batch=new OverlayChanges(doc,doc.defaultView!.MutationObserver,{entered:controls.state});
  installOptions(doc,{},el=>batch.selection(el));
  const next=async()=>{await Promise.resolve();return batch.take().patches;};
  const slider=doc.querySelector('input')!,select=doc.querySelector('select')!;
  assert.deepEqual(await next(),[{id:2,choice:0}]);
  slider.value='2';slider.value='3.5';
  select.options[0].removeAttribute('selected');
  select.options[1].setAttribute('selected','');
  assert.deepEqual(await next(),[{id:1,value:'4',turn:2},{id:2,choice:1}]);
  assert.equal(slider.getAttribute('value'),'1');
  select.options[1].setAttribute('selected','');
  assert.deepEqual(await next(),[]);
  select.setAttribute('multiple','');
  assert.deepEqual(await next(),[{id:2,attrs:{multiple:''}}]);
  select.options[1].removeAttribute('selected');
  assert.deepEqual(await next(),[{id:2,children:['<option>1</option><option>2</option>']}]);
  slider.value='NaN';
  assert.deepEqual(await next(),[{id:1,value:'50',turn:3}]);
  // What a control starts with is an attribute like any other.
  slider.setAttribute('value','7');
  assert.deepEqual(await next(),[{id:1,attrs:{value:'7'},value:'50',turn:3}]);
  assert.equal(slider.value,'50');
  // A view that is new to the control is given what it has.
  batch.invalidate();
  assert.deepEqual(await next(),[{id:1,value:'50',turn:3,start:true}]);
  slider.type='text';
  assert.deepEqual(await next(),[{id:1,attrs:{type:'text'}}]);
  slider.type='text';
  assert.deepEqual(await next(),[]);
  // A field for a file is not in every view, so that it is written again.
  slider.type='file';
  assert.deepEqual((await next())[0],{id:-1,children:['<input data-trt-u="1" type="file" value="7">',2]});
});

test('a recreated HUD receives styles again, preserves badges through patches and clears removed styles',async()=>{
  const bundle=(name:string)=>buildSync({
    entryPoints:[fileURLToPath(new URL('../runtime/'+name+'.ts',import.meta.url))],
    platform:'browser',format:'iife',globalName:'api',bundle:true,write:false
  }).outputFiles[0].text;
  const messages:any[]=[];
  // The runtime's EventTarget methods operate on DOM nodes. The built-in
  // Node.js implementation requires a branded EventTarget receiver.
  const {Event,UIEvent,EventTarget,PointerEvent,MouseEvent,FocusEvent}=runInNewContext(bundle('../../runtime/js/core/events')+'\napi;',
    {__native:{sys:{now:()=>performance.now()}}});
  const events=new EventTarget();
  const guest:any={Event,UIEvent,EventTarget,PointerEvent,MouseEvent,FocusEvent,performance,atob,btoa,navigator:{},location:{href:'https://example.test/'},
    innerWidth:960,innerHeight:540,addEventListener:events.addEventListener.bind(events),
    dispatchEvent:events.dispatchEvent.bind(events),_fire:events._fire.bind(events),__androidSurfaces:{},__androidPost:(s:string)=>messages.push(JSON.parse(s))};
  runInNewContext(bundle('dom'),guest);
  const dom=guest.api.installDocument('<html><head><style>.badge{color:red}</style></head>'+
    '<body><div>A<span class="badge">1</span></div></body></html>');
  const panelCanvas=dom.doc.createElement('div');
  panelCanvas.innerHTML='<canvas width="480" height="548"></canvas>';
  const instrument=panelCanvas.firstElementChild;
  assert.deepEqual([instrument.width,instrument.height],[480,548]);
  instrument.width=240;
  instrument.removeAttribute('height');
  assert.deepEqual([instrument.width,instrument.height],[240,150]);
  assert.equal(instrument.getAttribute('width'),'240');
  const sample=dom.doc.createElement('span');
  sample.setAttribute('data-i18n','greeting');
  const data=sample.dataset;
  assert.equal(data.i18n,'greeting');
  sample.setAttribute('data-foo-b-a-r','123');
  assert.equal(data.fooBAR,'123');
  data.step3D='front';
  assert.equal(sample.getAttribute('data-step3-d'),'front');
  assert.deepEqual(Object.keys(data).sort(),['fooBAR','i18n','step3D']);
  delete data.i18n;
  assert.equal('i18n' in sample.dataset,false);
  assert.equal(sample.hasAttribute('data-i18n'),false);
  const hud=bundle('hud');
  function receiver(){
    const doc=new DOMParser().parseFromString('<html><head></head><body></body></html>','text/html');
    const w=doc.defaultView;
    const overlay:any={document:doc,Node:w.Node,Element:w.Element,HTMLInputElement:w.HTMLInputElement,
      HTMLElement:w.HTMLElement,HTMLSelectElement:w.HTMLSelectElement,HTMLTextAreaElement:w.HTMLTextAreaElement,requestAnimationFrame:()=>{},addEventListener:()=>{}};
    runInNewContext(hud,overlay);
    return overlay;
  }
  dom.doc.documentElement.dataset.locale='es';
  dom.doc.documentElement.setAttribute('lang','es');
  dom.doc.body.setAttribute('dir','rtl');
  dom.doc.body.setAttribute('onload','throw Error()');
  dom.doc.body.setAttribute('data-trt-id','91');
  const view=receiver();
  dom.flush(100);
  assert.match(messages[0].head,/color:red/);
  assert.equal(messages[0].pointer,'coarse');
  view.applyHUD(messages.shift());
  assert.equal(view.document.documentElement.getAttribute('data-locale'),'es');
  assert.equal(view.document.documentElement.getAttribute('lang'),'es');
  assert.equal(view.document.body.getAttribute('dir'),'rtl');
  assert.equal(view.document.body.hasAttribute('onload'),false);
  assert.equal(view.document.body.hasAttribute('data-trt-id'),false);
  const badge=view.document.querySelector('span');
  dom.doc.body.firstChild.innerHTML='B<span class="ok"></span>';
  dom.doc.body.firstChild.lastChild.textContent='<img>';
  await Promise.resolve();
  dom.flush(200);
  assert.equal(messages[0].body,undefined);
  view.applyHUD(messages.shift());
  const next=view.document.querySelector('span');
  assert.deepEqual([next.className,next.textContent],['ok','<img>']);
  // (On the handheld what is new goes on in the place of what has gone.)
  assert.equal(next,badge);
  assert.equal(view.document.querySelector('img'),null);
  assert.equal(view.document.body.textContent,'B<img>');
  delete dom.doc.documentElement.dataset.locale;
  dom.doc.body.appendChild(dom.doc.createElement('button'));
  await Promise.resolve();
  dom.flush(300);
  assert.equal(messages[0].body,undefined);
  assert.match(messages[0].patches.find((patch:any)=>patch.children).children[1],/button/);
  assert.equal('head' in messages[0],false);
  view.applyHUD(messages.shift());
  assert.match(view.document.head.textContent,/color:red/);
  assert.equal(view.document.documentElement.hasAttribute('data-locale'),false);
  const fresh=receiver();
  guest.__inputEvent({type:'hud-ready'});
  assert.match(messages[0].head,/color:red/);
  fresh.applyHUD(messages.shift());
  assert.equal(fresh.document.body.textContent,'B<img>');
  dom.doc.head.firstChild.remove();
  await Promise.resolve();
  dom.flush(performance.now()+200);
  assert.equal(messages[0].head,'');
  fresh.applyHUD(messages.shift());
  assert.doesNotMatch(fresh.document.head.textContent,/color:red/);

  dom.doc.body.innerHTML='<input type="range" value="1"><select><option value="a" selected>A</option><option value="b">B</option></select>';
  await Promise.resolve();
  dom.flush(performance.now()+400);
  fresh.applyHUD(messages.shift());
  const range=fresh.document.querySelector('input'),choice=fresh.document.querySelector('select');
  // A slider stays where it is dragged to.
  range.matches=(selector:string)=>selector===':active';
  Object.defineProperty(range,'value',{value:'held',writable:true});
  dom.doc.querySelector('input').value='5';
  dom.doc.querySelector('select').value='b';
  await Promise.resolve();
  dom.flush(performance.now()+600);
  assert.equal(messages[0].body,undefined);
  fresh.applyHUD(messages.shift());
  assert.equal(range.value,'held');
  assert.equal(choice.selectedIndex,1);
  assert.equal(choice.options[1].hasAttribute('selected'),true);
  range.matches=()=>false;
  dom.doc.querySelector('input').value='7';
  await Promise.resolve();
  dom.flush(performance.now()+800);
  fresh.applyHUD(messages.shift());
  assert.equal(range.value,'7');

  const menu=dom.doc.querySelector('select');
  menu.replaceChildren(new guest.Option('Default','d',true),new guest.Option('Live','l',false,true));
  await Promise.resolve();
  dom.flush(performance.now()+1000);
  const initial=messages.shift();
  assert.deepEqual(initial.patches.map((patch:any)=>patch.choice),[undefined,1]);
  fresh.applyHUD(initial);
  assert.equal(fresh.document.querySelector('select').selectedIndex,1);
  assert.equal(menu.value,'l');
  assert.equal(menu.options[0].defaultSelected,true);
  guest.__inputEvent({type:'form',target:menu.__trtKey,value:'d',event:'change'});
  assert.equal(menu.value,'d');
  dom.flush(performance.now()+1200);
  const nextChoice=messages.shift();
  assert.equal(nextChoice.body,undefined);
  fresh.applyHUD(nextChoice);
  assert.equal(fresh.document.querySelector('select').selectedIndex,0);

  // A template hit still replaces both children. A previously retained
  // element may have been mutated by game code or assigned lookup keys.
  const tag=dom.doc.createElement('div');
  const mark='Pilot<span class="count">2</span>';
  const records=new guest.MutationObserver(()=>{});
  records.observe(tag,{childList:true,subtree:true});
  tag.innerHTML=mark;
  const old=tag.lastChild;
  old.textContent='changed';
  old.setAttribute('data-trt-u','99');
  records.takeRecords();
  tag.innerHTML=mark;
  assert.equal(tag.innerHTML,mark);
  assert.notEqual(tag.lastChild,old);
  assert.equal(old.parentNode,null);
  assert.equal(old.textContent,'changed');
  assert.equal(tag.lastChild.ownerDocument,dom.doc);
  const eventsOf=(record:any)=>[record.removedNodes.length,record.addedNodes.length];
  const replay=Array.from(records.takeRecords(),eventsOf);
  tag.innerHTML='Rider<span class="count">3</span>';
  assert.deepEqual(replay,Array.from(records.takeRecords(),eventsOf));
  tag.innerHTML='A&amp;B<span><b>3</b></span>';
  assert.equal(tag.firstElementChild.firstElementChild.localName,'b');
  assert.equal(tag.textContent,'A&B3');
  // Reading geometry before the first CSS layout requests one refit. A
  // subsequent font or stylesheet can reflow it without a new DOM mutation.
  const panel=dom.doc.body.firstElementChild;
  panel.getBoundingClientRect();
  const sizes:number[]=[];
  events.addEventListener('resize',()=>sizes.push(panel.getBoundingClientRect().width));
  const layout=(width:number,reflow=false)=>guest.__inputEvent({type:'layout',reflow,boxes:[[panel.__trtKey,0,0,width,30]]});
  layout(360);
  layout(370);
  layout(380,true);
  layout(380,true);
  assert.deepEqual(sizes,[360,380]);

  assert.equal(dom.doc.activeElement,dom.doc.body);
  assert.equal(dom.doc.body.matches(':focus'),false);
  const item=dom.doc.createElement('button');
  dom.doc.body.appendChild(item);
  item.focus();
  assert.equal(dom.doc.activeElement,item);
  item.remove();
  assert.equal(dom.doc.activeElement,dom.doc.body);
  dom.doc.body.appendChild(item);
  assert.equal(item.matches(':focus'),false);
  item.remove();

  const host=dom.doc.createElement('div');
  host.id='front';
  dom.doc.body.appendChild(host);
  const shadow=host.attachShadow({mode:'open'});
  shadow.innerHTML='<button onclick="forbidden()">Confirm</button><script>forbidden()</script>';
  const confirm=shadow.querySelector('button');
  confirm.focus();
  assert.equal(shadow.activeElement,confirm);
  assert.equal(dom.doc.activeElement,host);
  assert.equal(confirm.matches(':focus-visible'),true);
  assert.equal(shadow.querySelector(':focus'),confirm);
  assert.equal(host.matches(':focus-within'),true);
  confirm.blur();
  assert.equal(dom.doc.activeElement,dom.doc.body);
  assert.equal(confirm.matches(':focus'),false);
  let releases=0;
  confirm.onpointerdown=(event:any)=>confirm.setPointerCapture(event.pointerId);
  confirm.onlostpointercapture=(event:any)=>{
    assert.equal(confirm.hasPointerCapture(event.pointerId),false);
    releases++;
  };
  await Promise.resolve();
  dom.flush(performance.now()+1400);
  const built=messages.shift();
  assert.equal(built.patches.filter((patch:any)=>patch.shadow).length,1);
  fresh.applyHUD(built);
  const mirror=fresh.document.querySelector('#front').shadowRoot;
  assert.equal(mirror.querySelector('script'),null);
  assert.equal(mirror.querySelector('button').hasAttribute('onclick'),false);
  assert.equal(mirror.querySelector('button').textContent,'Confirm');
  for(const end of ['up','cancel']){
    const input={type:'touch',id:5,x:5,y:5,target:confirm.__trtKey};
    guest.__inputEvent({...input,phase:'down'});
    assert.equal(confirm.hasPointerCapture(7),true);
    guest.__inputEvent({...input,phase:end});
    assert.equal(confirm.hasPointerCapture(7),false);
  }
  assert.equal(releases,2);
  confirm.textContent='Resume';
  await Promise.resolve();
  dom.flush(performance.now()+1600);
  fresh.applyHUD(messages.shift());
  assert.equal(mirror.querySelector('button').textContent,'Resume');

});

test('a sheet that did not change keeps its place and its node in the view, so a link does not load again',()=>{
  const hud=buildSync({entryPoints:[fileURLToPath(new URL('../runtime/hud.ts',import.meta.url))],
    platform:'browser',format:'iife',bundle:true,write:false}).outputFiles[0].text;
  const document=new DOMParser().parseFromString('<html><head></head><body></body></html>','text/html');
  const {Node,Element,HTMLElement,HTMLInputElement,HTMLSelectElement,HTMLTextAreaElement}=document.defaultView as any;
  const view:any={document,Node,Element,HTMLElement,HTMLInputElement,HTMLSelectElement,HTMLTextAreaElement,requestAnimationFrame:()=>{},addEventListener:()=>{}};
  runInNewContext(hud,view);
  const link=(n:string)=>`<link rel="stylesheet" href="${n}.css">`;
  const show=(...head:string[])=>{
    view.applyHUD({head:head.join(''),body:'<p>x</p>'});
    // (The view's own sheet comes after the page's.)
    return Array.from(document.head.children as Iterable<any>).slice(0,head.length);
  };
  const text=(nodes:any[])=>nodes.map(n=>n.getAttribute('href')??n.textContent);
  const [a,own,b]=show(link('a'),'<style>.x{top:0}</style>',link('b'));
  const next=show('<style>.new{top:0}</style>',link('a'),'<style>.x{top:1px}</style>',link('b'));
  assert.deepEqual(text(next),['.new{top:0}','a.css','.x{top:1px}','b.css']);
  assert.ok(next[1]===a&&next[3]===b&&next[2]!==own);
  assert.equal(own.parentNode,null);
  const last=show(link('b'),link('b'),link('a'));
  assert.deepEqual(text(last),['b.css','b.css','a.css']);
  assert.ok(last[0]===b&&last[1]!==b);
  assert.equal(document.querySelectorAll('link').length,3);
});
