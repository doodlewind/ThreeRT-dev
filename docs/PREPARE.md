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

Two scenes that have nothing in common, an old street of stone and a modern city block, from the same tool, materials and
players, and without a line about either in this repository. The street, [EdinburghRT](https://github.com/threert/EdinburghRT),
is a whole game: people, cars, a day from morning to night, rain. It had [a port by hand](PORTS.md) for each of the three
consoles before, and those numbers are here beside the general player's. They are gone since:

| Device | Old street of stone, over the guided walk | By hand | Modern city block | The same block, from dry to heavy rain |
| --- | --- | --- | --- | --- |
| Android phone, three.js on WebGPU | runs | | runs | not yet |
| PlayStation 3 | 30 fps; 1440 × 808 at most moments, 1072 × 600 at the least | 30 fps, 1238 pixels wide on average | 30 fps, 1440 × 808 | 30 fps, with 11 to 27 ms of the RSX |
| PlayStation Vita, 960 × 544 | 59.7 fps on average, 53.7 in the slowest two seconds | 59.0 and 50.3 | 60 fps: none of 5160 frames of the walk came late | 60 fps: 3 of 11,400 frames came late |
| VideoCore IV (CardputerZero), 1280 × 720 | 30 fps, 27.9 in the slowest four seconds, with 36,000 to 82,000 triangles a picture. At four moments the view takes 21.8, 32.0, 27.5 and 31.6 ms, and the program 19 MB of Linux's memory | 21.7, 29.4, 25.1 and 33.4 ms; 36 MB | 30 fps | 30 fps, with 21 to 22 ms of the GPU |

What the street had by hand and does not have yet: the headlights of the car light the ground on none of them, and drops make no
rings in the pools.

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
| A mesh | `mapped` | How bright its picture is on average, for the light that it sends on. Pictures are not opened here |
| A camera | `within: { area, floor, eyes }` | Where it can be |
| | `within.ground: { step, height, area }` | What the game's own script asks of the ground, to the centimetre: where a kerb steps, where a wall begins |
| Anything | `body` | It moves as one with all that hangs on it, and where to is not known: a car, a person |
| A body | `poses: { count, seconds, set }` | It is not stiff. `set(n)` puts it into its nth pose, by bones or anything else |
| | `poses.clips` | It has several ways to move, one after the other in the count: `{ idle: 8, walk: 24, run: 20 }` |
| | `joints` | Places on it that something else can hang on: a hand that holds an umbrella |

```ts
describe(sun, { moves: { at: [8, 11, 14, 16.8], towards: (hour) => directionOfTheSun(hour) } });
describe(lamp, { changes: "power", group: "street" });
describe(leaves, { crowd: true });
describe(camera, { within: { area: [32, 3296, 160, 3424], floor, eyes: [1.2, 2.2] } });
describe(car, { body: "car" });
describe(walker, { body: "walker", poses: { count: 12, seconds: 1.23, set: (n) => pose(walker, n / 12) } });
save(await prepare(city), "out/city");
```

What is not said is taken to be able to do anything. That costs speed and is never wrong.
[How to write a game](EVERY-DEVICE.md) so that all of this works out has a page of its own.

## What is in the file

Everything any device has a use for, in metres and shares, and nothing about how it is drawn (`file.ts`):

- **Shape with its error.** Each surface as runs of clusters on all levels of detail. A run was made by one *group* and is
  replaced by another. A group is a box and an error in metres.
- **The mean look of a coarse level.** A corner of it is one corner of the finest mesh, and that may be the bright top of a
  moulding or its dark underside. So it gets the mean of the colour and light around it, as wide as the level's error
  (`mean.ts`). Only what is painted keeps its own colour.
- **Light by its causes.** For every vertex the share that it gets of each part of the sky, of the sun at each place of its
  path (straight, and by way of other surfaces) and of each group of lamps. So the hour, the weather and a switch change
  a few numbers and no file. What surfaces send on has their colour, one for the whole scene (`plan.sent`).
  Light is looked for a hand's breadth before the side that is seen, further out than the joints between stones. What lies
  under a cover of up to ten centimetres has the light of the cover: a coarse level of that is off by some centimetres, and
  what then shows through would be black.
  Of a triangle that is only partly to be seen, such as the side of a paving stone that goes on under the mortar, the rays
  that found it say where that is (`seen.ts`), and a corner that lies buried has the light of that place. In a gap narrower
  than three centimetres it is the light at its mouth, because a coarse level closes the gap.
- **What can be seen** from each three metres of the ground, how large it is in the picture, and what throws a shadow on it.
- **What lies right under something else**, as the bed of mortar below paving stones: for each run, how much of it is hidden
  by what is less than ten centimetres over it.
- The light in the air, for what moves through the scene: for each metre of the ground what a surface gets there that faces
  one of the six ways along the axes, and how much of the sun gets there at each place of its path. A back that is turned to
  a wall in the sun is warm, and the front cold.
- **What moves**, each body by itself ([below](#what-moves)).
- **Two sides of a sheet.** What is seen from both sides, a flag, is two layers of triangles back to back, each in the light
  of its own side. They are a surface with the same `key` and `sheets: true`, and must be drawn without backs. They
  have one level: a flag is its outline and what is printed on it, and there are few.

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
the other side, as a poster on a wall or a thin board, is no joint and stays. So does what stands behind an opening that is
wider than a joint, as a curtain in a window.

## What moves

A body is prepared once, in its own coordinates, for wherever it gets to (`body.ts`):

- **Levels of the whole.** It is small, and all of it comes near and goes far together. So a level is of all of its
  materials at once, with one error, and a device begins with the first level that it can show from a metre away, or with the
  first that has no more triangles than its `Room` says for one body. A scan with 300,000 triangles, or a car with 700,000,
  needs nothing done to it before.
- **A face keeps its picture.** Levels keep to the seams of a picture for as long as that takes at most four times the
  triangles. Each surface gives them up by itself: a number plate stays sharp on a car whose lamps have long let go.
  From then on the app takes the colours of the picture at the corners (`painted` in `bodies.py`).
- **What nobody sees is not there**: an engine, the inside of a door. What shows through a pane is.
- **All poses share one mesh.** Corners are joined where they agree in every pose, so a level has the same triangles in each,
  and only places and normals are there several times. A renderer that knows models needs no bones.
- **How open each corner is**: how much of any light gets there past the rest of the body. An armpit and the bottom of a car
  are dark wherever they are.
- **What it keeps from the ground**: a small net under it, as dark as what is over it hides of the sky.
- What a material shows from both sides has a second layer where its back can be seen.

What light it stands in is found where it is: `plan.air` has the light over each metre of the ground. The app below turns that
into a mean and a direction for each colour, along the axes of the body, and a share of the sun. That is sixteen numbers
for a car, however many corners it has.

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

How far apart the levels are is said when the scene is prepared (`prepare(scene, { growth })`). At 1.3 a step from one to
the next does not show, and a device that reads what it draws always has one that just fits. A device that holds the whole
scene at once pays for each of them. EdinburghRT in 370 MB had a `loss` of 0.82 that way, and 0.21 with 2.2.

```sh
node packages/three/src/prepare/fit-file.ts out/city app/data/still \
  '{ "geometry": 331600000, "vertex": 44, "index": 4, "radians": 0.00127, "light": ["sky", "lamps", "sun", "sun-sent"] }'
```

What follows is the device's own and is tuned by hand, once: how a vertex is packed, how draws are put together, what its
kernels do. The share has the same form as the whole, so all tools read both.

## What shows from a place

The rule above decides about whole groups, and of what it draws a small GPU sees half: the far side of a house, the house
behind that. A PlayStation 3 has processors to find that out while it draws. A handheld has not, so it is found out before.
`console/still/look` is a Rust tool that stands in each place of the table on the GPU of the computer, looks around, and
writes which triangles show. The device draws the list of the place it is at, and nothing in it is in vain.

```sh
cd console/still/look && cargo run --release -- out/share out/shown views.json
```

`views.json` has the pictures that the device draws there: how large a pixel is, how many triangles a picture may have, and
what it leaves out. A list goes by eight triangles at a time, not by groups. Where two levels meet, both are in it, and what
of them is behind goes again. A long triangle is as near as its nearest place: it may be good enough at 40 metres and stand in
front of everything at two. The group that made it is not used then.

Where a budget is not enough, the error grows until it is, and then everything is coarser, whatever it is. A device with
memory for far more than it can draw in time does better with less: `fit` leaves out what is seen least, and errors have to
grow less. Both cost the same thing, how often the error that is seen would have to be halved. For what is not there that is
`plan.loss`, for errors of several pixels their logarithm. `room.ts` looks for the room with the least of both together:

```sh
node console/still/room.ts out/city out/share \
  '{ "geometry": 300000000, "vertex": 26, "index": 2.05, "radians": 0.0019, "light": ["sky", "sun", "lamps"] }' views.json
```

The CardputerZero has time for 80,000 triangles of the city block. With all of its memory they have errors of 2.3 pixels,
with half of it 1.1, and railings, bicycles and the shadows on the ground stay. The street, with 55,000, keeps all of its
memory: what it would lose there is in sight.

`console/still` is the crate that reads these files on a device, in Rust without dependencies. `Lists` reads the list of
the next place on a thread of its own, before the camera is there. A device without room for the whole scene has a `Stream`:
the scene comes in portions of some hundred kilobytes, and it keeps those that the next places need. `Meter` finds the
exposure from a few hundred pixels.

## A packer

A renderer that does not run three.js wants the share in a file of its own. `console/still/share.py` has what such a packer
starts from: the arrays, the runs in blocks that share their vertices, places that round the same way on both sides of a
border, and the table of what can be seen. `pack.py` beside it writes the file that the crate reads. The packer adds its
limits and its format. The app adds a `Dress`: which of its materials draws a surface, and what its vertices hold. Each
material may have a vertex of its own size.

Two things that a packer for the RSX does may serve others:

- **A block has one set of lamps.** Runs that are lit by the same lamps go into the same blocks. Before that, one lit stone
  made a whole block pay for three lamps in every pixel.
- **What is mostly hidden comes last and cheap.** The RSX tests depth for whole tiles only. So it shades the mortar behind
  every joint, although a thread of it shows. Runs that are three quarters under something else are drawn after the others,
  with the program that far things have. On the street above the two gave the picture a quarter more pixels. For a GPU that takes its
  triangles from a list, `look` finds those that show less than a share of themselves (`behind` in `views`), and they are at
  the end of the list.

And two for a processor that has little time for each draw:

- **Blocks of one material are joined** as long as 65,536 vertices do for them, so what is near each other is one draw.
- **What does not fit in memory comes in portions.** The packer writes blocks that are near each other into one portion of a file. The
  crate's `Stream` brings those that a place needs, a second ahead of the eye.

## An app for every console

A prepared scene needs no code for a console at all, whether one only walks through it or it is a whole game.
`console/still/app` has an app that takes any of them:

- **One declaration** (`StillApp` in `declare.ts`): how bright the sky is towards each direction, what each group of lamps is worth,
  how thick the air is, which surface has which picture. The game writes it once, with its own objects.
- **One script.** Either a walk along a route that the declaration has, or the game's own: `play` names a module whose default
  export is a `Play` ([`play.ts`](../packages/three/src/prepare/play.ts)). It says for each picture where the eye is, which bodies are
  where and in which pose, and what the light is worth. [tsn](https://github.com/typenoon/tsn) compiles it to C for each console.
- **One set of materials** (`materials.ts`), in three.js's shading language. `programs.ts` has them compiled: to Cg for the
  RSX and for the Vita's own compiler, and to machine code for the QPUs of VideoCore IV. Light, colour and film are worked out for every
  vertex (`dress.py`), so a pixel costs a few operations. Where a console has the time, as the RSX has, a pixel works out the sun and
  the film itself.
- **A player on each console** that knows none of this: `console/ps3/native`, `console/vita/still`, and `vc4rt still` in the
  [`threert-vc4`](https://github.com/threert/threert-vc4) repository.

```sh
node packages/three/src/prepare/…        # the game's own tool calls prepare() and save(): out/city
node console/still/make.ts ps3 out/city my/app.ts out/ps3
node console/still/make.ts vita out/city my/app.ts out/vita
node console/still/make.ts videocore out/city my/app.ts out/pi
```

A device is a row of numbers in `make.ts`: how many bytes, how fine a pixel, how many triangles. That, a packer and a player are what a new
console takes, and every game is there then.

```ts
export default {
  sky: { zenith: ({ y }) => parts.zenith(y), horizon: ({ y }) => parts.horizon(y) },     // parts that the script switches apart
  lamps: { street: new Color(0xffb576), beams: new Color(0xf4f8ff) },
  map: (surface, { map }) => map ? { file: `scene/${map}.jpg`, relief: { file: `scene/${map}-n.jpg`, depth: 0.8 } } : undefined,
  play: "shown.ts",
  cast: ["player", "car", "umbrella"],
} satisfies StillApp;
```

What else it may say, each a line, and each taken by those consoles that have the time for it:

| | |
| --- | --- |
| `clouds`, `sun` | A picture of the sky; the disc of the sun and the glare around it |
| `adapts` | The eye gets used to how bright a picture is, as `createExposureMeter` has it; `local` also to parts of it |
| `glows` | What is bright scatters light over the picture: the numbers of three.js's `bloom` |
| `wets`, `water` | How much of the rain a surface takes, and what is itself water ([below](#rain-and-wet-ground)) |
| `map`'s `relief` | A `normalMap`, for the light of the sun |
| `quality` | What it can do with less of, as in a browser ([`STATS.md`](STATS.md)). An axis with a `hand` is applied by the player: `detail`, `samples`, `mirror`. The game's own script applies those that it returns as `hands` |
| `words` | What the buttons do. Somebody with a pad gets a line at the start, and a page behind Select |
| `hud` | The game's HUD of components, for a device with a touch screen and an engine for scripts ([`HUD.md`](HUD.md)) |

### Shadows

The sun's shadows of what stands still are in the vertices, from every place of the sun's path. What moves throws one too: a small
picture from above has what each body near the eye keeps from the ground, and it fades by itself with its height. A console that has the
sun in every pixel draws two pictures of depths as well, from the triangles that `look` found to throw a shadow there (`cast`).

### Rain and wet ground

```ts
wets: (surface) => (surface === "asphalt" ? 1 : surface === "paving" ? 0.7 : 0),
```

How wet it is and how hard it rains is said by the script (`light.wetness`, `light.rain`), or by the `moments` of a walk.

- **Where it is wet** is worked out per vertex and moment (`dress.py`): what the surface takes, where the sky is open above it,
  and where it faces up. So the ground under a bridge or an arcade stays dry with nothing said about it. Wet ground is darker.
- **Pools** are one picture for all scenes, that repeats every twelve metres: how deep the water stands, and its slopes.
- **What it mirrors** is the scene once more, from under the ground: sharp in puddles, and blurred where a film of water lies on something rough. The script lays a plane through the ground before the
  eye; a renderer draws the picture and brings it as the texture `mirror`, with the size of a pixel (`screen`) and how far down
  the picture a metre goes (`lowered`). In that picture nothing is wet and nothing falls, and the lists of what is seen have
  a view of their own for it with a sixth of the triangles. The view beside it has fewer too, so a frame has no more in
  all than when it is dry. A program that ends in `.m` draws into it.
- **Rain** is an ordinary body with a program of its own, `rain`. The script stands blocks of it on fixed places in the
  world around the eye, and none where there is a roof.
- While it is dry, wet ground is drawn with the programs of dry ground, and there is no second picture: weather costs
  nothing before it comes.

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

With rays, on a phone that has them, the picture needs less of them, because most of its light is in the file:

```ts
const still = new StillScene(plan, bytes, { material: ({ key }) => stillLit(standard[key], light), unite: true, pieces: true });
still.traced(0.08);
const air = new StillAir(plan, bytes);
scene.add(air.light());
pass.contextNode = air.context();
// Before each picture:
still.pieces = stats.active && stats.visibleTriangles;
```

- `stillLit` puts the light of the file into a standard material. Rays are left for the sun, what shines and what mirrors.
- `traced(error)` gives rays one cut of the scene that stays. Its error belongs into `hybrid.proxyTolerance`.
- `unite` makes one mesh of those whose materials differ in numbers only: every object costs the script as much as
  thousands of its triangles cost the GPU.
- `pieces` sends a list of pieces instead of indices, for `visibleTriangles: "covered"`. Nothing else can draw that. So
  the app says before each picture whether the last one was drawn that way, and switching rays off shows the whole scene.
- `StillAir` lights what moves.

## How to tell that the boundary is right

- A new game changes no backend, a new backend no game.
- No name of a game or a device in the tool, in `fit` or in a renderer.
- Against a version that was made by hand for one game on one device: the same goal, and at most a tenth more GPU time.

## What it does not do

- The headlights of a car shine and are mirrored, and light nothing: neither the ground nor who stands before it.
- Between two poses there is nothing: a figure goes from one to the next, and only a change from one way to move to another is blended.
- Wet ground mirrors in one plane, that of the ground before the eye. A stair or a second storey in sight is mirrored there
  too. What moves does not get wet itself, and drops make no rings.
- A material's own shader is not recorded: the tool reads what a standard material has.
- Worlds that do not fit on the device at once. The file is for one area; loading by areas is still to be done.
- Each lamp has a channel of its own in the whole file. With hundreds of lamps that is most of its size.
