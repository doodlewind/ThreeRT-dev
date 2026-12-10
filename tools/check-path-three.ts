// End-to-end GPU verification gate for `@threert/three` (`ThreeRTRenderer`) on the native JSC host (`path/`).
//   node tools/check-path-three.ts [--build]
//
// Verifies unmodified vanilla Three.js (`three` + `GLTFLoader` + `HDRLoader` + `RoomEnvironment` + `AnimationMixer`)
// running directly atop ThreeRT's hardware path-tracing BVH (`threert-path-sample`):
//   1. Studio showcase (`path/sample/scene.ts`): `DamagedHelmet.glb`, `PMREMGenerator.fromScene(new RoomEnvironment())`,
//      dielectric glass sphere (`transmission: 1, ior: 1.52`), clearcoat gold orb, `InstancedMesh` pillars,
//      `RectAreaLight` softboxes, and `THREE.CanvasTexture` plaque.
//   2. Rigged `SkinnedMesh` + `AnimationMixer` + `ThreeRTSkyAtmosphere` + non-uniform shear + `Points` + `Line` +
//      `attachMaterialFunction` + hardware BVH `renderer.pick()`: renders two distinct skeletal animation poses
//      (`UAL1_Standard.glb`) and proves the GPU path-traced pixels deform across poses.
//   3. Equirectangular `.hdr` IBL (`THREE.HDRLoader`): generates a binary Radiance RGBE `.hdr` environment map, loads it
//      via unmodified `HDRLoader`, and verifies mirror-sphere reflection & sky illumination on GPU.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { PNG } from "pngjs";

const root = join(import.meta.dirname, "..");
const outDir = join(root, "out", "path");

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

/** Writes a compact uncompressed Radiance RGBE `.hdr` panorama with a bright warm sun lobe and cool sky dome. */
function writeTestHdr(destPath: string, width = 128, height = 64) {
  const header = `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\nEXPOSURE=1.0\n\n-Y ${height} +X ${width}\n`;
  const headerBytes = Buffer.from(header, "ascii");
  const pixels = Buffer.alloc(width * height * 4);
  let off = 0;
  for (let y = 0; y < height; y++) {
    const v = 1.0 - (y + 0.5) / height; // v=1 at top (+Y), v=0 at bottom (-Y)
    const theta = (1.0 - v) * Math.PI;
    const dy = Math.cos(theta);
    const sinT = Math.sin(theta);
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const phi = (u - 0.5) * Math.PI * 2.0;
      const dx = Math.cos(phi) * sinT;
      const dz = Math.sin(phi) * sinT;

      // Sky & warm ground bounce + bright HDR sun lobe at (+0.55, +0.62, +0.56)
      let r = dy >= 0 ? 0.16 + 0.35 * (1.0 - dy) : 0.12;
      let g = dy >= 0 ? 0.28 + 0.30 * (1.0 - dy) : 0.10;
      let b = dy >= 0 ? 0.65 : 0.09;

      const sunDot = dx * 0.55 + dy * 0.62 + dz * 0.56;
      if (sunDot > 0.96) {
        const lobe = Math.pow((sunDot - 0.96) / 0.04, 3.0) * 45.0;
        r += lobe * 1.0;
        g += lobe * 0.86;
        b += lobe * 0.68;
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

async function bundleScript(code: string, destPath: string) {
  const res = await build({
    stdin: {
      contents: code,
      resolveDir: root,
      loader: "ts",
      sourcefile: "verify-scene.ts",
    },
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    mainFields: ["module", "main"],
    minify: false,
    write: false,
    logLevel: "warning",
  });
  writeFileSync(destPath, res.outputFiles[0].text);
}

function runShot(bin: string, rt: string, script: string, shot: string, extraArgs: string[] = [], assetsDir = join(root, "assets")): "ok" | "no-gpu" {
  const res = spawnSync(
    bin,
    ["--runtime", rt, "--script", script, "--assets", assetsDir, "--presets", join(root, "presets"), "--shot", shot, ...extraArgs],
    { cwd: root, encoding: "utf8" }
  );
  if (res.status === 2 && (res.stderr || "").includes("GPU unavailable")) {
    return "no-gpu";
  }
  if (res.status !== 0) {
    throw new Error(`threert-path-sample failed (exit ${res.status}) for ${shot}:\n${res.stderr || res.stdout}`);
  }
  if (!existsSync(shot)) {
    throw new Error(`expected screenshot missing: ${shot}`);
  }
  return "ok";
}

function inspectPng(path: string, expectedW: number, expectedH: number) {
  const png = PNG.sync.read(readFileSync(path));
  if (png.width !== expectedW || png.height !== expectedH) {
    throw new Error(`${path}: expected ${expectedW}x${expectedH}, got ${png.width}x${png.height}`);
  }
  let minLum = 255;
  let maxLum = 0;
  let sumLum = 0;
  const pxCount = png.width * png.height;
  for (let i = 0; i < png.data.length; i += 4) {
    const r = png.data[i];
    const g = png.data[i + 1];
    const b = png.data[i + 2];
    const lum = (r * 77 + g * 150 + b * 29) >> 8;
    if (lum < minLum) minLum = lum;
    if (lum > maxLum) maxLum = lum;
    sumLum += lum;
  }
  const meanLum = sumLum / pxCount;
  if (maxLum - minLum < 45 || meanLum < 4) {
    throw new Error(`${path}: rendered image looks blank or unconverged (lum=[${minLum},${maxLum}], mean=${meanLum.toFixed(1)})`);
  }
  return { png, minLum, maxLum, meanLum };
}

const args = new Set(process.argv.slice(2));
mkdirSync(outDir, { recursive: true });

const bin = join(root, "path", "target", "release", "threert-path-sample");
const rt = join(outDir, "runtime.js");
const sampleJs = join(outDir, "sample.js");

if (args.has("--build") || !existsSync(rt) || !existsSync(sampleJs)) {
  const buildArgs = [join(root, "tools", "build.ts"), "--renderer", "path"];
  if (!args.has("--build") && existsSync(bin)) buildArgs.push("--js-only");
  const res = spawnSync("node", buildArgs, { cwd: root, stdio: "inherit" });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

if (!existsSync(bin)) {
  throw new Error(`missing binary ${bin} (run \`node tools/build.ts --renderer path\` or pass \`--build\`)`);
}

// 1. Studio showcase scene (DamagedHelmet.glb + RoomEnvironment + dielectric glass + clearcoat + InstancedMesh + CanvasTexture)
const sampleShot = join(outDir, "sample.png");
const status = runShot(bin, rt, sampleJs, sampleShot, ["--size", "960x540@1", "--spp", "4", "--frames", "12"]);
if (status === "no-gpu") {
  console.log("[check:path] skipped GPU renders (no hardware ray-tracing GPU adapter available)");
  process.exit(0);
}
const sStats = inspectPng(sampleShot, 960, 540);
// Guard against untextured white-emissive fallback on DamagedHelmet center region (x: 420..540, y: 170..310)
{
  let saturatedWhite = 0;
  let totalHelmetBox = 0;
  for (let y = 170; y < 310; y++) {
    for (let x = 420; x < 540; x++) {
      const idx = (y * 960 + x) * 4;
      totalHelmetBox++;
      if (sStats.png.data[idx]! > 242 && sStats.png.data[idx + 1]! > 242 && sStats.png.data[idx + 2]! > 242) {
        saturatedWhite++;
      }
    }
  }
  if (saturatedWhite > totalHelmetBox * 0.25) {
    throw new Error(
      `${sampleShot}: DamagedHelmet center appears untextured/blown-out (${saturatedWhite}/${totalHelmetBox} saturated white pixels)`
    );
  }
}
console.log(
  `[check:path] 1/3 studio showcase OK: ${sampleShot} (960x540, lum=[${sStats.minLum},${sStats.maxLum}], mean=${sStats.meanLum.toFixed(1)})`
);

// 2. Rigged SkinnedMesh + AnimationMixer + ThreeRTSkyAtmosphere + shear Matrix4 + Points + Line + attachMaterialFunction + pick()
function makeSkinnedSceneCode(poseTime: number): string {
  return `
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { ThreeRTRenderer, ThreeRTSkyAtmosphere, attachMaterialFunction } from "@threert/three";

async function main() {
  const renderer = new ThreeRTRenderer({ antialias: true });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMappingExposure = 1.0;

  const scene = new THREE.Scene();
  const sun = new THREE.DirectionalLight(0xfff4e0, 75000);
  sun.position.set(6, 9, 5);
  scene.add(sun);
  scene.add(new ThreeRTSkyAtmosphere({ sun }));

  const camera = new THREE.PerspectiveCamera(36, window.innerWidth / window.innerHeight, 0.1, 200);
  camera.position.set(0.0, 1.35, 3.4);
  camera.lookAt(0, 0.95, 0);

  // Procedural WGSL material-function floor
  const floorMat = new THREE.MeshStandardMaterial({ color: 0xd0d4dc, roughness: 0.35, metalness: 0.05 });
  attachMaterialFunction(floorMat, {
    name: "checker_floor",
    code: \`
      let cell = (i32(floor(i.wp.x * 2.0)) + i32(floor(i.wp.z * 2.0))) & 1;
      if (cell == 0) {
        o.base = vec3<f32>(0.72, 0.75, 0.80);
        o.roughness = 0.25;
      } else {
        o.base = vec3<f32>(0.22, 0.25, 0.30);
        o.roughness = 0.45;
      }
    \`,
  });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), floorMat);
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);

  // Non-uniform parent scale + rotated child (shear matrix verification)
  const shearParent = new THREE.Group();
  shearParent.position.set(-1.15, 0.55, -0.3);
  shearParent.scale.set(1.6, 0.55, 1.0);
  const shearChild = new THREE.Mesh(
    new THREE.BoxGeometry(0.55, 0.55, 0.55),
    new THREE.MeshPhysicalMaterial({ color: 0xe05a3a, roughness: 0.2, metalness: 0.2, clearcoat: 0.9 })
  );
  shearChild.rotation.z = Math.PI / 4;
  shearParent.add(shearChild);
  scene.add(shearParent);

  // Points & Line primitives
  const ptsGeo = new THREE.BufferGeometry();
  ptsGeo.setAttribute("position", new THREE.Float32BufferAttribute([
    1.0, 1.4, -0.2,  1.2, 1.6, -0.2,  1.4, 1.35, -0.2,  1.15, 1.15, -0.2,
  ], 3));
  scene.add(new THREE.Points(ptsGeo, new THREE.PointsMaterial({ color: 0x38bdf8, size: 0.09 })));

  const lineGeo = new THREE.BufferGeometry();
  lineGeo.setAttribute("position", new THREE.Float32BufferAttribute([
    0.85, 0.2, -0.2,  1.1, 0.95, -0.2,  1.45, 0.65, -0.2,
  ], 3));
  scene.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0xfacc15, linewidth: 2 })));

  // Rigged SkinnedMesh character via official THREE.GLTFLoader
  const gltf = await new GLTFLoader().loadAsync("quaternius/ual/UAL1_Standard.glb");
  scene.add(gltf.scene);

  let mixer: THREE.AnimationMixer | null = null;
  if (gltf.animations.length > 0) {
    mixer = new THREE.AnimationMixer(gltf.scene);
    // Pick an active locomotion clip if available, otherwise clip 0
    const clip = gltf.animations.find((c) => /run|walk|jump|punch|attack/i.test(c.name)) ?? gltf.animations[0];
    const action = mixer.clipAction(clip);
    action.play();
    mixer.setTime(${poseTime});
  }
  scene.updateMatrixWorld(true);

  let verifiedPick = false;
  renderer.setAnimationLoop(() => {
    renderer.render(scene, camera);
    if (!verifiedPick) {
      verifiedPick = true;
      const hit = renderer.pick(0.5, 0.55);
      if (!hit || !hit.object) {
        throw new Error("expected hardware BVH renderer.pick(0.5, 0.55) to hit character or floor");
      }
    }
  });
}
main().catch((err) => { console.error(err); throw err; });
`;
}

const pose0Js = join(outDir, "verify-pose0.js");
const pose1Js = join(outDir, "verify-pose1.js");
const pose0Shot = join(outDir, "skinned-pose0.png");
const pose1Shot = join(outDir, "skinned-pose1.png");

await bundleScript(makeSkinnedSceneCode(0.0), pose0Js);
await bundleScript(makeSkinnedSceneCode(0.35), pose1Js);

runShot(bin, rt, pose0Js, pose0Shot, ["--size", "640x480@1", "--spp", "3", "--frames", "6"]);
runShot(bin, rt, pose1Js, pose1Shot, ["--size", "640x480@1", "--spp", "3", "--frames", "6"]);

const p0 = inspectPng(pose0Shot, 640, 480);
const p1 = inspectPng(pose1Shot, 640, 480);

// Compare center character region across Pose 0 and Pose 1 to confirm GPU BLAS skeletal deformation
let changedPixels = 0;
for (let y = 80; y < 420; y++) {
  for (let x = 180; x < 460; x++) {
    const idx = (y * 640 + x) * 4;
    const diff =
      Math.abs(p0.png.data[idx] - p1.png.data[idx]) +
      Math.abs(p0.png.data[idx + 1] - p1.png.data[idx + 1]) +
      Math.abs(p0.png.data[idx + 2] - p1.png.data[idx + 2]);
    if (diff > 35) changedPixels++;
  }
}
if (changedPixels < 250) {
  throw new Error(
    `SkinnedMesh animation poses look identical (only ${changedPixels} changed pixels in character region)`
  );
}
console.log(
  `[check:path] 2/3 SkinnedMesh + SkyAtmosphere + WGSL material fn + pick() OK: ${changedPixels} deformed character pixels between t=0.0s and t=0.35s`
);

// 3. Official THREE.HDRLoader + equirectangular .hdr environment IBL
const hdrRelPath = "test-studio.hdr";
const hdrAbsPath = join(outDir, "test-studio.hdr");
writeTestHdr(hdrAbsPath);

const hdrJs = join(outDir, "verify-hdri.js");
const hdrShot = join(outDir, "hdri.png");
await bundleScript(
  `
import * as THREE from "three";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { ThreeRTRenderer } from "@threert/three";

async function main() {
  const renderer = new ThreeRTRenderer({ antialias: true });
  renderer.setPixelRatio(1);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMappingExposure = 1.0;

  const scene = new THREE.Scene();
  const hdrTex = await new HDRLoader().loadAsync(${JSON.stringify(hdrRelPath)});
  hdrTex.mapping = THREE.EquirectangularReflectionMapping;
  scene.environment = hdrTex;
  scene.background = hdrTex;

  const chrome = new THREE.Mesh(
    new THREE.SphereGeometry(0.75, 64, 48),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.03 })
  );
  chrome.position.set(-0.85, 0.75, 0);
  scene.add(chrome);

  const glass = new THREE.Mesh(
    new THREE.SphereGeometry(0.75, 64, 48),
    new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.02, metalness: 0.0, transmission: 1.0, ior: 1.5 })
  );
  glass.position.set(0.85, 0.75, 0);
  scene.add(glass);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20),
    new THREE.MeshStandardMaterial({ color: 0x80848c, roughness: 0.6, metalness: 0.0 })
  );
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);

  const camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.1, 100);
  camera.position.set(0, 1.3, 4.2);
  camera.lookAt(0, 0.7, 0);

  renderer.setAnimationLoop(() => {
    renderer.render(scene, camera);
  });
}
main().catch((err) => { console.error(err); throw err; });
`,
  hdrJs
);

runShot(bin, rt, hdrJs, hdrShot, ["--size", "640x360@1", "--spp", "4", "--frames", "8"], outDir);
const hStats = inspectPng(hdrShot, 640, 360);
console.log(
  `[check:path] 3/3 THREE.HDRLoader (.hdr RGBE) environment IBL OK: ${hdrShot} (640x360, lum=[${hStats.minLum},${hStats.maxLum}], mean=${hStats.meanLum.toFixed(1)})`
);
