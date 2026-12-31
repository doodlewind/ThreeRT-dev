// Copies of an instanced mesh outside the picture are not drawn, and the picture is the one with all of them: with a value
// of every copy, with copies that move, stand in for others or are stretched, and with programs that place them themselves.
import * as T from "three/webgpu";
import { attribute, hash, instanceIndex, positionLocal, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

const FRAMES = 28;
type Meadow = { scene: T.Scene; meshes: T.InstancedMesh[]; asked: T.InstancedMesh[]; move(frame: number): void };

/** Rows of copies all around the camera. `whole` draws them as three.js does. */
function meadow(whole: boolean): Meadow {
  const scene = new T.Scene(), meshes: T.InstancedMesh[] = [], place = new T.Matrix4(), turn = new T.Quaternion(), up = new T.Vector3(0, 1, 0);
  scene.background = new T.Color(0x8fa8c0);
  const ground = new T.Mesh(new T.PlaneGeometry(80, 80).rotateX(-Math.PI / 2), new T.MeshStandardMaterial({ color: 0x9a9a90 }));
  const sun = new T.DirectionalLight(0xffffff, 3);
  sun.position.set(6, 5, 2);
  sun.castShadow = ground.receiveShadow = true;
  scene.add(ground, sun, new T.AmbientLight(0xffffff, 0.6));
  const side = 24, count = side * side;
  const add = (geometry: T.BufferGeometry, material: T.Material, row: number, stretch = 1) => {
    const mesh = new T.InstancedMesh(geometry, material, count);
    for (let i = 0; i < count; i++) {
      const x = (i % side - side / 2) * 1.7 + row * 0.31, z = (Math.floor(i / side) - side / 2) * 1.7 + (row * 0.47) % 1.7;
      mesh.setMatrixAt(i, place.compose(new T.Vector3(x, 0.4, z), turn.setFromAxisAngle(up, i * 0.7 + row), new T.Vector3(0.3, 0.3 * stretch, 0.2)));
    }
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.frustumCulled = !whole;
    meshes.push(mesh);
    scene.add(mesh);
    return mesh;
  };
  const knot = new T.TorusKnotGeometry(0.7, 0.25, 48, 8), ball = new T.SphereGeometry(1, 16, 12), color = new T.Color();
  const plain = add(knot, new T.MeshStandardMaterial({ color: 0xd84040 }), 0);
  const tinted = add(ball, new T.MeshStandardMaterial(), 1, 3);
  for (let i = 0; i < count; i++) tinted.setColorAt(i, color.setHSL(i * 0.617 % 1, 0.8, 0.5));
  // Of its own geometry, without an index, and in a mesh that is turned and stretched itself.
  const own = ball.toNonIndexed(), tones = new Float32Array(3 * count);
  for (let i = 0; i < count; i++) color.setHSL(i * 0.37 % 1, 0.9, 0.5).toArray(tones, 3 * i);
  own.setAttribute("tone", new T.InstancedBufferAttribute(tones, 3));
  const toned = new T.MeshStandardNodeMaterial();
  toned.colorNode = attribute("tone", "vec3");
  const turned = add(own, toned, 2);
  turned.rotation.y = 0.6;
  turned.scale.set(1.2, 1.5, 0.9);
  // Cut out, from both sides.
  const holes = new T.DataTexture(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 255]), 2, 2);
  holes.needsUpdate = true;
  add(knot, new T.MeshStandardMaterial({ color: 0x40a050, map: holes, alphaTest: 0.5, side: T.DoubleSide }), 3);
  const moving = add(ball, new T.MeshStandardMaterial({ color: 0x3060d0 }), 4);
  moving.instanceMatrix.setUsage(T.DynamicDrawUsage);
  // See-through ones keep their order.
  add(ball, new T.MeshStandardMaterial({ color: 0xe0a030, transparent: true, opacity: 0.5 }), 5);
  // The G-buffer does not need the color, which asks for the number of the copy.
  const numbered = new T.MeshStandardNodeMaterial();
  numbered.colorNode = vec3(hash(instanceIndex), hash(instanceIndex.add(77)), 0.4);
  add(ball, numbered, 6);
  const asked = [...meshes];
  // These stand elsewhere than their matrices say.
  const placed = new T.MeshStandardNodeMaterial({ color: 0xa050c0 });
  placed.positionNode = positionLocal.add(vec3(4, 0.8, 0));
  add(ball, placed, 7);
  const home = plain.instanceMatrix.array.slice();
  return { scene, meshes, asked, move(frame) {
    for (let i = 0; i < count; i += 3) {
      moving.getMatrixAt(i, place);
      place.elements[13] = 0.6 + 0.3 * Math.sin(i + frame * 0.2);
      moving.setMatrixAt(i, place);
    }
    moving.instanceMatrix.needsUpdate = true;
    // Two change places at half time, and there are fewer later on.
    if (frame === FRAMES / 2) {
      const last = 16 * (count - 1);
      plain.instanceMatrix.array.set(home.subarray(last, last + 16), 0);
      plain.instanceMatrix.array.set(home.subarray(0, 16), last);
      plain.instanceMatrix.needsUpdate = true;
      tinted.count = count - side;
    }
    // Half of these grow and lose their color in two frames, and only their values are sent.
    if (frame === FRAMES / 2 || frame === FRAMES / 2 + 1) {
      const matrices = turned.instanceMatrix, tone = own.getAttribute("tone") as T.InstancedBufferAttribute;
      const quarter = count / 4, first = quarter * (frame - FRAMES / 2 + 1);
      for (let i = first; i < first + quarter; i++) {
        turned.getMatrixAt(i, place);
        turned.setMatrixAt(i, place.scale(new T.Vector3(1, 2, 1)));
        tone.setXYZ(i, 1, 1, 1);
      }
      for (const values of [matrices, tone]) {
        values.addUpdateRange(first * values.itemSize, quarter * values.itemSize);
        values.needsUpdate = true;
      }
    }
  } };
}

/** How many copies have a sphere in view, by three.js. It takes a stretched copy for a sphere around its longest axis, so
 * these are the least and the most that there can be. */
function inView({ asked }: Meadow, camera: T.PerspectiveCamera) {
  const frustum = new T.Frustum().setFromProjectionMatrix(new T.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    camera.coordinateSystem, camera.reversedDepth);
  const place = new T.Matrix4(), sphere = new T.Sphere(), axes = [0, 1, 2].map(() => new T.Vector3()), bounds = [0, 0];
  for (const mesh of asked) {
    const shell = new T.BufferGeometry().setAttribute("position", mesh.geometry.getAttribute("position"));
    shell.computeBoundingSphere();
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, place);
      place.premultiply(mesh.matrixWorld).extractBasis(axes[0], axes[1], axes[2]);
      const lengths = axes.map(axis => axis.length());
      [Math.min, Math.max].forEach((end, k) => {
        sphere.copy(shell.boundingSphere!).applyMatrix4(place).radius = shell.boundingSphere!.radius * end(...lengths);
        if (frustum.intersectsSphere(sphere)) bounds[k]++;
      });
    }
  }
  return bounds;
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const { device } = renderer.backend as unknown as { device: GPUDevice }, create = device.createBuffer;
  let draws!: GPUBuffer;
  device.createBuffer = function (d) {
    const buffer = create.call(this, d);
    if (d.label === "ThreeRT copies draws") draws = buffer;
    return buffer;
  };
  for (const name of ["whole", "view"]) {
    const field = meadow(name === "whole"), camera = new T.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 14);
    camera.position.set(0, 2.2, 3);
    const pass = createHybridPass(renderer, { denoiser: "temporal", shadowSamples: 1, aoSamples: 1 });
    for (let i = 0; i < FRAMES; i++) {
      await next();
      field.move(i);
      // Round to the side, and then it stands still.
      camera.lookAt(Math.sin(Math.min(i, 16) * 0.08) * 5, 0.6, 3 - Math.cos(Math.min(i, 16) * 0.08) * 5);
      pass.render(field.scene, camera);
    }
    const { active, askedCopies } = pass.stats, copies = field.asked.reduce((sum, mesh) => sum + mesh.count, 0);
    check(active && askedCopies === (name === "view" ? copies : 0), `${name} ${JSON.stringify({ active, askedCopies, copies })}`);
    if (name === "view") {
      const read = device.createBuffer({ size: draws.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(draws, 0, read, 0, draws.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      // The second of five words is how many copies a draw has.
      const drawn = new Uint32Array(read.getMappedRange()).reduce((sum, word, i) => i % 5 === 1 ? sum + word : sum, 0);
      read.destroy();
      const [least, most] = inView(field, camera);
      check(drawn >= least && drawn <= most && 3 * drawn < copies, `drawn ${drawn} of ${copies}, in view ${least} to ${most}`);
      console.log(`drawn ${drawn} of ${copies}, in view ${least} to ${most}`);
    }
    __native.sys.shot(`${__THREERT_SHOT_DIR__}/copies-${name}.png`);
    await next();
    await next();
    pass.dispose();
  }
  console.log("copies in view checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
