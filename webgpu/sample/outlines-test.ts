// The outline around a mesh keeps no light from it. Outlines of every kind are found, and the picture is the one with all
// of them kept out of the rays by hand. A room and sheets with a color for each side have back faces too, and stay.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
// (The declarations of three.js have other types for some of these.)
const { normalLocal, positionLocal, sin, vec3 } = TSL as any;
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

const paint = (color: number, more: object = {}) => new T.MeshStandardNodeMaterial({ color, roughness: 0.5, ...more });
const ink = (positionNode?: unknown) => Object.assign(new T.MeshBasicNodeMaterial({ color: 0x101010, side: T.BackSide }), positionNode ? { positionNode } : {});
const wider = () => positionLocal.add(normalLocal.mul(0.03));

/** What stands in the room by its name: the mesh, and its outline or the other side of the sheet. */
const kinds: Record<string, () => [mesh: T.Object3D, back: T.Mesh]> = {
  "a larger copy"() {
    const g = new T.TorusKnotGeometry(0.28, 0.1, 96, 16), back = new T.Mesh(g, ink());
    back.scale.setScalar(1.06);
    return [new T.Mesh(g, paint(0xcc7744)), back];
  },
  "a positionNode"() {
    const g = new T.TorusKnotGeometry(0.28, 0.1, 96, 16);
    return [new T.Mesh(g, paint(0x44aa66)), new T.Mesh(g, ink(wider()))];
  },
  "a larger geometry, with light on it": () =>
    [new T.Mesh(new T.SphereGeometry(0.4, 32, 24), paint(0x5577dd)), new T.Mesh(new T.SphereGeometry(0.43, 32, 24), paint(0x202020, { side: T.BackSide }))],
  "a copy with smooth normals"() {
    const g = new T.BoxGeometry(0.6, 0.6, 0.6), smooth = g.clone().deleteAttribute("normal").deleteAttribute("uv");
    const merged = mergeVertices(smooth);
    merged.computeVertexNormals();
    return [new T.Mesh(g, paint(0xddaa33)), new T.Mesh(merged, ink(wider()))];
  },
  "a figure with bones"() {
    const g = new T.CylinderGeometry(0.2, 0.26, 0.9, 20, 8), { count } = g.getAttribute("position");
    const weights = new Float32Array(4 * count), bones = new Uint16Array(4 * count);
    for (let i = 0; i < count; i++) {
      weights[4 * i + 1] = Math.min(1, Math.max(0, g.getAttribute("position").getY(i) / 0.9 + 0.5));
      weights[4 * i] = 1 - weights[4 * i + 1]!;
      bones[4 * i + 1] = 1;
    }
    g.setAttribute("skinIndex", new T.BufferAttribute(bones, 4)).setAttribute("skinWeight", new T.BufferAttribute(weights, 4));
    const mesh = new T.SkinnedMesh(g, paint(0xaa55cc)), back = new T.SkinnedMesh(g, ink(wider())), root = new T.Bone(), tip = new T.Bone();
    root.add(tip);
    mesh.add(root);
    mesh.bind(new T.Skeleton([root, tip]));
    back.bind(mesh.skeleton, mesh.bindMatrix);
    tip.rotation.z = 0.5;
    return [mesh, back];
  },
  "copies"() {
    const g = new T.IcosahedronGeometry(0.17, 2), mesh = new T.InstancedMesh(g, paint(0x55bbbb), 3), back = new T.InstancedMesh(g, ink(), 3);
    for (let i = 0; i < 3; i++) {
      const at = new T.Matrix4().setPosition(0.36 * (i - 1), 0.2 * (i % 2), 0);
      mesh.setMatrixAt(i, at);
      back.setMatrixAt(i, at.multiply(new T.Matrix4().makeScale(1.1, 1.1, 1.1)));
    }
    return [mesh, back];
  },
};
const sheet = (): [T.Object3D, T.Mesh] => {
  const waves = () => positionLocal.add(vec3(0, 0, sin(positionLocal.x.mul(6)).mul(0.08))), g = new T.PlaneGeometry(0.8, 0.8, 12, 12);
  return [new T.Mesh(g, paint(0xdd3333, { positionNode: waves() })), new T.Mesh(g, paint(0x33dd33, { positionNode: waves(), side: T.BackSide }))];
};

function build(byHand: boolean) {
  const scene = new T.Scene(), outlines: T.Mesh[] = [], others: T.Mesh[] = [], figures: T.Object3D[] = [];
  const room = new T.Mesh(new T.BoxGeometry(6, 3.4, 5), paint(0xb8b8b8, { side: T.BackSide, roughness: 1 }));
  room.position.y = 1.7;
  room.receiveShadow = true;
  others.push(room);
  const mirror = new T.Mesh(new T.PlaneGeometry(4.6, 2.4), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }));
  mirror.position.set(0, 1.7, -2.45);
  const lamp = new T.PointLight(0xffffff, 14);
  lamp.position.set(1, 3, 1.5);
  lamp.castShadow = true;
  scene.add(room, mirror, lamp, new T.HemisphereLight(0xffffff, 0x888888, 1.2));
  for (const [i, make] of [...Object.values(kinds), sheet].entries()) {
    const [mesh, back] = make(), place = new T.Group();
    place.position.set((i % 4) * 1.15 - 1.75 + (i > 3 ? 0.5 : 0), i < 4 ? 1.9 : 0.7, i < 4 ? -0.9 : 0.4);
    place.rotation.y = make === sheet ? 2.4 : 0.4;
    mesh.castShadow = mesh.receiveShadow = true;
    // Whichever comes first.
    place.add(...(i % 2 ? [back, mesh] : [mesh, back]));
    scene.add(place);
    if (make === sheet) others.push(back);
    else {
      outlines.push(back);
      figures.push(mesh);
      if (byHand) back.userData.threeRTTraced = false;
    }
  }
  return { scene, outlines, others, figures };
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 50);
  camera.position.set(0, 1.7, 2.45);
  camera.lookAt(0, 1.4, -1);
  let expected = 0;
  for (const kind of ["by-hand", "found"]) {
    const { scene, outlines, others, figures } = build(kind === "by-hand");
    const pass = createHybridPass(renderer, { rayScale: 1, reflectionSamples: 1, diffuseSamples: 1, aoSamples: 4, denoiser: "off" });
    // The second frame has the draws that the first one kept.
    for (let i = 0; i < 2; i++) {
      await next();
      pass.render(scene, camera);
      const { active, instances, rasterReason } = pass.stats;
      expected ||= instances;
      check(active && instances === expected, `${kind} ${i}: ${rasterReason} ${instances} instances, not ${expected}`);
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/outlines-${kind}-${i}.png`);
    }
    if (kind === "found") {
      const instances = () => { pass.render(scene, camera); return pass.stats.instances; };
      // Without the mesh it is no outline. An application can have it in the rays, too.
      figures[0]!.visible = false;
      await next();
      check(instances() === expected, "the back faces are not in the rays without the mesh");
      figures[0]!.visible = true;
      outlines[0]!.userData.threeRTTraced = true;
      await next();
      check(instances() === expected + 1, "an application cannot keep an outline in the rays");
      delete outlines[0]!.userData.threeRTTraced;
      await next();
      check(instances() === expected, "the outline stays in the rays");
      const report = createHybridPass(renderer, { diagnostics: true });
      await next();
      report.render(scene, camera);
      const reasons = (o: T.Object3D) => report.diagnostics!.draws.filter(d => d.objectId === o.id).flatMap(d => d.issues.map(i => i.reason));
      for (const [i, name] of Object.keys(kinds).entries()) check(reasons(outlines[i]!).includes("outline"), `${name} is not found`);
      for (const o of others) check(!reasons(o).includes("outline"), "a room or a sheet is taken for an outline");
      report.dispose();
    }
    await next();
    pass.dispose();
  }
  console.log("outline checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
