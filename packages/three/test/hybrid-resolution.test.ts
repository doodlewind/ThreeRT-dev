import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three/webgpu";
import { AttachmentResolve, canResolveAttachments } from "../src/hybrid/passes/upscale/attachments.ts";
import { emptyStats, planSampling, rayTracingOptions, viewUpscaler } from "../src/hybrid/settings/options.ts";
import { Reconstruction } from "../src/hybrid/passes/upscale/reconstruction.ts";
import type { ReconstructionAPI } from "../src/three-compat.ts";
import { normalTarget, surfaceLayout, type NormalTarget } from "../src/hybrid/passes/surfaces/gbuffer.ts";
import { TemporalFilter } from "../src/hybrid/passes/history/temporal.ts";
import { RenderGraph } from "../src/hybrid/graph/graph.ts";
import { ViewBudget, ViewTimer, primarySize } from "../src/hybrid/view/resolution.ts";
import { ViewParams } from "../src/hybrid/shared/view.ts";
import { signalsOf } from "./view-program.ts";

test("screen percentage rounds odd dimensions up and observes an absolute pixel ceiling", () => {
  assert.deepEqual(primarySize(641,401,0.5), [321,201]);
  assert.deepEqual(primarySize(3840,2160,1,1920*1080), [1920,1080]);
  assert.deepEqual(primarySize(3840,2160,0.5,3840*2160), [1920,1080]);
  for (const [w,h] of [[2560,1494],[1,2048],[2048,1],[5,7]]) {
    for (const cap of [1,7,1000,1000000]) {
      const [x,y] = primarySize(w,h,1,cap);
      assert.ok(x*y <= cap && x > 0 && x <= w && y > 0 && y <= h);
    }
  }
});

test("adaptive resolution is opt-in and always requests the reconstruction guides", () => {
  assert.equal(viewUpscaler({}), "off");
  assert.equal(viewUpscaler(rayTracingOptions()), "auto");
  assert.equal(planSampling({targetFps:60}).rays.own.sampling, "adaptive");
  assert.equal(planSampling({targetFps:60, raySampling:"sobol"}).rays.own.sampling, "sobol");
  assert.throws(() => rayTracingOptions({upscaler:"invalid" as never}), /upscaler/);
  assert.equal(viewUpscaler({upscaler:"off",targetFps:60}), "off");
  assert.equal(viewUpscaler({upscaler:"dlss",targetFps:60}), "dlss");
  const fsr = planSampling({ upscaler: "fsr", denoiser: "off" });
  assert.ok(fsr.motion && fsr.reconstruct);
  assert.equal(fsr.accumulate, false);
  for (const key of ["targetFps","maxRenderPixels"] as const) {
    const opts = rayTracingOptions({[key]:60, denoiser:"off"});
    assert.equal(opts.renderScale,rayTracingOptions().renderScale);
    assert.equal(planSampling(opts).reconstruct,true);
    assert.equal(planSampling(opts).motion,true);
    for (const n of [-1,0,Infinity,NaN,0.5,null,"60",2**32])
      assert.throws(() => rayTracingOptions({[key]:n}), new RegExp(key));
  }
});

test("budget scales down only on sustained GPU load, restores lobes first and rejects stale timings", () => {
  const b = new ViewBudget({targetFps:60,raySampling:"adaptive"},1);
  b.resize(1920,1080);
  const old = b.generation;
  const feed = (n:number, cost:number) => {
    for (let i=0; i<n; i++) b.sample(cost,b.generation,true);
  };
  for (const invalid of [0,NaN,-5,Number.POSITIVE_INFINITY,3000]) feed(8,invalid);
  feed(1,70);
  assert.deepEqual(b.size(),[1920,1080]);
  feed(1,70);
  assert.deepEqual(b.size(),[960,540]);
  for (let i=0;i<8;i++) b.sample(70,old,true);
  assert.equal(b.level,0);
  feed(4,40);
  assert.equal(b.level,2);
  feed(4,6);
  assert.equal(b.level,2);
  feed(6,6);
  assert.equal(b.level,0);
  assert.equal(b.scale,0.5);
  feed(5,6);
  assert.equal(b.scale,0.5625);
  b.resize(1000,800);
  assert.deepEqual(b.size(),[1000,800]);
  feed(24,15.4);
  assert.equal(b.scale,1);
});

test("the page's own passes take their share of the budget, and the view stops shrinking at its smallest size", () => {
  const options = { targetFps: 36, renderScale: 0.625, minRenderPixels: 720 * 405, reservedGpuMs: 0 };
  const settled = (cost: number, w = 1440, h = 810) => {
    const b = new ViewBudget(options, options.renderScale);
    b.resize(w, h);
    // A view that costs so much at a full scale.
    for (let i = 0; i < 60; i++) b.sample(cost * b.scale ** 2, b.generation, false);
    return b.size();
  };
  assert.deepEqual(settled(50), [900, 507]);
  options.reservedGpuMs = 9;
  assert.deepEqual(settled(50), [810, 456]);
  assert.deepEqual(settled(500), [720, 405]);
  // A larger window has the same smallest view.
  assert.deepEqual(settled(500, 1920, 1080), [720, 405]);
  // However much is reserved, a quarter of the frame stays.
  options.reservedGpuMs = 1000;
  assert.deepEqual(settled(16), [900, 507]);
  // It can change while the view is running.
  options.reservedGpuMs = 0;
  const b = new ViewBudget(options, options.renderScale);
  b.resize(1440, 810);
  const run = () => { for (let i = 0; i < 60; i++) b.sample(50 * b.scale ** 2, b.generation, false); return b.size(); };
  assert.deepEqual(run(), [900, 507]);
  b.reserved = 9;
  assert.deepEqual(run(), [810, 456]);
  for (const value of [-1, NaN, Infinity]) assert.throws(() => rayTracingOptions({ reservedGpuMs: value }), /reservedGpuMs/);
  for (const value of [-1, 0, 1.5]) assert.throws(() => rayTracingOptions({ minRenderPixels: value }), /minRenderPixels/);
});

const graph = new RenderGraph({ queue: { submit() {} }, createCommandEncoder: () => ({ finish() {} }) } as unknown as GPUDevice);
/** Stands in for the passes of a picture. */
const drawn = (record: (previous?: GPUTexture) => NormalTarget) => (previous?: GPUTexture, finish?: (surfaces: NormalTarget) => void) => {
  graph.beginRecording(1);
  finish!(record(previous));
  graph.endRecordingAndExecute();
};

test("missing GPU timestamps preserve both successful reconstruction and real fallback reasons", () => {
  const camera = new THREE.PerspectiveCamera();
  const renderer = {
    autoClear: true, autoClearColor: true, autoClearDepth: true, coordinateSystem: camera.coordinateSystem,
    getRenderTarget: () => null, getMRT: () => null, getDrawingBufferSize: () => new THREE.Vector2(640, 400),
    setRenderTarget() {}, initTexture() {}, initRenderTarget() {}, render() {}, info: { frame: 1 },
  } as unknown as THREE.WebGPURenderer;
  const fsr: ReturnType<ReconstructionAPI["reconstruct"]> = { method: "fsr", reason: null, input: [320, 200] };
  const native: ReconstructionAPI = {
    hasOidn: false, denoiseHdr: () => false,
    prepareReconstruction: () => fsr,
    reconstruct: () => fsr,
  };
  const gbuffer = normalTarget();
  for (const denoiser of ["off", "oidn"] as const) {
    const options = { targetFps: 60, upscaler: "fsr", renderScale: 0.5, denoiser } as const;
    const pass = new Reconstruction(renderer, graph, native, () => ({} as GPUTexture), options, planSampling(options));
    const stats = emptyStats();
    pass.render(pass.plan(camera, stats), camera, undefined, [], stats, drawn(() => gbuffer), false);
    assert.equal(stats.upscaler, "fsr");
    assert.equal(stats.reconstructionFallback, denoiser === "oidn" ? "OIDN is unavailable in this build" : null);
    assert.equal(stats.dynamicResolution, false);
    assert.equal(stats.viewGpuMs, null);
    assert.equal(stats.dynamicResolutionFallback, "gpu-timestamps-unavailable");
    pass.dispose();
  }
  gbuffer.dispose();
});

test("a budget step transfers valid history but cuts and output resizes restart it", () => {
  const camera = new THREE.PerspectiveCamera();
  const size = new THREE.Vector2(1280,720);
  const renderer = {
    autoClear: true, autoClearColor: true, autoClearDepth: true, coordinateSystem: camera.coordinateSystem,
    getRenderTarget: () => null, getMRT: () => null, getDrawingBufferSize: () => size,
    setRenderTarget() {}, initTexture() {}, initRenderTarget() {}, render() {}, info: { frame: 1 },
  } as unknown as THREE.WebGPURenderer;
  let status: ReturnType<ReconstructionAPI["reconstruct"]>;
  let reset = -1;
  const native: ReconstructionAPI = {
    hasOidn:false, denoiseHdr:()=>false,
    viewTiming: { begin:()=>true, end() {}, readMs:()=>24 },
    prepareReconstruction(_mode,w,h) {
      return status = {method:"fsr",reason:null,input:[w,h]};
    },
    reconstruct(_color,_output,_depth,_normals,_velocity,_movement,_specular,params) {
      reset = params[34];
      return status;
    },
  };
  const gbuffer = normalTarget();
  const options = {targetFps:60,upscaler:"fsr",renderScale:0.75} as const;
  const pass = new Reconstruction(renderer, graph, native, () => ({} as GPUTexture), options, planSampling(options));
  const temporal = new TemporalFilter({} as GPUDevice, 12);
  const stats = emptyStats();
  const scene = new THREE.Scene();
  const params = ViewParams.create();
  const frame = () => {
    // A frame that is planned but not drawn changes nothing for the next.
    pass.plan(camera,stats);
    const plan = pass.plan(camera,stats);
    pass.render(plan,camera,temporal,[],stats,drawn(previous=>{
      if (plan.resize) assert.equal(previous,undefined,"resized color has no prior contents");
      stats.historyFrames = temporal.prepare(params,scene,camera,null,signalsOf(),[]);
      return gbuffer;
    }),false);
    return [status.input[0],plan.resize,reset];
  };
  assert.deepEqual(frame(),[960,false,1]);
  for (let i=1;i<11;i++) assert.deepEqual(frame(),[960,false,0]);
  assert.deepEqual(frame(),[720,true,0]);
  camera.position.x += 10;
  assert.deepEqual(frame(),[720,false,1],"a camera cut invalidates both histories");
  size.set(640,360);
  assert.deepEqual(frame(),[480,false,1]);
  pass.reset();
  assert.deepEqual(frame(),[480,false,1]);
  temporal.dispose();
  gbuffer.dispose();
  pass.dispose();
});

test("fixed ray budgets survive overload and resizing respects the view ceiling", () => {
  const b = new ViewBudget({maxRenderPixels:400*200,targetFps:60,raySampling:"sobol"},0.75);
  b.resize(1600,800);
  for (let i=0;i<40;i++) b.sample(75,b.generation,false);
  assert.deepEqual(b.size(),[400,200]);
  assert.equal(b.level,0);
  b.resize(400,200);
  assert.deepEqual(b.size(),[300,150]);
});

test("GPU timing bounds outstanding samples, rejects late results and stops on read errors", () => {
  const budget = new ViewBudget({ targetFps: 60 }, 1);
  budget.resize(800, 600);
  let samples = 0, ends = 0;
  let result: number | null = null;
  const timer = new ViewTimer({
    begin() { samples++; return true; },
    end() { ends++; },
    readMs() { const ms = result; result = null; return ms; },
  });
  const stats = emptyStats();
  const frame = (complete = true) => {
    timer.update(budget, stats);
    if (timer.begin(budget)) timer.end(complete ? true : undefined);
  };
  for (let i = 0; i < 25; i++) frame();
  assert.equal(samples, 1);
  budget.resize(900, 600);
  result = 18;
  frame();
  assert.equal(stats.viewGpuMs, null);
  for (let i = 0; i < 10; i++) frame(false);
  assert.equal(samples, 2);
  result = 100;
  frame();
  assert.equal(stats.viewGpuMs, null);
  for (let i = 0; i < 10; i++) frame();
  result = 12;
  frame();
  assert.equal(stats.viewGpuMs, 12);
  for (let i = 0; i < 10; i++) frame();
  result = -1;
  frame();
  assert.equal(stats.dynamicResolution, false);
  assert.equal(stats.viewGpuMs, null);
  assert.equal(ends, samples);
});

test("MRT reconstruction owns its depth and preserves attachment order including nonzero beauty slots", () => {
  const target = new THREE.RenderTarget(640,480,{type:THREE.HalfFloatType,count:2,
    depthTexture:new THREE.DepthTexture(640,480)});
  const [mask,output] = target.textures;
  mask.name = "mask";
  output.name = "output";
  assert.equal(canResolveAttachments(target,true),true);
  const view = new AttachmentResolve(target,new THREE.StorageTexture());
  view.input.setSize(320,240);
  assert.notEqual(view.input.depthTexture,target.depthTexture);
  assert.notEqual(view.input.textures[0],mask);
  assert.equal(view.color,view.input.textures[1]);
  assert.equal(target.width,640);
  assert.equal((mask.image as {width: number}).width,640);
  assert.equal(view.matches(target),true);
  mask.name = "output";
  assert.equal(view.matches(target),false);
  assert.equal(canResolveAttachments(target,true),false);
  mask.name = "mask";
  target.samples = 4;
  assert.equal(canResolveAttachments(target,true),false);
  target.samples = 0;
  target.stencilBuffer = true;
  assert.equal(canResolveAttachments(target,true),false);
  target.stencilBuffer = false;
  mask.format = THREE.RedIntegerFormat;
  assert.equal(canResolveAttachments(target,true),false);
  view.dispose();
  target.dispose();
});

test("a joint provider that gives up leaves the view moving but no light to blend with", () => {
  const camera = new THREE.PerspectiveCamera();
  const renderer = {
    autoClear: true, autoClearColor: true, autoClearDepth: true, coordinateSystem: camera.coordinateSystem,
    getRenderTarget: () => null, getMRT: () => null, getDrawingBufferSize: () => new THREE.Vector2(640, 400),
    setRenderTarget() {}, initTexture() {}, initRenderTarget() {}, render() {}, info: { frame: 1 },
  } as unknown as THREE.WebGPURenderer;
  let status: ReturnType<ReconstructionAPI["reconstruct"]> = { method: "dlss-rr", reason: null, input: [320, 200] };
  const native: ReconstructionAPI = {
    hasOidn: false, denoiseHdr: () => false, prepareReconstruction: () => status, reconstruct: () => status,
  };
  const gbuffer = normalTarget();
  const options = { denoiser: "dlss-rr" } as const;
  const pass = new Reconstruction(renderer, graph, native, () => ({} as GPUTexture), options, planSampling(options));
  // Our own one needs a real device.
  let ours = 0;
  Object.assign(pass, { superResolution: { record(graph: RenderGraph) { graph.addExternalPass("ours", () => { ours++; }); }, dispose() {} } });
  const temporal = new TemporalFilter({} as GPUDevice, 12);
  const scene = new THREE.Scene();
  const params = ViewParams.create();
  const frame = () => {
    const stats = emptyStats();
    const plan = pass.plan(camera, stats), { denoiser } = plan.rays;
    ours = 0;
    pass.render(plan, camera, temporal, [], stats, drawn(() => {
      stats.historyFrames = temporal.prepare(params, scene, camera, null, signalsOf({ denoiser }), []);
      return gbuffer;
    }), false);
    // The frame in which it gives up has our picture already, and once.
    assert.equal(ours, Number(stats.upscaler === "temporal"));
    return [denoiser, stats.historyFrames, params.diffuseAge, params.reflectionAge, stats.upscaler, temporal.hasPreviousView];
  };
  frame();
  assert.deepEqual(frame(), ["provider", 2, 0, 0, "dlss-rr", true]);
  status = { method: "temporal", reason: "lost", input: [320, 200] };
  assert.deepEqual(frame(), ["provider", 3, 0, 0, "temporal", true]);
  assert.deepEqual(frame(), ["temporal", 4, 1, 1, "temporal", true]);
  assert.deepEqual(frame(), ["temporal", 5, 2, 2, "temporal", true]);
  temporal.dispose();
  gbuffer.dispose();
  pass.dispose();
});

test("joint denoisers receive the shading lobe independently of geometry and motion", () => {
  const camera = new THREE.PerspectiveCamera();
  const renderer = {
    autoClear: true, autoClearColor: true, autoClearDepth: true, coordinateSystem: camera.coordinateSystem,
    getRenderTarget: () => null, getMRT: () => null, getDrawingBufferSize: () => new THREE.Vector2(640, 400),
    setRenderTarget() {}, initTexture() {}, initRenderTarget() {}, render() {}, info: { frame: 1 },
  } as unknown as THREE.WebGPURenderer;
  for (const method of ["dlss-rr", "metalfx-denoised", "dlss"] as const) {
    const joint = method !== "dlss";
    const status = { method, reason: null, input: [320,200] as [number,number] };
    const temporal = new TemporalFilter({} as GPUDevice, 12);
    const expected: (THREE.Texture | undefined)[] = [];
    const native: ReconstructionAPI = {
      hasOidn: false, denoiseHdr: () => false, prepareReconstruction: () => status,
      reconstruct(_color, _output, _depth, normals, _velocity, _movement, _specular, _params, surface, albedo) {
        assert.equal(normals, expected[0]);
        assert.equal(surface, expected[1]);
        assert.equal(albedo, expected[2]);
        return status;
      },
    };
    const options = { upscaler: "dlss", denoiser: joint ? method : "dlss-rr" } as const;
    const pass = new Reconstruction(renderer, graph, native, t => t as unknown as GPUTexture, options, planSampling(options));
    // The provider may negotiate ordinary upscaling after the scene was collected.
    assert.ok(pass.wantsMaterial);
    for (const [guide, albedo] of [[true, true], [false, true], [true, false], [false, false]]) {
      const target = normalTarget(surfaceLayout({ origins: true, vertexMotion: true, guide, albedo }));
      expected.length = 0;
      expected.push(target.texture);
      if (joint) expected.push(target.reflectionSurface, target.materialAlbedo);
      // The first compile sees the same provider as the first frame.
      assert.equal(pass.plan(camera).rays.denoiser, joint ? "provider" : "temporal");
      const stats = emptyStats();
      const plan = pass.plan(camera, stats);
      assert.equal(plan.rays.denoiser, joint ? "provider" : "temporal");
      pass.render(plan, camera, temporal, [], stats, drawn(() => target), false);
      target.dispose();
    }
    temporal.dispose();
    pass.dispose();
  }
});

test("a scale that somebody else decides holds, whatever the GPU takes, and goes back to targetFps", () => {
  const budget = new ViewBudget({ targetFps: 60 }, 1);
  budget.resize(2000, 1000);
  const top = budget.scale, generation = budget.generation;
  budget.hold(0.5);
  assert.equal(budget.scale, top / 2);
  assert.ok(budget.generation > generation, "times of the old size do not count");
  for (let i = 0; i < 20; i++) budget.sample(100, budget.generation, true);
  assert.equal(budget.scale, top / 2);
  budget.resize(1000, 500);
  assert.equal(budget.scale, top / 2);
  budget.hold(null);
  assert.equal(budget.scale, top);
  for (let i = 0; i < 20; i++) budget.sample(100, budget.generation, true);
  assert.ok(budget.scale < top);
});
