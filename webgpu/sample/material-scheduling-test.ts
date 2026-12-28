// Exercise the actual node caches and ray queries on a non-aligned viewport.
import * as T from "three/webgpu";
import { uniform, uv, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

async function queues(renderer: T.WebGPURenderer, multi = false, mixed = false) {
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40);
  camera.position.z = 2;
  const mirror = new T.Mesh(new T.PlaneGeometry(8, 5), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.06 }));
  const cut = new T.MeshBasicNodeMaterial({ side: T.DoubleSide });
  const gate = uniform(0.25);
  cut.maskNode = uv().x.greaterThan(gate);
  cut.colorNode = vec3(0.8, uv().y, 0.02);
  const blue = new T.MeshBasicNodeMaterial({ side: T.DoubleSide });
  blue.colorNode = vec3(uv().x.mul(0.2), 0.15, 0.95);
  const halves = new T.PlaneGeometry(5, 3.5);
  halves.addGroup(0, 3, 0);
  halves.addGroup(3, 3, 1);
  const panel = new T.Mesh(halves, [cut, multi
    ? new T.MeshStandardNodeMaterial({ side: T.DoubleSide, color: 0x3058ff }) : blue]);
  panel.position.z = 4;
  const veil = new T.MeshBasicNodeMaterial({ side: T.DoubleSide, transparent: true });
  veil.opacityNode = uv().y.mul(0.5);
  veil.colorNode = vec3(0.1, 0.95, 0.4);
  const layer = new T.Mesh(new T.PlaneGeometry(4, 3.5), veil);
  layer.position.set(0.4, 0, 3);
  scene.add(mirror, panel, layer);
  if (multi) {
    // A diffuse receiver sees both the rear wall and the environment through the cutout.
    mirror.material.metalness = 0.15;
    mirror.material.roughness = 0.32;
    const sky = new T.DataTexture(new Uint8Array(16 * 8 * 4).fill(150), 16, 8);
    sky.mapping = T.EquirectangularReflectionMapping;
    sky.needsUpdate = true;
    scene.environment = sky;
  }

  for (const [path, materialBinning, materialBinBudgetMiB] of [
    ["auto", undefined, undefined], ["inline", false, undefined], ["bins", true, 16], ["limited", true, 0],
  ] as const) {
    if (multi && path !== "inline" && path !== "bins") continue;
    const pass = createHybridPass(renderer, {
      materialBinning, materialBinBudgetMiB, shadows: false, denoiser: "off", reflectionSamples: 3,
      reflectionBounces: 2, diffuseSamples: 2, diffuseBounces: multi ? 2 : 1, rayScale: 1,
      diffuseRayScale: mixed ? 0.5 : 1,
    });
    // The programs of the materials select the queue by themselves.
    const grouped = path === "bins" || path === "auto";
    gate.value = 0.25;
    panel.position.x = 0;
    await pass.compileAsync(scene, camera);
    for (const step of ["start", "edit", "empty"]) {
      if (step === "edit") { gate.value = 0.77; panel.position.x = -0.3; }
      if (step === "empty") { panel.position.x = layer.position.x = 30; }
      await next();
      pass.resetHistory();
      pass.render(scene, camera);
      const s = pass.stats;
      check(s.active && !s.skippedMeshes && !s.fallbackMaterials && s.materialBinning === grouped &&
        s.materialBinningReason === (path === "limited" ? "budget" : null) &&
        (step !== "start" || s.pipelineSource === "compileAsync"), path + " " + step + " " + JSON.stringify(s));
      if (grouped) check(s.materialBinTiles > (path === "bins" ? 1 : 0) && s.materialBinBytes <= (materialBinBudgetMiB ?? 64) * 1024 * 1024, JSON.stringify(s));
      else check(!s.materialBinTiles && !s.materialBinBytes, "unused queue");
      __native.sys.shot(__THREERT_SHOT_DIR__ + "/" + (mixed ? "mixed-" : multi ? "multi-" : "") + path + "-" + step + ".png");
    }
    pass.dispose();
    layer.position.x = 0.4;
  }
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  await queues(renderer);
  await queues(renderer, true);
  await queues(renderer, true, true);
  await next();
  console.log("material scheduling checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
