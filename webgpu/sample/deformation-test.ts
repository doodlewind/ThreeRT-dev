// Cross-check one GPU dispatch shared by two draws against meshes whose
// positions have already been evaluated on the CPU.
import * as THREE from "three/webgpu";
import { attribute, ivec2, positionGeometry, positionLocal, sin, texture, textureLoad, textureSize, uniform, uv, vec2, vec3, vertexIndex } from "three/tsl";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

async function main() {
  const renderer = new THREE.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x141221);
  const camera = new THREE.PerspectiveCamera(48, innerWidth / innerHeight, 0.1, 40);
  camera.position.set(0, 2.35, 6);
  camera.lookAt(0, 0.36, 0);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(30, 30),
    new THREE.MeshStandardMaterial({ metalness: 1, color: 0xe8e5ff, roughness: 0.055 }));
  floor.rotation.x = -Math.PI / 2;
  floor.castShadow = floor.receiveShadow = true;
  const sun = new THREE.DirectionalLight(0xffffec, 3.1);
  sun.position.set(2, 4, -5);
  sun.castShadow = true;
  scene.add(floor, sun, new THREE.HemisphereLight(0xaac8ff, 0x956784, 1.1));
  const tint = new THREE.DataTexture(new Uint8Array([255,125,10,255,15,255,200,255]), 2, 1);
  tint.magFilter = tint.minFilter = THREE.LinearFilter;
  tint.needsUpdate = true;
  const live = new THREE.MeshBasicNodeMaterial({ map: tint });
  const phase = uniform(0);
  const wave = (live.positionNode = positionGeometry.add(vec3(
    sin(positionGeometry.y.mul(4).add(phase)).mul(0.42), uv().x.mul(0.4), uv().y.mul(0.3))));
  const fixed = new THREE.MeshBasicMaterial({ map: tint });
  const source = new THREE.PlaneGeometry(1.2,1.7,8,18);
  const pair = [-1,1].map(x => {
    const o = new THREE.Mesh<THREE.BufferGeometry,THREE.Material>(source, live);
    o.castShadow = true;
    o.position.set(x*1.15, 0.9, -0.4);
    scene.add(o);
    return o;
  });
  function bind(g: THREE.BufferGeometry, material: THREE.Material) {
    for (const o of pair) { o.geometry = g; o.material = material; }
  }
  function baked(g: THREE.BufferGeometry) {
    const copy = g.clone();
    const p = copy.getAttribute("position"), st = copy.getAttribute("uv");
    // The live positionNode uses binary32 throughout. Rounding only the
    // final position changes triangle edges and interpolated UVs just
    // enough to affect the byte-for-byte diffuse comparison.
    const f = Math.fround;
    for (let k = 0; k < p.count; k++) {
      const s = f(Math.sin(f(p.getY(k)*4+phase.value)));
      p.setXYZ(k, p.getX(k)+f(s*f(0.42)),
        p.getY(k)+f(st.getX(k)*f(0.4)), p.getZ(k)+f(st.getY(k)*f(0.3)));
    }
    return copy;
  }
  async function compare(name: string, g: THREE.BufferGeometry, options: HybridOptions) {
    const pass = createHybridPass(renderer, { denoiser: "off", lightRadius: 0, aoSamples: 0,
      diagnostics: true, ...options });
    const s = pass.stats;
    const render = async (part: string) => {
      await next();
      pass.resetHistory();
      pass.render(scene,camera);
      check(s.active && !s.skippedMeshes && !s.skippedTextures && live.positionNode === wave,
        part + " " + JSON.stringify([s, pass.diagnostics]));
      console.log("deform", part, s.deformedVertices, s.deformationUploadBytes, s.blasBuilds);
      __native.sys.shot(__THREERT_SHOT_DIR__ + "/deform-" + name + part + ".png");
    };
    bind(g,live);
    phase.value = 0;
    const count = g.getAttribute("position").count;
    await render("-rest");
    check(s.deformedVertices === count && s.blasBuilds === 2, "shared deformation");
    await render("-same");
    check(!s.deformedVertices && !s.deformationUploadBytes && !s.blasBuilds && !s.tlasBuilt, "unchanged");
    phase.value = 2.5;
    await render("");
    check(s.deformedVertices === count && s.deformationUploadBytes <= 160 &&
      Number(s.blasBuilds) === 1, "uniform update");
    bind(baked(g),fixed);
    await render("-baked");
    check(!s.deformedVertices, "baked");
    bind(g,live);
    await render("-again");
    check(s.deformedVertices === count, "reactivation");
    pass.dispose();
  }
  await compare("reflection", source, {reflectionSamples: 4});
  floor.material.metalness = 0;
  floor.material.roughness = 0.6;
  await compare("shadow", source, {});
  await compare("diffuse", source.toNonIndexed(), {diffuseSamples: 16});
  // One geometry and one material with distinct per-object offsets. Mutate
  // just one object and then a shared height map without replacing it.
  const pixels = new Uint8Array([
    0,0,0,255, 255,0,0,255, 255,0,0,255, 0,0,0,255]);
  const height = new THREE.DataTexture(pixels,2,2);
  height.needsUpdate = true;
  const offset = uniform(0).onObjectUpdate(({ object }) => object!.userData.offset as number);
  const input = new THREE.PlaneGeometry(1.2,1.7,7,17);
  const heightMaterial = new THREE.MeshBasicNodeMaterial({map:tint});
  const amplitude = uniform(0.13);
  heightMaterial.positionNode = positionGeometry.add(vec3(
    texture(height,uv()).r.mul(amplitude).add(offset),vertexIndex.mod(2).toFloat().mul(0.05),0));
  pair[0].userData.offset = -0.4;
  pair[1].userData.offset = 0.3;
  const heights = createHybridPass(renderer,{reflectionSamples:4,diagnostics:true,denoiser:"off",aoSamples:0});
  floor.material.roughness = 0.055;
  floor.material.metalness = 1;
  bind(input,heightMaterial);
  async function heightShot(name: string, changes: number) {
    await next();
    heights.render(scene,camera);
    const stats = heights.stats;
    check(stats.active && !stats.skippedMeshes && stats.deformedVertices === input.attributes.position.count * changes,
      name+" "+JSON.stringify([stats,heights.diagnostics]));
    __native.sys.shot(__THREERT_SHOT_DIR__+"/deform-height"+name+".png");
  }
  await heightShot("-before",2);
  await heightShot("-static",0);
  pair[0].userData.offset = 0.2;
  await heightShot("-offset",1);
  pixels[0] = 255;
  height.needsUpdate = true;
  await heightShot("",2);
  function bakeHeight(lean = 0) {
    for (const o of pair) {
      const g = input.clone();
      const pos = g.attributes.position;
      const u = g.attributes.uv;
      for(let i=0;i<pos.count;i++) {
        const texel = (u.getX(i) > 0.5 ? 1 : 0) + (u.getY(i) > 0.5 ? 2 : 0);
        const dx = Math.fround(Math.fround(o.userData.offset)+Math.fround(amplitude.value*pixels[texel*4]/255));
        pos.setXYZ(i,pos.getX(i)+dx,pos.getY(i)+i%2*Math.fround(0.05),lean*u.getX(i));
      }
      o.geometry = g;
      o.material = fixed;
    }
  }
  bakeHeight();
  await heightShot("-baked",0);
  // An integer texel read uses no sampler. Let the automatic bind group
  // layout prove that an unused sampler is never supplied.
  const texels = new THREE.MeshBasicNodeMaterial({map:tint});
  const dims = textureSize(texture(height)) as unknown as THREE.Node<"uvec2">;
  const ij = ivec2(uv().mul(vec2(dims)).min(vec2(dims).sub(1)));
  texels.positionNode = positionGeometry.add(vec3(
    textureLoad(height,ij).r.mul(amplitude).add(offset),vertexIndex.mod(2).toFloat().mul(0.05),0));
  bind(input,texels);
  await heightShot("-texel",2);
  await heightShot("-texel-steady",0);
  // Deliberate coplanar overlap. Either primitive may win a hardware
  // intersection tie where the front and back folds share the same plane.
  amplitude.value = 0.44;
  bind(input,heightMaterial);
  await heightShot("-fold",2);
  bakeHeight();
  await heightShot("-fold-baked",0);
  // Apart by a millimetre at most, so that the one or the other is in front.
  bakeHeight(0.001);
  await heightShot("-fold-left",0);
  bakeHeight(-0.001);
  await heightShot("-fold-right",0);
  const relief = new THREE.MeshStandardMaterial({color:0x44ccee,emissive:0x267b8e,roughness:0.75,
    displacementMap:height,displacementScale:0,displacementBias:-0.0625});
  const solid = new THREE.MeshStandardMaterial({color:relief.color,emissive:relief.emissive,roughness:0.75});
  bind(input,relief);
  await heightShot("-flat",1);
  relief.displacementScale = 0.5;
  await heightShot("-relief",1);
  check(heights.diagnostics?.draws.some(d => d.compiled.includes("displacementMap")), "height map not reported");
  const physical = input.clone(), st = physical.attributes.uv;
  for (let i=0;i<st.count;i++) {
    const texel = (st.getX(i)>0.5 ? 1 : 0) + (st.getY(i)>0.5 ? 2 : 0);
    physical.attributes.position.setZ(i,pixels[texel*4]/255 * relief.displacementScale + relief.displacementBias);
  }
  bind(physical,solid);
  await heightShot("-relief-baked",0);
  heights.dispose();
  floor.visible = false;
  const surface = new THREE.MeshStandardNodeMaterial({color:0xeee5ff,roughness:0.65});
  surface.positionNode = positionGeometry.add(vec3(0,0,0.42));
  const receiver = new THREE.Mesh<THREE.BufferGeometry,THREE.Material>(new THREE.PlaneGeometry(30,30),surface);
  receiver.rotation.x = -Math.PI/2;
  receiver.receiveShadow = true;
  scene.add(receiver);
  const visibility = createHybridPass(renderer,{aoSamples:0,denoiser:"off",lightRadius:0});
  for (const label of ["receiver","receiver-baked"]) {
    await next();
    visibility.render(scene,camera);
    check(visibility.stats.active && visibility.stats.instances === pair.length, "receiver entered BLAS");
    __native.sys.shot(__THREERT_SHOT_DIR__+"/deform-"+label+".png");
    receiver.material = new THREE.MeshStandardMaterial({color:surface.color,roughness:surface.roughness});
    receiver.geometry = new THREE.PlaneGeometry(30,30).translate(0,0,0.42);
  }
  visibility.dispose();
  scene.remove(receiver);
  floor.visible = true;
  const pass = createHybridPass(renderer, { diagnostics: true, reflectionSamples: 1, denoiser:"off", lightRadius:0 });
  live.positionNode = positionGeometry.add(attribute("bias","vec3"));
  live.needsUpdate = true;
  source.setAttribute("bias",new THREE.BufferAttribute(new Float32Array(source.attributes.position.count*3),3));
  const bias = source.getAttribute("bias");
  for (let i=0;i<bias.count;i++) bias.setXYZ(i,0.375,0.0625,0);
  bind(source,live);
  await next();
  pass.render(scene,camera);
  check(pass.stats.active && !pass.stats.skippedMeshes && pass.stats.deformedVertices === bias.count,
    "custom attribute " + JSON.stringify(pass.diagnostics));
  __native.sys.shot(__THREERT_SHOT_DIR__+"/deform-extra.png");
  bind(source.clone().translate(0.375,0.0625,0),fixed);
  await next();
  pass.resetHistory();
  pass.render(scene,camera);
  __native.sys.shot(__THREERT_SHOT_DIR__+"/deform-extra-baked.png");
  // Reusing the very same material on geometry missing this input must
  // invalidate the hit layout without losing the diagnostic for the slot.
  source.deleteAttribute("bias");
  bind(source,live);
  await next();
  pass.render(scene,camera);
  check(pass.stats.active && pass.stats.skippedMeshes === pair.length &&
    pass.diagnostics?.draws.some(d => d.issues.some(i => i.needs?.some(v => v.includes("bias")))),
    "attribute fallback " + JSON.stringify(pass.diagnostics));
  pass.dispose();

  // Share one material across different vertex strides and high-water
  // capacities. Bundle replay must retain the correct binding per draw.
  scene.remove(...pair);
  const bundle = new THREE.BundleGroup();
  scene.add(bundle);
  const direction = uniform(-1);
  const shifted = new THREE.MeshBasicNodeMaterial({ color: 0x59d2ff });
  shifted.positionNode = positionLocal.add(attribute("shift", "vec3").mul(direction));
  const plain = new THREE.MeshBasicMaterial({ color: shifted.color });
  const batches = [2, 4].map((count, i) => {
    const g = new THREE.PlaneGeometry(0.5, 1, i + 1, i + 1);
    const shift = new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 3), 3);
    const dy = i ? 0.25 : -0.25;
    for (let k = 0; k < shift.count; k++) shift.setXYZ(k, 0, dy, 0);
    g.setAttribute("shift", shift);
    const mesh = new THREE.InstancedMesh<THREE.BufferGeometry, THREE.Material>(g, shifted, count);
    for (let j = 0; j < count; j++)
      mesh.setMatrixAt(j, new THREE.Matrix4().makeTranslation((j + i * 2 - 2.5) * 0.75, 1, 0));
    mesh.castShadow = true;
    bundle.add(mesh);
    return { mesh, baked: g.clone().translate(0, dy, 0) };
  });
  const shared = createHybridPass(renderer, { reflectionSamples: 1, aoSamples: 0, lightRadius: 0, denoiser: "temporal" });
  const drawShared = async (name: string) => {
    await next();
    shared.resetHistory();
    shared.render(scene, camera);
    check(shared.stats.active && !shared.stats.skippedMeshes, "shared vertex reader " + name);
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/deform-" + name + ".png");
  };
  const full = batches[1].mesh.count;
  batches[1].mesh.count = 2;
  await drawShared("shared-initial");
  batches[1].mesh.count = full;
  bundle.needsUpdate = true;
  await drawShared("shared-full");
  batches[1].mesh.count = 3;
  batches[1].mesh.renderOrder = -1;
  bundle.needsUpdate = true;
  await drawShared("shared-prefix");
  check(shared.stats.deformedVertices === 3 * batches[1].baked.attributes.position.count, "unchanged batch dispatched");
  // Releasing a hidden group's buffers must invalidate the recording
  // even though the application has not changed the bundle's contents.
  bundle.visible = false;
  await drawShared("shared-hidden");
  bundle.visible = true;
  await drawShared("shared-replay");
  const version = bundle.version;
  direction.value = 1;
  await drawShared("shared");
  check(bundle.version === version, "uniform animation re-recorded a bundle");
  check(shared.stats.deformationUploadBytes > 0, "shared vertex uniforms did not update");
  for (const { mesh, baked } of batches) {
    mesh.geometry = baked;
    mesh.material = plain;
  }
  bundle.needsUpdate = true;
  await drawShared("shared-baked");
  shared.dispose();
  await next();
  console.log("deformation checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
