// Every level of the texture has its own shade, so a picture shows the level it was read at.
import * as T from "three/webgpu";
import { texture, uv, vec4 } from "three/tsl";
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

  // Opaque up to the second level.
  const level = (i: number) => {
    const width = 256 >> i, data = new Uint8Array(width * width * 4);
    for (let j = 0; j < data.length; j += 4) data.set([28 * i, 28 * i, 28 * i, i > 2 ? 0 : 255], j);
    return { data, width, height: width };
  };
  const levels = Array.from({ length: 9 }, (_, i) => level(i));
  const map = new T.DataTexture(levels[0]!.data, 256, 256);
  map.mipmaps = levels;
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.magFilter = T.LinearFilter;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.needsUpdate = true;
  // Four texels for a pixel of the display, the second level.
  const pixel = 2 * cam.position.z * Math.tan(Math.PI / 6) / innerHeight, size = 1.2, repeat = size / (64 * pixel);
  const own = map.clone();
  own.repeat.set(repeat, repeat);
  const at = uv().mul(repeat);
  const shade = (node: T.Node<"vec4">) => new T.MeshBasicNodeMaterial({ colorNode: vec4(node.rgb, 1) });
  const cutout = new T.MeshStandardNodeMaterial({ roughness: 1, alphaTest: 0.5, colorNode: vec4(1, 1, 1, texture(map, at).a) });
  const materials = [
    new T.MeshBasicMaterial({ map: own }),
    shade(texture(map, at)),
    shade(texture(map, at).grad(at.dFdx(), at.dFdy())),
    cutout,
  ];
  for (const [i, material] of materials.entries()) {
    const mesh = new T.Mesh(new T.PlaneGeometry(size, size), material);
    mesh.position.x = 1.4 * i - 2.1;
    mesh.receiveShadow = true;
    scene.add(mesh);
  }
  // A wall in the shade behind the cutout. Were the prepass to miss the cutout, this shade would lie on it.
  const wall = new T.Mesh(new T.PlaneGeometry(2.4, 2.4), new T.MeshStandardMaterial());
  wall.position.set(2.6, 0, -1);
  wall.receiveShadow = true;
  const roof = new T.Mesh(new T.BoxGeometry(3, 0.1, 0.8), new T.MeshStandardMaterial());
  roof.position.set(2.6, 3, 1.8);
  roof.castShadow = true;
  const sun = new T.DirectionalLight(0xffffff, 3);
  sun.position.set(0, 5, 5);
  sun.castShadow = true;
  scene.add(wall, roof, sun);

  for (const [name, upscaler, renderScale] of [["native", "off", 1], ["enlarged", "temporal", 0.5]] as const) {
    const pass = createHybridPass(r, { denoiser: "temporal", upscaler, renderScale, reflectionSamples: 0, aoSamples: 0, diffuseSamples: 0 });
    await next();
    pass.render(scene, cam);
    if (!pass.stats.active || pass.stats.upscaler !== upscaler) throw Error(name + " unexpected upscaler " + pass.stats.upscaler);
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/texture-bias-" + name + ".png");
    await next();
    pass.dispose();
  }
  r.dispose();
  console.log("texture bias checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
