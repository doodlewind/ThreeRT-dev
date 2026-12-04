# ThreeRT Console — Native Scene-Graph Renderers (PS3 & PS Vita)

`console/` is ThreeRT's third rendering tier: **native scene-graph renderers** for consoles and legacy GPUs that have neither ray-tracing hardware (`renderer/`) nor WebGPU + a JIT JavaScript engine (`webgpu/`).

Scenes stay vanilla **`three@0.187.0`** (`Scene`, `PerspectiveCamera`, `Mesh`, `InstancedMesh`, `Points`, `Line`, `DataTexture`, `MeshStandardMaterial`, `MeshPhysicalMaterial`, `MeshPhongMaterial`, `MeshLambertMaterial`, `MeshBasicMaterial`, `MeshNormalMaterial`, lights, and fog). Once a frame, the shared TypeScript `ConsoleRenderer` walks the Three.js scene graph, packs transforms and material parameters into zero-copy `Float32Array` buffers, and hands them to a metal-level console backend while **PocketJS** composites its native UI into the same framebuffer.

## Layout

```text
console/
├── js/                     Shared TypeScript scene-graph renderer (`ConsoleRenderer`)
│                           and native bridge contract (`ThreeNativeBridge`: `__rsx3d` / `__gxm3d`)
├── showcase/               Shared 4-scene Vanilla Three.js r187 Showcase (one codebase for PS3 & Vita)
│   ├── assets/             Damaged Helmet glTF mesh + PBR maps, 3 HDRIs, 2K Blue/Black Marble Earth, Moon
│   ├── demos.ts            4 demos: Damaged Helmet, Liquid Metal + Mirror, Living Earth + 16K Cosmos, Instanced Wave
│   └── textures.ts         Procedural DataTexture generators
├── ps3/                    PlayStation 3 backend (Cell PPU + 6×SPU + RSX NV40, 1920×1080)
│   ├── engine/             `rsx3d.{h,c}`, `rsx3d_js.{h,c}`, `spu_engine.{h,c}`, `spu_worker.c`, `p3s_format.h`
│   ├── shaders/            15 NV40 VP4.0 / FP2.0 assembly shaders (PBR, Earth, Atmo, Sky, Unlit, Bloom, Scene3D)
│   ├── runtime/            PSL1GHT host program (`main.c`, `Makefile`)
│   ├── apps/
│   │   ├── showcase/       PS3 3× Retina SolidJS HUD entrypoint + `pak.json`
│   │   └── threert-scenes/ PS3 `.p3s` viewer for ThreeRT's Bistro Night & Zero-Day
│   └── compiler/           Offline Blender Cycles + DXT1/5 `.p3s` compiler (`compile_scene.py`, `pack_p3s.c`)
└── vita/                   PlayStation Vita backend (4× Cortex-A9 + SGX543MP4+ GXM, 960×544)
    ├── runtime/            Standalone Rust Vita SELF crate (`threert-vita-console`) + 12 Cg shaders
    │                       (on-device `libshacccg.suprx` compile + SHA-256 disk cache, persistent 3×A9 compute pool)
    ├── app/                PS Vita 2× Retina SolidJS HUD entrypoint + `pak.json`
    └── tools/              `build.ts` (`.pkb` + ARMv7 SELF + VPK) & `deploy.ts` (USB hot-deploy & capture)
```

## Real Hardware Results (4 Shared Showcase Demos)

| Demo | PlayStation 3 (RSX NV40 + 6×SPU, 1920×1080) | PlayStation Vita (SGX543MP4+ GXM + 3×A9, 960×544) |
|---|---|---|
| **1 · Damaged Helmet** (15,452 tris, PBR + Normal + Emissive + 3 HDRIs + Bloom) | 20–26 fps | **37–42 fps** (1 draw, 22.1 MB VRAM) |
| **2 · Liquid Metal** (Marching Cubes + Hardware Stencil Planar Mirror) | ~20–26 fps (6×SPU) | **16 fps** (`3×A9 16.0 ms`, 5 draws, 22.9 MB VRAM) |
| **3 · Living Earth + 16K Cosmos** (2K Day/Night + Clouds + Atmosphere + Moon + 16,384 Stars) | ~30 fps (6×SPU) | **14 fps** (`3×A9 13.0 ms`, 6 draws, 40.1 MB VRAM) |
| **4 · Instanced Kinetic Wave** (196 dynamic PBR pillars + Orbital Ring + Core) | 16 fps (199 draws) | **20–21 fps** (198 draws, 40.1 MB VRAM) |

PS3 additionally runs ThreeRT's offline-baked **Amazon Lumberyard Bistro Night** and **Beeple Zero-Day** `.p3s` scenes at 29–30 fps (`console/ps3/apps/threert-scenes/`).

## Building

### PlayStation Vita (ARMv7 SELF / VPK)

Requires VitaSDK (`VITASDK`), Rust nightly with `rust-src` (`armv7-sony-vita-newlibeabihf`), Bun, and a PocketJS checkout (`POCKETJS_ROOT`, defaults to `../pocketjs`):

```bash
# Build showcase .pkb + ARMv7 release SELF & VPK -> out/console-vita/dist/
bun console/vita/tools/build.ts

# Hot-deploy over USB (Pocket Devkit) and capture all 4 demos -> out/console-vita/captures/
bun console/vita/tools/deploy.ts all
```

### PlayStation 3 (PSL1GHT EBOOT / PKG)

Requires Docker (`hldtux/ps3dev`), Rust nightly + `rust-src`, Bun, and a PocketJS checkout (`POCKETJS_ROOT`, defaults to `../pocketjs`, with the generic `pocket_rsx_renderer_set_scene_callback` + `Z24S8` surface hooks in `platforms/ps3/rsx_driver.{h,c}`):

```bash
# Build both PS3 .pkb apps + EBOOT.BIN & threert-ps3.pkg -> out/console-ps3/
bun console/ps3/tools/build.ts
```

See `console/ps3/compiler/` for building offline `.p3s` scenes (Bistro Night & Zero-Day).
