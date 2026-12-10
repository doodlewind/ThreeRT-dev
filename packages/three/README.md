# @threert/three

Hardware path-tracing renderer layer (`ThreeRTRenderer`) for unmodified vanilla [Three.js](https://threejs.org/) (`three >= 0.155.0`).

[![license](https://img.shields.io/npm/l/@threert/three)](https://github.com/meshy-dev/ThreeRT/blob/main/LICENSE)

Instead of rewriting a scene against a custom scene graph, import standard `three` and its official addons (`GLTFLoader`, `HDRLoader`, `EXRLoader`, `OrbitControls`, `RoomEnvironment`, `AnimationMixer`) and hand `scene` and `camera` to `ThreeRTRenderer`. ThreeRT diffs the live `THREE.Scene` into its hardware-accelerated BVH (`TLAS` / `BLAS`) and path-traces indirect bounce light, soft area shadows, glossy/mirror reflections, dielectric glass refraction, skeletal deformations, and physical sky atmospheres in real time.

## Install

```bash
npm install three @threert/three
```

## Usage

```ts
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { ThreeRTRenderer, PMREMGenerator } from "@threert/three";

const renderer = new ThreeRTRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMappingExposure = 1.0;

const scene = new THREE.Scene();
const pmrem = new PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment()).texture;
pmrem.dispose();

const camera = new THREE.PerspectiveCamera(40, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(0, 1.4, 4.2);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.8, 0);

const gltf = await new GLTFLoader().loadAsync("DamagedHelmet.glb");
scene.add(gltf.scene);

renderer.setAnimationLoop(() => {
  controls.update();
  renderer.render(scene, camera);
});
```

## Supported Three.js Surface

- **Scene graph & transforms**: `THREE.Scene`, `Group`, `Object3D`, `visible` culling, incremental add/remove/reparent diffing, arbitrary `matrixWorld` transforms (including non-uniform parent scale + child rotation shear via native `4×4` affine matrices).
- **Meshes & deformation**:
  - `THREE.Mesh` (`BufferGeometry`, indexed & non-indexed, `InterleavedBufferAttribute`, multi-material `geometry.groups`, `vertexColors`, auto smooth/flat normals).
  - `THREE.InstancedMesh` (`instanceMatrix` + optional `instanceColor`).
  - `THREE.SkinnedMesh` + `THREE.Skeleton` + `THREE.AnimationMixer` (real-time linear-blend skinning streamed to in-place dynamic BLAS rebuilds).
  - Morph targets (`morphAttributes.position`, `morphAttributes.normal`, `morphTargetInfluences`).
  - `THREE.Points` (`PointsMaterial`) and `THREE.Line` / `LineSegments` / `LineLoop` (`LineBasicMaterial`), automatically tessellated into ray-traceable 3D micro-primitives.
- **Materials & textures**:
  - `MeshStandardMaterial` & `MeshPhysicalMaterial` (`color`, `roughness`, `metalness`, `ior`, `transmission`, `opacity`/`transparent`, `alphaTest`, `clearcoat`, `clearcoatRoughness`, `sheen`, `sheenColor`, `sheenRoughness`, `emissive`, `emissiveIntensity`, `side`, `flatShading`, and `map` / `normalMap` / `roughnessMap` / `metalnessMap` / `aoMap` / `emissiveMap` + UV `offset`/`repeat`/`rotation`).
  - `MeshBasicMaterial`, `MeshLambertMaterial`, `MeshPhongMaterial`, `MeshToonMaterial` gracefully mapped to physical equivalents.
  - `THREE.Texture` (`TextureLoader`, `ImageBitmapLoader`, embedded glTF blobs), `THREE.CanvasTexture` (zero-copy `threert-canvas2d` upload and live in-place GPU `StreamTexture` updates on `needsUpdate = true`), and `THREE.DataTexture` (`UnsignedByteType`, `FloatType` RGBA32F/RGB32F, `HalfFloatType` RGBA16F/RGB16F).
- **Lights, environments & fog**:
  - `DirectionalLight` (with `target`), `PointLight`, `SpotLight` (with `target`, `angle`, `penumbra`), `RectAreaLight`, `AmbientLight`, `HemisphereLight`.
  - Equirectangular HDRI environments (`HDRLoader`, `EXRLoader`, `PMREMGenerator.fromEquirectangular`, `PMREMGenerator.fromScene(new RoomEnvironment())`), `scene.background`, `scene.backgroundIntensity`, `scene.environmentIntensity`, `scene.environmentRotation`.
  - `THREE.Fog` and `THREE.FogExp2`.
- **Cameras**: `THREE.PerspectiveCamera` (`fov`, `aspect`, `near`, `far`, physical vertical aperture).

## Path-Tracing Addons

`@threert/three` exports optional path-tracer-native extensions that compose directly into a standard `THREE.Scene`:

- **`ThreeRTSkyAtmosphere`**: physical Rayleigh/Mie sky atmosphere driven by a `THREE.DirectionalLight` sun (`scene.add(new ThreeRTSkyAtmosphere({ sun }))`).
- **`ThreeRTVolume`**: heterogeneous / homogeneous participating media (`box` or `sphere` bounds, extinction, albedo, phase `g`, temperature emission).
- **`attachMaterialFunction(material, { name, code, params, textures })`**: attach a custom WGSL surface shader function (`i: MatIn, m: Material -> o: MatOut`) evaluated at ray hits on any `THREE.Material`.
- **`renderer.pick(u, v)`**: hardware BVH ray query returning the hit `THREE.Object3D`, world point, normal, and distance.
- **`renderer.setRendering(request)` / `renderer.getRenderingStatus()`**: live quality preset and neural/spatial denoiser & upscaler selection (`metalfx-denoised`, `dlss-rr`, `builtin`).

## Architectural Boundaries

Because `ThreeRTRenderer` evaluates global illumination over a unified hardware ray-tracing BVH rather than a rasterization draw-call pipeline:

- Arbitrary GLSL/WGSL raster vertex/fragment shaders (`THREE.ShaderMaterial`, `THREE.RawShaderMaterial`, custom TSL node graphs) are not executed as raster draw calls; use `MeshPhysicalMaterial` or `attachMaterialFunction()` for custom procedural hit shading.
- Multi-pass offscreen raster ping-pong targets (`THREE.WebGLRenderTarget` screen-space reflection/refraction/shadow-map passes) are unnecessary and treated as no-ops because shadows, reflections, refractions, and indirect bounce lighting are solved natively by the path tracer.
- `THREE.OrthographicCamera` approximates projection via narrow-FOV perspective framing until dedicated orthographic primary ray generation is enabled.
