import {sessionBoot} from './launch.ts';
import { pageRecords } from './records.ts';
import "./polyfills.ts";
import { surfaces } from "../../runtime/js/shared/surfaces.ts";
import { fire } from "../../runtime/js/core/fire.ts";
import { seedRandom } from "../bench/seed.ts";
import './platform.ts';
import { installCompanion } from './companion.ts';
import { installProfileBridge } from './profile.ts';
import { resizeViewport } from './scaler.ts';
import { installReport } from './report.ts';
import { installRumble } from './rumble.ts';
import { installHost } from './host.ts';
import { installStats } from './stats.ts';
const g=globalThis as any;
const post=(msg:unknown)=>g.__androidPost(JSON.stringify(msg));
if(sessionBoot?.rumble)installRumble(g,post);
const hostEvent=installHost(g,sessionBoot,post);
const statistics=installStats(g,post);
const profileBridge=installProfileBridge(g,post,statistics?.declare);
if(statistics)Object.defineProperty(g.ThreeRT,'stats',{value:statistics.api,configurable:true,enumerable:true});
if (g.__native.sys.readDatabase) g.indexedDB=pageRecords(g.__native.sys);
const net=g.__native.net;
if(net){
  net.fetch=(id:number,method:string,url:string)=>post({type:'fetch',id,method,url});
  net.fetchAbort=(id:number)=>post({type:'abort',id});
  net.wsOpen=(id:number)=>queueMicrotask(()=>net.dispatch(13,id,1006,'Use the official room service',false));
}
let suspended=false;
g.__androidEvent=(event:any,data:ArrayBuffer|null)=>{
  if(event.type==='resume'){
    if(suspended){
      suspended=false;
      fire(window,new Event('focus'));
    }
    return;
  }
  if(hostEvent(event,data)||statistics?.event(event))return;
  if(event.type==='companion'){g.__companion?.(event);return;}
  if(event.type==='compatibility'){g.__compatibility?.ask();return;}
  if(event.type==='budget') {
    resizeViewport(sessionBoot,event.height);
    profileBridge.onBudgetEvent(event);
    return;
  }
  if(event.type==='net') {
    if(event.error) net.dispatch(3,event.id,event.error);
    else{
      net.dispatch(1,event.id,event.status,'',['content-type',event.mime],event.url,false,false);
      net.dispatch(2,event.id,data);
    }
    return;
  }
  if (event.type==='measured' || event.type==='suspend') {
    g.__measurementEnded=true;
    g.__stopTrial?.();
    if(event.type==='measured')return;
    g.__pad?.({type:'cancel'});
    g.__companionRelease?.();
    if(!suspended){
      suspended=true;
      fire(window,new Event('blur'));
    }
  }
  if(g.__shellEvent)return g.__shellEvent(event);
  if(g.__inputEvent)return g.__inputEvent(event);
  if(event.type==='button'||event.type==='axis')g.__pad?.(event);
};
g.__androidSurfaces=surfaces;
installCompanion();
if(sessionBoot.benchmark) seedRandom(sessionBoot.seed);

if(sessionBoot.diagnostic) {
  let left=28;
  for(const level of ['warn','error']){
    const original=g.console[level];
    g.console[level]=(...args:unknown[])=>{
      original.apply(g.console,args);
      if(left-->0)post({type:'diagnostic',level,message:args.map(String).join(' ').slice(0,420)});
    };
  }
}
installReport();
