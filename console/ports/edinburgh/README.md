# EdinburghRT on consoles: two hand ports

[EdinburghRT](https://github.com/threert/EdinburghRT) is one three.js game. It knows nothing of this directory, and nothing
of a console is in its repository: that is [ThreeRT's core rule](../../../AGENTS.md). What two consoles need to play all of it
is here.

| | |
| --- | --- |
| [`ps3/`](ps3/README.md) | PlayStation 3, on ThreeRT's renderer for it ([`console/ps3/native`](../../ps3/native)) |
| [`vita/`](vita/README.md) | PlayStation Vita, a GXM renderer in Rust of its own |
| `still/` | The street as [ThreeRT prepared it](../../../docs/PREPARE.md): which material draws which surface, and what its vertices hold. For the Vita and the CardputerZero |

## Where the code of each device is

One game, [EdinburghRT](https://github.com/threert/EdinburghRT), on four devices. All of it can be read:

| Device | The game's own version | What draws it | What only this pair of game and device needs |
| --- | --- | --- | --- |
| GeForce RTX 5070, Windows | [EdinburghRT](https://github.com/threert/EdinburghRT/tree/main/walk) as it is, in ThreeRT | ThreeRT's hybrid renderer: [`packages/three/src/hybrid`](../../../packages/three/src/hybrid), on [`gpu/`](../../../gpu) and [`webgpu/`](../../../webgpu) | Nothing |
| PlayStation 3 | Its controller, route, weather, traffic and people, compiled by tsn | [`console/ps3/native`](../../ps3/native): RSX, and rays on five SPUs | [`ps3/`](ps3) |
| PlayStation Vita | The same modules, compiled by tsn | [`vita/src`](vita/src), on GXM; the street's parts and lists are chosen by [`console/still`](../../still) | [`vita/`](vita). Its shaders are made of the materials in the last row |
| CardputerZero, a Raspberry Pi CM0 | The same modules, in QuickJS, and the walk's own HUD | [`threert-vc4`](https://github.com/threert/threert-vc4): control lists and QPU programs for VideoCore IV, without a GL driver; the street through [`console/still`](../../still) | [`scenes/edinburgh`](https://github.com/threert/threert-vc4/tree/main/scenes/edinburgh) and [`src/play`](https://github.com/threert/threert-vc4/tree/main/src/play) there |

The street that all three small devices draw is one file, [prepared once](../../../docs/PREPARE.md) from the game's facts
([`tools/prepare.ts`](https://github.com/threert/EdinburghRT/blob/main/tools/prepare.ts)). Each takes its share of it.

The two ports here follow EdinburghRT at `45cb1e3`. The controller, the route, the weather, the clock, the traffic and the people's paths
are the game's own modules, compiled ahead of time. They leave out its HUD of components and its quality plan: each has a HUD
and a way of holding its frame rate that it had before the game had those.

## What a hand port is, and how it goes

A **hand port** is a version of one game for one device, with a cook, shaders and renderer code of its own. It costs the same
again for every game and every device, so it is not how the next game gets here.
[Prepared scenes](../../../docs/PREPARE.md) are: a game says its facts once, and the player of each console draws it without
knowing it. The street, its light and what can be seen of it come that way here too.

What still is by hand, because no game can say it in general yet:

- people: skeletons, clothes, their levels of detail, the light on them
- cars: coats that mirror the street, glass, head and brake lights
- weather: wet ground and its mirror image, puddles, ripples, rain, umbrellas
- the HUD

Whatever of this becomes a fact that a game can say goes away here.

## Set up

Beside this checkout of ThreeRT, one of the game. From this directory:

```sh
(cd ../../../../EdinburghRT && npm ci && npm run walk:scene)
node link.mjs ../../../../EdinburghRT
```

`link.mjs` puts links to the game's folders here. They are not in git. Then follow [`ps3/README.md`](ps3/README.md) or
[`vita/README.md`](vita/README.md), with every command from this directory. Both start with the Vita's cook of the street's
light and visibility (`vita/cook`).

## The prepared street

`tools/prepare.ts` of the game writes one file that no device is named in. Each device takes its share of it, finds out what
shows, and packs it:

```sh
T=../../..                      # ThreeRT
node ../../../../EdinburghRT/tools/prepare.ts out/street                      # prepared.json, prepared.bin
(cd ../../still/look && cargo build --release)

# The Vita: 170 MB of geometry, and 98,000, 82,000 and 21,000 triangles on dry ground, on wet, and in the mirror.
node $T/packages/three/src/prepare/fit-file.ts out/street/prepared out/vita/fit \
  '{ "geometry": 170000000, "vertex": 24, "index": 2.05, "radians": 0.0024, "light": ["sky", "lamps", "sun", "sun-sent", "lamp"] }'
python3 still/street.py views out/vita/fit out/vita/views.json 0.0024 1.146 0.649 98000 82000 21000
../../still/look/target/release/threert-look out/vita/fit out/vita/shown out/vita/views.json
python3 still/street.py pack out/vita/fit still/street.layout.json out/vita/edrt-still out/vita/shown 32768

# The PS3 finds out what shows while it draws.
node $T/packages/three/src/prepare/fit-file.ts out/street/prepared out/ps3/fit \
  '{ "geometry": { "vertices": 147000000, "indices": 33500000 }, "vertex": 24.5, "index": 2.05, "radians": 0.0025, "light": ["sky", "sun-sent", "lamps-sent", "lamp"] }'
uv run --script ps3/cook/cook.py out/ps3/app --still out/ps3/fit
```

`still/street.layout.json` is the layout of `street` in `scenes/edinburgh/materials.ts` of [`threert-vc4`](https://github.com/threert/threert-vc4).

## Licences

The code is ThreeRT's, under its [MIT licence](../../../LICENSE). The street, the people and the cars are not here: the
cooks read them from the game's checkout. Their licences are in the game's `notices/`, and each package that is built here
carries them with its own `NOTICE.txt`. **The cars are CC BY-NC 4.0**, so a package with them may not be used commercially.
