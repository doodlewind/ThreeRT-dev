# Workflow

One PR per item, from the latest `origin/main`, squash-merged. A PR is merged when CI is green, every review finding
(Bugbot's included) is fixed or answered, and the checks of its tier have been run.

## A game does not know its devices

The core rule of this project is in [`AGENTS.md`](../AGENTS.md). A PR that puts code, numbers or words for one device into a
game is not merged, unless that was discussed in the session before and has a name there.

## Sources

What the renderer's code may be written from is in [PROVENANCE.md](PROVENANCE.md); it binds everyone, people and agents.

- **Never read source code that cannot be MIT-licensed** while doing renderer work: Unreal Engine's engine source
  (`Engine/Shaders`, `Engine/Source`: the EULA), NVIDIA NRD or other RTX SDK source, any SDK or engine without an
  open-source licence compatible with MIT. Not to "check how they do it", not for a constant, not through a mirror or
  a quoted snippet. A session that has read such source for another purpose does not write renderer code afterwards;
  it says so and hands the item on.
- **Unreal is a black box here.** Its pictures, its documented settings and its scripting API (`ue5/`) are the
  reference; its source is not. When a parity gap needs explaining, measure it (A/B renders), read the public
  documentation, papers and talks, or ask the user.
- **Cite.** A formula, constant or method taken from a paper, a talk or open-source code is cited in a comment where
  it is used; code under a licence that asks for a notice goes in `THIRD_PARTY_NOTICES.md`. The PR description lists
  the sources of any algorithm it adds or changes.
- **It is checked before merging.** A PR whose diff or description names a proprietary source file, or cites "its
  source" for a product that is not open source, is not merged; it goes back with this section.

## The merge gate

A PR runs the checks of the highest tier any of its changes needs, and lists their results. In the tiers R1 to R3 "the
renderer" is the path tracer (`renderer/`), which is kept and seldom changed. New work on the picture goes into the hybrid
renderer (`packages/three`, `webgpu/`): CI, and its own checks in [`webgpu/HYBRID.md`](../webgpu/HYBRID.md#capture-and-verify).

| tier | the PR changes | checks before merge |
|---|---|---|
| **D** docs | only `docs/`, READMEs, comments | CI |
| **T** tools / TypeScript | `tools/`, `tests/` harness, `ue5/` scripts, `packages/*` without effect on what the renderer draws | `npm run typecheck`, `npm test`; `npm run test:render` if `packages/scene`, `packages/gameplay` or `tests/render` changed |
| **R1** renderer, existing scenes unchanged | new kernel / live code behind a feature bit, new DSL features, new passes that only run when a scene uses them | T, plus `cargo test --release`, `test:render` (no new failures against main), byte-identity of the catalog scenes (offline, software traversal) and of every `test:render` output (`node tools/render-identity.ts --a <main> --b <branch>`: live tests included), **perf smoke**, crops of the new feature |
| **R2** renderer, existing scenes change | anything that changes what existing scenes render, or the live passes they run (denoising, temporal, reflections, post) | R1 without byte-identity, plus `node tools/bench-ghosting.ts --quick --check` (Bistro), `test:layer-b`, crops before / after; a change to the live passes also `node tools/bench-window.ts` on main and the branch (the play window against offline: still, the Bistro slice, Tokyo at dusk and in motion), and a change to the temporal passes `node tools/bench-object-ghosting.ts --repeat 3` on both (the camera still, an object moving: a dragged device, a thrown light over a polished floor) |
| **R3** hot path or perf claim | the PR claims a speed-up, or changes the cost of work existing scenes do every frame (trace loop, light sampling, filter passes, resolution control) | R2, plus **full A/B timing** (Bistro night still and moving and the 3 × 3 Bistro district along its camera path at the 0.5 floor, main and branch alternated: `node tools/bench-district.ts`) |

- **Perf smoke:** `node tools/perf-smoke.ts [--base <rev>]`. Bistro night live at the 0.5 floor, still, moving and along
  its camera path, against the cached baseline of the merge base. Pass: GPU p50 / p95 within 0.3 ms of the baseline,
  still and moving within 16.7 ms. Exit code 0 pass, 1 fail, 2 not measured (the GPU was not quiet).
- **Byte-identity:** `test:render` twice on each build, every HDR output compared. A test that one build does not repeat
  to the byte passes when the builds differ by no more than twice their own run-to-run spread.
- After merging main into a branch: build, typecheck, unit tests and `test:render`; the whole tier again only when the
  merge had a logic conflict. After a fix: the checks that fix can affect.
- Scene content and tools with `renderer/` and `packages/` unchanged take tier T's checks and their own measurements.

## CI

`.github/workflows/ci.yml` runs on every push to main and every PR, as parallel jobs. **A PR waits five minutes at most**
for one that leaves the path tracer as it was. What keeps it so:
- the path tracer's jobs (`gpu-*`, `voxel`, `physics`, `physics-engine`, `web`) run for a PR that changes the path tracer
  itself, once a day on main, and in a manual run (`gh workflow run ci.yml`). Where only what it shares with the hybrid
  renderer changes (`gpu/`, the patched wgpu), a PR and a push build it and run no test of it, so the daily run is the one
  to read for those;
- a job runs for the paths it reads, which the `changes` job has, and no others. Markdown starts none;
- a job is one part of a few minutes, not a list of parts one after another: a job that grows past four is divided;
- nothing is built or tested twice: a test that runs with a device does not run without one as well;
- tests are built with the `ci` profile (a release without link-time optimization over the whole program);
- only main's runs save caches. The repository has 10 GB for all of them, and what is pushed out is built anew by every run;
- a test that fails now and then is mended or taken out, not run again.

The jobs:
- `ts`, `ts-types`: `npm test`; `npm run typecheck`, the builds by a project's own Vite, and the npm packages as installed;
- `native`: the WebGPU renderer and the shared runtime, in parts on Linux and macOS: `runtime` and `webgpu` (the tests of
  each), `app` (the release build, its size and what it links), and on macOS `apple` (the iOS host, Android's tests, the
  widget). A PR that changes `packages/three` alone has `webgpu` on Linux, whose software device traces rays;
- `gpu-unit`, `gpu-render`: the path tracer's tests on a GPU, which on a hosted runner is Mesa's software Vulkan device
  (lavapipe, at the release `.github/actions/lavapipe` pins: it has ray queries, so this is hardware traversal). The
  unit tests, a test a process (cargo-nextest), on eight machines, and `test:render` on 32. What
  the device is known to fail is named, each with why, in `tests/render/known/lavapipe.txt`: a test there that passes
  fails the job, as any other that fails does. `lavapipe`, `gpu-build` and `gpu-build-tests` make the device and the
  builds the two run on. Nearly all of a render test's time there is the compilation of its shaders, so what they
  compile to is kept: the daily runs add to it (`gpu-shaders`), and a PR that leaves the shaders as they were finds them
  compiled;
- `gpu-inplace`: the edits in place against a build (`renderer/src/live/inplace_tests`), on that device. Two hours of
  one machine, so in the daily and the manual run, on eight machines, and not on a PR: a PR that changes what an
  edit in place does runs them on a Mac before it merges, and the daily run says so if one was missed;
- `voxel`: the voxel core's wasm32 build and tests, and native / wasm32 edit determinism;
- `physics`: the physics core's wasm32 build and tests, and native / wasm32 determinism (a script and 1,200 random worlds);
- `physics-engine`: the physics in the engine, on its own threads (`physics_fuzz`);
- `web`: the browser module's build (`renderer/web`, with the engine's library for wasm32), and the physics hello world on that module in Node (`tools/web-engine.ts`: no browser, no GPU).

A change to the workflows runs every job but `gpu-inplace`; a push to main runs `ts*` and `native`, and builds the path tracer.
`threert` sums them up and is the check to read before merging: it fails when a job failed or was cancelled, and passes when each one passed or was skipped by its paths.

The software device is a second device, not the Mac's: it says whether a change renders right by hardware traversal on Vulkan, in a PR's own checks. It says nothing of speed (a frame takes it seconds), and Metal, MetalFX and DLSS are not it. So the GPU checks of the merge gate above (`test:render`, the perf smoke, the benches, the browser test `tools/web-hello.ts`) still run on a Mac, on hardware traversal only: what software traversal draws (the browser's, a device without ray queries) is in no gate yet ([known issues](RUNTIME.md#known-issues)). (GitHub's own macOS runners have a GPU without ray queries: they could run software traversal on Metal, and do not yet.)

## The npm packages

`@threert/scene`, `@threert/gameplay`, `@threert/voxel`, `@threert/three` and `@threert/sculpt` are published from
`packages/` with one version, the root `package.json`'s, and with the entries that each one's own `exports` name. In the repository they are their sources (no build step); `node tools/npm-pack.ts` builds what npm
gets (JavaScript and declarations, in `out/npm/`) and checks it in an empty project, and CI runs it on every PR. To
release: raise the version in a PR, merge it, and run the `npm` workflow (Actions → npm → Run workflow). It publishes
the packages whose version npm does not have yet, without a token (npm trusts that workflow of this repository).

## Scheduled suites on main

Run on a quiet GPU. A regression is bisected and fixed forward, or reverted.

- **Perf:** `node tools/perf-suite.ts [--rev <rev>]` measures a main commit and compares it with the nearest earlier one
  that has results; `--bisect <from>..<to>` finds the commit, `--recheck-first-frames <a>..<b>` confirms a first-frame
  line. Results are kept in `out/bench/perf-suite/`.
- **Parity:** `bench-temporal`, `bench-ghosting`, `test:layer-b` and `node tools/unbiased-check.ts` (the offline path
  tracer against the software BVH at high sample counts).
- Timed runs hold the GPU lock (`tools/lib/bench.ts`); scripts of your own take it too (`acquireGpuLock` / `takeGpu`).

## Measuring

- The reference is our own unbiased offline render: no clamps, no denoiser, 4096 spp at 1280 × 720. Unreal's path tracer
  audits it at milestones; three.js is a renderer we compare with, not a target.
- Measure under real play conditions: in motion, with dynamic resolution at the 0.5 floor. Report regional p95, maximum
  error and trail length as well as ΔE and SSIM, never only frame means or 100 % scale.
- 60 fps is a frame interval of 16.7 ms or less at p95 along the camera path, not GPU time at one pose.
- Never benchmark while another GPU job runs. Take A/B pairs in the same run where possible.
- Assets live once per machine in `<main clone>/../threert-assets` (`bun scripts/setup.ts`).
