// The page of the bake: the game's world, as its port describes it (`world.js`), and what draws it into pictures.
import {world} from '@world'
const q=new URLSearchParams(location.search)
window.base64=bytes=>{let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(s)}
window.ready=(async()=>{
  window.game=await world(document.querySelector('#c'),+q.get('w'),+q.get('h'))
  if(!q.has('plain'))window.bake=await(await import('./baker.js')).baker(game,JSON.parse(q.get('facts')))
  return true
})()
window.ready.catch(e=>console.error('boot',e.stack||e))
