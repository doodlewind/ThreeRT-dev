// One program that does not compile for rays must cost its own material, light or mesh, and nothing else. All of them
// stand behind the camera, where only the rays of a mirror see them, next to a panel that has nothing wrong.
import * as T from "three/webgpu";
import { Fn, positionLocal, positionWorld, uv, vec3, vec4, wgslFn } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

/** The camera has a good node, and rays have one that no compiler takes. */
let programs = 0, healthy = false;
function broken(good: T.Node<"vec3">): T.Node<"vec3"> {
  if (healthy) return good;
  const bad = wgslFn(`fn broken${programs++}() -> vec3f { return missing; }`)();
  return Fn((_: unknown, builder: T.NodeBuilder) => ("hybrid" in builder ? bad : good))() as unknown as T.Node<"vec3">;
}

class Field extends T.Light {
  constructor(readonly color3: T.Node<"vec3">) { super(); this.name = "bad"; }
}
class FieldNode extends T.AnalyticLightNode<Field> {
  override setup(builder: T.NodeBuilder) {
    (builder.context as unknown as { irradiance: T.Node<"vec3"> }).irradiance.addAssign(this.light!.color3);
    return null;
  }
}

const area = new T.PlaneGeometry(2.4, 2.4, 8, 8);
const mesh = (material: T.Material, geometry: T.BufferGeometry = area) => {
  const o = new T.Mesh(geometry, material);
  material.name = "bad";
  material.side = T.DoubleSide;
  o.position.set(1.5, 0, 4);
  o.castShadow = true;
  return o;
};
const green = vec3(0.1, 0.8, 0.2);
/** What is wrong, what rays see instead, and what the statistics say of it. */
const cases: Record<string, { bad(): T.Object3D; instead(): T.Object3D | null; fallback?: number; skipped?: number; volumes?: number; partial?: boolean }> = {
  unlit: {
    bad: () => { const m = new T.MeshBasicNodeMaterial(); m.colorNode = broken(green); return mesh(m); },
    instead: () => mesh(new T.MeshBasicMaterial({ color: 0 })),
    fallback: 1,
  },
  lit: {
    bad: () => { const m = new T.MeshStandardNodeMaterial({ color: 0x3060ff }); m.colorNode = broken(green); return mesh(m); },
    instead: () => mesh(new T.MeshStandardMaterial({ color: 0x3060ff })),
    fallback: 1,
  },
  cutout: {
    bad: () => { const m = new T.MeshBasicNodeMaterial({ alphaTest: 0.5 }); m.opacityNode = broken(vec3(uv().x)).x; return mesh(m); },
    instead: () => null,
    skipped: 1,
  },
  vertices: {
    bad: () => { const m = new T.MeshBasicNodeMaterial({ color: 0x30ff60 }); m.positionNode = positionLocal.add(broken(vec3(0, uv().x, 0))); return mesh(m); },
    instead: () => null,
    skipped: 1,
  },
  shadow: {
    bad: () => { const m = new T.MeshStandardNodeMaterial(); m.castShadowPositionNode = positionLocal.add(broken(vec3(0, 1, 0))); return mesh(m); },
    instead: () => mesh(new T.MeshStandardMaterial()),
  },
  particles: {
    bad: () => {
      const m = new T.SpriteNodeMaterial({ transparent: true, depthWrite: false });
      m.colorNode = vec4(broken(green), 1);
      m.name = "bad";
      const o = new T.Sprite(m);
      o.position.set(1.5, 0, 4);
      return o;
    },
    instead: () => null,
    skipped: 1,
  },
  volume: {
    bad: () => {
      const m = new T.VolumeNodeMaterial();
      m.steps = 8;
      m.scatteringNode = () => broken(vec3(1));
      return mesh(m, new T.BoxGeometry(2, 2, 1));
    },
    instead: () => null,
    volumes: 1,
  },
  light: { bad: () => new Field(broken(green)), instead: () => null, partial: true },
};

async function main() {
  Field.registerNode(FieldNode);
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 20);
  camera.position.z = 2;
  const messages: string[] = [], { error } = console;
  console.error = (...args: unknown[]) => { messages.push(args.join(" ")); };
  const only = [...new URLSearchParams(location.search).keys()];
  for (const [name, { bad, instead, fallback = 0, skipped = 0, volumes = 0, partial = false }] of Object.entries(cases)) {
    if (only.length && !only.includes(name)) continue;
    const scene = new T.Scene();
    scene.background = new T.Color(0x203040);
    const mirror = new T.Mesh(new T.PlaneGeometry(9, 6), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.03 }));
    mirror.receiveShadow = true;
    const paint = new T.MeshStandardNodeMaterial({ side: T.DoubleSide });
    paint.colorNode = vec3(1, uv().x, 0.1).mul(positionWorld.y.mul(0.2).add(0.8));
    const good = new T.Mesh(area, paint);
    good.position.set(-1.5, 0, 4);
    good.castShadow = true;
    const sun = new T.DirectionalLight(0xffffff, 2);
    sun.position.set(-0.5, 0.4, 10);
    sun.castShadow = true;
    const fill = new T.AmbientLight(0xffffff, 1);
    scene.add(mirror, good, sun, fill);
    // The shape of a shadow shows on a wall that takes light, not on a mirror.
    if (name === "shadow") mirror.material = new T.MeshStandardMaterial();
    const options = { denoiser: "off", rayScale: 1, shadows: true, aoSamples: 0, diffuseSamples: 0, reflectionSamples: 1, lightRadius: 0,
      effects: "world", diagnostics: true } as const;
    for (const path of ["reference", "draw", "prepared", "background"]) {
      messages.length = 0;
      const object = path === "reference" ? instead() : bad();
      if (object) scene.add(object);
      const pass = createHybridPass(renderer, { ...options, backgroundCompile: path === "background" });
      const where = `${name} ${path} `;
      if (path === "prepared") {
        await pass.compileAsync(scene, camera);
        check(!pass.stats.active, where + "drew");
      }
      let frames = 0;
      if (path === "background") await new Promise<void>((done, fail) => {
        void renderer.setAnimationLoop(() => {
          try {
            pass.render(scene, camera);
            const { active, rasterReason } = pass.stats;
            check(active || rasterReason === "pipeline-compiling", where + rasterReason);
            if (!active && ++frames < 600) return;
            check(active, where + "never traced");
            void renderer.setAnimationLoop(null);
            done();
          } catch (e) { fail(e); }
        });
      });
      await next();
      pass.render(scene, camera);
      const { stats } = pass, said = JSON.stringify([stats, messages, pass.diagnostics?.draws]);
      check(stats.active, where + said);
      // Without a whole object the first draw can need another layout than the prepared one.
      if (path === "prepared" && fallback) check(stats.pipelineSource === "compileAsync", where + "compiled again " + said);
      if (path === "draw") check(stats.pipelineSource === "render", where + said);
      const reference = path === "reference";
      check(stats.fallbackMaterials === (reference ? 0 : fallback) && stats.skippedMeshes === (reference ? 0 : skipped) &&
        stats.skippedVolumes === (reference ? 0 : volumes) && (!partial || reference || stats.partialMaterials > 0), where + said);
      // It is said once, with the cause.
      check(reference ? !messages.length : messages.length === 1 && /rays do without a program[^]*`missing`/.test(messages[0]), where + said);
      await next();
      pass.render(scene, camera);
      check(stats.active && stats.pipelineSource === "cache" && messages.length === (reference ? 0 : 1), where + "second frame " + said);
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/bad-${name}-${path}.png`);
      pass.dispose();
      if (object) scene.remove(object);
    }
  }
  // The camera does not need the programs of the rays: in front of it nothing may change. The only shadows fall out of the
  // picture, because a mesh that rays have no vertices of casts none.
  if (!only.length || only.includes("front")) {
    const shown = ["unlit", "cutout", "vertices", "particles"];
    for (const path of ["reference", "draw"]) {
      messages.length = 0;
      healthy = path === "reference";
      const scene = new T.Scene();
      const wall = new T.Mesh(new T.PlaneGeometry(9, 6), new T.MeshStandardMaterial());
      wall.receiveShadow = true;
      const sun = new T.DirectionalLight(0xffffff, 2);
      sun.position.set(-20, 0, 2);
      sun.castShadow = true;
      scene.add(wall, sun, new T.AmbientLight(0xffffff, 0.3), ...shown.map((name, i) => {
        const o = cases[name].bad();
        o.position.set(1.5 * i - 2.25, -0.2, 1);
        o.scale.setScalar(name === "particles" ? 1.2 : 0.5);
        return o;
      }));
      const pass = createHybridPass(renderer, { denoiser: "off", rayScale: 1, shadows: true, aoSamples: 0, diffuseSamples: 0, reflectionSamples: 0,
        lightRadius: 0, effects: "world", backgroundCompile: false });
      for (let i = 0; i < 2; i++) {
        await next();
        pass.render(scene, camera);
        check(pass.stats.active, `front ${path} ${JSON.stringify([pass.stats, messages])}`);
      }
      check(healthy ? !messages.length : messages.length > 0, `front ${path} ${JSON.stringify(messages)}`);
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/bad-front-${path}.png`);
      pass.dispose();
    }
  }
  console.error = error;
  console.log("bad program checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.log(String(e), e.stack); __native.sys.exit(1); });
