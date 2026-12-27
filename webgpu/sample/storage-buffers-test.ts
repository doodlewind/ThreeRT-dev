// What a material reads from storage buffers looks the same to the camera and to the rays of a mirror, and the same as
// values that need no buffer. Compute shaders have written the buffers, so the values have the places that WGSL gives them.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
// (The types of three.js know neither structs in buffers nor their members.)
const { attribute, attributeArray, float, Fn, instancedArray, instanceIndex, int, ivec2, Loop, mat2, mat3, mat4, struct, uint, uv, vec2, vec3, vec4 } = TSL as any;
type Node = any;

const count = 4, id = instanceIndex;
// What stands in the buffers, as an expression of the element's index.
const tint = (i: Node) => vec3(float(i).mul(0.25).add(0.2), float(i).mul(-0.2).add(0.9), 0.3);
const matrix3 = (i: Node) => mat3(vec3(0.9, 0.1, float(i).mul(0.2)), vec3(0.2, float(i).mul(0.25), 0.3), vec3(0.05, 0.1, 0.2));
const matrix4 = (i: Node) => mat4(vec4(0.7, 0.1, float(i).mul(0.2), 0), vec4(0.2, float(i).mul(0.2), 0.3, 0), vec4(0, 0, 1, 0), vec4(0.05, 0.1, 0.2, 1));
const matrix2 = (i: Node) => mat2(vec2(0.8, float(i).mul(0.2)), vec2(0.1, 0.6));
const last = (i: Node) => uint(count - 1).sub(uint(i));

// Every rule for the places of members: a scalar behind three floats, an array of columns with gaps, a tail.
const Look = struct({ id: "uint", tint: "vec3", gain: "float", at: "vec2", frame: "mat3", turn: "mat2", cell: "ivec2", whole: "mat4", end: "float" }, "Look");
const looks = instancedArray(count, Look), tints = instancedArray(count, "vec3"), others = instancedArray(count, "vec3"), order = attributeArray(count, "uint");
const twos = instancedArray(count, "mat2"), fours = instancedArray(count, "mat4"), gains = instancedArray(count, "float"), copies = instancedArray(count, "vec4");
const singles = Array.from({ length: 8 }, () => instancedArray(count, "float"));
const single = (i: Node, k: number) => float(i).mul(0.02).add(k * 0.03);
const fill = Fn(() => {
  const e = looks.element(id);
  e.get("id").assign(last(id));
  e.get("tint").assign(tint(id));
  e.get("gain").assign(float(id).mul(0.2).add(0.4));
  e.get("at").assign(vec2(0.3, float(id).mul(0.1)));
  e.get("frame").assign(matrix3(id));
  e.get("turn").assign(matrix2(id));
  e.get("cell").assign(ivec2(int(id).negate(), 2));
  e.get("whole").assign(matrix4(id));
  e.get("end").assign(float(id).mul(0.1));
  order.element(id).assign(last(id));
  tints.element(id).assign(tint(id));
  others.element(id).assign(tint(id).bgr);
})().compute(count);
const more = Fn(() => {
  twos.element(id).assign(matrix2(id));
  fours.element(id).assign(matrix4(id));
  gains.element(id).assign(float(id).mul(0.2).add(0.4));
  copies.element(id).assign(vec4(tint(id), 0.5));
})().compute(count);
const each = singles.map((s, k) => Fn(() => { s.element(id).assign(single(id, k)); })().compute(count));

const p = () => vec3(uv(), 0.4), sum = (list: Node[]) => list.reduce((a, b) => a.add(b));
const column = () => uv().x.mul(3.99).toInt();
/** A colour from buffers, and the same without. */
const colors: Record<string, [stored: () => Node, plain: () => Node]> = {
  writable: [() => tints.element(id), () => tint(id)],
  nested: [() => tints.element(order.element(id)), () => tint(last(id))],
  members: [
    () => {
      const e = looks.element(id);
      return e.get("tint").mul(e.get("gain")).add(vec3(e.get("at"), e.get("end")).mul(0.3)).add(vec3(vec2(e.get("cell")), float(e.get("id"))).mul(0.05));
    },
    () => tint(id).mul(float(id).mul(0.2).add(0.4)).add(vec3(0.3, float(id).mul(0.1), float(id).mul(0.1)).mul(0.3))
      .add(vec3(float(id).negate(), 2, float(last(id))).mul(0.05)),
  ],
  frames: [
    () => {
      const e = looks.element(order.element(id)).toVar();
      return e.get("frame").mul(p()).add(vec3(e.get("turn").mul(uv()), 0).mul(0.3)).add(e.get("whole").mul(vec4(p(), 1)).xyz).mul(0.5);
    },
    () => matrix3(last(id)).mul(p()).add(vec3(matrix2(last(id)).mul(uv()), 0).mul(0.3)).add(matrix4(last(id)).mul(vec4(p(), 1)).xyz).mul(0.5),
  ],
  matrices: [
    () => vec3(twos.element(id).mul(uv()), 0).add(fours.element(id).mul(vec4(p(), 1)).xyz).mul(0.5),
    () => vec3(matrix2(id).mul(uv()), 0).add(matrix4(id).mul(vec4(p(), 1)).xyz).mul(0.5),
  ],
  columns: [() => fours.element(id).element(column()).xyz, () => matrix4(id).element(column()).xyz],
  loop: [
    () => Fn(() => {
      const light = vec3(0).toVar();
      Loop(count, ({ i }: Node) => { light.addAssign(tints.element(i).mul(uv().x.sub(float(i).div(count)).abs().oneMinus().pow(8))); });
      return light;
    })(),
    () => sum([0, 1, 2, 3].map(i => tint(i).mul(uv().x.sub(i / count).abs().oneMinus().pow(8)))),
  ],
  eight: [
    () => vec3(sum(singles.map(s => s.element(id))), uv().x.mul(singles[7]!.element(id)), 0.2),
    () => vec3(sum(singles.map((_, k) => single(id, k))), uv().x.mul(single(id, 7)), 0.2),
  ],
  instances: [() => tints.toAttribute().mul(attribute("gain", "float")), () => tint(id).mul(float(id).mul(0.2).add(0.4))],
};

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  renderer.compute([fill, more, ...each]);
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40);
  camera.position.z = 2;
  const scene = new T.Scene();
  scene.add(new T.Mesh(new T.PlaneGeometry(10, 6), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 })));
  // Four quads are in front of the camera. The same are behind it, where only the rays of the mirror see them.
  const area = new T.PlaneGeometry(1.1, 1.1);
  area.setAttribute("gain", gains.value);
  const panels = [new T.InstancedMesh(area, undefined, count), new T.InstancedMesh(area, undefined, count)];
  for (const panel of panels) for (let i = 0; i < count; i++) panel.setMatrixAt(i, new T.Matrix4().makeTranslation(i % 2 * 1.2 - 0.6, Math.floor(i / 2) * 1.2 - 0.6, 0));
  panels[0]!.position.set(-1.5, 0, 1);
  panels[1]!.position.set(1.5, 0, 4);
  scene.add(...panels);
  const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1, diagnostics: true });
  const draw = async (name: string) => {
    await next();
    pass.resetHistory();
    pass.render(scene, camera);
    __native.sys.shot(`${__THREERT_SHOT_DIR__}/stored-${name}.png`);
    return pass.stats;
  };
  const complete = (name: string, s: typeof pass.stats) => check(s.active && !s.skippedMeshes && !s.partialMaterials && !s.fallbackMaterials,
    name + " " + JSON.stringify([s, pass.diagnostics]));
  const paint = (material: T.Material) => {
    material.side = T.DoubleSide;
    for (const panel of panels) panel.material = material;
  };
  for (const [name, versions] of Object.entries(colors)) for (const [i, color] of versions.entries()) {
    const material = new T.MeshBasicNodeMaterial();
    material.colorNode = color();
    paint(material);
    complete(name, await draw(name + (i ? "-plain" : "")));
  }

  // The same program reads another buffer from one frame to the next.
  const material = new T.MeshBasicNodeMaterial(), source = attributeArray(count, "vec3");
  const [front, back] = [tints.value, others.value];
  source.value = front;
  material.colorNode = source.element(id);
  paint(material);
  complete("swapped", await draw("swapped-before"));
  source.value = back;
  complete("swapped", await draw("swapped"));
  const swapped = new T.MeshBasicNodeMaterial();
  swapped.colorNode = tint(id).bgr;
  paint(swapped);
  complete("swapped", await draw("swapped-plain"));

  // Particles take their colour by the kind that a buffer has for each. The plain ones are the quads of above.
  const plain = new T.MeshBasicNodeMaterial();
  plain.colorNode = tint(last(id)).mul(float(id).mul(0.2).add(0.4));
  paint(plain);
  complete("particles", await draw("particles-plain"));
  const cloud = new T.SpriteNodeMaterial();
  cloud.positionNode = vec3(float(id.mod(2)).mul(1.2).sub(0.6), float(id.div(2)).mul(1.2).sub(0.6), 0);
  cloud.scaleNode = float(1.1);
  cloud.colorNode = looks.element(order.element(id)).get("tint").mul(looks.element(id).get("gain"));
  const sprites = panels.map(panel => {
    const sprite = new T.Sprite(cloud as unknown as T.SpriteMaterial);
    sprite.count = count;
    sprite.position.copy(panel.position);
    sprite.frustumCulled = panel.visible = false;
    sprite.userData.threeRTEffect = true;
    return sprite;
  });
  scene.add(...sprites);
  complete("particles", await draw("particles"));
  scene.remove(...sprites);

  // More buffers than all shaders can have leave some materials without theirs, and the view with its rays.
  const crowd = Array.from({ length: 40 }, (_, i) => {
    const look = new T.MeshBasicNodeMaterial();
    look.colorNode = attributeArray(new Float32Array([1, i / 40, 0, 0]), "vec4").element(uint(0)).rgb;
    const tile = new T.Mesh(new T.PlaneGeometry(0.3, 0.3), look);
    tile.position.set((i % 8 - 3.5) * 0.4, (Math.floor(i / 8) - 2) * 0.4, 1);
    scene.add(tile);
    return tile;
  });
  const s = await draw("crowd");
  check(s.active && !s.skippedMeshes, "crowd " + JSON.stringify(s));
  console.log("materials without their buffers", s.partialMaterials + s.fallbackMaterials);
  scene.remove(...crowd);

  pass.dispose();
  console.log("storage buffer checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
