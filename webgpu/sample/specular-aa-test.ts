// A moving mip boundary is easier to detect with a regular normal pattern.
import * as T from "three/webgpu";
import { clearcoatRoughness, output, roughness, vec4 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const r = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  r.setSize(innerWidth, innerHeight, false);
  await r.init();
  const scene = new T.Scene();
  const cam = new T.PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 20);
  cam.position.z = 4;
  const data = new Uint8Array(256 * 256 * 4);
  for (let i = 0; i < 256 * 256; i++) data.set([128, (i >> 8) & 1 ? 146 : 110, 254, 255], 4 * i);
  const map = new T.DataTexture(data, 256, 256);
  map.generateMipmaps = true;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  const material = new T.MeshPhysicalNodeMaterial({ color: 0x111111, normalMap: map, roughness: 0.21 });
  const mesh = new T.Mesh(new T.PlaneGeometry(8, 5), material);
  const sun = new T.DirectionalLight(0xffffff, 2);
  sun.position.z = 3;
  scene.add(mesh, sun);
  async function render(name: string, specularAA: boolean, renderScale = 0.5) {
    const pass = createHybridPass(r, { denoiser: "temporal", upscaler: "temporal", renderScale,
      specularAA, reflectionSamples: 1, aoSamples: 0, diffuseSamples: 0, shadows: false });
    await next();
    pass.render(scene, cam);
    if (!pass.stats.active || pass.stats.specularAA !== (specularAA && renderScale < 1))
      throw Error(name + " unexpected sampling state");
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/spec-aa-" + name + ".png");
    await next();
    pass.dispose();
  }
  await render("off", false);
  await render("on", true);
  await render("native", false, 1);
  await render("full", true, 1);
  // Show the actual material widths, independent of light color and BRDF.
  material.clearcoat = 1;
  material.clearcoatRoughness = material.roughness;
  material.clearcoatNormalMap = map;
  // Read the lit color too, which is never negative. Three drops lighting
  // that nothing uses, and the filter with it.
  material.outputNode = vec4(roughness, clearcoatRoughness, output.b.min(0), 1);
  material.needsUpdate = true;
  await render("width-before", false);
  await render("width-after", true);
  mesh.geometry.dispose();
  material.dispose();
  map.dispose();
  r.dispose();
  console.log("specular sampling checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
