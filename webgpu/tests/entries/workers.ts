// A game with work on other threads: the loaders of three.js have their decoders there, and a module of its own says where
// everything is.
import * as THREE from "three/webgpu";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";

const renderer = new THREE.WebGPURenderer({ antialias: true });
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.setSize(innerWidth, innerHeight);
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 0.1, 50);
scene.background = new THREE.Color(0x202020);
scene.add(new THREE.HemisphereLight(0xffffff, 0xffffff, 3));
camera.position.z = 8;

// The mesh of this file is compressed with Draco, and its texture is KTX2 with Basis Universal.
const draco = new DRACOLoader(), ktx2 = new KTX2Loader().detectSupport(renderer);
const model = await new GLTFLoader().setDRACOLoader(draco).setKTX2Loader(ktx2).loadAsync(new URL("./compressed.glb", import.meta.url).href);
draco.dispose();
ktx2.dispose();
const { geometry, material } = model.scene.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
console.log("decoded", geometry.index!.count / 3, "triangles,", material.map!.mipmaps!.length, "levels");
const rings = new THREE.InstancedMesh(geometry, material, 2);
scene.add(rings);

// One buffer goes back and forth.
const solver = new Worker(new URL("./solver.ts", import.meta.url), { type: "module" });
let places = new Float32Array(16 * rings.count);
const solved = () => new Promise<void>(resolve => {
  solver.onmessage = ({ data }) => { places = data; resolve(); };
  solver.postMessage(places, [places.buffer]);
  if (places.length) throw new Error("The buffer was not handed over");
});
for (let step = 0; step < 6; step++) await solved();
solver.terminate();
rings.instanceMatrix.array.set(places);
rings.instanceMatrix.needsUpdate = true;

// A thread that never comes back does not hold up the frames, nor the end.
new Worker(URL.createObjectURL(new Blob(["for (;;) {}"])));
renderer.setAnimationLoop(() => renderer.render(scene, camera));
