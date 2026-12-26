import * as THREE from 'three/webgpu';
import {float,isolate,materialEnvIntensity,normalWorld,pmremTexture} from 'three/tsl';

/**
 * The same materials with less to compute, for a GPU that cannot shade the project's own (`renderer.setPlainMaterials`).
 *
 * What costs a weak GPU most in a physical material is the mirror half of its light: reflections of the sky, the
 * highlight of each lamp, the normal and roughness maps that give both their grain. Its plain twin keeps the colour,
 * the lamps, the sun with its shadow, the light of the sky and whatever glows. The twins are compiled beside the
 * running game and take over together, and so do the project's own where a game began with the twins. A project's
 * materials are never touched, so what it animates goes on.
 */
type Source=THREE.MeshStandardMaterial&THREE.NodeMaterial&{isMeshStandardMaterial?:boolean;isMeshStandardNodeMaterial?:boolean};
type Twin=THREE.MeshLambertNodeMaterial;
type Builder=THREE.NodeBuilder&{environmentNode?:any;context:any};

/** The light of the sky on a surface, without its reflection. */
class SkyLight extends (THREE as any).LightingNode {
  static get type(){return 'ThreeRTSkyLight';}
  setup(builder:Builder){
    const from=builder.environmentNode, sky=from.isTextureNode?pmremTexture(from.value):from;
    const light=sky.context({getUV:()=>normalWorld,getTextureLevel:()=>float(1)});
    builder.context.irradiance.addAssign(isolate(light.mul(Math.PI).mul(materialEnvIntensity)));
  }
}
class PlainMaterial extends THREE.MeshLambertNodeMaterial {
  override setupEnvironment(builder:THREE.NodeBuilder):any{
    return (builder as Builder).environmentNode?new SkyLight():null;
  }
}

const COPIED=['name','side','shadowSide','vertexColors','map','alphaMap','alphaTest','alphaToCoverage','lightMap','lightMapIntensity',
  'aoMap','aoMapIntensity','emissiveMap','depthTest','depthWrite','colorWrite','fog','flatShading','polygonOffset','polygonOffsetFactor',
  'polygonOffsetUnits','premultipliedAlpha','dithering','colorNode','opacityNode','emissiveNode','positionNode','maskNode','alphaTestNode',
  'aoNode','geometryNode','vertexNode','displacementMap','displacementScale','displacementBias'] as const;

function twin(m:Source):Twin{
  const plain=new PlainMaterial();
  for(const key of COPIED)if((m as any)[key]!==undefined)(plain as any)[key]=(m as any)[key];
  plain.userData=m.userData;
  return plain;
}

export function plainMaterials(renderer:THREE.WebGPURenderer){
  const twins=new Map<Source,{plain:Twin;version:number}>();
  const own=renderer as any;
  /** The scenes the game has drawn, into what and how deep in other renders: three.js keeps what it builds by all that. */
  const views=new Map<THREE.Scene,{camera:THREE.Camera;target:any;mrt:any;context:any;depth:number}>();
  // Which of the two sets is asked for, which is drawn, which is being compiled ahead, and which have been.
  let wanted=false,drawn=false,ahead:boolean|undefined,round=0;
  const ready=new Set<boolean>();
  const suits=(m:any):m is Source=>(m.isMeshStandardMaterial||m.isMeshStandardNodeMaterial)&&!m.transparent&&!(m.transmission>0);
  function plainOf(m:Source){
    let entry=twins.get(m);
    if(!entry||entry.version!==m.version){
      entry?.plain.dispose();
      twins.set(m,entry={plain:twin(m),version:m.version});
      if(!entry.plain.userData)entry.plain.userData={};
      m.addEventListener('dispose',()=>{twins.get(m)?.plain.dispose();twins.delete(m);});
    }
    const {plain}=entry;
    // What a game may move from frame to frame. A metal has no colour but its reflection: keep half of it.
    plain.color.copy(m.color).multiplyScalar(1-0.5*m.metalness);
    plain.emissive.copy(m.emissive);
    plain.emissiveIntensity=m.emissiveIntensity;
    plain.opacity=m.opacity;
    plain.visible=m.visible;
    return plain;
  }
  const draw=own.renderObject;
  own.renderObject=function(object:any,scene:any,camera:any,geometry:any,material:any,...rest:any[]){
    // While three.js collects what to compile ahead, that set. Else the one that is drawn.
    const swap=this._compilationPromises?ahead??drawn:drawn;
    if(swap&&!scene.overrideMaterial&&suits(material))material=plainOf(material);
    return draw.call(this,object,scene,camera,geometry,material,...rest);
  };
  const render=own.render;
  own.render=function(scene:any,camera:any,...rest:any[]){
    if(scene?.isScene&&camera?.isPerspectiveCamera&&!views.has(scene))
      views.set(scene,{camera,target:this.getRenderTarget(),mrt:this.getMRT(),context:this.contextNode,depth:this._callDepth});
    return render.call(this,scene,camera,...rest);
  };
  /** One set after the other: `ahead` says which one three.js collects. */
  let queue=Promise.resolve();
  const compile=(plain:boolean,turn:number)=>queue=queue.then(async()=>{
    if(turn!==round)return;
    if(!ready.has(plain)){
      const all:Promise<void>[]=[];
      ahead=plain;
      for(const [scene,{camera,target,mrt,context,depth}] of views){
        const before=[own.getRenderTarget(),own.getMRT(),own.contextNode,own._callDepth];
        own.setRenderTarget(target);own.setMRT(mrt);own.contextNode=context;own._callDepth=depth;
        try{all.push(own.compileAsync(scene,camera));}
        finally{
          own.setRenderTarget(before[0]);own.setMRT(before[1]);own.contextNode=before[2];own._callDepth=before[3];
        }
      }
      await Promise.all(all).catch(error=>console.warn(`${plain?'Plain':'Physical'} materials: ${error}`));
      ahead=undefined;
      ready.add(plain);
    }
    if(turn===round)drawn=plain;
  });
  return (on:boolean)=>{
    if(on===wanted)return;
    wanted=on;
    round++;
    // What has been drawn so far is there. With nothing drawn yet the set asked for is the first to be compiled.
    if(views.size)ready.add(drawn);
    if(ready.has(on)||!views.size)drawn=on;
    else void compile(on,round);
  };
}
