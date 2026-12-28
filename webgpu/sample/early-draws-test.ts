// What a camera pass needs for an object is made before the object is in the picture: by the first frame of its scene,
// by the frames after it was added, or by a compile. Turning to it must not build a shader, and must not look different.
import * as T from "three/webgpu";
import { instanceIndex, positionLocal, uniform, uv, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code:number):void; shot(path:string):void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const shot = (name: string) => __native.sys.shot(__THREERT_SHOT_DIR__ + "/early-" + name + ".png");
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

const AWAY = 20;

function makeCamera() {
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40);
  camera.position.z = 5;
  return camera;
}

/** With a program that nothing else has. */
let programs = 0;
function own<M extends T.Material>(material: M) {
  const key = "own" + programs++;
  return Object.assign(material, { customProgramCacheKey: () => key });
}

/** One object for each way in which the passes of the camera draw. */
function kinds() {
  const plane = new T.PlaneGeometry(1.2, 1.2), box = new T.BoxGeometry(0.9, 0.9, 0.9);
  const placed = new T.MeshStandardNodeMaterial();
  placed.positionNode = positionLocal.add(vec3(uniform(0.1), instanceIndex.toFloat().mul(0.9), 0));
  placed.colorNode = vec3(0.7, uv().x, 0.1);
  const mask = new T.MeshStandardNodeMaterial({ side: T.DoubleSide });
  mask.maskNode = uv().x.greaterThan(uniform(0.4));
  const copies = new T.InstancedMesh(plane, placed, 2);
  copies.setMatrixAt(0, new T.Matrix4().makeTranslation(0, -0.5, 0));
  copies.setMatrixAt(1, new T.Matrix4().makeTranslation(0.2, -0.5, 0));
  copies.computeBoundingSphere();

  const skinned = box.clone(), corners = skinned.attributes.position.count;
  skinned.setAttribute("skinIndex", new T.Uint16BufferAttribute(new Uint16Array(4 * corners).map((_, i) => +!(i % 4) && +(skinned.attributes.position.getY(i >> 2) > 0)), 4));
  skinned.setAttribute("skinWeight", new T.Float32BufferAttribute(new Float32Array(4 * corners).map((_, i) => +!(i % 4)), 4));
  const rig = new T.SkinnedMesh(skinned, own(new T.MeshStandardMaterial({ color: 0x30c060 })));
  const bones = [new T.Bone(), new T.Bone()];
  rig.add(bones[0]);
  bones[0].add(bones[1]);
  rig.updateMatrixWorld();
  rig.bind(new T.Skeleton(bones));
  bones[1].position.x = 0.3;

  const morphed = box.clone(), moved = morphed.attributes.position.clone();
  for (let i = 0; i < moved.count; i++) moved.setX(i, moved.getX(i) * 1.5);
  morphed.morphAttributes.position = [moved];
  const morph = new T.Mesh(morphed, own(new T.MeshStandardMaterial({ color: 0x3060c0 })));
  morph.updateMorphTargets();
  morph.morphTargetInfluences![0] = 0.5;

  const parts = box.clone();
  const objects: T.Object3D[] = [
    new T.Mesh(box, own(new T.MeshPhysicalMaterial({ transmission: 0.9, roughness: 0.05, thickness: 0.2 }))),
    new T.Mesh(box, own(new T.MeshPhysicalMaterial({ color: 0xa01010, clearcoat: 1, clearcoatRoughness: 0.03 }))),
    new T.Mesh(parts, parts.groups.map((_, i) => own(new T.MeshStandardMaterial({ color: 0x202020 * (i + 1), metalness: i / 6 })))),
    new T.Mesh(plane, own(new T.MeshStandardMaterial({ color: 0x80c0ff, transparent: true, opacity: 0.5 }))),
    new T.Mesh(plane, mask), copies, rig, morph,
  ];
  objects.forEach((o, i) => o.position.set(AWAY - 2.4 + 1.6 * (i % 4), i < 4 ? 0.9 : -0.9, 0.6));
  return objects;
}

async function main() {
  const renderer = new T.WebGPURenderer({canvas:__threertGpuCanvas,antialias:false});
  renderer.setSize(innerWidth,innerHeight,false);
  await renderer.init();
  const debug = renderer.debug as unknown as { onNodeBuilderCreated: ((b: unknown, o: { object: T.Object3D }) => void) | null };
  const wall = new T.PlaneGeometry(100, 6), known = new Set<T.Object3D>();
  let builds: T.Object3D[] = [];
  debug.onNodeBuilderCreated = (_, { object }) => {
    if (known.has(object) || (object as T.Mesh<T.BufferGeometry, T.Material>).material.name === "ThreeRT depth seed") builds.push(object);
  };

  for (const path of ["control", "frame", "late", "compile"]) {
    const scene = new T.Scene(), camera = makeCamera(), objects = kinds();
    const sun = new T.DirectionalLight(0xffffff, 2);
    sun.position.set(2, 3, 6);
    const back = new T.Mesh(wall, new T.MeshStandardMaterial({ color: 0x8090a0, roughness: 0.3 }));
    // Whoever is not visible stays out, and the game does not hear of what goes through ahead.
    const hidden = new T.Mesh(wall, own(new T.MeshBasicMaterial({ color: 0xff0000 })));
    hidden.visible = false;
    const quiet = new T.Mesh(new T.PlaneGeometry(), own(new T.MeshBasicMaterial()));
    quiet.position.x = 200;
    if (path !== "compile") quiet.onBeforeRender = () => { throw new Error("callback of an object outside the picture"); };
    // It would cover everything. Its bounds say that it is somewhere else, so that Three never draws it.
    const wrong = new T.Mesh(new T.PlaneGeometry(200, 6), own(new T.MeshBasicMaterial({ color: 0xff0000 })));
    wrong.geometry.boundingSphere = new T.Sphere(new T.Vector3(500, 0, 0), 1);
    wrong.position.z = 1;
    scene.add(sun, back, hidden, quiet, wrong);
    if (path !== "late") scene.add(...objects);
    known.clear();
    for (const object of [hidden, quiet, wrong, ...objects]) known.add(object);
    builds = [];
    if (path === "control") camera.position.x = AWAY;
    const pass = createHybridPass(renderer, { aoSamples: 1, denoiser: "off", reflectionSamples: 1 });
    const draw = async () => {
      await next();
      pass.resetHistory();
      pass.render(scene, camera);
      const s = pass.stats;
      check(s.active && !s.skippedMeshes && !renderer.getRenderObjectFunction(), path + " " + JSON.stringify(s));
      return s.earlyDraws;
    };
    const built = (what: string) => {
      const all = new Set(builds);
      check(objects.every(o => all.has(o)) && all.has(quiet) && all.has(wrong) && !all.has(hidden), `${path}: ${what} built only ${[...all].map(o => o.type)}`);
      builds = [];
    };
    if (path === "compile") {
      await pass.compileAsync(scene, camera);
      built("the compile");
      await draw();
    } else if (path === "late") {
      await draw();
      scene.add(...objects);
      // A slow one keeps the others waiting until frames of 2 ms have paid it off.
      for (let quietly = 0; quietly < 150;) quietly = await draw() ? 0 : quietly + 1;
      built("the frames after they were added");
    } else {
      check(await draw() > 0, path + ": nothing went ahead");
      built("the first frame");
    }
    check(!builds.length, path + ": built again in the first frame: " + builds.map(o => o.type + o.id));
    if (path === "frame") shot("before");
    camera.position.x = AWAY;
    for (let i = 0; i < 3; i++) await draw();
    check(!builds.length, path + ": built when it came into the picture: " + builds.map(o => o.type + o.id));
    shot(path);
    await next();
    pass.dispose();
  }
  debug.onNodeBuilderCreated = null;
  await mirrored(renderer);
  await next();
  console.log("early draws checks passed");
  __native.sys.exit(0);
}

/** The programs of two materials outside the picture that a mirror shows. */
async function mirrored(renderer: T.WebGPURenderer) {
  const scene = new T.Scene(), camera = makeCamera();
  camera.position.z = 2;
  const mirror = new T.Mesh(new T.PlaneGeometry(8,5),
    new T.MeshStandardMaterial({metalness:1,roughness:0.04,color:0xffffff}));
  const panel = new T.PlaneGeometry(2.4,3);
  function emitter(x:number, value:number) {
    const amount = uniform(value);
    // Its back is towards the mirror.
    const m = new T.MeshBasicNodeMaterial({side:T.DoubleSide});
    m.colorNode = vec3(0.2,0.5,1).mul(amount);
    const mesh = new T.Mesh(panel,m);
    mesh.position.set(x,0,4);
    return {amount,mesh};
  }
  const a = emitter(-1.4,0.35), b = emitter(1.4,0.92);
  scene.add(mirror,a.mesh,b.mesh);
  const pass = createHybridPass(renderer,{shadows:false,aoSamples:0,denoiser:"off",reflectionSamples:1});
  const draw = async (name:string) => {
    await next();
    pass.resetHistory();
    pass.render(scene,camera);
    const s=pass.stats;
    check(s.active && s.instances===3 && s.programmedMaterials===2 && s.materialPrograms===1 && !s.skippedMeshes &&
      !s.fallbackMaterials, name+" "+JSON.stringify(s));
    shot("mirror-"+name);
  };
  await draw("first");
  await draw("steady");
  check(!pass.stats.materialUploadBytes && !pass.stats.blasBuilds && !pass.stats.tlasBuilt,"steady upload");
  a.amount.value=0.76;
  await draw("edit");
  check(pass.stats.materialUploadBytes===4 && !pass.stats.blasBuilds && !pass.stats.tlasBuilt,"uniform update");
  scene.add(a.mesh);
  await draw("order");
  pass.dispose();
}
main().catch(error => { console.error(String(error),error.stack); __native.sys.exit(1); });
