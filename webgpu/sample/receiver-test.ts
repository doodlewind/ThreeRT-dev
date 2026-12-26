// Identical Three.js material inputs expressed as values, maps and TSL.
// All emitters are behind the camera. The panel can only see them by ray.
import * as T from "three/webgpu";
import {
  Fn,
  color,
  materialRoughness,
  normalMap as normalFromMap,
  positionGeometry,
  positionWorld,
  roughness,
  specularColorBlended,
  texture,
  uniform,
  vec3,
  vec4,
} from "three/tsl";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const shot = (name: string) => __native.sys.shot(__THREERT_SHOT_DIR__ + "/receiver-" + name + ".png");
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}
function texels(...green: number[]) {
  const t = new T.DataTexture(new Uint8Array(green.flatMap(g => [230, g, 255, 255])), green.length, 1);
  t.needsUpdate = true;
  return t;
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 24);
  camera.position.z = 4;
  const mirror = new T.Mesh<T.PlaneGeometry, T.Material>(new T.PlaneGeometry(7, 4.2), new T.MeshStandardMaterial());
  scene.add(mirror);
  const strip = new T.PlaneGeometry(0.65, 2.6);
  for (const [i, color] of [0xff5520, 0x3ad3ff, 0x9aff43].entries()) {
    const panel = new T.Mesh(strip, new T.MeshBasicMaterial({ color, side: T.DoubleSide }));
    panel.position.set((i - 1) * 1.75, (i - 1) * 0.3, 5);
    scene.add(panel);
  }
  const original = renderer.contextNode;
  const settings: HybridOptions = {
    shadows: false,
    aoSamples: 0,
    diffuseSamples: 0,
    reflectionSamples: 4,
    diagnostics: true,
    denoiser: "off",
  };
  const fixed = createHybridPass(renderer, settings);
  const draw = async (name: string, m: T.Material, guide: boolean, pass = fixed) => {
    await next();
    mirror.material = m;
    pass.render(scene, camera);
    check(pass.stats.active && pass.stats.reflectionGuide === guide, name + " " + JSON.stringify(pass.stats));
    check(
      renderer.getMRT() === null && renderer.getRenderTarget() === null && renderer.contextNode === original,
      "leaked internal pass"
    );
    if (mirror.visible) {
      const draw = pass.diagnostics?.draws.find(d => d.objectId === mirror.id);
      check(draw && (draw.reflectionInput === "surface") === guide, name + " receiver diagnostics");
    }
    shot(name);
  };
  const r = 32 / 255;
  const metal = { color: 0xffffff, metalness: 1 };
  const smooth = new T.MeshStandardMaterial({ ...metal, roughness: r });
  const mapped = new T.MeshStandardMaterial({ ...metal, roughness: 1, roughnessMap: texels(32) });
  const animated = new T.MeshStandardNodeMaterial({ ...metal, roughness: 1 });
  const width = uniform(r);
  animated.roughnessNode = width;
  await draw("scalar", smooth, false);
  mirror.material = mapped;
  await fixed.compileAsync(scene, camera);
  await draw("mapped", mapped, true);
  await draw("uniform", animated, true);
  const product = new T.MeshStandardMaterial({ ...metal, roughness: 0.5, roughnessMap: texels(64) });
  await draw("product", product, true);
  const implicit = new T.MeshStandardNodeMaterial({ ...metal, roughness: 1, roughnessMap: mapped.roughnessMap });
  implicit.roughnessNode = materialRoughness;
  await draw("implicit", implicit, true);
  // A node replaces the map, even when both slots have values.
  const override = new T.MeshStandardNodeMaterial({ ...metal, roughness: 1, roughnessMap: texels(255) });
  override.roughnessNode = width;
  await draw("override", override, true);
  width.value = 0.8;
  await draw("rough", animated, true);
  width.value = r;
  await draw("restored", animated, true);
  const plane = new T.MeshStandardMaterial({ roughness: r });
  const varnish = new T.MeshPhysicalMaterial({
    roughness: 1,
    specularIntensity: 0,
    clearcoat: 1,
    clearcoatRoughness: 1,
    clearcoatRoughnessMap: texels(32),
  });
  const coat = new T.MeshPhysicalNodeMaterial({ roughness: 1, specularIntensity: 0 });
  coat.clearcoatNode = uniform(1);
  coat.clearcoatRoughnessNode = uniform(r);
  await draw("dielectric", plane, false);
  await draw("varnish", varnish, true);
  await draw("coat", coat, true);
  const normal = new T.MeshStandardNodeMaterial({ ...metal, roughness: r });
  normal.normalNode = vec3(31 / 255, 1 / 255, 1).normalize();
  await draw("normal", normal, true);
  const normalMap = new T.DataTexture(new Uint8Array([143, 128, 255, 255]), 1, 1);
  normalMap.needsUpdate = true;
  const detail = new T.MeshStandardMaterial({
    ...metal,
    roughness: r,
    normalMap,
    normalMapType: T.ObjectSpaceNormalMap,
  });
  await draw("normal-map", detail, true);
  const tangent = new T.MeshStandardMaterial({ ...metal, roughness: r, normalMap });
  await draw("tangent", tangent, true);
  const perturbed = new T.MeshStandardNodeMaterial({ ...metal, roughness: r });
  perturbed.normalNode = normalFromMap(texture(normalMap));
  await draw("tangent-node", perturbed, true);
  const glassNormal = new T.MeshPhysicalNodeMaterial({ roughness: 1, clearcoat: 1, clearcoatRoughness: r });
  glassNormal.clearcoatNormalNode = normal.normalNode;
  await draw("coat-normal", glassNormal, true);
  const hard = new T.MeshStandardMaterial({ ...metal, roughness: 0 });
  const hardMap = new T.MeshStandardMaterial({ ...metal, roughness: 1, roughnessMap: texels(0) });
  await draw("polished", hard, false);
  await draw("polished-map", hardMap, true);
  const groups = new T.PlaneGeometry(7, 4.2, 2, 1);
  groups.addGroup(0, 6, 0);
  groups.addGroup(6, 6, 1);
  const pair = new T.Mesh(groups, [mapped, animated]);
  mirror.visible = false;
  scene.add(pair);
  await draw("groups", smooth, true);
  scene.remove(pair);
  mirror.visible = true;
  const custom = new T.MeshStandardNodeMaterial({ ...metal, roughness: 1 });
  custom.roughnessNode = width;
  custom.outputNode = vec4(0, 0, 0, 1);
  await draw("output", custom, true);
  custom.fragmentNode = vec4(0, 0, 0, 1);
  custom.needsUpdate = true;
  await draw("fragment", custom, false);
  let updates = 0;
  const callback = new T.MeshStandardNodeMaterial({ ...metal, roughness: r });
  callback.roughnessNode = uniform(r).onRenderUpdate(() => {
    updates++;
    return r;
  });
  await draw("callback", callback, false);
  check(updates === 1, "material update count " + updates);
  check(
    fixed.diagnostics?.draws.find(d => d.objectId === mirror.id)?.reflectionInput === "fallback",
    "callback not reported"
  );
  const hidden = new T.MeshStandardNodeMaterial({ ...metal, roughness: r });
  hidden.roughnessNode = Fn(() => callback.roughnessNode!)();
  await draw("wrapped", hidden, false);
  check(Number(updates) === 2, "hidden material update count " + updates);
  const pure = new T.MeshStandardNodeMaterial({ ...metal, roughness: 1 });
  pure.roughnessNode = Fn(() => width.mul(0.5).add(width.mul(0.5)))();
  await draw("function", pure, true);
  scene.environmentNode = vec3(0);
  await draw("environment", mapped, false);
  scene.environmentNode = null;
  fixed.dispose();

  const geometryOnly = createHybridPass(renderer, { ...settings, reflectionGuide: false });
  await draw("geometry-only", mapped, false, geometryOnly);
  geometryOnly.dispose();

  // Toggling material guidance for the panel on the right must leave
  // the curved scalar surface on the left unchanged, including its filter.
  const flat = mirror.geometry;
  const bent = new T.PlaneGeometry(7, 4.2, 14, 9);
  const points = bent.getAttribute("position");
  for (let i = 0; i < points.count; i++) {
    points.setZ(i, -0.027 * (points.getX(i) ** 2 + points.getY(i) ** 2));
  }
  bent.computeVertexNormals();
  mirror.geometry = bent;
  mirror.material = smooth;
  const inset = new T.Mesh(new T.PlaneGeometry(1.8, 2.5), mapped);
  inset.position.set(1.75, 0, 0.1);
  scene.add(inset);
  for (const denoiser of ["off", "spatial"] as const) {
    for (const reflectionGuide of [false, true]) {
      const pass = createHybridPass(renderer, { ...settings, denoiser, reflectionGuide });
      await next();
      pass.render(scene, camera);
      check(pass.stats.active && pass.stats.reflectionGuide === reflectionGuide, "mixed receiver guide");
      shot("mixed-" + denoiser + "-" + reflectionGuide);
      pass.dispose();
    }
  }
  scene.remove(inset);
  mirror.geometry = flat;
  inset.geometry.dispose();
  bent.dispose();

  // With probes no lobe wider than 0.4 traces rays. Here only the widest skips them.
  const adaptive = createHybridPass(renderer, {
    ...settings,
    diffuseSamples: 1,
    screenProbes: false,
    denoiser: "temporal",
    raySampling: "adaptive",
    samplingCounters: true,
  });
  const split = new T.MeshStandardMaterial({ ...metal, roughness: 1, roughnessMap: texels(255, 32) });
  // Avoid nearest-sampling ties in the centre column of an odd-sized view.
  split.roughnessMap!.offset.x = 0.25 / innerWidth;
  await draw("wet-dry", split, true, adaptive);
  const c = await adaptive.readSamplingCounters();
  check(
    c && Math.abs(c.reflectionBypasses / c.receivers - 0.5) < 0.02,
    "not classified per pixel " + JSON.stringify(c)
  );
  split.roughnessMap!.repeat.x = -1;
  split.roughnessMap!.offset.x = 1 - 0.25 / innerWidth;
  await draw("dry-wet", split, true, adaptive);
  const flipped = await adaptive.readSamplingCounters();
  check(flipped && Math.abs(flipped.reflectionBypasses / flipped.receivers - 0.5) < 0.02, "flipped UV budget");
  const version = animated.version;
  for (const [i, value] of [1, 1 - 1e-5, r, 1, r].entries()) {
    width.value = value;
    await draw("change-" + i, animated, true, adaptive);
    check(animated.version === version, "application uniform caused a recompile");
    const counts = await adaptive.readSamplingCounters();
    check(
      counts && counts.receivers > 0 && counts.reflectionBypasses === (value === 1 ? counts.receivers : 0),
      "stale reflection classification " + value + " " + JSON.stringify(counts)
    );
  }
  const matte = new T.MeshStandardNodeMaterial({ ...metal, roughness: 1 });
  await draw("matte", matte, false, adaptive);
  const zero = await adaptive.readSamplingCounters();
  check(zero && zero.reflectionBypasses === zero.receivers, "scalar matte receiver");
  // Three keys node materials by type and graph. The two method-only
  // shader variants must also distinguish their programs in that cache.
  class Tint extends T.MeshStandardNodeMaterial {
    override customProgramCacheKey() {
      return super.customProgramCacheKey() + "-tint";
    }
    override setupSpecular() {
      super.setupSpecular();
      specularColorBlended.assign(color(0xc4a074));
    }
  }
  class Smooth extends Tint {
    override customProgramCacheKey() {
      return super.customProgramCacheKey() + "-smooth";
    }
    override setupVariants(builder: T.NodeBuilder) {
      super.setupVariants(builder);
      roughness.assign(r);
    }
  }
  await draw("matte-tint", new Tint({ ...metal, roughness: 1 }), false, adaptive);
  const tinted = await adaptive.readSamplingCounters();
  check(tinted && tinted.reflectionBypasses === tinted.receivers, "a custom specular color defeated the zero proof");
  await draw("custom-width", new Smooth({ ...metal, roughness: 1 }), false, adaptive);
  const smoothCustom = await adaptive.readSamplingCounters();
  check(smoothCustom && smoothCustom.reflectionBypasses === 0, "ignored a custom roughness assignment");
  const before = mirror.onBeforeRender;
  let draws = 0;
  const perDraw = new T.MeshStandardMaterial({ ...metal, roughness: 1 });
  mirror.onBeforeRender = () => {
    draws++;
    perDraw.roughness = r;
  };
  await draw("per-draw", perDraw, false, adaptive);
  mirror.onBeforeRender = before;
  const customCounts = await adaptive.readSamplingCounters();
  check(draws === 1 && customCounts && customCounts.reflectionBypasses === 0, "premature per-draw skip");
  const layer = uniform(0);
  const layered = new T.MeshPhysicalNodeMaterial({ roughness: 1, clearcoatRoughness: r });
  layered.clearcoatNode = layer;
  await draw("coat-off", layered, true, adaptive);
  const off = await adaptive.readSamplingCounters();
  layer.value = 1;
  await draw("coat-on", layered, true, adaptive);
  const on = await adaptive.readSamplingCounters();
  check(off && off.reflectionBypasses === off.receivers && on && !on.reflectionBypasses, "coat coverage");
  // Hold motion and incoming radiance at zero. Only the metal's resolved
  // base color changes the specular response and thus the sample budget.
  const albedo = uniform(new T.Color());
  const metalPanel = new T.MeshStandardNodeMaterial({ metalness: 1, roughness: 0.35 });
  metalPanel.colorNode = albedo;
  const quiet = new T.Scene().add(new T.Mesh(mirror.geometry, metalPanel));
  const sampleRate = async (level: number) => {
    albedo.value.setScalar(level);
    adaptive.resetHistory();
    for (let frame = 0; frame < 5; frame++) {
      await next();
      adaptive.render(quiet, camera);
    }
    const counts = await adaptive.readSamplingCounters();
    check(
      adaptive.stats.active &&
        adaptive.stats.reflectionGuide &&
        counts &&
        counts.receivers > 0 &&
        counts.reflectionBypasses === 0,
      "metal response " + level + " " + JSON.stringify(counts)
    );
    return counts.reflectionSamples / counts.receivers;
  };
  const dark = await sampleRate(0.01);
  const bright = await sampleRate(1);
  check(dark >= 1 && bright > dark, "metal budget " + dark + " / " + bright);
  // A sub-threshold edit to the visible lobe must not inherit a long
  // history just because the camera, transform and light list stayed put.
  const change = uniform(0);
  const tilt = uniform(0);
  const animatedWidth = new T.MeshStandardNodeMaterial({ metalness: 1 });
  const left = positionGeometry.x.lessThan(0);
  // The center line already varies by the same amount across a pixel.
  // A change there is consistent with a subpixel shift of the footprint.
  const x = positionGeometry.x;
  const patterned = x.abs().mul(innerWidth / (camera.right - camera.left)).saturate().mul(0.032);
  const ripple = x.abs().lessThan(0.5).select(patterned.add(change), left.select(change, 0));
  animatedWidth.roughnessNode = ripple.add(0.35);
  animatedWidth.normalNode = vec3(left.select(tilt, 0), 0, 1).normalize();
  const stableScene = new T.Scene().add(new T.Mesh(mirror.geometry, animatedWidth));
  for (let i = 0; i < 8; i++) {
    await next();
    adaptive.render(stableScene, camera);
  }
  const ages = async () => {
    const image = await adaptive.readReflectionDebug("history-age");
    check(image && adaptive.stats.reflectionGuide, "missing material history");
    const at = (fraction: number) =>
      image.pixels[4 * ((image.height >> 1) * image.width + Math.floor(image.width * fraction))];
    return [at(0.25), at(0.75), at(0.5)];
  };
  const warm = await ages();
  change.value = 0.032;
  await next();
  adaptive.render(stableScene, camera);
  const edited = await ages();
  check(warm[0] > 60 && edited[0] < warm[0] / 2 && edited[1] >= warm[1] && edited[2] >= warm[2],
    "local material history " + JSON.stringify({warm, edited}));
  await next();
  adaptive.render(stableScene, camera);
  check((await ages())[0] > edited[0], "history did not recover after a local edit");
  for (let i = 0; i < 5; i++) {
    await next();
    adaptive.render(stableScene, camera);
  }
  const settled = await ages();
  tilt.value = 0.09;
  await next();
  adaptive.render(stableScene, camera);
  const tilted = await ages();
  check(tilted[0] <= settled[0] / 2 + 1 && tilted[1] >= settled[1],
    "local normal history " + JSON.stringify({settled, tilted}));
  console.log("material ages", JSON.stringify({warm, edited, settled, tilted}));
  adaptive.dispose();
  const combined = createHybridPass(renderer, {
    ...settings,
    shadows: true,
    shadowSamples: 1,
    rayScale: 0.5,
    reflectionMode: "hit-reuse",
    diffuseSamples: 1,
    raySampling: "adaptive",
    denoiser: "temporal",
    samplingCounters: true,
  });
  await draw("combined", mapped, true, combined);
  await draw("combined-steady", mapped, true, combined);
  check(combined.stats.radianceCache && combined.stats.historyFrames > 0, "combined guide/cache");
  // All four prepass attachments must coexist with the application's
  // alpha test. r187's WebGPU material uses red for alphaMap, so use
  // opposite red/green halves and compare with Three's own camera draw.
  const slide = uniform(0);
  layered.positionNode = positionGeometry.add(vec3(slide, 0, 0));
  layered.receivedShadowPositionNode = positionWorld.add(vec3(0.01, 0, 0));
  layered.alphaMap = new T.DataTexture(new Uint8Array([255, 0, 255, 255, 0, 255, 255, 255]), 2, 1);
  layered.alphaMap.offset.x = 0.25 / innerWidth;
  layered.alphaMap.needsUpdate = true;
  layered.alphaTest = 0.5;
  layered.metalness = 1;
  layered.emissive.setHex(0x222222);
  layered.needsUpdate = true;
  mirror.material = layered;
  mirror.receiveShadow = true;
  await next();
  renderer.render(scene, camera);
  shot("cutout-reference");
  await draw("cutout", layered, true, combined);
  const covered = await combined.readSamplingCounters();
  const rays = combined.stats.rayWidth * combined.stats.rayHeight;
  const receiver = combined.diagnostics?.draws.find(d => d.objectId === mirror.id);
  check(
    covered && Math.abs(covered.receivers / rays - 0.5) < 0.02 && covered.reflectionBypasses === 0,
    "cutout coverage " + JSON.stringify(covered)
  );
  check(
    receiver?.compiled.includes("receivedShadowPositionNode") && combined.stats.deformedVertices > 0,
    "cutout attachments"
  );
  layer.value = 0;
  await draw("cutout-bare", layered, true, combined);
  slide.value = -0.42;
  await draw("cutout-moved", layered, true, combined);
  const moved = await combined.readSamplingCounters();
  check(
    moved && moved.receivers > 0 && moved.receivers < covered.receivers && moved.reflectionBypasses === moved.receivers,
    "cutout motion " + JSON.stringify(moved)
  );
  slide.value = 0;
  await draw("cutout-restored", layered, true, combined);
  combined.dispose();

  // A black metal base isolates the dielectric coat. The centre sees a
  // cyan strip behind the camera, while the gap to its right sees red sky.
  const data = new Uint8Array(64 * 32 * 4);
  for (let i = 0; i < data.length; i += 4) data[i] = data[i + 3] = 255;
  const sky = new T.DataTexture(data, 64, 32);
  sky.mapping = T.EquirectangularReflectionMapping;
  sky.needsUpdate = true;
  scene.environment = sky;
  const traced = createHybridPass(renderer, { ...settings, diffuseSamples: 1, diffuseBounces: 1 });
  const paint = new T.MeshPhysicalMaterial({
    color: 0, metalness: 1, roughness: 0.06, clearcoat: 1, clearcoatRoughness: 0.06,
  });
  await draw("paint", paint, true, traced);
  check(traced.stats.tracedSky, "missing traced environment");
  traced.setIndirectSpecularVisible(false);
  await draw("paint-hidden", paint, true, traced);
  const local = paint.clone();
  // A picture of its own, unlike the sky of the scene, stays when the rays are hidden.
  local.envMap = sky.clone();
  local.envMap.needsUpdate = true;
  await draw("paint-local", local, false, traced);
  traced.setIndirectSpecularVisible(true);
  const pane = paint.clone();
  pane.transparent = true;
  pane.opacity = 0.85;
  await draw("paint-thin", pane, false, traced);
  check(traced.stats.thinReflections, "missing thin reflection");
  await draw("paint-glass", new T.MeshPhysicalMaterial({ color: 0, roughness: 0.06, transmission: 1 }), false, traced);
  // With a tint only the rays know the color of the sky. The coat must reflect the same as a pane and as a solid.
  scene.userData.threeRTEnvironmentTint = new T.Color(0.25, 1, 1);
  await draw("paint-tinted", paint, true, traced);
  const sheet = pane.clone();
  sheet.opacity = 1;
  await draw("paint-thin-tinted", sheet, false, traced);
  // Ambient light has a color of its own. A deeper pane has no rays and must add both up like them.
  const ambient = new T.AmbientLight(0xffffff, 3);
  scene.add(ambient);
  await draw("paint-ambient", paint, true, traced);
  const front = new T.Mesh(mirror.geometry, new T.MeshStandardMaterial({
    color: 0, metalness: 1, roughness: 0.06, transparent: true, opacity: 0.01, depthWrite: false,
  }));
  front.position.z = 0.5;
  scene.add(front);
  await draw("paint-deeper", sheet, false, traced);
  // One that is rough all over leaves the rays to the pane behind it, even if only its map tells.
  front.material.roughness = 1;
  front.material.roughnessMap = texels(255);
  front.material.needsUpdate = true;
  await draw("paint-behind", sheet, false, traced);
  scene.remove(front, ambient);
  delete scene.userData.threeRTEnvironmentTint;
  traced.dispose();
  sky.dispose();
  console.log("reflection surface checks passed", JSON.stringify({ dark, bright, split: c }));
  __native.sys.exit(0);
}
main().catch(e => {
  console.error(String(e), e.stack);
  __native.sys.exit(1);
});
