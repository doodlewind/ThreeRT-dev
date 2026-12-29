// A ball that rolls along the way, by itself or as one steers it.
import {LENGTH,WIDTH,way} from './way.js'
export class Roll{
  state={s:20,lap:0,speed:0,offset:0,turned:0,time:0}
  tick(dt,{go=0,steer=0}={}){
    const v=this.state,slope=(way(v.s+1).h-way(v.s-1).h)/2
    v.speed=Math.max(0,Math.min(24,v.speed+((go>0?14:v.speed<9?4:0)-(go<0?16:0)-slope*6-v.speed*.12)*dt))
    v.offset=Math.max(-WIDTH+.8,Math.min(WIDTH-.8,v.offset+steer*5*dt))
    v.s+=v.speed*dt;v.turned+=v.speed*dt/.5;v.time+=dt
    if(v.s>=LENGTH){v.s-=LENGTH;v.lap++}
  }
}
