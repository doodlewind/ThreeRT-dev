// A mirror shows a texture like the camera does: at the level that its distance and its angle ask for, and without a line
// where it repeats.
import * as T from "three/webgpu";
import { float, spritesheetUV, texture, uv, vec2 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

function image(size: number, paint: (x: number, y: number) => number[], settings: Partial<T.Texture> = {}) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set(paint(x, y), (y * size + x) * 4);
  const t = new T.DataTexture(data, size, size);
  t.wrapS = t.wrapT = T.RepeatWrapping;
  t.magFilter = T.LinearFilter;
  t.minFilter = T.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return Object.assign(t, settings);
}
// Dark and bright texels, and a hole in the middle for a cutout.
const grain = (x: number, y: number) => {
  const bright = (Math.imul(x * 73 + y * 151 + 7, 0x2c1b3c6d) >>> 28) > 7, red = x < 32;
  return [bright ? 250 : 20, bright ? (red ? 60 : 230) : 10, y < 32 ? 200 : 40, Math.hypot(x - 32, y - 32) < 20 ? 0 : 255];
};
const tiles = (repeat: number, settings?: Partial<T.Texture>) => {
  const t = image(64, grain, settings);
  t.repeat.set(repeat, repeat * 0.75);
  return t;
};
/** Four texels, so that two of them blend across every edge. */
const large = (settings?: Partial<T.Texture>) => {
  const t = image(4, (x, y) => [x * 85, y * 85, 90, 255], { minFilter: T.LinearFilter, generateMipmaps: false, ...settings });
  t.repeat.set(2.5, 2.5);
  return t;
};
/** Each level has a shade of its own. */
function levels() {
  const t = image(256, () => [0, 0, 0, 255], { generateMipmaps: false });
  t.mipmaps = Array.from({ length: 9 }, (_, i) => {
    const width = 256 >> i, data = new Uint8Array(width * width * 4);
    for (let j = 0; j < data.length; j += 4) data.set([28 * i, 28 * i, 28 * i, 255], j);
    return { data, width, height: width };
  });
  t.repeat.set(5, 5);
  return t;
}

const plane = () => new T.PlaneGeometry(2.4, 2.4, 6, 6);
/** The texture is twelve times as dense on the right. */
function uneven() {
  const g = plane().toNonIndexed(), at = g.getAttribute("position"), st = g.getAttribute("uv");
  for (let i = 0; i < st.count; i++) {
    const first = i - i % 3, right = at.getX(first) + at.getX(first + 1) + at.getX(first + 2) > 0;
    st.setXY(i, st.getX(i) * (right ? 12 : 1), st.getY(i) * (right ? 12 : 1));
  }
  return g;
}
/** Tiny until its morph makes it as large as the others. */
function growing() {
  const g = plane(), small = g.getAttribute("position");
  g.morphAttributes.position = [small.clone()];
  g.setAttribute("position", new T.Float32BufferAttribute([...small.array].map(x => x / 40), 3));
  return g;
}
/** The coordinates start at 300, as those of a wall in a large model. */
function distant(g: T.BufferGeometry = plane()) {
  const st = g.getAttribute("uv");
  for (let i = 0; i < st.count; i++) st.setXY(i, st.getX(i) + 300, st.getY(i) + 300);
  return g;
}
/** The coordinates are in `uv1`, and those in `uv` say nothing. */
function second(g: T.BufferGeometry = plane()) {
  g.setAttribute("uv1", g.getAttribute("uv"));
  return g.setAttribute("uv", new T.Float32BufferAttribute(new Float32Array(2 * g.getAttribute("position").count), 2));
}
/** Lies flat until its morph has it stand up. */
function standing() {
  const g = second(), upright = g.getAttribute("position").clone();
  g.rotateX(-1.4);
  g.morphAttributes.position = [upright];
  return g;
}

const basic = (settings: T.MeshBasicMaterialParameters) => new T.MeshBasicMaterial(settings);
const nodes = new T.MeshBasicNodeMaterial();
nodes.colorNode = texture(tiles(1), uv().mul(12)).rgb;
const secondNodes = new T.MeshBasicNodeMaterial();
secondNodes.colorNode = texture(tiles(1), uv(1).mul(12)).rgb;
/** Cut out or blended by the alpha of its color or by an opacity of its own. */
const holes = (settings: T.NodeMaterialParameters, own = false) => {
  const m = new T.MeshBasicNodeMaterial(settings), read = texture(tiles(1), uv().mul(12));
  m.colorNode = own ? read.rgb : read;
  if (own) m.opacityNode = read.a;
  return m;
};
const other = { channel: 1 }, dented = tiles(12, other);

/** A particle in place of a panel. */
const sprite = (node?: T.Node<"vec3">) => () => {
  const m = node ? new T.SpriteNodeMaterial({ transparent: false }) : new T.SpriteMaterial({ map: tiles(12) });
  if (node) (m as T.SpriteNodeMaterial).colorNode = node;
  return new T.Sprite(m as T.SpriteMaterial);
};
/** (The camera has points of one pixel, so it sees a panel.) */
const point = (behind: number) => {
  if (!behind) return;
  const g = new T.BufferGeometry().setAttribute("position", new T.Float32BufferAttribute(3, 3));
  return new T.Points(g, new T.PointsMaterial({ map: tiles(12), transparent: true }));
};
type Kind = [material: T.Material, geometry?: () => T.BufferGeometry, tilt?: number, particle?: (behind: number) => T.Object3D | undefined];
const kinds: Record<string, Kind> = {
  far: [basic({ map: tiles(12) })],
  "far-nearest": [basic({ map: tiles(12, { magFilter: T.NearestFilter, minFilter: T.NearestMipmapNearestFilter }) })],
  seam: [basic({ map: large() })],
  "seam-mirrored": [basic({ map: large({ wrapS: T.MirroredRepeatWrapping, wrapT: T.MirroredRepeatWrapping }) })],
  leaning: [basic({ map: tiles(12, { anisotropy: 16, rotation: 0.4 }) }), plane, 1.2],
  cutout: [basic({ map: tiles(12), alphaTest: 0.5 })],
  sheet: [basic({ map: tiles(12), transparent: true })],
  nodes: [nodes],
  "nodes-cutout": [holes({ alphaTest: 0.5 })],
  "nodes-cutout-own": [holes({ alphaTest: 0.5 }, true)],
  "nodes-cutout-leaning": [holes({ alphaTest: 0.5 }), plane, 1.2],
  "nodes-sheet": [holes({ transparent: true })],
  "nodes-sheet-own": [holes({ transparent: true }, true)],
  uneven: [basic({ map: tiles(1) }), uneven],
  posed: [basic({ map: tiles(12) }), growing],
  distant: [basic({ map: tiles(12) }), distant],
  "distant-cutout": [basic({ map: tiles(12), alphaTest: 0.5 }), distant],
  "distant-posed": [basic({ map: tiles(12) }), () => distant(growing())],
  second: [basic({ map: tiles(12, other) }), second],
  "second-leaning": [basic({ map: tiles(12, { ...other, anisotropy: 16, rotation: 0.4 }) }), second, 1.2],
  "second-cutout": [basic({ map: tiles(12, other), alphaTest: 0.5 }), second],
  "second-nodes": [secondNodes, second],
  "second-uneven": [basic({ map: tiles(1, other) }), () => second(uneven())],
  "second-posed": [basic({ map: tiles(12, { ...other, anisotropy: 16 }) }), standing, 1.2],
  "second-bump": [new T.MeshStandardMaterial({ emissive: 0xffffff, emissiveMap: dented, bumpMap: dented }), second],
  sprite: [nodes, plane, 0, sprite(texture(tiles(1), uv().mul(12)).rgb)],
  "sprite-map": [basic({ map: tiles(12), transparent: true }), plane, 0, sprite()],
  "sprite-sheet": [nodes, plane, 0, sprite(texture(tiles(1), spritesheetUV(vec2(2, 2), uv().mul(24), float(3))).rgb)],
  points: [basic({ map: tiles(12), transparent: true }), plane, 0, point],
  levels: [basic({ map: levels() })],
  crowd: [basic({ map: image(320, grain) })],
};

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  // One panel is in front of the camera. The other is behind it, where only the rays of the mirror see it.
  const scene = new T.Scene(), panels = [new T.Mesh(), new T.Mesh()] as const;
  const mirror = new T.Mesh(new T.PlaneGeometry(60, 40), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }));
  // So many textures come before the one of the panel that not all of them can have bindings of their own.
  const crowd = new T.Group().add(...Array.from({ length: 20 }, () => new T.Mesh(plane(), basic({ map: image(4, grain) }))));
  crowd.position.y = 60;
  scene.add(mirror, crowd, ...panels);
  const flat = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40), wide = new T.PerspectiveCamera(60, 1.6, 0.1, 100);
  // A unit is a whole number of pixels in any window, so that the check can compare the two panels pixel by pixel.
  const unit = Math.floor(innerWidth / 6.4);
  for (const camera of [flat, wide]) camera.setViewOffset(6.4 * unit, 4 * unit, 0, 0, innerWidth, innerHeight);
  flat.position.z = wide.position.z = 2;
  // Light comes from the one behind on a longer way. With perspective it is larger by as much, so both look the same.
  const place = (camera: T.Camera, particles: (T.Object3D | undefined)[]) => {
    const far = camera === wide, ways = far ? [20, 60] : [1, 6];
    mirror.position.z = far ? -23 : 0;
    for (const [i, panel] of panels.entries()) {
      const size = far ? ways[i]! * Math.tan(Math.PI / 6) / 2 : 1;
      panel.scale.setScalar(size);
      panel.position.set((i ? 1.5 : -1.5) * size, 0, i ? 2 * mirror.position.z - 2 + ways[i]! : 2 - ways[i]!);
      const particle = particles[i];
      panel.visible = !particle;
      if (!particle) continue;
      particle.position.copy(panel.position);
      particle.scale.setScalar(2.4 * size);
      particle.userData.threeRTEffect = particle instanceof T.Points ? { batch: true, diameter: 2.4 * size } : true;
      scene.add(particle);
    }
  };
  const options = { shadows: false, aoSamples: 0, diffuseSamples: 0, reflectionSamples: 1, denoiser: "off", rayScale: 1, diagnostics: true } as const;
  for (const upscaler of ["off", "temporal"] as const) {
    // (The upscaler takes no such view. Its panels have one color each.)
    if (upscaler !== "off") wide.clearViewOffset();
    const pass = createHybridPass(renderer, { ...options, upscaler, renderScale: upscaler === "off" ? 1 : 0.5 });
    for (const [name, [material, geometry = plane, tilt = 0, particle]] of Object.entries(kinds)) for (const camera of [flat, wide]) {
      // (With perspective a hole in front of the mirror shows the back of its own panel, and a tilt has another shape.)
      if (upscaler === "off" ? camera === wide && (tilt || material.alphaTest || material.transparent) : name !== "levels" || camera === flat) continue;
      const shot = `levels-${name}${camera === wide ? "-perspective" : ""}${upscaler === "off" ? "" : "-enlarged"}`;
      material.side = T.DoubleSide;
      for (const panel of panels) {
        panel.geometry = geometry();
        panel.material = material;
        panel.rotation.x = tilt;
        panel.updateMorphTargets();
        panel.morphTargetInfluences?.fill(1);
      }
      crowd.visible = name === "crowd";
      const particles = [particle?.(0), particle?.(1)];
      place(camera, particles);
      await next();
      pass.resetHistory();
      pass.render(scene, camera);
      const s = pass.stats;
      check(s.active && s.upscaler === upscaler && !s.skippedMeshes && !s.partialMaterials && !s.fallbackMaterials, shot + " " + JSON.stringify([s, pass.diagnostics]));
      check(!crowd.visible || s.sampledTextures === 21, shot + " has " + s.sampledTextures);
      // Without a table for all of them, the last ones are smaller.
      if (!s.packedTextures) __native.sys.shot(`${__THREERT_SHOT_DIR__}/${shot}.png`);
      for (const one of particles) one?.removeFromParent();
    }
    await next();
    pass.dispose();
  }
  console.log("texture level checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
