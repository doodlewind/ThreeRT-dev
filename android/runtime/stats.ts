// ThreeRT.stats and ThreeRT.quality.declare (docs/STATS.md). The host measures, judges and decides
// (android/native/src/stats.rs, runtime/crates/stats). Here is what a page sees of it, and the page's own part: what
// its renderer knows, and the hands that apply a level.
import {installLoad} from './load.ts';

/** Keys as in the JSON of `ThreeRT.stats.read()`. */
export type Metric=
  |'triangles'|'lights'|'renderWidth'|'renderHeight'|'rayInstances'|'rayTriangles'|'geometryBytes'|'textureBytes'
  |'worker'|'gpu'|(string&{});
export type Relief='gpu'|'script'|'encode'|'memory';
export interface Axis {
  /** Its name on the panel and for `hands`. */
  name:string;
  /** The stages that get cheaper. */
  relieves:readonly Relief[];
  /** What each level is, in a word or two. The first is the game as authored. */
  steps:readonly string[];
  /** The place of the step from each level to the next among the steps of all axes: what the game gives up first has the
   * lowest. Without it the axes go down one after the other, in their order. */
  rank?:readonly number[];
  /** For what is decided once, before the game loads it (geometry, texture sizes): the bytes each level takes. The first
   * level the device has room for is chosen, after the axes before it have taken theirs, and stays. */
  needs?:readonly number[];
  /** Where to start. */
  level?:number;
}
export interface Plan {
  /** Frames a second, from the rate the game wants down to the lowest it may run at. */
  rates?:readonly number[];
  /** The place of the step from each rate to the next among those of the axes' steps (`Axis.rank`). Without it the rate
   * goes down when nothing else is left. */
  rateRank?:readonly number[];
  /** From what the game gives up first to what it gives up last. */
  axes:readonly Axis[];
}
export type Hands=Record<string,(level:number)=>void>;
export interface Declared {
  readonly level:Readonly<Record<string,number>>;
  readonly target:number;
  /** Somebody chooses a level. The controller goes on from there. */
  choose(axis:string,level:number):void;
  /** The controller works (default), or everything stays as it is. */
  adapt(on:boolean):void;
}

interface NativeStats {
  metrics:string[];
  collect?:()=>void;
  set(index:number,value:number):void;
  device(key:string,value:number):void;
  show(on?:boolean):boolean;
  measure(on:boolean):void;
  backend(mode:string):void;
  json():string|null;
  declare(plan:string):string;
  choose(axis:number,level:number):number|null;
  adapt(on:boolean):void;
  film(name:string,rate:number,seconds:number,shrink:number):void;
}

/** What only the shell knows about the device. */
const DEVICE=['thermal','temperature','refresh','gpuClock'];

export function installStats(g:any,post:(message:object)=>void){
  const native=g.__native.stats as NativeStats|undefined;
  if(!native)return undefined;
  const index=new Map(native.metrics.map((key,i)=>[key,i]));
  const sources=new Set<()=>Partial<Record<Metric,number>>|undefined|null>();
  // boot.stats.log: a line for the shell's file every so many seconds (a bench without anybody to ask for it).
  const boot=g.__boot??{};
  const trial=boot.stats??{};
  // boot.stats.play [{at, gpu, script, thermal…, choose}]: load, device states and levels at so many seconds after the
  // game has declared its axes, for the same trial on every device.
  const load=installLoad(g);
  let logged=0,began=0,played=0;
  const play=(now:number)=>{
    const next=trial.play?.[played];
    if(!began||!next||now-began<next.at*1000)return;
    played++;
    if('gpu' in next||'script' in next)load.set(next);
    for(const key of DEVICE)if(typeof next[key]==='number')native.device(key,next[key]);
    for(const axis in next.choose)choose(axis,next.choose[axis]);
  };
  native.collect=()=>{
    const now=g.performance.now();
    if(trial.play)play(now);
    if(trial.log>0&&now-logged>=trial.log*1000){
      logged=now;
      // As text: it is nobody's object on the way to the file, and the frame that is measured pays for it.
      const {gpu=0,script=0}=load.now;
      post({type:'stats',log:`${(native.json()??'{}').slice(0,-1)},"load":{"gpu":${gpu},"script":${script}},"since":${began?((now-began)/1000).toFixed(3):null}}`});
    }
    for(const source of sources){
      const values=source();
      for(const key in values){
        const i=index.get(key),value=values[key];
        if(i!==undefined&&typeof value==='number')native.set(i,value);
      }
    }
  };
  // A bench may start at chosen levels, hold them, or put the controller to rest: boot.stats {levels, adaptive, rates}.
  if(trial.log>0)native.measure(true);
  const api=Object.freeze({
    /** Which of the rows a frame can have. A device fills those it can measure, the others are null. */
    metrics:Object.freeze([...native.metrics]),
    /** The last second, as the panel shows it. */
    read(){native.measure(true);return JSON.parse(native.json()??'null');},
    /** Shows or hides the panel. Without an argument: whether it is shown. */
    show(on?:boolean){return native.show(on);},
    /** What the page's renderer knows about a frame and the host cannot. Asked after each frame while somebody looks. */
    source(read:()=>Partial<Record<Metric,number>>|undefined|null){sources.add(read);return()=>{sources.delete(read);};},
    /** How the picture is made, in a word or two beside the backend's name. */
    mode(name:string){native.backend(name);},
  });

  let plan:Plan|undefined,hands:Hands={},levels:number[]=[],target=0;
  const give=(axis:number,level:number)=>{
    levels[axis]=level;
    const name=plan!.axes[axis]!.name,hand=hands[name];
    try{hand?.(level);}catch(error){console.error(`quality ${name} ${level}: ${error}`);}
  };
  const choose=(axis:string,level:number)=>{
    const i=plan?plan.axes.findIndex(a=>a.name===axis):-1,to=i<0?null:native.choose(i,level);
    if(to!==null)give(i,to);
  };
  // What a device came to rest at, and what each step left of its stages' time, is where the game starts there the next
  // time, instead of learning it again. Each set of axes has its own: with ray tracing and without.
  let memory='',rests:any;
  const key=(axes:readonly Axis[])=>'threert.quality '+axes.filter(a=>!a.needs).map(a=>a.name+a.steps.length).join();
  const recall=(axes:readonly Axis[]):{rate:number;levels:Record<string,number>;left?:Record<string,unknown>}|undefined=>{
    if(trial.fresh||trial.adaptive===false)return;
    try{
      const saved=JSON.parse(g.localStorage?.getItem(key(axes))??'null');
      return saved?.levels&&typeof saved.levels==='object'?saved:undefined;
    }catch{return;}
  };
  const remember=()=>{
    g.clearTimeout(rests);
    if(!memory||trial.fresh||trial.adaptive===false)return;
    rests=g.setTimeout(()=>{
      const own=(of:(i:number)=>unknown)=>Object.fromEntries(plan!.axes.flatMap((a,i)=>a.needs?[]:[[a.name,of(i)]]));
      const seen=JSON.parse(native.json()??'null')?.quality?.axes;
      try{g.localStorage?.setItem(memory,JSON.stringify({rate:target,levels:own(i=>levels[i]),left:own(i=>seen?.[i]?.left)}));}
      catch{/* no room: it learns again */}
    },8000);
  };
  const rate=(fps:number)=>{
    if(target===fps)return;
    target=fps;
    post({type:'frameRate',fps});
  };
  function declare(next:Plan,by:Hands):Declared{
    if(!next||!Array.isArray(next.axes))throw new TypeError('ThreeRT.quality.declare requires {rates, axes} and hands');
    // An axis nobody here can apply is not one on this device. (The same plan serves other backends.)
    const axes=next.axes.filter(a=>a.needs||typeof by[a.name]==='function');
    // The system needs some of what it calls free, and three.js holds an upload twice for a moment.
    let room=(g.ThreeRT?.memory?.available()??Infinity)*0.7;
    const known=recall(axes);
    const start=axes.map(a=>{
      const last=a.steps.length-1,found=a.needs?a.needs.findIndex((bytes:number)=>bytes<=room):0;
      const level=Math.max(0,Math.min(last,trial.levels?.[a.name]??a.level??(a.needs?found<0?last:found:known?.levels[a.name])??0));
      if(a.needs)room-=a.needs[level]??0;
      return level;
    });
    // A device's profile can have a rate of its own (Android's boot.frameRate for a traced picture): the highest here.
    memory=axes.some(a=>!a.needs)?key(axes):'';
    const cap=boot.frameRate||Infinity,all=next.rates??[60],wanted=all.filter(fps=>fps<=cap);
    plan={rates:trial.rates??(wanted.length?wanted:[cap]),axes,
      rateRank:trial.rates?undefined:next.rateRank?.slice(all.length-wanted.length)};
    hands=by;
    if(axes.some(a=>!a.needs))began||=g.performance.now();
    levels=start.map(()=>0);
    const first=known&&plan.rates!.includes(known.rate)?known.rate:plan.rates![0]!;
    native!.declare(JSON.stringify({rates:plan.rates,rate:first,rateRank:plan.rateRank,adaptive:trial.adaptive!==false,
      axes:axes.map((a,i)=>({name:a.name,relieves:a.relieves,steps:a.steps,rank:a.rank,fixed:!!a.needs,level:start[i],left:known?.left?.[a.name]}))}));
    start.forEach((level,i)=>{if(level)give(i,level);});
    rate(first);
    const at=(name:string)=>{
      const i=axes.findIndex(a=>a.name===name);
      if(i<0)throw new RangeError(`No quality axis ${name}`);
      return i;
    };
    return Object.freeze({
      get level(){return Object.freeze(Object.fromEntries(axes.map((a,i)=>[a.name,levels[i]!])));},
      get target(){return target;},
      choose(name:string,level:number){const i=at(name),to=native!.choose(i,level);if(to!==null)give(i,to);},
      adapt(on:boolean){native!.adapt(on);},
    });
  }
  return {api,declare,
    event(event:any){
      if(event.type==='quality'){
        if(event.axis>=0&&plan?.axes[event.axis])give(event.axis,event.level);
        if(event.target)rate(event.target);
        remember();
        return true;
      }
      if(event.type!=='stats')return false;
      // The shell: its switch for the panel, and what it knows about the device.
      if('shown' in event)native.show(!!event.shown);
      if(event.toggle)post({type:'stats',shown:native.show(!native.show())});
      if(event.read)post({type:'stats',id:event.read,value:JSON.parse(native.json()??'null')});
      if(event.film)native.film(event.film.name,event.film.rate??1,event.film.seconds??0,event.film.shrink??1);
      if('adaptive' in event)native.adapt(!!event.adaptive);
      if(event.choose)choose(event.choose.axis,event.choose.level);
      if(event.load)load.set(event.load);
      for(const key of DEVICE)if(typeof event[key]==='number')native.device(key,event[key]);
      return true;
    }};
}
