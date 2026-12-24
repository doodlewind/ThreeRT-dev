import assert from 'node:assert/strict';
import test from 'node:test';
import {installRumble,vibrate} from '../runtime/rumble.ts';
import {StandardPad} from '../../runtime/dom/gamepad.ts';

function actuator(post:(m:any)=>void){
  const host:any={navigator:{}};
  installRumble(host,post);
  return host.__rumble;
}

test('a gamepad effect reaches the motor once, with the strength that is felt',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sent:any[]=[],a=actuator(m=>sent.push(m));
  const first=a.playEffect('dual-rumble',{duration:80,strongMagnitude:.2,weakMagnitude:1});
  assert.deepEqual(sent,[{type:'rumble',pattern:[80],strength:.6}]);
  // A hit during the last one's rumble takes over.
  const second=a.playEffect('dual-rumble',{duration:40,startDelay:20,strongMagnitude:.9});
  assert.equal(await first,'preempted');
  assert.equal(sent.length,1);
  t.mock.timers.tick(20);
  assert.deepEqual(sent[1],{type:'rumble',pattern:[40],strength:.9});
  t.mock.timers.tick(40);
  assert.equal(await second,'complete');
  // One that never started stays silent.
  const third=a.playEffect('dual-rumble',{duration:40,startDelay:20,strongMagnitude:1});
  await a.reset();
  assert.equal(await third,'preempted');
  t.mock.timers.tick(1000);
  assert.deepEqual(sent.slice(2),[{type:'rumble',pattern:[],strength:0}]);
});

test('effects the Gamepad specification refuses are refused',async()=>{
  const a=actuator(()=>assert.fail('nothing to play'));
  await assert.rejects(a.playEffect('trigger-rumble',{duration:10}),{name:'NotSupportedError'});
  for(const p of [{duration:5001},{duration:3000,startDelay:3000},{duration:-1},{duration:10,strongMagnitude:1.1},{duration:NaN}])
    await assert.rejects(a.playEffect('dual-rumble',p),TypeError);
});

test('navigator.vibrate takes a time or a pattern, and stops for an empty one',()=>{
  const sent:number[][]=[],post=(m:{pattern:number[]})=>sent.push(m.pattern);
  assert.equal(vibrate(post,200),true);
  vibrate(post,[50,30,50,30]);
  vibrate(post,0);
  vibrate(post,[]);
  assert.equal(vibrate(post,[-1]),false);
  assert.deepEqual(sent,[[200],[50,30,50],[],[]]);
});

test('the pad of a page offers the actuator only where there is a motor',()=>{
  const g=globalThis as any,pad=new StandardPad();
  pad.input({type:'button',code:'a',down:true} as any);
  assert.equal(pad.poll()[0]!.vibrationActuator,null);
  const host={navigator:{} as any,__rumble:undefined};
  installRumble(host,()=>{});
  g.__rumble=host.__rumble;
  try{
    pad.input({type:'button',code:'a',down:false} as any);
    assert.equal(pad.poll()[0]!.vibrationActuator,host.__rumble);
    assert.equal(typeof host.navigator.vibrate,'function');
  }finally{delete g.__rumble;}
});
