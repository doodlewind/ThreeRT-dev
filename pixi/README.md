# The PixiJS 3D host

`threert-pixi` runs a page that uses PixiJS 8 and [`@pixi/3d`](https://github.com/pixijs/3d) in a native window, and
path-traces its [`PathTracedView3D`](../packages/pixi). One `wgpu` device serves both: `webgpu/` gives the page its
`navigator.gpu`, `path/` traces on the same device (`init_on_device`), and a `GPUTexture` of the page's is the path
tracer's target (`render_frame_to`) or a picture in its scene (`write_stream_texture`). Nothing is read back.

This crate is the only one that links both. A `--renderer webgpu` build still has no path tracer in it
(`tools/check-webgpu-gate.ts`).

## The demo

"Every sprite is a light": BUNNY HOP, a PixiJS 2D game, on a television in a PixiJS 3D room. The game's picture is the
room's light; each of its worlds is another colour.

```bash
npm ci
node tools/fetch-polyhaven.ts --set pixi --res 2k     # the room's CC0 scans, into assets/ (~110 MB, not committed)
node tools/build.ts --renderer pixi
pixi/target/release/threert-pixi
```

Space or a click jumps, a drag looks around, C wipes between Pixi's raster renderer and the path tracer, L is the lamp,
N the next world.

| | |
| --- | --- |
| `game.ts`, `font.ts`, `bunny.ts` | the game: Pixi 2D and nothing else |
| `crt.ts` | the tube, as a Pixi filter |
| `room.ts`, `figure.ts`, `poster.ts` | the room: Pixi 3D nodes, lights and materials |
| `main.ts`, `hud.ts` | the page, and the words over the view |
| `film.ts` | the launch film's shots (`node tools/film-pixi.ts` records and cuts them) |

The screen lights the room far more than a set of its brightness would (`path.pictureLight`), as a film's lighting does.

## Pictures and recordings

```bash
threert-pixi --shot out.png --frames 60                # 60 frames after the page calls __threertReady()
threert-pixi --record out.mp4 --duration 10 --fps 60   # needs ffmpeg
```

The page's clock is then the recording's: every frame is traced, none is dropped, and the same command gives the same
picture. `--query "k=v"` is the page's `location.search`.

`node tools/check-pixi.ts` renders and measures the adapter (it needs a GPU).

## Third parties

PixiJS and `@pixi/3d` (MIT). The bunny is PixiJS's own example sprite (MIT). The models and textures of the room are Poly
Haven's (CC0).
