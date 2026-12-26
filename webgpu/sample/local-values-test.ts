// Values of the object's own space, and reads of a texture with an offset, a bias or gradients. Each mesh looks like one
// whose material has the same from attributes, constants and plain reads, to the camera and in a mirror.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
const { attribute, float, ivec2, ivec3, modelScale, modelWorldMatrixInverse, normalLocal, positionGeometry, positionLocal,
  positionWorld, texture, texture3D, uv, varying, vec2, vec3, vec4 } = TSL as any;
type Node = any;
type Slots = Record<string, Node>;

/** What a surface knows of its object: of the geometry, after the vertex stage, and of the object's matrix. */
type Values = Record<"rest" | "normal" | "place" | "placeNormal" | "back" | "scale", Node>;
const written = (): Values => ({
  rest: positionGeometry, normal: normalLocal, place: positionLocal, placeNormal: varying(normalLocal),
  back: modelWorldMatrixInverse.mul(vec4(positionWorld, 1)).xyz, scale: modelScale,
});
const own = () => ({ rest: attribute("rest", "vec3"), normal: attribute("restNormal", "vec3") });
const direct = (place: Node, placeNormal: Node): Values => ({ ...own(), place, placeNormal, back: place, scale: vec3(...size) });
const show = (v: Values): Slots => ({
  colorNode: v.rest.mul(0.4).add(v.normal.yzx.mul(0.12)).add(v.place.zxy.mul(0.4)).add(v.placeNormal.mul(0.12)).add(v.back.yzx.mul(0.3)).add(v.scale.mul(0.2)).add(0.25),
});

const size = [1.1, 0.9, 1] as const, turn = 0.6, weight = 0.7;
const matrices = [-0.24, 0.24].map((x, i) => new T.Matrix4().compose(
  new T.Vector3(x, x / 3, 0), new T.Quaternion().setFromEuler(new T.Euler(0.4 * i, 0.3, i)), new T.Vector3(0.4, 0.4 + 0.3 * i, 0.5)));

/** An open tube, which shows its back too. What the names of three.js mean is there a second time, by other names. */
function tube(pose?: (p: T.Vector3) => T.Vector3, turned = 0) {
  const g = new T.CylinderGeometry(0.3, 0.42, 0.6, 20, 4, true).rotateX(0.7);
  const [p, n] = ["position", "normal"].map(name => g.getAttribute(name).clone());
  const list = (a: typeof p, f: (v: T.Vector3) => T.Vector3) =>
    new T.Float32BufferAttribute(Array.from({ length: a.count }, (_, i) => f(new T.Vector3().fromBufferAttribute(a, i)).toArray()).flat(), 3);
  g.setAttribute("rest", p).setAttribute("restNormal", n);
  if (pose) g.setAttribute("posed", list(p, pose)).setAttribute("posedNormal", list(n, v => v.applyAxisAngle(T.Object3D.DEFAULT_UP, turned)));
  return g;
}
const posed = () => direct(attribute("posed", "vec3"), attribute("posedNormal", "vec3"));
function skinned(m: T.Material) {
  const g = tube(p => p.applyAxisAngle(T.Object3D.DEFAULT_UP, turn), turn), count = g.getAttribute("position").count;
  g.setAttribute("skinIndex", new T.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
  g.setAttribute("skinWeight", new T.Float32BufferAttribute(Array.from({ length: count * 4 }, (_, i) => Number(i % 4 === 0)), 4));
  const mesh = new T.SkinnedMesh(g, m), bone = new T.Bone();
  mesh.add(bone);
  mesh.bind(new T.Skeleton([bone]));
  bone.rotation.y = turn;
  return mesh;
}
function morphed(m: T.Material) {
  const grow = (p: T.Vector3) => new T.Vector3(p.x * p.y, 0.1, p.x * 0.5), g = tube(p => p.addScaledVector(grow(p), weight)), rest = g.getAttribute("rest");
  g.morphAttributes.position = [new T.Float32BufferAttribute(Array.from({ length: rest.count }, (_, i) => grow(new T.Vector3().fromBufferAttribute(rest, i)).toArray()).flat(), 3)];
  g.morphTargetsRelative = true;
  const mesh = new T.Mesh(g, m);
  mesh.morphTargetInfluences![0] = weight;
  return mesh;
}
function instanced(m: T.Material) {
  const g = tube(), mesh = new T.InstancedMesh(g, m, matrices.length);
  matrices.forEach((matrix, i) => mesh.setMatrixAt(i, matrix));
  // The columns of the matrices, and of those that take a normal along.
  for (const [name, list] of [["at", matrices], ["turn", matrices.map(matrix => matrix.clone().invert().transpose())]] as const) {
    for (let c = 0; c < 4; c++) {
      const column = list.flatMap(({ elements: e }) => e.slice(4 * c, 4 * c + 3));
      g.setAttribute(name + c, new T.InstancedBufferAttribute(new Float32Array(column), 3));
    }
  }
  return mesh;
}
const by = (name: string, v: Node) => ["x", "y", "z"].map((axis, c) => attribute(name + c, "vec3").mul(v[axis])).reduce((a, b) => a.add(b));
const placed = () => by("at", own().rest).add(attribute("at3", "vec3")), placedNormal = () => varying(by("turn", own().normal).normalize());
const wave = (p: Node) => vec3(0, p.x.mul(8).sin().mul(0.08), 0);

const pixels = (n: number, depth: number, f: (x: number, y: number, z: number) => number[]) =>
  Uint8Array.from({ length: n * n * depth }, (_, i) => i).reduce((d, _, i) => (d.set([...f(i % n, Math.floor(i / n) % n, Math.floor(i / n / n)), 255], i * 4), d), new Uint8Array(n * n * depth * 4));
const linear = <M extends T.Texture>(map: M) => Object.assign(map, { magFilter: T.LinearFilter, minFilter: T.LinearFilter, needsUpdate: true });
const map = linear(new T.DataTexture(pixels(8, 1, (x, y) => [x * 36, y * 36, ((x + y) % 2) * 200]), 8, 8));
const field = linear(new T.Data3DTexture(pixels(4, 4, (x, y, z) => [x * 80, y * 80, z * 80]), 4, 4, 4));
/** Each level has its own colors: what is read says which level it was. */
const levels = linear(new T.DataTexture(null, 32, 32));
levels.mipmaps = [220, 40, 180, 90, 240, 10].map((v, i) => ({ data: pixels(32 >> i, 1, x => [v, 250 - v, (x % 2) * 150]), width: 32 >> i, height: 32 >> i }));
Object.assign(levels, { minFilter: T.LinearMipmapLinearFilter, wrapS: T.RepeatWrapping, wrapT: T.RepeatWrapping });
/** A card of 100 by 100 pixels. Repeated so often, the levels have 4 texels for each of them: that is level 2. */
const card = (m: T.Material) => new T.Mesh(new T.PlaneGeometry((100 * 6.4) / 641, (100 * 4) / 401, 6, 6), m), repeat = (100 * 4) / 32;
const lift = (v: Node) => positionLocal.mul(vec3(1, v.mul(0.6).add(0.4), 1));

/** What draws a material, its slots written with what is tested, and directly. */
const cells: [make: (m: T.Material) => T.Object3D, written: () => Slots, direct: () => Slots][] = [
  [m => new T.Mesh(tube(), m), () => show(written()), () => show(direct(own().rest, own().normal))],
  [skinned, () => show(written()), () => show(posed())],
  [morphed, () => show(written()), () => show(posed())],
  [instanced, () => show(written()), () => show(direct(placed(), placedNormal()))],
  [
    m => new T.Mesh(tube(), m),
    () => ({ ...show(written()), positionNode: positionLocal.add(wave(positionLocal)) }),
    () => ({ ...show(direct(own().rest.add(wave(own().rest)), own().normal)), positionNode: positionLocal.add(wave(positionLocal)) }),
  ],
  // Here the normal says how far a vertex goes, so it has to have a length of one.
  [
    instanced,
    () => ({ ...show({ ...written(), placeNormal: vec3(0) }), positionNode: positionLocal.add(normalLocal.mul(0.06)) }),
    () => {
      const normal = by("turn", own().normal).normalize().mul(0.06);
      return { ...show(direct(placed().add(varying(normal)), vec3(0))), positionNode: positionLocal.add(normal) };
    },
  ],
  [
    card,
    () => ({ colorNode: vec3(texture(map, uv()).offset(ivec2(2, 1)).x, texture(levels, uv()).level(1).offset(ivec2(3, 0)).z, texture3D(field, vec3(uv(), 0.4)).offset(ivec3(1, 0, 1)).z) }),
    () => ({ colorNode: vec3(texture(map, uv().add(vec2(2 / 8, 1 / 8))).x, texture(levels, uv().add(vec2(3 / 16, 0))).level(1).z, texture3D(field, vec3(uv(), 0.4).add(vec3(1 / 4, 0, 1 / 4))).z) }),
  ],
  [
    card,
    () => ({ colorNode: texture(levels, uv().mul(repeat).toVar()).bias(1).rgb }),
    () => ({ colorNode: texture(levels, uv().mul(repeat)).level(3).rgb }),
  ],
  [
    card,
    () => ({ colorNode: texture(levels, uv()).grad(vec2(4 / 32, 0), vec2(0, 1 / 32)).rgb }),
    () => ({ colorNode: texture(levels, uv()).level(2).rgb }),
  ],
  [
    card,
    () => ({ colorNode: vec3(uv(), 0.4), positionNode: lift(texture(map, uv()).level(0).offset(ivec2(2, 1)).x) }),
    () => ({ colorNode: vec3(uv(), 0.4), positionNode: lift(texture(map, uv().add(vec2(2 / 8, 1 / 8))).level(0).x) }),
  ],
];

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40);
  camera.position.z = 2;
  const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1, diagnostics: true });
  for (const [version, name] of ["written", "direct"].entries()) {
    const scene = new T.Scene();
    scene.add(new T.Mesh(new T.PlaneGeometry(10, 6), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 })));
    // The first four are of one material where it is written the same for all.
    const shared: T.Material[] = [];
    for (const [i, [make, ...slots]] of cells.entries()) {
      const material = version === 0 && i > 0 && i < 4 ? shared[0]! : Object.assign(new T.MeshBasicNodeMaterial({ side: T.DoubleSide }), slots[version]!());
      shared.push(material);
      // The camera sees those on the left. The ones on the right are behind it, where only the rays of the mirror see them.
      for (const [x, z] of [[-2.65, 1], [0.55, 4]]) {
        const object = make(material);
        object.position.set(x! + (i % 3) * 1.05, 1.5 - Math.floor(i / 3), z!);
        if (i < 6) object.scale.set(...size);
        scene.add(object);
      }
    }
    await next();
    pass.resetHistory();
    pass.render(scene, camera);
    const s = pass.stats;
    // (The bias is on an estimate of the level.)
    check(s.active && !s.skippedMeshes && !s.fallbackMaterials && s.partialMaterials === (version ? 0 : 1), name + " " + JSON.stringify([s, pass.diagnostics]));
    __native.sys.shot(`${__THREERT_SHOT_DIR__}/local-${name}.png`);
  }
  pass.dispose();
  console.log("local value checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
