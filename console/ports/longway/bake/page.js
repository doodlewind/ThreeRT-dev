// The bake page: the game's own world, and what bakes it.
import {realtime} from '@game/realtime.js'
const q=new URLSearchParams(location.search)
const canvas=document.querySelector('#c')
window.ready=(async()=>{
  window.lab=await realtime(canvas,+(q.get('w')||1280),+(q.get('h')||720),undefined,q.get('quality')||'high')
  if(q.has('bake')){
    const {baker}=await import('./baker.js')
    window.bake=await baker(lab)
    const {vehicle}=await import('./car.js'),{frame}=await import('@game/route.js')
    lab.frameOf=frame
    bake.vehicle=state=>vehicle(lab,bake,state)
  }
  return true
})()
window.ready.catch(e=>console.error('boot',e.stack||e))
