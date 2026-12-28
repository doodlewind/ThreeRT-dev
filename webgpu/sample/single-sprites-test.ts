// Sprites behind the camera in a mirror: with one material, so that they share a hit record, and with a material each. An
// orthographic camera sees the same picture in the mirror as without it, so three.js draws the reference.
/// <reference types="@webgpu/types" />
import * as T from "three/webgpu";
import { materialOpacity, texture, uniform, userData, uv, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { shot(path: string): void; exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, reason: string): asserts ok { if (!ok) throw Error(reason); }

const ofSprite = (name: string) => userData(name, "float") as unknown as T.Node<"float">;

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.OrthographicCamera(-4, 4, 2.5, -2.5, 0.1, 20);
  camera.position.z = 2;
  camera.rotation.z = 0.2;
  const mirror = new T.Mesh(new T.PlaneGeometry(12, 9), new T.MeshStandardNodeMaterial({ metalness: 1, roughness: 0.02 }));
  // An arrow, so that a turn or a flip shows.
  const size = 32, data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const inside = Math.abs(x - 15.5) < (y > 15 ? (31 - y) * 0.9 : 4);
    data.set([255, 4 * y, 6 * x, inside ? 220 : 40], 4 * (y * size + x));
  }
  const map = Object.assign(new T.DataTexture(data, size, size), { colorSpace: T.SRGBColorSpace, magFilter: T.LinearFilter, minFilter: T.LinearFilter, needsUpdate: true });
  const blend = { transparent: true, depthWrite: false, blending: T.AdditiveBlending } as const;

  for (const way of ["joined", "alone", "drawn"]) {
    const scene = new T.Scene(), group = new T.Group(), behind = way === "drawn" ? -1 : 4;
    scene.background = new T.Color(0);
    scene.add(group);
    if (way !== "drawn") scene.add(mirror);
    group.position.z = behind;
    group.rotation.z = 0.1;
    const phase = uniform(0);
    /** The kinds of materials: three.js's own, one whose program all sprites can share, one that asks for the sprite. */
    const plain = new T.SpriteMaterial({ ...blend, map, color: 0x88aaff, opacity: 0.8, rotation: 0.5 });
    const program = new T.SpriteNodeMaterial({ ...blend, opacity: 0.6 });
    program.colorNode = texture(map).rgb.mul(vec3(1, 0.4, 0.2)).mul(materialOpacity);
    program.positionNode = vec3(phase.sin().mul(0.3), 0, 0);
    program.scaleNode = ofSprite("wide").add(1);
    const own = new T.SpriteNodeMaterial(blend);
    own.colorNode = vec3(uv(), ofSprite("blue"));
    const sprites: T.Sprite[] = [], materials: T.Material[] = [plain, program, own];
    const add = (i: number) => {
      const material = materials[i % 5 === 4 ? 2 : i % 2]!;
      const o = new T.Sprite((way === "alone" ? material.clone() : material) as T.SpriteMaterial);
      // (No edge on the center of a pixel, where the two ways may differ.)
      o.position.set(i % 9 * 0.8 - 3.1957, Math.floor(i / 9) * 0.7 - 1.6969, i * 0.01);
      o.scale.set(0.5 + i % 4 * 0.2, 0.7 - i % 3 * 0.15, 1);
      o.center.set(i % 3 * 0.4, 0.3 + i % 2 * 0.5);
      o.rotation.z = i; // (Not of a sprite: its material turns it.)
      o.userData = { wide: i % 7 * 0.1, blue: i / 60 };
      group.add(o);
      sprites.push(o);
    };
    for (let i = 0; i < 45; i++) add(i);
    const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, reflectionSamples: 1, reflectionMode: "hardware",
      denoiser: "off", upscaler: "off", renderScale: 1, rayScale: 1 });
    await pass.compileAsync(scene, camera);
    const frames = async (step: string, count: number, builds: number, each?: () => void) => {
      each?.();
      for (let i = 0; i < count; i++) {
        await next();
        pass.render(scene, camera);
      }
      const s = pass.stats, seen = sprites.filter(o => o.visible && o.parent);
      const batches = way === "joined" ? new Set(seen.map(o => o.material === own as T.Material ? o : o.material)).size : seen.length;
      console.log(way, step, s.instances, s.particleBatches, s.effectInstances, s.blasBuilds, s.computedParticles, s.particleUploadBytes);
      if (way !== "drawn") {
        check(s.active && !s.skippedMeshes && !s.fallbackMaterials && s.particleBatches === batches && s.effectInstances === seen.length &&
          s.instances === 2, `${way} ${step} ${batches} ` + JSON.stringify(s));
        check(s.blasBuilds === builds && !s.particleUploadBytes === !builds, `${way} ${step}: ${s.blasBuilds} builds, ${s.particleUploadBytes} bytes`);
      }
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/sprites-${way}-${step}.png`);
    };
    await frames("first", 3, 0);
    await frames("moved", 1, 1, () => { sprites[3]!.position.x += 0.3; sprites[8]!.center.set(0.5, 1); });
    await frames("fewer", 1, 1, () => { group.remove(sprites[0]!); sprites[11]!.visible = false; });
    await frames("more", 1, 1, () => { for (let i = 45; i < 54; i++) add(i); });
    await frames("turned", 1, 1, () => {
      for (const o of sprites) if (o.material.map) o.material.rotation = 1.3;
      group.rotation.z = -0.1;
      group.scale.y = 0.9;
    });
    await frames("quiet", 3, 0);
    pass.dispose();
    scene.remove(mirror);
  }
  console.log("single sprite checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
