// Normal maps and bump maps on surfaces of many kinds: seen in a mirror, and from the place behind it from where they look
// the same. Reflections must light every bump like the camera does.
import * as T from "three/webgpu";
import { bumpMap, float, normalMap, texture, uv } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const failures: string[] = [];

const size = 128, wave = 2 * Math.PI;
const image = (texel: (x: number, y: number) => number[]) => {
  const data = new Float32Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set([...texel(x / size, y / size), 1], (y * size + x) * 4);
  const map = new T.DataTexture(data, size, size, T.RGBAFormat, T.FloatType);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.minFilter = map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
};
// Waves of another height and length along each axis.
const normals = image((x, y) => new T.Vector3(0.5 * Math.cos(3 * wave * x), 0.35 * Math.cos(2 * wave * y), 1).normalize().toArray().map(v => v / 2 + 0.5));
const heights = image((x, y) => Array(3).fill(0.5 + 0.25 * Math.sin(3 * wave * x) + 0.25 * Math.sin(2 * wave * y)));
const second = normals.clone();
const secondHeights = heights.clone();
second.channel = secondHeights.channel = 1;
secondHeights.repeat.set(1, 1.5);

const plain = { color: 0xffffff, roughness: 0.9 };
const reliefs: Record<string, (side: T.Side) => T.MeshStandardMaterial | T.MeshStandardNodeMaterial> = {
  normals: side => new T.MeshStandardMaterial({ ...plain, side, normalMap: normals, normalScale: new T.Vector2(1, -0.7) }),
  bumps: side => new T.MeshStandardMaterial({ ...plain, side, bumpMap: heights, bumpScale: 25 }),
  "second normals": side => new T.MeshStandardMaterial({ ...plain, side, normalMap: second }),
  "second bumps": side => new T.MeshStandardMaterial({ ...plain, side, bumpMap: secondHeights, bumpScale: 25 }),
  "flat normals": side => new T.MeshStandardMaterial({ ...plain, side, flatShading: true, normalMap: normals }),
  "flat bumps": side => new T.MeshStandardMaterial({ ...plain, side, flatShading: true, bumpMap: heights, bumpScale: 25 }),
  coat: side => new T.MeshPhysicalMaterial({ color: 0x101010, roughness: 1, side, clearcoat: 1, clearcoatRoughness: 0.6, clearcoatNormalMap: normals }),
  "node normals": side => {
    const m = new T.MeshStandardNodeMaterial({ ...plain, side });
    m.normalNode = normalMap(texture(normals, uv()));
    return m;
  },
  "node second bumps": side => {
    const m = new T.MeshStandardNodeMaterial({ ...plain, side });
    m.normalNode = bumpMap(texture(secondHeights), float(25));
    return m;
  },
  "node bumps": side => {
    const m = new T.MeshStandardNodeMaterial({ ...plain, side });
    m.normalNode = bumpMap(texture(heights, uv()), float(25));
    return m;
  },
};
const map = (g: T.BufferGeometry, name: string, change: (u: number, v: number) => [number, number]) => {
  const from = g.getAttribute("uv"), to = new T.Float32BufferAttribute(new Float32Array(2 * from.count), 2);
  for (let i = 0; i < from.count; i++) to.setXY(i, ...change(from.getX(i), from.getY(i)));
  return g.setAttribute(name, to);
};
const ball = (columns: number, rows: number) => new T.SphereGeometry(1, columns, rows);
const plate = (across: number, along: number) => map(new T.PlaneGeometry(2, 2, 8, 8), "uv", (u, v) => [u * across, v * along]);
const shapes: Record<string, () => T.Mesh> = {
  plate: () => new T.Mesh(plate(1, 1)),
  "stretched along u": () => new T.Mesh(plate(0.3, 1.2)),
  "stretched along v": () => new T.Mesh(plate(1.1, 0.25)),
  mirrored: () => new T.Mesh(plate(-1, 1)),
  "turned uv": () => new T.Mesh(map(plate(1, 1), "uv", (u, v) => [0.8 * u - 0.6 * v, 0.6 * u + 0.8 * v])),
  "only uv1": () => {
    const g = plate(1, 1);
    return new T.Mesh(g.setAttribute("uv1", g.getAttribute("uv")).deleteAttribute("uv"));
  },
  "scaled mesh": () => {
    const mesh = new T.Mesh(plate(1, 1));
    mesh.scale.set(1.1, 0.4, 1);
    return mesh;
  },
  "mirrored mesh": () => {
    const mesh = new T.Mesh(plate(1, 1));
    mesh.scale.x = -1;
    return mesh;
  },
  ball: () => new T.Mesh(ball(64, 48)),
  "coarse ball": () => new T.Mesh(ball(14, 9)),
  "with tangents": () => {
    const g = plate(0.4, 1.2);
    g.computeTangents();
    return new T.Mesh(g);
  },
  morphed: () => {
    const g = plate(1, 1), p = g.getAttribute("position").clone() as T.BufferAttribute;
    for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) * 0.6, p.getY(i), 0.1 * Math.sin(3 * p.getX(i)));
    g.morphAttributes.position = [p];
    const mesh = new T.Mesh(g);
    mesh.morphTargetInfluences = [1];
    return mesh;
  },
};
const sides: [string, T.Side, number][] = [["front", T.FrontSide, 0], ["both", T.DoubleSide, 0], ["both, behind", T.DoubleSide, Math.PI], ["back", T.BackSide, Math.PI]];

const test = async () => {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const n = 192, target = new T.RenderTarget(n, n, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(n, n) });
  const camera = new T.PerspectiveCamera(20, 1, 0.1, 40), mirror = new T.Mesh(new T.PlaneGeometry(12, 12), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }));
  const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, diffuseSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1 });
  /** How bright each pixel is. The picture from behind the mirror is turned over. */
  const show = async (scene: T.Scene, mirrored: boolean) => {
    mirror.visible = mirrored;
    camera.position.z = mirrored ? 1 : -1;
    camera.rotation.y = mirrored ? 0 : Math.PI;
    renderer.setRenderTarget(target);
    for (let i = 0; i < 2; i++) {
      await next();
      if (mirrored) pass.render(scene, camera);
      else renderer.render(scene, camera);
    }
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, n, n) as Uint16Array, stride = pixels.length / n / 4;
    renderer.setRenderTarget(null);
    if (mirrored && !pass.stats.active) failures.push("no rays: " + pass.stats.rasterReason);
    return Float32Array.from({ length: n * n }, (_, i) =>
      T.DataUtils.fromHalfFloat(pixels[(Math.floor(i / n) * stride + (mirrored ? i % n : n - 1 - i % n)) * 4 + 1]!));
  };
  const compare = async (shape: string, relief: string, [side, value, turn]: typeof sides[number]) => {
    const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 2), mesh = shapes[shape]!();
    sun.position.set(1, 0.8, -1.2);
    // (Two channels: only tangents of the mesh follow that of the map.)
    if (relief.includes("second") && !mesh.geometry.hasAttribute("uv1")) map(mesh.geometry, "uv1", (u, v) => [0.5 * v, u]);
    mesh.material = reliefs[relief]!(value);
    // It faces the mirror, a little from the side.
    mesh.rotation.set(0.25, Math.PI + 0.3 + turn, 0);
    mesh.position.z = 6;
    scene.add(mesh, mirror, sun);
    const drawn = await show(scene, false), seen = await show(scene, true);
    let off = 0, all = 0, sum = 0;
    for (let y = 1; y < n - 1; y++) for (let x = 1; x < n - 1; x++) {
      const at = y * n + x;
      if (Math.max(drawn[at]!, seen[at]!) < 0.01) continue;
      all++;
      const around = [-1, 0, 1].flatMap(i => [-1, 0, 1].map(j => drawn[at + i * n + j]!));
      const gap = Math.max(0, Math.min(...around) - seen[at]!, seen[at]! - Math.max(...around));
      sum += gap;
      if (gap > 0.03) off++;
    }
    const wrong = all < 1000 || off > all * 0.02;
    console.log("relief", relief.padEnd(14), shape.padEnd(18), side.padEnd(12), "pixels", String(all).padStart(5), "off", (100 * off / Math.max(all, 1)).toFixed(2).padStart(6) + "%",
      "by", (sum / Math.max(all, 1)).toFixed(4), wrong ? "WRONG" : "");
    if (wrong) failures.push(`${relief} on ${shape}, ${side}`);
  };
  // Every shape with both kinds of maps, every material on two of them, from every side.
  for (const shape of Object.keys(shapes)) for (const relief of ["normals", "bumps"]) for (const side of shape === "plate" || shape === "ball" ? sides : [sides[0]!, sides[2]!]) await compare(shape, relief, side);
  for (const relief of Object.keys(reliefs).slice(2)) for (const side of sides) await compare("stretched along v", relief, side);
  for (const relief of ["second normals", "second bumps"]) for (const side of [sides[0]!, sides[2]!]) await compare("only uv1", relief, side);
  pass.dispose();
  if (failures.length) throw new Error(failures.length + " wrong: " + failures.join("; "));
  console.log("reflected relief checks passed");
  __native.sys.exit(0);
};

test().catch(error => {
  console.error(String(error));
  __native.sys.exit(1);
});
