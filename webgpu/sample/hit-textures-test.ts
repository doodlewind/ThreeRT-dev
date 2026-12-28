// Layers, integers, depths, four texels at once and texels by their index look the same to the camera and to the rays of
// a mirror, and the same as values that need no such texture.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
// (The types of three.js know neither layers nor the comparison of a depth.)
const { cubeTexture, depth, float, Fn, instanceIndex, int, ivec2, ivec3, sampler, storageTexture, texture, texture3D, textureLoad, textureSize, textureStore, uint, uv, uvec2, vec2, vec3, vec4, wgslFn } = TSL as any;
type Node = any;

// Every texture has N x N texels, and a panel for each of its four layers.
const N = 8, count = 4, id = instanceIndex, layer = () => int(id);
const cell = () => uv().mul(N).floor();
/** What stands in a texel, as bytes and as an expression. */
const bytes = (x: number, y: number, z: number) => [x * 36, y * 36, z * 80, (x + y + z) % 2 * 255];
const look = (t: Node, z: Node = float(id)) => vec3(t.mul(36), z.mul(80)).div(255);
type Made = Uint8Array | Uint32Array | Int32Array | Float32Array;
function filled<A extends Made>(Kind: new (n: number) => A, layers: number, of: typeof bytes = bytes) {
  const data = new Kind(N * N * layers * 4);
  for (let z = 0, at = 0; z < layers; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) for (const v of of(x, y, z)) data[at++] = v;
  return data;
}
const ready = <X extends T.Texture>(t: X, more: Partial<X> = {}) => Object.assign(t, more, { needsUpdate: true });
const integers = { format: T.RGBAIntegerFormat, type: T.UnsignedIntType }, signed = { format: T.RGBAIntegerFormat, type: T.IntType };
const linear = { minFilter: T.LinearFilter, magFilter: T.LinearFilter } as const;

const layers = ready(new T.DataArrayTexture(filled(Uint8Array, count), N, N, count));
const others = ready(new T.DataArrayTexture(filled(Uint8Array, count, (x, y, z) => bytes(y, x, 3 - z)), N, N, count));
const smooth = ready(new T.DataArrayTexture(filled(Uint8Array, count), N, N, count), linear);
const flat = ready(new T.DataTexture(filled(Uint8Array, 1), N, N), linear);
const counts = ready(new T.DataTexture(filled(Uint32Array, 1), N, N), integers);
const below = ready(new T.DataTexture(filled(Int32Array, 1, (x, y, z) => bytes(-x, -y, z)), N, N), signed);
const countLayers = ready(new T.DataArrayTexture(filled(Uint32Array, count), N, N, count), integers as object);
const countVolume = ready(new T.Data3DTexture(filled(Int32Array, count), N, N, count), signed as object);
const floats = ready(new T.DataTexture(filled(Float32Array, 1, (x, y, z) => bytes(x, y, z).map(v => v / 255)), N, N), { type: T.FloatType, ...linear });
const written = new T.StorageTexture(N, N);
const write = Fn(() => { textureStore(written, uvec2(id.mod(N), id.div(N)), vec4(look(vec2(id.mod(N), id.div(N)), float(2)), 1)).toWriteOnly(); })().compute(N * N);

// Noise with all its levels, as layers and as a texture for each.
const S = 64, grain = Uint8Array.from({ length: S * S * 4 * count }, (_, i) => Math.imul(i + 1, 2654435761) >>> 24);
const mips = { generateMipmaps: true, minFilter: T.LinearMipmapLinearFilter, magFilter: T.LinearFilter, wrapS: T.RepeatWrapping, wrapT: T.RepeatWrapping } as const;
const grains = ready(new T.DataArrayTexture(grain, S, S, count), mips);
const sheets = Array.from({ length: count }, (_, i) => ready(new T.DataTexture(grain.slice(i * S * S * 4, (i + 1) * S * S * 4), S, S), mips));
const sheet = (read: (t: T.Texture) => Node) => sheets.map((t, i) => read(t).xyz.mul(float(id.equal(uint(i))))).reduce((a, b) => a.add(b));

// Targets that a renderer has drawn into: layers, texels, and the depth of a leaning plane.
const near = (compareFunction: T.TextureComparisonFunction | null) => Object.assign(new T.DepthTexture(N, N), { compareFunction });
const target = (more: object = {}) => new T.RenderTarget(N, N, { minFilter: T.NearestFilter, magFilter: T.NearestFilter, ...more });
const drawn = [target(), target()], stack = target({ depth: count });
const deep = target({ depthTexture: near(null) }), compared = target({ depthTexture: near(T.LessEqualCompare) });
const room = new T.CubeRenderTarget(32, { type: T.HalfFloatType, minFilter: T.NearestFilter, magFilter: T.NearestFilter });
room.depthTexture = Object.assign(new T.CubeDepthTexture(32), { compareFunction: T.LessEqualCompare }) as unknown as T.DepthTexture;
const slope = (t: Node) => t.x.add(0.5).div(N).mul(0.6).add(t.y.add(0.5).div(N).mul(0.2)).add(0.1);
/** The row of a target counts from the top. */
const turned = () => vec2(cell().x, float(N - 1).sub(cell().y));

const functions = wgslFn(`fn read(p: vec2f, i: i32, layers: texture_2d_array<f32>, s: sampler, counts: texture_2d<u32>, depth: texture_depth_2d) -> vec3f {
  let size = textureDimensions(layers);
  let texel = min(vec2u(p * vec2f(size)), size - 1u);
  let four = textureGather(1, layers, s, p, i);
  return vec3f(textureSampleLevel(layers, s, (floor(p * vec2f(size)) + 0.5) / vec2f(size), i, 0.0).x, f32(textureLoad(counts, texel, 0).y) / 255.0, textureLoad(depth, texel, 0))
    * f32(textureNumLayers(layers)) * 0.25 + four.xyz * 0.0;
}`);

/** The four texels that a filter would take, in the order in which they are gathered. (A panel has 110 pixels, of which 14
 * lie in a texel then, and none right between two.) */
const inner = () => uv().mul(110 / 112);
const corners = () => {
  const from = inner().mul(N).sub(0.5).floor(), to = from.add(1).min(N - 1), low = from.max(0);
  return { x: vec3(low.x, to.x, to.x), y: vec3(to.y, to.y, low.y) };
};
const gathered = () => vec3(corners().x.mul(0.6).add(corners().y.mul(0.4))).mul(36 / 255);
const four = (t: Node) => t.gather(0).xyz.mul(0.6).add(t.gather(1).xyz.mul(0.4));
const wide = () => uv().mul(vec2(9, 14));

/** A colour from a texture, and the same without. */
const colors: Record<string, [read: () => Node, plain: () => Node]> = {
  layers: [() => texture(layers, uv()).depth(layer()).xyz, () => look(cell())],
  "layers-loaded": [() => textureLoad(layers, ivec2(cell())).depth(layer()).xyz, () => look(cell())],
  "layers-gathered": [() => four(texture(smooth, inner()).depth(layer())), gathered],
  "layers-far": [() => texture(grains, wide()).depth(layer()).xyz, () => sheet(t => texture(t, wide()))],
  "layers-level": [() => texture(grains, uv()).depth(layer()).level(float(2)).xyz, () => sheet(t => texture(t, uv()).level(float(2)))],
  "layers-shifted": [() => texture(grains, uv().mul(0.2)).depth(layer()).offset(ivec2(3, 1)).xyz, () => sheet(t => texture(t, uv().mul(0.2).add(vec2(3, 1).div(S))))],
  "layers-drawn": [() => texture(stack.texture, uv()).depth(layer()).xyz, () => look(turned())],
  integers: [
    () => vec3(texture(counts, uv()).xyz).add(vec3(texture(below, uv()).xyz)).add(vec3(texture(countLayers, uv()).depth(layer()).xyz)).div(255),
    () => look(cell()),
  ],
  "integers-volume": [() => vec3(texture3D(countVolume).load(ivec3(cell(), id)).xyz).div(255), () => look(cell())],
  depths: [() => vec3(texture(deep.depthTexture, uv()).x, textureLoad(deep.depthTexture, ivec2(cell())).x, 0), () => vec3(slope(turned()), slope(turned()), 0)],
  "depths-compared": [
    () => vec3(texture(compared.depthTexture, uv()).compare(float(id).mul(0.15).add(0.31))),
    () => vec3(slope(turned()).greaterThanEqual(float(id).mul(0.15).add(0.31))),
  ],
  "depths-gathered": [() => texture(deep.depthTexture, inner()).gather().xyz, () => {
    const { x, y } = corners(), at = (i: string) => slope(vec2(x[i], float(N - 1).sub(y[i])));
    return vec3(at("x"), at("y"), at("z"));
  }],
  // (Rays filter the colours of a cube, so they are taken in the middle of a texel.)
  "depths-cube": [
    () => vec3(cubeTexture(room.depthTexture, vec3(uv().mul(2).sub(1), 1)).compare(float(id).mul(0.1).add(0.6))),
    () => vec3(cubeTexture(room.texture, vec3(uv().mul(32).floor().add(0.5).div(16).sub(1), 1), 0).x.greaterThanEqual(float(id).mul(0.1).add(0.6))),
  ],
  gathered: [() => four(texture(flat, inner())), gathered],
  written: [() => textureLoad(written, ivec2(cell())).xyz, () => look(cell(), float(2))],
  stored: [() => textureLoad(storageTexture(written).toReadOnly(), uvec2(cell())).xyz, () => look(cell(), float(2))],
  drawn: [() => textureLoad(drawn[0]!.texture, ivec2(uv().mul(vec2(textureSize(texture(drawn[0]!.texture)))))).xyz, () => look(turned(), float(0))],
  floats: [() => texture(floats, uv()).xyz.add(textureLoad(floats, ivec2(cell())).xyz).mul(0.5), () => look(cell(), float(0))],
  functions: [
    () => functions(uv(), layer(), texture(smooth), sampler(smooth), texture(counts), texture(deep.depthTexture)),
    () => vec3(cell().mul(36 / 255), slope(turned())),
  ],
};

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  // Some devices do not filter 32-bit floats. Then a shader reads the nearest texel.
  const { features } = (renderer.backend as unknown as { device: GPUDevice }).device, has = features.has.bind(features);
  Object.defineProperty(features, "has", { value: (name: string) => name !== "float32-filterable" && has(name) });
  check(!renderer.hasFeature("float32-filterable"), "the device filters");
  renderer.compute(write);
  const paint = (color: Node, z = 0) => {
    const material = new T.MeshBasicNodeMaterial({ side: T.DoubleSide });
    material.colorNode = color;
    const plane = new T.PlaneGeometry(1, 1).translate(0.5, 0.5, 0), p = plane.getAttribute("position");
    for (let i = 0; z && i < p.count; i++) p.setZ(i, -0.1 - 0.6 * p.getX(i) - 0.2 * p.getY(i));
    return new T.Scene().add(new T.Mesh(plane, material));
  };
  const flatCamera = new T.OrthographicCamera(0, 1, 1, 0, 0, 1), draws: [T.RenderTarget, T.Scene, number?][] = [
    [drawn[0]!, paint(look(cell(), float(0)))], [drawn[1]!, paint(look(cell(), float(3)))], [deep, paint(vec3(1), 1)], [compared, paint(vec3(1), 1)],
    ...Array.from({ length: count }, (_, i) => [stack, paint(look(cell(), float(i))), i] as [T.RenderTarget, T.Scene, number])];
  for (const [t, scene, at] of draws) {
    renderer.setRenderTarget(t, at);
    renderer.render(scene, flatCamera);
  }
  renderer.setRenderTarget(null);
  const walls = new T.MeshBasicNodeMaterial({ side: T.DoubleSide });
  walls.colorNode = vec3(depth);
  new T.CubeCamera(0.1, 1, room).update(renderer, new T.Scene().add(new T.Mesh(new T.BoxGeometry(1, 0.5, 0.7), walls)));

  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40);
  camera.position.z = 2;
  const scene = new T.Scene();
  scene.add(new T.Mesh(new T.PlaneGeometry(10, 6), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 })));
  // Four quads are in front of the camera. The same are behind it, where only the rays of the mirror see them.
  const area = new T.PlaneGeometry(1.1, 1.1);
  const panels = [new T.InstancedMesh(area, undefined, count), new T.InstancedMesh(area, undefined, count)];
  for (const panel of panels) for (let i = 0; i < count; i++) panel.setMatrixAt(i, new T.Matrix4().makeTranslation(i % 2 * 1.2 - 0.6, Math.floor(i / 2) * 1.2 - 0.6, 0));
  panels[0]!.position.set(-1.5, 0, 1);
  panels[1]!.position.set(1.5, 0, 4);
  scene.add(...panels);
  const options = { shadows: false, aoSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1, diagnostics: true } as const;
  const pass = createHybridPass(renderer, options);
  const draw = async (name: string) => {
    await next();
    pass.resetHistory();
    pass.render(scene, camera);
    __native.sys.shot(`${__THREERT_SHOT_DIR__}/hit-${name}.png`);
    return pass.stats;
  };
  const complete = (name: string, s: typeof pass.stats) => check(s.active && !s.skippedMeshes && !s.partialMaterials && !s.fallbackMaterials && !s.skippedTextures,
    name + " " + JSON.stringify([s, pass.diagnostics]));
  const cover = (color: Node, more: Partial<T.MeshBasicNodeMaterial> = {}) => {
    const material = Object.assign(new T.MeshBasicNodeMaterial(), { side: T.DoubleSide, colorNode: color, ...more });
    for (const panel of panels) panel.material = material;
    return material;
  };
  for (const [name, versions] of Object.entries(colors)) for (const [i, color] of versions.entries()) {
    cover(color());
    complete(name, await draw(name + (i ? "-plain" : "")));
  }

  // Holes that a layer has.
  for (const plain of [false, true]) {
    const holes = plain ? cell().x.add(cell().y).add(float(id)).mod(2) : texture(layers, uv()).depth(layer()).w;
    cover(look(cell()), { opacityNode: holes, alphaTest: 0.5 });
    complete("holes", await draw("holes" + (plain ? "-plain" : "")));
  }

  // The same program reads another texture from one frame to the next.
  const source = texture(layers, uv()).depth(layer()), texels = textureLoad(drawn[0]!.texture, ivec2(cell()));
  cover(source.xyz.mul(0.5).add(texels.xyz.mul(0.5)));
  complete("swapped", await draw("swapped-before"));
  source.value = others;
  texels.value = drawn[1]!.texture;
  complete("swapped", await draw("swapped"));
  cover(look(cell().yx, float(3).sub(float(id))).mul(0.5).add(look(turned(), float(3)).mul(0.5)));
  complete("swapped", await draw("swapped-plain"));

  // Each particle has a layer of its own.
  cover(look(cell()));
  complete("particles", await draw("particles-plain"));
  const cloud = new T.SpriteNodeMaterial();
  cloud.positionNode = vec3(float(id.mod(2)).mul(1.2).sub(0.6), float(id.div(2)).mul(1.2).sub(0.6), 0);
  cloud.scaleNode = float(1.1);
  cloud.colorNode = texture(layers, uv()).depth(layer()).xyz;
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

  // More of them than all shaders can have leave some materials without theirs, and the view with its rays.
  const crowd = Array.from({ length: 12 }, (_, i) => {
    const material = new T.MeshBasicNodeMaterial();
    material.colorNode = texture(ready(new T.DataArrayTexture(filled(Uint8Array, 2), N, N, 2)), uv()).depth(int(1)).xyz;
    const tile = new T.Mesh(new T.PlaneGeometry(0.3, 0.3), material);
    tile.position.set((i % 6 - 2.5) * 0.4, (Math.floor(i / 6) - 0.5) * 0.4, 1);
    scene.add(tile);
    return tile;
  });
  const s = await draw("crowd");
  check(s.active && !s.skippedMeshes && s.skippedTextures, "crowd " + JSON.stringify(s));
  console.log("materials without their textures", s.partialMaterials + s.fallbackMaterials);
  scene.remove(...crowd);

  pass.dispose();
  console.log("hit texture checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
