// Apertures use a real trimmed panel as the reference. For the shadow
// test the panel is entirely behind the camera, without any bounce binding.
import * as T from "three/webgpu";
import { attribute, Fn, uniform, uv, vec3, vec4 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code:number):void; shot(path:string):void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

async function main() {
  const renderer = new T.WebGPURenderer({canvas:__threertGpuCanvas,antialias:false});
  renderer.setSize(innerWidth,innerHeight,false);
  await renderer.init();
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-3.2,3.2,2,-2,0.1,40);
  camera.position.z = 2;
  const mirror = new T.Mesh(new T.PlaneGeometry(10,6),
    new T.MeshStandardMaterial({metalness:1,roughness:0.04,color:0xffffff}));
  mirror.receiveShadow = true;
  const area = new T.PlaneGeometry(5,3);
  area.setAttribute("gate",new T.Float32BufferAttribute([0,1,0,1],1));
  const gate = uniform(0.5);
  const cut = new T.MeshBasicNodeMaterial({side:T.DoubleSide,color:0xff1122});
  cut.maskNode = attribute("gate","float").greaterThan(gate);
  const blend = new T.MeshBasicNodeMaterial({side:T.DoubleSide});
  blend.opacityNode = uv().x;
  blend.alphaTestNode = gate;
  blend.colorNode = vec3(cut.color.r,cut.color.g,cut.color.b);
  const panel = new T.Mesh<T.BufferGeometry,T.Material>(area,cut);
  panel.position.z = 4;
  panel.castShadow = true;
  const clipped = new T.PlaneGeometry(2.5,3).translate(1.25,0,0);
  const plain = new T.MeshBasicMaterial({side:T.DoubleSide,color:cut.color});
  // The background has its own hit program, independent of the panel's cutout.
  const blue = new T.Color(0x078aff);
  const backing = new T.MeshBasicNodeMaterial({side:T.DoubleSide});
  backing.colorNode = vec3(blue.r, blue.g, blue.b);
  const behind = new T.Mesh(new T.PlaneGeometry(16,10),backing);
  behind.position.z = 5;
  scene.add(mirror,panel,behind);
  for (const mode of ["reflection","shadow","camera"]) {
    if (mode === "shadow") {
      mirror.material.metalness = 0;
      mirror.material.roughness = 1;
      scene.remove(behind);
      const sun = new T.DirectionalLight(0xffffff,2.2);
      sun.position.set(0,0,10); sun.castShadow = true;
      scene.add(sun);
    }
    if (mode === "camera") panel.position.z = 1;
    const pass = createHybridPass(renderer,{shadows:mode!=="reflection", reflectionSamples:mode==="reflection" ? 1 : 0,
      aoSamples:0,lightRadius:0,denoiser:"off",diagnostics:true});
    const draw = async (name: string, mat: T.Material, g: T.BufferGeometry = area) => {
      await next();
      panel.material = mat;
      panel.geometry = g;
      pass.resetHistory();
      pass.render(scene,camera);
      const s = pass.stats;
      check(s.active && !s.skippedMeshes && !s.partialMaterials && !s.fallbackMaterials,
        mode+" "+name+" "+JSON.stringify([s,pass.diagnostics]));
      __native.sys.shot(__THREERT_SHOT_DIR__+"/cut-"+mode+"-"+name+".png");
    };
    gate.value = 0.5;
    await draw("mask",cut);
    gate.value = 0.25;
    await draw("edited",cut);
    check(!pass.stats.tlasBuilt && !pass.stats.blasBuilds && pass.stats.materialUploadBytes===4,
      "dynamic threshold "+JSON.stringify(pass.stats));
    gate.value = 0.5;
    await draw("alpha",blend);
    await draw("baked",plain,clipped);
    const invert = new T.MeshBasicNodeMaterial({side:T.DoubleSide,color:cut.color});
    invert.maskNode = uv().x.lessThanEqual(0.5);
    invert.maskShadowNode = uv().x.greaterThan(0.5);
    await draw("inverse",invert);
    const shadow = new T.MeshBasicNodeMaterial({side:T.DoubleSide,color:cut.color});
    shadow.maskShadowNode = uv().x.greaterThan(0.5);
    await draw("only",shadow);
    await draw("whole",plain);
    const filter = new T.MeshBasicNodeMaterial({side:T.DoubleSide,color:cut.color});
    filter.castShadowNode = Fn(()=>{
      uv().x.lessThanEqual(0.5).discard();
      return vec4(1,0,0,1);
    })();
    renderer.shadowMap.transmitted = true;
    await draw("red",filter);
    if (mode === "shadow") check(pass.stats.coloredShadows,"missing shadow tint");
    // Three uses map.a * colorNode.a * castShadowNode.a for shadows.
    // The same colorNode replaces the map on camera and reflection hits.
    const map = new T.DataTexture(new Uint8Array([0,0,255,128]),1,1);
    map.needsUpdate = true;
    const ink = new T.MeshBasicNodeMaterial({side:T.DoubleSide,map});
    ink.colorNode = vec4(cut.color.r,cut.color.g,cut.color.b,0.5);
    ink.castShadowNode = vec4(1,0,0,0.8);
    await draw("ink",ink);
    const referenceInk = new T.MeshBasicNodeMaterial({side:T.DoubleSide,color:cut.color});
    referenceInk.castShadowNode = vec4(1,0,0,0.8*0.5*128/255);
    await draw("ink-reference",referenceInk);
    renderer.shadowMap.transmitted = false;
    await draw("stencil",filter);
    renderer.shadowMap.transmitted = true;
    if (mode !== "camera") {
      const dye = new T.MeshBasicNodeMaterial({side:T.DoubleSide,transparent:true,depthWrite:false});
      dye.colorNode = vec4(0.8,0.12,0.5,0.75);
      dye.opacityNode = uniform(0.6);
      await draw("sheet",dye);
      const reference = new T.MeshBasicMaterial({side:T.DoubleSide,transparent:true,
        depthWrite:false,color:new T.Color(0.8,0.12,0.5),opacity:0.45});
      await draw("sheet-baked",reference);
      if (mode === "shadow") check(pass.stats.coloredShadows,"missing translucent shadow");
    }
    renderer.shadowMap.transmitted = false;
    pass.dispose();
  }
  await next();
  console.log("node coverage checks passed");
  __native.sys.exit(0);
}
main().catch(error=>{console.error(String(error),error.stack);__native.sys.exit(1);});
