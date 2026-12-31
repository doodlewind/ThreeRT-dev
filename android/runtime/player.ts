// Code runs in ThreeRT's per-page JavaScriptCore realm. Publisher HTML supplies
// markup and JSON. Only digest-checked scripts are executable.
import { afterTurns } from './demand.ts';
import { installLoading } from './loading.ts';
import { applyGamepadKeycaps, applyPageQuality, installPageScripts } from './page-scripts.ts';
import { installDocument } from './dom.ts';
import { installRenderer } from './renderer.ts';
import { moduleLoader, type Modules } from './modules.ts';
import { fire } from '../../runtime/js/core/fire.ts';

const host=globalThis as any;
const {game,benchmark,url}=host.__boot;
const send=(msg:object)=>host.__androidPost(JSON.stringify(msg));
const status=(s:string)=>send({type:'status',message:game.title+'   ·   '+s});
let failed=false;
function fail(reason:unknown){
  if(failed)return;
  failed=true;
  const e=reason as any;
  console.error(String(reason),e?.stack??'');
  send({type:'error',message:String(reason).slice(0,270)});
}

async function read(url:string){
  const r=await fetch(url);
  if(!r.ok)throw Error('HTTP '+r.status+' · '+url.split('/').pop());
  return r.text();
}
async function start(modules:Modules, coarsePointer:boolean){
  if(!modules?.[game.entry])throw Error('Missing module plan');
  status('Opening scene');
  const entry=new URL(game.entry,url).href;
  // Fetch in parallel but do not evaluate the script before host and DOM installation.
  const [html,main]=await Promise.all([read(url),read(entry)]);
  const dom=installDocument(html,coarsePointer);
  applyPageQuality(dom.doc,host.__boot);
  applyGamepadKeycaps(dom.doc,host.__boot);
  installPageScripts(dom.doc,url,game.revision?.files,game.pageFiles,read,fail);
  installRenderer(send);
  installLoading(host.ThreeRT ?? (host.ThreeRT = {}), send);
  const load=moduleLoader(url,modules,(u:string)=>u===entry?Promise.resolve(main):read(u));
  let lastPhase='',lastReason='',rounds=-1;
  let lastActivity:unknown;
  function checkTrial(){
    const trial=host.__trial;
    if(host.__measurementEnded||!benchmark||!trial)return;
    if(trial.activity&&trial.activity!==lastActivity){
      lastActivity=trial.activity;
      send({type:'activity',clockMs:trial.activity.clockMs,speed:trial.activity.speed});
    }
    if(trial.phase===lastPhase&&trial.reason===lastReason&&trial.rounds===rounds)return;
    lastPhase=trial.phase; lastReason=trial.reason; rounds=trial.rounds;
    send({type:'trial',...trial});
    if(lastPhase==='unavailable'||lastPhase==='ended')fail(lastReason);
  }
  host.onerror=(message:string,url:string,line:number,col:number,error:unknown)=>fail(error??message);
  addEventListener('unhandledrejection',e=>fail((e as PromiseRejectionEvent).reason));
  status('Preparing WebGPU');
  // Don't spin the render thread on idle menus. Timers live and die with this realm.
  if(host.__boot.demand)afterTurns(host,()=>dom.flush(performance.now()),dom.changed);
  else setInterval(()=>{
    dom.flush(performance.now());
    checkTrial();
  },84);
  // The boot record belongs to the host. Publisher pages may legitimately
  // use the same global for their own startup state.
  const hasHUD=!!host.__boot.deviceProfile;
  delete host.__boot;
  if(hasHUD)await dom.prepareLayout();
  await load(game.entry);
  fire(dom.doc,new Event('DOMContentLoaded',{bubbles:true}));
  dom.doc.readyState='complete';
  fire(window,new Event('load'));
  dom.flush(performance.now());
  await host.threeRT?.warmup?.();
  if(benchmark){
    if(!host.__startTrial)throw Error('No controller trial installed');
    host.__startTrial();
    checkTrial();
  }
}
export function runPlayer(modules:Modules, coarsePointer:boolean) { start(modules,coarsePointer).catch(fail); }
