// Authentic vanilla Three.js r187 path-traced studio showcase for ThreeRT (`--renderer path`).
// Uses unmodified `three`, official `GLTFLoader`, `RoomEnvironment`, `OrbitControls`, `InstancedMesh`,
// `MeshPhysicalMaterial` (transmission glass & clearcoat metal), `RectAreaLight`, and live `CanvasTexture`,
// rendered natively on hardware ray tracing via `PathTracedRenderer` (`@threert/three/path`).

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { PMREMGenerator, PathTracedRenderer } from "@threert/three/path";

declare const __threertGpuCanvas: HTMLCanvasElement;

async function main() {
  const renderer = new PathTracedRenderer({
    canvas: __threertGpuCanvas,
    antialias: true,
    preset: "cinematic",
  });
  renderer.setPixelRatio(window.devicePixelRatio || 1);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  await renderer.init();

  const scene = new THREE.Scene();
  scene.name = "three_path_studio";
  scene.background = new THREE.Color(0x0c1018);

  // Studio environment lighting via `PMREMGenerator` + `RoomEnvironment`
  const pmrem = new PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment()).texture;
  scene.environmentIntensity = 0.85;
  pmrem.dispose();

  const camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.1, 200);
  camera.position.set(0.35, 2.05, 5.6);

  const controls = new OrbitControls(camera, renderer.domElement as HTMLElement);
  controls.target.set(0, 1.15, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.update();

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight, false);
  });

  // Key directional light + warm & cool physical area softboxes
  const keyLight = new THREE.DirectionalLight(0xfff2de, 3.2);
  keyLight.position.set(4.5, 7.0, 4.0);
  keyLight.target.position.set(0, 1.1, 0);
  scene.add(keyLight);

  const warmCard = new THREE.RectAreaLight(0xff9d5c, 14.0, 2.2, 2.8);
  warmCard.position.set(-3.6, 2.4, 1.4);
  warmCard.lookAt(0, 1.1, 0);
  warmCard.userData.visible = false;
  scene.add(warmCard);

  const coolCard = new THREE.RectAreaLight(0x52a8ff, 12.0, 2.2, 2.8);
  coolCard.position.set(3.6, 2.3, -1.6);
  coolCard.lookAt(0, 1.1, 0);
  coolCard.userData.visible = false;
  scene.add(coolCard);

  // Dark polished studio floor + brushed pedestal with glowing emissive ring
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(28, 28),
    new THREE.MeshStandardMaterial({
      color: 0x161b24,
      roughness: 0.16,
      metalness: 0.25,
    }),
  );
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);

  const pedestal = new THREE.Mesh(
    new THREE.CylinderGeometry(1.15, 1.28, 0.24, 64),
    new THREE.MeshStandardMaterial({ color: 0x1e2430, roughness: 0.28, metalness: 0.82 }),
  );
  pedestal.position.y = 0.12;
  scene.add(pedestal);

  const neonRing = new THREE.Mesh(
    new THREE.TorusGeometry(1.18, 0.022, 20, 96),
    new THREE.MeshStandardMaterial({
      color: 0x111111,
      emissive: 0xff7b29,
      emissiveIntensity: 18.0,
      roughness: 0.2,
    }),
  );
  neonRing.rotation.x = Math.PI / 2;
  neonRing.position.y = 0.24;
  scene.add(neonRing);

  // Centerpiece: load `DamagedHelmet.glb` via official `GLTFLoader` (fallback to golden TorusKnot if asset absent)
  const heroGroup = new THREE.Group();
  heroGroup.position.set(0, 1.32, 0);
  scene.add(heroGroup);

  try {
    const loader = new GLTFLoader();
    const gltf = await loader.loadAsync("DamagedHelmet.glb");
    const model = gltf.scene;
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const scale = 1.75 / Math.max(size.x, size.y, size.z);
    model.position.sub(box.getCenter(new THREE.Vector3())).multiplyScalar(scale);
    model.scale.setScalar(scale);
    heroGroup.add(model);
  } catch {
    const knot = new THREE.Mesh(
      new THREE.TorusKnotGeometry(0.62, 0.21, 160, 36),
      new THREE.MeshPhysicalMaterial({
        color: 0xffb84d,
        metalness: 1.0,
        roughness: 0.12,
        clearcoat: 0.6,
        clearcoatRoughness: 0.08,
      }),
    );
    heroGroup.add(knot);
  }

  // Left satellite: real refractive dielectric crystal sphere (`transmission: 1.0, ior: 1.52`)
  const glassSphere = new THREE.Mesh(
    new THREE.SphereGeometry(0.46, 64, 48),
    new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.02,
      metalness: 0.0,
      transmission: 1.0,
      ior: 1.52,
    }),
  );
  glassSphere.position.set(-1.55, 0.56, 0.65);
  scene.add(glassSphere);

  // Right satellite: clearcoat liquid-gold sphere reflecting the helmet & room
  const goldOrb = new THREE.Mesh(
    new THREE.SphereGeometry(0.44, 64, 48),
    new THREE.MeshPhysicalMaterial({
      color: 0xffc46b,
      metalness: 1.0,
      roughness: 0.07,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
    }),
  );
  goldOrb.position.set(1.55, 0.54, 0.55);
  scene.add(goldOrb);

  // `InstancedMesh` ring of 20 brushed metallic columns with per-instance tint
  const pillarCount = 20;
  const pillars = new THREE.InstancedMesh(
    new THREE.BoxGeometry(0.16, 1.0, 0.16),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.85, roughness: 0.22 }),
    pillarCount,
  );
  const dummy = new THREE.Object3D();
  const cA = new THREE.Color(0x4d8dff);
  const cB = new THREE.Color(0xff8c42);
  const instCol = new THREE.Color();
  for (let i = 0; i < pillarCount; i++) {
    const a = (i / pillarCount) * Math.PI * 2;
    const radius = 3.15;
    const h = 0.55 + 0.35 * Math.sin(a * 3);
    dummy.position.set(Math.cos(a) * radius, h * 0.5, Math.sin(a) * radius - 0.5);
    dummy.rotation.y = -a;
    dummy.scale.set(1, h, 1);
    dummy.updateMatrix();
    pillars.setMatrixAt(i, dummy.matrix);
    instCol.copy(cA).lerp(cB, 0.5 + 0.5 * Math.sin(a * 2));
    pillars.setColorAt(i, instCol);
  }
  pillars.instanceMatrix.needsUpdate = true;
  if (pillars.instanceColor) pillars.instanceColor.needsUpdate = true;
  scene.add(pillars);

  // Live 2D `CanvasTexture` studio badge plaque
  const badgeCanvas = document.createElement("canvas");
  badgeCanvas.width = 512;
  badgeCanvas.height = 128;
  const ctx = badgeCanvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#111622";
    ctx.fillRect(0, 0, 512, 128);
    ctx.strokeStyle = "#f97316";
    ctx.lineWidth = 6;
    ctx.strokeRect(8, 8, 496, 112);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 34px sans-serif";
    ctx.fillText("Three.js r187 · Path Traced", 36, 76);
  }
  const badgeTex = new THREE.CanvasTexture(badgeCanvas);
  badgeTex.colorSpace = THREE.SRGBColorSpace;
  const plaque = new THREE.Mesh(
    new THREE.PlaneGeometry(1.5, 0.375),
    new THREE.MeshStandardMaterial({
      map: badgeTex,
      roughness: 0.35,
      metalness: 0.1,
    }),
  );
  plaque.position.set(0, 0.24, 1.52);
  plaque.rotation.x = -0.35;
  scene.add(plaque);

  heroGroup.rotation.y = 0.42;

  renderer.setAnimationLoop(() => {
    controls.update();
    renderer.render(scene, camera);
  });
}

main().catch((err) => {
  console.error("threert-path sample failed:", err);
  const g = globalThis as { __native?: { sys?: { exit(code?: number): void } } };
  g.__native?.sys?.exit(1);
});
