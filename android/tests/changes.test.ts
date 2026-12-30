import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';
import {DOMParser} from 'linkedom';
import {OverlayChanges,allowedAttribute} from '../../runtime/dom/changes.ts';
import {installControls} from '../../runtime/dom/controls.ts';

function fixture() {
  const doc=new DOMParser().parseFromString('<html><head><style></style></head><body><div id="timer">0</div><div id="bar"></div><div id="menu"><a href="/home">home</a></div></body></html>','text/html') as unknown as Document;
  const batch=new OverlayChanges(doc,doc.defaultView!.MutationObserver);
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  return {doc,batch,timer:doc.getElementById('timer')!,bar:doc.getElementById('bar')!};
}

test('HUD coalesces fast text updates, keeps only the last style and does not resend a steady state',async()=>{
  const {batch,timer,bar}=fixture();
  for(let n=0;n<10;n++){
    timer.textContent=String(n);
    bar.style.width=n+'%';
  }
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,text:'9'},{id:2,attrs:{style:'width:9%'}}]);
  timer.textContent='9';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[]);
  timer.textContent='';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,text:''}]);
  assert.ok(!batch.dirty);
});
test('ephemeral measurement nodes appended and removed in the same turn do not invalidate patches',async()=>{
  const {doc,batch,timer}=fixture();
  timer.textContent='42';
  const probe=doc.createElement('div');
  probe.textContent='measure';
  doc.body.appendChild(probe);
  probe.remove();
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,text:'42'}]);
});
test('HUD supports attribute removal and isolated text data writes',async()=>{
  const {batch,timer,bar}=fixture();
  bar.hidden=true;
  timer.firstChild!.nodeValue='2';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:2,attrs:{hidden:''}},{id:1,text:'2'}]);
  bar.hidden=false;
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:2,attrs:{hidden:null}}]);
});
test('a rebuilt text and badge label keeps the original HUD id and accepts only inert data',async()=>{
  const {batch,timer}=fixture();
  timer.innerHTML='Player<span class="ready"></span>';
  await Promise.resolve();
  batch.snapshot(()=>{});
  for(let i=0;i<5;i++){
    timer.innerHTML='Name<span class="waiting">'+i+'</span>';
    await Promise.resolve();
  }
  assert.deepEqual(batch.take(),[{id:1,inline:['Name',['span','waiting','4']]}]);
  timer.innerHTML='Name<span class="waiting">4</span>';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[]);
  timer.firstChild!.nodeValue='A';
  timer.lastElementChild!.removeAttribute('class');
  timer.lastElementChild!.textContent='<img src="test">';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,inline:['A',['span',null,'<img src="test">']]}]);
  batch.invalidate();
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  timer.lastElementChild!.textContent='9';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,inline:['A',['span',null,'9']]}]);
});
test('structural or interactive label changes always request a sanitized snapshot',async()=>{
  for(const markup of ['<span>1</span>','A<span><i>1</i></span>','A<span></span>2',
    'A<a href="/home">here</a>','A<span tabindex="0">1</span>','A<span onclick="click()">1</span>',
    'A<span data-trt-id="1">1</span>','A<span data-trt-u="1">1</span>','A<span></span><span></span>']){
    const {batch,timer}=fixture();
    timer.innerHTML='A<span class="ready"></span>';
    await Promise.resolve();
    batch.snapshot(()=>{});
    timer.innerHTML=markup;
    await Promise.resolve();
    assert.equal(batch.take(),null,markup);
  }
});
test('a HUD style remains live after the first mutation and through removal and reset',async()=>{
  const {batch,bar,doc}=fixture();
  bar.style.left='1px';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:2,attrs:{style:'left:1px'}}]);
  bar.style.left='2px';
  await Promise.resolve();
  assert.equal(batch.dirty,true);
  assert.deepEqual(batch.take(),[{id:2,attrs:{style:'left:2px'}}]);
  assert.equal(batch.dirty,false);
  bar.removeAttribute('style');
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:2,attrs:{style:null}}]);
  bar.style.top='3px';
  doc.body.style.width='100%';
  await Promise.resolve();
  batch.snapshot(()=>{});
  bar.style.top='4px';
  assert.deepEqual(batch.take(),[{id:2,attrs:{style:'top:4px'}}]);
  doc.body.style.width='50%';
  assert.equal(batch.take(),null);
});
test('form patches carry what a control has now, and exactly one selected direct option',async()=>{
  const {doc}=fixture();
  const controls=installControls(doc,{get:(name:string)=>(doc.defaultView as any)[name]} as any,(el,what)=>batch.control(el,what),()=>{});
  const batch=new OverlayChanges(doc,doc.defaultView!.MutationObserver,false,controls.state);
  doc.body.innerHTML='<input type="range" value="1"><select><option selected>1</option><option>2</option></select>';
  const slider=doc.querySelector('input')!,select=doc.querySelector('select')!;
  await Promise.resolve();
  batch.snapshot(()=>{});
  slider.value='2';slider.value='3.5';
  select.options[0].removeAttribute('selected');
  select.options[1].setAttribute('selected','');
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,value:'4',turn:2},{id:2,choice:1}]);
  assert.equal(slider.getAttribute('value'),'1');
  select.options[0].setAttribute('selected','');
  await Promise.resolve();
  assert.equal(batch.take(),null);
  select.setAttribute('multiple','');
  await Promise.resolve();
  batch.snapshot(()=>{});
  select.options[0].removeAttribute('selected');
  await Promise.resolve();
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  slider.value='NaN';
  assert.deepEqual(batch.take(),[{id:1,value:'50',turn:3}]);
  // What a control starts with is an attribute like any other.
  slider.setAttribute('value','7');
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,attrs:{value:'7'}}]);
  assert.equal(slider.value,'50');
  // A view that is new to the control is given what it has.
  batch.snapshot(()=>{});
  assert.deepEqual(batch.choices,[{id:1,value:'50',turn:3,start:true}]);
  assert.equal(allowedAttribute('selected'),false);
});
test('structure and unsafe attributes require a sanitized snapshot',async()=>{
  const {batch,timer,bar,doc}=fixture();
  for(const key of ['target','src','srcdoc','onclick','href','xlink:href','id','data-trt-id','constructor']){
    assert.equal(allowedAttribute(key),false);
    bar.setAttribute(key,'none');
    await Promise.resolve();
    assert.equal(batch.take(),null);
    batch.snapshot(()=>{});
  }
  timer.innerHTML='<span>start</span>';
  await Promise.resolve();
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  const clone=timer.cloneNode(true) as Element;
  doc.body.appendChild(clone);
  await Promise.resolve();
  assert.equal(batch.take(),null);
  batch.snapshot(()=>{});
  assert.notEqual(clone.getAttribute('data-trt-u'),timer.getAttribute('data-trt-u'));
  assert.deepEqual(batch.take(),[]);
  batch.invalidate();
  assert.equal(batch.take(),null);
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
  assert.equal(view.document.querySelector('span'),badge);
  assert.equal(badge.className,'ok');
  assert.equal(badge.textContent,'<img>');
  assert.equal(view.document.querySelector('img'),null);
  assert.equal(view.document.body.textContent,'B<img>');
  delete dom.doc.documentElement.dataset.locale;
  dom.doc.body.appendChild(dom.doc.createElement('button'));
  await Promise.resolve();
  dom.flush(300);
  assert.match(messages[0].body,/button/);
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
  assert.ok(initial.body);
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
  const snapshot=messages.shift();
  assert.equal(snapshot.shadows.length,1);
  assert.equal(snapshot.pointer,'coarse');
  fresh.applyHUD(snapshot);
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

test('flat text runs accept several existing inline tags without transmitting HTML',async()=>{
  const {batch,timer}=fixture();
  timer.innerHTML='<b>High</b> score <em>5</em>';
  await Promise.resolve();
  batch.snapshot(()=>{});
  timer.innerHTML='<b>Best</b> of <em class="fast">8</em>';
  await Promise.resolve();
  assert.deepEqual(batch.take(),[{id:1,inline:[['b',null,'Best'],' of ',['em','fast','8']]}]);
  timer.innerHTML='<strong>Best</strong> of <em class="fast">8</em>';
  await Promise.resolve();
  assert.equal(batch.take(),null,'a different tag requires another snapshot');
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
