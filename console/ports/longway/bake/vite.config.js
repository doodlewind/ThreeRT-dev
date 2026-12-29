// Serves the game's own source, read only, next to the bake page of this port.
// Nothing is written into the game's directory: the dependency cache goes to
// the bake output directory.
import {createHash} from 'node:crypto'
import {readdirSync,readFileSync,createReadStream,statSync} from 'node:fs'
import path from 'node:path'

const game=path.resolve(process.env.LONGWAY||'')
const out=path.resolve(process.env.OUT||'')
if(!process.env.LONGWAY||!process.env.OUT)throw new Error('set LONGWAY (the game) and OUT (bake output)')
const here=import.meta.dirname
const media={}
for(const folder of ['terrain','models','textures','sound'])for(const name of readdirSync(game+'/public/'+folder)){
  if(name.startsWith('.'))continue
  const file=folder+'/'+name,data=readFileSync(game+'/public/'+file)
  media[file]={bytes:data.length,version:createHash('sha256').update(data).digest('hex').slice(0,16)}
}
// The bake wants the light that leaves a surface, before the air between it and
// the eye, and no car in it. Both are inside the game's shaders, so those lines
// change on their way to the browser. A line that is gone stops the bake.
const changes=process.env.BAKE?{
  '/src/light.js':[['return mix(surface,haze,opacity);','return surface;']],
  '/src/materials.js':[
    ['const occ=texture(a.contact,local.div(vec2(4.4,6.8)).add(.5)).r','const occ=float(0)'],
    ['road.outputNode=vec4(output.rgb.mul(through).add(varying(scatterIn)),output.a)','road.outputNode=output']],
  // What the water mirrors is the console's to draw: the bake asks for the rest with none of it, and with all.
  '/src/water.js':[['const reflected=mirrored(','const reflected=vec3(window.waterMirrors=uniform(0)),drawnThere=mirrored('],
    // How much water a pixel covers, for the eye on the road and not for the picture that is baked.
    ['let area=max(length(dpdx(p.xz)),.32*length(dpdy(p.xz)));','let area=.00075*distance*max(1.,.32*distance/max(.7,eye.y-p.y));'],
    ['let footprint=max(length(dpdx(q)),.46*length(dpdy(q)));','let footprint=.00075*d*max(1.,.46*d/max(.7,eye.y-p.y));']],
  '/src/massif.js':[
    ['return mix(shore,aerial(shore,p,eye,sun,gold),atmosphere);','return shore;'],
    ['mat.colorNode=mat.colorNode.mul(weights.x).add(scatter.rgb.mul(weights.y))',''],
    ['mat.opacityNode=weights.z',''],['mat.receiverNode=weights.z','']],
}:{}
export default {
  root:game,
  configFile:false,
  cacheDir:out+'/vite'+(process.env.BAKE?'-bake':'')+(process.env.PORT==='4192'?'-2':''),
  define:{__LONGWAY_MEDIA__:JSON.stringify(media)},
  server:{port:+(process.env.PORT||4190),strictPort:true,fs:{allow:[game,here]},
    headers:{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'},
    watch:null,hmr:false},
  plugins:[{
    name:'bake-page',
    async resolveId(id,from){
      // three comes from the game's own packages, as one shared instance
      if(id.startsWith('three')&&from?.startsWith(here))return this.resolve(id,game+'/src/main.js',{skipSelf:true})
      if(id.startsWith('@game/'))return game+'/src/'+id.slice(6)
    },
    transform(code,id){
      const list=changes[id.split('?')[0].slice(game.length)]
      if(!list)return
      for(const [from,to] of list){
        if(code.split(from).length!==2)throw new Error(id+' has changed: '+from)
        code=code.replace(from,()=>to)
      }
      return {code,map:null}
    },
    configureServer(server){
      server.middlewares.use('/bake.html',async(req,res)=>{
        res.setHeader('Content-Type','text/html')
        res.setHeader('Cross-Origin-Opener-Policy','same-origin')
        res.setHeader('Cross-Origin-Embedder-Policy','require-corp')
        // the transform adds the client that carries __LONGWAY_MEDIA__
        res.end(await server.transformIndexHtml('/bake.html','<!doctype html><canvas id=c></canvas><script type="module" src="/@fs'+here+'/page.js"></script>'))
      })
    },
  }],
}
