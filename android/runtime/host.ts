// ThreeRT.host and ThreeRT.has: what runs this page (docs/HOSTS.md). A host whose contract is its own passes
// boot.host. For ThreeRT's clients and app shells it is one of hosts/, less what this device does not have.
import ios from '../../hosts/ios/threert.host.json' with { type: 'json' };
import android from '../../hosts/android/threert.host.json' with { type: 'json' };
import mac from '../../hosts/macos-window/threert.host.json' with { type: 'json' };
import windows from '../../hosts/windows-window/threert.host.json' with { type: 'json' };
import type { HostInfo, ThreeRTRuntimeAPI } from '../../runtime/js/core/capabilities.ts';
import { openContent } from '../../runtime/js/core/content.ts';
import { installWidget } from './widget.ts';

interface Contract { id:string; platform:string; form:string; capabilities:string[]; varies?:string[] }

export function hostOf(boot:any):HostInfo{
  if(boot?.host?.id){
    const {id,platform,form,capabilities}=boot.host;
    return {id,platform,form,capabilities};
  }
  const contract:Contract=boot?.desktop==='macos'?mac:boot?.desktop==='windows'?windows:boot?.platform==='ios'?ios:android;
  // Their pages always have a document whose HTML is drawn (dom.ts).
  const here:string[]=['ui.html',...boot?.input?.capabilities??[]];
  return {id:contract.id,platform:contract.platform as HostInfo['platform'],form:contract.form as HostInfo['form'],
    capabilities:[...contract.capabilities,...(contract.varies??[]).filter(id=>here.includes(id))]};
}

/** Returns what takes the host's own events. */
export function installHost(g:any,boot:any,post:(message:object)=>void){
  const api=g.ThreeRT as ThreeRTRuntimeAPI&{widget?:object},info=hostOf(boot);
  api.setHost(info);
  if(g.__native?.sys?.content) {
    Object.defineProperty(api,"content",{value:openContent(g.__native.sys.content),enumerable:true});
    api.setStorageFeatures([...api.capabilities.storage,"content"]);
  }
  if(boot?.openEntry)Object.defineProperty(api,"entry",{value:boot.openEntry,enumerable:true});
  // A program with pages of its own inside (boot.host.messages) talks with them: JSON both ways, and bytes to the page.
  const heard=new Set<(value:unknown,data:ArrayBuffer|null)=>void>(),early:[unknown,ArrayBuffer|null][]=[];
  if(boot?.host?.messages){
    const host=Object.freeze({...api.host,
      post:(value:unknown)=>post({type:'host',value}),
      onMessage(listener:(value:unknown,data:ArrayBuffer|null)=>void){
        heard.add(listener);
        for(const [value,data] of early.splice(0))listener(value,data);
        return ()=>{heard.delete(listener);};
      }});
    Object.defineProperty(api,'host',{value:host,configurable:true});
  }
  const widget=info.form==='widget'||boot?.host?.widget?installWidget(boot.host.widget??{},info,post):undefined;
  if(widget)Object.defineProperty(api,'widget',{value:widget.api,configurable:true});
  return (event:any,data:ArrayBuffer|null):boolean=>{
    if(event.type==='host'){
      if(!heard.size){
        early.push([event.value,data]);
        // (A page that never listens keeps the newest.)
        if(early.length>256)early.shift();
      }
      else for(const f of [...heard])f(event.value,data);
      return true;
    }
    if(event.type!=='widget'||!widget)return false;
    widget.event(event,data);
    return true;
  };
}
