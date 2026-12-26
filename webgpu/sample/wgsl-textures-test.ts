// A texture that is handed to a function looks like one that is read directly: to the camera, to the rays of a mirror,
// and to the program that moves the vertices for both.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
// (The types of three.js do not have a texture as a parameter of a function.)
const { cubeTexture, Fn, ivec2, positionLocal, sampler, texture, texture3D, textureLoad, textureSize, uv, vec2, vec3, wgsl, wgslFn } = TSL as any;
type Node = T.Node<"vec3">;

const size = 16;
const paint = (width: number, f: (x: number, y: number) => number[]) => {
  const data = new Uint8Array(width * width * 4);
  for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) data.set([...f(x, y), 255], (y * width + x) * 4);
  return data;
};
function picture(blue: number) {
  const t = new T.DataTexture(paint(size, (x, y) => [x * 16, y * 16, blue]), size, size);
  t.magFilter = T.LinearFilter;
  t.minFilter = T.LinearFilter;
  t.needsUpdate = true;
  return t;
}
/** Each level has a colour of its own. */
function levels() {
  const colors = [[230, 30, 30], [30, 230, 30], [30, 30, 230], [230, 230, 30], [30, 230, 230]];
  const t = new T.DataTexture(paint(size, () => colors[0]!), size, size);
  t.mipmaps = colors.map((c, i) => ({ data: paint(size >> i, () => c), width: size >> i, height: size >> i }));
  t.magFilter = T.LinearFilter;
  t.minFilter = T.LinearMipmapLinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}
function volume() {
  const data = new Uint8Array(4 ** 3 * 4);
  for (let i = 0; i < 64; i++) data.set([(i % 4) * 80, (Math.floor(i / 4) % 4) * 80, Math.floor(i / 16) * 80, 255], i * 4);
  const t = new T.Data3DTexture(data, 4, 4, 4);
  t.magFilter = T.LinearFilter;
  t.minFilter = T.LinearFilter;
  t.needsUpdate = true;
  return t;
}
function cube() {
  const faces = [[230, 30, 30], [30, 230, 30], [30, 30, 230], [230, 230, 30], [30, 230, 230], [230, 30, 230]];
  const t = new T.CubeTexture(faces.map(c => {
    const face = new T.DataTexture(paint(2, () => c), 2, 2);
    face.needsUpdate = true;
    return face;
  }) as unknown as HTMLImageElement[]);
  t.magFilter = t.minFilter = T.LinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

const map = texture(picture(120)), other = texture(picture(20)), steps = texture(levels()), field = texture3D(volume()), sky = cubeTexture(cube());
const read = wgslFn("fn read(map: texture_2d<f32>, s: sampler, p: vec2f) -> vec3f { return textureSampleLevel(map, s, p, 0.0).xyz; }");
const direct = (t: typeof map, p = uv()) => t.sample(p).level(0).xyz;
/** What is handed over, and the same read directly. */
const colors: Record<string, [handed: () => Node, direct: () => Node]> = {
  // Two textures in one function, once as an argument of the other's read. The name of one is that of the parameter.
  read: [
    () => wgslFn(`fn two(map: texture_2d<f32>, s: sampler, other: texture_2d<f32>, t: sampler, p: vec2f) -> vec3f {
      // (A note with a bracket in it, and textureSample(map
      return 0.5 * (textureSampleLevel(map, s, p, 0.0).xyz + textureSampleLevel(other, t, textureSample(map, s, p).yx, 0.0).xyz);
    }`)(texture(map.value).setName("map"), sampler(map), other, sampler(other), uv()),
    () => direct(map).add(direct(other, direct(map).yx)).mul(0.5),
  ],
  texel: [
    () => wgslFn(`fn texel(map: texture_2d<f32>, p: vec2f) -> vec3f {
      return textureLoad(map, vec2u(p * vec2f(textureDimensions(map))), 0).xyz;
    }`)(map, uv()),
    () => textureLoad(map.value, ivec2(uv().mul(vec2(textureSize(map, 0))))).xyz,
  ],
  offset: [
    () => wgslFn(`fn beside(map: texture_2d<f32>, s: sampler, p: vec2f) -> vec3f {
      return textureSampleLevel(map, s, p, 0.0, vec2i(3, 1)).xyz;
    }`)(map, sampler(map), uv().mul(0.5).add(0.1)),
    () => direct(map, uv().mul(0.5).add(0.1).add(vec2(3 / size, 1 / size))),
  ],
  gradient: [
    () => wgslFn(`fn wide(map: texture_2d<f32>, s: sampler, p: vec2f) -> vec3f {
      return textureSampleGrad(map, s, p, vec2f(0.0, 4.0 / ${size}.0), vec2f(1.0 / ${size}.0, 0.0)).xyz;
    }`)(steps, sampler(steps), uv()),
    () => steps.sample(uv()).level(2).xyz,
  ],
  // The function calls another one, and is itself called in a function that has a layout.
  nested: [
    () => {
      const part = wgsl("fn half(x: f32) -> f32 { return x * 0.5; }\nfn part(map: texture_2d<f32>, s: sampler, p: vec2f) -> vec3f { return textureSampleLevel(map, s, vec2f(half(p.x), p.y), 0.0).xyz; }");
      const whole = wgslFn("fn whole(map: texture_2d<f32>, s: sampler, p: vec2f) -> vec3f { return part(map, s, p.yx); }", [part]);
      return Fn(([p]: Node[]) => whole(map, sampler(map), p)).setLayout({ name: "outer", type: "vec3", inputs: [{ name: "p", type: "vec2" }] })(uv());
    },
    () => direct(map, vec2(uv().y.mul(0.5), uv().x)),
  ],
  layout: [
    () => Fn(([t, p]: (typeof map)[]) => t.sample(p).level(0).xyz)
      .setLayout({ name: "layoutRead", type: "vec3", inputs: [{ name: "t", type: "texture" }, { name: "p", type: "vec2" }] })(map, uv()),
    () => direct(map),
  ],
  volume: [
    () => wgslFn(`fn inside(field: texture_3d<f32>, s: sampler, p: vec3f) -> vec3f {
      return textureSampleLevel(field, s, p, 0.0).xyz;
    }`)(field, sampler(field), vec3(uv(), 0.4)),
    () => field.sample(vec3(uv(), 0.4)).level(0).xyz,
  ],
  cube: [
    () => wgslFn(`fn around(sky: texture_cube<f32>, s: sampler, d: vec3f) -> vec3f {
      return textureSampleLevel(sky, s, d, 0.0).xyz;
    }`)(sky, sampler(sky), vec3(uv().x.sub(0.5).mul(4), uv().y.sub(0.5).mul(4), 1)),
    // (three.js turns the direction of its own reads from one hand to the other.)
    () => sky.sample(vec3(uv().x.sub(0.5).mul(-4), uv().y.sub(0.5).mul(4), 1)).level(0).xyz,
  ],
};
const heights: Record<string, [handed: () => Node, direct: () => Node]> = {
  vertices: [() => read(map, sampler(map), uv()), () => direct(map)],
  gathered: [
    () => map.sample(uv()).gather(0).www,
    () => textureLoad(map.value, ivec2(uv().mul(size).sub(0.5).floor().clamp(0, size - 1))).xxx,
  ],
};

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40);
  camera.position.z = 2;
  const scene = new T.Scene();
  scene.add(new T.Mesh(new T.PlaneGeometry(10, 6), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 })));
  // One panel is in front of the camera. The other is behind it, where only the rays of the mirror see it.
  const area = new T.PlaneGeometry(2.4, 2.4, 6, 6), panels = [new T.Mesh(area), new T.Mesh(area)];
  panels[0]!.position.set(-1.5, 0, 1);
  panels[1]!.position.set(1.5, 0, 4);
  scene.add(...panels);
  const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1, diagnostics: true });
  const draw = async (name: string, material: T.MeshBasicNodeMaterial) => {
    await next();
    material.side = T.DoubleSide;
    for (const panel of panels) panel.material = material;
    pass.resetHistory();
    pass.render(scene, camera);
    const s = pass.stats;
    check(s.active && !s.skippedMeshes && !s.partialMaterials && !s.fallbackMaterials, name + " " + JSON.stringify([s, pass.diagnostics]));
    __native.sys.shot(`${__THREERT_SHOT_DIR__}/wgsl-${name}.png`);
  };
  for (const [name, versions] of Object.entries(colors)) for (const [i, color] of versions.entries()) {
    const material = new T.MeshBasicNodeMaterial();
    material.colorNode = color();
    await draw(name + (i ? "-direct" : ""), material);
  }
  for (const [name, versions] of Object.entries(heights)) for (const [i, height] of versions.entries()) {
    const material = new T.MeshBasicNodeMaterial();
    material.colorNode = vec3(uv(), 0.4);
    material.positionNode = positionLocal.mul((height() as unknown as typeof uv).x.mul(0.6).add(0.4));
    await draw(name + (i ? "-direct" : ""), material);
  }
  pass.dispose();
  console.log("handed texture checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
