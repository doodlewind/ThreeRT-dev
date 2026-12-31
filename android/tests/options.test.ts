import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DOMParser} from 'linkedom';
import {installOptions} from '../../runtime/dom/options.ts';
import {OverlayChanges} from '../../runtime/dom/changes.ts';

function documentWithForm(){
  const doc=new DOMParser().parseFromString('<html><body><select></select></body></html>','text/html') as unknown as Document;
  const realm={} as Window & typeof globalThis;
  const changes=new OverlayChanges(doc,doc.defaultView!.MutationObserver);
  installOptions(doc,realm,el=>changes.selection(el));
  return {doc,Option:realm.Option,select:doc.querySelector('select')!,changes};
}

test('Option creates a DOM option and distinguishes text, value and default selection',()=>{
  const {doc,Option}=documentWithForm();
  assert.throws(()=>Reflect.apply(Option,null,['x']),TypeError);
  assert.equal(Option.length,0);
  const o=new Option('  <b>A</b>\n B  ');
  assert.ok(o instanceof Option);
  assert.ok(o instanceof doc.defaultView!.HTMLOptionElement);
  assert.equal(o.ownerDocument,doc);
  assert.equal(o.childElementCount,0);
  assert.equal(o.text,'<b>A</b> B');
  assert.equal(o.value,o.text);
  assert.equal(o.label,o.text);
  assert.equal(o.hasAttribute('value'),false);
  o.text='Two';
  o.label='Letter';
  assert.equal(o.label,'Letter');
  assert.equal(o.value,'Two');
  const initial=new Option('Initial','',true);
  assert.equal(initial.value,'');
  assert.equal(initial.defaultSelected,true);
  assert.equal(initial.selected,false);
  assert.equal(initial.hasAttribute('selected'),true);
  const other=new Option('Current','1',false,true);
  assert.equal(other.defaultSelected,false);
  assert.equal(other.selected,true);
  assert.equal(other.hasAttribute('selected'),false);
  assert.equal(new Option('Text',undefined).value,'Text');
  assert.equal(new Option().text,'');
});

test('a populated language menu updates the current choice without changing its defaults',()=>{
  const {Option,select}=documentWithForm();
  const entries=[['First','a'],['Second','b'],['Third','b']];
  const opts=entries.map(([label,value])=>new Option(label,value));
  select.replaceChildren(...opts);
  assert.equal(select.value,'a');
  assert.equal(opts[0].selected,true);
  select.value='b';
  assert.equal(select.selectedIndex,1);
  assert.deepEqual(opts.map(o=>o.selected),[false,true,false]);
  select.selectedIndex=2;
  assert.equal(select.selectedIndex,2);
  assert.equal(opts[2].index,2);
  assert.equal(opts[2].defaultSelected,false);
  select.value='absent';
  assert.equal(select.selectedIndex,-1);
  assert.equal(select.value,'');
  opts[0].selected=true;
  assert.equal(select.selectedIndex,0);
  assert.ok(opts.every(o=>!o.hasAttribute('selected')));
  select.selectedIndex=-1;
  select.replaceChildren(new Option('Only'));
  assert.equal(select.value,'Only');
});

test('the live single choice survives a complete HUD refresh and subsequent choice patches',async()=>{
  const {select,Option,changes}=documentWithForm();
  const first=new Option('A','a',true),second=new Option('B','b',false,true);
  select.append(first,second);
  await Promise.resolve();
  assert.deepEqual(changes.take().patches,[{id:1,choice:1}]);
  select.value='a';
  assert.deepEqual(changes.take().patches,[{id:1,choice:0}]);
  select.value='a';
  assert.deepEqual(changes.take().patches,[],'the same choice again is no news');
  select.selectedIndex=-1;
  assert.deepEqual(changes.take().patches,[{id:1,choice:-1}]);
  changes.invalidate();
  assert.deepEqual(changes.take().patches,[{id:1,choice:-1}]);
  assert.equal(first.defaultSelected,true);
  assert.equal(second.defaultSelected,false);
});
