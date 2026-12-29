import * as T from 'three/webgpu'
import {scene} from './scene.js'
import {way} from './way.js'
import {Roll} from './roll.js'
import {follow} from './camera.js'
const canvas=document.querySelector('#c'),g=await scene(canvas,innerWidth,innerHeight),camera=new T.PerspectiveCamera(48,innerWidth/innerHeight,.1,8000),roll=new Roll(),held=new Set()
onkeydown=e=>held.add(e.code);onkeyup=e=>held.delete(e.code)
let last=0
g.renderer.setAnimationLoop(t=>{
  const dt=Math.min(.05,(t-last)/1000),key=(a,b)=>held.has(b)-held.has(a),v=roll.state;last=t
  roll.tick(dt,{go:key('ArrowDown','ArrowUp'),steer:key('ArrowLeft','ArrowRight')})
  g.place(v.s);g.ball.position.set(way(v.s).x+v.offset,way(v.s).h+.5,0);g.core.rotation.x=-v.turned
  follow(camera,v);g.renderer.render(g.scene,camera)
})
