import * as THREE from 'three/webgpu';
import { installDrawingPipeline } from '../../webgpu/js/admission.ts';
import * as TSL from 'three/tsl';
import { restingAnimation } from './demand.ts';

// The r188 WebGPU frontend supplies Three's TSL compiler, render target and
// extension APIs. Android installs native scene projection and GPU programs
// at construction, including when a project uses Three's familiar spelling.
const host=globalThis as any;
if(host.__threeRTRaster){
  class WebGPURenderer extends THREE.WebGPURenderer {
    override async init(){
      if(!this.initialized) installDrawingPipeline(this, THREE.StandardDrawingPipeline);
      const first=!this.initialized,ready=await super.init();
      if(first&&host.__turns)restingAnimation(this,host.__turns);
      host.__compatibility?.changed();
      return ready;
    }
    constructor(options:any={}){
      const {context,getFallback,forceWebGL,quality,...settings}=options;
      super({...settings,canvas:settings.canvas??host.__threertGpuCanvas});
      host.__threeRTRaster(this,quality);
    }
  }
  host.THREE={...THREE,WebGPURenderer};
}else host.THREE=THREE; // Browser reference and offline material tests.
host.TSL=TSL;
