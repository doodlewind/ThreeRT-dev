// In Chrome: which of the game's objects are what.
import * as T from 'three/webgpu'
import {scene as make} from '@game/scene.js'
import {LENGTH,TILE,way} from '@game/way.js'
import {follow} from '@game/camera.js'
export async function world(canvas,w,h){
  const g=await make(canvas,w,h)
  let at=0
  return {
    scene:g.scene,renderer:g.renderer,
    async stand(s){at=s;g.ball.visible=false;g.place(s);g.reflect(s);g.ball.visible=false;g.scene.updateMatrixWorld(true)},
    eye:s=>[way(s).x,way(s).h+2.4],lane:s=>[way(s).x,way(s).h],middle:s=>way(s).x,origin:()=>at,around:LENGTH,
    tile:id=>{const t=g.tiles[id];return {road:t.road,ground:t.ground,z:t.group.position.z,things:t.items.map(({kind,values})=>({thing:{...kind,stone:kind.name==='stone'},values}))}},
    cube:g.around.texture,
    dome:()=>g.dome,domeAt:4000,
    async body(){g.ball.position.set(0,0,0);g.core.rotation.x=0;g.ball.visible=true;return {root:g.ball,body:g.ball,nodes:[[g.ball,'body'],[g.core,'core']],done(){g.ball.visible=false}}},
    async picture(s){
      const camera=new T.PerspectiveCamera(48,w/h,.1,8000),v={s,offset:0}
      g.place(s);g.ball.visible=true;g.ball.position.set(way(s).x,way(s).h+.5,0);follow(camera,v)
      await g.renderer.renderAsync(g.scene,camera)
      return canvas
    },
  }
}
