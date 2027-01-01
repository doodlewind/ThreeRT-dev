// Virtual meshes of far more triangles than their proxies: seen in a mirror, and from the place behind it from where they
// look the same. Rays must meet the surface that the camera draws, and shade it alike.
import * as T from "three/webgpu";
import { attribute, color, mix, normalMap, step, texture, uv } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
import { VirtualStore, createDecoded, cutMesh, decodeStep, type MeshData } from "@threert/three/virtual";
import { buildVirtualMesh, ready, type Built } from "@threert/three/virtual/build";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void }; gpu: { rayClusters?: unknown } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const failures: string[] = [], clock = () => performance.now();

/** A ball with grooves and grains that no coarse cut has. */
function relief(columns: number, rows: number, seed: number): MeshData {
  const n = (columns + 1) * (rows + 1), position = new Float32Array(n * 3), normal = new Float32Array(n * 3), uv = new Float32Array(n * 2);
  const surf = new Uint8Array(n * 4), paint = new Uint8Array(n * 4), index = new Uint32Array(columns * rows * 6);
  const radius = (u: number, v: number) => 1 + 0.06 * Math.sin(2 * Math.PI * (14 * u + seed)) * Math.sin(Math.PI * 12 * v) * Math.sin(Math.PI * v)
    + 0.02 * Math.sin(2 * Math.PI * 40 * u) * Math.sin(Math.PI * 44 * v) * Math.sin(Math.PI * v);
  const at = (u: number, v: number, out: T.Vector3) => {
    const r = radius(u, v), s = Math.sin(Math.PI * v);
    return out.set(-Math.cos(2 * Math.PI * u) * s, Math.cos(Math.PI * v), Math.sin(2 * Math.PI * u) * s).multiplyScalar(r);
  };
  const p = new T.Vector3(), a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3(), d = new T.Vector3(), e = 1e-4;
  for (let y = 0, i = 0; y <= rows; y++) for (let x = 0; x <= columns; x++, i++) {
    const u = x / columns, v = y / rows;
    at(u, v, p).toArray(position, i * 3);
    at(u + e, v, a).sub(at(u - e, v, b));
    at(u, v + e, c).sub(at(u, v - e, d));
    if (y === 0 || y === rows) p.clone().normalize().toArray(normal, i * 3);
    else c.cross(a).normalize().toArray(normal, i * 3);
    uv.set([u * 3, v * 2], i * 2);
    surf.set([255, 128, 0, 255], i * 4);
    const stripe = Math.floor(u * 24) % 2;
    paint.set(stripe ? [230, 80, 40, 255] : [40, 120, 230, 255], i * 4);
  }
  for (let y = 0, i = 0; y < rows; y++) for (let x = 0; x < columns; x++, i += 6) {
    const k = y * (columns + 1) + x, j = k + columns + 1;
    index.set([k, j, k + 1, k + 1, j, j + 1], i);
  }
  return { position, normal, uv, surf, paint, index };
}
const proxyOf = ({ record, bytes }: Built, error: number) => {
  const d = createDecoded(record, record.steps.length);
  for (let k = 0; k < record.steps.length; k++) { const { offset, bytes: size } = record.steps[k]!; decodeStep(record, k, bytes.subarray(offset, offset + size), d); }
  return cutMesh(d, error);
};
const size = 128, wave = 2 * Math.PI;
const image = (texel: (x: number, y: number) => number[]) => {
  const data = new Float32Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set(texel(x / size, y / size), (y * size + x) * 4);
  const map = new T.DataTexture(data, size, size, T.RGBAFormat, T.FloatType);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.minFilter = map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
};
const squares = image((x, y) => { const on = (x < 0.5) === (y < 0.5); return [on ? 0.9 : 0.2, on ? 0.3 : 0.7, 0.5, 1]; });
const normals = image((x, y) => [...new T.Vector3(0.5 * Math.cos(2 * wave * x), 0.35 * Math.cos(2 * wave * y), 1).normalize().toArray().map(v => v / 2 + 0.5), 1]);
const holes = image((x, y) => [1, 1, 1, Math.hypot(x - 0.5, y - 0.5) > 0.3 ? 1 : 0]);

const plain = { color: 0xffffff, roughness: 0.9 };
const materials: Record<string, () => T.Material> = {
  unlit: () => new T.MeshBasicMaterial({ color: 0x808080 }),
  plain: () => new T.MeshStandardMaterial(plain),
  flat: () => new T.MeshStandardMaterial({ ...plain, flatShading: true }),
  map: () => new T.MeshStandardMaterial({ ...plain, map: squares }),
  "normal map": () => new T.MeshStandardMaterial({ ...plain, normalMap: normals, normalScale: new T.Vector2(1, -0.7) }),
  cutout: () => new T.MeshStandardMaterial({ ...plain, map: holes, alphaTest: 0.5, side: T.DoubleSide }),
  attribute: () => { const m = new T.MeshStandardNodeMaterial(plain); m.colorNode = (attribute("paint", "vec4") as any).rgb; return m; },
  nodes: () => {
    const m = new T.MeshStandardNodeMaterial(plain);
    m.colorNode = mix(color(0xff8830), color(0x3050ff), step(0.5, uv().x.mul(2).fract())) as any;
    m.normalNode = normalMap(texture(normals, uv()));
    return m;
  },
};

/** Whether rays can meet clusters on this device. */
const clustered = !!__native.gpu.rayClusters;
console.log(clustered ? "rays meet clusters" : "no clusters on this device: rays meet the stand-ins");

const test = async () => {
  await ready;
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const n = 320, target = new T.RenderTarget(n, n, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(n, n) });
  const camera = new T.PerspectiveCamera(20, 1, 0.1, 60), mirror = new T.Mesh(new T.PlaneGeometry(12, 12), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }));
  const store = new VirtualStore(renderer, { memoryMiB: 256, lookahead: 0 });
  renderer.drawingPipeline = store.pipeline;
  const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, diffuseSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1 });
  let before = clock();
  const built = [relief(640, 320, 0), relief(320, 160, 0.3)].map((mesh, i) => buildVirtualMesh(mesh, { name: "relief " + i }));
  console.log("built", built.map(b => `${b.record.steps.at(-1)!.triangles} triangles in ${b.record.steps.length} steps`).join(", "), `in ${(clock() - before).toFixed()} ms`);
  const geometries = built.map(b => store.geometry(b.record, async (offset, bytes) => b.bytes.slice(offset, offset + bytes), proxyOf(b, 0.12)));
  console.log("proxies of", geometries.map(g => g.index!.count / 3).join(" and "), "triangles");

  // So that nobody takes the proxy for the mesh.
  if ((globalThis as any).DUMP) for (const g of geometries) g.scale(0.5, 0.5, 0.5);

  const look = (mirrored: boolean) => {
    mirror.visible = mirrored;
    camera.position.z = mirrored ? 1 : -1;
    camera.rotation.y = mirrored ? 0 : Math.PI;
    camera.updateMatrixWorld();
  };
  // Seen from behind the mirror a mesh is two metres farther away, where less would do.
  const show = async (scene: T.Scene, mirrored: boolean, error: number, far: number) => {
    look(mirrored);
    store.pipeline.lodThreshold = mirrored ? error : error * (far - 1) / (far + 1);
    renderer.setRenderTarget(target);
    for (let i = 0; i < 3; i++) {
      await next();
      store.update(camera, n, 1 / 60);
      if (mirrored) pass.render(scene, camera);
      else renderer.render(scene, camera);
    }
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, n, n) as Uint16Array, stride = pixels.length / n / 4;
    renderer.setRenderTarget(null);
    if (mirrored && !pass.stats.active) failures.push("no rays: " + pass.stats.rasterReason);
    return Float32Array.from({ length: n * n * 3 }, (_, k) => {
      const i = Math.floor(k / 3), y = Math.floor(i / n), x = i % n;
      return T.DataUtils.fromHalfFloat(pixels[(y * stride + (mirrored ? x : n - 1 - x)) * 4 + k % 3]!);
    });
  };
  /** Everything that the eye can resolve has arrived. */
  const settle = async (scene: T.Scene, meshes: T.Mesh[], pixels: number) => {
    store.pixelError = store.pipeline.lodThreshold = pixels;
    look(true);
    for (let i = 0; i < 400; i++) {
      await next();
      store.update(camera, n, 1 / 60);
      // Rays follow the detail while it comes.
      renderer.setRenderTarget(target); pass.render(scene, camera); renderer.setRenderTarget(null);
      if (i > 10 && meshes.every(m => (m.geometry as any).resident && store.atTarget(m.geometry as any)) && !store.stats.loading) return;
    }
    failures.push("the meshes did not arrive");
  };
  const compare = async (name: string, meshes: T.Mesh[], pixels = 1) => {
    const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 2);
    sun.position.set(1, 0.8, -1.2);
    scene.add(mirror, sun, ...meshes);
    for (const mesh of meshes) store.add(mesh);
    scene.updateMatrixWorld(true);
    await settle(scene, meshes, pixels);
    const far = Math.max(...meshes.map(m => m.position.z)) || 9, drawn = await show(scene, false, pixels, far), seen = await show(scene, true, pixels, far), { stats } = pass as any;
    let off = 0, all = 0, sum = 0;
    for (let y = 1; y < n - 1; y++) for (let x = 1; x < n - 1; x++) {
      const at = (y * n + x) * 3;
      if (Math.max(...drawn.subarray(at, at + 3), ...seen.subarray(at, at + 3)) < 0.01) continue;
      all++;
      let gap = 0;
      for (let c = 0; c < 3; c++) {
        const around = [-1, 0, 1].flatMap(i => [-1, 0, 1].map(j => drawn[at + (i * n + j) * 3 + c]!));
        gap = Math.max(gap, Math.min(...around) - seen[at + c]!, seen[at + c]! - Math.max(...around));
      }
      sum += gap;
      if (gap > 0.04) off++;
    }
    if ((globalThis as any).DUMP) for (const [kind, a] of [['drawn', drawn], ['seen', seen]] as const) console.log('DUMP', name.replaceAll(' ','-') + '-' + kind, Array.from(a, v => Math.max(0, Math.min(255, Math.round(255 * Math.sqrt(v)))).toString(16).padStart(2, '0')).join(''));
    // Other devices show the stand-in, and no more is asked of them than that there is something to see.
    const has = stats.rayClusters > 0, asked = clustered && !["flat", "inside out"].includes(name);
    const wrong = all < 1000 || has !== asked || (clustered && off > all * 0.02);
    console.log("virtual", name.padEnd(22), "pixels", String(all).padStart(6), "off", (100 * off / Math.max(all, 1)).toFixed(2).padStart(6) + "%", "by", (sum / Math.max(all, 1)).toFixed(4),
      "clusters", String(stats.rayClusters).padStart(6), "on", stats.rayClusterInstances, "level", stats.rayClusterLevel, "MB", ((stats.rayClusterBytes ?? 0) / 1e6).toFixed(1), wrong ? "WRONG" : "");
    if (wrong) failures.push(name);
    for (const mesh of meshes) { store.remove(mesh); scene.remove(mesh); }
  };
  const put = (mesh: T.Mesh, x = 0, z = 6, turn = 0.3) => { mesh.rotation.set(0.25, Math.PI + turn, 0); mesh.position.set(x, 0, z); mesh.frustumCulled = false; return mesh; };
  const only = (globalThis as any).ONLY as string[] | undefined;
  for (const [name, material] of Object.entries(materials)) if (!only || only.includes(name)) await compare(name, [put(new T.Mesh(geometries[0], material()))]);
  if (only) return __native.sys.exit(0);
  await compare("coarser", [put(new T.Mesh(geometries[0], materials.plain!()))], 4);
  await compare("finer", [put(new T.Mesh(geometries[0], materials.map!()))], 0.3);
  const small = put(new T.Mesh(geometries[0], materials["normal map"]!()));
  small.scale.set(0.9, 0.5, 0.7);
  await compare("scaled", [small]);
  // (three.js draws the proxy of these.)
  const turned = put(new T.Mesh(geometries[0], materials.map!()));
  turned.scale.x = -1;
  await compare("inside out", [turned]);
  await compare("two meshes", [put(new T.Mesh(geometries[0], materials.map!()), -0.6, 8), put(new T.Mesh(geometries[1], materials.attribute!()), 0.7, 9, 1)]);
  const many = new T.InstancedMesh(geometries[1], materials["normal map"]!(), 12), place = new T.Matrix4();
  for (let i = 0; i < 12; i++) many.setMatrixAt(i, place.makeRotationY(i).scale(new T.Vector3().setScalar(0.4)).setPosition((i % 4 - 1.5) * 0.9, (Math.floor(i / 4) - 1) * 0.9, 9));
  many.frustumCulled = false;
  await compare("instances", [many]);
  pass.dispose();
  if (failures.length) throw new Error(failures.length + " wrong: " + failures.join("; "));
  console.log("virtual ray checks passed");
  __native.sys.exit(0);
};

test().catch(error => {
  console.error(String(error), error?.stack ?? "");
  __native.sys.exit(1);
});
