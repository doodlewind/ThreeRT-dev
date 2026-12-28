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

The two ports here follow EdinburghRT at `84da0c8` and its `walk/simulation.ts`. **All of the walk is the game's own on every
device**: the controller, the route, the camera and the room it makes over people's heads, the weather, the light, the clock,
the traffic, the people's paths. It is compiled as it is ([one simulation](../../../docs/SIMULATION.md)). A port has a table of
its buttons (`ps3/game.ts`, `vita/aot/game.ts`) and draws the state, which `state.ts` turns into structs of the same names.

They leave out the game's HUD of components and its quality plan: each has a HUD and a way of holding its frame rate from
before the game had those.

## Why these ports still exist

A **hand port** is an exception that is there to be taken down, piece by piece, until there is none
([the rule](../../../AGENTS.md#a-hand-port-is-there-to-be-taken-down)). The street itself has gone that way already: its levels,
its light and what can be seen of it are [prepared once](../../../docs/PREPARE.md) for every device. This is what is left. The
CardputerZero's list is [with its code](https://github.com/threert/threert-vc4#why-this-hand-port-still-exists).

| Piece | Why it is still by hand | The capability that ThreeRT lacks | Goes when it is there | How to check |
| --- | --- | --- | --- | --- |
| **The ground, and the light on whoever stands on it**: `vita/cook/{survey,streets}.mjs`, `radiance.py`, `bounce.py`; `ps3/cook/{survey,bake,field}.py`, `ground.mjs` | The walk needs a step of the kerb and the edge of a wall to some centimetres. The prepared file knows the floor in squares of 3 m, and the light in the air in squares of 1 m; these cooks have 0.33 and 0.5 m | `prepare` keeps the ground that a game can stand on, as finely as it says, and the players answer `inside` and `elevation` from it. The air as finely as light changes there | These files, `edrt-district.bin`, `edrt-light.bin`, `ps3/ground.ts`. `vita/cook` is where both ports and the CardputerZero start, so this is the first one to do | The recording with this ground: every number of the state as in the browser, to 1 cm |
| **People**: `vita/cook/{actors.mjs,characters,charts,albedo,distant,precision}.py`, `vita/src/actors.rs`; `ps3/cook/{rigs.mjs,actors.py}`, `skin*.cg` | [What moves](../../../docs/PREPARE.md#what-moves) is prepared from the scans as they are now, with levels, in up to as many poses as the scene has, and every player draws it in the light of where it is. But a figure goes from one pose to the next, and along a line at one pace | Two poses blended in the vertex programs, or bones. Places, poses and steps from the state of a simulation, where the app now has lines (`movers`) | All of these. The game says which clip and how far, as its state does now | Stills of the sixteen people near and far, side by side. The seams of a face closed in all poses (`vita/verify.py`) |
| **Cars and umbrellas**: `vita/cook/{car,rigid}.mjs`, `vita/src/{rigid,canopy}.rs`; `ps3/cook/{cars.mjs,cars.py,rigid.py}`, `car*.cg`, `glass*.cg`, `canopy*.cg` | As above: cars, their panes, their lamps and who drives come out of the general path. Their wheels do not turn there, and nothing holds an umbrella | A body that hangs on another and turns or opens there. Places from the state of a simulation | All of these | The turntable of `vita/cars.ts` against the browser, day and night |
| **Rain and wet ground**: `vita/src/effects.rs`, the mirror pass in `vita/src/render.rs`; `ps3/town.ts`, `floor*.cg`, `water.f.cg`, `rain*.cg` | [Weather](../../../docs/PREPARE.md#rain-and-wet-ground) is there for prepared scenes now: a scene says how wet it is and how hard it rains, and each player mirrors the street in its ground. But it goes with the hour, and the walk has weather of its own | Weather from the state of a simulation, that comes and dries by itself. Rings where drops fall | All of these, and the mirror's triangle budgets | Stills of the four wet moments of the tour, side by side. The slowest of them at the same frame rate |
| **The PS3's materials**: `ps3/shaders`, `ps3/cook/{textures,shade}.py`, `ps3/look.ts` | `console/still/app/programs.ts rsx` compiles TSL to Cg, but for light that is all worked out before. Here lamps are lit per pixel, the sun has a shadow map, and light that walls send on is an approximation of its own | Lamps, a shadow map and headlights in the TSL compiler for the RSX | The files in `ps3/shaders`. The PS3 then reads `materials.ts` like the Vita and the CardputerZero | The same stills, and at most a tenth more RSX time over the tour |
| **What draws which surface**: `still/street.py`, `ps3/cook/still.py`, `vita/src/{city,render,paint}.rs` | The materials above need more in a vertex than the app for every console has | The three rows before this one | The Vita's own renderer: `console/vita/still` draws the walk. The PS3 is on the shared one already | Frame rate over the tour: 59.0 on the Vita, 30 on the PS3 |
| **The HUD**: `vita/src/hud.rs`; `ps3/hud.ts`, `ps3/cook/hud.py` | The game's own `walk/hud.tsx` runs where there is a JavaScript engine, as on the CardputerZero | PocketJS compiled ahead of time, or its draw list from a small engine | Both HUDs | The same screens as in the browser, by eye. No picture later than without it |
| **Buttons**: the `PAD` tables in `ps3/game.ts` and `vita/aot/game.ts` | The game knows a standard pad (`walk/controls.ts`), and the consoles hand on their own bits | The consoles' host gives a standard pad, and says which of its buttons a device has not | Both tables | Every action of `walk/actions.ts` can be reached |
| **Holding the frame rate**: `vita/src/detail.rs`; the PS3's smaller picture is in the shared renderer | Both are older than `walk/quality.json` | `threert-stats`, the controller of the other clients, in both players, with an axis for triangles | `detail.rs` and its limits | The wet turns of `vita/walk.ts`: no more pictures late than now |
| **The old viewer**: `classic` in `vita/src/walk.rs`, `lighting.rs`, `hud.rs` | EdinburghRT's first viewer flies and has never been a module without a picture | None. The game has to say that viewer once, as it does the walk | The Vita's own movement, collision and views | The seven street views and five of the gallery as now |

## Set up

Beside this checkout of ThreeRT, one of the game. From this directory:

```sh
(cd ../../../../EdinburghRT && npm ci && npm run walk:scene)
node link.mjs ../../../../EdinburghRT
```

`link.mjs` puts links to the game's folders here. They are not in git. Then follow [`ps3/README.md`](ps3/README.md) or
[`vita/README.md`](vita/README.md), with every command from this directory. Both need the prepared street, and both take the
ground, the people and the umbrellas from the Vita's cook (`vita/cook`).

## The prepared street

`tools/prepare.ts` of the game writes one file that no device is named in. Each device takes its share of it, finds out what
shows, and packs it:

```sh
T=../../..                      # ThreeRT
node --max-old-space-size=24000 tools/prepare.ts out/street      # prepared.json, prepared.bin. PREPARE_CACHE keeps finished parts
(cd ../../still/look && cargo build --release)

# The Vita: 170 MB of geometry, and 98,000, 82,000 and 21,000 triangles on dry ground, on wet, and in the mirror.
node $T/packages/three/src/prepare/fit-file.ts out/street/prepared out/vita/fit \
  '{ "geometry": 170000000, "vertex": 24, "index": 2.05, "radians": 0.0024, "light": ["sky", "lamps", "sun", "sun-sent", "lamp"] }'
uv run --script still/street.py views out/vita/fit out/vita/views.json 0.0024 1.146 0.649 98000 82000 21000
../../still/look/target/release/threert-look out/vita/fit out/vita/shown out/vita/views.json
uv run --script still/street.py pack out/vita/fit still/street.layout.json out/vita/edrt-still out/vita/shown 32768

# The PS3 finds out what shows while it draws.
node $T/packages/three/src/prepare/fit-file.ts out/street/prepared out/ps3/fit \
  '{ "geometry": { "vertices": 147000000, "indices": 33500000 }, "vertex": 24.5, "index": 2.05, "radians": 0.0025, "light": ["sky", "sun-sent", "lamps-sent", "lamp"] }'
uv run --script ps3/cook/cook.py out/ps3/app out/ps3/fit
```

The CardputerZero's share is in `tools/edinburgh.sh` of [`threert-vc4`](https://github.com/threert/threert-vc4).
`still/street.layout.json` is the layout of `street` in `scenes/edinburgh/materials.ts` there.

## Licences

The code is ThreeRT's, under its [MIT licence](../../../LICENSE). The street, the people and the cars are not here: the
cooks read them from the game's checkout. Their licences are in the game's `notices/`, and each package that is built here
carries them with its own `NOTICE.txt`. **The cars are CC BY-NC 4.0**, so a package with them may not be used commercially.
