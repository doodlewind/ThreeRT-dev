# EdinburghRT on PS Vita

**After the Rain · EDINRT001 · 02.10** opens on the Royal Mile. Walk or run, enter the arcade and descend the close. Cross starts the 57-second guided walk. Push either stick to take control. Weather, the street clock, two Tesla Model Y cars and sixteen pedestrians run locally. The original free-flight viewer remains available.

<p>
  <a href="docs/mercat-cross.png"><img src="docs/mercat-cross.png" width="49%" alt="The traveller and St Giles’ Cathedral on PS Vita"></a>
  <a href="docs/controls.png"><img src="docs/controls.png" width="49%" alt="Vita controls and the Royal Mile map"></a>
</p>

Both images come from the 960 × 544 Vita display buffer. The standalone VPK includes all 29 scene files, one of them the 156 GXM programs of the street's 78 materials. It uses the original EdinburghRT title ID, so installing it updates the existing EdinburghRT bubble. It reads `app0:/assets` and runs offline without the development container, a USB connection or an on-device shader compiler.

## Controls

| Input | After the Rain |
| --- | --- |
| Left stick, hold R | Walk, run |
| Right stick, Circle | Orbit the camera, re-centre |
| Left and Right | Previous and next stop, nine in all |
| Up and Down, L + Circle | Zoom, cycle camera distances |
| Cross, R + Cross | Start or exit the tour, restart with the original weather |
| Triangle, Square | Switch day and night, cycle weather |
| R + Triangle | Cycle the six time and weather presets |
| L, R + L | Switch street lighting, isolate the arcade lamp switch |
| R + Circle, R + Square | Call the red Model Y with its lights on, switch the headlights |
| START, R + START | Pause or resume the street clock and traffic, return to the first stop |
| SELECT, R + SELECT | Show the map and controls, toggle a small display-rate counter |
| SELECT + Triangle | Enter or leave the classic city viewer |

For a chord, hold the first button and tap the second. A single L or SELECT tap takes effect on release. This keeps the lights steady when zooming and the map closed during a mode switch. The counter shows the average frame rate over the last 120 completed screen changes. It stays hidden until enabled.

In the classic viewer, the sticks move and aim. Hold L for precision or R for speed. Left and Right cycle seven street views. Up and Down cycle five gallery views. Triangle toggles flight. Cross and Circle change altitude. Square toggles collision checks and START resets the view. The map and counter work in both modes.

## How the Vita version works

* `aot/bundle.mjs` bundles the game's `walk/play.ts`, promenade, gait, weather, lighting clock, traffic and footpath modules. It substitutes only the platform interfaces that feed the host, such as camera transforms and scene queries. [tsn 0.5.2](https://github.com/typenoon/tsn) emits C. The Vita adaptation preserves 64-bit tagged captures on 32-bit ARM and links the pinned newlib runtime. The controller sends a 146-float packet and 19 floats of `walk/daylight.ts`'s light to Rust each tick. It receives elevation and collision queries from the same street survey used by the cook.
* After the game has produced its packet, Rust submits the GXM scene and gives the tsn runtime a chance to collect temporary objects before waiting for scanout. A fixed young-generation budget bounds the work of each collection. The Vita's 8 MiB nursery stays allocated. The boot path and the USB test harness select the same default budget.
* The renderer draws into the native 960 × 544 buffer with 2× MSAA. The camera uses street and aerial visibility sets, frustum tests and interpolated index prefixes. The detail controller uses completed display intervals and changes the amount of distant masonry. It reserves time for crowds, wet streets and sudden camera changes. A wider frustum and a projected head size of 27 pixels anticipate the cost of entering the 31-pixel close-up level. They can reserve time before two high-detail characters appear. Only the exact frustum and distance tests determine which actors to draw. Main-view resolution, character materials and shadow-map size remain fixed.
* The street cook traces past the first surface from 153 panoramic probes. A face whose omission exposes the sky receives more weight than a relief detail backed by the same wall. This affects the order and lengths of triangle lists. Distant details, especially thin roof trim, can still change as the camera moves. The GXM renderer also draws a single opaque mesh of inset panels in the main view and reflection. The cook rejects panels exposed at samples taken from 1,704 viewpoints. They have no effect on collision, lighting transport or shadow tests.
* `cook/car.mjs` reduces the walk's two Model Y cars from the original 829,000-triangle mesh to levels of about 13,900, 6,000 and 2,500 triangles, including the seated drivers and the glazing. It first discards faces hidden from 79 directions. The wheels stay separate, so they roll with the distance travelled and the front pair follows the lane. Their coat mirrors the sky and the street per pixel. The lamps, light bars and brake lights follow the same switches as on the desktop.
* **The Vita has no shaders of its own.** `materials.ts` and `models.ts` of threert-vc4 describe every surface once as TSL node materials. Its compiler makes QPU code for the VideoCore IV of a Raspberry Pi CM0 and Cg for GXM from the same graphs, and `cg.ts` compiles the Cg on a Vita. `edrt-materials.bin` holds the programs with the names of their attributes, textures and uniforms. `src/bundle.rs` computes the uniform expressions that the compiler moved out of the programs, once per frame, pass or draw. `src/paint.rs` binds the rest by name, so a new material needs no Rust. What differs between the two machines is data: BC1 to BC5 textures here and ETC1 there, 960 × 544 and 1280 × 720, triangle budgets, and a texture detail bias of −0.35 for the smaller screen.
* Light, fog, sky and exposure come from the game's own `walk/daylight.ts`. `aot/light.ts` replaces only its texture lookups with the averages of the same clouds, and `src/lighting.rs` gives each person and car the light of the surveyed field at their place.
* The host traces sky and local occlusion with Embree. Direct lighting includes two ray-tested sun directions, the arcade lamp and the other fifteen lights. `cook/bounce.py` traces a diffuse bounce from the first surface hit back to each source. It integrates 64 directions per contributing city face and 96 per traveller probe. The renderer blends solar coefficients and selects lamp circuits while the game runs. The city stores the dominant lamp circuit per corner. The traveller field keeps both. The approximation does not trace changing scene geometry on the handheld.
* The wet street uses a 320 × 184 planar pass. The slope of each stone moves the mirror image, and standing water covers the stones where the survey says the paving is low. A camera-relative 384 × 384 map carries moving silhouettes, contact shadows and headlights. Rain tests the local shelter and ground height. The reflections approximate a tilted street plane, so very uneven surfaces can still show misalignment.
* The face fix starts with each original 300,000-triangle rig, preserving UV chart boundaries during simplification. Each near or medium mesh keeps the same vertex correspondence across poses. Each actor has its own 2048² atlas with four mip levels. The packer reserves an entire number of 32 × 32 source-pixel blocks for each head chart. At the smallest mip these boundaries still align with 4 × 4 BC1 blocks. The original resolution of the eyes, hair and face is preserved. Four source pixels of padding keep even the last mip's bilinear taps inside each region. The close-up validation camera is exclusive to the USB build.
* The cook also projects each original face and the corresponding near mesh from 55 directions in the bind pose. It matches surfaces using depth and normals, then fits the four texels sampled by each point on the simplified mesh. This keeps eyebrows and spectacle rims aligned after simplification. Only texels observed together contribute to local contrast recovery.
* The host refines the opaque BC1 palettes for the city, pavement and pedestrians. It tries several endpoint pairs for each 4 × 4 block and solves for new RGB565 endpoints from the texel assignments. It keeps a replacement only if that block's total squared colour error falls and the largest texel error stays the same or falls. This adds work to the build. The compressed formats, mip counts and memory use on the handheld stay the same.
* The gameplay camera uses the street and vehicle collision checks from the walk controller first. The Vita code then checks the eye against all sixteen pedestrians. It eases up before the near plane can cut through a passing head, gives an opening umbrella more room and settles back afterwards. The correction retains horizontal position, yaw and field of view. A pitch adjustment keeps the traveller at the same screen height except in very tight spaces by walls. A camera cut resets the easing.
* The footpath code picks a side for each pedestrian independently. When two walkers try to use the same gap beside the player, `aot/crowd.ts` keeps them in their original order across the two lanes, leaving room for umbrellas. It checks each change against the pavement and limits sudden changes in speed and heading. Collision queries on the next tick read the same adjusted positions used to draw the people.
* The umbrellas follow the original hand positions. Before swinging a folded umbrella through head height, a pedestrian waits for someone crossing directly in front to pass. A speed limit lets the arm catch up when the path is clear. The same rule works when closing the umbrella. The fabric now expands in front of the walker before the shaft tilts over the head. The opposite sequence closes it. The reflection uses the same pose and the contact shade fades with the spread of the fabric. The host tests bound the positions of both the canopy and the head over 160 intervals of rain, including every step of the walk cycle. They also check that the old motion would fail for all three umbrella carriers' meshes.
* Below a projected head diameter of 16 pixels, a second simplification gives more weight to features on the head. The cook renders the last BC1 mip of the medium model from nine angles at six poses. A sparse least-squares fit transfers that colour to the vertices of the two coarser levels while rejecting large depth mismatches. This uses the existing RGB bytes of each vertex. It needs no new texture or draw call.
* The cook also retains each pedestrian's original floating-point pose positions until quantization finishes. On narrow head triangles it chooses among the neighbouring grid points, moving coincident copies together. The verifier expands the cross product of the two blended edges over each group of four animation keys. A positive projection onto the mean area vector for every symmetric coefficient prevents collapse anywhere in that interval. This test runs on the packaged data. The Vita still reads signed 16-bit coordinates.
* Rapid wet turns temporarily limit the city budget to 91,500 triangles. The controller eases toward that limit and holds it for eight updates to avoid flickering between detail levels. This leaves the moving crowd and its reflections intact. When using the ordinary 16 MiB GXM parameter buffer, the application first requests another 3 MiB to keep dense scenes and character silhouettes stable. If initialization fails, it retries with libvita2d's original request.
* The display queue keeps at most one previous flip outstanding. The HUD alternates halves of the temporary vertex pool. The opaque map masks the covered tiles. Requested CPU, bus, GPU and crossbar clocks are 444, 222, 222 and 166 MHz respectively. The USB log records the values returned by the hardware.

## Build the standalone application

[Link the game](../README.md#set-up) first, then run from the directory above this one. The tested toolchain used an Apple Silicon Mac, Node 24.15, npm, Bun, Python 3, uv, rustup, VitaSDK and [Pocket Devkit](https://github.com/pocket-nexus/pocket-devkit/tree/b2ea444967aa668e6bfde3250b88f43fc1b4f2a8) with its PocketJS submodule at `e0bccccd`. Follow the devkit requirements for VitaSDK packages. Install tsn **0.5.2** with its support files in `$HOME/.tsn` and executable in `$HOME/.local/bin/tsn`, or set `TSN_HOME` and `TSN_BIN`.

The runtime of the compiled controller is tsn's own with ThreeRT's changes for the Vita ([`console/vita/aot`](../../../vita/aot)), built from source in `out/vita/aot`. `edrt-still*.bin`, the street, has to be there before the inventory: see [the prepared street](../README.md#the-prepared-street). `THREERT_VC4` below is a checkout of [`threert-vc4`](https://github.com/threert/threert-vc4), whose compiler makes the Cg.

```sh
export POCKET_DEVKIT_ROOT="$(cd ../../../../pocket-devkit && pwd)" THREERT_VC4="$(cd ../../../../threert-vc4 && pwd)"
export VITASDK="${VITASDK:-$HOME/vitasdk}"
export PATH="$HOME/.cargo/bin:$VITASDK/bin:$PATH"
(cd "$POCKET_DEVKIT_ROOT" && bun run setup)
rustup toolchain install 1.98.1
rustup toolchain install nightly-2026-07-02 --component rust-src
uv run --script vita/cook/run.py --workers 2
# The materials and what they read. See the next section for the first line's compiler.
(cd "$THREERT_VC4" && bun scenes/edinburgh/vita.ts "$OLDPWD" && uv run --with numpy --with scipy --with pillow --with meshoptimizer --with resvg-py python scenes/edinburgh/vita.py "$OLDPWD")
uv run --script vita/cook/run.py --inventory
bun vita/build.ts vpk
python3 vita/verify.py out/vita/EdinburghRT.vpk
(cd out/vita && shasum -a 256 -c EdinburghRT.vpk.sha256)
```

The cook restores the checked scene and original character sources. The four uncooked rigs are cached under `out/vita/sources/walkers`. For an offline character cook, set `EDINBURGH_VITA_SOURCES` to a directory containing `walkers/*.glb` from [the input manifest](../notices/character/inputs.json). Both paths check SHA-256 before parsing.

The cook checks that textured triangles do not cross UV islands. During packaging, `verify.py` re-reads the actual quantized poses from the VPK. It pairs oppositely directed edges on all five levels including the shadow mesh, requiring identical positions at all 28 animation keys and identical head weights on both sides of each seam. This catches cracks even if the first key looks correct. A separate check rejects a textured edge that spans more than a quarter of the atlas while measuring 10 cm or less at any key. It can catch a misplaced UV even if the mesh stays closed.

The desktop scene, Python dependencies and toolchain also need to be available locally for offline builds.

Allow about 3 GiB per dense survey worker in addition to the main process. Completed probe and bounce batches are reusable. `assets.json` lists the exact scene, sizes and digests. Run a fresh cook after changing the scene or the packing code. To change only the cars or umbrellas, run `node vita/cook/rigid.mjs` and then `scenes/edinburgh/cars.py` and `vita.py` of threert-vc4 and `uv run --script vita/cook/run.py --inventory`. Upload `out/vita/EdinburghRT.vpk` to a homebrew-capable Vita and install through VitaShell, or use the wired method below. Keep a copy of the previous package if you want to roll back.

## Wired development

Open the Pocket Devkit container `P25BFE5E2` on the Vita. Use the existing `bun run vita serve` process in Pocket Devkit, or start one if needed. Only one client should control the device during each test.

```sh
bun vita/build.ts
bun vita/deploy.ts
```

The deployment uses the container's inactive guest slot and `ux0:/data/pocket-runtime/edrt-*.bin`. For code changes with identical scene files, rebuild and use `bun vita/deploy.ts --code-only`. For a partial asset update, use `bun vita/deploy.ts --assets edrt-maps1.bin` with the changed filenames. L + R + SELECT opens the development menu.

After editing a material, use a Vita with Sony's shader compiler (`libshacccg.suprx`). A second guest compiles any list of Cg programs that `cg.ts` sends over the cable. Programs it has compiled before come from `out/vita/gxp`.

```sh
bun vita/build.ts compiler
bun vita/cg.ts boot
(cd "$THREERT_VC4" && bun scenes/edinburgh/vita.ts "$OLDPWD")
uv run --script vita/cook/run.py --inventory
bun vita/build.ts
bun vita/deploy.ts --assets edrt-materials.bin
```

`photo.ts` draws one frame that somebody wrote: `{"packet": [...]}` with the 146 floats of `aot/game.ts`. The light follows from its hour and weather.

```sh
bun vita/photo.ts frame.json out/frame.png
```

A running USB build can also install the standalone package without VitaShell. It receives the file over the cable, unpacks it on the card and registers the bubble with the system.

```sh
bun vita/build.ts vpk
bun vita/install.ts
```

## Validation

```sh
node_modules/.bin/tsc -p vita --noEmit --typeRoots "$POCKET_DEVKIT_ROOT/vendor/pocketjs/node_modules/@types"
node_modules/.bin/tsc -p vita/aot
node vita/check-crowd.mjs
uv run --script vita/cook/test_textures.py
(cd vita && cargo +1.98.1 test --release --locked)
```

`check-crowd.mjs` replays a three-way meeting with the actual cast, circuits and right-of-way logic on a sloped test surface. It varies the step duration, sidestep and amount of rain. All 108 cases reproduce the collision without the correction. The test also checks pause stability and the return to the original route. Another 24 cases check opening, closing, pausing and moving to another stop. They distinguish someone crossing ahead from a person behind or in the same line.

The texture tests generate synthetic maps and two UV islands. They check the packed sampling positions, padding and block ownership, reject a triangle that connects different islands and compare decoded RGB errors across an encoder batch boundary. Other checks reject occluded or back-facing source samples and verify that independent patches retain their colours.

With the normal USB build running, use the following commands sequentially.

```sh
bun vita/chords.ts
bun vita/exercise.ts
bun vita/portraits.ts
bun vita/portraits.ts --boundaries
bun vita/portraits.ts --distant
bun vita/cars.ts views
bun vita/cars.ts pace
python3 vita/stability.py
python3 vita/stability.py --portraits
bun vita/walk.ts tour '{"stop":1,"buttons":16896,"seconds":0.25}' 63 >out/tour.log
bun vita/walk.ts changes transitions >out/changes.log
bun vita/walk.ts wet-turns revisit >out/wet-turns.log
bun vita/walk.ts crowd encounters >out/crowd.log
bun vita/walk.ts pair pairs >out/pair.log
bun vita/walk.ts coat coats >out/coat.log
bun vita/walk.ts endurance '{"stop":1,"buttons":16896,"seconds":0.25,"repeat":20}' 1230 >out/endurance.log
python3 vita/timing.py --require-pass out/tour.log out/changes.log out/wet-turns.log out/crowd.log out/pair.log out/coat.log out/endurance.log
bun vita/controls.ts
bun vita/probe.ts
bun vita/drive.ts all
```

The `chords.ts` trace checks press order, holds, releases and mode changes without resetting the input state between events. `stability.py` requires FFmpeg and checks 16 consecutive uncompressed display frames in each of three paused wet scenes, with automatic detail enabled. It reads the RGB buffers before video compression. The separate `--portraits` run pauses the street, places the test camera 1.05 m from each of the four heads and checks 16 consecutive frames of each view. It records independent hashes for the entire 960 × 544 RGB image and the central 300 × 266 window.

The transitions sequence changes areas 36 times, turns, runs and switches lighting and weather without resetting the meter. The revisit sequence repeats the first five jumps and the wet turn twelve times, with no reset of display timing. The encounters sequence uses the ordinary gameplay camera. It runs ahead of the pair at Parliament Square, pans to the man in a raincoat and crosses the street at Mercat Cross, four times each. The pairs and coats routes repeat each of the first two encounters ten times, taking a wider turn in the first to see both faces. The longer run spans a wrap of the Vita's 16-bit display counter. `exercise.ts` checks input, movement, the stairs and blocked exits, lamp changes, the six presets, zoom, the map, both counters and the round trip through the classic viewer. `portraits.ts` records both sides of each face, distance changes and umbrella poses, then visits all sixteen walkers in the rain. Passing `--boundaries` checks the same four models just above and below the detail transitions at projected head sizes of 31 and 16 pixels. The separate `--distant` test brackets the last transition, at 7 pixels. `cars.ts` follows each Model Y with its own camera. The first mode saves close, middle and distant pictures by day and at night. The second times the same views in the rain. Each portrait test compares the change in submitted crowd triangles with the index counts in the four baked rigs. The last three commands cover the classic viewer.

Each run writes to `.pocket-build/validation/edinburgh/<nativeBuild>/`. The display callback timestamps a completed wait. The render thread checks the current framebuffer address against the queued buffer and the previous flip. `timing.py` rejects discontinuities and captures, then emits the per-flip `frames.csv`, sampled `route.csv` and `timing.json`. The checks require more than 30 fps overall, in each 120-flip window and across every one- and ten-second span, with no interval longer than two refreshes. Loading, USB screenshots and video capture are separate from performance checks.

The normal USB guest also records a camera sample for each completed flip, including the previous buffer at each window boundary. The camera record includes the peak change in height, maximum field of view and a list of close approaches. Each entry gives the zero-based frame within the window, horizontal distance in millimetres and eye heights before and after the correction. These heights use the highest pavement among the pedestrian origins within 530 mm. This check covers the main view. Reflections and test portraits have separate cameras.

To compare collection budgets, add a `nursery` field to a USB tour command (128 to 16,384 KiB). Each run without that option restores the default. The timing report separates peak game update cost from peak collection cost. Counts are deltas between the first and last completed windows. Peaks cover the full run.

To capture video, install FFmpeg and use the dedicated film guest. It buffers up to 80 frames in RAM and compresses them after the take. The ordinary USB build can collect up to 16 RGB frames. The standalone app has no capture service.

```sh
bun vita/build.ts film
bun vita/deploy.ts --code-only
bun vita/record.ts tour 80 1.0 >out/first.log
bun vita/record.ts tour 80 26.1 >out/rain.log
python3 vita/montage.py out/EdinburghRT.mp4 out/first.log out/rain.log
```

`montage.py` checks frame order and every video timestamp against the Vita refresh counts, then joins the takes without frame synthesis. Rebuild the normal USB variant for further timing tests.

## Credits

Street models and design by **w1379** from [Edinburgh Through the Lens](https://github.com/w1379/Edinburgh-Through-the-Lens), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Both cars use the [2026 Tesla Model Y Performance](https://sketchfab.com/3d-models/2026-tesla-model-y-performance-8a0bc252f9da4015a02a7bd99efd4847) by [BloxBloger](https://sketchfab.com/BloxBloger), licensed for noncommercial use under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). See [scene credits](../notices/README.md), [Grab3D character sources](../notices/character/README.md) and [Vita notices](NOTICE.txt).
