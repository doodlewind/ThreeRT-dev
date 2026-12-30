import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DOMParser} from 'linkedom';
import {pinPageFiles} from '../tools/page-files.ts';
import {applyGamepadKeycaps,applyPageQuality,installPageScripts} from '../runtime/page-scripts.ts';

const base=new URL('https://author.test/v1/');
const files=[
  {path:'ui/setup.js',kind:'script' as const},
  {path:'ui/menu.js',kind:'script' as const},
  {path:'worker.js',kind:'worker' as const},
];
const encode=(s:string)=>new TextEncoder().encode(s);
const bytes=async (url:string)=>encode('// '+url);

test('pinning extra page files requires unique local paths and a closed script graph',async()=>{
  assert.equal(await pinPageFiles(base,undefined,bytes),undefined);
  const pins=await pinPageFiles(base,files,bytes);
  assert.deepEqual(Object.keys(pins!),files.map(f=>f.path));
  for(const {path,kind} of files){
    assert.equal(pins![path].kind,kind);
    assert.match(pins![path].sha256,/^[0-9a-f]{64}$/);
  }
  await assert.rejects(pinPageFiles(base,[...files,files[0]],bytes),/Invalid page file/);
  for(const path of ['../ui.js','/ui.js','dir/%2E%2E/ui.js','//outside.test/page.js','style.css']){
    await assert.rejects(pinPageFiles(base,[{path,kind:'script'}],bytes),/Invalid page file/);
  }
  for(const script of ['import("./missing.js")','importScripts("missing.js")','import "./missing.js"']){
    await assert.rejects(pinPageFiles(base,[files[2]],async()=>encode(script)),/Bundle the imports/);
  }
});

test('a group of pinned non-async scripts shares lexical declarations and never runs inline markup',async()=>{
  const g=globalThis as any;
  const prior=[g.Event,g.MutationObserver];
  const pins=await pinPageFiles(base,files,bytes);
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  function environment(){
    const doc=new DOMParser().parseFromString('<html><head></head><body></body></html>','text/html') as any;
    Object.assign(g,{Event:doc.defaultView.Event,MutationObserver:doc.defaultView.MutationObserver});
    const read:string[]=[], errors:string[]=[], loaded:string[]=[];
    installPageScripts(doc,base.href,Object.fromEntries(Object.entries(pins!).reverse()),files,async url=>{
      read.push(url);
      return url.endsWith('setup.js')?'const local=17':'globalThis.__testPageResult=local+1';
    },err=>errors.push(String(err)));
    function insert(src:string,async=false){
      const script=doc.createElement('script');
      script.async=async;
      script.src=src;
      script.textContent='globalThis.__testPageResult=0';
      script._fire=script.dispatchEvent;
      script.addEventListener('load',()=>loaded.push(src));
      doc.head.appendChild(script);
    }
    return {insert,read,errors,loaded};
  }
  try{
    const wrongOrder=environment();
    wrongOrder.insert(files[1].path);wrongOrder.insert(files[0].path);
    await flush();
    assert.equal(wrongOrder.errors.length,1);
    assert.deepEqual(wrongOrder.read,[]);
    const ok=environment();
    ok.insert(files[0].path);ok.insert(files[1].path);
    await flush();
    assert.deepEqual(ok.errors,[]);
    assert.deepEqual(ok.loaded,files.slice(0,2).map(file=>file.path));
    assert.equal(g.__testPageResult,18);
    assert.equal(g.local,undefined);
    ok.insert(files[0].path);ok.insert(files[1].path);
    await flush();
    assert.equal(ok.errors.length,1);
    assert.equal(ok.read.length,2);
    for(const [src,async] of [['worker.js',false],['ui/menu.js',true],['https://elsewhere.test/menu.js',false],['ui/setup.js',false]] as const){
      const bad=environment();
      bad.insert(files[0].path);bad.insert(src,async);
      await flush();
      assert.equal(bad.errors.length,1);
      assert.deepEqual(bad.read,[]);
    }
  }finally{
    [g.Event,g.MutationObserver]=prior;
    delete g.__testPageResult;
  }
});

test('adaptive page quality sets a validated initial option before the page loads its own preferences',()=>{
  const menu={localName:'select',options:[{value:'0'},{value:'1'}],value:'1'};
  const doc={getElementById:(id:string)=>id==='detail'?menu:null} as unknown as Document;
  const pageSelect={id:'detail',auto:'0',quality:'1'};
  const boot={game:{quality:{pageSelect}},quality:'auto',adaptive:true};
  applyPageQuality(doc,{...boot,generic:true});
  applyPageQuality(doc,{...boot,adaptive:false});
  applyPageQuality(doc,{...boot,quality:'performance'});
  assert.equal(menu.value,'1');
  applyPageQuality(doc,boot);
  assert.equal(menu.value,'0');
  applyPageQuality(doc,{...boot,quality:'quality'});
  assert.equal(menu.value,'1');
  pageSelect.auto='no-such-option';
  assert.throws(()=>applyPageQuality(doc,boot),/Unsupported page quality/);
  pageSelect.id='missing';
  assert.throws(()=>applyPageQuality(doc,boot),/Missing page quality/);
});

test('controller labels preserve page handlers, localized actions and keyboard hints in the other modes',()=>{
  const doc=new DOMParser().parseFromString('<html><body><div id="hints"><div><kbd data-codes="KeyW">W</kbd><i>/</i><kbd>Up</kbd><b>前进</b></div></div></body></html>','text/html') as unknown as Document;
  const caps={id:'hints',rows:[['RT']]},game={guide:{hint:'Controller',gamepadKeycaps:caps}};
  const panel=doc.getElementById('hints')!;
  for(const scheme of ['keyboard','touch'])applyGamepadKeycaps(doc,{input:{scheme},game});
  assert.equal(panel.textContent,'W/Up前进');
  const input={scheme:'gamepad'};
  caps.rows.push(['A']);
  applyGamepadKeycaps(doc,{input,game});
  assert.equal(panel.textContent,'W/Up前进');
  caps.rows.pop();
  applyGamepadKeycaps(doc,{input,game});
  assert.equal(panel.querySelector('kbd')!.textContent,'RT');
  assert.equal(panel.querySelector('kbd')!.dataset.codes,'KeyW');
  assert.equal(panel.querySelector('i')!.style.display,'none');
  assert.equal(panel.querySelectorAll('kbd')[1].style.display,'none');
  assert.equal(panel.querySelector('b')!.textContent,'前进');
});
