import type * as THREE from 'three/webgpu';

/**
 * What three.js knows about a frame and the host cannot: how large the scene is drawn before it is scaled up, what its
 * geometry and textures take, and what the rays can hit. Read once a frame, and only while somebody looks.
 */
export function watchRenderer(renderer:THREE.WebGPURenderer,rays?:()=>any){
  const stats=(globalThis as any).ThreeRT?.stats;
  if(!stats)return;
  let width=0,height=0,mode='';
  const render=renderer.render;
  renderer.render=function(this:any,scene:any,camera:any,...rest:any[]){
    // The player's view: the full screen passes are drawn with an orthographic camera, shadow maps not through here.
    if(camera?.isPerspectiveCamera&&scene?.isScene){
      const target=this.getRenderTarget();
      width=target?target.width:this.domElement.width;
      height=target?target.height:this.domElement.height;
    }
    return (render as any).call(this,scene,camera,...rest);
  } as any;
  stats.source(()=>{
    const {render:drawn,memory}=renderer.info as any,rt=rays?.();
    const now=rays?rt?.active?'ray traced':'raster':'raster';
    if(now!==mode)stats.mode(mode=now);
    return {
      triangles:drawn.triangles,
      renderWidth:rt?.active?rt.renderWidth:width,renderHeight:rt?.active?rt.renderHeight:height,
      geometryBytes:memory.attributesSize+memory.indexAttributesSize+memory.storageAttributesSize,
      textureBytes:memory.texturesSize,
      ...(rt?.active?{rayInstances:rt.instances,rayTriangles:rt.triangles,lights:rt.lights}:{}),
    };
  });
}
