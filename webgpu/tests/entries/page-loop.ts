// A page with a loop of its own, into which something new comes. It goes on until that is in the rays, and says what it
// has seen on the way.
import type { HybridStats } from "@threert/three/hybrid";
import * as T from "three/webgpu";
import { uv, vec3 } from "three/tsl";

declare const __native: { sys: { exit(code: number): void } };
const renderer = new T.WebGPURenderer({ antialias: false });
renderer.setSize(innerWidth, innerHeight, false);
await renderer.init();
const camera = new T.OrthographicCamera(-1.6, 1.6, 1, -1, 0.1, 10);
camera.position.z = 2;
const scene = new T.Scene();
const sun = new T.DirectionalLight(0xffffff, 2);
sun.position.set(2, 3, 4);
scene.add(sun, new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial({ color: 0xe06024 })));
const seen: string[] = [], begin = performance.now();
let frame = 0;
function draw() {
  requestAnimationFrame(draw);
  if (frame++ === 5) {
    const painted = new T.Mesh(new T.BoxGeometry(0.4, 0.4, 0.4), new T.MeshStandardNodeMaterial({ colorNode: vec3(uv(), 0) }));
    painted.position.set(1, 0, 0);
    scene.add(painted);
  }
  renderer.render(scene, camera);
  const { active, pipelineSource, pendingMeshes } = (renderer as unknown as { hybridStats: HybridStats }).hybridStats;
  const state = [active ? "rays" : "raster", pipelineSource, pendingMeshes].join(" ");
  if (seen.at(-1) !== state) seen.push(state);
  const arrived = pipelineSource === "compileAsync";
  if (!arrived && performance.now() - begin < 20_000) return;
  console.log("page loop " + seen.join(", "));
  __native.sys.exit(0);
}
requestAnimationFrame(draw);
