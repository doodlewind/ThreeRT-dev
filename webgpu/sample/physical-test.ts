// A mirror fills the frustum. Nothing behind the camera is rasterized.
// Standard values, separate texture channels and TSL must shade the same hits.
import * as THREE from "three/webgpu";
import { float, ivec2, normalMap, texture, textureLoad, textureSize, vec2, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

function tex(r: number, g: number, b: number, a: number) {
  const t = new THREE.DataTexture(new Uint8Array([r,g,b,a]),1,1);
  t.needsUpdate = true;
  return t;
}

async function main() {
  const renderer = new THREE.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(44,innerWidth/innerHeight,0.1,40);
  camera.position.z = 2;
  const mirror = new THREE.Mesh(new THREE.PlaneGeometry(6,4),
    new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0.035, color: 0xffffff }));
  const sun = new THREE.DirectionalLight(0xfff4ef,3);
  sun.position.set(-2,3,-5);
  const rim = new THREE.DirectionalLight(0x9fe6ff,4);
  rim.position.set(4,-2,1);
  sun.castShadow = rim.castShadow = true;
  scene.add(mirror,sun,rim,new THREE.HemisphereLight(0xc0d4ff,0x9588af,1.35));
  const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, denoiser: "off",
    reflectionSamples: 1, diagnostics: true });
  const channels = tex(187,51,247,120);
  const grain = tex(255,255,204,38);
  const geometry = new THREE.SphereGeometry(0.81,40,24);
  const balls = Array.from({length:8}, (_,i) => {
    const mesh = new THREE.Mesh<THREE.SphereGeometry,THREE.Material>(geometry);
    mesh.position.set((i%4-1.5)*1.8, i<4 ? 0.96 : -0.96, 4.15);
    scene.add(mesh);
    return mesh;
  });
  const bg = new THREE.Mesh(new THREE.PlaneGeometry(16,10),
    new THREE.MeshBasicMaterial({ color: 0x7acdff, side: THREE.DoubleSide }));
  bg.position.z = 6;
  scene.add(bg);
  const render = async (name: string) => {
    await next();
    pass.resetHistory();
    pass.render(scene,camera);
    const s = pass.stats;
    check(s.active && s.instances === 10 && !s.skippedMeshes && !s.skippedTextures &&
      !s.partialMaterials && !s.fallbackMaterials, name + " failed " + JSON.stringify([s,pass.diagnostics]));
    console.log("physical",name,s.triangles,s.materialUploadBytes);
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/physical-" + name + ".png");
  };
  for (const kind of ["constant","mapped","node","flat"]) {
    const uv = kind === "mapped", tsl = kind === "node";
    const [r,g,b,a] = [187,51,247,120].map(x=>x/255);
    balls.forEach((mesh,i) => {
      const m = new THREE.MeshPhysicalNodeMaterial();
      mesh.material = m;
      m.color.setHex([0x120b2b,0x344699,0xe08c5f,0x190918,0xb3b6c5,0xbd4838,0x000000,0xffffff][i]);
      m.roughness = 0.36;
      m.metalness = i===1 || i===2 ? 0.8 : 0;
      if (kind === "flat") return;
      switch (i) {
        case 0:
          if (tsl) { m.sheenNode = vec3(r,g,b); m.sheenRoughnessNode = float(a); }
          else {
            m.sheen = 1;
            m.sheenColor.setRGB(1,1,1);
            if (uv) { m.sheenColorMap = channels; m.sheenRoughnessMap = channels; }
            else { m.sheenColor.setRGB(r,g,b); m.sheenRoughness = a; }
          }
          break;
        case 1:
          if (tsl) { m.iridescenceNode = float(r); m.iridescenceIORNode = float(1.6); m.iridescenceThicknessNode = float(160); }
          else {
            m.iridescenceIOR = 1.6;
            m.iridescence = uv ? 1 : r;
            if (uv) { m.iridescenceMap = channels; m.iridescenceThicknessMap = channels; }
            else m.iridescenceThicknessMaximum = 160;
          }
          break;
        case 2:
          if (tsl) m.anisotropyNode = vec2(0,0.8);
          else {
            m.anisotropy = uv ? 1 : 0.8;
            m.anisotropyRotation = uv ? Math.PI/4 : Math.PI/2;
            if (uv) m.anisotropyMap = grain;
          }
          break;
        case 3:
          if (tsl) { m.specularColorNode = vec3(r,g,b); m.specularIntensityNode = float(a); m.iorNode = float(2.25); }
          else {
            m.ior = 2.25;
            if (uv) { m.specularColorMap = channels; m.specularIntensityMap = channels; }
            else { m.specularColor.setRGB(r,g,b); m.specularIntensity = a; }
          }
          break;
        case 4:
          if (tsl) { m.diffuseRoughnessNode = float(r); m.aoNode = float(r); }
          else { m.diffuseRoughness = uv ? 1 : r;
            if (uv) { m.diffuseRoughnessMap = channels; m.aoMap = channels; }
            else { m.aoNode = float(r); }
          }
          break;
        case 5:
          if (tsl) m.retroreflectivityNode = float(0.85);
          else m.retroreflectivity = 0.85;
          break;
        case 6:
          if (tsl) { m.clearcoatNode = float(r); m.clearcoatRoughnessNode = float(g); }
          else {
            m.clearcoat = uv ? 1 : r;
            m.clearcoatRoughness = uv ? 1 : g;
            if (uv) { m.clearcoatMap = channels; m.clearcoatRoughnessMap = channels; }
          }
          break;
        case 7:
          if (tsl) {
            m.transmissionNode = float(r); m.thicknessNode = float(g);
            m.attenuationDistanceNode = float(0.15); m.attenuationColorNode = vec3(1,0.24,0.06);
          } else {
            m.transmission = uv ? 1 : r;
            m.thickness = uv ? 1 : g;
            m.attenuationDistance = 0.15; m.attenuationColor.setRGB(1,0.24,0.06);
            if (uv) { m.transmissionMap = channels; m.thicknessMap = channels; }
          }
      }
    });
    await render(kind);
  }
  const normal = tex(147,202,249,255);
  for (const kind of ["detail","detail-node"]) {
    balls.forEach((mesh,i)=>{
      const m = new THREE.MeshPhysicalNodeMaterial();
      mesh.material = m;
      m.color.setRGB(0.06,0.18,0.29);
      m.roughness = 0.33;
      m.clearcoat = 0.65;
      m.clearcoatRoughness = 0.33;
      if (kind === "detail") {
        if (i%2) m.clearcoatNormalMap = normal;
        else m.normalMap = normal;
        m.emissive.setRGB(0.1,0.14,0.23);
        m.emissiveMap = channels;
      } else {
        if (i%2) m.clearcoatNormalNode = normalMap(texture(normal));
        else m.normalNode = normalMap(texture(normal));
        const p = ivec2(textureSize(texture(channels)) as unknown as THREE.Node<"uvec2">).sub(ivec2(1));
        m.emissiveNode = textureLoad(channels,p).rgb.mul(vec3(0.1,0.14,0.23));
      }
    });
    await render(kind);
  }
  // UV1 can be the only channel (UV0 might have been stripped on import). Then a normal map has no tangents and a bump map
  // no coordinates, so both do nothing, as in front of the camera.
  // Use representable half-floats so CPU packing precision is not the test.
  const st = geometry.getAttribute("uv");
  for (let v=0;v<st.count;v++) st.setXY(v,Math.round(st.getX(v)*512)/512,Math.round(st.getY(v)*512)/512);
  st.needsUpdate = true;
  const height = new THREE.DataTexture(new Uint8Array([
    0,0,0,255,255,0,0,255, 155,0,0,255,55,0,0,255,
  ]),2,2);
  height.needsUpdate = true;
  balls.forEach((mesh,i)=>{
    const m = new THREE.MeshPhysicalMaterial({color:0xd18773,roughness:0.35});
    mesh.material = m;
    if (i%3 === 0) { m.bumpMap = height; m.bumpScale = 0.46; }
    if (i%3 === 1) m.normalMap = normal;
    if (i%3 === 2) { m.clearcoat = 1; m.clearcoatNormalMap = normal; m.clearcoatRoughness = 0.32; }
  });
  await render("relief");
  normal.channel = height.channel = 1;
  geometry.setAttribute("uv1",st);
  geometry.deleteAttribute("uv");
  await render("relief-uv1");
  const flat = (on: boolean) => balls.forEach((mesh,i)=>{
    const m = mesh.material as THREE.MeshPhysicalMaterial;
    if (i%3 === 0) m.bumpMap = on ? null : height;
    if (i%3 === 1) m.normalMap = on ? null : normal;
    if (i%3 === 2) m.clearcoatNormalMap = on ? null : normal;
    m.needsUpdate = true;
  });
  flat(true);
  await render("relief-flat");
  flat(false);
  // The normal maps still read UV1. Their tangents come from UV0, which leads the same way, and so do the places in the bump map.
  const half = new THREE.Float32BufferAttribute(new Float32Array(2*st.count),2);
  for (let v=0;v<st.count;v++) half.setXY(v,st.getX(v)/2,st.getY(v)/2);
  geometry.setAttribute("uv",half);
  height.repeat.set(2,2);
  await render("relief-both");
  // colorNode overrides a nonwhite material color, then both tints apply.
  const tint = new THREE.MeshPhysicalNodeMaterial({color:0x2200bb, vertexColors:true, roughness:0.3});
  tint.colorNode = vec3(0.32,0.63,0.82);
  tint.clearcoatNode = float(0.12);
  const painted = geometry.clone();
  const colors = new THREE.Float32BufferAttribute(new Float32Array(st.count*3),3);
  for (let i=0;i<colors.count;i++) colors.setXYZ(i,1,168/255,92/255);
  painted.setAttribute("color",colors);
  const batch = new THREE.InstancedMesh(painted,tint,balls.length);
  balls.forEach((o,i)=>{
    const c = new THREE.Color().setHSL(i/balls.length,0.79,0.58);
    batch.setColorAt(i,c);
    batch.setMatrixAt(i,new THREE.Matrix4().makeTranslation(o.position));
    o.material = new THREE.MeshPhysicalMaterial({ roughness:0.3,clearcoat:0.12,
      color:c.multiply(new THREE.Color(0.32,0.63*168/255,0.82*92/255)) });
  });
  await render("baked-tint");
  for (const o of balls) o.visible=false;
  scene.add(batch);
  await render("instance-tint");
  pass.dispose();
  await next();
  console.log("physical checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
