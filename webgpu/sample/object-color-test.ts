// Materials that read the color of an instance (`instanceColor`) or of an object of a batch (`batchColor`), drawn and
// in a mirror. Both must show the same. Then the light that comes through such a material, and colors that change.
import * as T from "three/webgpu";
import { batchColor, float, instanceColor, output, positionLocal, vec3, vec4 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
type Options = NonNullable<Parameters<typeof createHybridPass>[1]>;
type Copies = T.InstancedMesh | T.BatchedMesh;
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const failures: string[] = [];
function check(ok: boolean, what: string) {
  if (ok) return;
  console.log("color WRONG", what);
  failures.push(what);
}

const colors = [[1, 0.3, 0.1], [0.2, 0.9, 0.4], [0.3, 0.4, 1]] as const;
const texel = new T.DataTexture(new Uint8Array([255, 160, 90, 255]), 1, 1);
texel.colorSpace = T.SRGBColorSpace;
texel.needsUpdate = true;

const own = { color: 0xff8040 };
const unlit = (options: T.MeshBasicMaterialParameters, nodes: object) =>
  Object.assign(new T.MeshBasicNodeMaterial({ side: T.DoubleSide, ...options }), nodes);
const lit = (options: T.MeshStandardMaterialParameters, nodes: object) =>
  Object.assign(new T.MeshStandardNodeMaterial({ side: T.DoubleSide, roughness: 1, ...options }), nodes);
type Color = T.Node<"vec4">;
const materials: Record<string, (c: Color) => T.NodeMaterial> = {
  "unlit color": c => unlit({}, { colorNode: c.rgb.mul(0.5).add(0.1) }),
  "opacity of a copy": c => unlit({}, { colorNode: vec3(c.a) }),
  "a final color": c => unlit({}, { fragmentNode: vec4(c.rgb.mul(0.5), 1) }),
  "a color, placed": c => unlit({}, { colorNode: c.rgb.mul(0.5), positionNode: positionLocal.add(vec3(0, 0.1, 0)) }),
  "lit color": c => lit({}, { colorNode: c.zyx }),
  "vertex colors": c => lit({ vertexColors: true }, { colorNode: c.rgb.mul(0.8).add(0.1) }),
  // These have the color of the material next to that of the copy.
  opacity: c => unlit({ ...own, transparent: true }, { opacityNode: c.x.mul(0.5).add(0.3) }),
  mask: c => unlit({ ...own, map: texel }, { maskNode: c.y.greaterThan(0.35) }),
  emission: c => lit({ ...own, map: texel }, { emissiveNode: c.rgb.mul(0.3) }),
  "emission of a black one": c => lit({ color: 0 }, { emissiveNode: c.rgb }),
  "emission of a pane": c => lit({ ...own, transparent: true, opacity: 0.6 }, { emissiveNode: c.rgb.mul(0.3) }),
  "emission with vertex colors": c => lit({ ...own, vertexColors: true }, { emissiveNode: c.rgb.mul(0.5) }),
  "after the light": c => lit(own, { outputNode: vec4(output.rgb.mul(c.zyx).add(0.05), 1) }),
};
// Without colors both nodes are black in three.js.
const kinds: [string, (materials: string[]) => string[]][] = [
  ["batched", all => all],
  ["instanced", all => all],
  ["batched plain", () => ["unlit color", "emission"]],
  ["instanced plain", () => ["unlit color", "emission"]],
];

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  renderer.shadowMap.enabled = renderer.shadowMap.transmitted = true;
  await renderer.init();
  const n = 64, target = new T.RenderTarget(n, n, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(n, n) });
  const camera = new T.OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
  camera.position.z = 2;
  const sheet = new T.PlaneGeometry(1, 1);
  sheet.setAttribute("color", new T.BufferAttribute(new Float32Array(12).fill(0.5), 3));

  const paint = (copies: Copies, turn = 0) => {
    colors.forEach((_, i) => {
      const c = colors[(i + turn) % 3];
      if (copies instanceof T.BatchedMesh) copies.setColorAt(i, new T.Vector4(...c, 1 - 0.3 * i));
      else copies.setColorAt(i, new T.Color(...c));
    });
    if (copies instanceof T.InstancedMesh) copies.instanceColor!.needsUpdate = true;
  };
  const three = (kind: string, make: (c: Color) => T.NodeMaterial) => {
    let copies: Copies;
    if (kind.startsWith("batched")) {
      copies = new T.BatchedMesh(3, 4, 6, make(batchColor));
      copies.addGeometry(sheet);
      for (let i = 0; i < 3; i++) copies.addInstance(0);
    } else copies = new T.InstancedMesh(sheet, make(vec4(instanceColor, 1)), 3);
    for (let i = 0; i < 3; i++) copies.setMatrixAt(i, new T.Matrix4().makeTranslation((i - 1) * 1.25, 0, 0));
    if (!kind.endsWith("plain")) paint(copies);
    return copies;
  };
  // The middle of each of the three.
  const read = async () => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, n, n) as Uint16Array, stride = pixels.length / n / 4;
    return [12, 32, 52].map(x => [0, 1, 2].map(c => T.DataUtils.fromHalfFloat(pixels[(32 * stride + x) * 4 + c]!)));
  };
  const show = async (render: () => void, frames = 2) => {
    renderer.setRenderTarget(target);
    for (let i = 0; i < frames; i++) {
      await next();
      render();
    }
    const values = await read();
    renderer.setRenderTarget(null);
    return values;
  };
  const text = (values: number[][]) => values.map(v => v.map(x => x.toFixed(3)).join()).join(" ");
  const same = (a: number[][], b: number[][]) => a.every((v, i) => v.every((x, k) => Math.abs(x - b[i]![k]!) < 0.01 + 0.01 * x));

  const options: Options = {
    shadows: false, aoSamples: 0, diffuseSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1,
  };
  const stage = (copies: Copies, mirrored: boolean) => {
    const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 2);
    sun.position.set(0, 0, mirrored ? -1 : 1);
    copies.position.z = mirrored ? 4 : 0;
    scene.add(copies, sun);
    if (mirrored) scene.add(new T.Mesh(new T.PlaneGeometry(8, 8), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 })));
    return scene;
  };
  const drawn = (copies: Copies, frames?: number) => {
    const scene = stage(copies, false);
    return show(() => renderer.render(scene, camera), frames);
  };
  for (const [kind, some] of kinds) for (const name of some(Object.keys(materials))) {
    const expected = await drawn(three(kind, materials[name]!));
    const pass = createHybridPass(renderer, options), scene = stage(three(kind, materials[name]!), true);
    const seen = await show(() => pass.render(scene, camera)), { skippedMeshes, fallbackMaterials, partialMaterials } = pass.stats;
    pass.dispose();
    check(!skippedMeshes && !fallbackMaterials && !partialMaterials, `${kind}: ${name} is not complete`);
    check(same(expected, seen), `${kind}: ${name}, drawn ${text(expected)}, in the mirror ${text(seen)}`);
  }

  // On its way to the light a ray tests sheets of other colors, which are cut out completely. They leave no trace.
  for (const kind of ["batched", "instanced"]) {
    const name = "after the light", expected = await drawn(three(kind, materials[name]!)), copies = three(kind, materials[name]!);
    const cut = three(kind, c => unlit({}, { maskNode: c.x.greaterThan(2) })), scene = stage(copies, true);
    const pass = createHybridPass(renderer, { ...options, shadows: true, shadowSamples: 1, lightRadius: 0 });
    paint(cut, 1);
    cut.position.z = 3.5;
    cut.castShadow = copies.receiveShadow = true;
    for (const o of scene.children) if (o instanceof T.DirectionalLight) o.castShadow = true;
    scene.add(cut);
    const seen = await show(() => pass.render(scene, camera));
    pass.dispose();
    check(same(expected, seen), `${kind}: behind a cut-out, drawn ${text(expected)}, in the mirror ${text(seen)}`);
  }

  // They get their colors late, and then others.
  for (const kind of ["batched plain", "instanced plain"]) {
    const [a, b] = [0, 1].map(() => three(kind, materials["emission"]!)), pass = createHybridPass(renderer, options);
    const camera2 = stage(a!, false), mirror = stage(b!, true);
    for (const turn of [undefined, 0, 1, 2]) {
      if (turn !== undefined) for (const copies of [a!, b!]) paint(copies, turn);
      // The camera needs to be told that there are colors now.
      if (turn === 0) (a!.material as T.Material).needsUpdate = true;
      const expected = await show(() => renderer.render(camera2, camera)), seen = await show(() => pass.render(mirror, camera), 1);
      check(same(expected, seen), `${kind}: change ${turn}, drawn ${text(expected)}, in the mirror ${text(seen)}`);
    }
    pass.dispose();
  }

  // Panes with their own color between the light and a white floor. The same panes as meshes with that color.
  const light = async (panes: T.Object3D[], reflectionSamples: number) => {
    const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 3), pass = createHybridPass(renderer, { ...options, reflectionSamples, shadows: true, shadowSamples: 1, lightRadius: 0 });
    sun.position.set(0, 0, 5);
    sun.castShadow = true;
    const floor = new T.Mesh(new T.PlaneGeometry(8, 8), new T.MeshStandardMaterial({ roughness: 1 }));
    floor.position.z = -3;
    floor.receiveShadow = true;
    // Behind the camera, which only sees the floor.
    for (const pane of panes) {
      pane.position.z += 3;
      pane.castShadow = true;
    }
    scene.add(sun, floor, ...panes);
    const values = await show(() => pass.render(scene, camera), 2);
    check(!pass.stats.skippedMeshes, "a pane is missing");
    pass.dispose();
    return values;
  };
  // Shadows alone run no material. Next to reflections it is the program that says the color.
  for (const kind of ["batched", "instanced"]) for (const reflections of [0, 1]) {
    const pane = { color: 0x80ff40, transparent: true, opacity: 0.7 };
    const seen = await light([three(kind, c => lit(pane, { emissiveNode: c.rgb.mul(0.3) }))], reflections);
    const expected = await light(colors.map((c, i) => {
      const alpha = kind === "batched" ? 1 - 0.3 * i : 1;
      const mesh = new T.Mesh(sheet, lit({ ...pane, color: new T.Color(pane.color).multiply(new T.Color(...c)), opacity: pane.opacity * alpha }, { emissiveNode: float(0) }));
      mesh.position.x = (i - 1) * 1.25;
      return mesh;
    }), reflections);
    check(expected[1]![1]! > expected[1]![0]! + 0.1, "the panes color no light: " + text(expected));
    check(same(expected, seen), `${kind}, ${reflections} reflections: light through meshes ${text(expected)}, through copies ${text(seen)}`);
  }

  if (failures.length) throw Error(failures.length + " object colors are wrong");
  console.log("object color checks passed");
  __native.sys.exit(0);
}
main().catch(e => {
  console.error("object colors failed", String(e), (e as Error)?.stack);
  __native.sys.exit(1);
});
