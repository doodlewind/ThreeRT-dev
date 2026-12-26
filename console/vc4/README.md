# ThreeRT on VideoCore IV, without OpenGL ES

This backend draws `ConsoleRenderer`'s scenes on the V3D block of a Raspberry Pi CM0 (BCM2710, here in an M5Stack CardputerZero with a 1280×720 touch panel). No GL driver takes part: materials are **Three.js TSL compiled to QPU machine code** on the build machine, and the runtime writes the control lists and starts the hardware itself.

```text
console/js/renderer.ts        walks the scene, as on every console
  └─ globalThis.__v3d3d       ThreeNativeBridge, in threert-vc4 `src/three/js.rs` (QuickJS)
       ├─ src/three/scene.rs  what a frame asks for; names its programs and textures
       ├─ src/three/view.rs   mirror image, view, glow: binning, uniforms, render lists
       └─ programs.qpu        console/vc4/materials.ts, compiled by threert-vc4 `compiler/`
```

- **Build**: `bun console/vc4/tools/build.ts [app.ts]` writes `out/console-vc4/`. It bundles the script, runs it on the build machine for 8 frames of each scene with `vc4rt record`, cooks the textures those frames use, and compiles the programs they draw with. A program is named by what it does (`lit map mrao emap nmap emit sun`), so a scene only carries the ones it needs. `THREERT_VC4` is the checkout of `threert-vc4`; the default is beside this repository.
- **Run**: `FILES=1 sh tools/three.sh demo=1 still=12` in `threert-vc4` copies the build and saves a still from the device; `sh tools/play.sh three` leaves the showcase running.
- **Controls**: a finger turns the view and two zoom. A tap on the right or left third shows the next or the last scene, one in the middle stops the rotation. A finger held still for 1.5 s ends the program.

## Measured on the device

1280×720, 4× MSAA, default clocks, all programs per pixel. *GPU* is the time of all passes of a frame, average and longest, over 5 to 22 s with the display paced at 30 fps; after the first second at most one frame per run came late. *Script* is `frame()` of one frame, with the work on four cores.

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
- Not there yet: shadow maps, skinning, flipped normals on the back of double-sided surfaces, wireframe, and an app's own `NodeMaterial`s. The compiler takes their TSL; the runtime has no way yet to bind their uniforms.
