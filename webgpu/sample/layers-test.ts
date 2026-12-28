// Analytic references use linear colors. The camera renders the ordinary
// transparent objects, and a mirror independently sees them along a ray.
import * as T from "three/webgpu";
import { uniform, vec3 } from "three/tsl";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

async function main() {
  const renderer = new T.WebGPURenderer({canvas: __threertGpuCanvas, antialias: false});
  renderer.setSize(innerWidth,innerHeight,false);
  await renderer.init();
  const scene = new T.Scene();
  scene.background = new T.Color(0x131122);
  const camera = new T.PerspectiveCamera(48,innerWidth/innerHeight,0.1,40);
  camera.position.set(0,2.35,6);
  camera.lookAt(0,0.36,0);
  const floor = new T.Mesh(new T.PlaneGeometry(30,30),
    new T.MeshStandardMaterial({metalness:1,color:0xffffff,roughness:0.055}));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = floor.castShadow = true;
  scene.add(floor);
  const sheet = (z: number, m: T.Material) => {
    const mesh = new T.Mesh(new T.PlaneGeometry(3.2,2.1),m);
    mesh.position.set(0,1.15,z);
    scene.add(mesh);
    return mesh;
  };
  const paint = new T.MeshBasicMaterial({color:0x0000ff});
  const back = sheet(-0.6,paint);
  const pane = (z: number,color: number) => sheet(z,new T.MeshBasicMaterial({
    color,transparent:true,depthWrite:false,opacity:0.5,
  }));
  const green = pane(-0.2,0x00ff00);
  const red = pane(0.2,0xff0000);
  const shade = red.material as T.MeshBasicMaterial;
  const mirrors = createHybridPass(renderer, {denoiser:"off",aoSamples:0,reflectionSamples:4,diagnostics:true});
  async function draw(pass: typeof mirrors, name: string, layers: number) {
    await next();
    pass.render(scene,camera);
    const s = pass.stats;
    check(s.active && !s.skippedTextures && s.transparentGroups === layers,
      name + " " + JSON.stringify([s,pass.diagnostics]));
    console.log("layers", name, layers, s.coloredShadows, s.blasBuilds, s.skippedMeshes);
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/layer-" + name + ".png");
  }
  await draw(mirrors,"red",2);
  scene.remove(red,green);
  scene.add(red,green);
  await draw(mirrors,"order",2);
  shade.opacity = 0;
  await draw(mirrors,"clear",2);
  check(!mirrors.stats.blasBuilds, "opacity rebuilt geometry");
  shade.opacity = 0.5;
  red.position.z = -0.4;
  await draw(mirrors,"green",2);
  red.position.z = 0.2;
  const a = uniform(0.5);
  const mat = new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false,opacity:0.1});
  mat.opacityNode = a;
  mat.colorNode = vec3(1,0,0);
  red.material = mat;
  await draw(mirrors,"node",2);
  a.value = 0;
  await draw(mirrors,"node-clear",2);
  red.material = shade;
  shade.blending = T.AdditiveBlending;
  red.userData.threeRTEffect = false;
  await draw(mirrors,"ignored",1);
  delete red.userData.threeRTEffect;
  await draw(mirrors,"add-unmarked",2);
  red.userData.threeRTEffect = true;
  await draw(mirrors,"add",2);
  red.userData.threeRTEffect = false;
  shade.blending = T.NormalBlending;
  const side = shade.side;
  shade.side = T.BackSide;
  await draw(mirrors,"backface",2);
  shade.side = side;
  const white1 = pane(-0.25,0xffffff);
  const white2 = pane(-0.3,0xffffff);
  const extra = pane(-0.35,0x000000);
  await draw(mirrors,"four",5);
  const invisible = [0.25,0.3,0.35,0.4,0.45].map(z=>pane(z,0xffffff));
  for (const o of invisible) o.material.opacity=0;
  await draw(mirrors,"empty",10);
  scene.remove(...invisible);
  scene.remove(white1,white2,extra);
  red.visible = green.visible = false;
  const spark = new T.Sprite(new T.SpriteMaterial({color:0xff0000,opacity:0.5,depthWrite:false}));
  spark.scale.set(3,2,1);
  spark.position.set(0,1.15,0);
  scene.add(spark);
  spark.userData.threeRTEffect = false;
  await draw(mirrors,"sprite-screen",0);
  delete spark.userData.threeRTEffect;
  await draw(mirrors,"sprite-unmarked",1);
  spark.userData.threeRTEffect = true;
  await draw(mirrors,"sprite",1);
  check(mirrors.stats.effectInstances === 1 && mirrors.diagnostics?.draws.some(d => d.objectId === spark.id &&
    d.role === "effect"), "sprite diagnostic");
  spark.userData.threeRTComposite = true;
  await draw(mirrors,"sprite-ui",0);
  scene.remove(spark);
  const sites = new T.BufferGeometry();
  sites.setAttribute("position",new T.Float32BufferAttribute([0,1.15,0, 0,1.15,0, 3,1,0],3));
  sites.setAttribute("color",new T.Float32BufferAttribute([1,0,0,0.5, 0,1,0,1, 1,1,1,1],4));
  sites.setIndex([1,0,2]);
  sites.setDrawRange(1,2);
  const clouds = new T.Points(sites,new T.PointsMaterial({vertexColors:true,transparent:true,depthWrite:false}));
  clouds.material.userData.threeRTEffect = { diameter: 2 };
  scene.add(clouds);
  await draw(mirrors,"points",1);
  check(Number(mirrors.stats.effectInstances) === 2,"point drawRange");
  clouds.position.x = 2.5;
  await draw(mirrors,"moved",1);
  check(!mirrors.stats.blasBuilds && mirrors.stats.tlasBuilt,"point transform");
  scene.remove(clouds);
  await draw(mirrors,"blue-ref",0);
  paint.color.setRGB(0.5,0,0.5);
  await draw(mirrors,"spark-ref",0);
  paint.color.setRGB(0.6875,0.4375,0.25);
  await draw(mirrors,"four-ref",0);
  paint.color.setRGB(0.5,0.25,0.25);
  await draw(mirrors,"red-ref",0);
  paint.color.setRGB(0.25,0.5,0.25);
  await draw(mirrors,"green-ref",0);
  paint.color.setRGB(0,0.5,0.5);
  await draw(mirrors,"clear-ref",0);
  paint.color.setRGB(0.5,0.5,0.5);
  await draw(mirrors,"add-ref",0);
  mirrors.dispose();

  // Compare the footprint under two thin sheets with exactly one of the
  // lights dimmed. The other light and the unlit panels must be unaffected.
  floor.material.metalness = 0;
  floor.material.roughness = 0.65;
  back.visible = false;
  const source = new T.DirectionalLight(0xffffff,1.8);
  source.position.set(0,4,-5);
  source.castShadow = true;
  const fill = new T.DirectionalLight(0x368aff,0.6);
  fill.position.set(0,3,4);
  fill.castShadow = true;
  scene.add(source,fill);
  red.castShadow = green.castShadow = true;
  const mask = new T.DataTexture(new Uint8Array([128,0,255,255]),1,1);
  mask.needsUpdate = true;
  shade.alphaMap = mask;
  shade.opacity = 1;
  shade.needsUpdate = true;
  const t = 128/255;
  async function shadow(name: string, options: HybridOptions, colored = true) {
    renderer.shadowMap.transmitted = colored;
    // Without color, as much of the luminance passes.
    const passes = (r: number, g: number, b: number) => colored ? source.color.setRGB(r,g,b) :
      source.color.setScalar(0.2126*r+0.7152*g+0.0722*b);
    const pass = createHybridPass(renderer,{ lightRadius:0,aoSamples:0,diagnostics:true,...options });
    red.visible = green.visible = true;
    await draw(pass,name,2);
    check(pass.stats.coloredShadows===colored,"per-light colored shadows");
    // Panes that cast no shadow, under as much less light. They stay in place for the floor, which may reflect them.
    const seen = options.reflectionSamples ? 1 : 0;
    red.castShadow = green.castShadow = false;
    passes((1-t)*0.25,(1-t)**2*0.5,(1-t)**2*0.25);
    await draw(pass,name+"-ref",2*seen);
    green.visible = false;
    passes(1-t,(1-t)**2,(1-t)**2);
    await draw(pass,name+"-one-ref",seen);
    red.castShadow = green.castShadow = true;
    source.color.setRGB(1,1,1);
    await draw(pass,name+"-one",1);
    red.visible = false;
    await draw(pass,name+"-open",0);
    pass.dispose();
  }
  await shadow("shadow",{denoiser:"off"});
  await shadow("half",{denoiser:"temporal",rayScale:0.5,reflectionSamples:2});
  await shadow("gray",{denoiser:"off"},false);
  await next();
  console.log("layer checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error),error.stack); __native.sys.exit(1); });
