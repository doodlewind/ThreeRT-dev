# EdinburghRT on PlayStation 3

**After the Rain · EDRT00001** is the whole walk on a console with homebrew enabled: the street, its weather, the clock, the lamps, two Tesla Model Y cars, sixteen pedestrians, the traveller and the 57-second guided walk. It runs from the hard disk, without a network and without a JavaScript engine.

<p>
  <img src="docs/cathedral.webp" width="49%" alt="The traveller before St Giles’ Cathedral, photographed from the PS3">
  <img src="docs/rain.webp" width="49%" alt="A Model Y on the Royal Mile in the rain, photographed from the PS3">
  <img src="docs/dusk.webp" width="98.5%" alt="Lamps and wet paving at dusk, photographed from the PS3">
</p>

The pictures are the console's own display buffer.

## Controls

| Input | After the Rain |
| --- | --- |
| Left stick, R2 | Walk, run |
| Right stick, R3 | Look around, start again |
| Up and Down, L3 | Zoom, cycle camera distances |
| Left and Right | Previous and next place |
| Cross, R1 + Cross | Start or stop the guided walk, run the weather alone |
| Triangle, R1 + Triangle | Day or night, the six moods of the walk |
| Square, R1 + Square | Change the weather, switch the headlights |
| Circle, R1 + Circle | Turn the camera forward, call the red Model Y |
| L1, R1 + L1 | Street lamps, the arcade's lamp |
| Start | Stop the clock and the traffic |
| Select | Map and controls |
| L1 + R1 + Start | Quit |

## How it works

What happens in the walk is the game's own `walk/simulation.ts`, unchanged ([one simulation](../../../../docs/SIMULATION.md)). `game.ts` has a table from the console's buttons to the walk's own words, and draws its state. [tsn 0.5.2](https://github.com/typenoon/tsn) compiles both to C. The [native PS3 renderer of ThreeRT](../../../README.md) draws the frame. That renderer knows parts, materials, lights and passes. Everything about Edinburgh on this console is in this directory: a cook, the shaders and six small TypeScript files. [Why each of them still exists](../README.md#why-these-ports-still-exist), and what has to be there before it can go, is in one list.

* **The street** is the one that the game [prepares once](../README.md#the-prepared-street) for every device: its levels of detail, its light, and what can be seen from each place. `cook/still.py` says only which program draws which surface and how a vertex is written. The app blends the light as the clock and the switches change. Direct sun comes from shadow maps, and direct lamplight is computed per pixel.
* **Light on whoever moves.** `cook/field.py` samples the street's light every half metre.
* **Shadows.** `cook/shade.py` finds the few triangles that throw the same shadows as the whole street at every hour.
* **Ray tracing.** The console has no hardware for it, but five of its SPUs trace up to 154,000 rays a frame through a rougher level of the street. `cook/tracing.py` writes it to `rays.pak` with its colour and the light baked for it, and `look.ts` says what that light is worth at the hour. The rays draw the still street in the wet ground. Around the player, the nearest cars and the eye they also make a picture of everything in sight, so paint, glass, the visor and wet stone mirror the street that is really there, and the light on a car or a suit comes from its surroundings. Without the file or the SPUs the walk still runs, with a mirror drawn by the RSX and the colour of the air in place of reflections.
* **Wet ground.** The street mirrors itself in a plane that follows its slope. What stands on the ground meets its image sharply, and the image spreads with the height above it. Puddles, film, ripples and roughness come from the walk's own maps.
* **People and cars.** The player and the pedestrians keep the skeletons of the original models, and the RSX bends them. `cook/cars.py` reduces the browser version's cars and keeps their normals within half a degree, or the paint would show every triangle. Their shader has roughness, metal and clearcoat.

## Measured on a console

28 December 2026, a PS3 with a 1080p television: one guided walk, sampled twice a second, at 30.0 frames a second. The renderer draws 1340 pixels of 1440 on average and 1104 at the least, the RSX takes 28.8 ms on average and 30.9 at most, and the walk itself 1.8 ms. A recorded visit of 3,690 frames gave exactly the walk's state in Node ([`console/state/replay.ts`](../../../state/replay.ts)).

Before the street was prepared for every device, it had a cook of its own here. The three settings of the guided walk with that one, 26 December 2026: every sample showed 33.3 ms a frame, and no frame missed its refresh. The renderer lowers its resolution when the RSX would need more than 31 ms, down to 864 × 488 at the least.

| Walk | Rendered width of 1440, mean | Lowest | RSX time, mean | Longest | Rays a frame, most | SPU time, longest |
| --- | --- | --- | --- | --- | --- | --- |
| As it starts: dry, then rain, then dusk | 1320 | 1168 | 28.2 ms | 30.9 ms | 154,000 | 25.3 ms |
| From a rainy afternoon | 1300 | 1120 | 29.1 ms | 30.9 ms | 138,000 | 23.9 ms |
| From a dry night | 1426 | 1344 | 27.7 ms | 30.6 ms | 12,000 | 6.3 ms |

SPU time is what tracing takes on each of the five. When it grows too long the mirror gets fewer rays, down to a quarter of 640 × 360; in these walks it never went below about a third. A start takes 13 seconds.

## Build

It needs Node 24, Python 3, [uv](https://docs.astral.sh/uv/), Docker, tsn 0.5.2 and the Cg compiler that [the console notes](../../../README.md) describe. [Link the game](../README.md#set-up) first, then run from the directory above this one:

```sh
node ps3/build.mjs --pkg
```

The first build cooks the scene from [the prepared street](../README.md#the-prepared-street), which has to be there (`out/ps3/fit`). It restores the desktop scene, runs the first steps of the Vita's cook and then its own, with ten workers and several gigabytes of memory. Results are kept under `out/vita`; `--cook` runs the cook again. The package is `out/ps3/EDRT00001.pkg`. A title reads its files from its own directory, so one that stands beside another needs its own name: `--appid EDRT00002`.

To try a change without installing, push it to a console that runs webMAN and start the title:

```sh
device="python3 ../../ps3/tools/device.py CONSOLE_IP"
$device push EDRT00001 out/ps3/app/EBOOT.BIN
$device launch EDRT00001
$device status
```

`push out/ps3/app/shaders/NAME.fpo shaders` followed by `reload` changes a shader while the walk runs.

## Credits

[NOTICE.txt](NOTICE.txt) lists the sources and their licences. The package carries it with the notices of the walk. The two cars are under CC BY-NC 4.0, so the package may not be used commercially.
