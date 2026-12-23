// Records real-device, real-time live Metal window sessions of the Three.js (`@threert/three`)
// acceptance demos into 60 Hz wall-clock-accurate `.mp4` videos and inline-playable `.gif` previews.
//
//   node tools/record-path-demos.ts
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const outPathDir = join(root, "out", "path");
const recDir = join(outPathDir, "recordings");
mkdirSync(recDir, { recursive: true });

function encodeRgbe(r: number, g: number, b: number): [number, number, number, number] {
  const v = Math.max(r, g, b);
  if (v < 1e-32) return [0, 0, 0, 0];
  const e = Math.ceil(Math.log2(v));
  const scale = Math.pow(2, -e) * 256.0;
  return [
    Math.min(255, Math.max(0, Math.floor(r * scale))),
    Math.min(255, Math.max(0, Math.floor(g * scale))),
    Math.min(255, Math.max(0, Math.floor(b * scale))),
    Math.min(255, Math.max(0, e + 128)),
  ];
}

/** Writes a rich studio + outdoor horizon Radiance RGBE `.hdr` panorama for Demo 3 (`THREE.HDRLoader`). */
function writeRichHdrPanorama(destPath: string, width = 256, height = 128) {
  const header = `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\nEXPOSURE=1.0\n\n-Y ${height} +X ${width}\n`;
  const headerBytes = Buffer.from(header, "ascii");
  const pixels = Buffer.alloc(width * height * 4);
  let off = 0;
  for (let y = 0; y < height; y++) {
    const v = 1.0 - (y + 0.5) / height;
    const theta = (1.0 - v) * Math.PI;
    const dy = Math.cos(theta);
    const sinT = Math.sin(theta);
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const phi = (u - 0.5) * Math.PI * 2.0;
      const dx = Math.cos(phi) * sinT;
      const dz = Math.sin(phi) * sinT;

      let r: number;
      let g: number;
      let b: number;
      if (dy >= 0) {
        const horizon = Math.pow(1.0 - dy, 2.2);
        r = 0.14 + 0.52 * horizon;
        g = 0.26 + 0.44 * horizon;
        b = 0.62 + 0.25 * horizon;
      } else {
        const groundT = Math.min(1, -dy * 3.0);
        r = 0.18 * (1 - 0.5 * groundT);
        g = 0.16 * (1 - 0.5 * groundT);
        b = 0.15 * (1 - 0.5 * groundT);
      }

      // Warm key sun lobe
      const sunDot = dx * 0.58 + dy * 0.56 + dz * 0.59;
      if (sunDot > 0.955) {
        const lobe = Math.pow((sunDot - 0.955) / 0.045, 3.0) * 55.0;
        r += lobe * 1.0;
        g += lobe * 0.84;
        b += lobe * 0.62;
      }
      // Cool cyan fill softbox on the opposite azimuth
      const fillDot = dx * -0.68 + dy * 0.42 + dz * -0.60;
      if (fillDot > 0.88) {
        const soft = Math.pow((fillDot - 0.88) / 0.12, 2.0) * 6.5;
        r += soft * 0.38;
        g += soft * 0.72;
        b += soft * 1.0;
      }

      const [er, eg, eb, ee] = encodeRgbe(r, g, b);
      pixels[off++] = er;
      pixels[off++] = eg;
      pixels[off++] = eb;
      pixels[off++] = ee;
    }
  }
  writeFileSync(destPath, Buffer.concat([headerBytes, pixels]));
}

async function bundleScene(code: string, outJs: string) {
  const res = await build({
    stdin: {
      contents: code,
      resolveDir: root,
      loader: "ts",
      sourcefile: "live-demo.ts",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    mainFields: ["module", "main"],
    minify: true,
    write: false,
    logLevel: "warning",
  });
  writeFileSync(outJs, res.outputFiles[0].text);
}

function makeGifPreview(mp4Path: string, gifPath: string) {
  // Compact 15 fps 512w palettegen/paletteuse GIF (< 4.5 MB) for inline preview
  const filter = "fps=15,scale=512:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5";
  const res = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-i", mp4Path, "-vf", filter, "-loop", "0", gifPath], {
    cwd: root,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`ffmpeg GIF conversion failed for ${mp4Path}:\n${res.stderr}`);
  }
}

// ---------------------------------------------------------------------------
// Demo 1: Studio DamagedHelmet + OrbitControls + Refractive Glass + InstancedMesh + Live CanvasTexture
// ---------------------------------------------------------------------------
const demo1Code = `
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { PMREMGenerator, PathTracedRenderer } from "@threert/three/path";

async function main() {
  const renderer = new PathTracedRenderer({
    antialias: true,
    preset: "cinematic",
    look: "preset",
    rendering: { quality: "quality" },
  });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.toneMappingExposure = 1.08;
  await renderer.init();

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0c1018);

  const pmrem = new PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment()).texture;
  scene.environmentIntensity = 0.9;
  pmrem.dispose();

  const camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.1, 200);
  camera.position.set(0.0, 2.05, 5.45);

  const controls = new OrbitControls(camera, renderer.domElement as HTMLElement);
  controls.target.set(0, 1.15, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = true;
  controls.autoRotateSpeed = 4.2;
  controls.update();

  const keyLight = new THREE.DirectionalLight(0xfff2de, 3.4);
  keyLight.position.set(4.5, 7.0, 4.0);
  keyLight.target.position.set(0, 1.1, 0);
  scene.add(keyLight);

  const warmCard = new THREE.RectAreaLight(0xff9d5c, 15.0, 2.2, 2.8);
  warmCard.position.set(-3.6, 2.4, 1.4);
  warmCard.lookAt(0, 1.1, 0);
  warmCard.userData.visible = false;
  scene.add(warmCard);

  const coolCard = new THREE.RectAreaLight(0x52a8ff, 13.0, 2.2, 2.8);
  coolCard.position.set(3.6, 2.3, -1.6);
  coolCard.lookAt(0, 1.1, 0);
  coolCard.userData.visible = false;
  scene.add(coolCard);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(28, 28),
    new THREE.MeshStandardMaterial({ color: 0x161b24, roughness: 0.14, metalness: 0.28 })
  );
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);

  const pedestal = new THREE.Mesh(
    new THREE.CylinderGeometry(1.15, 1.28, 0.24, 64),
    new THREE.MeshStandardMaterial({ color: 0x1e2430, roughness: 0.26, metalness: 0.84 })
  );
  pedestal.position.y = 0.12;
  scene.add(pedestal);

  const neonRing = new THREE.Mesh(
    new THREE.TorusGeometry(1.18, 0.024, 20, 96),
    new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xff7b29, emissiveIntensity: 18.0, roughness: 0.2 })
  );
  neonRing.rotation.x = Math.PI / 2;
  neonRing.position.y = 0.24;
  scene.add(neonRing);

  const heroGroup = new THREE.Group();
  heroGroup.position.set(0, 1.32, 0);
  heroGroup.userData.movable = true;
  scene.add(heroGroup);

  const gltf = await new GLTFLoader().loadAsync("DamagedHelmet.glb");
  const model = gltf.scene;
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const scale = 1.75 / Math.max(size.x, size.y, size.z);
  model.position.sub(box.getCenter(new THREE.Vector3())).multiplyScalar(scale);
  model.scale.setScalar(scale);
  heroGroup.add(model);

  const glassSphere = new THREE.Mesh(
    new THREE.SphereGeometry(0.46, 64, 48),
    new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.02, metalness: 0.0, transmission: 1.0, ior: 1.52 })
  );
  glassSphere.userData.movable = true;
  scene.add(glassSphere);

  const goldOrb = new THREE.Mesh(
    new THREE.SphereGeometry(0.44, 64, 48),
    new THREE.MeshPhysicalMaterial({ color: 0xffc46b, metalness: 1.0, roughness: 0.06, clearcoat: 1.0, clearcoatRoughness: 0.03 })
  );
  goldOrb.userData.movable = true;
  scene.add(goldOrb);

  const pillarCount = 24;
  const pillars = new THREE.InstancedMesh(
    new THREE.BoxGeometry(0.16, 1.0, 0.16),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.85, roughness: 0.2 }),
    pillarCount
  );
  const dummy = new THREE.Object3D();
  const cA = new THREE.Color(0x4d8dff);
  const cB = new THREE.Color(0xff8c42);
  const instCol = new THREE.Color();
  for (let i = 0; i < pillarCount; i++) {
    const a = (i / pillarCount) * Math.PI * 2;
    instCol.copy(cA).lerp(cB, 0.5 + 0.5 * Math.sin(a * 2));
    pillars.setColorAt(i, instCol);
  }
  if (pillars.instanceColor) pillars.instanceColor.needsUpdate = true;
  scene.add(pillars);

  const badgeCanvas = document.createElement("canvas");
  badgeCanvas.width = 512;
  badgeCanvas.height = 128;
  const ctx = badgeCanvas.getContext("2d");
  const badgeTex = new THREE.CanvasTexture(badgeCanvas);
  badgeTex.colorSpace = THREE.SRGBColorSpace;
  const plaque = new THREE.Mesh(
    new THREE.PlaneGeometry(1.55, 0.385),
    new THREE.MeshStandardMaterial({ map: badgeTex, roughness: 0.35, metalness: 0.1 })
  );
  plaque.position.set(0, 0.26, 1.52);
  plaque.rotation.x = -0.35;
  scene.add(plaque);

  let t0: number | null = null;
  let lastT = 0;
  let smoothFps = 60;
  let frameIdx = 0;

  renderer.setAnimationLoop((now) => {
    if (t0 === null) { t0 = now; lastT = now; }
    const elapsed = (now - t0) * 0.001;
    const dt = Math.max(0.001, (now - lastT) * 0.001);
    lastT = now;
    if (frameIdx > 1) smoothFps = smoothFps * 0.85 + (1 / dt) * 0.15;

    controls.update();

    heroGroup.rotation.y = 0.35 + Math.sin(elapsed * 0.9) * 0.35;
    heroGroup.position.y = 1.32 + Math.sin(elapsed * 2.0) * 0.05;

    const satAngle = elapsed * 0.75;
    glassSphere.position.set(-Math.cos(satAngle) * 1.65, 0.56 + Math.sin(elapsed * 2.4) * 0.08, Math.sin(satAngle) * 1.15 + 0.25);
    goldOrb.position.set(Math.cos(satAngle) * 1.65, 0.54 + Math.cos(elapsed * 2.2) * 0.08, -Math.sin(satAngle) * 1.15 + 0.25);

    for (let i = 0; i < pillarCount; i++) {
      const a = (i / pillarCount) * Math.PI * 2;
      const radius = 3.15;
      const h = 0.62 + 0.38 * Math.sin(a * 3 + elapsed * 2.8);
      dummy.position.set(Math.cos(a) * radius, h * 0.5, Math.sin(a) * radius - 0.3);
      dummy.rotation.y = -a;
      dummy.scale.set(1, h, 1);
      dummy.updateMatrix();
      pillars.setMatrixAt(i, dummy.matrix);
    }
    pillars.instanceMatrix.needsUpdate = true;

    if (ctx && frameIdx % 3 === 0) {
      ctx.fillStyle = "#111622";
      ctx.fillRect(0, 0, 512, 128);
      ctx.strokeStyle = "#f97316";
      ctx.lineWidth = 6;
      ctx.strokeRect(8, 8, 496, 112);
      ctx.fillStyle = "#f8fafc";
      ctx.font = "bold 30px sans-serif";
      ctx.fillText(\`Three.js r188 · \${Math.round(smoothFps)} fps · F\${frameIdx}\`, 28, 76);
      badgeTex.needsUpdate = true;
    }

    renderer.render(scene, camera);
    frameIdx++;
  });
}
main().catch((e) => { console.error(e); });
`;

// ---------------------------------------------------------------------------
// Demo 2: SkinnedMesh + AnimationMixer + Dynamic ThreeRTSkyAtmosphere + WGSL MaterialFn + Shear Matrix
// ---------------------------------------------------------------------------
const demo2Code = `
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { PathTracedRenderer, ThreeRTSkyAtmosphere, attachMaterialFunction } from "@threert/three/path";

async function main() {
  const renderer = new PathTracedRenderer({
    antialias: true,
    preset: "cinematic",
    look: "preset",
    rendering: { quality: "balanced" },
  });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.toneMappingExposure = 1.0;

  const scene = new THREE.Scene();
  const sun = new THREE.DirectionalLight(0xfff4e0, 78000);
  sun.position.set(6, 7, 5);
  scene.add(sun);
  scene.add(new ThreeRTSkyAtmosphere({ sun, dynamic: true }));

  const camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.1, 200);

  const floorMat = new THREE.MeshStandardMaterial({ color: 0xd0d4dc, roughness: 0.3, metalness: 0.08 });
  attachMaterialFunction(floorMat, {
    name: "checker_floor",
    code: \`
      let cell = (i32(floor(i.wp.x * 1.8)) + i32(floor(i.wp.z * 1.8))) & 1;
      if (cell == 0) {
        o.base = vec3<f32>(0.74, 0.77, 0.82);
        o.roughness = 0.22;
      } else {
        o.base = vec3<f32>(0.22, 0.26, 0.32);
        o.roughness = 0.42;
      }
    \`,
  });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), floorMat);
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);

  // Non-uniform parent scale + live rotating child -> continuous affine shear matrix (engine.matrix)
  const shearParent = new THREE.Group();
  shearParent.position.set(-1.35, 0.65, -0.2);
  shearParent.scale.set(1.75, 0.55, 1.0);
  const shearChild = new THREE.Mesh(
    new THREE.BoxGeometry(0.62, 0.62, 0.62),
    new THREE.MeshPhysicalMaterial({ color: 0xe85d3c, roughness: 0.15, metalness: 0.25, clearcoat: 1.0 })
  );
  shearChild.userData.movable = true;
  shearParent.add(shearChild);
  scene.add(shearParent);

  // Mirror sphere on right reflecting the animated character & dynamic sky
  const mirrorOrb = new THREE.Mesh(
    new THREE.SphereGeometry(0.48, 48, 36),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.03 })
  );
  mirrorOrb.position.set(1.35, 0.5, -0.15);
  scene.add(mirrorOrb);

  // Orbiting 3D Line & Points halo
  const haloGroup = new THREE.Group();
  haloGroup.position.set(0, 1.05, 0);
  haloGroup.userData.movable = true;
  const pts: number[] = [];
  for (let i = 0; i <= 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    pts.push(Math.cos(a) * 1.05, Math.sin(a * 3) * 0.14, Math.sin(a) * 1.05);
  }
  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  haloGroup.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0x38bdf8, linewidth: 2 })));
  scene.add(haloGroup);

  const gltf = await new GLTFLoader().loadAsync("quaternius/ual/UAL1_Standard.glb");
  scene.add(gltf.scene);

  const mixer = new THREE.AnimationMixer(gltf.scene);
  const clip = gltf.animations.find((c) => /run|sprint|walk/i.test(c.name)) ?? gltf.animations[0]!;
  mixer.clipAction(clip).play();

  let t0: number | null = null;
  let lastT = 0;

  renderer.setAnimationLoop((now) => {
    if (t0 === null) { t0 = now; lastT = now; }
    const elapsed = (now - t0) * 0.001;
    const dt = Math.min(0.05, Math.max(0.001, (now - lastT) * 0.001));
    lastT = now;

    mixer.update(dt);

    // Dynamic sun sweep from golden-hour low angle to bright morning sun
    const sunAz = 0.6 + elapsed * 0.48;
    const sunEl = 0.24 + 0.22 * (0.5 + 0.5 * Math.sin(elapsed * 0.85));
    sun.position.set(Math.cos(sunAz) * Math.cos(sunEl) * 12, Math.sin(sunEl) * 12, Math.sin(sunAz) * Math.cos(sunEl) * 12);

    // Continuous affine shear rotation + halo orbit + gentle camera arc
    shearChild.rotation.z = elapsed * 1.4;
    shearChild.rotation.y = elapsed * 0.7;
    haloGroup.rotation.y = -elapsed * 1.1;

    const camAngle = Math.sin(elapsed * 0.55) * 0.55;
    camera.position.set(Math.sin(camAngle) * 3.7, 1.45 + Math.sin(elapsed * 0.7) * 0.15, Math.cos(camAngle) * 3.7);
    camera.lookAt(0, 0.95, 0);

    renderer.render(scene, camera);
  });
}
main().catch((e) => { console.error(e); });
`;

// ---------------------------------------------------------------------------
// Demo 3: THREE.HDRLoader (.hdr RGBE) Live Environment Rotation + PBR Lineup + Hardware BVH pick()
// ---------------------------------------------------------------------------
const hdrFile = join(recDir, "studio-sky.hdr");
writeRichHdrPanorama(hdrFile);

const demo3Code = `
import * as THREE from "three";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { PathTracedRenderer } from "@threert/three/path";

async function main() {
  const renderer = new PathTracedRenderer({
    antialias: true,
    preset: "cinematic",
    look: "preset",
    rendering: { quality: "quality" },
  });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.toneMappingExposure = 1.0;

  const scene = new THREE.Scene();
  const hdrTex = await new HDRLoader().loadAsync("studio-sky.hdr");
  hdrTex.mapping = THREE.EquirectangularReflectionMapping;
  scene.environment = hdrTex;
  scene.background = hdrTex;

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(30, 30),
    new THREE.MeshStandardMaterial({ color: 0x565c68, roughness: 0.24, metalness: 0.15 })
  );
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);

  const specs = [
    { name: "chrome", mat: new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.02 }) },
    { name: "copper", mat: new THREE.MeshStandardMaterial({ color: 0xf49d74, metalness: 1.0, roughness: 0.18 }) },
    { name: "carpaint", mat: new THREE.MeshPhysicalMaterial({ color: 0x2563eb, metalness: 0.35, roughness: 0.22, clearcoat: 1.0, clearcoatRoughness: 0.03 }) },
    { name: "crystal", mat: new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0.0, roughness: 0.015, transmission: 1.0, ior: 1.52 }) },
    { name: "frosted", mat: new THREE.MeshPhysicalMaterial({ color: 0xdbeafe, metalness: 0.0, roughness: 0.18, transmission: 1.0, ior: 1.46 }) },
  ];

  const spheres: THREE.Mesh[] = [];
  const geo = new THREE.SphereGeometry(0.48, 64, 48);
  specs.forEach((s, idx) => {
    const m = new THREE.Mesh(geo, s.mat);
    m.name = s.name;
    m.position.set((idx - 2) * 1.12, 0.5, 0);
    m.userData.movable = true;
    scene.add(m);
    spheres.push(m);
  });

  // Glowing hardware BVH pick() hit marker ring
  const hitMarker = new THREE.Mesh(
    new THREE.TorusGeometry(0.14, 0.022, 16, 48),
    new THREE.MeshStandardMaterial({ color: 0x111111, emissive: 0xf97316, emissiveIntensity: 24.0, roughness: 0.2 })
  );
  hitMarker.userData.movable = true;
  scene.add(hitMarker);

  const camera = new THREE.PerspectiveCamera(36, window.innerWidth / window.innerHeight, 0.1, 100);

  let t0: number | null = null;
  let frame = 0;

  renderer.setAnimationLoop((now) => {
    if (t0 === null) t0 = now;
    const elapsed = (now - t0) * 0.001;

    // Smoothly rotate HDRI equirectangular environment & background in real time
    scene.environmentRotation.y = elapsed * 0.65;
    scene.backgroundRotation.y = elapsed * 0.65;

    const camAz = Math.sin(elapsed * 0.5) * 0.42;
    camera.position.set(Math.sin(camAz) * 5.2, 1.35 + Math.sin(elapsed * 0.8) * 0.18, Math.cos(camAz) * 5.2);
    camera.lookAt(0, 0.52, 0);

    renderer.render(scene, camera);

    // Hardware BVH pick(u, v) sweeping across the 5 spheres every frame!
    if (frame > 0) {
      const scanU = 0.2 + 0.6 * (0.5 + 0.5 * Math.sin(elapsed * 1.6));
      const hit = renderer.pick(scanU, 0.54);
      for (const s of spheres) {
        const isHit = hit?.object === s;
        const targetScale = isHit ? 1.12 : 1.0;
        s.scale.setScalar(s.scale.x * 0.8 + targetScale * 0.2);
        s.position.y = 0.5 + (s.scale.x - 1.0) * 0.48;
      }
      if (hit) {
        hitMarker.visible = true;
        hitMarker.position.set(hit.point[0], hit.point[1], hit.point[2] + 0.03);
        hitMarker.lookAt(camera.position);
      }
    }
    frame++;
  });
}
main().catch((e) => { console.error(e); });
`;

const bin = join(root, "path", "target", "release", "threert-path-sample");
const rt = join(outPathDir, "runtime.js");

if (!existsSync(rt)) {
  const b = spawnSync("node", [join(root, "tools", "build.ts"), "--renderer", "path", "--js-only"], { cwd: root, stdio: "inherit" });
  if (b.status !== 0) process.exit(b.status ?? 1);
}

const demos = [
  { id: "01-studio-helmet", code: demo1Code, assets: join(root, "assets"), duration: "4.5" },
  { id: "02-skinned-atmosphere", code: demo2Code, assets: join(root, "assets"), duration: "4.5" },
  { id: "03-hdri-materials-pick", code: demo3Code, assets: recDir, duration: "4.5" },
];

for (const d of demos) {
  const jsPath = join(recDir, `${d.id}.js`);
  const mp4Path = join(recDir, `${d.id}.mp4`);
  const gifPath = join(recDir, `${d.id}.gif`);
  await bundleScene(d.code, jsPath);

  console.log(`\n[demo] recording live window session: ${d.id} (${d.duration}s)...`);
  const res = spawnSync(
    bin,
    [
      "--runtime",
      rt,
      "--script",
      jsPath,
      "--assets",
      d.assets,
      "--presets",
      join(root, "presets"),
      "--size",
      "960x540@1",
      "--spp",
      "1",
      "--window",
      "--duration",
      d.duration,
      "--record",
      mp4Path,
    ],
    { cwd: root, stdio: "inherit" }
  );
  if (res.status !== 0) {
    throw new Error(`recording ${d.id} failed with exit code ${res.status}`);
  }
  makeGifPreview(mp4Path, gifPath);
  const mp4Mib = (statSync(mp4Path).size / (1024 * 1024)).toFixed(2);
  const gifMib = (statSync(gifPath).size / (1024 * 1024)).toFixed(2);
  console.log(`[demo] ready: ${mp4Path} (${mp4Mib} MiB) + ${gifPath} (${gifMib} MiB)`);
}
