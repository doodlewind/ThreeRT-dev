// Meshes that a `vertexNode` places look like meshes that have the same vertices from the CPU: in a mirror, in their shadows
// and to the camera, for a camera that moves and for one without a perspective.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
// (Half of these are not in the declarations of three.js, or not with the types they are used with here.)
const { Fn, cameraProjectionMatrix, cameraViewMatrix, cameraViewport, instanceIndex, instancedArray, modelViewMatrix, modelViewProjection,
  modelWorldMatrix, positionGeometry, positionLocal, rotate, uniform, varyingProperty, vec3, vec4 } = TSL as any;
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
const shot = (name: string) => __native.sys.shot(`${__THREERT_SHOT_DIR__}/vertex-node-${name}.png`);

const phase = uniform(0), pixels = 60, copies = 5;
type Material = T.MeshStandardNodeMaterial;
/** Where a vertex is in the world: from its place in the geometry, and in the world by the matrix of its object. */
type Place = (local: T.Vector3, world: T.Vector3, object: T.Object3D, camera: T.Camera, copy: number) => T.Vector3;
interface Way {
  geometry(): T.BufferGeometry;
  /** Sets the `vertexNode`, and returns what draws with it. */
  object?(geometry: T.BufferGeometry, material: Material): T.Mesh;
  node(material: Material): void;
  place: Place;
  color?(world: T.Vector3): T.Color;
}
const sheet = () => new T.PlaneGeometry(0.9, 0.9, 8, 8);
const ball = () => new T.SphereGeometry(0.42, 24, 16);
const inWorld = cameraProjectionMatrix.mul(cameraViewMatrix);
const swing = (x: number) => 0.12 * Math.sin(5 * x + phase.value);
const axis = (camera: T.Camera, k: number) => new T.Vector3().setFromMatrixColumn(camera.matrixWorld, k);
/** Half of the picture at a distance of one. */
const spread = (camera: T.Camera, at: T.Vector3) =>
  ((camera as T.PerspectiveCamera).isPerspectiveCamera ? -at.clone().applyMatrix4(camera.matrixWorldInverse).z : 1) / camera.projectionMatrix.elements[0]!;

const ways: Record<string, Way> = {
  "in the world": {
    geometry: sheet,
    node(m) {
      m.vertexNode = Fn(() => {
        const at = modelWorldMatrix.mul(vec4(positionLocal, 1)).xyz.toVar();
        at.z.addAssign(at.x.mul(5).add(phase).sin().mul(0.12));
        return inWorld.mul(at);
      })();
    },
    place: (_, at) => at.setZ(at.z + swing(at.x)),
  },
  "drawn in front": {
    geometry: ball,
    node(m) {
      m.vertexNode = Fn(() => {
        const at = modelViewProjection;
        at.z.mulAssign(0.9999);
        return at;
      })();
    },
    place: (_, at) => at,
  },
  "facing the camera": {
    geometry: sheet,
    node(m) { m.vertexNode = cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(0, 0, 0, 1)).add(vec4(positionGeometry.xy, 0, 0))); },
    place: ({ x, y }, _, object, camera) =>
      new T.Vector3().setFromMatrixPosition(object.matrixWorld).addScaledVector(axis(camera, 0), x).addScaledVector(axis(camera, 1), y),
  },
  "as wide as so many pixels": {
    geometry: sheet,
    node(m) {
      m.vertexNode = Fn(() => {
        const at = cameraProjectionMatrix.mul(modelViewMatrix).mul(vec4(0, positionGeometry.y, 0, 1)).toVar();
        at.x.addAssign(positionGeometry.x.mul(2 * pixels).div(cameraViewport.z).mul(at.w));
        return at;
      })();
    },
    place({ x, y }, _, object, camera) {
      const at = new T.Vector3(0, y, 0).applyMatrix4(object.matrixWorld);
      return at.addScaledVector(axis(camera, 0), ((2 * pixels * x) / innerWidth) * spread(camera, at));
    },
  },
  "copies": {
    geometry: () => new T.ConeGeometry(0.09, 0.35, 4),
    object: (geometry, material) => new T.InstancedMesh(geometry, material, copies),
    node(m) {
      const places = instancedArray(new Float32Array(Array.from({ length: copies }, (_, k) => [k * 0.22 - 0.44, 0.1 * (k % 2), 0]).flat()), "vec3");
      m.vertexNode = Fn(() => {
        const turned = rotate(positionLocal, vec3(0, 0, phase.add(instanceIndex.toFloat())));
        return cameraProjectionMatrix.mul(modelViewMatrix).mul(turned.add(places.element(instanceIndex)));
      })();
    },
    place: (local, _, object, __, k) => local.clone().applyEuler(new T.Euler(0, 0, phase.value + k))
      .add(new T.Vector3(k * 0.22 - 0.44, 0.1 * (k % 2), 0)).applyMatrix4(object.matrixWorld),
  },
  "after a positionNode": {
    geometry: sheet,
    node(m) {
      m.positionNode = positionLocal.add(vec3(0, 0, positionLocal.x.mul(5).add(phase).sin().mul(0.12)));
      m.vertexNode = cameraProjectionMatrix.mul(modelViewMatrix).mul(positionLocal.mul(vec3(1, 0.7, 1)));
    },
    place: ({ x, y }, _, object) => new T.Vector3(x, 0.7 * y, swing(x)).applyMatrix4(object.matrixWorld),
  },
  "mirrored": {
    geometry: () => new T.ConeGeometry(0.4, 0.8, 5),
    object(geometry, material) {
      const mesh = new T.Mesh(geometry, material);
      mesh.scale.x = -1;
      material.side = T.FrontSide;
      return mesh;
    },
    node(m) { m.vertexNode = inWorld.mul(modelWorldMatrix).mul(positionLocal); },
    place: (_, at) => at,
  },
  "with a colour for the fragments": {
    geometry: sheet,
    node(m) {
      const color = varyingProperty("vec3", "vertexNodeColor");
      m.vertexNode = Fn(() => {
        const at = modelWorldMatrix.mul(vec4(positionLocal, 1)).xyz.toVar();
        color.assign(at.mul(0.6));
        return inWorld.mul(at);
      })();
      m.colorNode = color.mul(vec3(0, 1, 0));
    },
    place: (_, at) => at,
    color: ({ y }) => new T.Color().setRGB(0, 0.6 * y, 0),
  },
};

/** The same vertices from the CPU, for a camera. */
function show(way: Way, object: T.Mesh, camera: T.Camera, drawn: T.Mesh) {
  const rest = object.geometry, p = rest.getAttribute("position"), n = rest.getAttribute("normal"), all = (object as T.InstancedMesh).isInstancedMesh ? copies : 1;
  const at = drawn.geometry.getAttribute("position"), normals = drawn.geometry.getAttribute("normal"), colors = drawn.geometry.getAttribute("color");
  const local = new T.Vector3(), turn = new T.Matrix3().getNormalMatrix(object.matrixWorld);
  for (let k = 0; k < p.count * all; k++) {
    local.fromBufferAttribute(p, k % p.count);
    const world = way.place(local, local.clone().applyMatrix4(object.matrixWorld), object, camera, Math.floor(k / p.count));
    at.setXYZ(k, world.x, world.y, world.z);
    local.fromBufferAttribute(n, k % p.count).applyMatrix3(turn).normalize();
    normals.setXYZ(k, local.x, local.y, local.z);
    const color = way.color?.(world);
    if (color) colors!.setXYZ(k, color.r, color.g, color.b);
  }
  at.needsUpdate = normals.needsUpdate = true;
  if (colors) colors.needsUpdate = true;
}

function onCPU(way: Way, object: T.Mesh, material: Material) {
  const { index, attributes: { position: { count } } } = object.geometry, all = (object as T.InstancedMesh).isInstancedMesh ? copies : 1;
  const geometry = new T.BufferGeometry(), corners: number[] = [];
  for (const name of ["position", "normal", ...(way.color ? ["color"] : [])]) geometry.setAttribute(name, new T.Float32BufferAttribute(new Float32Array(3 * count * all), 3));
  for (let copy = 0; copy < all; copy++) for (let k = 0; k < index!.count; k += 3) {
    const [a, b, c] = [0, 1, 2].map(i => index!.getX(k + i) + copy * count) as [number, number, number];
    corners.push(a, ...(object.scale.x < 0 ? [c, b] : [b, c]));
  }
  geometry.setIndex(corners);
  material.vertexColors = !!way.color;
  if (way.color) material.color.set(0xffffff);
  return new T.Mesh(geometry, material);
}

function room() {
  const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 3);
  scene.background = new T.Color(0x8fa8c0);
  const floor = new T.Mesh(new T.PlaneGeometry(16, 14), new T.MeshStandardMaterial({ color: 0xb8b8b8, roughness: 1 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  const mirror = new T.Mesh(new T.BoxGeometry(8, 3.4, 0.1), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 }));
  mirror.position.set(0, 1.8, -3.4);
  sun.position.set(3, 6, 4);
  sun.castShadow = true;
  scene.add(floor, mirror, sun, new T.AmbientLight(0xffffff, 0.4));
  return scene;
}

async function main() {
  // (An application asks for this limit, because a device can have no storage buffers in the vertex stage.)
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false, requiredLimits: { maxStorageBuffersInVertexStage: 1 } });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const lens = new T.PerspectiveCamera(42, innerWidth / innerHeight, 0.1, 50), high = 2.3;
  const flat = new T.OrthographicCamera((-high * innerWidth) / innerHeight, (high * innerWidth) / innerHeight, high, -high, 0.1, 50);
  const steps: [phase: number, camera: T.Camera, x: number][] = [[0, lens, 0], [1.7, lens, 1.2], [1.7, lens, 1.2], [3.1, flat, -1]];
  for (const kind of ["cpu", "gpu"]) {
    const scene = room(), objects: T.Mesh[] = [], drawn: T.Mesh[] = [], list = Object.values(ways);
    let count = 0;
    for (const [i, way] of list.entries()) {
      const material = new T.MeshStandardNodeMaterial({ color: new T.Color().setHSL(i / list.length, 0.6, 0.5), roughness: 0.4, side: T.DoubleSide });
      const geometry = way.geometry(), object = way.object?.(geometry, material) ?? new T.Mesh(geometry, material);
      object.position.set((i % 4) * 1.5 - 2.25, i < 4 ? 1.75 : 0.6, i < 4 ? -1.4 : 0.4);
      object.rotation.y = 0.5;
      object.updateMatrixWorld();
      count += geometry.getAttribute("position").count * (object instanceof T.InstancedMesh ? copies : 1);
      if (kind === "gpu") way.node(material);
      const shown = kind === "gpu" ? object : onCPU(way, object, material);
      shown.castShadow = shown.receiveShadow = true;
      shown.frustumCulled = false;
      objects.push(object);
      drawn.push(shown);
      scene.add(shown);
    }
    const pass = createHybridPass(renderer, { rayScale: 1, reflectionSamples: 1, diffuseSamples: 1, aoSamples: 4, denoiser: "off", diagnostics: true });
    for (const [step, [angle, camera, x]] of steps.entries()) {
      phase.value = angle;
      camera.position.set(x, 2.6, 5.6);
      camera.lookAt(0, 1, -1);
      camera.updateMatrixWorld();
      if (kind === "cpu") list.forEach((way, i) => show(way, objects[i]!, camera, drawn[i]!));
      await next();
      pass.render(scene, camera);
      const { stats, diagnostics } = pass;
      check(stats.active && !stats.skippedMeshes, `${kind} ${step}: ${stats.rasterReason} ${stats.skippedMeshes} ${JSON.stringify(diagnostics!.draws.flatMap(d => d.issues))}`);
      if (kind === "gpu") {
        for (const [i, name] of Object.keys(ways).entries()) {
          const row = diagnostics!.draws.find(d => d.objectId === drawn[i]!.id);
          const whole = row?.issues.every(({ needs }) => needs?.join().startsWith("varyingProperty is evaluated at the hit"));
          check(whole && row!.compiled.includes("vertexNode"), `${name}: ${row?.coverage} ${JSON.stringify(row?.issues)}`);
        }
        const expected = step === 2 ? 0 : count;
        check(stats.deformedVertices === expected, `step ${step} computed ${stats.deformedVertices} vertices, not ${expected}`);
      }
      shot(`${kind}-${step}`);
    }
    await next();
    pass.dispose();
    if (kind === "cpu") continue;
    // The vertices rest with the camera, although every picture has another jitter.
    const jittered = createHybridPass(renderer, { upscaler: "temporal" });
    for (let step = 0; step < 3; step++) {
      jittered.render(scene, lens);
      check(jittered.stats.deformedVertices === (step ? 0 : count), `jittered picture ${step} computed ${jittered.stats.deformedVertices} vertices`);
      await next();
    }
    jittered.dispose();
  }
  await next();
  console.log("vertex node checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
