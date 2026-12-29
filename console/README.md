# ThreeRT Console — Native Scene-Graph Renderers (PS3, PS Vita, Nintendo 3DS & VideoCore IV)

`console/` is ThreeRT's third rendering tier: **native scene-graph renderers** for consoles and legacy GPUs that have neither ray-tracing hardware (`renderer/`) nor WebGPU + a JIT JavaScript engine (`webgpu/`).

Scenes stay vanilla **`three@0.188.0`** (`Scene`, `PerspectiveCamera`, `Mesh`, `InstancedMesh`, `Points`, `Line`, `DataTexture`, `MeshStandardMaterial`, `MeshPhysicalMaterial`, `MeshPhongMaterial`, `MeshLambertMaterial`, `MeshBasicMaterial`, `MeshNormalMaterial`, lights, and fog). Once a frame, the shared TypeScript `ConsoleRenderer` walks the Three.js scene graph, packs transforms and material parameters into zero-copy `Float32Array` buffers, and hands them to a metal-level console backend while **PocketJS** composites its native UI into the same framebuffer.

## Layout

```text
console/
├── js/                     Shared TypeScript scene-graph renderer (`ConsoleRenderer`)
│                           and native bridge contract (`ThreeNativeBridge`: `__rsx3d` / `__gxm3d` / `__pica3d` / `__v3d3d`)
├── still/                  Prepared scenes, for every console ([`docs/PREPARE.md`](../docs/PREPARE.md))
│   ├── src/                Rust crate without dependencies: reads a scene, chooses, streams it, runs a compiled script
│   ├── look/               Rust tool: which triangles show from each place, found out on this computer's GPU
│   ├── room.ts             A device's share for so many bytes and so many triangles a picture
│   ├── share.py, pack.py   What a packer starts from, and one for renderers that draw ranges of an index buffer
│   └── app/                One declaration, one set of TSL materials and one script that walk through any prepared scene
├── state/                  A game's own simulation on a console ([`docs/SIMULATION.md`](../docs/SIMULATION.md)): bundles its modules, makes
│                           structs from its state, plays a recording on every engine and compares
├── world/                  Worlds larger than a console's memory: bake, pieces, the script's library ([README](world/README.md)).
├── ports/                  Hand ports: one game on one console, outside the game ([`docs/PORTS.md`](../docs/PORTS.md)).
│   └── edinburgh/          EdinburghRT on PS3 and PS Vita, with what they still do by hand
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
│   │   ├── threert-scenes/ PS3 `.p3s` viewer for ThreeRT's Bistro Night & Zero-Day
│   │   └── blocks/         Smallest app for `native/`: its scene, shaders and TypeScript
│   ├── native/             Host and RSX renderer for apps compiled ahead of time, without a JavaScript engine
│   ├── aot/                tsn's runtime on the console and the `node:wasi` module apps import
│   ├── compiler/           Offline Blender Cycles + DXT1/5 `.p3s` compiler (`compile_scene.py`, `pack_p3s.c`)
│   └── tools/              `build.ts` (apps + `EBOOT.BIN` & `threert-ps3.pkg` via `hldtux/ps3dev`);
│                           for `native/`: `native.py`, `shaders.py`, `scenepack.py`, `prepared.py`, `rays.py`, `device.py`,
│                           `title.py` (any prepared scene with `still/app`)
├── vita/                   PlayStation Vita backend (4× Cortex-A9 + SGX543MP4+ GXM, 960×544)
│   ├── aot/                tsn's runtime with pointers of 32 bits (a patch, as for the PS3)
│   ├── runtime/            Standalone Rust Vita SELF crate (`threert-vita-console`) + 12 Cg shaders
│   │                       (on-device `libshacccg.suprx` compile + SHA-256 disk cache, persistent 3×A9 compute pool)
│   ├── app/                PS Vita 2× Retina SolidJS HUD entrypoint + `pak.json`
│   ├── still/              Player of prepared scenes (Rust, GXM), without a JavaScript engine
│   └── tools/              `build.ts` (`.pkb` + ARMv7 SELF + VPK) & `deploy.ts` (USB hot-deploy & capture);
│                           for `still/`: `still.py` (its files) & `still.ts` (build, compile Cg, send, test, capture)
├── vc4/                    VideoCore IV backend (4× Cortex-A53 + 12 QPUs, 1280×720): TSL materials compiled to
│                           QPU code; runtime in [`threert-vc4`](https://github.com/threert/threert-vc4). See [`vc4/README.md`](vc4/README.md)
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

#### Prepared scenes (`console/vita/still`)

`console/vita/still` plays a scene that [ThreeRT prepared](../docs/PREPARE.md) with the app in `console/still/app`. It knows neither the scene nor the script: those are files, and a C library that [tsn](https://github.com/typenoon/tsn) made from TypeScript.

* It draws the list of the place that the camera is at, near things first. A thread reads the list of the next place before the camera is there. Lists stay on the card, vertices are in memory as a whole: what is seen most goes into video memory, the rest beside it.
* Pictures are drawn at 960 × 544 with 2× MSAA. A modern city block of 40,000 to 84,000 triangles a picture stays at 60 fps with 1 to 2 ms of the processor for the script and choice, and up to 3.3 ms for recording.
* The materials' Cg is compiled once, by the Vita's own `libshacccg.suprx`, in a second guest. The player loads the finished programs.

It runs in the container of Pocket Devkit, with the console on USB:

```bash
python3 console/still/app/library.py --app console/still/app/walk.ts --vita --out out/still/lib
bun console/still/app/programs.ts sgx 4 out/still/sgx.json      # 4 moments of the day in a vertex
bun console/vita/tools/still.ts compiler out/still/compiler && bun console/vita/tools/still.ts boot out/still/compiler
bun console/vita/tools/still.ts cg out/still/sgx.json out/still/files/programs.bin
bun console/vita/tools/still.ts build out/still/lib out/still/player
bun console/vita/tools/still.ts files out/still/files && bun console/vita/tools/still.ts boot out/still/player
```

### PlayStation 3 (PSL1GHT EBOOT / PKG)

Requires Docker (`hldtux/ps3dev`), Rust nightly + `rust-src`, Bun, and a PocketJS checkout (`POCKETJS_ROOT`, defaults to `../pocketjs`, with the generic `pocket_rsx_renderer_set_scene_callback` + `Z24S8` surface hooks in `platforms/ps3/rsx_driver.{h,c}`):

```bash
# Build both PS3 .pkb apps + EBOOT.BIN & threert-ps3.pkg -> out/console-ps3/
bun console/ps3/tools/build.ts
```

See `console/ps3/compiler/` for building offline `.p3s` scenes (Bistro Night & Zero-Day).

### PlayStation 3, compiled apps (`console/ps3/native`)

For one large scene at a steady 30 fps, `native/` replaces QuickJS and the scene-graph bridge. [tsn 0.5.2](https://github.com/typenoon/tsn) compiles the app's TypeScript to C, and the app sends the renderer one frame of numbers at a time. [EdinburghRT](https://github.com/threert/EdinburghRT) uses it for its walk along the Royal Mile.

The host holds no game code. An app brings three things:

* **A scene file.** A Python script fills a `Pack` from `tools/scenepack.py` with textures, materials, models, eight levels of detail and visibility cells. A material names its shaders for each pass, and models may have bones. A second file for ray tracing is optional (below). A scene that [ThreeRT prepared](../docs/PREPARE.md) brings its levels, light and visibility along: `tools/prepared.py` turns its runs into parts, and the app says only which material draws a surface and how a vertex is written.
* **Shaders.** Cg sources for its materials. They read `e_*` parameters from the renderer, `p_*` parameters from the app and `o[]` for the current draw (`native/shaders/engine.cg`). Up to 64 names of `p_*` parameters are the app's to choose. `mirror.cg` and `around.cg` beside it hold what a shader needs to draw into the mirror, to read it and to show its surroundings.
* **TypeScript.** It imports `node:wasi`, which `aot/host.ts` implements. `frame(fn)` runs once a picture with the pad's state, `submit(channel, data, count)` fills a channel of `native/scene.h` (view, parameters, lights, nodes, poses, screen quads), and `receive` returns a 32 × 18 copy of the last picture to set the exposure by.

The renderer takes nothing for granted about the scene. The view names the way up, so a Three.js scene keeps its y axis. The mirror may be any plane, a wall as well as a floor. Lights have colours of their own. Lengths are in the app's unit, and what depends on the size of things follows from their size on the screen or from the scene's extent.

`apps/blocks` is a complete example in 220 lines, ray tracing included.

What the renderer does with a frame:

* The PPU chooses parts by visibility cell, frustum and level of detail, then writes the command list. Five SPUs meanwhile test every triangle of the still scene and pack the ones that face the eye and touch a sample into new index lists. The RSX has no early depth test for single pixels and spends about 15 ns on each triangle it discards, so this saves it several milliseconds.
* The forward pass writes finished display colours into a 2× MSAA target. A material may name cheaper programs for distant parts, for parts no local lamp reaches and for frames without a mirror.
* The SPUs trace rays for mirrors, for whatever shines and for the light on what moves (next section).
* There are two sun shadow maps in one texture, a planar mirror with a second copy blurred the way a rough surface seen at that angle scatters it, bloom, and quads for the interface.
* `budget` in the view is the RSX time a picture may take. The resolution follows it, from 1440 × 808 down to six tenths of that, and the picture is scaled to the television's mode.
* `tools/registers.py` assigns the registers of every fragment program again after `cgc`, because the RSX slows down with each pair a program holds.

#### Ray tracing on the SPUs

An app never asks for rays. It writes a scene and shaders in the terms every console app uses, and the renderer traces what they look at if it can:

| The app | With rays | Without (`rays.pak` missing, SPUs not running) |
| --- | --- | --- |
| gives a mirror plane in the view | The still scene in the mirror is traced at up to 640 × 360, with depth. Moving nodes are drawn into the same picture. | All of it is drawn by the RSX. |
| has a shader that calls `reflected(place, r, roughness)` of `native/shaders/around.cg` | It reads a picture of everything around the node, traced this frame from its middle. Its levels are blurred for roughness. | It gets the colour of the haze. |
| has a shader that calls `matte_light(n, place, known)` | It gets the light that falls on a surface facing `n`: the last level of the same picture. | It gets `known`, the app's own estimate. |

No line of TypeScript differs. The renderer sees which programs sample texture unit 15, traces a picture for each of the nearest six nodes that use one (the rest share the nearest's), and one from the eye for still parts. A ray that leaves the scene finds the materials marked `sky`, which the RSX draws for it into a small cube, one side a frame.

`rays.pak` holds one level of the still scene under a bounding volume hierarchy. A cook reads the triangles back from its finished `scene.pak` with `rays.still()`, turns its own vertex format into an albedo and seven channels of baked light a corner, and calls `rays.write()`. Once a frame the app submits what a full channel is worth right now (`SCENE_BAKED`). The first channel is light from above and below, the other six are the app's: suns, groups of lamps, whatever it switches or fades. When that changes, the SPUs add up the light of every triangle again in the background, with shadow rays for the sun, so a ray that hits something already has its colour.

How the work is divided:

* `native/work.h` is a job queue in main memory for all five SPUs. Rays go first, then the triangle tests, then lighting. The PPU spends its time on the command list and waits only for the first two.
* A node holds the boxes of its two children in 32 bytes, a triangle takes 32 as well, and eight of either make the 256-byte line an SPU fetches at once. Each SPU keeps 128 KiB of such lines in its local store. The mirror's rays go in packets of sixteen, those of the pictures around a node in fours.
* When the SPUs would hold the next frame up, the mirror gets fewer rays, down to a quarter. When a quarter of the frame is left over it gets them back.

| Measured on a console | Rays a frame | SPU time a frame, each of five | Rays a second |
| --- | --- | --- | --- |
| `apps/blocks`: 732 triangles, 60 fps | 209,000 | 6.3 ms | 6.7 million an SPU |
| EdinburghRT, wet street: 267,642 triangles, 30 fps | 50,000–154,000 | 16–25 ms | 1.2 million an SPU at most |

It needs Docker, Python 3, tsn 0.5.2 and NVIDIA's Cg 3.1 compiler, which runs in an x86 container:

```bash
mkdir -p ~/.cache/threert/cg
curl -L https://developer.download.nvidia.com/cg/Cg_3.1/Cg-3.1_April2012_x86_64.tgz | tar xz -C ~/.cache/threert/cg

cd console/ps3 && out=../../out/console-ps3/blocks
uv run --with numpy apps/blocks/cook.py $out/app
python3 tools/shaders.py $out/app/shaders native/shaders apps/blocks
python3 tools/native.py --out $out --app apps/blocks/app.ts --appid RTBL00001 --title Blocks --data $out/app --pkg
```

`tools/device.py` works with a console that runs webMAN. It installs a package, copies files into an installed title and starts it, then talks to the title: `status` (time of every pass on the RSX), `log`, `shot`, `input`, `reload` (shaders, without a restart) and `set` (tuning values). A title listens on port 8623 when a file named `shell` lies beside its program. `push` puts one there and a package has none. The port has no password, so use it on a network you trust.
