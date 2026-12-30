# Any game on a console: two experiments

Can a console run an unknown three.js game with no line of code for that game? A PS3 cannot run three.js's materials, and
[`console/world`](../../console/world) gets round that with a description that somebody writes for each game. Here is the other
way, taken only as far as two questions that decide whether it can work. The game is
[Longway](https://github.com/handcraftedsoft/longway) at `a0c2bad`, unchanged; nothing here is a port of it.

The cut is `renderer.render(scene, camera)`. Above it is the game's own code with its own scene tree: that would run on the
console. Below it is the picture: that would be recorded in a browser when the game is built.

**This is an experiment, not a part of the runtime. No picture has been drawn on the PS3 this way yet.**

## What came out

2026-12-30, measured twice: once while it was made, once more from a fresh clone with the scripts below. [`results/`](results) has the logs
of the second time, `results/first-run/` those of the first.

| Question | Answer |
| --- | --- |
| Can the materials be computed on the console, with what does not change taken out? | **No.** 58 to 89 programs in each of seven places; a pixel needs 570 to 1030 operations on values that do change. A PS3 has time for some dozens (an estimate). Pixels with fewer than 60: 0 to 2 %, by the waterfalls 8 % |
| Can the finished colour be recorded and kept while the eye moves? | **Out of doors, yes.** With the eye 2 to 40 m further, 94 to 99 % of the pixels are within 3 %. In the tunnel, no: a mean error of 2.4 to 6.3 %, and 0.1 to 2 % once the slow part of the light is corrected. The test in the cabin says nothing: a body fixed to the car was seen from where nobody looks |
| And while only time goes on? | Mostly. After 15 s, 0 to 2 points more pixels differ than between two pictures 0.1 s apart; at the coast 6. In between, after 5 s, up to 8 |
| Does the game's own world run on the PS3? | **Yes.** 333 objects, 230 meshes, 123.13 meshes in a picture, at 7342.90 m after 660 frames: the same as on a Mac |
| How long does a frame of it take? | 31 ms (median 30.5) with three.js as it is, 18 of them for matrices; **22 ms** (median 21.4) when an object that did not move keeps its matrix. Without any drawing. The worst takes 150 ms or more, when a stretch of ground is read from the disk |
| Can the PS3 make the ground as the game does, on the way? | **No.** 8.7 to 11 s for 180 m; a Mac takes 0.2 s. The worker's answers have to be recorded |
| Does it fit? | With what only the GPU reads cut short: about 115 MB. The whole is 372 MB of arrays, 303 MB of them the tree's |

What nobody has shown yet: the recorded picture on the PS3, driven by this tree; how large that recording is; and how 75 s of making
the world become a few seconds of loading it.

## Do it again

A Mac with Chrome (WebGPU), Node 24, bun, Rust, Docker and [tsn 0.5.2](../../console/ps3/README.md). For the last step a PS3 with
webMAN on the same network.

```sh
npm ci                                                       # in the root of this repository
git clone https://github.com/handcraftedsoft/longway /tmp/longway && git -C /tmp/longway checkout a0c2bad && npm --prefix /tmp/longway ci
export GAME=/tmp/longway OUT=$PWD/out/any-game
cd experiments/any-game

zsh shading/all.sh                                           # four minutes: the seven places in Chrome
zsh tree/all.sh                                              # one minute: the tree in Node and compiled, and the recording for a console

python3 tree/ps3/build.py app.js whole --same-matrices       # nine minutes for all three side by side
python3 tree/ps3/build.py app.js quick
python3 tree/ps3/build.py tile.js tile --page ps3/workerself.js

mkdir -p $OUT/host && curl -L https://pub-ddde9ba138d04a9a9f922aa1fda6f855.r2.dev/threert/any-game/host-e87d753cb536.tar.gz | tar xz -C $OUT/host   # a place for the title to stand in: the example of console/world
python3 tree/ps3/run.py PS3_ADDRESS tile                     # each installs or updates the title TILE00001 and prints its log
python3 tree/ps3/run.py PS3_ADDRESS whole
python3 tree/ps3/run.py PS3_ADDRESS quick
```

The recording comes out the same to the byte: `(cd $OUT/ps3-data && shasum -a 256 -c) < results/ps3-data.sha256`. The numbers of
`shading/` move a little, because the car is a few metres further each time: by the waterfalls 726 operations in one run and
911 in the other.

## What is here

| | |
| --- | --- |
| `shading/hook.js`, `record.mjs` | Listens to WebGPU in the game's page: every program, which of its values change, and which pixel comes from which program |
| `shading/flow/` | Reads those programs with naga and follows each value to the colour: what it depends on, and how many operations are left of it |
| `shading/hookmove.js`, `move.mjs` | Draws the same picture again with the eye elsewhere in the shading only, and compares |
| `shading/still.mjs` | The car and the camera stand; time goes on |
| `tree/webgpu.js`, `any.js` | `three/webgpu` that draws nothing: three.js's own tree and mathematics, with materials that only remember |
| `tree/ps3/record.js` | What crosses the borders of the script while it runs on a computer: files, the worker's answers, the simplifier's |
| `tree/ps3/page.js` | As much of a browser as the game asks for, with those answers |
| `tree/ps3/build.py`, `runtime.patch` | The title. The patch is what `console/ps3` lacks, see below |
| `tree/ps3/debug/` | `crumbs.py` has each function of the compiled script say that it was entered, `where.py` asks a hanging console for them. Used by hand on `app.s`; no part of the steps above |

## What the runtime lacks

Found on the way, general, and only patched here:

- `aot_frame` never goes on with promises, so nothing after an `await` ever runs.
- The script's heap has a fixed 32 MB. The number is also inside the compiled app, so both have to be compiled with the same.
- An app has one table of 8192 addresses, and this one needs more. `build.py` mends about 43,000 loads in the assembler text.
- tsn takes words such as `fetch`, `URL` or `stream` for a wish to have Node's own, even in comments and names of methods. `make.ts` spells them otherwise.
- `make` in the container never ends when one compiler runs for minutes. `build.py` calls the compiler itself.
- Two small geometries have NaN in x and z on the PS3 only. The cause is not known.

The container was `hldtux/ps3dev@sha256:cc068592f01d3bd0314776af21c63b12d3f1cf451fc3d81eeb7f6f490b30f231` (arm64); `PS3DEV_IMAGE` takes that name.

## What is not here

Longway has no licence. Its models, its ground, its shaders as Chrome was given them and the programs compiled from its source are
therefore not published: the steps above make all of them from its author's own repository. ThreeRT keeps a private copy of what the
two runs made.
