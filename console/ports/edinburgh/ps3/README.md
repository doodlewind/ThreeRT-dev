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

`game.ts` runs `walk/play.ts`, the controller of the browser version, unchanged. [tsn 0.5.2](https://github.com/typenoon/tsn) compiles it to C together with the weather, the daylight, the traffic and the footpaths. The [native PS3 renderer of ThreeRT](../../../README.md) draws the frame. That renderer knows parts, materials, lights and passes. Everything about Edinburgh is in this directory: the cook, the shaders and six small TypeScript files.

* **Geometry.** `cook/survey.py` shoots rays from every place a player can stand. Only triangles somebody can see are packed, each with the side people see, along with the parts that show from each cell of two metres. There are eight levels of detail.
* **Paving.** Every stone of the street is a box. `cook/street.py` measures how far down its joint an eye can look, cuts the sides there and replaces the stones' own beds with one coarse sheet. The RSX cannot reject single hidden pixels early, so this more than halved the pixels it shades for the ground.
* **Light.** `cook/bake.py` traces the sky, two suns, the street circuit and the manual lamp for every vertex. The app blends them as the clock and the switches change. Direct sun comes from shadow maps and direct lamplight is computed per pixel. The street's light is also sampled every half metre for whatever moves through it.
* **Shadows.** `cook/shade.py` finds the few triangles that throw the same shadows as the whole street at every hour.
* **Ray tracing.** The console has no hardware for it, but five of its SPUs trace up to 154,000 rays a frame through 267,642 triangles of the street. `cook/tracing.py` writes them to `rays.pak` with their colour and the light baked for them, and `look.ts` says what that light is worth at the hour. The rays draw the still street in the wet ground. Around the player, the nearest cars and the eye they also make a picture of everything in sight, so paint, glass, the visor and wet stone mirror the street that is really there, and the light on a car or a suit comes from its surroundings. Without the file or the SPUs the walk still runs, with a mirror drawn by the RSX and the colour of the air in place of reflections.
* **Wet ground.** The street mirrors itself in a plane that follows its slope. What stands on the ground meets its image sharply, and the image spreads with the height above it. Puddles, film, ripples and roughness come from the walk's own maps.
* **People and cars.** The player and the pedestrians keep the skeletons of the original models, and the RSX bends them. `cook/cars.py` reduces the browser version's cars and keeps their normals within half a degree, or the paint would show every triangle. Their shader has roughness, metal and clearcoat.

## Measured on a console

The guided walk at its three settings, sampled about once a second on a PS3 with a 1080p television, 26 December 2026. Every sample showed 33.3 ms a frame, and no frame missed its refresh. The renderer lowers its resolution when the RSX would need more than 31 ms, down to 864 × 488 at the least.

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

The first build cooks the scene. It restores the desktop scene, runs the first steps of the Vita's cook and then its own, with ten workers and several gigabytes of memory. Results are kept under `out/vita`; `--cook` runs the cook again. The package is `out/ps3/EDRT00001.pkg`.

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
