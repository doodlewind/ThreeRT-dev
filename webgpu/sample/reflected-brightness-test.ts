// Sheets of many materials and roughnesses, drawn and in a mirror, under a sun and under an even sky. A mirror must show
// them as bright as they are.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
type Options = NonNullable<Parameters<typeof createHybridPass>[1]>;
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const failures: string[] = [];

const white = { color: 0xffffff, metalness: 1 };
const materials: Record<string, T.MeshPhysicalMaterialParameters> = {
  "white metal": white,
  gold: { color: 0xffb040, metalness: 1 },
  "half metal": { color: 0xff8040, metalness: 0.5 },
  white: { color: 0xffffff },
  dark: { color: 0x101010 },
  dense: { color: 0x808080, ior: 2.3 },
  film: { color: 0x808080, iridescence: 1, iridescenceIOR: 1.6 },
  sheen: { color: 0x804040, sheen: 1, sheenColor: new T.Color(0x4060ff), sheenRoughness: 0.5 },
  brushed: { ...white, anisotropy: 0.6 },
  coated: { ...white, clearcoat: 1, clearcoatRoughness: 0.4 },
  "sent back": { ...white, retroreflectivity: 1 },
};
interface Sheets {
  names: string[];
  /** Of the columns. */
  roughness: number[];
  /** Of the lower rows down and of the upper ones up, so that a ray goes on past the others and the mirror. */
  tilt: number;
}
const rough: Sheets = { names: Object.keys(materials), roughness: [0.25, 0.4, 0.55, 0.7, 0.85, 1], tilt: 0 };
// Rays go on from these as from a mirror.
materials.lacquer = { color: 0x000000, clearcoat: 1 };
const polished: Sheets = { names: ["white metal", "lacquer"], roughness: [0.02, 0.05, 0.1, 0.15, 0.2, 0.22], tilt: 0.7 };

const test = async () => {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const n = 192, size = 6;
  const target = new T.RenderTarget(n, n, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(n, n) });
  const camera = new T.OrthographicCamera(-size / 2, size / 2, size / 2, -size / 2, 0.1, 30);
  camera.position.z = 2;
  const sky = new T.DataTexture(new Uint8Array(32 * 16 * 4).fill(255), 32, 16);
  sky.mapping = T.EquirectangularReflectionMapping;
  sky.colorSpace = T.SRGBColorSpace;
  sky.needsUpdate = true;

  const sheet = new T.PlaneGeometry(0.8, 0.4);
  const place = ({ names }: Sheets, column: number, row: number) => [(column - 2.5) * 0.95, (row - (names.length - 1) / 2) * 0.52] as const;
  /** The brightness of each sheet: the median over its middle, for each color channel. */
  const read = async (sheets: Sheets) => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, n, n) as Uint16Array, stride = pixels.length / n / 4;
    return sheets.names.map((_, row) => sheets.roughness.map((_, column) => {
      const [x, y] = place(sheets, column, row).map(v => Math.round((v / size + 0.5) * n));
      return [0, 1, 2].map(c => {
        const values: number[] = [];
        // (The rows of the picture start at the top.)
        for (let i = -3; i <= 3; i++) for (let j = -9; j <= 9; j++)
          values.push(T.DataUtils.fromHalfFloat(pixels[((n - y! + i) * stride + x! + j) * 4 + c]!));
        return values.sort((a, b) => a - b)[values.length >> 1]!;
      });
    }));
  };
  const show = async (light: (mirrored: boolean) => T.Object3D | T.Texture, options?: Options, frames = 3, sheets = rough) => {
    const scene = new T.Scene(), group = new T.Group(), mirrored = !!options, source = light(mirrored);
    sheets.names.forEach((name, row) => sheets.roughness.forEach((value, column) => {
      const material = new T.MeshPhysicalMaterial({ ...materials[name], roughness: value }), mesh = new T.Mesh(sheet, material);
      if (sheets === polished) material.clearcoatRoughness = value;
      mesh.position.set(...place(sheets, column, row), 0);
      // In front of the mirror they turn to it, behind the camera.
      if (mirrored) mesh.rotation.y = Math.PI;
      mesh.rotation.x = row < sheets.names.length / 2 === mirrored ? -sheets.tilt : sheets.tilt;
      group.add(mesh);
    }));
    if (source instanceof T.Texture) scene.environment = source;
    else scene.add(source);
    if (mirrored) {
      group.position.z = 4;
      scene.add(new T.Mesh(new T.PlaneGeometry(12, 12), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 })));
    }
    scene.add(group);
    const pass = options && createHybridPass(renderer, { aoSamples: 0, shadows: false, reflectionSamples: 1, upscaler: "off", rayScale: 1, ...options });
    renderer.setRenderTarget(target);
    for (let i = 0; i < frames; i++) {
      await next();
      if (pass) pass.render(scene, camera);
      else renderer.render(scene, camera);
    }
    const values = await read(sheets);
    renderer.setRenderTarget(null);
    if (pass && !pass.stats.active) failures.push("no rays: " + pass.stats.rasterReason);
    pass?.dispose();
    return values;
  };
  const compare = (light: string, limit: number, drawn: number[][][], mirrored: number[][][], { names, roughness } = rough) => names.forEach((name, row) => {
    const off = roughness.map((_, column) => {
      let a = drawn[row]![column]!, b = mirrored[row]![column]!;
      // The colors of a thin film are an approximation at the hits of rays.
      if (name === "film") [a, b] = [a, b].map(v => [(v[0]! + v[1]! + v[2]!) / 3]) as [number[], number[]];
      return Math.max(...a.map((v, c) => Math.max(0, Math.abs(v - b[c]!) - 0.003) / Math.max(v, 1e-3)));
    });
    const worst = Math.max(...off), wrong = worst > (name === "film" ? 0.12 : limit);
    console.log("brightness", light.padEnd(8), name.padEnd(12), off.map(v => (100 * v).toFixed(1).padStart(5)).join(" "), wrong ? "WRONG" : "");
    if (wrong) failures.push(`${name} under ${light}: off by ${(100 * worst).toFixed(1)}%`);
  });

  for (const degrees of [0, 40, 70]) {
    const sun = (mirrored: boolean) => {
      const light = new T.DirectionalLight(0xffffff, 2), angle = degrees * Math.PI / 180;
      light.position.set(0, Math.sin(angle), (mirrored ? -1 : 1) * Math.cos(angle));
      return light;
    };
    compare("sun " + degrees, 0.05, await show(sun), await show(sun, { diffuseSamples: 0, denoiser: "off" }));
  }
  // The light of the sky reaches the sheets by way of the radiance cache, which rays fill over some frames.
  compare("sky", 0.09, await show(() => sky), await show(() => sky, { diffuseSamples: 1, denoiser: "temporal" }, 90));
  compare("sky, on", 0.03, await show(() => sky, undefined, 3, polished),
    await show(() => sky, { diffuseSamples: 1, denoiser: "temporal", reflectionBounces: 2 }, 90, polished), polished);

  if (failures.length) throw new Error(failures.length + " wrong: " + failures.join("; "));
  console.log("reflected brightness checks passed");
  __native.sys.exit(0);
};

test().catch(error => {
  console.error(String(error));
  __native.sys.exit(1);
});
