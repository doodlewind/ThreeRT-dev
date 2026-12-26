# ThreeRT on VideoCore IV, without OpenGL ES

This backend draws `ConsoleRenderer`'s scenes on the V3D block of a Raspberry Pi CM0 (BCM2710, here in an M5Stack CardputerZero with a 1280×720 touch panel). No GL driver takes part: materials are **Three.js TSL compiled to QPU machine code** on the build machine, and the runtime writes the control lists and starts the hardware itself.

```text
console/js/renderer.ts        walks the scene, as on every console
  └─ globalThis.__v3d3d       ThreeNativeBridge, in threert-vc4 `src/three/js.rs` (QuickJS)
       ├─ src/three/scene.rs  what a frame asks for; names its programs and textures
       ├─ src/three/view.rs   mirror image, view, glow: binning, uniforms, render lists
       └─ programs.qpu        console/vc4/materials.ts, compiled by threert-vc4 `compiler/`
```

- **Build**: `bun console/vc4/tools/build.ts [app]` writes `out/console-vc4/`, or `out/console-vc4-<name>/` for another app than `app/hud.tsx`. A `.ts` is a script by itself. A `.tsx` is a HUD of components over the scenes of the `main.ts` beside it, and PocketJS compiles it. The build bundles the script, runs it on the build machine for 8 frames of each scene with `vc4rt record`, cooks the textures those frames use, and compiles the programs they draw with. A program is named by what it does (`lit map mrao emap nmap emit sun`), so a scene only carries the ones it needs. `THREERT_VC4` is the checkout of `threert-vc4`; the default is beside this repository.
- **Run**: `FILES=1 sh tools/three.sh demo=1 still=12` in `threert-vc4` copies the build and saves a still from the device; `sh tools/play.sh three` leaves the showcase running.
- **Look without the device**: `vc4rt three <dir> soft=1 still=8 simTime=2` runs the same lists and QPU programs in software and writes `out/three-0.ppm`.
- **HUD**: the host has no document and has `ui.components` ([docs/HUD.md](../../docs/HUD.md)); its contract is [`hosts/videocore`](../../hosts/videocore/threert.host.json). `ThreeRT.has("ui.components")` says whether the app was built with one. threert-vc4 `src/ui` lays it out with PocketJS and draws it last in the view's pass with the program `hud`. `app/hud.tsx` is the showcase's: a title and four buttons.
- **The app's frame**: the runtime calls `__v3d3d.frame(seconds, touches)`; `touches` has x and y in 0..1 for each finger that is down. With a HUD, the components take the fingers first.
- **Controls**: a finger turns the view and two zoom. The buttons show the next or the last scene and switch the rotation and the glow. In `app/main.ts` without its HUD, a tap on the right or left third shows the next or the last scene, and one in the middle stops the rotation. A finger held still for 1.5 s ends the program.

## An app's own node materials

```ts
import { NodeMaterials } from "console/vc4/node-materials.ts";
renderer.nodeMaterials = new NodeMaterials((digest, graph) => globalThis.__v3d3d?.defineNodes?.(digest, graph));
material.positionNode = positionLocal.add(normalLocal.mul(height));
material.colorNode = triplanarTexture(texture(checks));
```

The device has no compiler. `NodeMaterials` lowers a material's nodes to a graph of scalar operations with the front end of threert-vc4's compiler, both in the build's run and on the device. **The digest of that graph names the program**: the build puts the graph into the lit, unlit or shadow program of each draw and compiles it; the device lowers the same nodes, finds the same digest and binds `time`, `uniform()`s, references and textures in the order the graph reads them. One material is lowered once per `version`. `app/nodes.ts` shows each of the features below.

- **Inputs**: `positionNode`, `colorNode`, `opacityNode`, `alphaTest` and `alphaTestNode`, `maskNode`, `normalNode`, `roughnessNode`, `metalnessNode`, `aoNode`, `emissiveNode`, `fragmentNode`, `outputNode`. `output` is the light before the tone curve and fog.
- **TSL**: `Fn`, `If`, `select`, `Loop` with constant bounds, `Break`, `Continue`, `Discard`, variables, varyings, `texture`, `normalMap`, `triplanarTexture`, `triNoise3D`, `matcapUV`, matrices times vectors, and the positions, normals and directions in local, world and view space. Instances are placed before `positionNode`, as in three, and `instanceIndex` works in both stages.
- **Not translated**: `vertexNode`, derivatives, textures in the vertex stage, integer operations (`hash`, `mx_noise`), render targets and cube maps. Such a material is drawn without its nodes and a warning says which node is missing.

Double-sided surfaces turn their normal on the reverse side. `wireframe` draws the triangles' edges. A `SkinnedMesh` is moved by its bones on four cores. The brightest `DirectionalLight` casts shadows when its `castShadow` is on: a map of 1024×1024 texels over the light's shadow camera, compared at four texels per pixel.

## Measured on the device

1280×720, 4× MSAA, default clocks, all programs per pixel. *GPU* is the time of all passes of a frame, average and longest, over 5 to 22 s with the display paced at 30 fps; after the first second at most one frame per run came late. *Script* is `frame()` of one frame, with the work on four cores, without a HUD. With `app/hud.tsx`, measured on another day for 9 s each: Chrome & Gold 4.7 ms and GPU 29.4 ms, Liquid Metal 11.5 and 21.1 ms, Material Grid 5.9 and 22.1 ms, with no frame late.

| Scene | GPU (longest) | Script | Without pacing |
|---|---|---|---|
| Chrome & Gold Showroom: mirror, 3 point lights, 260 sparks | 29.0 ms (31.7) | 4.5 ms | 32 fps |
| Damaged Helmet: 5 maps, 15,452 triangles | 15.9 ms (18.3) | 1.3 ms | 51 fps |
| Liquid Metal: marching cubes on 4 cores, mirror | 20.8 ms (28.7) | 8.3 ms | 46 fps |
| Living Earth: 16,384 stars moved on 4 cores | 17.4 ms (20.3) | 3.9 ms | 49 fps |
| Instanced Wave: 196 pillars, 3 point lights | 19.5 ms (21.7) | 6.1 ms | 49 fps |
| Material Grid: 38,884 triangles, mirror | 21.6 ms (24.9) | 4.0 ms | 39 fps |

The last column is an average over 5 s and includes the time the scene takes to load.

## What differs from the other consoles

- The specular term is GGX, evaluated around the mirrored ray, so a light costs one reciprocal and no square root of its own. Vita and PS3 use a Blinn-Phong lobe.
- Fog follows three's `FogExp2` and is blended in the display's color space. The mirror floor shows the mirror image and no environment map.
- The glow reads the finished picture and appears in the next frame. It takes its own light out of what it reads.
- `MeshPhysicalMaterial`'s clearcoat is folded into roughness by `ConsoleRenderer`, as elsewhere in this tier.
- Not there yet: morph targets, shadows of point and spot lights, spot lights themselves, and more than one directional light.
