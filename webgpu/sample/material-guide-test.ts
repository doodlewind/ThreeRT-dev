// Inspect the actual integer attachment, including the material-independent
// default written by unshaded draws in the same prepass.
import * as T from "three/webgpu";
import { float, vec3 } from "three/tsl";
import { normalTarget, surfaceLayout } from "../../packages/three/src/hybrid/passes/surfaces/gbuffer.ts";
import { NormalMaterials } from "../../packages/three/src/hybrid/passes/surfaces/prepass.ts";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const backend = renderer.backend as unknown as {
    device: GPUDevice;
    get(texture: T.Texture): { texture: GPUTexture };
  };
  const { device } = backend;
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 8);
  camera.position.z = 2;
  const scene = new T.Scene();
  const geo = new T.PlaneGeometry(2, 2);
  const plane = new T.Mesh<T.PlaneGeometry, T.Material>(geo, new T.MeshBasicMaterial());
  scene.add(plane);
  const layout = surfaceLayout({ guide: true, albedo: true });
  const target = normalTarget(layout);
  target.setSize(16, 16);
  const normals = new NormalMaterials();
  renderer.setMRT(layout.mrt);
  renderer.setRenderTarget(target);
  const read = device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  async function pixel(m: T.Material, eligible = true, name: "materialAlbedo" | "reflectionSurface" = "materialAlbedo", apart = false) {
    const materials = new Set(eligible ? [m] : []);
    normals.begin(layout, { albedoSurfaces: materials, reflectionSurfaces: materials }, false, undefined, apart);
    plane.material = normals.get(m, geo, false);
    renderer.render(scene, camera);
    const encoder = device.createCommandEncoder();
    const texture = backend.get(target[name]!).texture;
    encoder.copyTextureToBuffer({ texture, origin: [8, 8] }, { buffer: read }, [1, 1]);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const bytes = [...new Uint8Array(read.getMappedRange())];
    read.unmap();
    return bytes;
  }
  const map = new T.DataTexture(new Uint8Array([32, 64, 192, 255]), 1, 1);
  map.needsUpdate = true;
  const painted = new T.MeshStandardMaterial({ map, roughness: 0.2 });
  const p = await pixel(painted);
  if (p[0] !== 32 || p[1] !== 64 || p[2] !== 192 || p[3] !== 0 || p[4] < 7 || p[4] > 12 || p[7] !== 255)
    throw Error("dielectric " + p);
  const metal = new T.MeshStandardNodeMaterial();
  metal.colorNode = vec3(1, 0.25, 0);
  metal.metalnessNode = float(1);
  metal.roughness = 0.2;
  const q = await pixel(metal);
  if (q[0] || q[1] || q[2] || q[3] !== 255 || q[4] < 225 || q[5] < 50 || q[5] > 65 || q[6] > 1 || q[7] !== 255)
    throw Error("metal " + q);
  painted.color.setRGB(0, 0, 0);
  const black = await pixel(painted);
  if (black[0] || black[1] || black[2] || black[7] !== 255) throw Error("black " + black);
  // A coat tilted by 75 degrees transmits 1 - F = 0.745 of the light below it.
  const coated = new T.MeshPhysicalNodeMaterial({ color: 0xffffff, clearcoat: 1 });
  coated.clearcoatNormalNode = vec3(Math.sin(75 * Math.PI / 180), 0, Math.cos(75 * Math.PI / 180));
  const coat = await pixel(coated);
  if (coat.slice(0, 3).some(v => Math.abs(v - 190) > 2) || coat[7] !== 255) throw Error("clearcoat " + coat);
  coated.clearcoat = 0.5;
  const half = await pixel(coated);
  if (half.slice(0, 3).some(v => Math.abs(v - 222) > 2)) throw Error("partial clearcoat " + half);
  const missing = await pixel(painted, false);
  if (missing.some(Boolean)) throw Error("stale guide " + missing);
  // Three.js draws nothing smoother than 0.045. The rays follow the width that a material and its coat have.
  const shades = new T.DataTexture(new Uint8Array([255, 128, 255, 255]), 1, 1);
  shades.needsUpdate = true;
  const varnish = { roughness: 1, clearcoat: 1 };
  for (const [m, width] of [
    [new T.MeshPhysicalMaterial({ roughness: 0 }), 0],
    [new T.MeshPhysicalMaterial({ roughness: 0.04, roughnessMap: shades }), 0.04 * 128 / 255],
    [Object.assign(new T.MeshStandardNodeMaterial(), { roughnessNode: float(0.03) }), 0.03],
    [new T.MeshPhysicalMaterial({ roughness: 0.3 }), 0.3],
    [new T.MeshPhysicalMaterial(varnish), 0],
    [new T.MeshPhysicalMaterial({ ...varnish, clearcoatRoughness: 0.04, clearcoatRoughnessMap: shades }), 0.04 * 128 / 255],
    [Object.assign(new T.MeshPhysicalNodeMaterial(varnish), { clearcoatRoughnessNode: float(0.03) }), 0.03],
    [new T.MeshPhysicalMaterial({ ...varnish, clearcoatRoughness: 0.3 }), 0.3],
  ] as const) {
    const bytes = await pixel(m, true, "reflectionSurface");
    const found = T.DataUtils.fromHalfFloat(bytes[4] | bytes[5] << 8);
    if (Math.abs(found - width) > 3e-4) throw Error(`a lobe of ${width} came as ${found}`);
  }
  // With probes the rays are for the coat. The last channel has how much they count and the roughness that lies under it.
  const none = new T.DataTexture(new Uint8Array(4), 1, 1);
  none.needsUpdate = true;
  const paint = { color: 0xffffff, metalness: 1, clearcoat: 1, clearcoatRoughness: 0.08 };
  for (const [m, width, base, strength] of [
    [new T.MeshPhysicalMaterial({ ...paint, roughness: 0.5 }), 0.08, 0.5, 0.04 * 0.92],
    [new T.MeshPhysicalMaterial({ ...paint, roughness: 0.08 }), 0.08, 0.08, 0.92],
    [new T.MeshPhysicalMaterial({ ...paint, roughness: 0.5, clearcoatMap: none }), 0.5, null, 0.5],
    [new T.MeshPhysicalMaterial({ ...paint, roughness: 0.5, clearcoat: 0 }), 0.5, null, 0.5],
    // Both layers of this one take their light from the probes, which have one lobe for them.
    [new T.MeshPhysicalMaterial({ ...paint, roughness: 0.5, clearcoatRoughness: 0.4 }), 0.495, null, 0.504],
  ] as const) {
    const bytes = await pixel(m, true, "reflectionSurface", true);
    const [z, w] = [4, 6].map(i => T.DataUtils.fromHalfFloat(bytes[i] | bytes[i + 1] << 8));
    const under = w >= 2 ? (Math.floor(w / 2) - 1) / 62 : null, counts = w - 2 * Math.floor(w / 2);
    if (Math.abs(z - width) > 3e-4 || (under === null) !== (base === null) || Math.abs((under ?? 0) - (base ?? 0)) > 0.009 || Math.abs(counts - strength) > 0.04)
      throw Error(`a lobe of ${width} above ${base} came as ${z}, ${w}`);
  }
  console.log("material guide checks passed", JSON.stringify({ p, q, black, coat, half, missing }));
  __native.sys.exit(0);
}
main().catch(e => {
  console.error(String(e), e.stack);
  __native.sys.exit(1);
});
