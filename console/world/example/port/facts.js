// Numbers of this world for ../..: the way, and how exact the ground beside it has to be. All else is as facts.mjs has it.
import {LENGTH,TILE,way} from '@game/way.js'
export default {
  id:'HILL',
  title:'Round the Hill',
  fps:30,
  far:8000,
  way:{length:LENGTH,tile:TILE,at:way},
  piece:90,
  ground:{
    road:{error:.01,steps:128},
    bands:[{from:4,to:12,across:256,along:2048,error:.03,steps:128},{from:12,to:40,across:256,along:1024,error:.08,steps:128},{from:40,to:180,across:256,along:512,error:.3,steps:64}],
  },
  bodies:{ball:{apart:4,shadow:true}},
}
