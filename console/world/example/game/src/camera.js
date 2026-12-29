import * as T from 'three/webgpu'
import {way,land} from './way.js'
const look=new T.Vector3()
/** Behind the ball. Places count from the ball's own station: z goes backwards. */
export function follow(camera,{s,offset}){
  const at=way(s),back=way(s-6),x=back.x+offset*.6
  camera.position.set(x,Math.max(land(offset*.6,s-6),at.h)+2.4,6)
  look.set(way(s+8).x+offset*.8,way(s+8).h+.6,-8)
  camera.fov=48
  camera.lookAt(look)
  camera.updateMatrixWorld()
}
