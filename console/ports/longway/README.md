# Longway ("Endless Road") on consoles: what is there to be said of its world

> [!WARNING]
> **Work in progress, and meant to disappear.** How a game gets to a console is in [`console/world`](../../world), for any game and
> any console. What is left here is this game's description of itself: four files that know no console. They are here because the
> game does not know that this exists ([what has to happen first](#why-this-port-still-exists)).

[Longway](https://github.com/handcraftedsoft/longway) is a drive of 32 km through New Zealand's Southern Alps in a 1969 Targa,
for Three.js on WebGPU. It knows nothing of this directory. This port follows it at `a0c2bad`. **The game has no licence: what
the bake makes of it is for the console on the desk, never for a repository, a release or anybody else.** Nothing baked is here.

**The game on the console is its own**: the car, gearbox and driver (`drive.js`, `gearbox.js`), the director with all seven cameras
and the 100 takes of its reel (`director.js`), its lens and mirrors (`lens.js`, `rearview.js`), the road (`route.js`), whom one
meets (`visits.js`), its controls (`input.js`) and its sound (`audio.js`, `engine.js`, `foley.js`), compiled by tsn as they are.

| File | |
| --- | --- |
| `facts.js` | Numbers of the world: the way, how exact the ground has to be, plants, lens, and the lines of the game's programs that a bake needs otherwise |
| `world.js` | In Chrome: which of the game's objects are ground, water, mountains, things, bodies |
| `play.ts` | The game's modules, called as `game.js` calls them for a page |
| `bodies.ts`, `light.ts` | Where bodies are, and the sun and the air: what the game says in modules that draw as well |

## Where it stands (2026-12-29)

| | |
| --- | --- |
| On a PS3, from this description | Valley, waterfall road, forest, both kinds of tunnel, coast at dusk, the driver's seat with gauges and both mirrors. Look around, next camera, pause and next chapter, by its buttons |
| Its time there | 30 frames a second in 83 seconds of cruising through the forest and by the lake: no mean above 33.7 ms, single frames up to 41.3 ms in 3 of 115 samples. What gives way is the picture, 784 to 1392 wide. The game's own code takes 5 to 7 ms a frame |
| Before this description, by hand | The whole lap of 32 km at 30 frames a second, 37 minutes in one go. That run has not been repeated since |
| On a Vita | The same script and pieces are made for it, and it compiles. **It has not run on one since it became general.** The hand port before it took 33 to 44 ms a frame at nine places |
| The same as by hand | Over 2,104 frames the script says the same camera, light, bodies and pieces as the two hand ports did, but for the size of the door's mirror, which is now the game's own |
| Known to be wrong | Pines are coarser and brighter than the game's. Rails in the evening are less golden. The cabin is darker. The waterfalls and their spray stand still |
| Not done yet | The sound plays by the game's own graph and has not been compared |

## What is left out

- Every lap is the first: later ones have another line, other plants and other stones in the game. At the end of the road the
  car's place is set back by its length.
- The roof stays closed, and with it the bird that comes to an open car. One colour. The arcade mode of the last radio station.
- The opening film, menus and settings; notices are a line of text.
- Depth of field and temporal antialiasing. Motion blur is there for what stands still, by its distance, and not for the car.
  Clouds, their shadows, foam and the falls stand still.
- Lakes mirror what is around the car, not a picture of their own. No water in the river beds that are not lakes.
## Make it

One needs the game (`npm ci` there), [Chrome](https://www.google.com/chrome/), `uv`, `bun`, ffmpeg, ImageMagick, and what
[`console/ps3`](../../ps3) or [`console/vita`](../../vita) needs, on a Mac (the letters of the notices are one of its fonts).

```sh
make() { node console/world/make.ts "$1" --port console/ports/longway --game ~/code/longway --out ~/longway "${@:2}"; }
make bake
make pack    --device ps3
make program --device ps3
make send    --device ps3 --host 192.168.0.2
make still   --at 1000,24500 --views 0,1     # what the game itself shows there, to compare
```

The bake takes 6 GB for the PlayStation 3 and 2.3 GB for the Vita. For the other console it is `--device vita`, with Pocket Devkit open on it and no `--host`.

The buttons are the game's own, those a browser gives it. Where a console has no R2, L2, L3 or R3 they are not there.

| Button | |
| --- | --- |
| R2, L2 | throttle, brake. Hands off, and it cruises by itself |
| Left stick, right stick | steer, look around |
| Up, down, ○ | gears, clutch |
| ✕ | pause |
| □ | the next camera |
| △ | cruise or drive |
| L1, R1 | the chapter before, the next |
| L3, R3 | lights, horn |

## Why this port still exists

| Piece | Why it is by hand | The capability that is missing | Goes when it is there | How to check |
| --- | --- | --- | --- | --- |
| `facts.js`, `world.js` | [`describe`](../../../docs/PREPARE.md) has words for what stands in a scene, none for a way through a world, its bands of ground, and what may be baked | Those words, for a game to say about its own objects | Both, or they are the game's own few lines | The same bake, byte for byte but for the noise of its light |
| `source` in `facts.js` | The air before a surface and what the water mirrors are inside the game's materials, and a bake must not have them | The bake takes a material's air and mirror apart by itself: it knows the graph that TSL makes | `source` | The same |
| `bodies.ts` | `automobile.js`, `cabin.js`, `traveller.js` and `flock.js` make their meshes in the same modules that turn the wheels | three.js's scene graph on a console with nothing to draw it: a mesh is a place and a name there | `bodies.ts` | The places of all bodies over 2,000 frames |
| `light.ts` | `sun.js` and `light.js` say the sun and the air as nodes of TSL | The bundler works nodes out as numbers, where a script asks for them | `light.ts` | The same numbers along the whole way |
| `play.ts` | `game.js` is a page: menus, settings, a film before it, a renderer | A page's own loop on a console, with what draws taken away | `play.ts` | The same recording with the same state |
