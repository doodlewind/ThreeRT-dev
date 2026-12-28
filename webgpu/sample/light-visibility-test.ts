// What stands between a surface and a lamp, for each kind of surface and lamp:
// surfaces that light reaches from behind, lamps beyond the traced ones, lamps
// out of reach, and a lamp inside its own bulb.
import * as T from "three/webgpu";
import { float, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
type Options = NonNullable<Parameters<typeof createHybridPass>[1]>;
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const failures: string[] = [];
function check(ok: boolean, what: string) {
  console.log("light", ok ? "ok" : "WRONG", what);
  if (!ok) failures.push(what);
}
const near = (a: number, b: number) => Math.abs(a - b) < 0.02 * Math.max(a, b) + 0.002;

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const n = 80, target = new T.RenderTarget(n, n, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(n, n) });
  const camera = new T.OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
  camera.position.z = 5;
  const plate = new T.PlaneGeometry(4, 4), cube = new T.BoxGeometry(1, 1, 1);
  const base: Options = { shadows: true, denoiser: "off", upscaler: "off", rayScale: 1, aoSamples: 0, shadowSamples: 1, lightRadius: 0 };
  // The mean green value of a square around each place of the picture, in world units.
  const draw = async (scene: T.Scene, places: [number, number][], options: Options = {}, frames = 1, between?: () => void, view: T.Camera = camera) => {
    const pass = createHybridPass(renderer, { ...base, ...options });
    renderer.setRenderTarget(target);
    for (let i = 0; i < frames; i++) {
      await next();
      if (i) between?.();
      pass.render(scene, view);
      if ((!pass.stats.active && pass.stats.rasterReason !== "no-geometry") || pass.stats.skippedMeshes) throw Error("not traced " + JSON.stringify(pass.stats));
    }
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, n, n) as Uint16Array;
    const rays = options.samplingCounters ? (await pass.readSamplingCounters())?.shadowRays ?? -1 : 0;
    renderer.setRenderTarget(null);
    pass.dispose();
    const stride = pixels.length / n / 4;
    return { rays, values: places.map(([x, y]) => {
      const cx = Math.floor((x + 2) / 4 * n), cy = Math.floor((2 - y) / 4 * n);
      let sum = 0;
      for (let j = -2; j < 2; j++) for (let i = -2; i < 2; i++) sum += T.DataUtils.fromHalfFloat(pixels[((cy + j) * stride + cx + i) * 4 + 1]!);
      return sum / 16;
    }) };
  };
  const mesh = (scene: T.Scene, geometry: T.BufferGeometry, material: T.Material, position: [number, number, number]) => {
    const m = new T.Mesh(geometry, material);
    m.position.set(...position);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
    return m;
  };

  // A sheet between the camera and the light. The left half has a box behind it.
  const sss = new T.MeshSSSNodeMaterial({ color: 0x000000, roughness: 1 });
  sss.thicknessColorNode = vec3(1);
  sss.thicknessAmbientNode = float(0.5);
  class Wrap extends T.LightingModel {
    override direct({ lightColor, reflectedLight }: Parameters<T.LightingModel["direct"]>[0]) {
      (reflectedLight.directDiffuse as T.Node<"vec3">).addAssign((lightColor as T.Node<"vec3">).mul(0.25));
    }
  }
  const wrap = new T.MeshStandardNodeMaterial();
  wrap.setupLightingModel = () => new Wrap() as unknown as T.PhysicalLightingModel;
  for (const [name, material] of Object.entries({
    toon: new T.MeshToonMaterial(), "toon node": new T.MeshToonNodeMaterial(), scattering: sss, custom: wrap,
    standard: new T.MeshStandardMaterial(),
  })) for (const kind of ["sun", "lamp"]) for (const denoiser of ["off", "temporal"] as const) {
    const scene = new T.Scene();
    mesh(scene, plate, material, [0, 0, 0]);
    mesh(scene, cube, new T.MeshStandardMaterial(), [-1, 0, -1.5]).scale.set(1.5, 3, 0.2);
    const light = kind === "sun" ? new T.DirectionalLight(0xffffff, 2) : new T.PointLight(0xffffff, 200);
    light.position.set(0.5, 0, -8);
    light.castShadow = true;
    scene.add(light);
    const places: [number, number][] = [[-1, 0], [1, 0]];
    const got = (await draw(scene, places, { denoiser }, denoiser === "off" ? 1 : 8)).values;
    light.castShadow = false;
    const open = (await draw(scene, places)).values;
    const more = [1, 2, 3, 4].map(() => new T.PointLight(0xff0000, 1, 0.1));
    for (const lamp of more) {
      lamp.position.set(0, 0, 9);
      lamp.castShadow = true;
      scene.add(lamp);
    }
    light.castShadow = true;
    // Nothing faces the sheet, so bounced light adds nothing to it. Its filter shares a shader with the masks. Probes send
    // rays to all sides, and a little of what those find on the sheet itself comes back.
    for (const [bounced, options, room] of [["no", { diffuseSamples: 0 }, 0], ["traced", { diffuseSamples: 1, screenProbes: false }, 0],
      ["probed", { diffuseSamples: 1 }, 0.03 * got[1]!]] as [string, Options, number][]) {
      const many = (await draw(scene, places, { denoiser, maxShadowLights: 11, ...options }, denoiser === "off" ? 1 : 8)).values;
      check(many.every((v, i) => near(v, got[i]!) || Math.abs(v - got[i]!) < room), `from behind, among five lights, ${bounced} diffuse: ` + many.map(v => v.toFixed(3)));
    }
    const label = [name, kind, denoiser].join(" ") + " " + got.map(v => v.toFixed(3)) + " open " + open.map(v => v.toFixed(3));
    check(got[0]! < 0.003 && near(got[1]!, open[1]!) && (name === "standard" || open[1]! > 0.02), "from behind: " + label);
  }

  // Five lamps, each with its own spot on the wall and a card in front of it, behind the camera.
  camera.position.z = 1;
  for (const maps of [true, false]) {
    const scene = new T.Scene();
    mesh(scene, plate, new T.MeshStandardMaterial(), [0, 0, 0]);
    const cards = [], lamps: T.PointLight[] = [], places: [number, number][] = [];
    for (let i = 0; i < 5; i++) {
      const x = -1.6 + 0.8 * i;
      cards.push(mesh(scene, cube, new T.MeshStandardMaterial(), [x, 0, 1.2]));
      cards[i]!.scale.set(0.25, 0.25, 0.02);
      const lamp = new T.PointLight(0xffffff, 6 + i, 2.6);
      lamp.position.set(x, 0, 2);
      lamp.castShadow = true;
      lamps.push(lamp);
      places.push([x, 0]);
    }
    // One lamp at a time has light, so that each spot belongs to one lamp.
    renderer.shadowMap.enabled = maps;
    const shadowed: number[] = [], open: number[] = [];
    for (const [i, lamp] of lamps.entries()) {
      scene.add(...lamps);
      for (const other of lamps) other.color.set(other === lamp ? 0xffffff : 0xff0000);
      for (const card of cards) card.castShadow = true;
      shadowed.push((await draw(scene, places)).values[i]!);
      for (const card of cards) card.castShadow = false;
      open.push((await draw(scene, places)).values[i]!);
    }
    renderer.shadowMap.enabled = false;
    const dark = shadowed.filter((v, i) => v < 0.05 * open[i]!).length;
    check(dark === 5, "five lamps, shadow maps " + maps + ": " + shadowed.map(v => v.toFixed(3)) + " open " + open.map(v => v.toFixed(3)));
  }

  // The lamps that count most change with the view. No material is built again, no lamp draws a map, and a surface that
  // reads no traced shadows still has all the maps.
  {
    const scene = new T.Scene(), lamps: T.PointLight[] = [], places: [number, number][] = [];
    mesh(scene, plate, new T.MeshStandardMaterial(), [0, 0, 0]);
    for (let i = 0; i < 5; i++) {
      const x = -1.6 + 0.8 * i, lamp = new T.PointLight(0xffffff, 6, 1);
      mesh(scene, cube, new T.MeshStandardMaterial(), [x, 0, 0.5]).scale.set(0.1, 0.1, 0.02);
      lamp.position.set(x, 0, 0.7);
      lamp.shadow.camera.near = 0.05;
      lamp.castShadow = true;
      scene.add(lamp);
      lamps.push(lamp);
      places.push([x, 0], [x, 0.4]);
    }
    const glass = mesh(scene, plate, new T.MeshStandardMaterial({ transparent: true, opacity: 1 }), [0, 0, 0.05]);
    camera.position.z = 0.4;
    renderer.shadowMap.enabled = true;
    let builds = 0;
    // The first map of a lamp may build the material that casters have in it.
    renderer.debug.onNodeBuilderCreated = builder => { if (builder.object.receiveShadow && builder.renderer.getRenderTarget() === target) builds++; };
    const near = (frame: number) => lamps.forEach((lamp, i) => {
      lamp.intensity = (i + frame) % 5 < 3 ? 6 : 0.5;
      lamp.shadow.needsUpdate = true;
    });
    const maps: number[] = [], rebuilt: number[] = [];
    const pass = createHybridPass(renderer, base);
    renderer.setRenderTarget(target);
    for (const [step, through] of [false, false, false, true, true].entries()) {
      glass.visible = through;
      await next();
      near(step);
      builds = 0;
      pass.render(scene, camera);
      rebuilt.push(builds);
      maps.push(lamps.filter(lamp => !lamp.shadow.needsUpdate).length);
      const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, n, n) as Uint16Array;
      const at = ([x, y]: [number, number]) => T.DataUtils.fromHalfFloat(
        pixels[(Math.floor((2 - y) / 4 * n) * (pixels.length / n / 4) + Math.floor((x + 2) / 4 * n)) * 4 + 1]!);
      const values = places.map(at);
      check(values.every((v, i) => i % 2 ? v > 0.01 : v < 0.003), "traded " + step + ": " + values.map(v => v.toFixed(3)));
    }
    renderer.setRenderTarget(null);
    pass.dispose();
    renderer.debug.onNodeBuilderCreated = null as never;
    camera.position.z = 1;
    renderer.shadowMap.enabled = false;
    check(rebuilt[1] === 0 && rebuilt[2] === 0 && rebuilt[4] === 0, "materials built per view: " + rebuilt);
    check("" + maps === "0,0,0,5,5", "shadow maps drawn per view: " + maps);
  }

  // The same rays for every surface whose lighting ends where the light does.
  {
    const rays: Record<string, number> = {};
    for (const [name, material] of Object.entries({
      standard: new T.MeshStandardMaterial(), lambert: new T.MeshLambertMaterial(), phong: new T.MeshPhongMaterial(),
      "lambert node": new T.MeshLambertNodeMaterial(), "phong node": new T.MeshPhongNodeMaterial(),
    })) {
      const scene = new T.Scene();
      mesh(scene, plate, new T.MeshStandardMaterial(), [0, 0, 0]);
      mesh(scene, cube, material, [1.5, 1.5, 0.1]).scale.set(0.2, 0.2, 0.2);
      const lamp = new T.PointLight(0xffffff, 6, 0.8);
      lamp.position.set(-1, -1, 0.5);
      lamp.castShadow = true;
      scene.add(lamp);
      rays[name] = (await draw(scene, [[0, 0]], { denoiser: "temporal", samplingCounters: true }, 2)).rays;
    }
    const total = 2 * n * n;
    check(rays.standard! > 0 && rays.standard! < total * 0.6 && Object.values(rays).every(r => Math.abs(r - rays.standard!) < 0.01 * total),
      "rays with one more surface: " + JSON.stringify(rays));
  }

  // A lamp in a bulb of its own size, one in a box a little larger, and a mirror's view of the first.
  // From far away the depth is coarse, and the rays start well above the wall.
  const far = new T.PerspectiveCamera(T.MathUtils.radToDeg(2 * Math.atan(2 / 300)), 1, 0.1, 1000);
  far.position.z = 300;
  for (const [name, size, radius, view] of [
    ["bulb", 0.05, 0.06, camera], ["bulb", 0.05, 0.06, far], ["box", 0.2, 0.06, camera], ["box", 0.2, 0.06, far], ["point", 0.05, 0, camera],
  ] as const) {
    const scene = new T.Scene();
    mesh(scene, plate, new T.MeshStandardMaterial(), [0, 0, 0]);
    const shell = mesh(scene, name === "box" ? cube : new T.SphereGeometry(1, 24, 16), new T.MeshStandardMaterial(), [0, 0, 1.5]);
    shell.scale.setScalar(size);
    const lamp = new T.PointLight(0xffffff, 6);
    lamp.position.set(0, 0, 1.5);
    lamp.castShadow = true;
    scene.add(lamp);
    const places: [number, number][] = [[1, 1], [-1, 0.5]];
    const options: Options = { lightRadius: radius, shadowSamples: 8 };
    const got = (await draw(scene, places, options, 1, undefined, view)).values;
    shell.castShadow = false;
    const open = (await draw(scene, places, options, 1, undefined, view)).values;
    const free = got.every((v, i) => near(v, open[i]!)), shut = got.every(v => v < 0.003);
    check(name === "bulb" ? free : shut, "lamp in a " + name + (view === far ? " far away " : " ") + got.map(v => v.toFixed(3)) + " open " + open.map(v => v.toFixed(3)));
  }
  // The same bulb in a mirror. The camera looks at the mirror only, and the wall it shows is behind the camera.
  {
    const scene = new T.Scene();
    mesh(scene, plate, new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }), [0, 0, 0]);
    mesh(scene, plate, new T.MeshStandardMaterial(), [0, 0, 5]).rotation.y = Math.PI;
    const shell = mesh(scene, new T.SphereGeometry(0.05, 24, 16), new T.MeshStandardMaterial(), [0, 0, 3]);
    const lamp = new T.PointLight(0xffffff, 20);
    lamp.position.set(0, 0, 3);
    lamp.castShadow = true;
    scene.add(lamp);
    const options: Options = { lightRadius: 0.06, reflectionSamples: 1 }, places: [number, number][] = [[1, 1], [-1, 0.5]];
    const got = (await draw(scene, places, options)).values;
    shell.castShadow = false;
    const open = (await draw(scene, places, options)).values;
    check(open.every((v, i) => v > 0.05 && near(v, got[i]!)), "bulb in a mirror " + got.map(v => v.toFixed(3)) + " open " + open.map(v => v.toFixed(3)));
  }
  if (failures.length) throw Error(failures.length + " light checks failed");
  console.log("light visibility checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
