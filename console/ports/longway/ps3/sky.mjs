// areas2.pak, a sky for every 900 metres: node sky.mjs BAKED OUT [how many]
import fs from 'node:fs'
import {Areas,swizzle} from '../../../ps3/tools/areas.mjs'
import {LIT} from './mesh.mjs'
const [baked,out]=process.argv.slice(2),dir=baked+'/sky/'
const names=fs.readdirSync(dir).filter(f=>f.endsWith('.json')).sort().slice(0,+process.argv[4]||36)
const file=new Areas(out+'/areas2.pak',36)
const sky=file.material('sky','sky',file.layout(...LIT),['sky','two_sided','blend','no_depth_write'])
const C=96,R=48,unit=1/32000
for(const n of names){
  const m=JSON.parse(fs.readFileSync(dir+n)),b=fs.readFileSync(dir+n.replace('json','bin'))
  const [from,span,power]=m.rise,vertices=Buffer.alloc((C+1)*(R+1)*12),index=[]
  for(let j=0;j<=R;j++)for(let i=0;i<=C;i++){
    const a=(i/C-.5)*2*Math.PI,e=(from+span*(j/R)**power)*Math.PI/180,o=(j*(C+1)+i)*12
    ;[Math.sin(a)*Math.cos(e),Math.sin(e),-Math.cos(a)*Math.cos(e)].forEach((v,k)=>vertices.writeInt16BE(Math.round(v/unit),o+2*k))
    vertices.writeInt16BE(Math.round(i/C*32767),o+8);vertices.writeInt16BE(Math.round(j/R*32767),o+10)
    if(i<C&&j<R){const k=j*(C+1)+i;index.push(k,k+1,k+C+1,k+1,k+C+2,k+C+1)}
  }
  const argb=Buffer.alloc(m.W*m.H*4,255)
  for(let i=0;i<m.W*m.H;i++)argb.set(b.subarray(i*3,i*3+3),i*4+1)
  file.area(+n.slice(0,5)/900,[{origin:[0,0,0],unit,low:[-1e4,-1e4,-1e4],high:[1e4,1e4,1e4],value:[1/m.gain],material:sky,vertices,index,texture:[0,1]}],[
    {format:'argb8',w:m.W,h:m.H,wrap:1,bytes:swizzle(m.W,m.H,4,argb)},
    {format:'dxt1',w:m.w,h:m.h,wrap:1,mips:m.levels.length,srgb:true,bytes:b.subarray(m.W*m.H*3)}])
}
console.log(names.length,'skies',(file.close()/2**20).toFixed(0),'MiB')
