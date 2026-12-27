# Prepared scenes

A phone, a PlayStation 3 and a Raspberry Pi cannot draw a city block of fourteen million triangles, and none of them has
time for its light. Every studio solves that ahead of time: fewer triangles, light worked out before, a list of what can
be seen. Done by hand it is done again for every game and every device.

Here it is done once. **The game says what is true of its scene. One tool prepares the scene from that. Each device cuts
its share out of the result.** The game does not know the devices, the tool knows neither, and a device does not know the
game.

```text
three.js scene + facts ──► prepare ──► prepared scene ──► fit(room) ──► a device's share ──► its own packer and kernels
      the game's           one tool     one file, any      one rule      so many bytes,        three.js on a phone, …
                                        device                           such a vertex
```

All of it is in `packages/three/src/prepare`. The tool runs where the app is built (`@threert/three/prepare`), the
drawing in the app (`@threert/three/still`).

## Where it runs today

- **three.js on WebGPU**: `StillScene` and `StillMaterial`, tried with two scenes that have nothing in common (an old
  street of stone, a modern city block) on an Android phone, without a line about either in this package.
- **PlayStation 3**: `console/ps3/tools/prepared.py` packs the same file for the native renderer. The old street of stone
  runs at 30 fps there and holds a picture 1264 pixels wide on average over a guided walk of 150 seconds. The version that
  was made by hand for this console alone holds 1238 in the same renderer.
- **PlayStation Vita, VideoCore IV, Nintendo 3DS**: nothing yet. They need a packer and the rule below in their renderer.

## What the game says

`static = true` on what never moves, as three.js has it, and `describe(object, facts)` for what nobody can work out from
the objects:

| Object | Fact | Says |
| --- | --- | --- |
| A light that travels | `moves: { at, towards }` | Its path. The places it is worked out for are the game's: hours, for a sun |
| A lamp | `changes: "power"`, `group` | It stays where it is. What is switched together changes together |
| A light from the sky | `sky: { zenith, horizon }` | The parts of the sky that change apart from each other |
| A mesh | `glow`, `group` | How much light it sends out, with which lamps |
| A mesh | `thin` | One sees through it |
| A mesh | `crowd` | Many small loose parts seen as one: leaves, grass, gravel |
| A mesh | `importance` | Errors in its shape count more: letters, faces |
| A mesh | `surface` | What it can be drawn with as one. By default its material |
| A camera | `within: { area, floor, eyes }` | Where it can be |

```ts
describe(sun, { moves: { at: [8, 11, 14, 16.8], towards: (hour) => directionOfTheSun(hour) } });
describe(lamp, { changes: "power", group: "street" });
describe(leaves, { crowd: true });
describe(camera, { within: { area: [32, 3296, 160, 3424], floor, eyes: [1.2, 2.2] } });
save(await prepare(city), "out/city");
```

What is not said is taken to be able to do anything. That costs speed and is never wrong.

## What is in the file

Everything any device has a use for, in metres and shares, and nothing about how it is drawn (`file.ts`):

- **Shape with its error.** Each surface as runs of clusters on all levels of detail. A run was made by one *group* and is
  replaced by another. A group is a box and an error in metres.
- **Light by its causes.** For every vertex the share that it gets of each part of the sky, of the sun at each place of its
  path (straight, and by way of other surfaces) and of each group of lamps. So the hour, the weather and a switch change
  a few numbers and no file.
- **What can be seen** from each three metres of the ground, how large it is in the picture, and what throws a shadow on it.
- **What lies right under something else**, as the bed of mortar below paving stones: for each run, how much of it is hidden
  by what is less than ten centimetres over it.
- The light in the air, for what moves through the scene.

The same scene, facts and tool give the same bytes (`plan.source`).

## The rule that all devices share

A renderer asks one question of each group: is its error too small to be seen from here?

```ts
coarse[g] = distance(eye, box[g]) >= error[g] / radians + slack && everyGroupItStandsOn.isCoarse
draw(run)  = (run.made === NONE || coarse[run.made]) && !coarse[run.into]
```

There is no gap between neighbours, whichever processor decides and in whatever portions. It is a few multiplications a
group: `runs.ts` has it for JavaScript.

## Joints

Most triangles of a stone wall are the sides that its stones turn to each other, and of a joint one sees a dark line. Once
that line is thinner than two pixels it is there in one frame and gone in the next. So a surface is not only made simpler,
its joints close: `gap.ts` measures with rays how far each triangle is from what it faces. Where that is less than twice
the error, `virtual/joints.ts` takes the sides away and brings the edges of the stones together, half of the way each. A
joint in the ground closes sooner, by as much as the ground is seen flat from there. What is near one thing and open on
the other side, as a poster on a wall or a thin board, is no joint and stays.

## A device's share

A device says what room it has. `fit` leaves out what is finer than its picture can show, from any place a camera can be.
If that is still too much, it asks of each group what a picture would lose without it, on average over those places, and
lets go of the groups first that lose the least for each vertex they save:

```
loss[g]  = mean over the places of  seen[place, g] · log2(error[g] / (radians · distance[place, g]))   where that is > 0
worth[g] = loss[g] / vertices[g]
```

`seen` is how much of the picture the group takes there, from the table of what can be seen. So the paving that is always
right before the camera stays fine, and a roof that is seldom seen does not. Nobody has to say which is which.

`plan.loss` says how much was given up: how often the error that is seen would have to be halved, on average. Look at it
first when a device shows broken shapes. The rule for the levels is the same everywhere, so if one device draws worse than
another at the same `radians`, it has no room for the levels that the rule asks for. Then a smaller vertex helps more than
any other number.

```sh
node packages/three/src/prepare/fit-file.ts out/city app/data/still \
  '{ "geometry": 331600000, "vertex": 44, "index": 4, "radians": 0.00127, "light": ["sky", "lamps", "sun", "sun-sent"] }'
```

What follows is the device's own and is tuned by hand, once: how a vertex is packed, how draws are put together, what its
kernels do. The share has the same form as the whole, so all tools read both.

## A packer

A renderer that does not run three.js wants the share in a file of its own. `console/still/share.py` has what such a packer
starts from: the arrays, the runs in blocks that share their vertices, places that round the same way on both sides of a
border, and the table of what can be seen. The packer adds its limits and its format. The app adds a `Dress`: which of its
materials draws a surface, and what its vertices hold.

Two things that a packer for the RSX does may serve others:

- **A block has one set of lamps.** Runs that are lit by the same lamps go into the same blocks. Before that, one lit stone
  made a whole block pay for three lamps in every pixel.
- **What is mostly hidden comes last and cheap.** The RSX tests depth for whole tiles only. So it shades the mortar behind
  every joint, although a thread of it shows. Runs that are three quarters under something else are drawn after the others,
  with the program that far things have. On the street above the two gave the picture a quarter more pixels.

## Drawing it with three.js

```ts
const light = new StillLight(plan), sun = new StillSun();
const still = new StillScene(plan, bytes, { material: ({ key }) => new StillMaterial(standard[key], { light, sun, sky, exposure }) });
// Before each picture:
light.set({ at: hour, sky: { zenith, horizon }, sun: colour, lamps: { street } }, towards);
sun.follow(camera, towards);
still.choose(camera, height, pixels, { reach: sun.reach / 2 });
```

`StillScene` puts the chosen indices of each surface one after the other, so a city is some thirty draws. `pixels` is the
error that may show, and with it an axis for [adaptive quality](STATS.md): the controller finds the level, the game has
no table of devices. `StillMaterial` draws a standard material in this light once, straight onto the display. A game with
materials of its own reads the light from the attributes (`Stonework` in EdinburghRT does).

## How to tell that the boundary is right

- A new game changes no backend, a new backend no game.
- No name of a game or a device in the tool, in `fit` or in a renderer.
- Against a version that was made by hand for one game on one device: the same goal, and at most a tenth more GPU time.

## What it does not do

- Things that move, and people. They take light from the air (`plan.air`).
- Worlds that do not fit on the device at once. The file is for one area; loading by areas is still to be done.
- Each lamp has a channel of its own in the whole file. With hundreds of lamps that is most of its size.
