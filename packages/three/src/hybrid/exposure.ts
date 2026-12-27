// Scene-referred, centre-weighted metering for a linear HDR texture.
// No readback and no dependence on the renderer clock, view or scene units.
import * as T from "three/webgpu";
import { Fn, Loop, context, float, int, ivec2, luminance, mix, passTexture, texture, textureLoad, uniform, uv, vec2, vec4 } from "three/tsl";

export interface ExposureOptions {
  /** Metered luminance at the output of this pass, before tone mapping. */
  middleGrey?: number;
  /** Bounds on linear gain. */
  minimum?: number;
  maximum?: number;
  /** Time to remove half the error in stops when raising or lowering gain. */
  brighten?: number;
  dim?: number;
}

export interface LocalExposureOptions {
  /** Fraction of large-scale contrast to compress, in [0,1]. */
  strength?: number;
  /** Maximum gain increase and decrease relative to global exposure, in stops. */
  shadows?: number;
  highlights?: number;
}

export function exposureSettings(options: ExposureOptions = {}) {
  const {middleGrey=.18,minimum=.25,maximum=8,brighten=.48,dim=.16}=options;
  if (![middleGrey,minimum,maximum,brighten,dim].every(n=>Number.isFinite(n)&&n>0) || minimum>maximum || maximum>65504 || minimum<1/65504) {
    throw new RangeError("Invalid exposure range, luminance or half-life");
  }
  return {middleGrey,minimum,maximum,brighten,dim};
}

const width=32, height=18;
const target=(w:number,h:number)=>new T.RenderTarget(w,h,{type:T.HalfFloatType,depthBuffer:false,generateMipmaps:false});

// The gain that each renderer gives its picture, for the passes before the meter.
const gains=new WeakMap<object,T.Texture>();
export const meteredGain=(renderer:object)=>gains.get(renderer);

class ExposurePass extends T.Node<"vec4"> {
  private readonly input: T.TextureNode;
  private readonly settings: Required<ExposureOptions>;
  private readonly grid=target(width,height);
  private readonly output=target(1,1);
  private readonly history=target(1,1);
  private readonly downsample=new T.NodeMaterial();
  private readonly reduce=new T.NodeMaterial();
  private readonly quad=new T.QuadMesh(this.downsample);
  private readonly temporal=uniform(new T.Vector2(1,1));
  private initialized=false;
  private renderer?: object;
  private state?: T.RendererUtils.RendererState;
  // passTexture schedules custom dependency nodes as well as scene passes.
  readonly result=passTexture(this as unknown as T.PassNode,this.output.texture);

  constructor(input:T.TextureNode,settings:Required<ExposureOptions>) {
    super("vec4");
    this.settings=settings;
    this.input=input;
    this.updateBeforeType=T.NodeUpdateType.FRAME;
    this.downsample.name="Exposure log luminance";
    this.reduce.name="Exposure adaptation";
    this.output.texture.name="Exposure gain";
  }

  advance(dt:number) {
    if(!Number.isFinite(dt)||dt<0) throw new RangeError("Expected a finite nonnegative time step");
    const {brighten,dim}=this.settings;
    this.temporal.value.set(1-2**(-dt/brighten),1-2**(-dt/dim));
  }

  reset() { this.initialized=false; }

  // Estimate the low-frequency base in log space. Range weights stop a
  // bright exterior from darkening a neighbouring interior. Small details
  // keep their linear contrast and the same gain applies to every channel.
  localGain(options:LocalExposureOptions={}) {
    const {strength=.3,shadows=1.25,highlights=1.5}=options;
    if (![strength,shadows,highlights].every(Number.isFinite)||strength<0||strength>1||
        shadows<0||highlights<0||Math.max(shadows,highlights)>12)
      throw new RangeError("Invalid local exposure strength or bounds");
    if(strength===0||(!shadows&&!highlights))return this.result.r;
    const grid=texture(this.grid.texture);
    const stops=Fn(()=>{
      const centre=luminance(this.input.rgb).clamp(1/4096,256).log2().toVar();
      const sum=centre.mul(.43).toVar();
      const weights=float(.43).toVar();
      // Interpolate after range rejection. A bilinear fetch would create
      // spurious mid-tones between two grid cells on a hard edge.
      const position=uv().mul(vec2(width,height)).sub(.5);
      for(let j=-1;j<=2;j++)for(let i=-1;i<=2;i++) {
        const tap=position.floor().add(vec2(i,j));
        const delta=tap.sub(position);
        const cell=grid.load(ivec2(tap.clamp(vec2(0),vec2(width-1,height-1)))).z.toVar();
        const difference=cell.sub(centre);
        const weight=difference.mul(difference).mul(-.46).exp2()
          .mul(delta.dot(delta).mul(-.25).add(1).saturate().pow(2)).toVar();
        sum.addAssign(cell.mul(weight));
        weights.addAssign(weight);
      }
      const base=sum.div(weights);
      // Leave middle tones alone and smoothly saturate the correction.
      // Use the current scene average, not a second temporal accumulator.
      const distance=this.result.b.sub(base);
      const amount=distance.abs().smoothstep(.28,1.67).mul(distance).mul(strength);
      return amount.clamp(-highlights,shadows);
    })();
    return this.result.r.mul(stops.exp2());
  }

  override setup(builder:T.NodeBuilder) {
    const shared=context((builder as T.NodeBuilder & { getSharedContext():Record<string,unknown> }).getSharedContext());
    this.downsample.contextNode=shared;
    this.reduce.contextNode=shared;
    const {minimum,maximum,middleGrey}=this.settings;
    // Average four logarithms per cell. Bound isolated hot and black
    // samples before reduction. The sky and the periphery still contribute.
    this.downsample.fragmentNode=Fn(()=>{
      const p=uv();
      const d=vec2(.25/width,.25/height);
      const point=(x:number,y:number)=>{
        const rgb=this.input.sample(p.add(d.mul(vec2(x,y)))).rgb;
        return luminance(rgb).clamp(1/1024,8).log2();
      };
      const ev=point(-1,-1).add(point(1,-1)).add(point(-1,1)).add(point(1,1)).mul(.25);
      const r=p.sub(.5);
      const weight=r.dot(r).mul(-9).exp().add(.17);
      return vec4(ev.mul(weight),weight,ev,1);
    })();
    this.reduce.fragmentNode=Fn(()=>{
      const sum=vec2(0).toVar();
      Loop(width*height,({i})=>{
        const y=i.div(int(width));
        const coord=ivec2(i.sub(y.mul(int(width))),y);
        sum.addAssign(textureLoad(this.grid.texture,coord).xy);
      });
      const measured=sum.x.div(sum.y.max(.0001));
      const goal=float(Math.log2(middleGrey)).sub(measured).clamp(Math.log2(minimum),Math.log2(maximum));
      const last=texture(this.history.texture,vec2(.5)).g;
      const gain=mix(last,goal,goal.greaterThan(last).select(this.temporal.x,this.temporal.y));
      // The extra channels make the pass inspectable in GPU captures.
      return vec4(gain.exp2(),gain,measured,1);
    })();
    this.downsample.needsUpdate=this.reduce.needsUpdate=true;
    return this.result;
  }

  override updateBefore(frame:T.NodeFrame) {
    const renderer=this.renderer=frame.renderer!;
    this.state=T.RendererUtils.resetRendererState(renderer,this.state??T.RendererUtils.saveRendererState(renderer));
    const x=this.temporal.value.x,y=this.temporal.value.y;
    try {
      if (!this.initialized) {
        renderer.setRenderTarget(this.history);
        renderer.clear();
        this.temporal.value.set(1,1);
      }
      renderer.setRenderTarget(this.grid);
      this.quad.material=this.downsample;
      this.quad.render(renderer);
      renderer.setRenderTarget(this.output);
      this.quad.material=this.reduce;
      this.quad.render(renderer);
      renderer.setRenderTarget(null);
      renderer.copyTextureToTexture(this.output.texture,this.history.texture);
      this.initialized=true;
      gains.set(renderer,this.output.texture);
    } finally {
      this.temporal.value.set(x,y);
      T.RendererUtils.restoreRendererState(renderer,this.state);
    }
    return undefined;
  }

  override dispose() {
    if(this.renderer&&gains.get(this.renderer)===this.output.texture)gains.delete(this.renderer);
    this.downsample.dispose();
    this.reduce.dispose();
    this.grid.dispose();
    this.output.dispose();
    this.history.dispose();
    super.dispose();
  }
}

export interface WhiteBalanceOptions {
  /** Fraction of the measured cast that is taken away, in [0,1]. */
  strength?: number;
  /** Largest correction between blue and red, in stops. */
  limit?: number;
  /** Time to remove half the error. */
  settle?: number;
  /** Blue over red of what counts as white in the input, for a light
   * whose own color is corrected elsewhere. */
  reference?: number | T.Node<"float">;
}

export function whiteBalanceSettings(options: WhiteBalanceOptions = {}) {
  const {strength=.6,limit=.6,settle=.6,reference=1}=options;
  if (![strength,limit,settle].every(Number.isFinite)||strength<0||strength>1||limit<0||limit>4||settle<=0||
      (typeof reference==="number"&&!(Number.isFinite(reference)&&reference>0)))
    throw new RangeError("Invalid white balance strength, limit, half-life or reference");
  return {strength,limit,settle,reference};
}

const columns=24, rows=14;
/** The mean cast between blue and red of what a camera sees, as a robust
 * grey-world estimate: a point counts less the stronger its color and the
 * darker it is, so that a red shop front or a black corner is not taken
 * for the color of the light. One pass of one pixel. */
class WhiteBalancePass extends T.Node<"vec4"> {
  private readonly output=target(1,1);
  private readonly history=target(1,1);
  private readonly material=new T.NodeMaterial();
  private readonly quad=new T.QuadMesh(this.material);
  private readonly share=uniform(1);
  private initialized=false;
  private state?: T.RendererUtils.RendererState;
  private readonly input: T.TextureNode;
  private readonly settings: Required<WhiteBalanceOptions>;
  readonly result=passTexture(this as unknown as T.PassNode,this.output.texture);

  constructor(input:T.TextureNode,settings:Required<WhiteBalanceOptions>) {
    super("vec4");
    this.input=input;
    this.settings=settings;
    this.updateBeforeType=T.NodeUpdateType.FRAME;
    this.material.name="White balance";
    this.output.texture.name="White balance";
  }

  advance(dt:number) {
    if(!Number.isFinite(dt)||dt<0) throw new RangeError("Expected a finite nonnegative time step");
    this.share.value=1-2**(-dt/this.settings.settle);
  }

  reset() { this.initialized=false; }

  override setup(builder:T.NodeBuilder) {
    this.material.contextNode=context((builder as T.NodeBuilder & { getSharedContext():Record<string,unknown> }).getSharedContext());
    const {strength,limit,reference}=this.settings;
    this.material.fragmentNode=Fn(()=>{
      const sum=vec2(0).toVar();
      const white=float(reference as number).max(1e-4).log2();
      Loop(columns*rows,({i})=>{
        const y=i.div(int(columns));
        const at=vec2(float(i.sub(y.mul(int(columns)))),float(y)).add(.5).div(vec2(columns,rows));
        const rgb=this.input.sample(at).level(int(0)).rgb.clamp(1e-5,64).toVar();
        const cast=rgb.b.div(rgb.r).log2().sub(white).toVar();
        // Green against magenta says how much is leaves, and not light.
        const leaf=rgb.g.mul(rgb.g).div(rgb.r.mul(rgb.b)).log2().toVar();
        const weight=cast.mul(cast).mul(-.9).exp2().mul(leaf.mul(leaf).mul(-2).exp2()).mul(luminance(rgb).max(1e-5).pow(.35)).toVar();
        sum.addAssign(vec2(cast.mul(weight),weight));
      });
      const goal=sum.x.div(sum.y.max(1e-4)).mul(strength).clamp(-limit,limit);
      const last=texture(this.history.texture,vec2(.5)).a;
      const now=mix(last,goal,this.share).toVar();
      // Half of it goes to either end, so green keeps its exposure.
      return vec4(now.mul(.5).exp2(),1,now.mul(-.5).exp2(),now);
    })();
    this.material.needsUpdate=true;
    return this.result;
  }

  override updateBefore(frame:T.NodeFrame) {
    const renderer=frame.renderer!;
    this.state=T.RendererUtils.resetRendererState(renderer,this.state??T.RendererUtils.saveRendererState(renderer));
    const share=this.share.value;
    try {
      if (!this.initialized) this.share.value=1;
      renderer.setRenderTarget(this.output);
      this.quad.render(renderer);
      renderer.setRenderTarget(null);
      renderer.copyTextureToTexture(this.output.texture,this.history.texture);
      this.initialized=true;
    } finally {
      this.share.value=share;
      T.RendererUtils.restoreRendererState(renderer,this.state);
    }
    return undefined;
  }

  override dispose() {
    this.material.dispose();
    this.output.dispose();
    this.history.dispose();
    super.dispose();
  }
}

/** What a camera does to the color of the light on its own. Compose
 * `input.rgb.mul(balance.gain)` in a TSL pipeline and pass elapsed seconds
 * to advance() before rendering. */
export function createWhiteBalance(input:T.TextureNode, options:WhiteBalanceOptions={}) {
  const pass=new WhiteBalancePass(input,whiteBalanceSettings(options));
  return {
    gain:pass.result.rgb,
    advance:(seconds:number)=>pass.advance(seconds),
    reset:()=>pass.reset(),
    dispose:()=>pass.dispose(),
  };
}

/** Compose `input.rgb.mul(meter.gain)` in a TSL pipeline. Pass elapsed
 * seconds to advance() before rendering. One meter owns one view history. */
export function createExposureMeter(input:T.TextureNode, options:ExposureOptions={}) {
  const pass=new ExposurePass(input,exposureSettings(options));
  return {
    gain:pass.result.r,
    localGain:(options?:LocalExposureOptions)=>pass.localGain(options),
    advance:(seconds:number)=>pass.advance(seconds),
    reset:()=>pass.reset(),
    dispose:()=>pass.dispose(),
  };
}
