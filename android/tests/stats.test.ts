import test from 'node:test';
import assert from 'node:assert/strict';
import {installStats,type Plan} from '../runtime/stats.ts';

const plan:Plan={rates:[60,30,20],rateRank:[4,12],axes:[
  {name:'textures',relieves:['memory'],steps:['full','half','quarter'],needs:[2000,500,0]},
  {name:'resolution',relieves:['gpu'],steps:['100 %','85 %','70 %'],rank:[1,2]},
  {name:'crowd',relieves:['script','encode'],steps:['all','none'],rank:[5]},
]};

/** A client whose native half only writes down what it is told. */
function client(boot:any={},shared:Map<string,string>=new Map()){
  const said:any={json:'',posts:[],declared:[],device:{},built:[],set:{}},frames:(()=>void)[]=[],timers:(()=>void)[]=[];
  let now=0;
  const g:any={
    __boot:boot,
    performance:{now:()=>now},
    requestAnimationFrame:(f:()=>void)=>frames.push(f),
    setTimeout:(f:()=>void)=>timers.push(f),clearTimeout:()=>{timers.length=0;},
    localStorage:{getItem:(k:string)=>shared.get(k)??null,setItem:(k:string,v:string)=>shared.set(k,v)},
    ThreeRT:{memory:{available:()=>1000}},
    __native:{stats:{
      metrics:['gpu','triangles'],
      set:(i:number,v:number)=>{said.set[i]=v;},device:(k:string,v:number)=>{said.device[k]=v;},
      show:(on?:boolean)=>said.shown=on??said.shown??false,measure:(on:boolean)=>{said.measured=on;},backend:()=>{},
      json:()=>said.json=JSON.stringify({fps:30,quality:{axes:[{left:[[null,null,null]]},{left:[[0.8,null,1],[0.7,null,1]]},{left:[[1,0.9,0.9]]}]}}),declare:(p:string)=>{said.declared.push(JSON.parse(p));return'{}';},
      choose:(_:number,level:number)=>level,adapt:(on:boolean)=>{said.adaptive=on;},film:()=>{},
    }},
  };
  const stats=installStats(g,m=>said.posts.push(m))!;
  return{g,said,stats,shared,timers,frame(ms=16){now+=ms;for(const f of frames.splice(0))f();g.__native.stats.collect();}};
}
const hands=()=>{const given:Record<string,number>={};return{given,by:Object.fromEntries(['resolution','crowd'].map(n=>[n,(l:number)=>{given[n]=l;}]))};};

test('a host without statistics has none',()=>assert.equal(installStats({__native:{}},()=>{}),undefined));

test('what a device has room for is chosen once, and stays',()=>{
  const {stats,said}=client();
  // Of 1000 bytes that are free, 700 are safe to take.
  assert.deepEqual({...stats.declare(plan,{}).level},{textures:1});
  assert.deepEqual(said.declared[0].axes.map((a:any)=>[a.name,a.fixed,a.level]),[['textures',true,1]]);
});

test('an axis nobody here applies is not one on this device',()=>{
  const {stats,said}=client(),{by,given}=hands();
  delete by.crowd;
  const now=stats.declare(plan,by);
  assert.deepEqual(said.declared[0].axes.map((a:any)=>a.name),['textures','resolution']);
  assert.deepEqual([said.declared[0].rates,said.declared[0].rateRank],[[60,30,20],[4,12]]);
  stats.event({type:'quality',axis:1,level:2,target:30});
  assert.deepEqual([given.resolution,now.level.resolution,now.target],[2,2,30]);
  assert.deepEqual(said.posts.filter((p:any)=>p.type==='frameRate').map((p:any)=>p.fps),[60,30]);
});

test('a device with a rate of its own has none above it',()=>{
  const {stats,said}=client({frameRate:30});
  stats.declare(plan,hands().by);
  assert.deepEqual([said.declared[0].rates,said.declared[0].rateRank],[[30,20],[12]]);
});

test('the next start begins where this one came to rest, unless a trial wants it fresh',()=>{
  const first=client(),{by}=hands();
  first.stats.declare(plan,by);
  first.stats.event({type:'quality',axis:1,level:2,target:30});
  first.stats.event({type:'quality',axis:2,level:1,target:30});
  first.timers.splice(0).forEach(f=>f());
  for(const [boot,levels,rate] of [[{},[1,2,1],30],[{stats:{fresh:true}},[1,0,0],60],[{stats:{levels:{resolution:1}}},[1,1,1],30]] as const){
    const next=client(boot,first.shared),{by,given}=hands();
    next.stats.declare(plan,by);
    assert.deepEqual([next.said.declared[0].axes.map((a:any)=>a.level),next.said.declared[0].rate],[levels,rate]);
    assert.equal(given.resolution??0,levels[1],'the game has been told');
    assert.deepEqual(next.said.declared[0].axes[1].left,'stats' in boot&&'fresh' in boot.stats?undefined:[[0.8,null,1],[0.7,null,1]]);
  }
  // Other axes, other device as far as the game is concerned.
  const traced=client({},first.shared);
  traced.stats.declare({...plan,axes:plan.axes.slice(0,2)},hands().by);
  assert.equal(traced.said.declared[0].rate,60);
});

test('a hand that throws does not stop the others',()=>{
  const {stats}=client(),{by,given}=hands(),error=console.error;
  by.resolution=()=>{throw Error('no');};
  let heard='';
  console.error=(text:string)=>{heard=text;};
  try{
    stats.declare(plan,by);
    stats.event({type:'quality',axis:1,level:1});
    stats.event({type:'quality',axis:2,level:1});
  }finally{console.error=error;}
  assert.match(heard,/resolution 1/);
  assert.equal(given.crowd,1);
});

test('a trial plays its load from the moment the game has declared, and logs with it',()=>{
  const {stats,said,frame,g}=client({stats:{log:1,play:[{at:1,script:3},{at:2,script:0,thermal:2}]}});
  g.performance.now=(()=>{let t=0;return()=>t+=0.25;})();
  for(let i=0;i<20;i++)frame();
  assert.ok(said.posts.every((p:any)=>p.type!=='stats'||JSON.parse(p.log).load.script===0),'not before');
  const {by}=hands();
  stats.declare(plan,by);
  for(let i=0;i<9000&&said.device.thermal===undefined;i++)frame();
  const logged=said.posts.filter((p:any)=>p.type==='stats').map((p:any)=>JSON.parse(p.log));
  assert.ok(logged.some((v:any)=>v.load.script===3&&v.fps===30));
  assert.equal(said.device.thermal,2);
});

test('the shell shows the panel, reads it and tells what it knows of the device',()=>{
  const {stats,said}=client();
  assert.equal(stats.event({type:'button'}),false);
  assert.equal(stats.event({type:'stats',shown:true,temperature:41,read:7,adaptive:false}),true);
  assert.deepEqual([said.shown,said.device.temperature,said.adaptive],[true,41,false]);
  assert.deepEqual(said.posts.at(-1),{type:'stats',id:7,value:JSON.parse(said.json)});
});
