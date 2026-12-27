// Compare real ray hits with CPU-baked geometry and split instances.
// All source draws are behind the camera. The mirror is the only receiver.
import * as THREE from "three/webgpu";
import { attribute, bufferAttribute, float, instanceIndex, positionLocal, texture, userData, uv, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

async function main() {
  const renderer = new THREE.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth,innerHeight,false);
  await renderer.init();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(44,innerWidth/innerHeight,0.1,40);
  camera.position.z = 2;
  const mirror = new THREE.Mesh(new THREE.PlaneGeometry(6,4),
    new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0.035, color: 0xffffff }));
  const source = new THREE.Group(), baked = new THREE.Group();
  // The back of every source is towards the mirror.
  const side = THREE.DoubleSide;
  scene.add(mirror,source,baked);
  const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, denoiser: "off",
    reflectionSamples: 1, diagnostics: true });
  const render = async (name: string, reference = false) => {
    await next();
    baked.visible = reference;
    source.visible = !reference;
    pass.resetHistory();
    pass.render(scene,camera);
    const s = pass.stats;
    check(s.active && s.instances > 1 && !s.skippedMeshes && !s.skippedTextures &&
      !s.partialMaterials && !s.fallbackMaterials, name + " failed " + JSON.stringify([s,pass.diagnostics]));
    console.log("attributes",name,s.triangles,s.materialUploadBytes);
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/attribute-" + name + ".png");
  };
  const p = new THREE.PlaneGeometry(1.45,1.4);
  const ramp = new THREE.InterleavedBuffer(new Uint8Array([255,7,9,7, 128,7,9,7, 128,7,9,7, 255,7,9,7]),4);
  p.setAttribute("ramp",new THREE.InterleavedBufferAttribute(ramp,2,0,true));
  const hues = new THREE.InstancedBufferAttribute(new Float32Array([1,0.12,0.08,0.8,0.02,0.42,0.1,0.34,1,0.18,0.78,1]),3,false,1);
  p.setAttribute("hue",hues);
  const coat = new THREE.MeshBasicNodeMaterial({ side });
  coat.colorNode = attribute("hue","vec3").mul(attribute("ramp","vec2").x).mul(float(instanceIndex).mul(0.22).add(0.23));
  const copies = new THREE.InstancedMesh(p,coat,4);
  const x = (k: number) => (k-1.5)*1.7;
  const split = new THREE.Group();
  baked.add(split);
  const referenceCopies = () => {
    split.clear();
    for (let k=0;k<4;k++) {
      const g = new THREE.PlaneGeometry(1.45,1.4);
      const values: number[] = [];
      for (let i=0;i<4;i++) {
        const factor = ramp.array[4*i]/255*(0.23+k*0.22);
        const first = 3*k;
        values.push(...Array.from(hues.array.slice(first,first+3),v=>v*factor));
      }
      g.setAttribute("hue",new THREE.Float32BufferAttribute(values,3));
      const m = new THREE.MeshBasicNodeMaterial({ side });
      m.colorNode = attribute("hue","vec3");
      const mesh = new THREE.Mesh(g,m);
      mesh.position.set(x(k),0.93,4);
      split.add(mesh);
    }
  };
  for (let k=0;k<4;k++) copies.setMatrixAt(k,new THREE.Matrix4().makeTranslation(x(k),0.93,4));
  source.add(copies);
  const shape = new THREE.PlaneGeometry(1.4,1.3);
  const bend = new THREE.Float32BufferAttribute([0.15,0.25,-0.23,0.17],1);
  shape.setAttribute("height",bend);
  const pool = new THREE.MeshBasicNodeMaterial({ side });
  pool.positionNode = positionLocal.add(vec3(0,attribute("height","float"),0));
  pool.colorNode = (userData("tint","vec3") as unknown as THREE.Node<"vec3">).mul(bufferAttribute<"float">(bend,"float").add(0.7));
  for (let k=0;k<2;k++) {
    const o = new THREE.Mesh(shape,pool);
    o.userData.tint = k ? new THREE.Vector3(0.6,1,0.05) : new THREE.Vector3(0.04,1,0.72);
    o.position.set(x(k),-0.92,4);
    source.add(o);
    const g = shape.clone();
    const pos = g.getAttribute("position");
    for (let i=0;i<pos.count;i++) pos.setY(i,pos.getY(i)+bend.getX(i));
    const m = new THREE.MeshBasicNodeMaterial({ side });
    m.colorNode = vec3(o.userData.tint as THREE.Vector3).mul(attribute("height","float").add(0.7));
    const ref = new THREE.Mesh(g,m);
    ref.position.copy(o.position);
    baked.add(ref);
  }

  // Standard texture.channel, explicit TSL uv(2), and indexed group offset.
  const map = new THREE.DataTexture(new Uint8Array([247,25,140,255, 47,222,255,255]),2,1);
  map.needsUpdate = true;
  map.magFilter = map.minFilter = THREE.LinearFilter;
  map.channel = 2;
  const reference = map.clone();
  reference.channel = 0;
  for (let k=2;k<4;k++) {
    const g = new THREE.PlaneGeometry(1.45,1.4);
    g.setAttribute("uv2",new THREE.Float32BufferAttribute([1,0,0,0,1,1,0,1],2));
    g.clearGroups(); g.addGroup(0,3,0); g.addGroup(3,3,1);
    const m = new THREE.MeshBasicNodeMaterial({ side });
    m.colorNode = texture(map,uv(2)).rgb;
    const a = k === 2 ? new THREE.MeshBasicMaterial({map,side}) : m;
    const panel = new THREE.Mesh(g,[a,a]);
    panel.position.set(x(k),-0.92,4);
    source.add(panel);
    const b = g.clone();
    b.setAttribute("uv",g.getAttribute("uv2"));
    const ref = new THREE.Mesh(b,new THREE.MeshBasicMaterial({map:reference,side}));
    ref.position.copy(panel.position);
    baked.add(ref);
  }
  referenceCopies();
  await render("inputs");
  await render("steady");
  check(!pass.stats.materialUploadBytes && !pass.stats.tlasBuilt, "static inputs should remain resident");
  await render("baked",true);
  hues.setXYZ(0,0,0.82,0.9);
  hues.needsUpdate = true;
  referenceCopies();
  await render("edited");
  ramp.array[0] = 4;
  ramp.needsUpdate = true;
  referenceCopies();
  await render("dynamic");
  check(!pass.stats.blasBuilds && !pass.stats.tlasBuilt && pass.stats.materialUploadBytes > 0,
    "interpolant edit is shading only");
  await render("reference",true);
  pass.dispose();
  await next();
  console.log("attribute checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
