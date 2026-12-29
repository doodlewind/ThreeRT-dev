# Longway ("Endless Road") on the PlayStation 3: a hand port

> [!WARNING]
> **Work in progress, and meant to disappear.** This directory is by hand what ThreeRT should do by itself. Every piece of it is
> to move into the runtime ([the list](#why-this-port-still-exists)) until nothing about this game is left here.

## Where it stands (2026-12-29)

| | |
| --- | --- |
| Seen on a real PS3 | The whole lap of 32 km in one go from the chase camera, the end of it, and the beginning of the next. The driver's seat with gauges and both mirrors, the camera on the nose, the one beside the road, the one from the front and the one in the air. The sheep, and the car that comes the other way |
| Its time | **30 frames a second for the whole lap.** 37 minutes of cruising without a cut, 895 samples of a second or so: no mean above 34.1 ms, 94 of 100 below 33.5. Single frames are late: in 16 of the samples one took more than 40 ms, the longest 48.6. What gives way is the picture: 784 to 1440 wide, half of the time above 1248; the pine forest is at the small end. The game's own code takes 5.7 ms a frame. 13 GB came from the disk. In the cabin by the lake, with two mirrors, a frame took 34.5 ms |
| Known to be wrong | Pines are coarser and brighter than the game's. Rails in the evening are less golden. The cabin is darker. The waterfalls and their spray stand still |
| Not done yet | Sound plays and has not been compared. The six cameras have been seen at one place each, not for a lap |

[Longway](https://github.com/handcraftedsoft/longway) is a drive of 32 km through New Zealand's Southern Alps in a 1969 Targa,
for Three.js on WebGPU. It knows nothing of this directory. This port follows it at `a0c2bad`. **The game has no licence: what
the bake makes of it is for the console on the desk, never for a repository, a release or anybody else.** Nothing baked is here.

**The game on the console is its own**: the car, gearbox and driver (`drive.js`, `gearbox.js`), the director with all seven
cameras and the 100 takes of its reel (`director.js`), the road (`route.js`) and whom one meets (`visits.js`), compiled by tsn as
they are. A port has a table of its buttons (`ps3/app.ts`) and draws the state.

What is left out:

- Every lap is the first: later ones have another line, other plants and other stones in the game. At the end of the road the
  car's place is set back by its length.
- The roof stays closed, and with it the bird that comes to an open car. One colour. The arcade mode of the last radio station.
- The opening film, menus and settings; notices are a line of text.
- Depth of field and temporal antialiasing. Motion blur is there for what stands still, by its distance, and not for the car. Clouds, their shadows, foam and the falls stand still.
- Lakes mirror what is around the car, not a picture of their own. No water in the river beds that are not lakes.

## How it works

`bake/` runs the game in Chrome, stops it along the road, and has **its own materials** draw every surface into the plane of a
texture: the light that leaves it, shadows and all (`baker.js`). Things that stand about get a texel for each vertex of each
copy (`probe.js`, `props.js`). `ps3/*.mjs` make pieces of that, `areasN.pak`, which
[`console/ps3/native/areas.c`](../../ps3/native/areas.c) fetches from the disk while one drives. Air, sky, glow, grade and what
the paint mirrors are worked out on the console, by the game's formulas.

| File | What | A piece |
| --- | --- | --- |
| `areas0.pak` | ground and road, 1024 by 8192 texels of road | 90 m, three levels |
| `areas1.pak` | the ranges, as fine as a pixel ever is; which of them one sees comes from the game's `sight.bin` | a cluster of its survey |
| `areas2.pak` | sky | 900 m, one into the next |
| `areas3.pak`, `areas4.pak` | stones, bushes, trees, posts; grass | 90 m |
| `areas5.pak` | what a car mirrors | 90 m |
| `areas6.pak`, `areas7.pak` | lakes and sea; tunnels and pools | 90 m; a site |

## Why this port still exists

| Piece | Why it is by hand | The capability that ThreeRT lacks | Goes when it is there | How to check |
| --- | --- | --- | --- | --- |
| **The bake**: `bake/{baker,probe,props,bc1}.js` | [`prepare`](../../../docs/PREPARE.md) takes light and textures as they are; this game's are 20,000 lines of WGSL that no console runs | `prepare` draws any material into texture space or into vertices, for views the game says (`describe`): what stands still, where the eye goes | All of `bake/` but the list of the game's facts: which meshes, `BANDS`, stations | Stills of the same stations beside the browser's (`bake/still.mjs`): ground, ranges and sky within 10 of 255 |
| **The pieces**: `ps3/{pack,ranges,sky,stuff,water,built,around,mesh}.mjs` | A prepared scene is one file that is in memory as a whole. This road is 6 GB | `prepare` cuts a long scene into areas and levels, and every player fetches them. The format and the PS3's half are general already: `areas.c`, `tools/areas.mjs` | These files, `world.ts` | A lap at the cruise: no piece that is missing in the picture, no frame over 33 ms |
| **Plants**: `ps3/{stuff.mjs,atlas.py}`, `card*.cg`, `tuft.f.cg` | The game's compute shaders place and draw them | `prepare` takes instances from the arrays a game hands it, each device thins them out | These, and the plants in `props.js` | The same stills; triangles and time for a piece of forest |
| **The programs**: `ps3/shaders` | The air per vertex, the paint, the water and the grade are the game's formulas, by hand in Cg | The compiler from TSL to Cg (`threert-vc4`) for materials with a cube, an own vertex program and a table for the grade | `ps3/shaders` | Stills, at most a tenth more time |
| **The car and the sheep**: `bake/car.js`, `ps3/{car.py,car.ts}` | Sixty materials become numbers in vertices, and the sun reaches them from sixteen sides | Bodies that hang on one another in a prepared scene, with places from the state of a simulation | These | The turntable: car and cabin beside the browser's |
| **Sound**: `ps3/{sounds.py,sound.ts}` | The game mixes with Web Audio | Web Audio's nodes in the consoles' host, on [`voices.c`](../../ps3/native/voices.c), which is general | `sound.ts` | The same drive recorded from both |

## Make it

One needs the game (`npm ci` there), [Chrome](https://www.google.com/chrome/), `uv`, `bun`, ffmpeg, ImageMagick, and what
[`console/ps3`](../../ps3) needs, on a Mac (the letters of the notices are one of its fonts). The files take 7 GB, and as much on
the console. `make.sh` was put together from the single steps after they had run; `bake` has not run from an empty directory as a whole.

```sh
export LONGWAY=~/code/longway OUT=~/longway-bake CGC=~/.cache/threert/cg
./make.sh bake      # goes on where it stopped
./make.sh pack      # OUT/title/USRDIR
./make.sh program   # EBOOT.BIN and shaders; with --pkg the installer
```

Then `python3 console/ps3/tools/device.py HOST push LWAY00001 OUT/title/USRDIR`, and `launch LWAY00001`.

| Button | |
| --- | --- |
| R2 or ✕, L2 | throttle, brake. Hands off, and it cruises by itself |
| Left stick, right stick | steer, look around |
| □ or Select | the next camera |
| △ | cruise or drive |
| Up, down, ○ | gears, clutch |
| L1, R1 | the chapter before, the next |
| L3, R3 | horn and lights, the next song |
| Start | pause |
