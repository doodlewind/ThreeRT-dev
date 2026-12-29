// areas5.pak, what a car mirrors every 90 metres; around.bin, the light on it from six sides there and how much sun
// it gets every 2.5 metres: node around.mjs BAKED OUT [from] [to], stations
import fs from 'node:fs'
import {Areas,VITA} from '../../../ps3/tools/areas.mjs'
import {bc1} from './bc1.mjs'
const [baked,out,from='0',to='32400']=process.argv.slice(2),dir=baked+'/around/',N=128
const half=new Float32Array(65536)
for(let i=0;i<65536;i++){const e=i>>10&31,m=i&1023;half[i]=(i>>15?-1:1)*(e?2**(e-15)*(1+m/1024):m*2**-24)}
const file=new Areas(out+'/areas5.pak',360),light=Buffer.alloc(360*18*4),sun=Buffer.alloc(12960)
const turn=[(a,b)=>[1,-b,-a],(a,b)=>[-1,-b,a],(a,b)=>[a,1,b],(a,b)=>[a,-1,-b],(a,b)=>[a,-b,1],(a,b)=>[-a,-b,-1]]
let n=0
for(let i=0;i<360;i++){
  const name=dir+String(i*90).padStart(5,'0')
  if(!fs.existsSync(name+'.json')){console.log('no',name);continue}
  JSON.parse(fs.readFileSync(name+'.json')).forEach((v,k)=>{sun[i*36+k]=Math.round(255*Math.min(1,v))})
  const raw=fs.readFileSync(name+'.half'),t=new Uint16Array(raw.buffer,raw.byteOffset,raw.length/2)
  const faces=turn.map((_,f)=>{const a=new Float32Array(N*N*3);for(let y=0;y<N;y++)for(let x=0;x<N;x++)for(let k=0;k<3;k++)a[(y*N+x)*3+k]=half[t[(y*N*6+f*N+x)*3+k]];return a})
  // Mean of what a side faces, by the cosine: what a white surface there gives off.
  const sum=new Float64Array(18),weight=new Float64Array(6)
  faces.forEach((a,f)=>{for(let y=2;y<N;y+=4)for(let x=2;x<N;x+=4){
    const d=turn[f]((x+.5)/N*2-1,(y+.5)/N*2-1),l=Math.hypot(...d),area=1/l**3,o=(y*N+x)*3
    for(let s=0;s<6;s++){const c=(s&1?-1:1)*d[s>>1]/l;if(c<=0)continue;weight[s]+=c*area;for(let k=0;k<3;k++)sum[3*s+k]+=Math.min(6,a[o+k])*c*area}
  }})
  for(let s=0;s<18;s++)light.writeFloatBE(sum[s]/weight[Math.floor(s/3)],(i*18+s)*4)
  if(i*90<+from||i*90>=+to)continue
  const bytes=[]
  for(let a of faces){
    const levels=[]
    for(let size=N;size>=4;size>>=1){
      levels.push(bc1(a.map(v=>Math.sqrt(v/(v+1))),size,size))
      const b=new Float32Array(size*size*3/4),m=size/2
      for(let y=0;y<m;y++)for(let x=0;x<m;x++)for(let k=0;k<3;k++)b[(y*m+x)*3+k]=(a[(2*y*size+2*x)*3+k]+a[(2*y*size+2*x+1)*3+k]+a[((2*y+1)*size+2*x)*3+k]+a[((2*y+1)*size+2*x+1)*3+k])/4
      a=b
    }
    const face=Buffer.concat(levels);bytes.push(face,Buffer.alloc((128-face.length%128)%128))
  }
  file.area(i,[],[{format:'dxt1',w:N,h:N,mips:6,cube:true,bytes:Buffer.concat(bytes)}]);n++
}
fs.writeFileSync(out+'/around.bin',Buffer.concat([VITA?light.swap32():light,sun]))
console.log(n,'cubes',(file.close()/2**20).toFixed(0),'MiB')
