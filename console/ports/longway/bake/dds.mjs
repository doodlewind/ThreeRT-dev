// Writes BC1 levels as a DDS file, to look at them: node dds.mjs is a library.
export function dds(w,h,bytes,levels=1){
  const head=new Uint32Array(32)
  head.set([0x20534444,124,0x1|0x2|0x4|0x1000|0x80000,h,w,Math.max(1,w>>2)*Math.max(1,h>>2)*8,0,levels])
  head.set([32,4,0x31545844],19)
  head[27]=0x1000
  return Buffer.concat([Buffer.from(head.buffer),Buffer.from(bytes)])
}
