// The two ways a page can shake the handheld: a gamepad's vibrationActuator and navigator.vibrate. Rumble.java has the
// one motor. The app says `rumble` at launch where there is one.
import {Actuator} from '../../runtime/dom/gamepad.ts';
type Post=(message:{type:'rumble',pattern:number[],strength:number})=>void;

/** navigator.vibrate: times on and off, in turn. An empty pattern stops. */
export function vibrate(post:Post,pattern:number|number[]){
  const times=(Array.isArray(pattern)?pattern:[pattern]).slice(0,99).map(t=>Math.min(10000,Math.trunc(Number(t))||0));
  if(times.some(t=>t<0))return false;
  if(times.length%2===0)times.pop();
  post({type:'rumble',pattern:times.some(Boolean)?times:[],strength:.6});
  return true;
}

export function installRumble(host:any,post:Post){
  // The heavy motor of a controller is the one that is felt in the hands. (runtime/dom/gamepad.ts offers it.)
  host.__rumble=new Actuator((strong,weak,time)=>post({type:'rumble',pattern:time?[time]:[],strength:Math.max(strong,weak*.6)}));
  host.navigator.vibrate=(pattern:number|number[])=>vibrate(post,pattern);
}
