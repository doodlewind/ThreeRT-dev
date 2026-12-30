/** `__native.net` (runtime/crates/net), as far as a page's requests are concerned. */
export interface Connections {
  /** What the library's own connections can do. Missing where it was built without them. */
  features?:string[];
  fetch(id:number,method:string,url:string,...rest:unknown[]):void;
  fetchAbort(id:number):void;
  wsOpen(id:number,...rest:unknown[]):void;
  dispatch(kind:number,id:number,...rest:unknown[]):void;
}

/**
 * Who answers a page's requests. Its own files, under its own address, are the shell's to give. The rest goes to the
 * network by the library's own connections, in a game that is an app of its own (the feature `network` of
 * android/native). The library has none: there the shell answers everything, by its rules.
 */
export function installFiles(net:Connections,post:(message:unknown)=>void):void {
  const {features,fetch,fetchAbort}=net;
  net.fetch=(id,method,url,...rest)=>{
    if(features&&new URL(url).origin!==location.origin)fetch(id,method,url,...rest);
    else post({type:'fetch',id,method,url});
  };
  net.fetchAbort=id=>{
    if(features)fetchAbort(id);
    post({type:'abort',id});
  };
  if(!features)net.wsOpen=id=>queueMicrotask(()=>net.dispatch(13,id,1006,'Use the official room service',false));
}
