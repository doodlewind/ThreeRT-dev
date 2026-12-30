# Rendering statistics and adaptive quality

Two questions about a running game, answered the same way on every device ThreeRT runs on:

1. **What does a frame cost, and what keeps it from being faster?** Every backend fills the same record once a frame.
   One panel shows it, and scripts, tests and the controller read it.
2. **What can this game do with less of?** The game says it once, for all devices. The controller takes the steps this
   device needs, checks that each one helped, and writes down why it took it.

All of it is in one crate without dependencies and without the standard library, `runtime/crates/stats`: the record, the
judgement, the controller, and the panel with its letters. A backend brings **sensors** (the numbers it can measure) and
**hands** (who applies a level). It has no policy of its own, so a desktop with ray tracing and a board without a shader
compiler are judged by the same code.

The guide on the site is [threert.dev/docs/performance](https://threert.dev/docs/performance/)
(`site/docs/performance/`). This document is the reference.

## The panel

| Client | Switch |
| --- | --- |
| macOS | **⇧⌘I**, or **Game › Rendering Statistics** |
| Android | **Statistics** in the game menu |
| A script | `ThreeRT.stats.show(true)` |

It works in every build, also in a released game. From the top:

- The device and the renderer, frames a second, the frame's time (median, 95 %, 99 %, worst of the last second) and the
  goal. Then the last seconds, frame by frame, with the goal as a line.
- **What limits the frame rate now**, and what this stage takes of the time there is.
- The CPU (scripts, then draws) and the GPU against the same time. Next to the GPU is the pass that takes most of it.
- What is drawn. `n/a` is a number this device does not give. It is never shown as 0.
- **What the game gave up** for its frame rate: each axis with its steps, and the last decisions with what they did.

The panel is one small picture drawn by the processor four times a second and laid over the finished frame. The game's
canvas and its captures do not contain it. A touch screen gets it in two blocks between the buttons along the top and
the sticks. A screen of 320 × 170 gets three lines.

## The record

`ThreeRT.stats.read()` returns the last second as an object. The keys are those of `runtime/crates/stats/src/metric.rs`;
a number the backend cannot measure is `null`.

| Group | Keys |
| --- | --- |
| Time | `interval`, `cpu`, of it `script` and `encode`, `worker` (draws on a thread of their own), `wait`, `gpu`, and `geometry` (vertices and tiles, where a GPU does them beside the pixels of another frame) |
| Work | `draws`, `states` (draws that share pipeline and bindings count once), `triangles`, `vertices`, `passes`, `lights` |
| Changes | `uploads`, `uploadBytes`, `pipelines` and `pipelineMs` (shaders built, and how long the frame waited for them: the first-time stutter) |
| Picture | `renderWidth` × `renderHeight` (the scene), `width` × `height` (the screen) |
| Rays | `rayInstances`, `rayTriangles` |
| Memory | `memory`, `memoryFree`, `geometryBytes`, `textureBytes` |
| Device | `thermal` (0 nominal to 3 critical), `temperature`, `gpuClock`, `refresh` |

Beside `frame` there are `passes` (name, milliseconds, draws and size of each, timed once a second while somebody reads),
`limit` (the judgement) and `quality` (axes, levels and the record of decisions).

| Client | GPU time | Passes |
| --- | --- | --- |
| macOS (Metal) | Every frame, from the command buffers | Yes |
| Android (Vulkan) | One frame in eight, one in three below 40 fps | Yes |
| iOS (Metal) | Every frame, from the command buffers | Yes |
| Windows | Not yet tried | Not yet tried |

### The judgement

A stage is at fault when the goal is missed and it takes 88 % of a frame's time or more. The possible answers are `gpu`,
`geometry`, `script`, `encode`, `compile` (shaders are being built, which passes), `memory`, `elsewhere` (every stage has
time left, so the frame waits for something outside the game) and `unknown`. Without a GPU clock, `gpu` is concluded from
the others and marked `inferred`.

## Adaptive quality

A game declares what it can do with less of, and applies a level when it is told:

```ts
const quality = ThreeRT.quality.declare({
  rates: [60, 30, 20],
  rateRank: [4, 12],
  axes: [
    { name: 'textures', relieves: ['memory'], steps: ['as painted', '1024 px', '512 px'], needs: [1.5e9, 3.5e8, 0] },
    { name: 'resolution', relieves: ['gpu'], steps: ['100 %', '85 %', '72 %', '60 %'], rank: [1, 2, 6] },
    { name: 'crowd', relieves: ['script', 'encode', 'gpu'], steps: ['everyone', 'within 40 m', 'nobody'], rank: [5, 11] },
  ],
}, {
  resolution(level) { renderer.setViewScale([1, 0.85, 0.72, 0.6][level]) },
  crowd(level) { people.reach = [Infinity, 40, 0][level] },
})
```

- **`relieves`** says which stages get cheaper: `gpu` (with its geometry), `script`, `encode`, `memory`. Only an axis that
  relieves the stage at fault is moved.
- **`rank`** is the place of each step among the steps of all axes. The lowest is given up first and comes back last.
  `rateRank` does the same for the frame rate: above, 30 frames a second are worth more than anybody in the street, and
  less than the last step of resolution.
- **`needs`** is for what is decided before loading. The first level this device has the memory for is chosen, and stays.
  `watts` beside it is the power each level takes at the game's rate. A phone has the memory for a scene made for a
  desktop, and cools away 5 W. The host says what its device can spend (`boot.watts`). Without that, any level will do.
- A step is only as good as its picture. Give up what is seen least first, and give the resolution few steps: a small
  picture enlarged is what everybody sees. When a device needs less than that, make its pixels cheaper (light baked into
  the vertices, no passes over the whole screen) instead of fewer.
- An axis without a hand does not exist on this device. The same declaration can therefore serve a traced picture, a
  rasterised one and a console with a fixed pipeline. Do not ask what device it is.

`declare` can be called again when the renderer changes, such as when ray tracing is switched on. `quality.level` has
the current levels, `quality.choose(axis, level)` lets the player decide, `quality.adapt(false)` stops the controller.

### What the controller does

1. It looks at 0.85 s at a time and waits while shaders are built or the page is in the background.
2. **Too slow**: it lowers the steps with the lowest rank for the stage at fault. Close to the goal it takes one, far away
   as many as it expects to need. When the next rank is that of the rate, the rate goes down, unless 80 % of it is
   reached: an even 30 is better than an uneven 40, and not better than 54.
3. **It checks.** A step that did not help this stage is taken back and left alone for 20 s, then twice as long each time.
   What a step left of each stage's time is remembered for the next decision; seen once it counts half, since it may
   have been chance. When a stage's time changes by a quarter without a step, the load is another one, and what did not
   help before may be tried again. A step after which there are more triangles or draws than before says nothing: the
   player has walked somewhere else. It stays.
4. **Room to spare**: the last sacrifice comes back first, if what is known of it says that it fits. For a higher rate it
   may also lower what the game gives up before the rate. It does not go up while anything is missing that ranks after the
   rate: a traced picture is whole at 30 before it is tried at 60. With time to spare a processor lowers its clock and takes longer
   for the same work. So what was in time before the rate went down counts with the time it took then.
   For the same reason a step without which the rate was held before is tried again after ten calm seconds, whatever the
   times say, and taken back if it was too much: after 20 s, then twice as long each time. So is what the last run gave up.
   A step that has to go again soon after it came back counts as too much as well. On a walk through a city the load comes
   and goes, and without that the resolution would swing with it.
5. **Hot**: from thermal state 2 on it aims at 70 % of the time, before the system lowers the clocks. Once it has given up
   about a fifth of the work it stops, however long the frames take: a hot phone's GPU lowers its clock to fill the frame,
   so by the time alone it would lose all there is to lose. What it lost to a passing load it gets back.

Eight seconds after the last change the levels are saved with the game's data, together with what each step was seen to
save. The next start begins there.

### What the renderer offers for it

| Call | What gets cheaper |
| --- | --- |
| `renderer.setViewScale(share)` | Pixels of the traced view (null: `targetFps` decides again) |
| `renderer.setPixelRatio(share)` | All pixels, for a scene drawn straight to the display (three.js's own). Copying the smaller canvas to the screen costs the page's thread nothing |
| `renderer.setRayShare(share)` | Shadow, diffuse and reflection rays, at least one of each. The light stays complete and gets noisier |
| `renderer.setPlainMaterials(on)` | Physical materials without their mirror half, compiled beside the running game. Raster only |
| `MotionResolve.setResolutionScale(share)` | The grid that frames are accumulated on |

## Trials

The boot record's `stats` makes a run repeatable. On a Mac it comes from `THREERT_STATS='{…}'`, on an Android preview from
`--es boot '{"stats":{…}}'`.

| Field | |
| --- | --- |
| `shown` | The panel is on |
| `log` | Writes the record every so many seconds: to the file `THREERT_STATS_LOG` names on a Mac, `files/trace.jsonl` on Android |
| `adaptive: false` | Nothing moves. Compare with it |
| `levels`, `rates` | Where to start, and which rates there are |
| `fresh` | Forgets what this device came to rest at |
| `passes` | Seconds between two timings of the passes |
| `play` | `[{"at": 12, "gpu": 400}, {"at": 26, "gpu": 0, "script": 18}, …]`: load at so many seconds after the game has declared |

`gpu` in `play` is an amount of work (millions of multiply-adds in a compute pass named `load`), `script` is milliseconds
of the game's thread. `thermal`, `temperature` and the like stand in for what the shell says of the device, and
`"choose": {"materials": 0}` sets levels.

## A new backend

Fill a `Frame` after each picture with what you can measure and leave out the rest. Pass it to `Monitor::frame`, apply the
`Change`s it returns before the next frame, and draw `Monitor::panel` over the picture. That is all: three calls.
`android/native/src/stats.rs` is the one for all clients that draw through WebGPU.

A player without JavaScript hands reads the game's declaration itself: `Governor::declare` takes the same JSON as
`quality.declare`, `save` and `restore` keep what a device has learned. It drops the axes it has no hand for, and marks as
`fixed` what was decided when the game was built for this device, so that the panel shows that too.
