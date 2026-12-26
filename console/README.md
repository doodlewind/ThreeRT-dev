# ThreeRT Console — Native Scene-Graph Renderers (PS3, PS Vita, Nintendo 3DS & VideoCore IV)

`console/` is ThreeRT's third rendering tier: **native scene-graph renderers** for consoles and legacy GPUs that have neither ray-tracing hardware (`renderer/`) nor WebGPU + a JIT JavaScript engine (`webgpu/`).

Scenes stay vanilla **`three@0.188.0`** (`Scene`, `PerspectiveCamera`, `Mesh`, `InstancedMesh`, `Points`, `Line`, `DataTexture`, `MeshStandardMaterial`, `MeshPhysicalMaterial`, `MeshPhongMaterial`, `MeshLambertMaterial`, `MeshBasicMaterial`, `MeshNormalMaterial`, lights, and fog). Once a frame, the shared TypeScript `ConsoleRenderer` walks the Three.js scene graph, packs transforms and material parameters into zero-copy `Float32Array` buffers, and hands them to a metal-level console backend while **PocketJS** composites its native UI into the same framebuffer.

## Layout

```text
console/
├── js/                     Shared TypeScript scene-graph renderer (`ConsoleRenderer`)
│                           and native bridge contract (`ThreeNativeBridge`: `__rsx3d` / `__gxm3d` / `__pica3d` / `__v3d3d`)
├── showcase/               Shared 6-scene Vanilla Three.js r188 Showcase (one codebase for PS3, Vita & 3DS)
│   ├── assets/             Damaged Helmet glTF mesh + PBR maps, 3 HDRIs, 2K Blue/Black Marble Earth, Moon
│   ├── demos.ts            6 demos: Chrome & Gold Showroom, Damaged Helmet, Liquid Metal + Mirror, Living Earth + Cosmos, Instanced Wave, PBR Material Grid (3×6)
│   └── textures.ts         Procedural DataTexture generators
├── ps3/                    PlayStation 3 backend (Cell PPU + 6×SPU + RSX NV40, 1920×1080)
│   ├── engine/             `rsx3d.{h,c}`, `rsx3d_js.{h,c}`, `spu_engine.{h,c}`, `spu_worker.c`, `p3s_format.h`
│   ├── shaders/            15 NV40 VP4.0 / FP2.0 assembly shaders (PBR, Earth, Atmo, Sky, Unlit, Bloom, Scene3D)
│   ├── runtime/            PSL1GHT host program (`main.c`, `Makefile`)
│   ├── apps/
│   │   ├── showcase/       PS3 3× Retina SolidJS HUD entrypoint + `pak.json`
│   │   └── threert-scenes/ PS3 `.p3s` viewer for ThreeRT's Bistro Night & Zero-Day
│   ├── compiler/           Offline Blender Cycles + DXT1/5 `.p3s` compiler (`compile_scene.py`, `pack_p3s.c`)
│   └── tools/              `build.ts` (apps + `EBOOT.BIN` & `threert-ps3.pkg` via `hldtux/ps3dev`)
├── vita/                   PlayStation Vita backend (4× Cortex-A9 + SGX543MP4+ GXM, 960×544)
│   ├── runtime/            Standalone Rust Vita SELF crate (`threert-vita-console`) + 12 Cg shaders
│   │                       (on-device `libshacccg.suprx` compile + SHA-256 disk cache, persistent 3×A9 compute pool)
│   ├── app/                PS Vita 2× Retina SolidJS HUD entrypoint + `pak.json`
│   └── tools/              `build.ts` (`.pkb` + ARMv7 SELF + VPK) & `deploy.ts` (USB hot-deploy & capture)
├── vc4/                    VideoCore IV backend (4× Cortex-A53 + 12 QPUs, 1280×720): TSL materials compiled to
│                           QPU code; runtime in the `threert-vc4` repository. See [`vc4/README.md`](vc4/README.md)
└── 3ds/                    Nintendo 3DS backend (Old/New 3DS ARM11 + DMP PICA200, 400×240 + 320×240 touch)
    ├── engine/             `pica3d.{h,c}` (hardware Fragment Lighting LUTs, 6-stage TEV, stencil mirror,
    │                       Morton RGB565/RGBA4 textures, stereoscopic 3D), `pica3d_compute.c`, `pica3d_js.{h,c}`
    ├── shaders/            `picasso` PICA200 vertex shaders (`pbr3d.v.pica`, `unlit3d.v.pica`)
    ├── runtime/            devkitARM/citro3d dual-screen host + Wi-Fi TCP DevShell (`main.c`, `devshell.{h,c}`, `Makefile`)
    ├── app/                Dual-screen SolidJS HUD + bottom touch controller (`main.tsx`, `pak.json`)
    └── tools/              `build.ts` (auto-downscales assets + `.3dsx`) & `dev.ts` (FTP, 3dslink, TCP hot-reload & capture)
```

## Real Hardware Results (6 Shared Showcase Demos)

| Demo | PlayStation 3 (RSX NV40 + 6×SPU, 1080p) | PlayStation Vita (SGX543MP4+ GXM + 3×A9, 960×544) | Old Nintendo 3DS (268 MHz ARM11 + PICA200, 400×240) |
|---|---|---|---|
| **1 · Chrome & Gold Showroom** (TorusKnot + Satellites + Stencil Mirror + 3 PointLights) | 20 fps | Shared Three.js scene | Shared Three.js scene |
| **2 · Damaged Helmet** (15,452 tris, PBR + Env + Emissive) | 20–26 fps | **37–42 fps** (1 draw, 22.1 MB) | **29 fps** (1 draw, 2.2 MB) |
| **3 · Liquid Metal** (Marching Cubes + Hardware Stencil Mirror) | ~20–26 fps | **16 fps** (`3×A9 16.0 ms`, 5 draws) | **23 fps** (4 draws, 2.4 MB) |
| **4 · Living Earth + Cosmos** (NASA Day/Night + Clouds + Halo + Moon + Stars) | ~30 fps | **14 fps** (`3×A9 13.0 ms`, 6 draws) | **20 fps** (6 draws, 3.3 MB) |
| **5 · Instanced Kinetic Wave** (Dynamic PBR Pillars + Ring + Core) | 16 fps (196 pillars) | **20–21 fps** (196 pillars) | **15 fps** (64 pillars, 66 draws, 3.3 MB) |
| **6 · PBR Material Grid (3×6)** (White, Red, Gold × 6 Roughness + Stencil Mirror + 3×HDRI) | 26 fps | Shared Three.js scene | **19 fps** (14,258 tris, 37 draws, 2.2 MB) |

On VideoCore IV (CardputerZero, 1280×720, 4× MSAA) all six hold 30 fps; [`vc4/README.md`](vc4/README.md) has the times.

PS3 additionally runs ThreeRT's offline-baked **Amazon Lumberyard Bistro Night** and **Beeple Zero-Day** `.p3s` scenes at 29–30 fps (`console/ps3/apps/threert-scenes/`).
Old 3DS natively supports **stereoscopic 3D** via the hardware 3D depth slider (`Mtx_PerspStereoTilt` into dual `C3D_RenderTarget`s).

## Building

### Nintendo 3DS (Old & New 3DS `.3dsx`)

Requires Docker (`devkitpro/devkitarm`), Rust nightly + `rust-src` (`armv6k-nintendo-3ds`), Bun, and a PocketJS checkout (`POCKETJS_ROOT`, defaults to `../pocketjs`):

```bash
# Build Old-3DS-sized assets + 5-demo .pkb + .3dsx -> out/console-3ds/
bun console/3ds/tools/build.ts

# Deploy over FTP (FTPD on port 5000) or Homebrew Launcher NetLoader (Y key)
bun console/3ds/tools/dev.ts ftp-deploy --host=192.168.8.160
bun console/3ds/tools/dev.ts 3dslink    --host=192.168.8.160

# Live Wi-Fi DevShell loop (port 9333): telemetry, hot-reload .pkb, dual-screen capture
bun console/3ds/tools/dev.ts status     --host=192.168.8.160
bun console/3ds/tools/dev.ts push       --host=192.168.8.160
bun console/3ds/tools/dev.ts shot both  --host=192.168.8.160
```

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
