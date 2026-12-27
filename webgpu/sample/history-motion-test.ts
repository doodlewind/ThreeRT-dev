// Reprojection based on the receiver alone cannot follow light through
// an animated translucent sheet. The sheet stays outside the camera.
import * as T from "three/webgpu";
import { step, uniform, uv, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: {sys:{shot(path:string):void;exit(code:number):void}};
const next=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));

async function main(){
  const r=new T.WebGPURenderer({canvas:__threertGpuCanvas,antialias:false});
  r.setSize(innerWidth,innerHeight,false);
  await r.init();
  const camera=new T.OrthographicCamera(-4,4,2.5,-2.5,.1,20);
  camera.position.z=2;
  const scene=new T.Scene();
  scene.background=new T.Color(0);
  const mirror=new T.Mesh(new T.PlaneGeometry(12,8),new T.MeshStandardMaterial({metalness:1,roughness:.025}));
  const tint=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false,color:0xff3300,side:T.DoubleSide});
  const offset=uniform(0);
  const pattern=step(.5,uv().x.mul(12).add(offset).fract());
  tint.colorNode=vec3(pattern,.03,pattern.oneMinus());
  tint.opacityNode=uv().y.mul(.6).add(.3);
  const sheet=new T.Mesh(new T.PlaneGeometry(8,6),tint);
  sheet.position.z=4;
  scene.add(sheet,mirror);
  for(const raySampling of ["sobol","adaptive"] as const) {
    const options={rayScale:1,shadows:false,aoSamples:0,reflectionMode:"hardware",raySampling} as const;
    const pass=createHybridPass(r,{...options,reflectionSamples:4,denoiser:"temporal"});
    const ref=createHybridPass(r,{...options,raySampling:"sobol",reflectionSamples:32,denoiser:"off"});
    const shot=(n:string)=>__native.sys.shot(__THREERT_SHOT_DIR__+"/motion-"+raySampling+"-"+n+".png");
    offset.value=0;
    for(let j=0;j<12;j++){
      await next();pass.render(scene,camera);
      if(!pass.stats.active) throw Error("missing hardware path");
      if(j===10)shot("steady");
      if(j===11)shot("still");
    }
    offset.value=.15;
    await next();pass.render(scene,camera);shot("edit");
    if(pass.stats.tlasBuilt || pass.stats.blasBuilds || pass.stats.materialPrograms!==1)
      throw Error("history test changed the scene "+JSON.stringify(pass.stats));
    for(let j=0;j<4;j++){await next();pass.render(scene,camera);}
    shot("late");
    await next();pass.resetHistory();pass.render(scene,camera);shot("cold");
    await next();ref.render(scene,camera);shot("reference");
    await next();
    pass.dispose();ref.dispose();
  }
  // A small emitter behind the camera subtends a fraction of the rough
  // lobe. Move a black sheet between it and the receiver while it stays on.
  scene.remove(sheet);
  mirror.material.roughness = 0.32;
  const lamp = new T.Mesh(new T.PlaneGeometry(0.055, 0.055),
    new T.MeshBasicMaterial({ color: new T.Color(5, 4, 3), side: T.DoubleSide }));
  lamp.position.z = 3.5;
  const blocker = new T.Mesh(new T.PlaneGeometry(32, 32),
    new T.MeshBasicMaterial({ color: 0, side: T.DoubleSide }));
  blocker.position.z = 2.8;
  blocker.visible = false;
  scene.add(lamp, blocker);
  const options = { shadows: false, aoSamples: 0, reflectionMode: "hardware", raySampling: "sobol" } as const;
  const low = createHybridPass(r, { ...options, rayScale: 0.5, reflectionSamples: 4, denoiser: "temporal" });
  const high = createHybridPass(r, { ...options, rayScale: 1, reflectionSamples: 64, denoiser: "spatial" });
  const capture = (name: string) => __native.sys.shot(__THREERT_SHOT_DIR__ + "/emitter-" + name + ".png");
  await next();
  high.render(scene, camera);
  capture("reference");
  for (let frame = 0; frame < 24; frame++) {
    await next();
    low.render(scene, camera);
  }
  capture("visible");
  blocker.visible = true;
  await next();
  low.render(scene, camera);
  capture("blocked");
  // A bank of lights behind a clear pane exceeds the uniform shortlist.
  // One lamp outside the view toggles. Its slot must not reset the rest.
  if (low.stats.reflectionEmitterBytes) {
    scene.remove(lamp);
    blocker.visible = false;
    blocker.position.z = 2.05;
    mirror.material.roughness = 0.19;
    const pane = new T.Mesh(new T.PlaneGeometry(10, 8),
      new T.MeshPhysicalMaterial({ transmission: 1, roughness: 0, ior: 1, side: T.DoubleSide }));
    pane.position.z = 2.15;
    const single = new T.Mesh(new T.PlaneGeometry(0.018, 0.018), lamp.material);
    single.position.z = 2.3;
    scene.add(single, pane);
    await next();
    high.render(scene, camera);
    capture("single");
    scene.remove(single);

    const positions: number[] = [];
    const vertices = single.geometry.toNonIndexed().getAttribute("position");
    const copies = new T.InstancedMesh(single.geometry, lamp.material, 32);
    const transform = new T.Matrix4();
    for (let row = 0; row < 4; row++) for (let column = 0; column < 8; column++) {
      const x = column - 3.5, y = (row - 1.5) * 1.18;
      copies.setMatrixAt(row * 8 + column, transform.makeTranslation(x, y, 2.3));
      for (let i = 0; i < vertices.count; i++)
        positions.push(x + vertices.getX(i), y + vertices.getY(i), 2.3);
    }
    const geometry = new T.BufferGeometry().setAttribute("position", new T.Float32BufferAttribute(positions, 3));
    single.position.x = 14;
    const merged = new T.Mesh(geometry, lamp.material);
    scene.add(merged, single);
    low.resetHistory();
    for (let frame = 0; frame < 32; frame++) {
      single.visible = frame % 2 === 0;
      await next();
      low.render(scene, camera);
      if (!low.stats.active || !low.stats.reflectionEmitterBytes) throw Error("lost emitter feedback");
      if (frame === 28 || frame === 31) capture("grid-" + frame);
    }
    blocker.visible = true;
    await next();
    low.render(scene, camera);
    capture("grid-blocked");
    // A reconstructed one-ray grid must retain both proposal strategies.
    // Test it on the same lights without the intermittent distractor.
    blocker.visible = false;
    scene.remove(single);
    // Hits that wait for their light have to report the lamps just as well.
    for (const [name, rayScale, materialBinning] of [["one-ray", 0.5, false], ["one-ray-queue", 0.5, true], ["one-ray-full", 1, false]] as const) {
      const one = createHybridPass(r, { ...options, rayScale, materialBinning, reflectionSamples: 1, denoiser: "temporal" });
      for (let frame = 0; frame < 32; frame++) {
        await next();
        one.render(scene, camera);
      }
      if (!one.stats.active || !one.stats.reflectionEmitterBytes) throw Error("lost single-ray feedback");
      if (one.stats.materialBinning !== materialBinning) throw Error("no queue: " + one.stats.materialBinningReason);
      capture(name);
      await next();
      one.dispose();
    }
    // Carry identical lights across a stationary reflector. The projected
    // motion is the same even though the two draws have different bounds.
    scene.remove(merged);
    for (const bank of [merged, copies]) {
      const label = bank === merged ? "merged" : "instanced";
      low.resetHistory();
      scene.add(bank);
      for (let frame = 0; frame < 36; frame++) {
        bank.position.x = 0.38 * Math.sin(Math.max(frame - 12, 0) / 6);
        await next();
        low.render(scene, camera);
        if (!low.stats.active) throw Error("lost instanced reflection");
        if (frame === 11 || frame === 25 || frame === 35) capture(label + "-" + frame);
      }
      scene.remove(bank);
    }
    console.log("emitter grid captured");
  }
  await next();
  low.dispose();
  high.dispose();
  r.dispose();console.log("reflection motion checks passed");
  __native.sys.exit(0);
}
main().catch(e=>{console.error(String(e),e.stack);__native.sys.exit(1)});
