// Optional HDR resolve for a WebGPU RenderPipeline with colour, depth and
// unjittered three/tsl velocity. The ray lighting history remains separate.
import * as T from "three/webgpu";
import { Fn, OnBeforeFrameUpdate, OnBeforeRenderPipeline, OnAfterRenderPipeline, context, float, int, ivec2, luminance, mix,
  passTexture, texture, uniform, uv, vec2, vec3, vec4, velocity } from "three/tsl";
import { RenderGraph } from "../../graph/graph.ts";
import { SuperResolution } from "./superres.ts";

export interface ResolveOptions {
  /** Baseline weight of the current image at rest, in (0,1]. */
  current?:number;
  /** Motion scale in input pixels for a responsive resolve. */
  motion?:number;
  /** Radius in render texels. Zero disables projection offsets. */
  jitter?:number;
}

export function resolveSettings(options:ResolveOptions={}) {
  const {current=.127,motion=9,jitter=.418}=options;
  if(![current,motion,jitter].every(Number.isFinite)||current<=0||current>1||motion<=0||jitter<0||jitter>.5)
    throw new RangeError("Invalid resolve weight, motion scale or jitter radius");
  return {current,motion,jitter};
}

// Symmetric pairs in a 4x4 stratification. A restart always begins at
// the centre and the complete pattern has zero mean on both axes.
export const offsets=[[0,0],[-3,1],[3,-1],[1,3],[-1,-3],[-1,1],[1,-1],[3,3],[-3,-3],
  [1,1],[-1,-1],[3,1],[-3,-1],[1,-3],[-1,3],[-3,3],[3,-3]] as const;

const hdrTarget=()=>new T.RenderTarget(1,1,{type:T.HalfFloatType,depthBuffer:false,generateMipmaps:false});

// A temporal scene pass can satisfy the display resolve directly. Only
// cooperate for the exact attachments of this pipeline invocation.
interface ResolveRequest {
  camera:T.Camera;
  projection:T.Matrix4;
  depth:T.Texture;
  vectors:T.Texture;
  display:T.RenderTarget;
  reset:boolean;
  complete?: "provider" | "motion";
  jitter:T.Vector2;
  resolve(renderer:T.WebGPURenderer, source:T.RenderTarget, dx:number, dy:number, reset:boolean):void;
}
const pending=new WeakMap<T.Texture,ResolveRequest>();

export function displayResolve(target:T.RenderTarget,camera:T.Camera) {
  const color=target.textures.find(t=>t.name==="output");
  const request=color && pending.get(color);
  if(request && request.camera===camera && request.depth===target.depthTexture &&
    request.vectors!==color && target.textures.includes(request.vectors) && !request.complete) return request;
}

export class MotionResolve extends T.Node<"vec4"> {
  private readonly image:T.TextureNode;
  private readonly depthMap:T.TextureNode;
  private readonly vectors:T.TextureNode;
  private readonly camera:T.PerspectiveCamera;
  private readonly settings:Required<ResolveOptions>;
  private readonly current=hdrTarget();
  private readonly last=hdrTarget();
  private readonly lastDepth=new T.RenderTarget(1,1,{depthBuffer:false,depthTexture:new T.DepthTexture(1,1)});
  private readonly material=new T.NodeMaterial();
  private readonly quad=new T.QuadMesh(this.material);
  private readonly shift=uniform(new T.Vector2());
  private readonly priorOffset=uniform(new T.Vector2());
  private readonly valid=uniform(0);
  private readonly screen=new T.Vector2();
  private readonly projection=new T.Matrix4();
  private readonly inverse=new T.Matrix4();
  private index=0;
  private initialized=false;
  private registered?:T.Texture;
  private readonly request:ResolveRequest;
  private readonly inputs:readonly [T.TextureNode,T.TextureNode,T.TextureNode];
  private saved?:T.RendererUtils.RendererState;
  private readonly result=passTexture(this as unknown as T.PassNode,this.current.texture);

  constructor(image:T.TextureNode,depth:T.TextureNode,vectors:T.TextureNode,camera:T.PerspectiveCamera,options:ResolveOptions={}){
    super("vec4");
    this.image=image;
    this.depthMap=depth;
    this.vectors=vectors;
    this.camera=camera;
    this.settings=resolveSettings(options);
    this.request={camera,projection:this.projection,depth:depth.value,vectors:vectors.value,
      display:this.current,reset:true,jitter:this.shift.value,
      resolve:(renderer,source,dx,dy,reset)=>{
        const color=source.textures.find(t=>t.name==="output")!;
        const motion=source.textures.find(t=>t.name===this.vectors.value.name)!;
        this.shift.value.set(dx,dy);
        if(reset)this.initialized=false;
        if(source.width<this.screen.x&&source.height<this.screen.y&&this.upscale(renderer,color,source.depthTexture!,motion))return;
        this.filter(renderer,color,source.depthTexture!,motion);
      }};
    // Use plain samplers here. The source pass is scheduled once in setup,
    // even when the filter consumes its internal, pre-resolve attachments.
    this.inputs=[texture(image.value),texture(depth.value),texture(vectors.value)];
    this.updateBeforeType=T.NodeUpdateType.FRAME;
    this.current.texture.name="Motion resolve";
    this.material.name="Motion resolve";
  }

  getTextureNode():T.TextureNode{return this.result;}

  reset(){
    this.request.reset=true;
    this.index=0;
    this.initialized=false;
  }

  /** The size of what the pipeline draws into: a target of the application, or the window. Or a share of it. */
  private share=1;
  private measure(renderer:T.NodeBuilder["renderer"]){
    const target=renderer.getRenderTarget();
    if(target)this.screen.set(target.width,target.height);
    else renderer.getDrawingBufferSize(this.screen);
    if(this.share<1)this.screen.multiplyScalar(this.share).floor();
  }

  /** Accumulates on a coarser grid than the display's, for a GPU that cannot fill it. Whoever reads the result enlarges it. */
  setResolutionScale(share:number){
    if(!(share>0&&share<=1))throw new RangeError("Expected a share above 0 and up to 1");
    this.share=share;
    return this;
  }

  private begin(renderer:T.NodeBuilder["renderer"]){
    const camera=this.camera;
    if(camera.coordinateSystem!==renderer.coordinateSystem){
      camera.coordinateSystem=renderer.coordinateSystem;
      camera.updateProjectionMatrix();
    }
    this.measure(renderer);
    this.current.setSize(this.screen.x,this.screen.y);
    const w=Math.max(1,this.image.value.width),h=Math.max(1,this.image.value.height);
    const [dx,dy]=offsets[this.index];
    const span=this.settings.jitter/3;
    this.shift.value.set(dx*span,dy*span);
    this.projection.copy(camera.projectionMatrix);
    this.inverse.copy(camera.projectionMatrixInverse);
    velocity.setProjectionMatrix(this.projection);
    camera.projectionMatrix.elements[8]+=2*dx*span/w;
    camera.projectionMatrix.elements[9]-=2*dy*span/h;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    this.request.complete=undefined;
    this.request.depth=this.depthMap.value;
    this.request.vectors=this.vectors.value;
    this.registered=this.image.value;
    pending.set(this.registered,this.request);
  }
  private end(){
    if(!this.registered)return;
    if(pending.get(this.registered)===this.request)pending.delete(this.registered);
    this.registered=undefined;
    this.camera.projectionMatrix.copy(this.projection);
    this.camera.projectionMatrixInverse.copy(this.inverse);
    velocity.setProjectionMatrix(null);
    this.index=this.index===offsets.length-1 ? 1 : this.index+1;
  }

  override setup(builder:T.NodeBuilder):T.TextureNode{
    const pipeline=(builder.context as {renderPipelineState?:{viewOffsetOwner?:unknown}}).renderPipelineState;
    if(builder.renderPipeline&&pipeline) {
      if(pipeline.viewOffsetOwner&&pipeline.viewOffsetOwner!==this)throw new Error("Projection already owned by a temporal pass");
      if(!pipeline.viewOffsetOwner){
        pipeline.viewOffsetOwner=this;
        // The graph may read the view's depth before it reaches this node. A
        // callback of the pipeline runs ahead of the view in any order, but not
        // on the frame that builds the graph, where the node itself has to.
        const renderer=builder.renderer;
        OnBeforeRenderPipeline(()=>this.begin(renderer)).build(builder);
        OnBeforeFrameUpdate(()=>{ if(!this.registered)this.begin(renderer); }).build(builder);
        OnAfterRenderPipeline(()=>this.end());
      }
    }
    this.image.build(builder);
    this.depthMap.build(builder);
    this.vectors.build(builder);
    const shared=context((builder as T.NodeBuilder & {getSharedContext():Record<string,unknown>}).getSharedContext());
    this.material.contextNode=shared;
    const {current,motion}=this.settings;
    const zStore=this.lastDepth.depthTexture!;
    const depth=this.depthMap.value;
    if(depth.format!==T.DepthFormat && depth.format!==T.DepthStencilFormat)
      throw new TypeError("Motion resolve requires a scene depth attachment");
    zStore.format=depth.format;
    zStore.type=this.depthMap.value.type;
    zStore.name="Motion resolve depth";
    const priorZ=texture(zStore);
    const [image,depthInput,vectors]=this.inputs;
    this.material.fragmentNode=Fn(()=>{
      const screen=uv();
      const extent=vec2(image.size(int(0)) as T.Node<"ivec2">);
      const at=screen.mul(extent).sub(this.shift).sub(.5);
      const texel=at.round().clamp(vec2(0),extent.sub(1));
      const centre=ivec2(texel);
      const dp=at.sub(texel);
      const motionUV=vectors.load(centre).xy.mul(vec2(.5,-.5));
      const speed=motionUV.mul(extent).length();
      const past=screen.sub(motionUV);
      const history=texture(this.last.texture,past);
      // Test both revealing and occluding edges with a relative tolerance.
      // Read the actual previous depth texel, undoing its subpixel shift.
      const priorExtent=vec2(priorZ.size(int(0)) as T.Node<"ivec2">);
      const prior=ivec2(past.mul(priorExtent).sub(this.priorOffset).floor().clamp(vec2(0),priorExtent.sub(1)));
      const previous=priorZ.load(prior).r;
      const z=depthInput.load(centre).r;
      const inverse=this.camera.reversedDepth?z:z.oneMinus();
      const mismatch=z.sub(previous).abs().div(inverse.max(.00025));
      const confidence=mismatch.smoothstep(.009,.066).oneMinus();
      const inside=past.greaterThanEqual(0).all().and(past.lessThanEqual(1).all());
      // Jitter can alternate between two static depth layers, even with
      // perfect velocities. Accept the previous layer only while it is
      // still visible nearby, with matching local screen motion. An
      // actual disocclusion or moving edge must still lose its history.
      const supported=confidence.toVar(), discontinuity=float(0).toVar();
      const relativeSpeed=float(0).toVar();
      const compress=(rgb:T.Node<"vec3">)=>rgb.div(luminance(rgb).mul(.34).add(1));
      const m1=vec3(0).toVar(),m2=vec3(0).toVar(),sum=vec3(0).toVar(),weights=float(0).toVar();
      const coverage=float(0).toVar();
      // Never give thin high-contrast features an unconditional history
      // lock. Keep a local variance bound even on rails and moving hair.
      for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
        const pixel=ivec2(texel.add(vec2(i,j)).clamp(vec2(0),extent.sub(1)));
        if(Math.abs(i)+Math.abs(j)===1){
          const q=depthInput.load(pixel).r;
          const distance=(this.camera.reversedDepth?q:q.oneMinus()).max(.00025);
          const similarity=q.sub(previous).abs().div(distance).smoothstep(.009,.066).oneMinus();
          supported.assign(supported.max(similarity));
          discontinuity.assign(discontinuity.max(q.sub(z).abs().div(distance.max(inverse))));
          const v=vectors.load(pixel).xy.mul(vec2(.5,-.5));
          relativeSpeed.assign(relativeSpeed.max(v.sub(motionUV).mul(extent).length()));
        }
        const sample=image.load(pixel).toVar();
        const value=compress(sample.rgb.max(0)).toVar();
        const d=dp.sub(vec2(i,j));
        const w=d.dot(d).mul(-2.76).exp();
        m1.addAssign(value);
        m2.addAssign(value.mul(value));
        sum.addAssign(value.mul(w));
        coverage.addAssign(sample.a.mul(w));
        weights.addAssign(w);
      }
      const now=sum.div(weights.max(.001));
      const mean=m1.div(9);
      const movement=speed.div(motion).saturate();
      const width=m2.div(9).sub(mean.mul(mean)).max(0).sqrt().mul(movement.mul(-.58).add(1.453)).add(.00031);
      const old=compress(history.rgb);
      const clamped=old.clamp(mean.sub(width),mean.add(width));
      const change=luminance(old).sub(luminance(now)).abs().div(luminance(mean).add(.041));
      const fine=discontinuity.smoothstep(.035,.13)
        .mul(relativeSpeed.smoothstep(.12,.64).oneMinus())
        .mul(speed.smoothstep(.55,2.2).oneMinus());
      const valid=inside.select(mix(confidence,supported,fine).mul(this.valid),float(0));
      const reactive=change.smoothstep(.21,.95).mul(.554).mul(fine.oneMinus());
      const trust=movement.mul(.43).add(current).add(reactive).saturate().oneMinus().mul(valid);
      const c=mix(now,clamped,trust);
      const linear=c.div(luminance(c).mul(-.34).add(1).max(.0001));
      return vec4(linear,coverage.div(weights.max(.001)));
    })();
    this.material.needsUpdate=true;
    return this.result;
  }

  override updateBefore(frame:T.NodeFrame){
    if(this.registered && this.request.complete){
      this.request.reset=false;
      if(this.request.complete==="provider")this.initialized=false;
      return;
    }
    this.request.reset=true;
    this.filter(frame.renderer!,this.image.value,this.depthMap.value,this.vectors.value);
    return undefined;
  }

  /** Samples of a smaller view accumulate on the display's own grid. */
  private superResolution?:SuperResolution;
  private graph?:RenderGraph;
  private upscale(renderer:T.WebGPURenderer,image:T.Texture,depth:T.Texture,vectors:T.Texture){
    const backend=renderer.backend as unknown as {device?:GPUDevice;get(t:T.Texture):{texture:GPUTexture}};
    if(!backend.device)return false;
    renderer.initRenderTarget(this.current);
    const [color,z,velocity,output]=[image,depth,vectors,this.current.texture].map(t=>backend.get(t).texture);
    this.superResolution??=new SuperResolution(backend.device);
    // It can be at work in any draw of the application, and not only in a traced view.
    const graph=this.graph??=new RenderGraph(backend.device);
    graph.beginRecording(renderer.info.frame);
    this.superResolution.record(graph,{color:color!,depth:z!,velocity:velocity!,motionScale:[.5,-.5],output:output!,
      camera:this.camera,projection:this.projection,dx:this.shift.value.x,dy:this.shift.value.y,exposure:Math.max(renderer.toneMappingExposure,1e-5),reset:!this.initialized});
    graph.endRecordingAndExecute();
    this.initialized=true;
    return true;
  }

  private filter(renderer:T.NodeBuilder["renderer"],image:T.Texture,depth:T.Texture,vectors:T.Texture){
    this.inputs[0].value=image;
    this.inputs[1].value=depth;
    this.inputs[2].value=vectors;
    if(!this.registered)this.measure(renderer);
    if(this.screen.x!==this.last.width||this.screen.y!==this.last.height) {
      this.current.setSize(this.screen.x,this.screen.y);
      this.last.setSize(this.screen.x,this.screen.y);
      this.initialized=false;
    }
    const w=depth.width,h=depth.height;
    if(!w||!h)throw new Error("Motion resolve needs a depth texture");
    // Reprojection reads the previous depth grid at its original extent.
    // Replace it only after that draw has consumed the previous sample.
    if(!this.initialized)this.lastDepth.setSize(w,h);
    this.saved=T.RendererUtils.resetRendererState(renderer,this.saved??T.RendererUtils.saveRendererState(renderer));
    try {
      this.valid.value=Number(this.initialized);
      if(!this.initialized) {
        renderer.setRenderTarget(this.last);
        renderer.clear();
      }
      renderer.setRenderTarget(this.current);
      this.quad.render(renderer);
      renderer.setRenderTarget(null);
      renderer.copyTextureToTexture(this.current.texture,this.last.texture);
      this.lastDepth.setSize(w,h);
      renderer.copyTextureToTexture(depth,this.lastDepth.depthTexture!);
      this.priorOffset.value.copy(this.shift.value);
      this.initialized=true;
    }finally{
      T.RendererUtils.restoreRendererState(renderer,this.saved);
    }
  }

  override dispose(){
    this.end();
    this.superResolution?.dispose();
    this.graph?.dispose();
    this.material.dispose();
    this.current.dispose();
    this.last.dispose();
    this.lastDepth.dispose();
    super.dispose();
  }
}

export function createMotionResolve(image:T.TextureNode,depth:T.TextureNode,vectors:T.TextureNode,camera:T.PerspectiveCamera,options?:ResolveOptions) {
  return new MotionResolve(image,depth,vectors,camera,options);
}
