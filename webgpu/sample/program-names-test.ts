// Structs, variables from outside of a function, and names that several programs use: each material looks like one that
// computes the same without them. All are in one scene, since the programs of a scene share their modules.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
// (The types of three.js do not have the members of a struct.)
const { Fn, float, If, positionLocal, struct, uv, vec2, vec3, vec4, wgslFn } = TSL as any;
type Node = any;

const inputs = [{ name: "k", type: "float" }];
const color = () => vec3(uv(), 0.4);
const cut = () => uv().y.add(0.3);
const Motion = struct({ tall: "float", b: "float" }, "Motion");

/** The slots of a material, written with what is tested, and directly. */
type Slots = Record<string, Node>;
const surfaces: [written: () => Slots, direct: () => Slots][] = [
  // The name of a struct is that of one of its members, and of a struct in the shaders of the rays.
  [
    () => {
      const Material = struct({ Material: "vec3", b: "float" }, "Material");
      const both = Fn(() => {
        const s = Material(color(), 0.5).toVar();
        If(uv().x.greaterThan(0.5), () => { s.get("b").assign(0.9); });
        return vec4(s.get("Material").mul(s.get("b")), cut());
      })();
      return { colorNode: both.xyz, opacityNode: both.w };
    },
    () => ({ colorNode: color().mul(uv().x.greaterThan(0.5).select(0.9, 0.5)), opacityNode: cut() }),
  ],
  // Without a name, a struct has the same one in each program. With one, it can be the type of a function.
  [
    () => {
      const Part = struct({ a: "vec3", b: "float" }), Shade = struct({ a: "vec2", b: "float" }, "Shade");
      const shade = Fn(([k]: Node[]) => Shade(vec2(k, 0.4), k.mul(0.5))).setLayout({ name: "shade", type: "Shade", inputs });
      return {
        colorNode: Fn(() => {
          const s = shade(uv().x).toVar(), part = Part(vec3(s.get("a"), s.get("b")), 0.5).toVar();
          return part.get("a").mul(part.get("b"));
        })(),
      };
    },
    () => ({ colorNode: vec3(uv().x, 0.4, uv().x.mul(0.5)).mul(0.5) }),
  ],
  // A function changes a variable of its caller.
  [
    () => ({
      colorNode: Fn(() => {
        const v = color().toVar();
        const add = Fn(([k]: Node[]) => { v.x.addAssign(k); return v.x; }).setLayout({ name: "add", type: "float", inputs });
        const x = add(float(0.2)).toVar();
        return vec3(v.y, x.mul(0.5), v.x);
      })(),
    }),
    () => ({ colorNode: vec3(uv().y, uv().x.add(0.2).mul(0.5), uv().x.add(0.2)) }),
  ],
  // Two slots use a variable from outside of all functions.
  [
    () => {
      const v = vec3(uv(), 0.4).toVar();
      const scaled = Fn(([k]: Node[]) => v.mul(k)).setLayout({ name: "scaled", type: "vec3", inputs });
      return { colorNode: scaled(float(0.8)), opacityNode: scaled(float(1.6)).y };
    },
    () => ({ colorNode: color().mul(0.8), opacityNode: uv().y.mul(1.6) }),
  ],
  // The names of these two are the same, and two of them are names in the shaders of the rays.
  [
    () => ({
      colorNode: wgslFn("fn tone(p: vec2f) -> vec3f { let a = Pair(m * p, SCALE); return vec3f(a.p, a.b); }\nstruct Pair { p: vec2f, b: f32 }\nconst SCALE = 0.7;\nconst m = mat2x2f(0.8, 0.1, -0.1, 0.8);")(uv()),
    }),
    () => ({ colorNode: vec3(uv().x.mul(0.8).sub(uv().y.mul(0.1)), uv().x.mul(0.1).add(uv().y.mul(0.8)), 0.7) }),
  ],
  [
    () => ({
      colorNode: wgslFn("fn tone(p: vec2f) -> vec3f { let a = Pair(0.2, vec3f(p, SCALE)); return a.p * m + vec3f(a.b, 0.0, 0.0); }\nstruct Pair { b: f32, p: vec3f }\nconst SCALE = 0.3;\nconst m = 0.6;")(uv()),
    }),
    () => ({ colorNode: vec3(uv(), 0.3).mul(0.6).add(vec3(0.2, 0, 0)) }),
  ],
  // Two functions of one material have the same name, and so have two of its variables and values of the rays.
  [
    () => ({
      colorNode: Fn(() => {
        const m = wgslFn("fn same(p: vec2f) -> vec3f { return vec3f(p, 0.4); }")(uv()).toVar("m"), hit = float(0.5).toVar("hit");
        return m.mul(hit).add(vec3(uv().yx, 0.2).mul(0.5));
      })(),
      opacityNode: wgslFn("fn same(p: vec2f) -> f32 { return p.y + 0.3; }")(uv()),
    }),
    () => ({ colorNode: color().mul(0.5).add(vec3(uv().yx, 0.2).mul(0.5)), opacityNode: cut() }),
  ],
  // The program that moves the vertices.
  [
    () => ({
      colorNode: color(),
      positionNode: Fn(() => {
        const s = Motion(uv().x, 0.4).toVar();
        const height = Fn(([k]: Node[]) => s.get("tall").mul(k).add(s.get("b"))).setLayout({ name: "height", type: "float", inputs });
        return positionLocal.mul(vec3(1, height(float(0.6)), 1));
      })(),
    }),
    () => ({ colorNode: color(), positionNode: positionLocal.mul(vec3(1, uv().x.mul(0.6).add(0.4), 1)) }),
  ],
];
/** The programs of a particle. */
const effect: [written: () => Slots, direct: () => Slots] = [
  () => ({
    colorNode: color(),
    scaleNode: Fn(() => {
      const s = Motion(0.5, 0.4).toVar();
      return Fn(([k]: Node[]) => s.get("tall").mul(k)).setLayout({ name: "height", type: "float", inputs })(float(1.6));
    })(),
  }),
  () => ({ colorNode: color(), scaleNode: float(0.8) }),
];

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40);
  camera.position.z = 2;
  const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1, diagnostics: true });
  const area = new T.PlaneGeometry(0.95, 1.15, 6, 6);
  for (const [version, name] of ["written", "direct"].entries()) {
    const scene = new T.Scene();
    scene.add(new T.Mesh(new T.PlaneGeometry(10, 6), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 })));
    // The camera sees those on the left. The ones on the right are behind it, where only the rays of the mirror see them.
    const place = (object: T.Object3D, i: number) => {
      const x = (i % 3) * 1.05 - 2.65, y = 1.3 - Math.floor(i / 3) * 1.3;
      const other = object.clone();
      object.position.set(x, y, 1);
      other.position.set(x + 3.2, y, 4);
      scene.add(object, other);
    };
    for (const [i, slots] of surfaces.entries()) {
      const material = new T.MeshBasicNodeMaterial({ side: T.DoubleSide, alphaTest: 0.5 });
      place(new T.Mesh(area, Object.assign(material, slots[version]!())), i);
    }
    const sprite = new T.Sprite(Object.assign(new T.SpriteNodeMaterial({ depthWrite: true }), effect[version]!()));
    sprite.userData.threeRTEffect = true;
    place(sprite, surfaces.length);
    await next();
    pass.resetHistory();
    pass.render(scene, camera);
    const s = pass.stats;
    check(s.active && !s.skippedMeshes && !s.partialMaterials && !s.fallbackMaterials, name + " " + JSON.stringify([s, pass.diagnostics]));
    __native.sys.shot(`${__THREERT_SHOT_DIR__}/names-${name}.png`);
  }
  pass.dispose();
  console.log("program name checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
