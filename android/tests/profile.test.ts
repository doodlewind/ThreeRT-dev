import {approximateMaterials,hybridLaunchOptions,initialRasterQuality,reducedAttributes} from '../runtime/policy.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { installProfileBridge, initialGpuPrior, initialCpuPrior, type ProfileState } from '../runtime/profile.ts';
import { findUniform } from '../../raster/js/tone.ts';

test('mobile hybrid launches default to low and keep Sobol when indirect effects are enabled', () => {
  const mobile = {effects:'world', quality:'low', raySampling:'sobol'};
  assert.deepEqual(hybridLaunchOptions(), mobile);
  assert.deepEqual(hybridLaunchOptions({game:{}}), mobile);
  const hybrid = {reflections:true, globalIllumination:true, prewarm:false};
  assert.deepEqual(hybridLaunchOptions({game:{hybrid}}), {...mobile, ...hybrid});
});

test('hybrid launch defaults leave desktop profiles and explicit sampling choices intact', () => {
  const hybrid = {quality:'medium', raySampling:'adaptive', effects:'marked', reflectionSamples:0} as const;
  assert.deepEqual(hybridLaunchOptions({game:{hybrid}}), hybrid);
  for (const desktop of ['windows','macos']) {
    assert.deepEqual(hybridLaunchOptions({desktop}), {effects:'world'});
    assert.deepEqual(hybridLaunchOptions({desktop,game:{hybrid}}), hybrid);
  }
});

test('device reports the admitted scheme even when it differs from the preferred mode', () => {
  for (const scheme of ['keyboard', 'touch', 'gamepad']) {
    const host: any = { __boot: { input: { mode: 'gamepad', scheme } } };
    installProfileBridge(host, () => {});
    assert.equal(host.ThreeRT.device.inputScheme, scheme);
  }
});

test('initial priors map device tier and quality mode without device hardcoding', () => {
  assert.equal(initialGpuPrior('high', 'auto', 3), 1);
  assert.equal(initialGpuPrior('high', 'auto', 2), 0);
  assert.equal(initialGpuPrior('high', 'quality', 3), 0);
  assert.equal(initialGpuPrior('high', 'performance', 3), 1);
  assert.equal(initialCpuPrior('high', 'auto', 2), 0);

  assert.equal(initialGpuPrior('low', 'auto', 3), 2);
  assert.equal(initialGpuPrior('low', 'quality', 3), 2);
  assert.equal(initialGpuPrior('low', 'performance', 3), 3);
  assert.equal(initialCpuPrior('low', 'auto', 2), 2);
  assert.equal(initialCpuPrior('low', 'quality', 2), 1);
});

test('ThreeRT.quality.register posts initial handshake, uses calibration and dispatches budget steps', async () => {
  const posted: any[] = [];
  const applied: ProfileState[] = [];
  let warmups = 0;

  const host: any = {
    __boot: {
      adaptive: true,
      quality: 'auto',
      initialHeight: 360,
      resolution: 720,
      targetFps: 30,
      deviceProfile: {
        tier: 'low',
        soc: 'SM6125',
        tileBandwidthConstrained: true,
        ramMb: 3772,
        maxRefreshHz: 60,
        anisotropyCap: 2,
      },
      input: { capabilities: ['input.buttons', 'input.touch'], scheme: 'gamepad' },
      calibration: { height: 414, gpuLevel: 3, cpuLevel: 2 },
    },
  };

  const bridge = installProfileBridge(host, msg => posted.push(msg));
  assert.equal(host.ThreeRT.version, 1);
  assert.equal(host.ThreeRT.device.tier, 'low');
  assert.equal(host.ThreeRT.device.tileBandwidthConstrained, true);
  assert.equal(host.ThreeRT.device.inputScheme, 'gamepad');

  const initial = host.ThreeRT.quality.register({
    gpuLevels: 4,
    cpuLevels: 3,
    apply(s: ProfileState) {
      applied.push(s);
    },
    async warmup() {
      warmups++;
    },
  });

  assert.equal(initial.gpuLevel, 3);
  assert.equal(initial.cpuLevel, 2);
  assert.equal(initial.reason, 'calibrated');
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0], {
    type: 'profile',
    maxGpuLevel: 3,
    maxCpuLevel: 2,
    gpuLevel: 3,
    cpuLevel: 2,
  });

  bridge.onBudgetEvent({ type: 'budget', height: 414, targetFps: 60, gpuLevel: 2, cpuLevel: 1 });
  assert.equal(applied.length, 2);
  assert.equal(applied[1].gpuLevel, 2);
  assert.equal(applied[1].cpuLevel, 1);
  assert.equal(applied[1].targetFps, 60);

  // Duplicate event does not re-fire apply
  bridge.onBudgetEvent({ type: 'budget', height: 414, targetFps: 60, gpuLevel: 2, cpuLevel: 1 });
  assert.equal(applied.length, 2);

  await host.ThreeRT.quality.warmup();
  await host.ThreeRT.quality.warmup();
  assert.equal(warmups, 1);
});

test('declarative threert.json quality ladder auto-registers with FrameBudget and updates DrawLimits live', () => {
  const posted: any[] = [];
  const host: any = {
    __boot: {
      adaptive: true,
      quality: 'auto',
      initialHeight: 810,
      resolution: 1080,
      targetFps: 60,
      deviceProfile: { tier: 'high', tileBandwidthConstrained: false },
      game: {
        quality: {
          gpu: [
            { label: 'ultra', localLights: 8, detailPixels: 4, omitObjects: [] },
            { label: 'high', localLights: 4, detailPixels: 8, omitObjects: ['coat layer 1'] },
            { label: 'medium', localLights: 2, detailPixels: 12, omitObjects: ['coat layer *'],
              geometryLod: { ratio: 0.35, tolerance: 0.006, preserveAttributes: ['coatColour'] } },
          ],
          cpu: [{ label: 'full' }, { label: 'lean' }],
        },
      },
    },
  };

  const bridge = installProfileBridge(host, msg => posted.push(msg));
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0], {
    type: 'profile',
    maxGpuLevel: 2,
    maxCpuLevel: 1,
    gpuLevel: 0,
    cpuLevel: 0,
  });

  const limits = host.__boot.renderPolicy.drawLimits;
  assert.equal(limits.localLights, 8);
  assert.equal(limits.detailPixels, 4);
  assert.deepEqual(limits.omitDecorations, []);
  assert.equal(host.__boot.renderPolicy.geometry.budget({}, { attributes: {} }), undefined);

  // FrameBudget steps down to gpuLevel 2 on thermal/load pressure:
  bridge.onBudgetEvent({ type: 'budget', height: 720, targetFps: 60, gpuLevel: 2, cpuLevel: 1 });
  assert.equal(limits.localLights, 2);
  assert.equal(limits.detailPixels, 12);
  assert.deepEqual(limits.omitDecorations, ['coat layer *']);
  assert.deepEqual(host.__boot.renderPolicy.geometry.indexedAttributes, ['coatColour']);
  assert.deepEqual(host.__boot.renderPolicy.geometry.budget({}, { attributes: {} }), {
    ratio: 0.35,
    tolerance: 0.006,
  });
});

test('findUniform resolves base UniformNode instead of TextureNode subclass', () => {
  class FakeUniformNode {
    static get type() { return 'UniformNode'; }
    isUniformNode = true;
    value: any;
    constructor(v: any) { this.value = v; }
  }
  class FakeTextureNode extends FakeUniformNode {
    static get type() { return 'TextureNode'; }
    isTextureNode = true;
    constructor(v: any) {
      if (!v || !v.isTexture) throw new Error('expected THREE.Texture');
      super(v);
    }
  }
  const tex = new FakeTextureNode({ isTexture: true });
  const root = { getChildren: () => [tex] };
  const Ctor = findUniform(root);
  assert.equal(Ctor, FakeUniformNode);
  const exposure = new Ctor(1.1);
  assert.equal(exposure.value, 1.1);
});

test('a consumer subscribes to the active level without rebuilding the manifest or overwriting live calibration', async () => {
  const messages:any[]=[],calls:ProfileState[]=[];
  const quality={
    gpu:[
      {post:'full', shadows:'full'},
      {post:'full', shadows:'stable'},
      {post:'full', shaderFastMath:false, geometryLod:{ratio:0.5,tolerance:0.02,preserveAttributes:['color']}},
      {post:'inline-tonemap', shadows:'off', omitObjects:['small*']},
    ],
    cpu:[{audioVoices:16},{audioVoices:4,animDecimation:2,deferBackgroundPreload:true}],
  };
  const host:any={__boot:{adaptive:true,game:{quality},deviceProfile:{tier:'low'},calibration:{gpuLevel:0,cpuLevel:0}}};
  const bridge=installProfileBridge(host,m=>messages.push(m));
  bridge.onBudgetEvent({gpuLevel:2,cpuLevel:1,reason:'thermal',height:414,targetFps:30});
  const api=host.ThreeRT.quality;
  const current=api.register({apply:(s:ProfileState)=>calls.push(s)});
  assert.equal(current.reason,'thermal');
  assert.equal(current.gpuLevel,2);
  assert.equal(current.renderHeight,414);
  assert.equal(current.cpu.audioVoices,4);
  assert.ok(current.cpu.deferBackgroundPreload);
  assert.equal(current.gpu.post,'full');
  assert.equal(host.__boot.renderPolicy.directColor,false);
  assert.equal(host.__boot.renderPolicy.stableShadows,false);
  assert.equal(host.__boot.renderPolicy.shaderFastMath,false);
  assert.throws(()=>{current.cpu.audioVoices=90;},TypeError);
  assert.throws(()=>current.gpu.geometryLod.preserveAttributes.push('wind'),TypeError);
  assert.throws(()=>api.register({gpuLevels:3}),/conflicts/);
  assert.throws(()=>api.register({cpuLevels:3}),/conflicts/);
  assert.throws(()=>api.register({warmup:true}),/valid spec/);
  assert.equal(api.register({gpuLevels:4,cpuLevels:2}),current);
  assert.equal(calls.length,1);
  assert.equal(messages.length,1);
  quality.gpu[3].omitObjects![0]='changed';
  bridge.onBudgetEvent({gpuLevel:3,cpuLevel:0});
  assert.equal(api.getState().cpu.audioVoices,16);
  assert.equal(api.getState().gpu.omitObjects[0],'small*');
  assert.equal(current.gpuLevel,2);
  assert.equal(host.__boot.renderPolicy.directColor,true);
  assert.equal(calls.length,2);
  const warmed:string[]=[];
  api.onWarmup(()=>{warmed.push('first');});
  const first=api.warmup();
  api.onWarmup(()=>{warmed.push('second');});
  await Promise.all([first,api.warmup(),api.warmup()]);
  assert.deepEqual(warmed,['first','second']);
});

test('guest-only ladders use the same bounds, register once and preserve listeners', () => {
  const host:any={__boot:{adaptive:true,deviceProfile:{tier:'mid'}}};
  const messages:any[]=[],states:ProfileState[]=[];
  const {api}=installProfileBridge(host,m=>messages.push(m));
  for(const n of [-1,0,0.2,9,NaN,Infinity])assert.throws(()=>api.quality.register({gpuLevels:n}),RangeError);
  const off=api.quality.onChange((s:ProfileState)=>states.push(s));
  api.quality.register({gpuLevels:4,cpuLevels:3});
  api.quality.register({});
  assert.equal(messages.length,1);
  assert.equal(states.length,1);
  assert.equal(states[0].cpuLevel,1);
  assert.equal(states[0].gpuLevel,1);
  off();
});

test('CPU-only hints do not silently turn on a GPU policy',()=>{
  const host:any={__boot:{adaptive:false,game:{quality:{cpu:[{audioVoices:12}]}}}};
  const {api}=installProfileBridge(host,()=>{});
  assert.equal(api.quality.getState()?.cpu?.audioVoices,12);
  assert.equal(api.quality.getState()?.gpu,undefined);
  assert.equal(host.__boot.renderPolicy,undefined);
});

test('quality telemetry has no influence on rendering or cross-level geometry eligibility', () => {
  const boot:any={adaptive:true,preset:'rapid',deviceProfile:{tier:'high'},game:{quality:{gpu:[
    {post:'full'},
    {shaderFastMath:true,geometryLod:{ratio:.3,tolerance:.02,preserveAttributes:['wind']}},
    {geometryLod:{ratio:.2,tolerance:.04,preserveAttributes:['tilt']}},
  ]}}};
  const host:any={__boot:boot};
  const {api,onBudgetEvent}=installProfileBridge(host,()=>{});
  const geometry=boot.renderPolicy.geometry;
  assert.equal(approximateMaterials(boot),false);
  assert.equal(geometry.indexedAttributes,undefined);
  onBudgetEvent({gpuLevel:1});
  const unsubscribe=api.quality.onChange(()=>{});
  assert.equal(approximateMaterials(boot),true);
  assert.deepEqual(geometry.indexedAttributes,['wind']);
  api.quality.register({apply:()=>{}});
  unsubscribe();
  assert.equal(approximateMaterials(boot),true);
  onBudgetEvent({gpuLevel:2});
  assert.equal(approximateMaterials(boot),false);
  assert.deepEqual(geometry.indexedAttributes,['tilt']);
  assert.equal(Object.hasOwn(host,'__hasGuestQuality'),false);
});

test('changing a lighting or post step alone reuses the display geometry stream',()=>{
  const host:any={__boot:{adaptive:true,deviceProfile:{tier:'high'},game:{quality:{gpu:[
    {geometryLod:{ratio:.4,tolerance:.005,unindexedOnly:true}},
    {geometryLod:{unindexedOnly:true,tolerance:.005,ratio:.4},shadows:'off'},
    {geometryLod:{ratio:.4,tolerance:.005}},
  ]}}}};
  const bridge=installProfileBridge(host,()=>{});
  const policy=host.__boot.renderPolicy;
  const first=policy.current.geometryLod;
  const level=policy.geometry.level;
  assert.equal(policy.geometry.budget({},{index:{}}),undefined);
  assert.equal(policy.geometry.budget({},{attributes:{uv:{}}}).ratio,.4);
  bridge.onBudgetEvent({gpuLevel:1});
  assert.equal(policy.current.geometryLod,first);
  assert.equal(policy.geometry.level,level);
  assert.equal(policy.shadowsOff,true);
  bridge.onBudgetEvent({gpuLevel:2});
  assert.notEqual(policy.geometry.level,level);
  assert.equal(policy.geometry.budget({},{index:{}}).ratio,.4);
});

test('the quality bridge only needs the declared ladder, even when the budget changes',()=>{
  const game=new Proxy({quality:{
    gpu:[{post:'full'},{post:'inline-tonemap',geometryLod:{ratio:.5,tolerance:.01}}],
    cpu:[{audioVoices:8},{audioVoices:4}],
  }},{
    get(target,key,receiver) {
      assert.equal(key,'quality','a render decision read game identity or catalog metadata');
      return Reflect.get(target,key,receiver);
    },
    ownKeys(){throw Error('render decisions may not enumerate game metadata');},
  });
  const boot:any={adaptive:true,deviceProfile:{tier:'high'},game};
  const bridge=installProfileBridge({__boot:boot},()=>{});
  for(const level of [0,1,0]){
    bridge.onBudgetEvent({gpuLevel:level,cpuLevel:level});
    assert.equal(boot.renderPolicy.directColor,level===1);
    assert.equal(boot.renderPolicy.geometry.budget({},{})?.ratio,level === 1 ? 0.5 : undefined);
    assert.equal(bridge.api.quality.getState()?.cpuLevel,level);
  }
  const unprofiled:any={adaptive:true,game:{}};
  installProfileBridge({__boot:unprofiled},()=>{});
  assert.equal(unprofiled.renderPolicy,undefined);
});

test('the renderer cannot pin a dynamic ladder to its launch program',()=>{
  const boot:any={adaptive:true,game:{quality:{gpu:[{post:'full'},
    {post:'inline-tonemap',rasterQuality:'performance'},
    {post:'inline-tonemap',rasterQuality:'performance',shaderFastMath:true}]}}};
  const bridge=installProfileBridge({__boot:boot},()=>{});
  for(const level of [0,1,2,1,2,0]){
    bridge.onBudgetEvent({gpuLevel:level});
    assert.equal(initialRasterQuality(boot),'standard');
    assert.equal(reducedAttributes(boot),level===2);
  }
  assert.equal(initialRasterQuality({},'performance'),'performance');
  assert.equal(reducedAttributes({preset:'mobile'}),true);
});
