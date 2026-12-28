// A host that rests between a page's frames (docs/HOSTS.md, frame.demand) runs it for a frame it asked for, a due
// timer, an event or finished work. Two things of ours would keep it awake, and are done here in the page's own turns.
interface Entry { timers(now:number):boolean; frame(now:number):void }
/** One for each time the host runs the page. `frame` is called before the page's animation callbacks. */
export interface Turns { id:number; frame:Set<()=>void> }

/** The page's markup changes only when its code runs: it is looked at after such a turn instead of on a clock. */
export function afterTurns(host:any,look:()=>void,changed:()=>boolean,delay=84){
  const rt=host.__rt as Entry,event=host.__androidEvent,turns:Turns=host.__turns??={id:0,frame:new Set()};
  let waiting=0,own=false;
  const soon=()=>{waiting||=host.setTimeout(()=>{waiting=0;own=true;look();},delay);};
  const {timers,frame}=rt;
  rt.timers=now=>{turns.id++;own=false;const more=timers.call(rt,now);if(!own||changed())soon();return more;};
  rt.frame=now=>{turns.id++;for(const f of turns.frame)f();frame.call(rt,now);soon();};
  host.__androidEvent=(e:unknown,data:unknown)=>{turns.id++;event(e,data);soon();};
  soon();
}

/**
 * three.js asks for a frame after every frame once it has drawn (Animation.js), also without an animation loop, to count
 * frames and keep its time. Here it counts the turns it draws in, and asks only for a loop.
 */
export function restingAnimation(renderer:any,turns:Turns){
  const a=renderer._animation,dispose=a.dispose;
  let seen=-1;
  const begin=()=>{
    if(seen===turns.id)return;
    seen=turns.id;
    if(renderer.frameAutoUpdate===true)a.updateFrame();
  };
  const ask=()=>{if(a._animationLoop!==null&&a._requestId===null)a._requestId=a._context.requestAnimationFrame(tick);};
  const tick=(time:number,frame:unknown)=>{
    a._requestId=null;
    ask();
    begin();
    a._animationLoop?.(time,frame);
  };
  a.stop();
  a.start=()=>{begin();ask();};
  a.setAnimationLoop=(loop:unknown)=>{a._animationLoop=loop;ask();};
  a.dispose=()=>{turns.frame.delete(begin);dispose.call(a);};
  turns.frame.add(begin);
  ask();
}
