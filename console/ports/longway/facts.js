// What there is to know of this world when nobody draws it: numbers from the game's own source, for ../../world. No console is
// in here: how fine something is made for one is that console's business.
import {route,LENGTH,TILE} from '@game/route.js'

const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)),smooth=(a,b,x)=>{const t=clamp((x-a)/(b-a));return t*t*(3-2*t)}
const fract=v=>v-Math.floor(v)
export default {
  id:'LWAY',
  title:'Endless Road',
  fps:30,
  /** Metres to the farthest thing. */
  far:40000,
  /** The way through the world, a round of `length` metres. Places in it are given from the middles of its tiles. */
  way:{length:LENGTH,tile:TILE,at:route},
  /** Metres of it in one piece. */
  piece:90,
  /** Between these stations much stands close to the way, and hides what is far. */
  dense:[[15500,21000]],
  /** What goes on behind the eye: how many metres of a piece one has passed before it may be coarser. */
  behind:{open:25,dense:14},

  /** The ground beside the way in bands, and the way itself: metres that a surface may be off, and steps in a metre for its places. */
  ground:{
    road:{error:.004,steps:128},
    bands:[
      {from:3.18,to:9,across:256,along:4096,error:.02,steps:128},{from:9,to:24,across:256,along:2048,error:.035,steps:128},
      {from:24,to:80,across:256,along:1024,error:.09,steps:128},{from:80,to:300,across:256,along:512,error:.35,steps:16},
      {from:300,to:1930,across:256,along:256,error:1.6,steps:16}],
  },
  /** Flat, beside or under the way: bands from it outwards. */
  water:{bands:[{from:0,to:24,across:256,along:512,error:.12},{from:24,to:95,across:256,along:256,error:.3},
    {from:95,to:500,across:256,along:128,error:.8},{from:500,to:3600,across:256,along:64,error:4}]},
  /** What is far, seen from so many places on the way. */
  ranges:{rows:324},
  skies:{every:900},
  /** How much sun gets to the way, every so many metres. */
  sunny:2.5,
  /** What the game's own meter reads every so many metres, for each of the views. `exposure` goes on top; `shoulder` is the most it asks for. */
  meter:{every:100,views:2,exposure:1.122,shoulder:.22,grain:.029},
  /** Between which heights of the sun, in radians, the light on a body is baked. */
  sun:[.5,.15],

  /** What stands at one place. `lamps`: something in it is brighter than a picture holds. */
  sites:[{name:'falls0',s:6970},{name:'falls1',s:13054},{name:'falls2',s:18408},
    {name:'tunnel0',s:12160,lamps:true},{name:'tunnel1',s:18934,lamps:true},{name:'tunnel2',s:28268,lamps:true}],
  siteReach:1700,
  /** The kinds of surfaces that world.js tells apart there. The hill over a tunnel is a dozen times its walls and farther away. */
  surfaces:{part:{error:.012},wall:{error:.012},pool:{error:.012},ground:{error:.1,texels:.2,within:130}},

  /** Leaves that are pictures on a mesh, by what the game calls them: cells in a row, from which alpha one sees them. */
  leaves:{sprays:{cells:2,test:.32},scrub:{cells:2,test:.36,importance:7/17,near:true}},
  /** Plants that are one card each, twelve numbers: its place and size, what it is, a seed, how much ground it covers, its light, and its list. */
  plants:{
    cells:4,test:.368,
    grass:r=>r[11]===0,
    /** Whether it is one of those that stand by themselves. */
    stands:r=>r[11]>0&&(r[5]>=4||r[11]===2),
    /** The game's `blade` (nature.js): where its picture is, how far one sees it, how it leans, how it is turned. */
    card(r){
      const code=r[5],seed=r[6],alpine=code>15.5,style=code>=16?2:code>=8?1:0,look=code>=4&&code<8?12+code-4:style*4+code%4
      return {cell:look,reach:code>=32?356:alpine||code<4||code>=8?97:code===6&&r[4]>2.6?1550:830,
        lean:alpine?.356+.507*(fract(seed*35.456)-.25):0,skew:(fract(seed*35.456)-.5)*.26,mirrored:fract(seed*43.225)<.5,turn:Math.sin(seed-.5)}
    },
    /** Those cells have soft edges and are thinned out near by. */
    soft:12,
  },
  /** The two grains of rock that stones get: what the game's materials do to a picture's light, and to the way it faces. */
  grain:[
    {picture:'textures/splits.webp',normals:'textures/splits.webp',across:[1,2],light:[.9,1.3],weights:[1,0,0],power:1,from:.496,gain:2.156,least:.236,most:1.837},
    {picture:'textures/shale.webp',normals:'textures/shale-n.webp',across:[0,1],light:[.7,1.1],weights:[.25,.6,.15],power:2.2,from:1,gain:1,least:0,most:9}],

  /** What moves. `apart` is how near the eye ever is, in metres; `inside`: from where one looks at it; `shadow`: it lies on the ground under it. */
  bodies:{
    car:{apart:1.625,shadow:true},
    cabin:{apart:1.125,inside:{at:[-.322,1.126,.257],room:[.09,.05,.08]}},
    other:{apart:5},
    flock:{apart:3.75,whole:true,stands:'torso0'},
  },
  /** Metres from the eye to a picture on one of them. */
  pictures:1.25,
  /**
   * What a part of a body is made of, from what the game's materials say of it: `solid`, `glass`, `lens` (a pane over
   * something bright), `lit` (a colour that needs no light), `mirror0`, or null for what is not worth drawing. `each` changes its numbers.
   */
  surface(p){
    if(p.mirror!==undefined)return 'mirror'+p.mirror
    if(p.transparent&&!p.path.startsWith('shell'))return null           // the covers of the gauges, a twentieth of a reflection
    if(p.path==='shell_windows')return 'glass'
    if(p.path==='shell_headlamp')return 'lens'
    if(p.picture==='dials')return 'lit'
    if(!p.picture&&p.type.includes('Basic')&&p.node.startsWith('hand'))return 'lit'
    return 'solid'
  },
  /** What metals mirror beside what their colour says: the emissive nodes of the game's finish.js. */
  each(p,{at,normal,color,finish}){
    const n=at.length/3,name=p.path.split('_').at(-1),metal=mean(finish,1)
    const shine={chrome:.84,mirror:.9,grilleSilver:.36,steel:.36,rim:.33,disc:.065}[name]??(p.path?0:metal>.9?.62:metal>.8?[.522,.321,.117]:0)
    for(let i=0;i<3*n;i++)color[i]+=shine[i%3]??shine
    if(name==='ivory'){
      // The game darkens it at its own, much finer vertices, by what is over them; the bodies' light does that here.
      const plain=[0,1,2].map(k=>percentile(color,k,.95))
      for(let i=0;i<n;i++)for(let k=0;k<3;k++)color[3*i+k]=plain[k]*clamp(normal[3*i+1]*.38+.904,.51,1.06)/1.06
    }
    if((name==='grille'||name==='grilleSilver')&&p.path.startsWith('shell'))for(let i=0;i<n;i++){
      // From where one stands the slats over the engine are one dusty plate (`oxidised` there).
      if(at[3*i+2]<=1.44||Math.abs(at[3*i])>=.41)continue
      const share=name==='grille'?1:.6
      for(let k=0;k<3;k++)color[3*i+k]=color[3*i+k]*(1-share)+.06*share
      finish[3*i+1]*=1-share;finish[3*i]=.8
    }
  },
  /** The dials have lamps of their own (`instrument`): the light that leaves them, for a colour at u, v from the lower left. */
  shades:{dials(rgb,u,v){
    const x=fract(u*6)-.5,y=v-.5,s=(1-smooth(.196,.265,x*x+y*y))*(.91+.18*y),k=.266*s+.022
    return rgb.map(c=>c*k)
  }},

  /**
   * Lines of the game's programs that a picture of its light cannot have, and what they are for a bake: the air before a surface,
   * the car on it, and, apart from the rest, what the water mirrors. How much water a pixel covers is for the eye on the road.
   */
  source:{
    'src/light.js':[['return mix(surface,haze,opacity);','return surface;']],
    'src/materials.js':[
      ['const occ=texture(a.contact,local.div(vec2(4.4,6.8)).add(.5)).r','const occ=float(0)'],
      ['road.outputNode=vec4(output.rgb.mul(through).add(varying(scatterIn)),output.a)','road.outputNode=output']],
    'src/water.js':[['const reflected=mirrored(','const reflected=vec3(window.waterMirrors=uniform(0)),drawnThere=mirrored('],
      ['let area=max(length(dpdx(p.xz)),.32*length(dpdy(p.xz)));','let area=.00075*distance*max(1.,.32*distance/max(.7,eye.y-p.y));'],
      ['let footprint=max(length(dpdx(q)),.46*length(dpdy(q)));','let footprint=.00075*d*max(1.,.46*d/max(.7,eye.y-p.y));']],
    'src/massif.js':[
      ['return mix(shore,aerial(shore,p,eye,sun,gold),atmosphere);','return shore;'],
      ['mat.colorNode=mat.colorNode.mul(weights.x).add(scatter.rgb.mul(weights.y))',''],
      ['mat.opacityNode=weights.z',''],['mat.receiverNode=weights.z','']],
  },

  /** The files one hears. */
  sounds:'sound',

  /** For the programs: the game's own formulas, as numbers. */
  look:{
    /** The haze: so many metres are clear, how bright it is away from the sun, and from where to where what is near stops being clear. */
    air:{clear:36,base:.624,near:[990,4020.3]},
    /** The lens: how much of all light it scatters, how much more of what is brighter than from..to, and the most of it. */
    glow:{all:.027,bright:.5,from:.398,to:1.31,most:6,tint:[.108,.092,.086]},
    /** The edge of the picture is darker, and the paper has a colour. */
    paper:{edge:1.11,tint:[1.021,1.021,.982]},
    bodies:{
      /** What gets under and into them has been on something else first. */
      bounced:[.24,.215,.185],
      glass:{least:.083,edge:.82,grey:.34,tint:[.81,.96,.89],inside:.29,own:[.001,.003,.0025],keeps:[.321,.027]},
      mirror:.94,
      /** Inside one: leather and vinyl that are nearly black and shine by themselves (cabin-light.js), and what comes through the panes. */
      own:[.017,.0155,.014],inside:[.36,.33,.3],
    },
    wind:{far:[.034,2.2,.52,.24],near:[.027,.12,.81],across:.387},
    waves:{size:[.043,.0127],speed:[.011,.006,-.0041,.0052],flat:[9,.04],sun:5},
  },
  /** The negative and its paper, for light that is multiplied with the exposure: what one sees of it, from 0 to 1, with `strength` of the shoulder. */
  develop(rgb,strength){return paper(shoulder(rgb,strength))},
}
const mean=(a,k)=>{let s=0;for(let i=k;i<a.length;i+=3)s+=a[i];return s/(a.length/3)}
const percentile=(a,k,q)=>{const v=Array.from({length:a.length/3},(_,i)=>a[3*i+k]).sort((x,y)=>x-y),t=(v.length-1)*q,i=Math.floor(t);return v[i]+((v[i+1]??v[i])-v[i])*(t-i)}

const by=(m,v)=>m.map(r=>r[0]*v[0]+r[1]*v[1]+r[2]*v[2])
const TO=[[.6274,.3293,.0433],[.0691,.9195,.0113],[.0164,.088,.8956]],BACK=[[1.6605,-.5876,-.0728],[-.1246,1.1329,-.0083],[-.0182,-.1006,1.1187]]
const INTO=[[.856627153315983,.0951212405381588,.0482516061458583],[.137318972929847,.761241990602591,.101439036467562],[.11189821299995,.0767994186031903,.811302368396859]]
const OUT=[[1.1271005818144368,-.11060664309660323,-.016493938717834573],[-.1413297634984383,1.157823702216272,-.016493938717834257],[-.14132976349843826,-.11060664309660294,1.2519364065950405]]
// The end of the game's develop.js for light that its shoulder has seen: Three's AgX, sRGB, the dyes.
function paper(rgb){
  let c=by(INTO,by(TO,rgb)).map(v=>{const x=clamp((Math.log2(Math.max(v,1e-10))+12.47393)/(4.026069+12.47393));return 15.5*x**6-40.14*x**5+31.96*x**4-6.868*x**3+.4298*x**2+.1191*x-.00232})
  c=by(BACK,by(OUT,c).map(v=>Math.max(v,0)**2.2)).map(v=>{const x=clamp(v);return x<=.0031308?x*12.92:1.055*x**(1/2.4)-.055})
  const lum=c[0]*.2126+c[1]*.7152+c[2]*.0722,join=.036,black=.024,y=Math.sqrt(join*join+.00271),slope=join/y,t=clamp((lum-.072)/(.36-.072))
  return c.map(v=>{
    const x=(lum+(v-lum)*1.154-.41)*1.142+.401,p=Math.max(x,join),q=p-x,toe=Math.sqrt(p*p+.00271)-slope*q/(1+slope/(y-black)*q)
    return clamp(toe+(x-toe)*t*t*(3-2*t))
  })
}
// What `highlightShoulder` does. How much glow is around a pixel is taken from its own light, as if its surroundings were like it.
function shoulder(c,strength){
  const luma=c[0]*.213+c[1]*.715+c[2]*.072,most=Math.max(...c),key=luma+(most-luma)*.37,wide=smooth(.028,.21,.027+.5*smooth(.398,1.31,most))
  const gain=(1+17.9*key*key)**(-(.301+(.644-.301)*wide)*strength),x=key*gain,hot=Math.max(0,x-1.51),line=1-hot*hot/Math.max(.001,x*(hot+5.83+(3.47-5.83)*wide))
  return c.map(v=>v*gain*line)
}
