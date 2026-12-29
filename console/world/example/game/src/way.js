// The way round the hill: 1080 metres, and then again.
export const LENGTH=1080,TILE=180,WIDTH=4
const turn=s=>2*Math.PI*s/LENGTH
export const way=s=>({x:14*Math.sin(turn(s))+5*Math.sin(3*turn(s)),h:6+4*Math.sin(2*turn(s))+1.5*Math.cos(5*turn(s))})
/** Of the land, beside the way: `c` metres to the right of it. */
export function land(c,s){
  const far=Math.max(0,Math.abs(c)-WIDTH),wide=Math.min(1,far/30)
  return way(s).h-.12*Math.min(1,far)+wide*wide*(5*Math.sin(c*.045+3*turn(s))+3*Math.sin(c*.021-2*turn(s)+1)+.0009*far*far*Math.min(1,60/far))
}
/** The same numbers for a place, always. */
export const chance=n=>{const x=Math.sin(n*127.1+311.7)*43758.5453;return x-Math.floor(x)}
