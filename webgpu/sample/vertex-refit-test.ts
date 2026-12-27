// Identical rays and animation under the two build policies. The animated
// copies are behind the camera, so only a ray hit can put them in the image.
import * as T from "three/webgpu";
import { attribute, float, instanceIndex, positionLocal, select, uniform, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __THREERT_POLICY__: "build" | "update";
declare const __native: {
  sys: { shot(path: string): void; exit(code: number): void };
};
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const pass = createHybridPass(renderer, {
    reflectionSamples: 1, aoSamples: 0, rayScale: 1, denoiser: "off", reflectionMode: "hardware", lightRadius: 0,
  });
  const camera = new T.OrthographicCamera(-4.5, 4.5, 3, -3, 0.1, 18);
  camera.position.z = 2;
  const scene = new T.Scene();
  const mirror = new T.MeshStandardNodeMaterial({ roughness: 0.025, metalness: 1 });
  scene.add(new T.Mesh(new T.PlaneGeometry(10, 7), mirror));

  const shape = new T.PlaneGeometry(1.2, 3, 5, 12);
  const flex = new T.Float32BufferAttribute(shape.attributes.position.count, 1);
  for (let k = 0; k < flex.count; k++) flex.setX(k, shape.attributes.position.getY(k) * 0.45);
  const anchor = new T.InstancedBufferAttribute(new Float32Array([0, 0.2, 0.4]), 1);
  shape.setAttribute("flex", flex);
  shape.setAttribute("anchor", anchor);
  const phase = uniform(0);
  const material = new T.MeshStandardNodeMaterial({ color: 0, emissive: 0x54ddff, side: T.DoubleSide });
  const wave = attribute("flex", "float").add(attribute("anchor", "float")).add(float(instanceIndex)).add(phase);
  material.positionNode = positionLocal.add(vec3(wave.sin().mul(0.6), wave.cos().mul(0.2), 0));
  const copies = new T.InstancedMesh(shape, material, 3);
  for (let i = 0; i < 3; i++) copies.setMatrixAt(i, new T.Matrix4().makeTranslation((i - 1) * 2.6, 0, 4));
  scene.add(copies);

  const policy = __THREERT_POLICY__;
  async function draw(name: string, expect: "build" | "update" | "reuse", shot = false) {
    await next();
    pass.render(scene, camera);
    const s = pass.stats;
    const updates = expect === "update" && policy === "update" ? 1 : 0;
    const builds = expect === "reuse" ? 0 : (name === "first" ? 2 : 1) - updates;
    if (!s.active || s.skippedMeshes || s.blasRefits !== updates || s.blasRebuilds !== builds)
      throw Error(name + " " + JSON.stringify(s));
    if (shot) __native.sys.shot(__THREERT_SHOT_DIR__ + "/vertex-" + policy + "-" + name + ".png");
  }
  await pass.compileAsync(scene, camera);
  await draw("first", "build", true);
  phase.value = 2;
  await draw("moving", "update", true);
  await draw("still", "reuse");
  anchor.setX(1, -1);
  anchor.needsUpdate = true;
  await draw("anchor", "update");
  flex.setX(3, 0.2);
  flex.needsUpdate = true;
  await draw("attribute", "update");
  // Whatever the program makes of its inputs, the triangles stay the same.
  phase.value = 2 ** 31;
  await draw("far", "update");
  phase.value = 0.9;
  await draw("back", "update");
  const index = shape.index!;
  const first = index.getX(0);
  index.setX(0, index.getX(3));
  index.setX(3, first);
  index.needsUpdate = true;
  phase.value = 1.1;
  await draw("indices", "build");
  copies.count = 2;
  await draw("prefix", "build");
  phase.value = 1.5;
  await draw("short", "update", true);
  shape.setDrawRange(0, index.count / 2);
  await draw("range", "build");
  phase.value = 2.5;
  await draw("partial", "update", true);
  // Leave topology unchanged but separate the middle copy from its
  // neighbours. A mesh alone gets a fresh tree in place of every 16th update.
  copies.count = 3;
  shape.setDrawRange(0, index.count);
  await draw("restored", "build");
  for (let k = 0; k < 96; k++) {
    if (k === 24) {
      copies.setMatrixAt(1, new T.Matrix4().makeTranslation(0, 24, 4));
      copies.instanceMatrix.needsUpdate = true;
    }
    phase.value = 1 + k * 0.001;
    await next();
    pass.render(scene, camera);
    const s = pass.stats;
    if (!s.active || s.skippedMeshes || s.blasRefits + s.blasRebuilds !== 1)
      throw Error("missed pose " + k + " " + JSON.stringify(s));
    const turn = policy === "update" && k % 16 === 15 ? 1 : 0;
    if (s.blasQualityRebuilds !== turn || (policy === "update" && s.blasRebuilds !== turn))
      throw Error("unexpected build at " + k + " " + JSON.stringify(s));
  }
  __native.sys.shot(__THREERT_SHOT_DIR__ + "/vertex-" + policy + "-spread.png");
  // The root of a negative number is none. Vertices that a program sends
  // nowhere stay where they were, and others move on.
  const depth = attribute("flex", "float").sub(phase);
  const lifted = (height: T.Node<"float">) => positionLocal.add(vec3(0, height.sqrt(), 0));
  for (const [name, node, first] of [
    ["none", lifted(depth), "build"], // It reads other attributes than the wave, from buffers of its own.
    ["kept", select(depth.lessThan(0), positionLocal, lifted(depth.abs())), "update"],
  ] as const) {
    material.positionNode = node;
    material.needsUpdate = true;
    phase.value = -1;
    await draw(name + "-whole", first);
    phase.value = 0;
    await draw(name, "update", true);
    phase.value = 1;
    await draw(name + "-all", "update", true);
  }
  await next();
  pass.dispose();
  renderer.dispose();
  console.log("vertex refit checks passed", policy);
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
