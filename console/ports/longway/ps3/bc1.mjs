// Blocks of BC1 without a GPU: pixels is a Float32Array of RGB from 0 to 1.
export function bc1(pixels,w,h){
  const out=Buffer.alloc(Math.max(1,w>>2)*Math.max(1,h>>2)*8),t=new Float64Array(48)
  let at=0
  for(let by=0;by<h;by+=4)for(let bx=0;bx<w;bx+=4){
    const mean=[0,0,0]
    for(let i=0;i<16;i++){const o=(Math.min(h-1,by+(i>>2))*w+Math.min(w-1,bx+(i&3)))*3;for(let k=0;k<3;k++){t[3*i+k]=pixels[o+k];mean[k]+=pixels[o+k]/16}}
    let xx=0,yy=0,zz=0,xy=0,yz=0,zx=0
    for(let i=0;i<16;i++){const x=t[3*i]-mean[0],y=t[3*i+1]-mean[1],z=t[3*i+2]-mean[2];xx+=x*x;yy+=y*y;zz+=z*z;xy+=x*y;yz+=y*z;zx+=z*x}
    let a=[.55,.65,.5]
    for(let k=0;k<6;k++){const b=[xx*a[0]+xy*a[1]+zx*a[2],xy*a[0]+yy*a[1]+yz*a[2],zx*a[0]+yz*a[1]+zz*a[2]],n=Math.max(...b.map(Math.abs));if(n<1e-9){a=[.577,.577,.577];break}a=b.map(v=>v/n)}
    const n=Math.hypot(...a);a=a.map(v=>v/n)
    let lo=1e9,hi=-1e9
    for(let i=0;i<16;i++){const d=(t[3*i]-mean[0])*a[0]+(t[3*i+1]-mean[1])*a[1]+(t[3*i+2]-mean[2])*a[2];lo=Math.min(lo,d);hi=Math.max(hi,d)}
    const inset=(hi-lo)/32,q=(d)=>{const c=mean.map((m,k)=>Math.min(1,Math.max(0,m+a[k]*d)));return Math.round(c[0]*31)<<11|Math.round(c[1]*63)<<5|Math.round(c[2]*31)}
    let p=q(hi-inset),r=q(lo+inset)
    if(p<r)[p,r]=[r,p]
    const c=[p,r].map(v=>[(v>>11)/31,(v>>5&63)/63,(v&31)/31]);c.push(c[0].map((v,k)=>(2*v+c[1][k])/3),c[0].map((v,k)=>(v+2*c[1][k])/3))
    let bits=0
    if(p!==r)for(let i=0;i<16;i++){
      let best=9,pick=0
      for(let k=0;k<4;k++){const e=(t[3*i]-c[k][0])**2+(t[3*i+1]-c[k][1])**2+(t[3*i+2]-c[k][2])**2;if(e<best){best=e;pick=k}}
      bits|=pick<<2*i
    }
    out.writeUInt16LE(p,at);out.writeUInt16LE(r,at+2);out.writeInt32LE(bits,at+4);at+=8
  }
  return out
}
