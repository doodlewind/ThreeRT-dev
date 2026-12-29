// Controlled adaptive-budget checks on the actual native ray-query device.
import * as THREE from "three/webgpu";
import { attribute, screenUV, vec3 } from "three/tsl";
import { createHybridPass, reflectionDebugViews, type HybridOptions, type SamplingCounters } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const shot = (id: string) => __native.sys.shot(__THREERT_SHOT_DIR__ + "/sampling-" + id + ".png");

async function main() {
  const renderer = new THREE.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46,innerWidth/innerHeight,0.1,60);
  camera.position.set(0,1.5,6.5);
  camera.lookAt(0,-0.35,0);
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(32,26),
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.015, metalness: 1 }));
  plane.rotation.x = -Math.PI/2;
  plane.receiveShadow = true;
  // All colour comes from normalized vertex data. When this box is above
  // the frustum, only the hardware hit shader can put orange in the mirror.
  const box = new THREE.BoxGeometry(1.6,1.4,0.3);
  const rgba = new Uint8Array(4 * box.getAttribute("position").count);
  for (let i=0; i<rgba.length; i+=4) rgba.set([255,20,0,255],i);
  box.setAttribute("color",new THREE.Uint8BufferAttribute(rgba,4,true));
  const target = new THREE.Mesh(box,new THREE.MeshBasicMaterial({vertexColors:true}));
  target.position.set(0,1.15,-1);
  target.castShadow = true;
  const sun = new THREE.DirectionalLight(0xffffff,0.8);
  sun.position.set(4,6,3);
  sun.castShadow = true;
  scene.add(plane,target,sun);

  const defaults: HybridOptions = { raySampling:"adaptive", denoiser:"temporal", rayScale:0.5, samplingCounters:true,
    reflectionCounters:true, shadowSamples:6, aoSamples:7, diffuseSamples:3, screenProbes:false, reflectionSamples:4 };
  const full = (c: SamplingCounters) => c.shadowRays === c.shadowLimit && c.aoRays === c.aoLimit &&
    c.diffuseRays === c.diffuseLimit && c.reflectionSamples === c.reflectionLimit;
  function setup(settings: HybridOptions = {}) {
    const pass = createHybridPass(renderer, {...defaults, ...settings});
    async function draw(cold = false) {
      await next();
      pass.render(scene,camera);
      check(pass.stats.active, "hybrid unavailable");
      const c = await pass.readSamplingCounters();
      check(c && c.receivers > 0 && c.receivers <= pass.stats.rayWidth * pass.stats.rayHeight, "receiver count");
      check(c.shadowRays <= c.shadowLimit && c.aoRays <= c.aoLimit && c.diffuseRays <= c.diffuseLimit &&
        c.reflectionSamples <= c.reflectionLimit, "sample limit exceeded");
      if (cold) check(full(c) && c.cold === c.receivers, "stale history after reset");
      const r = await pass.readReflectionCounters();
      if (settings.reflectionSamples === 0) check(r === null, "disabled reflection recorded");
      else check(r && r.rays <= c.reflectionSamples && r.hardwareQueries + r.screenHits === r.rays, "ray count mismatch");
      return c;
    }
    return {pass,draw};
  }

  const {pass,draw} = setup();
  check(await pass.readSamplingCounters() === null,"stale before first frame");
  check(await pass.readReflectionDebug("history-age") === null, "uninitialized reflection history");
  const cold = await draw(true);
  const first = await pass.readReflectionDebug("history-age");
  check(first && first.width === innerWidth && first.height === innerHeight, "wrong debug resolution");
  check(pass.stats.reflectionDenoisingBytes === first.width*first.height*8, "reflection history allocation");
  const has = (data: Uint8Array, test: (r: number) => boolean) =>
    data.some((v,i) => i%4 === 0 && test(v));
  check(has(first.pixels, v => v > 0) && !has(first.pixels, v => v > 22), "invalid first reflection age");
  shot("cold");
  check(pass.stats.raySampling === "adaptive" && pass.stats.historyFrames === 1, "adaptive setup");
  check(cold.aoLimit === cold.receivers*7 && cold.diffuseLimit === cold.receivers*3 &&
    cold.reflectionLimit === cold.receivers*4 && cold.shadowLimit > 0, "unexpected limits");
  // With probes no receiver traces diffuse light of its own.
  const probes = setup({ screenProbes: true });
  const budget = await probes.draw(true);
  check(probes.pass.stats.screenProbes && budget.diffuseLimit === 0 && budget.reflectionLimit === cold.reflectionLimit, "budget with probes");
  probes.pass.dispose();
  // A full grid has one invocation per pixel. The basic box is visible
  // to reflection rays but cannot build a lighting history of its own.
  const fullGrid = setup({ rayScale: 1 });
  const all = await fullGrid.draw(true);
  const eligible = await fullGrid.pass.readReflectionDebug("history-age");
  check(eligible && eligible.pixels.reduce((n,v,i) => n + Number(i%4 === 0 && v > 0), 0) === all.receivers,
    "sky or unlit surface counted as a reflection receiver");
  fullGrid.pass.dispose();
  const split = setup({reflectionDenoising:false});
  const splitCold = await split.draw(true);
  check(split.pass.stats.reflectionDenoisingBytes === pass.stats.reflectionDenoisingBytes, "the filter changed the history");
  check(JSON.stringify(splitCold) === JSON.stringify(cold), "the filter changed the per-pixel sampling budgets");
  shot("split");
  split.pass.dispose();
  for (let i=0;i<11;i++) await draw();
  const warm = await draw();
  shot("warm");
  check(warm.singleReflection > warm.receivers*0.8 && warm.cold < warm.receivers*0.05, "stable mirror not classified");
  check(warm.shadowRays < warm.shadowLimit && warm.aoRays < warm.aoLimit && warm.diffuseRays < warm.diffuseLimit,
    "stable signals did not reduce sampling");
  console.log("sampling warm", JSON.stringify(warm));
  for (const view of reflectionDebugViews) {
    const image = await pass.readReflectionDebug(view);
    check(image && image.pixels.length === first.pixels.length && image.pixels.every((v,i) => i%4 !== 3 || v === 255),
      "invalid reflection diagnostic " + view);
    if (view === "history-age") check(has(image.pixels,v => v > 128), "cold " + view);
    if (view === "hit-distance") check(has(image.pixels,v => v > 0), "missing reflection hits");
    if (view === "ray-budget") check(has(image.pixels,v => v === 64), "missing single-sample budget");
  }
  pass.resetHistory();
  check(await pass.readReflectionDebug("variance") === null, "stale history after reset");
  await draw(true);
  const reset = await pass.readReflectionDebug("history-age");
  check(reset && reset.pixels.every((v,i) => v === first.pixels[i]), "stale age after reset");
  shot("reset");
  await draw();
  target.position.y = 3.5;
  await draw();
  shot("outside");
  target.visible = false;
  await draw();
  shot("gone");

  // The thirteenth image is visible only to rays. Exercise promotion,
  // eviction, growth past a transform buffer, and one dirty image.
  function patch(r: number, g: number, b: number) {
    const data = new Uint8Array([r,g,b,255]);
    const map = new THREE.DataTexture(data,1,1);
    map.needsUpdate = true;
    return new THREE.Mesh(box,new THREE.MeshBasicMaterial({map}));
  }
  const extras = Array.from({length:36},(_,i) => {
    const item = patch(i,0,0);
    item.position.set(60+i,1,-1);
    return item;
  });
  const banner = patch(0,255,0);
  banner.position.copy(target.position);
  // A device with a table for all of them packs and copies none.
  const { device } = renderer.backend as unknown as { device: GPUDevice };
  const packs = Number(!device.features.has("threert-texture-tables"));
  const usage = (n: number, pages: number, copies: number) => {
    const s = pass.stats;
    check(s.sampledTextures === n && s.packedTextures === pages * packs && s.textureCopies === copies * packs &&
      !s.skippedTextures, "texture cache: " + JSON.stringify(s));
  };
  scene.add(...extras.slice(0,12));
  await draw();
  usage(12,0,0);
  scene.add(banner);
  pass.resetHistory();
  await draw();
  usage(13,2,2);
  shot("packed-green");
  await draw();
  usage(13,2,0);
  const map = banner.material.map as THREE.DataTexture;
  (map.image.data as Uint8Array).set([0,0,255,255]);
  map.needsUpdate = true;
  pass.resetHistory();
  await draw();
  usage(13,2,1);
  shot("packed-blue");
  scene.add(...extras.slice(12));
  await draw();
  usage(37,26,26);
  scene.remove(extras[11]);
  await draw();
  usage(36,25,0);
  const replacement = patch(50,50,50);
  replacement.position.set(90,1,0);
  scene.add(replacement);
  await draw();
  usage(37,26,1);
  scene.remove(...extras,replacement);
  await draw();
  usage(1,0,0);
  shot("direct-blue");
  scene.remove(banner);
  for (const item of [...extras,replacement,banner]) {
    item.material.map!.dispose();
    item.material.dispose();
  }
  // Preserve an explicit vertex color read even when automatic tinting
  // is off. A blue reflection would disappear if multiplied by red twice.
  const channels = new THREE.MeshBasicNodeMaterial();
  channels.colorNode = attribute("color","vec3").zyx;
  const card = new THREE.Mesh(box,channels);
  card.position.copy(target.position);
  scene.add(card);
  pass.resetHistory();
  await draw();
  shot("node-blue");
  scene.remove(card);
  channels.dispose();

  // A screen-space emission cannot be evaluated at a ray hit. The base
  // colour and its physical vertex tint can. Default emission stays black.
  const paint = new THREE.MeshStandardNodeMaterial({color:0x0000ff,vertexColors:true});
  paint.colorNode = vec3(1,1,1);
  paint.emissiveNode = vec3(screenUV,0);
  const panel = new THREE.Mesh(box,paint);
  panel.position.copy(target.position);
  const fill = new THREE.AmbientLight(0xffffff, 3);
  scene.add(panel,fill);
  pass.resetHistory();
  await draw();
  check(pass.stats.partialMaterials === 1 && pass.stats.fallbackMaterials === 0, "dropped valid TSL slots");
  shot("partial-orange");
  scene.remove(panel,fill);
  paint.dispose();
  target.visible = true;
  target.position.y = 1.15;
  await draw();
  plane.material.roughness = 0.32;
  await draw(true);
  camera.fov = 62;
  camera.updateProjectionMatrix();
  await draw(true);
  camera.position.x += 0.3;
  await draw();
  renderer.setSize(innerWidth-16, innerHeight-12,false);
  await draw(true);
  await draw();
  renderer.setSize(innerWidth,innerHeight,false);
  await draw(true);
  pass.enabled = false;
  await next();
  pass.render(scene,camera);
  check(pass.stats.rasterReason === "disabled" && await pass.readSamplingCounters() === null,"disabled readback");
  pass.enabled = true;
  await draw(true);
  pass.dispose();
  check(await pass.readSamplingCounters() === null,"stale after dispose");

  // No signal starts over because a lamp gets brighter. When it moves, its
  // own shadow does, with the full budget. The others keep their history.
  const lamp = new THREE.PointLight(0xffffff, 8);
  lamp.position.set(0, 2, 0);
  lamp.castShadow = true;
  scene.add(lamp);
  const local = setup();
  await local.draw(true);
  for (let i = 0; i < 4; i++) await local.draw();
  const settled = await local.draw();
  check(settled.cold < settled.receivers / 10 && !full(settled), "local light never settled");
  lamp.intensity *= 3;
  const brighter = await local.draw();
  lamp.position.x += 0.1;
  const moved = await local.draw();
  const budgets = JSON.stringify([settled, brighter, moved]);
  check(local.pass.stats.historyFrames > 1 && brighter.cold < brighter.receivers / 10 && moved.cold < moved.receivers / 10,
    "a lamp took the history of its surroundings " + budgets);
  check(brighter.shadowRays < brighter.shadowLimit / 2 && brighter.aoRays < brighter.aoLimit, "brightness counted for a shadow " + budgets);
  check(moved.shadowRays > moved.shadowLimit / 2 && moved.shadowRays < moved.shadowLimit && moved.aoRays < moved.aoLimit,
    "only the shadow of the lamp that moved has a new budget " + budgets);
  console.log("sampling lamp", budgets);
  // Panning across the same glossy receiver preserves motion history,
  // but its old reflection can no longer represent the entire ray cell.
  const originalX = camera.position.x;
  camera.position.x += 0.3;
  const panned = await local.draw();
  check(panned.cold < panned.receivers / 4 && panned.reflectionSamples === panned.reflectionLimit,
    "moving glossy receiver lost its reflection budget " + JSON.stringify(panned));
  camera.position.x = originalX;
  local.pass.dispose();
  scene.remove(lamp);
  lamp.dispose();

  // The receiving surface stays still while the source suddenly goes
  // black. Broad lobes should settle without leaving a persistent image.
  target.position.y = 3.5;
  target.material.color.setScalar(3);
  plane.material.roughness = 0.38;
  plane.material.metalness = 0.72;
  sun.visible = false;
  const glossy = setup({ raySampling:"sobol", shadows:false, aoSamples:0,
    diffuseSamples:2, reflectionSamples:2 });
  for (let i=0;i<14;i++) {
    await glossy.draw();
    if (i < 2 || i >= 12) shot("glossy-" + i);
  }
  const variance = await glossy.pass.readReflectionDebug("variance");
  check(variance && has(variance.pixels,v => v > 0), "missing glossy variance");
  const shared = setup({ raySampling:"sobol", shadows:false, aoSamples:0, reflectionDenoising:false,
    diffuseSamples:2, reflectionSamples:2 });
  for (let i=0;i<14;i++) {
    await shared.draw();
    if (i >= 12) shot("glossy-shared-" + i);
  }
  shared.pass.dispose();
  const smooth = setup({ raySampling:"sobol", shadows:false, aoSamples:0, reflectionDenoising:false,
    rayScale:1, diffuseSamples:64, reflectionSamples:64 });
  await smooth.draw();
  shot("glossy-reference");
  smooth.pass.dispose();
  target.material.color.setScalar(0);
  await glossy.draw();
  shot("glossy-dark");
  await glossy.draw();
  shot("glossy-off");
  glossy.pass.dispose();
  sun.visible = true;
  target.position.y = 1.15;
  target.material.color.setScalar(1);
  plane.material.metalness = 1;
  // A rough lobe gets a quarter of the reflection rays, as long as diffuse
  // rays sample it too and the history gathers what single frames miss.
  for (const [roughness, settings, share] of [
    [0.3, {}, 1], [0.35, {}, 0.75], [0.4, {}, 0.25], [1, {}, 0.25],
    [1, { materialBinning: true }, 0.25],
    [1, { diffuseSamples: 0 }, 1], [1, { denoiser: "off" }, 1], [1, { denoiser: "spatial" }, 1],
    [1, { reflectionSamples: 1 }, 1], [1, { reflectionSamples: 2 }, 0.5],
    // Beyond a bound that the options name, a surface has none.
    [0.3, { diffuseSamples: 0, reflectionRoughness: 0.4 }, 1], [0.41, { diffuseSamples: 0, reflectionRoughness: 0.4 }, 0],
  ] as [number, HybridOptions, number][]) {
    plane.material.roughness = roughness;
    const a = setup({ raySampling: "sobol", reflectionSamples: 4, ...settings });
    await a.draw();
    const c = await a.draw(), limit = c.receivers * (settings.reflectionSamples ?? 4) * share;
    check(c.reflectionLimit === limit && c.reflectionSamples === limit,
      `roughness ${roughness} ${JSON.stringify(settings)}: ${c.reflectionSamples} reflection rays, not ${limit}`);
    a.pass.dispose();
  }
  plane.material.roughness = 0.32;
  for (const reflectionMode of ["hardware","screen-first","hit-reuse"] as const) {
    const a = setup({ reflectionMode, rayScale:1, reflectionSamples:1, shadowSamples:1, aoSamples:0, diffuseSamples:0 });
    await a.draw(true);
    const b = await a.draw();
    check(b.reflectionSamples === b.receivers && b.shadowRays === b.shadowLimit && b.aoRays+b.diffuseRays === 0,
      "single or disabled samples changed");
    a.pass.dispose();
  }
  const simple = setup({ reflectionSamples:0, diffuseSamples:0, lightRadius:0 });
  await simple.draw(true);
  const hard = await simple.draw();
  check(hard.shadowRays === hard.shadowLimit && hard.shadowRays <= hard.receivers && !hard.reflectionSamples,
    "hard shadow or visibility-only pass");
  simple.pass.dispose();
  for (const settings of [{ raySampling:"sobol" },
         { denoiser:"spatial" }, { denoiser:"off", reflectionMode:"hit-reuse" }] as const) {
    const a = setup(settings);
    for (let i=0;i<3;i++) check(full(await a.draw()), "unexpected budget change without adaptive feedback");
    check(a.pass.stats.raySampling === ("raySampling" in settings ? settings.raySampling : "sobol"), "incorrect fallback");
    a.pass.dispose();
  }
  console.log("sampling checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error),error.stack); __native.sys.exit(1); });
