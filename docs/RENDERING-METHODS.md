# Renderers: Path Tracer (`path`) and WebGPU (`webgpu`)

> Status: plan (2026-11-27). The `path` renderer is what this repository ships today. The `webgpu`
> renderer already runs in `pocket-nexus/pocket-agents-island` (`apps/desktop`, #28), where it ships
> the Pocket Island desktop app on PocketJS's JavaScriptCore guest and native text path
> (`pocket-nexus/pocketjs#773`, `#774`). This document fixes the branding, naming, crate boundaries
> and size-gate rules for bringing `webgpu` into ThreeRT.

ThreeRT is one engine and one runtime with **two renderers**, chosen per project and per build:

| | **`path`** (Path Tracer, today) | **`webgpu`** (WebGPU, planned) |
|---|---|---|
| What draws | ThreeRT's wgpu compute path tracer: hardware ray queries, OIDN, DLSS / MetalFX, the physical sky and post chain | three.js r187's own `WebGPURenderer`, running natively: `navigator.gpu` implemented over wgpu inside the engine's JavaScript guest |
| Scene code | `@threert/scene` (physical units) | plain `three.js` + TSL node materials |
| GPU | ray-tracing hardware (Apple M-series, RTX, RDNA2+) | any GPU wgpu supports (Metal, Vulkan, D3D12) |
| Interface | the game HUD (`docs/RUNTIME.md` "HUD") | PocketJS (Solid JSX + Tailwind) drawn by PocketJS's wgpu renderer over the 3D frame |
| Footprint | the ThreeRT clients | 9.9 MB installed, 4.5 MB to download (Pocket Island desktop app, measured below) |
| For | production scenes lit by traced light at 60 fps | native three.js apps and games that ship small and run on any GPU, with zero ray-tracing code |

Following Godot (Forward+ / Mobile / Compatibility) and Blender (Cycles / EEVEE), ThreeRT stays a
single product with one brand (**ThreeRT**: Three + **R**ay **T**racing, **R**eal **T**ime,
**R**un**t**ime). There is no "ThreeRT Lite" or split brand — choosing `--renderer webgpu` simply
builds the clean native runtime with the WebGPU renderer and links zero path-tracer code.

## Why a `webgpu` renderer

ThreeRT's runtime already does what a small native 3D app needs besides ray tracing: a JavaScript
guest, window and frame pacing, input, audio, networking, assets and UI. Adding the `webgpu`
renderer completes the native three.js story — standard three.js scenes running natively on any GPU
at a fraction of a browser's size and power:

- **Measured on Pocket Island** (`pocket-nexus/pocket-agents-island#28`, `apps/desktop/REPORT.md`;
  Apple M5, 1200 × 800 @ 2×, foreground 60 fps, Agent Host running, whole process tree):
  - **CPU (one core):** 34.7 % vs Electron's 64.8 %
  - **Foreground RSS / footprint:** 471 MB / 533 MB vs Electron's 1007 MB / 932 MB
  - **Window closed RSS / footprint:** 81 MB / 16 MB vs Electron's 433 MB / 104 MB
  - **Installed / download:** 9.9 MB / 4.5 MB vs Electron's 445 MB / 170 MB
  - **Visual parity:** the native WebGPU binding renders three.js test scenes identically to Chrome's
    WebGPU (mean absolute difference 0.000 / 255).
- A three.js developer can ship a native desktop build without Electron and without rewriting their
  scene for `@threert/scene`, while keeping the same ThreeRT runtime and path to hardware ray tracing
  when a project wants `path`.

## Code layout when `webgpu` lands

```text
renderer/                      threert-path     (today's path tracer crate; unchanged API)
runtime/                       threert-runtime  guest (JavaScriptCore on Apple platforms), window and
                                                frame pacing, input, audio, net, assets, PocketJS UI host
webgpu/                        threert-webgpu   WebGPU (`navigator.gpu`) over wgpu for the guest,
                                                the window canvas, Canvas 2D / OffscreenCanvas for textures
```

**Dependencies point one way: `threert-path → threert-runtime ← threert-webgpu`.**
- A `webgpu` build **never links path-tracer code**: no ray-query kernels, OIDN, DLSS, MetalFX, sky
  baker, or voxel traversal.
- A `path` build never links the WebGPU guest binding.
- A build selects one renderer:

```bash
threert build --renderer webgpu    # clean native three.js app: runtime + webgpu (zero path-tracer code)
threert build --renderer path      # hardware ray tracing (today's default): runtime + path tracer
```

**Size and dependency gates hold `webgpu` clean.** CI builds the `webgpu` sample app (release, LTO,
stripped) and checks both binary size against its budget (Pocket Island's size at extraction plus an
explicit margin) and `cargo tree` to verify no `threert-path` / denoiser / upscaler crates enter the
`webgpu` dependency graph. `path` builds have no size gate.

**`path` users see no change.** `threert-render`, `@threert/scene`, `@threert/gameplay`, the clients,
the `dlss` / `oidn` / `net` / `audio` features, and the default build stay as they are.

## What moves from `pocket-agents-island`

| `apps/desktop` today | ThreeRT |
|---|---|
| `crates/webgpu`, `runtime/webgpu.ts` (`navigator.gpu` over wgpu) | `webgpu/` (`threert-webgpu`) |
| `crates/canvas2d` (Canvas 2D, images, fonts on CoreGraphics / CoreText) | `webgpu/` (textures) and `runtime/` (UI text) |
| `crates/pocket-host` (PocketJS runtime + JavaScriptCore guest + wgpu display + native text) | `runtime/` (`threert-runtime`) |
| `crates/net`, `crates/rt`, `runtime/pocket.ts` (timers, fetch, WebSocket, storage, audio) | `runtime/` (`threert-runtime`) |
| `crates/app` window, frame pacing, shell | `runtime/` (window, pacing); app-specific shell stays with the app |
| `crates/agent-host`, Pocket Island's game and UI | stay in `pocket-agents-island` |

The JavaScriptCore guest and native text path live in PocketJS (`pocket-guest-jsc`,
`pocket-wgpu-render`'s `TextPainter`); ThreeRT depends on them rather than copying them.

## Open questions

- **The guest on Windows and Linux.** three.js's `WebGPURenderer` does per-frame work in JavaScript;
  QuickJS runs it several times slower than a JIT. Windows and Linux need a JIT engine (V8 or
  JavaScriptCore from WebKitGTK) before `webgpu` ships there.
- **TSL coverage.** `webgpu` runs three.js `WebGPURenderer` as written; materials that rely on
  `onBeforeCompile` or GLSL `ShaderMaterial` need TSL equivalents (Pocket Island's port is the worked
  example).
- **One scene, both renderers.** Whether `@threert/scene` scenes should also target `webgpu` (its
  three.js fallback already runs in browsers) or `webgpu` stays plain three.js.
