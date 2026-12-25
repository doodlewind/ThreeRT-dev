// End-to-end GPU verification gate for `@threert/three/path` (`PathTracedRenderer`) on the native JSC host (`path/`).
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
//   4. Node materials (TSL): panels lit by nothing but their own emission, each a node material compiled into a
//      material function (`@threert/three/tsl`): a constant, a function written in WGSL (`wgslFn`), a texture (which
//      way is up), a uniform changed while running, a slot that cannot be compiled (the standard material shows),
//      which way `uv().y` runs, read by a node and in a lookup scaled along it, three materials that say the
//      colour they show with no light on them (an unlit type's colorNode, an outputNode, a fragmentNode), and the
//      object's own space (positionLocal on a turned panel, on one turned while running, modelWorldMatrix), and
//      positionNode: panels narrowed by a vertex function, by one whose uniform changes while running, and by one
//      that reads the clock; and a panel whose nodes are `rayTraced(raster, traced)` (`@threert/three/nodes`): the
//      path tracer's colour and shape, where the rasterizer's node reads the screen. A second picture: what a hit is given of the instance and of the vertices (copies
//      coloured by `instanceIndex`, by an attribute of each instance, and a mesh's vertex colours read by a node).
//   5. `THREE.Sprite`: the sprites of a material as one particle system of the engine.
//   6. Sprite node materials: quads placed by the material's positionNode, scaleNode and rotationNode, compiled into
//      a particle function; a sprite, a mesh and an instanced mesh drawn as many times as three.js draws them.
//   7. Points: a `THREE.Points` as a quad each point of three.js's size (`PointsMaterial`, and a points node
//      material's nodes), and a points node material on a sprite and a mesh.
//   8. Fat lines (`LineSegments2`, `Line2`): a width in pixels as quads the view places, cut to the segment with
//      round ends; dashes, each end's colour (from one to the other with a `LineMaterial`, each over its half with
//      a `Line2NodeMaterial`); a width in the world's units as round tubes, dashed as flat bands; what changes
//      while running.
//   9. Thin lines: `THREE.Line`, `LineSegments` and `LineLoop`, one pixel of the picture wide.
//  10. The picture's look: three.js's by default (no tone mapping, in which `toneMappingExposure` does not count, no
//      bloom, no vignette), and a tone mapping and its exposure set while running, each against what three.js's
//      own shader functions give for the same colours; a material's `toneMapped: false`.
//  11. Lamps: the light of point and spot lights over the distance (`decay`, `distance`) and over the cone
//      (`penumbra`), against three.js's formulas.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  const reference = extraArgs.indexOf("--reference-spp");
  if (reference !== -1 && !res.stderr.includes(`offline reference spp=${extraArgs[reference + 1]} denoiser=off`)) {
    throw new Error(`expected an offline reference: ${res.stderr}`);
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

const bin = process.platform === "win32" ? join(outDir, "threert-path-sample.exe") :
  join(resolve(root, "path", process.env.CARGO_TARGET_DIR ?? "target"), "release", "threert-path-sample");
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
  `[check:path] 1/11 studio showcase OK: ${sampleShot} (960x540, lum=[${sStats.minLum},${sStats.maxLum}], mean=${sStats.meanLum.toFixed(1)})`
);

// A script that throws as it is set up: the host says what was thrown and exits 1. (It ended on a fault: its page was
// reset after the script's context was gone.)
{
  const thrower = join(outDir, "throws.js");
  writeFileSync(thrower, 'throw new Error("thrown as the script is set up");\n');
  const res = spawnSync(bin, ["--runtime", rt, "--script", thrower, "--assets", join(root, "assets"), "--presets", join(root, "presets"), "--size", "64x64@1", "--frames", "1"], { cwd: root, encoding: "utf8" });
  if (res.status !== 1 || res.signal || !(res.stderr || "").includes("thrown as the script is set up")) {
    throw new Error(`a script that throws as it is set up: expected exit 1 with its error, got exit ${res.status}${res.signal ? ` (${res.signal})` : ""}:\n${res.stderr || res.stdout}`);
  }
  console.log("[check:path] a script that throws as it is set up OK: exit 1, its error said");
}

// 2. Rigged SkinnedMesh + AnimationMixer + ThreeRTSkyAtmosphere + shear Matrix4 + Points + Line + attachMaterialFunction + pick()
function makeSkinnedSceneCode(poseTime: number): string {
  return `
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { PathTracedRenderer, ThreeRTSkyAtmosphere, attachMaterialFunction } from "@threert/three/path";

async function main() {
  const renderer = new PathTracedRenderer({ antialias: true });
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
  `[check:path] 2/11 SkinnedMesh + SkyAtmosphere + WGSL material fn + pick() OK: ${changedPixels} deformed character pixels between t=0.0s and t=0.35s`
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
import { PathTracedRenderer } from "@threert/three/path";

async function main() {
  const renderer = new PathTracedRenderer({ antialias: true });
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
  `[check:path] 3/11 THREE.HDRLoader (.hdr RGBE) environment IBL OK: ${hdrShot} (640x360, lum=[${hStats.minLum},${hStats.maxLum}], mean=${hStats.meanLum.toFixed(1)})`
);

// 4. three.js node materials (TSL) compiled into material functions
const tslJs = join(outDir, "verify-tsl.js");
let tslShot = join(outDir, "tsl.png");
await bundleScript(
  `
import * as THREE from "three/webgpu";
import { texture, uv, vec2, vec3, vec4, float, uniform, wgslFn, screenUV, step, positionLocal, positionWorld, normalLocal, modelWorldMatrix, modelWorldMatrixInverse, modelNormalMatrix, mix, time } from "three/tsl";
import { PathTracedRenderer } from "@threert/three/tsl";
import { rayTraced } from "@threert/three/nodes";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(window.innerWidth, window.innerHeight);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);

// Nothing lights the panels: what is seen of each is what its emission node says.
// (Four rows of five: column 0..4, row 0 the upper.)
const rowY = [1.2, 0.4, -0.4, -1.2];
const panel = (column, row, set) => {
  const m = new THREE.MeshStandardNodeMaterial();
  m.colorNode = vec4(0, 0, 0, 1);
  m.roughnessNode = float(1);
  set(m);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.7), m);
  mesh.position.set((column - 2) * 1.1, rowY[row], 0);
  scene.add(mesh);
  m.userData.mesh = mesh;
  return m;
};
panel(0, 0, (m) => { m.emissiveNode = vec3(1, 0, 0); });
const halves = wgslFn("fn halves(at: vec2<f32>) -> vec3<f32> { return select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.0, 1.0, 0.0), at.x < 0.5); }");
panel(1, 0, (m) => { m.emissiveNode = halves({ at: uv() }); });
// Two rows of a data texture: the first row is the bottom one (flipY false), as three.js draws it.
const rows = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255]), 2, 2);
rows.colorSpace = THREE.SRGBColorSpace;
rows.magFilter = rows.minFilter = THREE.NearestFilter;
rows.needsUpdate = true;
panel(2, 0, (m) => { m.emissiveNode = texture(rows, uv()).rgb; });
const tint = uniform(new THREE.Color(0, 1, 0));
panel(3, 0, (m) => { m.emissiveNode = tint; });
// Screen space is not a hit's: the slot is left out, and the material's own emissive colour is what shows.
const kept = panel(4, 0, (m) => { m.emissiveNode = vec3(screenUV, 1); });
kept.emissive.set(1, 1, 0);
kept.name = "screen_space";
// Which way v runs. A node that reads uv().y: green above the middle, blue below.
panel(0, 1, (m) => { m.emissiveNode = vec3(0, step(0.5, uv().y), step(uv().y, 0.5)); });
// A lookup scaled along v: the lower half of the texture, its first row, over the whole panel.
panel(1, 1, (m) => { m.emissiveNode = texture(rows, uv().mul(vec2(1, 0.5))).rgb; });
// Materials that say the colour they show: seen with no light in the scene, and not by their emission slot.
const shown = (column, material) => {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.7), material);
  mesh.position.set((column - 2) * 1.1, rowY[1], 0);
  scene.add(mesh);
};
const basic = new THREE.MeshBasicNodeMaterial();
basic.colorNode = vec4(0, 1, 1, 1);
shown(2, basic);
const whole = new THREE.NodeMaterial();
whole.fragmentNode = vec4(1, 0, 1, 1);
shown(3, whole);
const final = new THREE.MeshStandardNodeMaterial();
final.outputNode = vec4(1, 1, 0, 1);
shown(4, final);
// The object's own space. Red where the panel's own x is positive, blue where it is negative: on a panel turned half
// way round, red is on the left.
const ownSides = () => vec3(step(0, positionLocal.x), 0, step(positionLocal.x, 0));
panel(0, 2, (m) => { m.emissiveNode = ownSides(); }).userData.mesh.rotation.z = Math.PI;
// The same on a panel that is turned while running (the engine moves it in place: its matrix must go with it).
const turning = panel(1, 2, (m) => { m.emissiveNode = ownSides(); }).userData.mesh;
// Where the object's own up points, from its matrix: down for a panel turned half way round (blue), up otherwise (green).
const ownUp = () => { const up = modelWorldMatrix.mul(vec4(0, 1, 0, 0)).y; return vec3(0, step(0, up), step(up, 0)); };
panel(2, 2, (m) => { m.emissiveNode = ownUp(); }).userData.mesh.rotation.z = Math.PI;
panel(3, 2, (m) => { m.emissiveNode = ownUp(); });
// The matrix's inverse and its normal matrix, on a panel turned half way round: red where the world point taken back
// has a positive x (the left), green where the object's normal taken to the world faces the camera (everywhere).
panel(4, 2, (m) => { m.emissiveNode = vec3(step(0, modelWorldMatrixInverse.mul(vec4(positionWorld, 1)).x), step(0, modelNormalMatrix.mul(normalLocal).z), 0); }).userData.mesh.rotation.z = Math.PI;
// positionNode: a vertex function moves the panel's corners in the panel's own space. Narrowed to half its width: its
// middle is lit, its sides are not there.
panel(0, 3, (m) => { m.emissiveNode = vec3(1, 0, 0); m.positionNode = positionLocal.mul(vec3(0.5, 1, 1)); });
// By a uniform that changes while running: whole at first, then half its height.
const squash = uniform(1);
panel(1, 3, (m) => { m.emissiveNode = vec3(0, 1, 0); m.positionNode = positionLocal.mul(vec3(1, squash, 1)); });
// By the clock: whole for the first quarter of a second, half its width after (the picture is taken at half a second).
panel(2, 3, (m) => { m.emissiveNode = vec3(0, 0, 1); m.positionNode = positionLocal.mul(vec3(mix(1, 0.5, step(0.25, time)), 1, 1)); });
// Moved as an object while its function moves its corners: narrowed, and turned a quarter (its long side lies).
const turned = panel(3, 3, (m) => { m.emissiveNode = vec3(1, 0, 1); m.positionNode = positionLocal.mul(vec3(0.5, 1, 1)); }).userData.mesh;
// A node of the path tracer's own. The rasterizer's reads the screen: compiled, it would leave the slot to the
// standard material (red here). The path tracer's is cyan, and narrows the panel, which the rasterizer's does not.
const own = panel(4, 3, (m) => {
  m.emissiveNode = rayTraced(vec3(screenUV, 1), vec3(0, 1, 1));
  m.positionNode = rayTraced(positionLocal, positionLocal.mul(vec3(0.5, 1, 1)));
});
own.emissive.set(1, 0, 0);

let frame = 0;
renderer.setAnimationLoop(() => {
  if (++frame === 6) {
    tint.value.set(1, 0, 1); // a uniform changed while running: no compile, the parameters only
    turning.rotation.z = Math.PI;
    squash.value = 0.5;
    turned.rotation.z = Math.PI / 2;
  }
  renderer.render(scene, camera);
});
`,
  tslJs
);

runShot(bin, rt, tslJs, tslShot, ["--size", "640x360@1", "--spp", "4", "--frames", "30"], outDir);
let tslPng = PNG.sync.read(readFileSync(tslShot));
/** Where a panel is in the scene (as the script above places it). */
const at = (column: number, row: number, dx = 0, dy = 0): [number, number] => [(column - 2) * 1.1 + dx, [1.2, 0.4, -0.4, -1.2][row]! + dy];
/** The mean colour of a square of the picture around a point given in the scene's units (the camera is 6 away, 30 degrees). */
const meanAt = (x: number, y: number): [number, number, number] => {
  const halfH = 6 * Math.tan((15 * Math.PI) / 180);
  const cx = Math.round((x / (halfH * (640 / 360)) * 0.5 + 0.5) * 640);
  const cy = Math.round((-y / halfH * 0.5 + 0.5) * 360);
  const sum = [0, 0, 0];
  let n = 0;
  for (let py = cy - 8; py <= cy + 8; py++) {
    for (let px = cx - 8; px <= cx + 8; px++) {
      const o = (py * tslPng.width + px) * 4;
      sum[0] += tslPng.data[o]!;
      sum[1] += tslPng.data[o + 1]!;
      sum[2] += tslPng.data[o + 2]!;
      n++;
    }
  }
  return [sum[0]! / n, sum[1]! / n, sum[2]! / n];
};
/** Nothing is there: every channel dark. */
const expectDark = (label: string, at: [number, number]) => {
  const c = meanAt(at[0], at[1]);
  if (Math.max(...c) > 40) throw new Error(`${tslShot}: ${label}: expected nothing there, got rgb(${c.map((v) => v.toFixed(0)).join(", ")})`);
};
/** `on` are the channels that must be lit, the others must be well under them. */
const expectColour = (label: string, at: [number, number], on: number[]) => {
  const c = meanAt(at[0], at[1]);
  const lit = Math.min(...on.map((k) => c[k]!));
  const dark = Math.max(0, ...[0, 1, 2].filter((k) => !on.includes(k)).map((k) => c[k]!));
  if (lit < 60 || dark > lit * 0.5) {
    throw new Error(`${tslShot}: ${label}: expected channels [${on.map((k) => "rgb"[k]).join("")}] lit and the others dark, got rgb(${c.map((v) => v.toFixed(0)).join(", ")})`);
  }
};
expectColour("a constant emission node (red)", at(0, 0), [0]);
expectColour("a WGSL function, where uv.x < 0.5 (green)", at(1, 0, -0.17), [1]);
expectColour("a WGSL function, where uv.x >= 0.5 (blue)", at(1, 0, 0.17), [2]);
expectColour("a data texture's first row, at the bottom (red)", at(2, 0, 0, -0.17), [0]);
expectColour("a data texture's second row, at the top (blue)", at(2, 0, 0, 0.17), [2]);
expectColour("a uniform changed while running (green -> magenta)", at(3, 0), [0, 2]);
expectColour("a slot that is not compiled leaves the standard material (yellow)", at(4, 0), [0, 1]);
expectColour("uv().y read by a node, above the middle (green)", at(0, 1, 0, 0.17), [1]);
expectColour("uv().y read by a node, below the middle (blue)", at(0, 1, 0, -0.17), [2]);
// (Toward the top the panel turns blue: the engine has no nearest filter, and the lookup ends half way between the
// two rows. three.js, with the texture's NearestFilter, draws the whole panel red.)
expectColour("a lookup scaled along v, above the middle (the first row: red)", at(1, 1, 0, 0.1), [0]);
expectColour("a lookup scaled along v, at the bottom (the first row: red)", at(1, 1, 0, -0.24), [0]);
expectColour("an unlit type's colorNode, with no light on it (cyan)", at(2, 1), [1, 2]);
expectColour("a fragmentNode (magenta)", at(3, 1), [0, 2]);
expectColour("an outputNode on a lit type (yellow)", at(4, 1), [0, 1]);
expectColour("positionLocal on a panel turned half way round, left (its own +x: red)", at(0, 2, -0.17), [0]);
expectColour("positionLocal on a panel turned half way round, right (its own -x: blue)", at(0, 2, 0.17), [2]);
expectColour("positionLocal on a panel turned while running, left (red)", at(1, 2, -0.17), [0]);
expectColour("positionLocal on a panel turned while running, right (blue)", at(1, 2, 0.17), [2]);
expectColour("modelWorldMatrix of a panel turned half way round (its up points down: blue)", at(2, 2), [2]);
expectColour("modelWorldMatrix of a panel as it was made (its up points up: green)", at(3, 2), [1]);
expectColour("modelWorldMatrixInverse and modelNormalMatrix on a turned panel, left (yellow)", at(4, 2, -0.17), [0, 1]);
expectColour("modelWorldMatrixInverse and modelNormalMatrix on a turned panel, right (green)", at(4, 2, 0.17), [1]);
expectColour("a panel narrowed by its positionNode, its middle (red)", at(0, 3), [0]);
expectDark("a panel narrowed by its positionNode, its left side", at(0, 3, -0.27));
expectDark("a panel narrowed by its positionNode, its right side", at(0, 3, 0.27));
expectColour("a panel squashed by a uniform changed while running, its middle (green)", at(1, 3), [1]);
expectDark("a panel squashed by a uniform changed while running, its top", at(1, 3, 0, 0.27));
expectColour("a panel squashed by a uniform changed while running, its side (as wide as it was: green)", at(1, 3, 0.27), [1]);
expectColour("a panel narrowed by the clock, its middle (blue)", at(2, 3), [2]);
expectDark("a panel narrowed by the clock, its side at half a second", at(2, 3, 0.27));
expectColour("a narrowed panel turned a quarter while running, its side (its long side lies: magenta)", at(3, 3, 0.27), [0, 2]);
expectDark("a narrowed panel turned a quarter while running, its top", at(3, 3, 0, 0.27));
expectColour("rayTraced: the path tracer's node, where the rasterizer's reads the screen (cyan, not the standard material's red)", at(4, 3), [1, 2]);
expectDark("rayTraced in a positionNode: the panel narrowed by the path tracer's node, its side", at(4, 3, 0.27));

// What a hit is given of the instance and of the vertices: unlit panels, seen with no light in the scene.
const inputsJs = join(outDir, "verify-tsl-inputs.js");
tslShot = join(outDir, "tsl-inputs.png");
await bundleScript(
  `
import * as THREE from "three/webgpu";
import { vec3, vec4, float, mix, step, instanceIndex, attribute, vertexColor } from "three/tsl";
import { PathTracedRenderer } from "@threert/three/tsl";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(window.innerWidth, window.innerHeight);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);
const rowY = [1.2, 0.4, -0.4, -1.2];
const unlit = (colorNode, options = {}) => { const m = new THREE.MeshBasicNodeMaterial(options); m.colorNode = colorNode; return m; };
// Copies of one panel across a row, each at a column.
const copies = (row, columns, geometry, material) => {
  const mesh = new THREE.InstancedMesh(geometry, material, columns.length);
  columns.forEach((column, k) => mesh.setMatrixAt(k, new THREE.Matrix4().makeTranslation((column - 2) * 1.1, rowY[row], 0)));
  scene.add(mesh);
  return mesh;
};
// Row 0: three copies coloured by which copy each is (0 red, 1 green, 2 blue).
const index = float(instanceIndex);
copies(0, [0, 1, 2], new THREE.PlaneGeometry(0.7, 0.7), unlit(vec4(step(index, 0.5), step(0.5, index).mul(step(index, 1.5)), step(1.5, index), 1)));
// Row 1: two copies coloured by an attribute of each instance (yellow, cyan), halved by another (the second is dimmer
// but its channels are the same).
const painted = new THREE.PlaneGeometry(0.7, 0.7);
painted.setAttribute("paint", new THREE.InstancedBufferAttribute(new Float32Array([1, 1, 0, 0, 1, 1]), 3));
painted.setAttribute("strength", new THREE.InstancedBufferAttribute(new Float32Array([1, 0.6]), 1));
copies(1, [0, 1], painted, unlit(vec4(attribute("paint", "vec3").mul(attribute("strength", "float")), 1)));
// Row 2: a mesh's vertex colours. Its left vertices red, its right ones blue: read by a node (column 0), and
// multiplied into a green and white colour node by a material with vertexColors (column 1: left dark, right...).
const sided = (left, right) => {
  const g = new THREE.PlaneGeometry(0.7, 0.7);
  const p = g.getAttribute("position");
  const c = new Float32Array(p.count * 3);
  for (let k = 0; k < p.count; k++) c.set(p.getX(k) < 0 ? left : right, k * 3);
  g.setAttribute("color", new THREE.BufferAttribute(c, 3));
  return g;
};
const put = (column, row, geometry, material) => { const mesh = new THREE.Mesh(geometry, material); mesh.position.set((column - 2) * 1.1, rowY[row], 0); scene.add(mesh); };
put(0, 2, sided([1, 0, 0], [0, 0, 1]), unlit(vertexColor()));
put(1, 2, sided([0, 0, 0], [1, 1, 1]), unlit(vec4(0, 1, 0, 1), { vertexColors: true }));
// (The same node on a geometry without colours: white.)
put(2, 2, new THREE.PlaneGeometry(0.7, 0.7), unlit(vertexColor()));
// Row 3: one warm colour, as a constant and as base and emission maps. Use
// midtones because the endpoints survive an accidental second sRGB decode.
const swatch = (rgb, space) => {
  const t = new THREE.DataTexture(new Uint8Array([...rgb, 255]), 1, 1);
  t.colorSpace = space;
  t.needsUpdate = true;
  return t;
};
const srgb = swatch([188, 137, 99], THREE.SRGBColorSpace);
const linear = swatch([128, 64, 32], THREE.LinearSRGBColorSpace);
put(0, 3, new THREE.PlaneGeometry(0.7, 0.7), new THREE.MeshBasicMaterial({ color: 0xbc8963 }));
for (const [i, map] of [srgb, linear].entries()) {
  put(1 + i, 3, new THREE.PlaneGeometry(0.7, 0.7), new THREE.MeshBasicMaterial({ map }));
  put(3 + i, 3, new THREE.PlaneGeometry(0.7, 0.7), new THREE.MeshStandardMaterial({ color: 0, emissive: 0xffffff, emissiveMap: map }));
}
renderer.setAnimationLoop(() => renderer.render(scene, camera));
`,
  inputsJs
);
runShot(bin, rt, inputsJs, tslShot, ["--size", "640x360@1", "--spp", "4", "--frames", "30"], outDir);
tslPng = PNG.sync.read(readFileSync(tslShot));
expectColour("the first copy, by instanceIndex (red)", at(0, 0), [0]);
expectColour("the second copy, by instanceIndex (green)", at(1, 0), [1]);
expectColour("the third copy, by instanceIndex (blue)", at(2, 0), [2]);
expectColour("a copy coloured by an attribute of each instance (yellow)", at(0, 1), [0, 1]);
expectColour("the next copy's own (cyan)", at(1, 1), [1, 2]);
expectColour("vertex colours read by a node, the left vertices' (red)", at(0, 2, -0.27), [0]);
expectColour("vertex colours read by a node, the right vertices' (blue)", at(0, 2, 0.27), [2]);
// (The colours run from the left vertices' black to the right ones' white across the panel.)
{
  const [left, right] = [meanAt(...at(1, 2, -0.27)), meanAt(...at(1, 2, 0.27))];
  if (!(left[1] < right[1] * 0.5)) throw new Error(`${tslShot}: a colour node times the vertex colours of a material with vertexColors: expected the left (black vertices) well under the right, got green ${left[1].toFixed(0)} against ${right[1].toFixed(0)}`);
}
expectColour("a colour node times the vertex colours of a material with vertexColors, the right (green)", at(1, 2, 0.27), [1]);
expectColour("vertex colours read on a geometry that has none (white)", at(2, 2), [0, 1, 2]);
const warm = meanAt(...at(0, 3));
if (!(warm[0] > warm[1] && warm[1] > warm[2] && warm[2] > 10)) throw new Error(`${tslShot}: missing reference colour ${warm}`);
for (const [column, label] of ["sRGB base", "linear base", "sRGB emission", "linear emission"].entries()) {
  const rgb = meanAt(...at(column + 1, 3));
  if (rgb.some((value, i) => Math.abs(value - warm[i]!) > 4)) throw new Error(`${tslShot}: ${label} expected ${warm}, got ${rgb}`);
}
tslShot = join(outDir, "tsl.png");
console.log(`[check:path] 4/11 node materials (TSL) as material functions OK: ${tslShot} (constant, wgslFn, texture rows, live uniform, dropped slot, the direction of v, shown colours, the object's own space, positionNode, rayTraced; and in tsl-inputs.png the copy's index, per-instance attributes, vertex colours)`);

// Camera rays through red meshes in front of an unlit blue wall. A blended
// hit can occur at most once per path. Sample enough paths for a colour check.
const panesJs = join(outDir, "verify-mesh-opacity.js");
tslShot = join(outDir, "mesh-opacity.png");
await bundleScript(
  `
import * as THREE from "three";
import { PathTracedRenderer } from "@threert/three/path";
const renderer = new PathTracedRenderer();
renderer.setSize(window.innerWidth, window.innerHeight);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.z = 6;
const wall = new THREE.Mesh(new THREE.PlaneGeometry(10, 5), new THREE.MeshBasicMaterial({ color: 0x0000ff }));
wall.position.z = -0.5;
scene.add(wall);
const plane = new THREE.PlaneGeometry(0.7, 0.7);
const red = (opacity, opts) => new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: true, opacity, ...opts });
const put = (col, row, material) => {
  const pane = new THREE.Mesh(plane, material);
  pane.position.set((col-2)*1.1, 1.2-row*0.8, 0);
  scene.add(pane);
};
for (let col = 0; col < 5; col++) {
  const opacity = col / 4;
  const map = new THREE.DataTexture(new Uint8Array([255, 255, 255, Math.round(opacity*255)]), 1, 1);
  map.needsUpdate = true;
  put(col, 0, red(opacity));
  put(col, 1, new THREE.MeshStandardMaterial({ color: 0, emissive: 0xff0000, opacity, transparent: true }));
  put(col, 2, red(0.5, { map }));
}
put(0, 3, red(0.25, { alphaTest: 0.5 }));
put(1, 3, red(0.75, { alphaTest: 0.5 }));
put(2, 3, red(0.25, { transparent: false }));
put(3, 3, red(0.75, { alphaTest: 0.5, transparent: false }));
const layers = new THREE.InstancedMesh(plane, red(0.5), 2);
for (let i = 0; i < 2; i++) layers.setMatrixAt(i, new THREE.Matrix4().makeTranslation(2.2, -1.2, -0.1*i));
scene.add(layers);
renderer.setAnimationLoop(() => renderer.render(scene, camera));
`,
  panesJs
);
runShot(bin, rt, panesJs, tslShot, ["--size", "640x360@1", "--spp", "8", "--frames", "16"], outDir);
tslPng = PNG.sync.read(readFileSync(tslShot));
for (let col = 0; col < 5; col++) {
  // Linear RGB over blue. Two independently covered half panes leave 25% blue.
  const red = [col/4, col/4, col/8, [0, 0.75, 1, 1, 0.75][col]!];
  for (const [row, amount] of red.entries()) {
    const actual = meanAt(...at(col, row));
    const expected = [amount, 0, 1-amount].map(v => v === 0 ? 0 : 255 * (1.055*v**(1/2.4) - 0.055));
    if (actual.some((v, i) => Math.abs(v - expected[i]!) > 10)) {
      throw new Error(`${tslShot}: mesh opacity at (${col},${row}), expected ${expected}, got ${actual}`);
    }
  }
}
console.log(`[check:path] mesh opacity OK: ${tslShot} (transparent, map alpha, cutout, emission and overlapping instances)`);

// 5. THREE.Sprite: the sprites of a material as one particle system of the engine. Nothing lights the scene: what is
// seen of a sprite is its material's colour. The panels' grid is the one above (five columns, rows of 0.8).
const spritesJs = join(outDir, "verify-sprites.js");
tslShot = join(outDir, "sprites.png");
await bundleScript(
  `
import * as THREE from "three";
import { PathTracedRenderer } from "@threert/three/path";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(window.innerWidth, window.innerHeight);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);
const rowY = [1.2, 0.4, -0.4, -1.2];
const put = (column, row, material, sx = 0.7, sy = sx, parent = scene) => {
  const s = new THREE.Sprite(material);
  s.position.set((column - 2) * 1.1, rowY[row], 0);
  s.scale.set(sx, sy, 1);
  parent.add(s);
  return s;
};
const colour = (hex, options = {}) => new THREE.SpriteMaterial({ color: hex, ...options });
const red = colour(0xff0000, { transparent: false }), green = colour(0x00ff00), blue = colour(0x0000ff);
// Row 0: a surface of the scene (not blended); a blended one; a wide one; one held by its left edge; a wide one
// turned a quarter (tall).
put(0, 0, red);
put(1, 0, green);
put(2, 0, blue, 0.7, 0.2);
put(3, 0, green, 0.5).center.set(0, 0.5);
put(4, 0, colour(0xff00ff, { rotation: Math.PI / 2 }), 0.7, 0.2);
// Row 1, while the frames run: one comes (its material's system has room), one goes, one moves a column, one is
// hidden, one is turned a quarter.
const goes = put(1, 1, green), moves = put(2, 1, blue), hides = put(4, 1, green);
const turning = colour(0xffff00);
put(0, 2, turning, 0.7, 0.2);
// Row 2 (after the turning one): a map's left and right, a map's top and bottom, a size on screen far behind the
// panels, under a parent twice the size.
const map = (texel) => {
  const px = new Uint8Array(4 * 4 * 4);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) px.set(texel(x, y), (y * 4 + x) * 4);
  const t = new THREE.DataTexture(px, 4, 4, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  t.needsUpdate = true;
  return t;
};
// (A DataTexture's first row is the picture's bottom.)
put(1, 2, new THREE.SpriteMaterial({ map: map((x) => (x < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255])) }));
put(2, 2, new THREE.SpriteMaterial({ map: map((x, y) => (y < 2 ? [0, 0, 255, 255] : [0, 255, 0, 255])) }));
const far = new THREE.Sprite(colour(0x00ffff, { sizeAttenuation: false }));
far.position.set(1.1 * 16 / 6, rowY[2] * 16 / 6, -10);
far.scale.set(0.1, 0.1, 1);
scene.add(far);
const parent = new THREE.Group();
parent.position.set(2 * 1.1, rowY[2], 0);
parent.scale.setScalar(2);
parent.rotation.z = 1;
scene.add(parent);
parent.add(new THREE.Sprite(colour(0xff0000)));
parent.children[0].scale.set(0.3, 0.1, 1);
let frame = 0;
renderer.setAnimationLoop(() => {
  if (frame === 10) {
    put(0, 1, red);
    scene.remove(goes);
    moves.position.x = (3 - 2) * 1.1;
    hides.visible = false;
    turning.rotation = Math.PI / 2;
  }
  renderer.render(scene, camera);
  frame++;
});
`,
  spritesJs
);
runShot(bin, rt, spritesJs, tslShot, ["--size", "640x360@1", "--spp", "4", "--frames", "30"], outDir);
tslPng = PNG.sync.read(readFileSync(tslShot));
expectColour("a sprite that is a surface of the scene (red)", at(0, 0), [0]);
expectColour("a blended sprite (green)", at(1, 0), [1]);
expectColour("a wide sprite, its middle (blue)", at(2, 0), [2]);
expectColour("a wide sprite, its side (blue)", at(2, 0, 0.27), [2]);
expectDark("a wide sprite, above it", at(2, 0, 0, 0.27));
expectColour("a sprite held by its left edge, right of where it is (green)", at(3, 0, 0.27), [1]);
expectDark("a sprite held by its left edge, left of where it is", at(3, 0, -0.2));
expectColour("a wide sprite turned a quarter, above its middle (magenta)", at(4, 0, 0, 0.27), [0, 2]);
expectDark("a wide sprite turned a quarter, its side", at(4, 0, 0.27));
expectColour("a sprite that came while running (red)", at(0, 1), [0]);
expectDark("a sprite that went while running", at(1, 1));
expectDark("a sprite that moved while running, where it was", at(2, 1));
expectColour("a sprite that moved while running, where it is (blue)", at(3, 1), [2]);
expectDark("a sprite hidden while running", at(4, 1));
expectColour("a sprite whose material was turned a quarter while running, above its middle (yellow)", at(0, 2, 0, 0.27), [0, 1]);
expectDark("a sprite whose material was turned a quarter while running, its side", at(0, 2, 0.27));
expectColour("a map's left half (red)", at(1, 2, -0.17), [0]);
expectColour("a map's right half (blue)", at(1, 2, 0.17), [2]);
expectColour("a map's top half (green)", at(2, 2, 0, 0.17), [1]);
expectColour("a map's bottom half (blue)", at(2, 2, 0, -0.17), [2]);
// (A tenth of the view's height times its tangent: 0.6 of the panels' units across, 16 m from the camera as 6 m.)
expectColour("a size on screen, far behind (cyan)", at(3, 2, 0.2), [1, 2]);
expectDark("a size on screen, past its size", at(3, 2, 0.42));
// (0.3 x 0.1 under a parent of twice the size: 0.6 wide, 0.2 tall; the parent's turn is not the sprite's.)
expectColour("a sprite under a parent twice the size, its side (red)", at(4, 2, 0.2), [0]);
expectDark("a sprite under a parent twice the size, above it", at(4, 2, 0, 0.27));
console.log(`[check:path] 5/11 THREE.Sprite as particle systems OK: ${tslShot} (a surface and a blended one, size, anchor, turn, coming, going, moving, hiding and turning while running, a map's directions, a size on screen, a parent's scale)`);


// 6. Sprite node materials: the quads placed by the material's nodes, compiled into a particle function. The same
// grid, nothing lights the scene.
const quadsJs = join(outDir, "verify-sprite-nodes.js");
tslShot = join(outDir, "sprite-nodes.png");
await bundleScript(
  `
import * as THREE from "three/webgpu";
import { vec2, vec3, vec4, float, step, uniform, uv, instanceIndex, instancedBufferAttribute, attribute, userData, range } from "three/tsl";
import { PathTracedRenderer } from "@threert/three/tsl";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(window.innerWidth, window.innerHeight);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);
const rowY = [1.2, 0.4, -0.4, -1.2];
const x = (column) => (column - 2) * 1.1;
const quads = (set, options = {}) => { const m = new THREE.SpriteNodeMaterial({ transparent: false, ...options }); set(m); return m; };
const at = (object, column, row) => { object.position.set(x(column), rowY[row], 0); scene.add(object); return object; };
const index = float(instanceIndex);

// Row 0, columns 0 to 2: one sprite drawn three times, each quad placed (in the sprite's own space) and coloured by
// an attribute of each instance.
{
  const places = new THREE.InstancedBufferAttribute(new Float32Array([x(0), 0, 0, x(1), 0, 0, x(2), 0, 0]), 3);
  const colours = new THREE.InstancedBufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 3);
  const s = new THREE.Sprite(quads((m) => { m.positionNode = instancedBufferAttribute(places); m.colorNode = vec4(instancedBufferAttribute(colours), 1); m.scaleNode = uniform(0.7); }));
  s.count = 3;
  s.position.y = rowY[0];
  scene.add(s);
}
// Column 3: a wide quad (scaleNode) turned a quarter by a uniform changed while running (rotationNode).
const quarter = uniform(0);
at(new THREE.Sprite(quads((m) => { m.scaleNode = vec2(0.7, 0.2); m.rotationNode = quarter; m.colorNode = vec4(1, 0, 1, 1); })), 3, 0);
// Column 4: two quads by the instance's index, the lower yellow, the upper cyan.
at(new THREE.Sprite(quads((m) => { m.positionNode = vec3(0, index.mul(0.4).sub(0.2), 0); m.scaleNode = vec2(0.3, 0.3); m.colorNode = vec4(step(index, 0.5), 1, step(0.5, index), 1); })), 4, 0).count = 2;

// Row 1, columns 0 to 2: three sprites of one material, each tinted and turned by its own userData (the first is
// wide and turned a quarter). Column 3: one whose userData changes while running.
const own = quads((m) => { m.rotationNode = userData("turn", "float"); m.colorNode = vec4(userData("tint", "color"), 1); });
const each = (column, tint, turn, sx, sy) => { const s = new THREE.Sprite(own); s.userData = { tint: new THREE.Color(...tint), turn }; s.scale.set(sx, sy, 1); return at(s, column, 1); };
each(0, [1, 0, 0], Math.PI / 2, 0.7, 0.2);
each(1, [0, 1, 0], 0, 0.7, 0.7);
each(2, [0, 0, 1], 0, 0.7, 0.7);
const changes = each(3, [0, 1, 0], 0, 0.7, 0.7);
// Column 4: a quad placed by a positionNode in the space of its parent, which is twice the size and moves while running.
const moved = new THREE.Group();
moved.position.set(x(4) - 0.5, rowY[1], 0);
moved.scale.setScalar(2);
moved.add(new THREE.Sprite(quads((m) => { m.positionNode = vec3(0.1, 0, 0); m.scaleNode = vec2(0.125, 0.125); m.colorNode = vec4(1, 1, 1, 1); })));
scene.add(moved);

// Row 2, columns 0 and 1: a mesh drawn twice (count), its quad its geometry's: wide and low.
at(new THREE.Mesh(new THREE.PlaneGeometry(0.7, 0.2), quads((m) => { m.positionNode = vec3(index.mul(1.1), 0, 0); m.colorNode = vec4(step(index, 0.5), 0, step(0.5, index), 1); })), 0, 2).count = 2;
// Column 2: an instanced mesh whose geometry is off its origin (the quad is right of where it is held); its
// instance's matrix is not the quad's.
{
  const g = new THREE.PlaneGeometry(0.3, 0.6);
  g.translate(0.15, 0, 0);
  const copies = new THREE.InstancedMesh(g, quads((m) => { m.colorNode = vec4(0, 1, 0, 1); }), 1);
  copies.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 5, 0));
  at(copies, 2, 2);
}
// Column 3: a mesh of an instanced geometry: as many quads as the geometry says, placed and coloured by its
// attributes by name (the third, white, is not drawn).
{
  const g = new THREE.InstancedBufferGeometry().copy(new THREE.PlaneGeometry(0.3, 0.3));
  g.instanceCount = 2;
  g.setAttribute("offset", new THREE.InstancedBufferAttribute(new Float32Array([0, -0.2, 0, 0, 0.2, 0, -0.45, 0, 0]), 3));
  g.setAttribute("tint", new THREE.InstancedBufferAttribute(new Float32Array([1, 1, 0, 0, 1, 1, 1, 1, 1]), 3));
  at(new THREE.Mesh(g, quads((m) => { m.positionNode = attribute("offset", "vec3"); m.colorNode = vec4(attribute("tint", "vec3"), 1); })), 3, 2);
}
// Column 4: a size on screen (sizeAttenuation: false), placed far behind the panels by a positionNode.
{
  const s = new THREE.Sprite(quads((m) => { m.positionNode = vec3(x(4) * 16 / 6, rowY[2] * 16 / 6, 0); m.scaleNode = vec2(0.1, 0.1); m.colorNode = vec4(0, 1, 1, 1); }, { sizeAttenuation: false }));
  s.position.z = -10;
  scene.add(s);
}

// Row 3, column 0: range(): sixty quads about a place, each with a green of its own (a value of each instance that
// three.js makes of the instance's index and a seed of the object).
at(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), quads((m) => {
  m.positionNode = range(new THREE.Vector3(-0.2, -0.05, 0), new THREE.Vector3(0.2, 0.05, 0));
  m.scaleNode = uniform(0.3);
  m.colorNode = vec4(range(new THREE.Color(0, 0.6, 0), new THREE.Color(0, 1, 0)).rgb, 1);
})), 0, 3).count = 60;
// Column 1: a blended one. Column 2: one cut out by its opacityNode, its left half left.
at(new THREE.Sprite(quads((m) => { m.scaleNode = vec2(0.7, 0.7); m.colorNode = vec4(1, 1, 0, 1); }, { transparent: true })), 1, 3);
at(new THREE.Sprite(quads((m) => { m.scaleNode = vec2(0.7, 0.7); m.colorNode = vec4(1, 0, 0, 1); m.opacityNode = step(uv().x, 0.5); }, { alphaTest: 0.5 })), 2, 3);
// Column 3: an attribute changed while running (blue -> green). Column 4: a count changed while running (one quad,
// then a second above it).
const paint = new THREE.InstancedBufferAttribute(new Float32Array([0, 0, 1]), 3);
at(new THREE.Sprite(quads((m) => { m.scaleNode = vec2(0.7, 0.7); m.colorNode = vec4(instancedBufferAttribute(paint), 1); })), 3, 3);
const more = at(new THREE.Sprite(quads((m) => { m.positionNode = vec3(0, index.mul(0.4).sub(0.2), 0); m.scaleNode = vec2(0.3, 0.3); m.colorNode = vec4(1, 1, 1, 1); })), 4, 3);

let frame = 0;
renderer.setAnimationLoop(() => {
  if (frame === 10) {
    quarter.value = Math.PI / 2;
    changes.userData.tint.setRGB(1, 0, 1);
    moved.position.x = x(4);
    paint.setXYZ(0, 0, 1, 0);
    paint.needsUpdate = true;
    more.count = 2;
  }
  renderer.render(scene, camera);
  frame++;
});
`,
  quadsJs
);
runShot(bin, rt, quadsJs, tslShot, ["--size", "640x360@1", "--spp", "4", "--frames", "30"], outDir);
tslPng = PNG.sync.read(readFileSync(tslShot));
expectColour("a sprite drawn three times, the first by its attributes (red)", at(0, 0), [0]);
expectColour("the second (green)", at(1, 0), [1]);
expectColour("the third (blue)", at(2, 0), [2]);
expectColour("a wide quad turned a quarter by a uniform changed while running, above its middle (magenta)", at(3, 0, 0, 0.27), [0, 2]);
expectDark("a wide quad turned a quarter by a uniform changed while running, its side", at(3, 0, 0.27));
expectColour("two quads by the instance's index, the lower (yellow)", at(4, 0, 0, -0.2), [0, 1]);
expectColour("two quads by the instance's index, the upper (cyan)", at(4, 0, 0, 0.2), [1, 2]);
expectColour("a sprite tinted and turned by its userData, above its middle (red)", at(0, 1, 0, 0.27), [0]);
expectDark("a sprite turned by its userData, its side", at(0, 1, 0.27));
expectColour("the next sprite of the material, by its own userData (green)", at(1, 1), [1]);
expectColour("the third (blue)", at(2, 1), [2]);
expectColour("a sprite whose userData changed while running (green -> magenta)", at(3, 1), [0, 2]);
expectColour("a quad under a parent moved while running, where it is (white)", at(4, 1, 0.2), [0, 1, 2]);
expectDark("a quad under a parent moved while running, where it was", at(4, 1, -0.3));
expectColour("a mesh drawn twice, the first quad (red)", at(0, 2), [0]);
expectColour("a mesh's quad is its geometry's: its side (red)", at(0, 2, 0.27), [0]);
expectDark("a mesh's quad is its geometry's: above it", at(0, 2, 0, 0.27));
expectColour("a mesh drawn twice, the second quad (blue)", at(1, 2), [2]);
expectColour("an instanced mesh whose geometry is off its origin, right of where it is held (green)", at(2, 2, 0.15), [1]);
expectDark("an instanced mesh whose geometry is off its origin, left of where it is held", at(2, 2, -0.15));
expectColour("an instanced geometry's first quad, by its attributes by name (yellow)", at(3, 2, 0, -0.2), [0, 1]);
expectColour("an instanced geometry's second quad (cyan)", at(3, 2, 0, 0.2), [1, 2]);
expectDark("an instanced geometry's third instance, past its instanceCount", at(3, 2, -0.45));
expectColour("a size on screen placed by a positionNode, far behind (cyan)", at(4, 2, 0.2), [1, 2]);
expectDark("a size on screen, past its size", at(4, 2, 0.42));
expectColour("range(): quads spread to the right of the mesh (green)", at(0, 3, 0.2), [1]);
expectColour("range(): quads spread to the left of the mesh (green)", at(0, 3, -0.2), [1]);
expectDark("range(): past where the quads are spread", at(0, 3, 0.5));
expectColour("a blended quad (yellow)", at(1, 3), [0, 1]);
expectColour("a quad cut out by its opacityNode, the half left (red)", at(2, 3, -0.17), [0]);
expectDark("a quad cut out by its opacityNode, the half cut", at(2, 3, 0.17));
expectColour("an attribute changed while running (blue -> green)", at(3, 3), [1]);
expectColour("a count changed while running, the first quad (white)", at(4, 3, 0, -0.2), [0, 1, 2]);
expectColour("a count changed while running, the second quad (white)", at(4, 3, 0, 0.2), [0, 1, 2]);
console.log(`[check:path] 6/11 sprite node materials as particle functions OK: ${tslShot} (attributes and the index of each instance, scale and turn, userData of each object, a parent, a mesh's and an instanced mesh's quads, an instanced geometry, a size on screen, range(), blended and cut out, a uniform, userData, an attribute and a count changed while running)`);


// 7. Points: a `THREE.Points` drawn as a quad each point of three.js's size (a `PointsMaterial`, and a points node
// material's nodes), and a points node material on a sprite and on a mesh. The same grid, nothing lights the scene.
// (At 640 x 360 and 30 degrees a pixel is 0.00893 of the panels' units where they are: 60 pixels are 0.536, and an
// attenuated size of 2 is twice the tangent of 15 degrees, 0.536 too.)
const pointsJs = join(outDir, "verify-points.js");
tslShot = join(outDir, "points.png");
await bundleScript(
  `
import * as THREE from "three/webgpu";
import { vec2, vec3, vec4, float, step, uniform, instanceIndex, attribute, positionLocal } from "three/tsl";
import { PathTracedRenderer } from "@threert/three/tsl";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(window.innerWidth, window.innerHeight);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);
const rowY = [1.2, 0.4, -0.4, -1.2];
const x = (column) => (column - 2) * 1.1;
const at = (object, column, row) => { object.position.set(x(column), rowY[row], 0); scene.add(object); return object; };
const cloud = (places, colours, more = {}) => {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(places, 3));
  if (colours) g.setAttribute("color", new THREE.Float32BufferAttribute(colours, 3));
  for (const [name, [values, size]] of Object.entries(more)) g.setAttribute(name, new THREE.Float32BufferAttribute(values, size));
  return g;
};
const nodes = (set, options = {}) => { const m = new THREE.PointsNodeMaterial(options); set(m); return m; };
const index = float(instanceIndex);

// Row 0, columns 0 to 2: one cloud of three points, each its own colour, under an object three times the size
// (where the points are is the object's, a point's size is not).
{
  const c = new THREE.Points(cloud([x(0) / 3, 0, 0, x(1) / 3, 0, 0, x(2) / 3, 0, 0], [1, 0, 0, 0, 1, 0, 0, 0, 1]), new THREE.PointsMaterial({ size: 2, vertexColors: true }));
  c.position.y = rowY[0];
  c.scale.setScalar(3);
  scene.add(c);
}
// Column 3: a size in pixels (sizeAttenuation: false), far behind the panels.
{
  const c = new THREE.Points(cloud([x(3) * 16 / 6, rowY[0] * 16 / 6, 0]), new THREE.PointsMaterial({ size: 60, sizeAttenuation: false, color: 0x00ffff }));
  c.position.z = -10;
  scene.add(c);
}
// Column 4: a picture. Its first row is the bottom one (red, blue), its second the top (green).
{
  const picture = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 0, 255, 0, 255]), 2, 2);
  picture.colorSpace = THREE.SRGBColorSpace;
  picture.needsUpdate = true;
  at(new THREE.Points(cloud([0, 0, 0]), new THREE.PointsMaterial({ size: 2, map: picture })), 4, 0);
}

// Row 1, columns 0 and 1: a point moved while running. Columns 2 and 3: two points of which the first is drawn,
// then the second (drawRange). Column 4: a size changed while running.
const moves = at(new THREE.Points(cloud([0, 0, 0]), new THREE.PointsMaterial({ size: 2, color: 0xff0000 })), 0, 1);
const ranged = new THREE.Points(cloud([x(2), 0, 0, x(3), 0, 0], [1, 1, 0, 1, 0, 1]), new THREE.PointsMaterial({ size: 2, vertexColors: true }));
ranged.geometry.setDrawRange(0, 1);
ranged.position.y = rowY[1];
scene.add(ranged);
const grows = at(new THREE.Points(cloud([0, 0, 0]), new THREE.PointsMaterial({ size: 0.6, color: 0x00ff00 })), 4, 1);

// Row 2: a points node material on a sprite and on a mesh. Column 0: a size in pixels. Column 1: attenuated, on a
// sprite three times the size (not the point's).
at(new THREE.Sprite(nodes((m) => { m.colorNode = vec4(1, 0, 0, 1); }, { size: 60, sizeAttenuation: false })), 0, 2);
at(new THREE.Sprite(nodes((m) => { m.colorNode = vec4(0, 1, 0, 1); }, { size: 2 })), 1, 2).scale.set(3, 3, 1);
// Column 2: wide by its scaleNode and turned a quarter: three.js turns a point's corner before it sizes it, so it
// stays wide.
at(new THREE.Sprite(nodes((m) => { m.sizeNode = float(2); m.scaleNode = vec2(1, 0.3); m.rotationNode = float(Math.PI / 2); m.colorNode = vec4(0, 0, 1, 1); })), 2, 2);
// Column 3: a mesh's quad is its geometry's, in units of the point's size: wide, right of where it is held.
{
  const g = new THREE.PlaneGeometry(1, 0.3);
  g.translate(0.5, 0, 0);
  at(new THREE.Mesh(g, nodes((m) => { m.colorNode = vec4(1, 1, 0, 1); }, { size: 50, sizeAttenuation: false })), 3, 2);
}
// Column 4: two points by the instance's index, the lower magenta, the upper cyan.
at(new THREE.Sprite(nodes((m) => { m.positionNode = vec3(0, index.mul(0.5).sub(0.25), 0); m.colorNode = vec4(step(index, 0.5), step(0.5, index), 1, 1); }, { size: 0.9 })), 4, 2).count = 2;

// Row 3: a points node material on a THREE.Points. Column 0: a colour node. Column 1: white times the vertex's
// colour (vertexColors).
at(new THREE.Points(cloud([0, 0, 0]), nodes((m) => { m.colorNode = vec4(1, 0, 1, 1); }, { size: 2 })), 0, 3);
at(new THREE.Points(cloud([0, 0, 0], [0, 1, 0]), nodes((m) => { m.colorNode = vec4(1, 1, 1, 1); }, { size: 2, vertexColors: true })), 1, 3);
// Columns 2 and 3: a size of each vertex (an attribute by its name): the first large, the second small.
{
  const c = new THREE.Points(cloud([x(2), 0, 0, x(3), 0, 0], null, { scale: [[2, 0.5], 1] }), nodes((m) => { m.sizeNode = attribute("scale", "float"); m.colorNode = vec4(1, 1, 0, 1); }));
  c.position.y = rowY[3];
  scene.add(c);
}
// Column 4: a vertex lifted by a positionNode whose uniform changes while running; its colour where it is in the
// object's space (blue below the object's origin, red at it).
const lift = uniform(0);
at(new THREE.Points(cloud([0, -0.36, 0]), nodes((m) => { m.positionNode = positionLocal.add(vec3(0, lift, 0)); m.colorNode = vec4(step(-0.1, positionLocal.y), 0, step(positionLocal.y, -0.1), 1); }, { size: 1 })), 4, 3);

let frame = 0;
renderer.setAnimationLoop(() => {
  if (frame === 10) {
    moves.geometry.getAttribute("position").setX(0, 1.1).needsUpdate = true;
    ranged.geometry.setDrawRange(1, 1);
    grows.material.size = 2;
    lift.value = 0.36;
  }
  renderer.render(scene, camera);
  frame++;
});
`,
  pointsJs
);
runShot(bin, rt, pointsJs, tslShot, ["--size", "640x360@1", "--spp", "4", "--frames", "30"], outDir);
tslPng = PNG.sync.read(readFileSync(tslShot));
expectColour("a cloud's first point, by its vertex's colour (red)", at(0, 0), [0]);
expectColour("its second (green)", at(1, 0), [1]);
expectColour("its third (blue)", at(2, 0), [2]);
expectColour("an attenuated point's size: a size of 2 is 0.536 across, inside it (red)", at(0, 0, 0.17), [0]);
expectDark("an attenuated point's size is not its object's scale: past it", at(0, 0, 0.42));
expectColour("a point of a size in pixels, far behind: 60 pixels across, inside it (cyan)", at(3, 0, 0.17), [1, 2]);
expectDark("a point of a size in pixels, past its size", at(3, 0, 0.42));
expectColour("a point's picture, bottom left (red)", at(4, 0, -0.134, -0.134), [0]);
expectColour("a point's picture, bottom right (blue)", at(4, 0, 0.134, -0.134), [2]);
expectColour("a point's picture, top (green)", at(4, 0, 0, 0.134), [1]);
expectDark("a point moved while running, where it was", at(0, 1));
expectColour("a point moved while running, where it is (red)", at(1, 1), [0]);
expectDark("a point no longer in the drawRange", at(2, 1));
expectColour("a point that came into the drawRange while running (magenta)", at(3, 1), [0, 2]);
expectColour("a point whose size changed while running, inside the new size (green)", at(4, 1, 0.17), [1]);
expectColour("a points node material on a sprite, a size in pixels, inside it (red)", at(0, 2, 0.17), [0]);
expectDark("a points node material on a sprite, past its size", at(0, 2, 0.42));
expectColour("an attenuated point on a sprite three times the size, inside it (green)", at(1, 2, 0.17), [1]);
expectDark("an attenuated point on a sprite three times the size: the sprite's scale is not the point's", at(1, 2, 0.42));
expectColour("a wide point turned a quarter stays wide, its side (blue)", at(2, 2, 0.17), [2]);
expectDark("a wide point turned a quarter stays wide, above it", at(2, 2, 0, 0.2));
expectColour("a mesh's point is its geometry's, right of where it is held (yellow)", at(3, 2, 0.22), [0, 1]);
expectDark("a mesh's point, left of where it is held", at(3, 2, -0.2));
expectDark("a mesh's point, above it", at(3, 2, 0.22, 0.2));
expectColour("two points by the instance's index, the lower (magenta)", at(4, 2, 0, -0.25), [0, 2]);
expectColour("two points by the instance's index, the upper (cyan)", at(4, 2, 0, 0.25), [1, 2]);
expectColour("a colour node on a THREE.Points (magenta)", at(0, 3), [0, 2]);
expectDark("a node material's point on a THREE.Points, past its size", at(0, 3, 0.42));
expectColour("vertexColors on a node material: white times the vertex's colour (green)", at(1, 3), [1]);
expectColour("a size of each vertex, the large one, inside it (yellow)", at(2, 3, 0.17), [0, 1]);
expectColour("a size of each vertex, the small one (yellow)", at(3, 3), [0, 1]);
expectDark("a size of each vertex, the small one, past its size", at(3, 3, 0.17));
expectColour("a vertex lifted by a positionNode's uniform changed while running, where it is (red: the object's origin)", at(4, 3), [0]);
expectDark("a vertex lifted while running, where it was", at(4, 3, 0, -0.41));
console.log(`[check:path] 7/11 points OK: ${tslShot} (a THREE.Points' vertex colours, attenuated and pixel sizes, a picture's directions, a point moved, the drawRange and a size changed while running; a points node material on a sprite and a mesh; nodes on a THREE.Points: a colour, vertexColors, a size of each vertex, a positionNode)`);

// 8. Fat lines: `LineSegments2` and `Line2` with a `LineMaterial` and a `Line2NodeMaterial`. The same grid, nothing
// lights the scene. (At 640 x 360 and 30 degrees a pixel is 0.00893 of the panels' units where they are: a width of
// 24 pixels is 0.214, half of it 0.107.)
const linesJs = join(outDir, "verify-lines.js");
tslShot = join(outDir, "lines.png");
await bundleScript(
  `
import * as THREE from "three/webgpu";
import { PathTracedRenderer } from "@threert/three/tsl";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineSegments2 as NodeLineSegments2 } from "three/examples/jsm/lines/webgpu/LineSegments2.js";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setPixelRatio(1);
renderer.setSize(window.innerWidth, window.innerHeight);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);
const rowY = [1.2, 0.4, -0.4, -1.2];
const x = (column) => (column - 2) * 1.1;
const at = (object, column, row) => { object.position.set(x(column), rowY[row], 0); scene.add(object); return object; };
const segments = (places, colours) => {
  const g = new LineSegmentsGeometry();
  g.setPositions(places);
  if (colours) g.setColors(colours);
  return g;
};
const line = (places, material, colours) => { const l = new LineSegments2(segments(places, colours), material); l.computeLineDistances(); return l; };
const gl = (parameters) => new LineMaterial(parameters);
const gpu = (parameters) => new THREE.Line2NodeMaterial(parameters);
const across = [-0.3, 0, 0, 0.3, 0, 0];
const upright = [0, -0.2, 0, 0, 0.2, 0];
const redToBlue = [1, 0, 0, 0, 0, 1];

// Row 0: a width in pixels. Column 0: 24 pixels. Column 1: on an object three times the size (the width is not the
// object's). Column 2: dashes and gaps of 0.2. Column 3: each end's colour, from one to the other. Column 4: with a
// Line2NodeMaterial, each over its half.
at(line(across, gl({ color: 0xff0000, linewidth: 24 })), 0, 0);
at(line(across.map((v) => v / 3), gl({ color: 0x00ff00, linewidth: 24 })), 1, 0).scale.setScalar(3);
at(line(across, gl({ color: 0x0000ff, linewidth: 24, dashed: true, dashSize: 0.2, gapSize: 0.2 })), 2, 0);
at(line(across, gl({ color: 0xffffff, linewidth: 24, vertexColors: true }), redToBlue), 3, 0);
at(new NodeLineSegments2(segments(across, redToBlue), gpu({ color: 0xffffff, linewidth: 24, vertexColors: true })), 4, 0);

// Row 1: a width in the world's units, 0.2. Column 0: a tube. Column 1: on an object three times the size. Column
// 2: dashed, a flat band. Column 3 (in pixels again): one that blends, half over a green panel behind it. Column 4:
// a segment that ends behind the camera, drawn as far as the near plane.
at(line(upright, gl({ color: 0xff00ff, linewidth: 0.2, worldUnits: true })), 0, 1);
at(line(upright.map((v) => v / 3), gl({ color: 0xffff00, linewidth: 0.2, worldUnits: true })), 1, 1).scale.setScalar(3);
at(line(across, gl({ color: 0x00ffff, linewidth: 0.2, worldUnits: true, dashed: true, dashSize: 0.2, gapSize: 0.2 })), 2, 1);
at(new THREE.Mesh(new THREE.PlaneGeometry(0.6, 0.6), new THREE.MeshBasicMaterial({ color: 0x00ff00 })), 3, 1).position.z = -0.3;
at(line(across, gl({ color: 0xff0000, linewidth: 24, transparent: true, opacity: 0.5 })), 3, 1);
at(line([0, 0, 0, 0, 0, 10], gl({ color: 0xffffff, linewidth: 12 })), 4, 1);

// Row 2: changed while running. Column 0: an end moved. Column 1: two segments, then one drawn. Column 2: a width
// of 4 pixels, then 24. Column 3: the dashes moved along by 0.2. Column 4: a width of 0.05 of the world, then 0.2.
const moved = at(line([-0.3, 0, 0, 0, 0, 0], gl({ color: 0xff0000, linewidth: 24 })), 0, 2);
const fewer = at(line([-0.3, 0, 0, -0.05, 0, 0, 0.05, 0, 0, 0.3, 0, 0], gl({ color: 0x00ff00, linewidth: 24 })), 1, 2);
const wider = at(line(across, gl({ color: 0x0000ff, linewidth: 4 })), 2, 2);
const dashes = at(line(across, gl({ color: 0xffff00, linewidth: 24, dashed: true, dashSize: 0.2, gapSize: 0.2 })), 3, 2);
const thicker = at(line(upright, gl({ color: 0xff00ff, linewidth: 0.05, worldUnits: true })), 4, 2);

// Row 3. Column 0: a Line2 of two segments, round where they meet. Column 1: a Line2NodeMaterial's dashes, scaled
// by 2. Column 2: a tube's two colours, from one end to the other. Column 3: a Line2NodeMaterial's tube, each over
// its half. Column 4: a segment that goes away from the camera, its far end twice as far, across the cell on the
// screen: as many pixels wide at both ends.
{
  const g = new LineGeometry();
  g.setPositions([-0.25, 0, 0, 0, 0, 0, 0, 0.25, 0]);
  at(new Line2(g, gl({ color: 0xff0000, linewidth: 24 })), 0, 3);
}
{
  const l = new NodeLineSegments2(segments(across), gpu({ color: 0x00ffff, linewidth: 24, dashed: true, dashSize: 0.2, gapSize: 0.2 }));
  l.material.scale = 2;
  l.computeLineDistances();
  at(l, 1, 3);
}
at(line(upright, gl({ color: 0xffffff, linewidth: 0.2, worldUnits: true, vertexColors: true }), redToBlue), 2, 3);
at(new NodeLineSegments2(segments(upright, redToBlue), gpu({ color: 0xffffff, linewidth: 0.2, worldUnits: true, vertexColors: true })), 3, 3);
at(line([-0.3, 0, 0, 2 * (x(4) + 0.3) - x(4), 2 * rowY[3] - rowY[3], -6], gl({ color: 0x00ff00, linewidth: 24 })), 4, 3);

let frame = 0;
renderer.setAnimationLoop(() => {
  if (frame === 10) {
    const end = moved.geometry.getAttribute("instanceEnd");
    end.setX(0, 0.3);
    end.data.needsUpdate = true;
    fewer.geometry.instanceCount = 1;
    wider.material.linewidth = 24;
    dashes.material.dashOffset = 0.2;
    thicker.material.linewidth = 0.2;
  }
  renderer.render(scene, camera);
  frame++;
});
`,
  linesJs
);
runShot(bin, rt, linesJs, tslShot, ["--size", "640x360@1", "--spp", "4", "--frames", "30"], outDir);
tslPng = PNG.sync.read(readFileSync(tslShot));
{
  // (A line's outline is checked to a few pixels: the mean of 5 x 5 of them.)
  const mean = ([x, y]: [number, number]): [number, number, number] => {
    const halfH = 6 * Math.tan((15 * Math.PI) / 180);
    const cx = Math.round((x / (halfH * (640 / 360)) * 0.5 + 0.5) * 640);
    const cy = Math.round((-y / halfH * 0.5 + 0.5) * 360);
    const sum = [0, 0, 0];
    for (let py = cy - 2; py <= cy + 2; py++) {
      for (let px = cx - 2; px <= cx + 2; px++) {
        const o = (py * tslPng.width + px) * 4;
        for (let k = 0; k < 3; k++) sum[k] += tslPng.data[o + k]!;
      }
    }
    return [sum[0]! / 25, sum[1]! / 25, sum[2]! / 25];
  };
  const dark = (label: string, where: [number, number]) => {
    const c = mean(where);
    if (Math.max(...c) > 40) throw new Error(`${tslShot}: ${label}: expected nothing there, got rgb(${c.map((v) => v.toFixed(0)).join(", ")})`);
  };
  const lit = (label: string, where: [number, number], on: number[]) => {
    const c = mean(where);
    const least = Math.min(...on.map((k) => c[k]!));
    const others = Math.max(0, ...[0, 1, 2].filter((k) => !on.includes(k)).map((k) => c[k]!));
    if (least < 60 || others > least * 0.5) throw new Error(`${tslShot}: ${label}: expected channels [${on.map((k) => "rgb"[k]).join("")}] lit and the others dark, got rgb(${c.map((v) => v.toFixed(0)).join(", ")})`);
  };
  lit("a line 24 pixels wide, within its width (red)", at(0, 0, 0, 0.08), [0]);
  dark("a line 24 pixels wide, past its width", at(0, 0, 0, 0.14));
  lit("its end is round: past the end, within half the width (red)", at(0, 0, 0.38, 0), [0]);
  dark("its end is round: past the end's corner", at(0, 0, 0.4, 0.1));
  lit("a width in pixels on an object three times the size, within it (green)", at(1, 0, 0, 0.08), [1]);
  dark("a width in pixels is not its object's scale: past it", at(1, 0, 0, 0.14));
  lit("a dashed line, its first dash (blue)", at(2, 0, -0.2, 0), [2]);
  dark("a dashed line, its gap", at(2, 0, 0, 0));
  lit("a dashed line, its second dash (blue)", at(2, 0, 0.2, 0), [2]);
  dark("a dashed line has no round ends: past its end", at(2, 0, 0.34, 0));
  lit("a LineMaterial's colours, at the start (red)", at(3, 0, -0.36, 0), [0]);
  lit("a LineMaterial's colours, half way: both (red and blue)", at(3, 0, 0, 0), [0, 2]);
  lit("a LineMaterial's colours, at the end (blue)", at(3, 0, 0.36, 0), [2]);
  lit("a Line2NodeMaterial's colours, before the middle: the start's (red)", at(4, 0, -0.05, 0), [0]);
  lit("a Line2NodeMaterial's colours, after the middle: the end's (blue)", at(4, 0, 0.05, 0), [2]);
  lit("a tube 0.2 of the world wide, within it (magenta)", at(0, 1, 0.07, 0), [0, 2]);
  dark("a tube 0.2 of the world wide, past it", at(0, 1, 0.135, 0));
  lit("a tube's end is round: past the end, within half the width (magenta)", at(0, 1, 0, 0.27), [0, 2]);
  dark("a tube's end is round: past the end's corner", at(0, 1, 0.09, 0.29));
  lit("a width of the world on an object three times the size, within it (yellow)", at(1, 1, 0.07, 0), [0, 1]);
  dark("a width of the world is not its object's scale: past it", at(1, 1, 0.135, 0));
  lit("a dashed line of the world's width, its first dash (cyan)", at(2, 1, -0.2, 0.07), [1, 2]);
  dark("a dashed line of the world's width, past its width", at(2, 1, -0.2, 0.15));
  dark("a dashed line of the world's width, its gap", at(2, 1, 0, 0));
  lit("a dashed line of the world's width, its end's corner: a flat band (cyan)", at(2, 1, 0.27, 0.07), [1, 2]);
  dark("a dashed line of the world's width, past its end", at(2, 1, 0.34, 0));
  lit("a line that blends, over the panel behind it (red and green)", at(3, 1, 0, 0), [0, 1]);
  lit("the panel beside the line (green)", at(3, 1, 0, 0.2), [1]);
  // (Where the segment is at a depth d: 6 / d times its place, from the middle of the picture.)
  for (const d of [5.5, 5.2]) {
    const [px, py] = [(2.2 * 6) / d, (0.4 * 6) / d];
    lit(`a segment that ends behind the camera, ${6 - d} towards it (white)`, [px, py], [0, 1, 2]);
    dark(`a segment that ends behind the camera, ${6 - d} towards it, beside it`, [px - 0.179 * 0.14, py + 0.984 * 0.14]);
  }
  lit("an end moved while running, where the line now is (red)", at(0, 2, 0.2, 0), [0]);
  lit("two segments of which one is drawn: the first (green)", at(1, 2, -0.2, 0), [1]);
  dark("two segments of which one is drawn: the second", at(1, 2, 0.2, 0));
  lit("a width changed while running, within the new one (blue)", at(2, 2, 0, 0.08), [2]);
  dark("dashes moved along while running: where a dash was", at(3, 2, -0.2, 0));
  lit("dashes moved along while running: where a gap was (yellow)", at(3, 2, 0, 0), [0, 1]);
  lit("a width of the world changed while running, within the new one (magenta)", at(4, 2, 0.07, 0), [0, 2]);
  lit("where two segments of a line meet, within half the width of the corner (red)", at(0, 3, 0.05, -0.05), [0]);
  dark("where two segments of a line meet it is round: past the corner", at(0, 3, 0.1, -0.1));
  lit("a Line2NodeMaterial's dashes scaled by 2, the first dash (cyan)", at(1, 3, -0.25, 0), [1, 2]);
  dark("a Line2NodeMaterial's dashes scaled by 2, the first gap", at(1, 3, -0.15, 0));
  lit("a Line2NodeMaterial's dashes scaled by 2, the second dash (cyan)", at(1, 3, -0.05, 0), [1, 2]);
  lit("a tube's colours, at the start (red)", at(2, 3, 0, -0.25), [0]);
  lit("a tube's colours, half way: both (red and blue)", at(2, 3, 0, 0), [0, 2]);
  lit("a tube's colours, at the end (blue)", at(2, 3, 0, 0.25), [2]);
  lit("a Line2NodeMaterial's tube, before the middle: the start's (red)", at(3, 3, 0, -0.05), [0]);
  lit("a Line2NodeMaterial's tube, after the middle: the end's (blue)", at(3, 3, 0, 0.05), [2]);
  for (const [end, dx] of [["near", -0.25], ["far", 0.25]] as const) {
    lit(`a segment that goes away, its ${end} end: within 24 pixels (green)`, at(4, 3, dx, 0.08), [1]);
    dark(`a segment that goes away, its ${end} end: past 24 pixels`, at(4, 3, dx, 0.14));
  }
}
console.log(`[check:path] 8/11 lines OK: ${tslShot} (widths in pixels and of the world, round ends and joints, dashes, each end's colour by both materials, a segment that goes away and one through the near plane, and an end, the drawn count, a width and the dashes changed while running)`);

// 9. Thin lines: `THREE.Line`, `LineSegments` and `LineLoop`, one pixel of the picture wide. The same grid, nothing
// lights the scene; the renderer's pixel ratio is 2, so the picture is 1280 x 720 and a line half a logical pixel.
const thinJs = join(outDir, "verify-thin-lines.js");
tslShot = join(outDir, "thin-lines.png");
await bundleScript(
  `
import * as THREE from "three";
import { PathTracedRenderer } from "@threert/three/path";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setPixelRatio(2);
renderer.setSize(window.innerWidth, window.innerHeight);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);
const rowY = [1.2, 0.4, -0.4, -1.2];
const x = (column) => (column - 2) * 1.1;
const at = (object, column, row) => { object.position.set(x(column), rowY[row], 0); scene.add(object); return object; };
const places = (p, colours) => {
  const g = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(p, 3));
  if (colours) g.setAttribute("color", new THREE.Float32BufferAttribute(colours, 3));
  return g;
};
const basic = (parameters) => new THREE.LineBasicMaterial(parameters);

// Row 0. Column 0: a THREE.Line of two segments, a material whose linewidth is 8 (three.js does not read it); white,
// as the segment that goes away is: their widths are measured.
// Column 1: a LineSegments of two, nothing between them. Column 2: a LineLoop, closed. Column 3: a
// LineDashedMaterial, dashes and gaps of 0.2. Column 4: the geometry's colours, from one end's to the other's.
at(new THREE.Line(places([-0.3, -0.2, 0, 0.3, -0.2, 0, 0.3, 0.2, 0]), basic({ color: 0xffffff, linewidth: 8 })), 0, 0);
at(new THREE.LineSegments(places([-0.3, 0.15, 0, 0.3, 0.15, 0, -0.3, -0.15, 0, 0.3, -0.15, 0]), basic({ color: 0x00ff00 })), 1, 0);
at(new THREE.LineLoop(places([-0.3, -0.2, 0, 0.3, -0.2, 0, 0, 0.2, 0]), basic({ color: 0x0000ff })), 2, 0);
{
  const l = new THREE.Line(places([-0.3, 0, 0, 0.3, 0, 0]), new THREE.LineDashedMaterial({ color: 0xffffff, dashSize: 0.2, gapSize: 0.2 }));
  l.computeLineDistances();
  at(l, 3, 0);
}
at(new THREE.Line(places([-0.3, 0, 0, 0.3, 0, 0], [1, 0, 0, 0, 0, 1]), basic({ color: 0xffffff, vertexColors: true })), 4, 0);

// Row 1. Column 0: a square's top and bottom by the index. Column 1: three segments, then its drawRange the middle
// one. Column 2: an end moved while running. Column 3: a segment that goes away from the camera, its far end twice
// as far, across the cell on the screen. Column 4: a GridHelper that faces the camera, its middle lines red and the
// others green.
{
  const g = places([-0.3, 0.2, 0, 0.3, 0.2, 0, 0.3, -0.2, 0, -0.3, -0.2, 0]);
  g.setIndex([0, 1, 2, 3]);
  at(new THREE.LineSegments(g, basic({ color: 0xffff00 })), 0, 1);
}
const ranged = at(new THREE.Line(places([-0.3, 0, 0, -0.1, 0, 0, 0.1, 0, 0, 0.3, 0, 0]), basic({ color: 0x00ffff })), 1, 1);
const moved = at(new THREE.Line(places([-0.3, 0, 0, 0, 0, 0]), basic({ color: 0xff00ff })), 2, 1);
at(new THREE.Line(places([-0.3, 0, 0, 2 * (x(3) + 0.3) - x(3), 2 * rowY[1] - rowY[1], -6]), basic({ color: 0xffffff })), 3, 1);
at(new THREE.GridHelper(0.6, 2, 0xff0000, 0x00ff00), 4, 1).rotation.x = Math.PI / 2;

// Row 2: what the picture shows of white and of a half, a quarter, an eighth and a sixteenth of its light, to
// measure the lines by.
for (let k = 0; k < 5; k++) at(new THREE.Mesh(new THREE.PlaneGeometry(0.4, 0.4), new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(0.5 ** k, 0.5 ** k, 0.5 ** k) })), k, 2);

let frame = 0;
renderer.setAnimationLoop(() => {
  if (frame === 10) {
    ranged.geometry.setDrawRange(1, 2);
    const position = moved.geometry.getAttribute("position");
    position.setX(1, 0.3);
    position.needsUpdate = true;
  }
  renderer.render(scene, camera);
  frame++;
});
`,
  thinJs
);
runShot(bin, rt, thinJs, tslShot, ["--size", "640x360@2", "--spp", "4", "--frames", "30"], outDir);
tslPng = PNG.sync.read(readFileSync(tslShot));
if (tslPng.width !== 1280 || tslPng.height !== 720) throw new Error(`${tslShot}: expected a picture of 1280 x 720 at a pixel ratio of 2, got ${tslPng.width} x ${tslPng.height}`);
{
  const halfH = 6 * Math.tan((15 * Math.PI) / 180);
  const pixel = ([x, y]: [number, number]): [number, number] => [(x / (halfH * (1280 / 720)) * 0.5 + 0.5) * 1280, (-y / halfH * 0.5 + 0.5) * 720];
  const value = (px: number, py: number, k: number): number => tslPng.data[(py * tslPng.width + px) * 4 + k]!;
  // The most of each channel within 3 pixels of a place: a line a pixel wide is on one or two of them.
  const most = (where: [number, number]): [number, number, number] => {
    const [cx, cy] = pixel(where).map(Math.round) as [number, number];
    const out: [number, number, number] = [0, 0, 0];
    for (let py = cy - 3; py <= cy + 3; py++) for (let px = cx - 3; px <= cx + 3; px++) for (let k = 0; k < 3; k++) out[k] = Math.max(out[k]!, value(px, py, k));
    return out;
  };
  // What the picture shows of white and of a half, a quarter, an eighth and a sixteenth of its light (the panels):
  // the picture's curve, by which a pixel's value says how much of the pixel a white line covers.
  const shown = [0, 1, 2, 3, 4].map((k) => most(at(k, 2))[1]);
  const white = shown[0]!;
  if (white < 150 || shown.some((v, k) => k > 0 && !(v < shown[k - 1]! - 4))) throw new Error(`${tslShot}: the panels of white and of its halves read ${shown.join(", ")}`);
  const curve: [number, number][] = [...shown.map((v, k) => [v, 0.5 ** k] as [number, number]).reverse()];
  curve.unshift([0, 0]);
  const covered = (v: number): number => {
    if (v >= white) return 1;
    const k = curve.findIndex(([value]) => value > v);
    const [v0, c0] = curve[k - 1]!;
    const [v1, c1] = curve[k]!;
    return c0 + ((v - v0) / (v1 - v0)) * (c1 - c0);
  };
  const dark = (label: string, where: [number, number]) => {
    const c = most(where);
    if (Math.max(...c) > white * 0.12) throw new Error(`${tslShot}: ${label}: expected nothing there, got rgb(${c.join(", ")})`);
  };
  const lit = (label: string, where: [number, number], on: number[]) => {
    const c = most(where);
    const least = Math.min(...on.map((k) => c[k]!));
    const others = Math.max(0, ...[0, 1, 2].filter((k) => !on.includes(k)).map((k) => c[k]!));
    if (least < white * 0.5 || others > least * 0.5) throw new Error(`${tslShot}: ${label}: expected channels [${on.map((k) => "rgb"[k]).join("")}] lit and the others dark, got rgb(${c.join(", ")})`);
  };
  // How wide a line is where it crosses a place, in pixels of the picture: what it covers of the pixels across it
  // (`up`: the line is level, so across it is up the picture), the mean of nine places along it.
  const wide = (label: string, where: [number, number], up: boolean, channel: number) => {
    const [cx, cy] = pixel(where).map(Math.round) as [number, number];
    let sum = 0;
    for (let along = -4; along <= 4; along++) for (let across = -6; across <= 6; across++) sum += covered(up ? value(cx + along, cy + across, channel) : value(cx + across, cy + along, channel));
    const w = sum / 9;
    if (!(w > 0.7 && w < 1.4)) throw new Error(`${tslShot}: ${label}: expected a line one pixel of the picture wide, measured ${w.toFixed(2)}`);
    return w;
  };
  const widths: number[] = [];
  lit("a THREE.Line, its first segment (white)", at(0, 0, 0, -0.2), [0, 1, 2]);
  lit("a THREE.Line, its second segment (white)", at(0, 0, 0.3, 0), [0, 1, 2]);
  dark("a THREE.Line is not closed: between its ends", at(0, 0, 0, 0));
  widths.push(wide("a THREE.Line of a material whose linewidth is 8, its level segment", at(0, 0, 0, -0.2), true, 1));
  widths.push(wide("a THREE.Line, its upright segment", at(0, 0, 0.3, 0), false, 1));
  lit("a LineSegments, its first segment (green)", at(1, 0, 0, 0.15), [1]);
  lit("a LineSegments, its second segment (green)", at(1, 0, 0, -0.15), [1]);
  dark("a LineSegments, between its segments' ends", at(1, 0, 0.3, 0));
  lit("a LineLoop, the segment from its last vertex to its first (blue)", at(2, 0, -0.15, 0), [2]);
  lit("a LineDashedMaterial, the first dash (white)", at(3, 0, -0.2, 0), [0, 1, 2]);
  dark("a LineDashedMaterial, the gap", at(3, 0, 0, 0));
  lit("a LineDashedMaterial, the second dash (white)", at(3, 0, 0.2, 0), [0, 1, 2]);
  lit("the geometry's colours, at the start (red)", at(4, 0, -0.27, 0), [0]);
  lit("the geometry's colours, at the end (blue)", at(4, 0, 0.27, 0), [2]);
  lit("an indexed LineSegments, the square's top (yellow)", at(0, 1, 0, 0.2), [0, 1]);
  lit("an indexed LineSegments, the square's bottom (yellow)", at(0, 1, 0, -0.2), [0, 1]);
  dark("an indexed LineSegments, the square's side: not in the index", at(0, 1, 0.3, 0));
  lit("a drawRange set while running, the segment in it (cyan)", at(1, 1, 0, 0), [1, 2]);
  dark("a drawRange set while running, the segment before it", at(1, 1, -0.2, 0));
  dark("a drawRange set while running, the segment after it", at(1, 1, 0.2, 0));
  lit("a vertex moved while running, where the line now is (magenta)", at(2, 1, 0.2, 0), [0, 2]);
  for (const [end, dx] of [["near", -0.25], ["far", 0.25]] as const) {
    lit(`a segment that goes away, its ${end} end (white)`, at(3, 1, dx, 0), [0, 1, 2]);
    widths.push(wide(`a segment that goes away, its ${end} end`, at(3, 1, dx, 0), true, 1));
  }
  lit("a GridHelper, its middle line (red)", at(4, 1, 0.15, 0), [0]);
  lit("a GridHelper, a line of its border (green)", at(4, 1, 0.15, 0.3), [1]);
  dark("a GridHelper, between its lines", at(4, 1, 0.15, 0.15));
  console.log(`[check:path] 9/11 thin lines OK: ${tslShot} (a Line, a LineSegments, a LineLoop, an index, dashes, the geometry's colours, a GridHelper, a drawRange and a vertex changed while running; one pixel of the picture wide at a pixel ratio of 2 whatever the material's linewidth, measured ${widths.map((w) => w.toFixed(2)).join(", ")})`);
}

// 10. The picture's look. Eight unlit panels of the colours renderer/src/post.rs's unit test has (so what three.js's
// own functions give for them is known: tools/check-tone-mapping.ts), in a scene nothing lights. First with the
// renderer as it is made and an exposure of 3, which three.js does not apply without a tone mapping; then, half as
// bright, with a linear tone mapping and with AgX, each with an exposure of 2, set while running. Two grey panels,
// one at the middle and one in a corner: no vignette. Beside the panel of four times white: no bloom. A grey panel
// whose material is not tone mapped: the exposure leaves it as it is.
{
  const COLOURS = [[0, 0, 0], [0.18, 0.18, 0.18], [1, 1, 1], [4, 4, 4], [0.8, 0.2, 0.05], [0.02, 0.3, 2.5], [6, 0.5, 0.1], [0.5, 0, 1.5]];
  // three.js r187's AgXToneMapping of them (display-linear; an Apple M4's WebGL).
  const AGX = [[0, 0, 0], [0.21454826, 0.214502454, 0.214499176], [0.590224802, 0.590138316, 0.590099752], [0.861015797, 0.860910118, 0.860840678], [0.584600151, 0.251714736, 0.122931547], [0.208185121, 0.442286879, 0.895606697], [1, 0.584108233, 0.425821394], [0.440742493, 0.216959909, 0.769342601]];
  const encoded = (v: number) => Math.round(255 * (v < 0.0031308 ? v * 12.92 : 1.055 * Math.min(v, 1) ** (1 / 2.4) - 0.055));
  const script = (scale: number, running: string) => `
import * as THREE from "three";
import { PathTracedRenderer } from "@threert/three/path";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMappingExposure = 3;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);
const panel = (colour, x, y, size, toneMapped = true) => {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(colour[0] * ${scale}, colour[1] * ${scale}, colour[2] * ${scale}), toneMapped }));
  mesh.position.set(x, y, 0);
  scene.add(mesh);
};
${JSON.stringify(COLOURS)}.forEach((colour, k) => panel(colour, (k - 3.5) * 0.62, 0, 0.5));
panel([0.5, 0.5, 0.5], 0, 0.9, 0.3);
panel([0.5, 0.5, 0.5], 2.6, 1.4, 0.3);
panel([0.5, 0.5, 0.5], -2.6, 1.4, 0.3, false);
let frame = 0;
renderer.setAnimationLoop(() => {
  if (frame === 6) { ${running} }
  renderer.render(scene, camera);
  frame++;
});
`;
  const halfH = 6 * Math.tan((15 * Math.PI) / 180);
  const pixel = (x: number, y: number): [number, number] => [Math.round((x / (halfH * (640 / 360)) * 0.5 + 0.5) * 640), Math.round((-y / halfH * 0.5 + 0.5) * 360)];
  // (`grey`: what the grey panels show; `untoned`: the one that is not tone mapped. NaN: not looked at.)
  const shots: [name: string, scale: number, running: string, grey: number, untoned: number, want: number[][], reference?: number][] = [
    ["look-default", 1, "", 0.5, 0.5, COLOURS.map((c) => c.map(encoded))],
    ["look-linear", 0.5, "renderer.toneMapping = THREE.LinearToneMapping; renderer.toneMappingExposure = 2;", 0.5, 0.25, COLOURS.map((c) => c.map(encoded))],
    ["look-agx", 0.5, "renderer.toneMapping = THREE.AgXToneMapping; renderer.toneMappingExposure = 2;", NaN, NaN, AGX.map((c) => c.map(encoded))],
    // Render the first frame with the new exposure. A half-scale preview
    // must not change the full-resolution reference or add temporal lag.
    ["look-reference", 0.5, "renderer.toneMapping = THREE.AgXToneMapping; renderer.toneMappingExposure = 2;", NaN, NaN, AGX.map((c) => c.map(encoded)), 16],
  ];
  const read: string[] = [];
  for (const [name, scale, running, grey, untoned, want, reference] of shots) {
    const js = join(outDir, `verify-${name}.js`);
    const shot = join(outDir, `${name}.png`);
    await bundleScript(script(scale, running), js);
    const args = reference
      ? ["--spp", "1", "--frames", "7", "--scale", "0.5", "--reference-spp", String(reference)]
      : ["--spp", "4", "--frames", "30"];
    runShot(bin, rt, js, shot, ["--size", "640x360@1", ...args], outDir);
    const png = PNG.sync.read(readFileSync(shot));
    if (png.width !== 640 || png.height !== 360) throw new Error(`${shot}: unexpected output resolution`);
    // The mean of the nine by nine pixels about a place.
    const mean = (x: number, y: number): number[] => {
      const [cx, cy] = pixel(x, y);
      const sum = [0, 0, 0];
      for (let py = cy - 4; py <= cy + 4; py++) for (let px = cx - 4; px <= cx + 4; px++) for (let k = 0; k < 3; k++) sum[k] += png.data[(py * png.width + px) * 4 + k]!;
      return sum.map((v) => v / 81);
    };
    want.forEach((w, k) => {
      const got = mean((k - 3.5) * 0.62, 0);
      if (got.some((v, c) => Math.abs(v - w[c]!) > 1)) throw new Error(`${shot}: the panel of ${COLOURS[k]!.map((v) => v * scale).join(", ")}: expected rgb(${w.join(", ")}) as three.js shows it, got rgb(${got.map((v) => v.toFixed(1)).join(", ")})`);
    });
    if (!Number.isNaN(grey)) {
      const [middle, corner] = [mean(0, 0.9), mean(2.6, 1.4)];
      if (middle.some((v, c) => Math.abs(v - encoded(grey)) > 1 || Math.abs(v - corner[c]!) > 1)) throw new Error(`${shot}: a grey panel at the middle reads ${middle.map((v) => v.toFixed(1)).join(", ")} and in the corner ${corner.map((v) => v.toFixed(1)).join(", ")}: expected ${encoded(grey)} at both (no vignette)`);
      // Between the panel of four times white and the one beside it (0.06 from each: 6.7 pixels).
      const beside = mean((3 - 3.5) * 0.62 + 0.31, 0.2);
      if (Math.max(...beside) > 1) throw new Error(`${shot}: beside the panel of four times white: expected nothing (no bloom), got rgb(${beside.map((v) => v.toFixed(1)).join(", ")})`);
    }
    if (!Number.isNaN(untoned)) {
      const got = mean(-2.6, 1.4);
      if (got.some((v) => Math.abs(v - encoded(untoned)) > 1)) throw new Error(`${shot}: the grey panel that is not tone mapped: expected ${encoded(untoned)} (its colour, whatever the exposure), got rgb(${got.map((v) => v.toFixed(1)).join(", ")})`);
    }
    read.push(shot);
  }
  console.log(`[check:path] 10/11 the picture's look OK: ${read.join(", ")} (as the renderer is made: no tone mapping, an exposure that does not count, no vignette, no bloom; a linear tone mapping and AgX with an exposure of 2 set while running: eight colours each as three.js's own functions give them, within one 8-bit step; a material that is not tone mapped keeps its colour under the exposure)`);
}

// 11. Lamps. A wall without a specular and three lamps two units before it, a channel each: what each gives at a place
// follows from three.js's formulas (getDistanceAttenuation, SpotLightNode.getSpotAttenuation). Spot lights, a wide, a
// full and no penumbra, then point lights, of which one has a range; decays of 2, 1 and 0. Nothing else lights the wall.
{
  type Lamp = { decay: number; distance: number; penumbra: number };
  const ANGLE = 0.5, AWAY = 2, PEAK = 0.8;
  const shots: [name: string, lamps: Lamp[]][] = [
    ["SpotLight", [{ decay: 2, distance: 0, penumbra: 0.6 }, { decay: 1, distance: 0, penumbra: 1 }, { decay: 0, distance: 0, penumbra: 0 }]],
    ["PointLight", [{ decay: 2, distance: 0, penumbra: 0 }, { decay: 1, distance: 3, penumbra: 0 }, { decay: 0, distance: 0, penumbra: 0 }]],
  ];
  const attenuation = (d: number, { decay, distance }: Lamp) => (distance > 0 ? Math.max(0, 1 - (d / distance) ** 4) ** 2 : 1) / Math.max(d ** decay, 0.01);
  const intensity = (lamp: Lamp) => (PEAK * Math.PI) / attenuation(AWAY, lamp);
  const encoded = (v: number) => 255 * (v < 0.0031308 ? v * 12.92 : 1.055 * Math.min(v, 1) ** (1 / 2.4) - 0.055);
  const halfH = 6 * Math.tan((15 * Math.PI) / 180);
  const read: string[] = [];
  for (const [type, lamps] of shots) {
    const js = join(outDir, `verify-${type}.js`), shot = join(outDir, `${type}.png`);
    await bundleScript(`
import * as THREE from "three";
import { PathTracedRenderer } from "@threert/three/path";

const renderer = new PathTracedRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(30, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 0, 6);
camera.lookAt(0, 0, 0);
scene.add(new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshPhysicalMaterial({ roughness: 1, specularIntensity: 0 })));
${JSON.stringify(lamps.map((lamp) => ({ ...lamp, intensity: intensity(lamp) })))}.forEach((lamp, k) => {
  const light = new THREE.${type}(new THREE.Color().setRGB(+(k === 0), +(k === 1), +(k === 2)));
  light.position.set(0, 0, ${AWAY});
  light.userData.radius = 0;
  Object.assign(light, lamp);
  if (light.isSpotLight) light.angle = ${ANGLE};
  scene.add(light);
});
renderer.setAnimationLoop(() => renderer.render(scene, camera));
`, js);
    runShot(bin, rt, js, shot, ["--size", "640x360@1", "--reference-spp", "16"], outDir);
    const png = PNG.sync.read(readFileSync(shot));
    // From the middle of the wall to past the cone, which ends 1.09 from it.
    for (const x of [0, 0.25, 0.5, 0.7, 0.85, 1, 1.05, 1.2, 1.8]) {
      const px = Math.round((x / (halfH * (640 / 360)) * 0.5 + 0.5) * 640);
      const r = (((px + 0.5) / 640 - 0.5) * 2 * halfH * 640) / 360, d = Math.hypot(r, AWAY), cos = AWAY / d;
      lamps.forEach((lamp, k) => {
        const [outer, inner] = [Math.cos(ANGLE), Math.cos(ANGLE * (1 - lamp.penumbra))];
        const t = inner > outer ? Math.min(1, Math.max(0, (cos - outer) / (inner - outer))) : +(cos >= outer);
        const cone = type === "SpotLight" ? t * t * (3 - 2 * t) : 1;
        const want = encoded((intensity(lamp) / Math.PI) * attenuation(d, lamp) * cos * cone), got = png.data[(180 * png.width + px) * 4 + k]!;
        if (Math.abs(got - want) > 2) throw new Error(`${shot}: ${type} ${JSON.stringify(lamp)}, ${r.toFixed(2)} from the middle: expected ${want.toFixed(1)} as three.js lights it, got ${got}`);
      });
    }
    read.push(shot);
  }
  console.log(`[check:path] 11/11 lamps OK: ${read.join(", ")} (spot and point lights with decays of 2, 1 and 0, three penumbras and a range, each as three.js's formulas give them, within two 8-bit steps)`);
}
